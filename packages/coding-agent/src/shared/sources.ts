/** The gateways of a chat: finding their accounts, and offering those as OMP's providers. */
import * as fs from "node:fs/promises";
import { claudeUsageProvider, openaiCodexUsageProvider, type UsageProvider } from "@oh-my-pi/pi-ai";
import { resolveMaxContextWindow } from "@oh-my-pi/pi-catalog/compat/context-window";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { openrouterDecisionsBaseUrl } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { DISCOVERY_DEFAULT_CONTEXT_WINDOW, discoveryDefaultMaxTokens } from "../config/model-discovery";
import { rolePriorityDefaults } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { ExtensionFactory, ProviderConfig, ProviderModelConfig } from "../extensibility/extensions/types";
import { gatewayAccount, gatewayProvider, LOCAL_SOURCE, OWN_SOURCE } from "../session/gateway-accounts";
import { chainSources } from "./accounts";
import type { Gateway, Source } from "./types";

interface GatewayProvider {
	id: string;
	credential: string;
	catalog: string;
	api: "anthropic-messages" | "openai-responses" | "openai-completions";
	basePath: string;
	models: GatewayModel[];
	/** OpenRouter's decision models; no chat runs on them. */
	judges?: GatewayModel[];
}

type GatewayModel = Pick<ProviderModelConfig, "id"> &
	Partial<
		Pick<ProviderModelConfig, "name" | "reasoning" | "thinking" | "input" | "cost" | "contextWindow" | "maxTokens">
	>;

/** One account at one gateway. */
interface Served extends GatewayProvider {
	/** Everything below this address is the account's. */
	account: string;
	/** Where the models are. */
	url: string;
	/** Goes to no other address than those two. */
	key: string;
}

/** Is this an account and its models, as far as types go? What a gateway leaves out may be null. */
function describes(provider: unknown): provider is GatewayProvider {
	return (
		isRecord(provider) &&
		[provider.id, provider.credential, provider.catalog, provider.api, provider.basePath].every(
			text => typeof text === "string",
		) &&
		Array.isArray(provider.models) &&
		provider.models.length > 0 &&
		provider.models.every(describesModel) &&
		(provider.judges == null || (Array.isArray(provider.judges) && provider.judges.every(describesModel)))
	);
}

function describesModel(model: unknown): model is GatewayModel {
	const maybe = (value: unknown, type: string) => value == null || typeof value === type;
	return (
		isRecord(model) &&
		typeof model.id === "string" &&
		model.id !== "" &&
		maybe(model.name, "string") &&
		maybe(model.reasoning, "boolean") &&
		maybe(model.contextWindow, "number") &&
		maybe(model.maxTokens, "number") &&
		(model.input == null || (Array.isArray(model.input) && model.input.every(kind => typeof kind === "string"))) &&
		(model.cost == null ||
			(isRecord(model.cost) &&
				[model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite].every(
					price => typeof price === "number",
				))) &&
		(model.thinking == null ||
			(isRecord(model.thinking) &&
				typeof model.thinking.mode === "string" &&
				Array.isArray(model.thinking.efforts)))
	);
}

const addresses = new Set<string>();
/**
 * Whoever answers at a gateway's address does not get to send its key and the chat on to another one.
 * Every request of OMP goes through the global `fetch`: chats, compaction, search and pictures.
 */
function refuseRedirects(gateway: Gateway): void {
	if (!addresses.size) {
		const send = globalThis.fetch;
		const guarded = (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const ours = Array.from(addresses).some(address => url.startsWith(address));
			return send(input, ours && init?.redirect !== "manual" ? { ...init, redirect: "error" } : init);
		};
		globalThis.fetch = Object.assign(guarded, send);
	}
	addresses.add(new URL(`${gateway.url}/t/`).href);
}

interface GatewayCatalog {
	version: number;
	providers?: GatewayProvider[];
	errors?: Array<{ credential: string; message: string }>;
}

/** Takes the place of a login; a gateway on this computer puts the real one there. */
const STUB = "stub-gateway-injects-the-real-bearer";

/** Below which path the gateway answers with `credential`: one on another computer keeps it under the profile. */
function accountPath(profile: string, credential: string, remote: boolean): string {
	return remote ? `/t/${profile}/account/${credential}` : `/t/${profile}:${credential}`;
}

async function discover(
	{ name, gateway }: Source & { gateway: Gateway },
	tenant: string,
	key?: string,
): Promise<Served[]> {
	const [profile, credential] = tenant.split(":");
	const url = new URL(
		`${gateway.url}${credential ? accountPath(profile, credential, !!key) : `/t/${profile}`}/agent/models`,
	);
	if (!credential) url.searchParams.set("harness", "omp");
	const snapshot = process.env.AGENT_OMP_POOL_GATEWAY ? process.env.AGENTGW_CATALOG : undefined;
	let catalog: GatewayCatalog;
	if (snapshot) {
		catalog = JSON.parse(snapshot);
	} else {
		const response = await fetch(url, {
			redirect: "manual",
			signal: AbortSignal.timeout(35_000),
			headers: key ? { Authorization: `Bearer ${key}` } : {},
		}).catch(() => {
			throw new Error(`the gateway at ${gateway.url} does not answer`);
		});
		if (response.status >= 300 && response.status < 400)
			throw new Error(`the gateway at ${gateway.url} answers with a redirect; its address is not right`);
		if (key && response.status === 404)
			throw new Error(`${tenant}: there is no account to run this chat on yet; add one in Settings, under Accounts`);
		if (key && (response.status === 401 || response.status === 403))
			throw new Error(`the gateway at ${gateway.url} does not accept the key in ${gateway.keyFile}`);
		if (!response.ok) throw new Error(`${tenant}: gateway returned HTTP ${response.status}`);
		catalog = (await response.json()) as GatewayCatalog;
	}
	const details = catalog.errors?.map(error => `${error.credential}: ${error.message}`).join("; ");
	if (catalog.version !== 1 || !catalog.providers?.length) {
		throw new Error(`${tenant}: ${details || "no supported OMP providers"}`);
	}
	const served = catalog.providers.map((provider): Served => {
		if (!describes(provider)) throw new Error(`${tenant}: invalid OMP gateway provider`);
		const base = snapshot ? `/t/${profile}` : accountPath(profile, provider.credential, !!key);
		const account = new URL(`${gateway.url}${base}`);
		const route = new URL(`${gateway.url}${provider.basePath}`);
		if (
			!provider.id.startsWith("agentgw-") ||
			!/^[\w.-]+$/.test(provider.credential) ||
			(credential && provider.credential !== credential) ||
			route.origin !== account.origin ||
			!`${decodeURIComponent(route.pathname)}/`.startsWith(`${decodeURIComponent(account.pathname)}/`) ||
			!["anthropic-messages", "openai-responses", "openai-completions"].includes(provider.api)
		) {
			throw new Error(`${tenant}: invalid OMP gateway provider`);
		}
		const named = name === LOCAL_SOURCE ? provider.credential : `${name}/${provider.credential}`;
		return {
			...provider,
			id: name === LOCAL_SOURCE ? provider.id : gatewayProvider(named),
			credential: named,
			account: account.href,
			url: route.href,
			key: key ?? STUB,
		};
	});
	refuseRedirects(gateway);
	if (details) logger.warn("Gateway credentials unavailable", { source: name, tenant, details });
	return served;
}

/** The key of a source, read again for each chat. */
async function readKey(path: string): Promise<string> {
	const [{ mode }, text] = await Promise.all([fs.stat(path), fs.readFile(path, "utf8")]);
	if (mode & 0o077) throw new Error(`Others can read the gateway key ${path}; chmod 600 it`);
	const key = text.trim();
	if (!key) throw new Error(`The gateway key ${path} is empty`);
	return key;
}

/** All accounts of a source that answer. */
async function ask(source: Source & { gateway: Gateway }, profile: string): Promise<Served[]> {
	const { name, gateway } = source;
	const key = gateway.keyFile && (await readKey(gateway.keyFile));
	const tenants = process.env.AGENT_OMP_POOL_GATEWAY ? [profile] : gateway.tenants;
	const results = await Promise.allSettled(tenants.map(tenant => discover(source, tenant, key)));
	const found = results.flatMap(result => (result.status === "fulfilled" ? result.value : []));
	const errors = results.flatMap(result => (result.status === "rejected" ? [reason(result.reason)] : []));
	if (!found.length) throw new Error(Array.from(new Set(errors)).join("; "));
	if (errors.length) logger.warn("Gateway discovery incomplete", { source: name, errors });
	return found;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How long the sources that answered wait for the others. */
const GRACE_MS = 3_000;
/** Gateways that took longer than that last time. Nobody waits for them again until they have answered. */
const slow = new Set<string>();

/** The gateways among a chat's sources. One that is away or slow takes nothing from the chat but its own models. */
export class Gateways {
	/** By provider id, in the order of the sources. */
	readonly providers = new Map<string, Served>();
	/** Why a source gives nothing now, by its name. */
	readonly problems = new Map<string, string>();
	#found = new Map<string, Served[]>();
	/** Set once the chat runs, for sources that answer later. */
	onLate?: () => void;

	constructor(
		readonly sources: readonly Source[],
		readonly profile: string,
	) {}

	/** Resolves when a chat can start on what is there. `own`: whether OMP's own logins alone would do. */
	async open(own: Promise<boolean> | false): Promise<void> {
		const usable = Promise.withResolvers<void>();
		const waiting = new Map<Source, { url: string; answer: Promise<void> }>();
		for (const source of this.sources) {
			const { name, gateway, problem } = source;
			if (problem) this.problems.set(name, problem);
			if (!gateway) continue;
			const answer = ask({ ...source, gateway }, this.profile)
				.then(
					found => {
						this.#add(name, found);
						slow.delete(gateway.url);
						usable.resolve();
					},
					error => {
						this.problems.set(name, reason(error));
						logger.warn("A source of models gives nothing", { source: name, error: reason(error) });
					},
				)
				.finally(() => waiting.delete(source));
			waiting.set(source, { url: gateway.url, answer });
		}
		const answers = Array.from(waiting.values(), ({ answer }) => answer);
		await Promise.race([
			Promise.all([...answers, own && own.then(there => there && usable.resolve())]),
			usable.promise,
		]);
		const expected = Array.from(waiting.values()).filter(({ url }) => !slow.has(url));
		if (expected.length) await Promise.race([Promise.all(expected.map(({ answer }) => answer)), Bun.sleep(GRACE_MS)]);
		for (const [{ name }, { url }] of waiting) {
			slow.add(url);
			this.problems.set(name, "it has not answered yet");
		}
	}

	#add(name: string, found: Served[]): void {
		this.#found.set(name, found);
		this.problems.delete(name);
		this.providers.clear();
		for (const source of this.sources) {
			for (const provider of this.#found.get(source.name) ?? []) this.providers.set(provider.id, provider);
		}
		this.onLate?.();
	}

	/** May this chat use `provider` now? */
	offers(provider: string): boolean {
		if (gatewayAccount(provider)) return this.providers.has(provider);
		return this.sources.some(({ name }) => name === OWN_SOURCE);
	}

	/** The problems in one line. */
	why(): string {
		return Array.from(this.problems, ([name, problem]) =>
			name === LOCAL_SOURCE ? problem : `${name}: ${problem}`,
		).join("; ");
	}

	/** OMP's own choice of a judge at OpenRouter, on the account that has it. OMP looks for it at `openrouter` only. */
	judge(): string | undefined {
		for (const choice of rolePriorityDefaults("judge")) {
			if (!choice.startsWith("openrouter/")) continue;
			const id = choice.slice("openrouter/".length);
			for (const provider of this.providers.values())
				if (provider.judges?.some(judge => judge.id === id)) return `${provider.id}/${id}`;
		}
		return undefined;
	}

	register(to: (id: string, config: ProviderConfig) => void): void {
		for (const provider of this.providers.values()) to(provider.id, providerConfig(provider));
	}
}

/**
 * Subscription quotas for one gateway credential: OMP's own Claude and Codex parsers, sent only
 * the placeholder, or the gateway's own key, to the credential-scoped gateway, which injects the real bearer. Codex's
 * fetcher ignores custom base URLs, so its account requests are constrained and rewritten here.
 */
function gatewayUsage(provider: Served): UsageProvider | undefined {
	const native =
		provider.catalog === "anthropic"
			? claudeUsageProvider
			: provider.catalog === "openai-codex"
				? openaiCodexUsageProvider
				: undefined;
	if (!native) return undefined;
	return {
		id: provider.id,
		supports: () => true,
		async fetchUsage(params, ctx) {
			const report = await native.fetchUsage(
				{
					...params,
					provider: native.id,
					baseUrl: undefined,
					credential: { type: "oauth", accessToken: provider.key },
				},
				{
					...ctx,
					fetch: (input, init) => {
						const url = new URL(
							typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
						);
						const allowed =
							provider.catalog === "anthropic"
								? url.origin === "https://api.anthropic.com" && url.pathname === "/api/oauth/usage"
								: url.origin === "https://chatgpt.com" && url.pathname.startsWith("/backend-api/wham/");
						if (!allowed) throw new Error("Unexpected OMP usage endpoint");
						return ctx.fetch(`${provider.account}${url.pathname}${url.search}`, { ...init, redirect: "error" });
					},
				},
			);
			return report
				? {
						...report,
						provider: provider.id,
						limits: report.limits.map(limit => ({
							...limit,
							id: `${provider.id}:${limit.id}`,
							scope: { ...limit.scope, provider: provider.id },
						})),
					}
				: null;
		},
	};
}

function providerConfig(provider: Served): ProviderConfig {
	const { api, credential, key } = provider;
	return {
		baseUrl: provider.url,
		api,
		// Whose rules its models follow; OMP knows the others by their API.
		type: provider.catalog === "openrouter" ? "openrouter" : undefined,
		// The gateway injects credentials. Anthropic needs OAuth framing even with a proxy key.
		apiKey: api === "anthropic-messages" ? `sk-ant-oat-${key}` : key,
		authHeader: true,
		nativeAuthApis: [api],
		usage: gatewayUsage(provider),
		headers: { "x-harness": "omp" },
		models: [
			...provider.models.map((model): ProviderModelConfig => {
				const known = getBundledModel(provider.catalog, model.id);
				const contextWindow = model.contextWindow ?? known?.contextWindow ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW;
				return {
					id: model.id,
					name: `${model.name ?? model.id} [${credential}]`,
					reasoning: model.reasoning ?? known?.reasoning,
					thinking: model.thinking ?? known?.thinking,
					input: model.input ?? known?.input ?? ["text"],
					cost: model.cost ?? known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow,
					// The gateway's provider ids match no catalog rule, so the bundled row names the larger window.
					maxContextWindow: known && resolveMaxContextWindow(known),
					maxTokens:
						model.maxTokens ?? known?.maxTokens ?? Math.min(contextWindow, discoveryDefaultMaxTokens(api)),
				};
			}),
			...(provider.judges ?? []).map((judge): ProviderModelConfig => {
				const contextWindow = judge.contextWindow ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW;
				return {
					id: judge.id,
					name: `${judge.name ?? judge.id} [${credential}]`,
					api: "openrouter-decisions",
					kind: "judge",
					baseUrl: openrouterDecisionsBaseUrl(provider.url),
					reasoning: false,
					input: ["text"],
					cost: judge.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow,
					maxTokens: judge.maxTokens ?? contextWindow,
				};
			}),
		],
	};
}

/** Offers the accounts to a chat. */
export function gatewayExtension(gateways: Gateways, settings: Settings): ExtensionFactory {
	const { providers } = gateways;
	// A factory, not bound instances: SDK children rebind it to their own API.
	return omp => {
		gateways.register((id, config) => omp.registerProvider(id, config));
		omp.on("before_agent_start", (_event, ctx) => {
			if (!ctx.model || !gateways.offers(ctx.model.provider))
				throw new Error(
					ctx.model && gatewayAccount(ctx.model.provider)
						? `${ctx.model.provider} is not among this chat's accounts now${gateways.problems.size ? ` (${gateways.why()})` : ""}; choose another model`
						: "Choose a gateway model for this session",
				);
			const available = ctx.modelRegistry.getAvailable();
			// OMP's own logins may have changed since the last turn.
			chainSources(settings, available);
			const search = new Map<string, Model>();
			for (const model of available) {
				if (!providers.has(model.provider) || !model.webSearch || !model.cost.input) continue;
				// It searches for any of its models, and the cheapest of hundreds is no good at it.
				if (model.webSearch === "openrouter") continue;
				const best = search.get(model.provider);
				if (!best || model.cost.input < best.cost.input) search.set(model.provider, model);
			}
			const name = ctx.sessionManager.getSessionName();
			const trace = {
				"x-harness": "omp",
				"x-session-id": ctx.sessionManager.getSessionId(),
				...(name ? { "x-agent-trace-name": encodeURIComponent(name) } : {}),
			};
			// Auxiliary roles can run without their own before_agent_start.
			const route = (model: Model) => {
				const provider = providers.get(model.provider);
				if (!provider) return;
				model.headers = { ...model.headers, ...trace };
				model.omitMaxOutputTokens = provider.api !== "anthropic-messages";
				const best = search.get(model.provider);
				if (model.webSearch && best) model.webSearchModel = `${best.provider}/${best.id}`;
			};
			route(ctx.model);
			for (const model of available) if (model !== ctx.model) route(model);
		});
	};
}
