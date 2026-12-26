import * as path from "node:path";
import { claudeUsageProvider, openaiCodexUsageProvider, type UsageProvider } from "@oh-my-pi/pi-ai";
import { resolveMaxContextWindow } from "@oh-my-pi/pi-catalog/compat/context-window";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { getModelDbPath, logger, sharedSessionState } from "@oh-my-pi/pi-utils";
import { DISCOVERY_DEFAULT_CONTEXT_WINDOW, discoveryDefaultMaxTokens } from "../config/model-discovery";
import { ModelRegistry } from "../config/model-registry";
import { pickDefaultAvailableModel, resolveAllowedModels, resolveRoleSelection } from "../config/model-resolver";
import { cfgEnabledModels } from "../config/model-settings";
import { Settings } from "../config/settings";
import type { ExtensionFactory, ProviderModelConfig } from "../extensibility/extensions/types";
import { cfgGoalContinuationModes } from "../goals/settings";
import { RPC_GOAL_CONTINUATION_MODE } from "../modes/rpc/rpc-goal";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { AgentRegistry } from "../registry/agent-registry";
import {
	createAgentSession,
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	discoverAuthStorage,
	SessionModelRestoreError,
} from "../sdk";
import { SessionManager } from "../session/session-manager";
import { createPersistedSubagentReviverFactory } from "../task/persisted-revive";
import { cfgTaskAgentIdleTtlMs } from "../task/settings";
import { allowedModel, followAccounts, onExcludedAccount, restoreAccounts } from "./accounts";
import { aboutOf, SIDE_CHAT_ENTRY, sideChatModel, sideChatOptions } from "./side-chat";
import type { Gateway, OpenSpec } from "./types";

interface GatewayProvider {
	id: string;
	credential: string;
	catalog: string;
	api: "anthropic-messages" | "openai-responses" | "openai-completions";
	basePath: string;
	models: Array<
		Pick<ProviderModelConfig, "id"> &
			Partial<Pick<ProviderModelConfig, "name" | "reasoning" | "input" | "contextWindow" | "maxTokens">>
	>;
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

async function discover(origin: string, tenant: string, key?: string): Promise<GatewayProvider[]> {
	const [profile, credential] = tenant.split(":");
	const url = new URL(
		`${credential ? accountPath(profile, credential, !!key) : `/t/${profile}`}/agent/models`,
		origin,
	);
	if (!credential) url.searchParams.set("harness", "omp");
	const snapshot = process.env.AGENT_OMP_POOL_GATEWAY ? process.env.AGENTGW_CATALOG : undefined;
	let catalog: GatewayCatalog;
	if (snapshot) {
		catalog = JSON.parse(snapshot);
	} else {
		const response = await fetch(url, {
			redirect: "error",
			signal: AbortSignal.timeout(35_000),
			headers: key ? { Authorization: `Bearer ${key}` } : {},
		});
		if (!response.ok) throw new Error(`${tenant}: gateway returned HTTP ${response.status}`);
		catalog = (await response.json()) as GatewayCatalog;
	}
	const details = catalog.errors?.map(error => `${error.credential}: ${error.message}`).join("; ");
	if (catalog.version !== 1 || !catalog.providers?.length) {
		throw new Error(`${tenant}: ${details || "no supported OMP providers"}`);
	}
	for (const provider of catalog.providers) {
		const route = new URL(provider.basePath, origin);
		const base = snapshot ? `/t/${profile}` : accountPath(profile, provider.credential, !!key);
		if (
			!provider.id.startsWith("agentgw-") ||
			!provider.credential ||
			(credential && provider.credential !== credential) ||
			route.origin !== origin ||
			!`${decodeURIComponent(route.pathname)}/`.startsWith(`${base}/`) ||
			!["anthropic-messages", "openai-responses", "openai-completions"].includes(provider.api) ||
			!provider.models.length ||
			provider.models.some(model => !model.id)
		) {
			throw new Error(`${tenant}: invalid OMP gateway provider`);
		}
	}
	if (details) logger.warn("Gateway credentials unavailable", { tenant, details });
	return catalog.providers;
}

async function discoverProviders(
	profile: string,
	gateway: Gateway,
	key?: string,
): Promise<Map<string, GatewayProvider>> {
	const origin = new URL(gateway.url).origin;
	const tenants = process.env.AGENT_OMP_POOL_GATEWAY ? [profile] : gateway.tenants;
	const results = await Promise.allSettled(tenants.map(tenant => discover(origin, tenant, key)));
	const providers = new Map<string, GatewayProvider>();
	const errors: string[] = [];
	for (const result of results) {
		if (result.status === "rejected") errors.push(String(result.reason));
		else for (const provider of result.value) providers.set(provider.id, provider);
	}
	if (!providers.size) throw new Error(`Missing gateway model catalog: ${errors.join("; ")}`);
	if (errors.length) logger.warn("Gateway discovery incomplete", { errors });
	return providers;
}

/**
 * Subscription quotas for one gateway credential: OMP's own Claude and Codex parsers, sent only
 * `key`, a placeholder or the gateway's own, to the credential-scoped gateway, which injects the real bearer. Codex's
 * fetcher ignores custom base URLs, so its account requests are constrained and rewritten here.
 */
function gatewayUsage(origin: string, provider: GatewayProvider, key: string): UsageProvider | undefined {
	const native =
		provider.catalog === "anthropic"
			? claudeUsageProvider
			: provider.catalog === "openai-codex"
				? openaiCodexUsageProvider
				: undefined;
	if (!native) return undefined;
	const tenantPath = provider.basePath.replace(/\/backend-api\/codex\/?$/, "");
	return {
		id: provider.id,
		supports: () => true,
		async fetchUsage(params, ctx) {
			const report = await native.fetchUsage(
				{
					...params,
					provider: native.id,
					baseUrl: undefined,
					credential: { type: "oauth", accessToken: key },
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
						return ctx.fetch(new URL(tenantPath + url.pathname + url.search, origin), init);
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

function gatewayExtension(
	origin: string,
	providers: ReadonlyMap<string, GatewayProvider>,
	key = STUB,
): ExtensionFactory {
	// A factory, not bound instances: SDK children rebind it to their own API.
	return omp => {
		for (const provider of providers.values()) {
			const { api, credential } = provider;
			omp.registerProvider(provider.id, {
				baseUrl: new URL(provider.basePath, origin).href,
				api,
				// The gateway injects credentials. Anthropic needs OAuth framing even with a proxy key.
				apiKey: api === "anthropic-messages" ? `sk-ant-oat-${key}` : key,
				authHeader: true,
				nativeAuthApis: [api],
				usage: gatewayUsage(origin, provider, key),
				headers: { "x-harness": "omp" },
				models: provider.models.map((model): ProviderModelConfig => {
					const known = getBundledModel(provider.catalog, model.id);
					const contextWindow = model.contextWindow ?? known?.contextWindow ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW;
					return {
						id: model.id,
						name: `${model.name ?? model.id} [${credential}]`,
						reasoning: model.reasoning ?? known?.reasoning,
						thinking: known?.thinking,
						input: model.input ?? known?.input ?? ["text"],
						cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow,
						// The gateway's provider ids match no catalog rule, so the bundled row names the larger window.
						maxContextWindow: known && resolveMaxContextWindow(known),
						maxTokens:
							model.maxTokens ?? known?.maxTokens ?? Math.min(contextWindow, discoveryDefaultMaxTokens(api)),
					};
				}),
			});
		}
		omp.on("before_agent_start", (_event, ctx) => {
			if (!ctx.model || !providers.has(ctx.model.provider))
				throw new Error("Choose a gateway model for this session");
			const available = ctx.modelRegistry.getAvailable();
			const search = new Map<string, Model>();
			for (const model of available) {
				if (!providers.has(model.provider) || !model.webSearch || !model.cost.input) continue;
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

/** What a chat on own logins starts on: the default role's model, else OMP's pick of those available. */
async function ownModel(agentDir: string, settings: Settings): Promise<Model | undefined> {
	const storage = await discoverAuthStorage(agentDir, { settings });
	try {
		const cacheDbPath = getModelDbPath(agentDir);
		const registry = new ModelRegistry(storage, path.join(agentDir, "models.yml"), { settings, cacheDbPath });
		const models = await resolveAllowedModels(registry, settings);
		return resolveRoleSelection(["default"], settings, models)?.model ?? pickDefaultAvailableModel(models);
	} finally {
		storage.close();
	}
}

async function readKey(path: string): Promise<string> {
	const file = Bun.file(path);
	if ((await file.stat()).mode & 0o077) throw new Error(`Others can read the gateway key ${path}; chmod 600 it`);
	const key = (await file.text()).trim();
	if (!key) throw new Error(`The gateway key ${path} is empty`);
	return key;
}

/** Open within the host's session scope; the host owns UI binding and disposal. */
export async function openSession(spec: OpenSpec): Promise<CreateAgentSessionResult> {
	if (!sharedSessionState()) throw new Error("Shared session requires a host scope");
	const { cwd, agentDir, resume, gateway } = spec;
	const key = gateway?.keyFile && (await readKey(gateway.keyFile));
	// In a shared scope init uses loadIsolated and publishes it only to this root's legacy readers.
	const [settings, providers] = await Promise.all([
		Settings.init({ cwd, agentDir, overrides: { "startup.quiet": true } }),
		gateway && discoverProviders(spec.profile, gateway, key),
	]);
	if (providers) {
		cfgEnabledModels.override(
			settings,
			Array.from(providers.keys(), id => `${id}/**`),
		);
		settings.overrideModelRoles({ web: "web/hosted" });
	}
	// Goals go on by themselves here, as in a terminal; see `modes.ts`.
	cfgGoalContinuationModes.override(settings, ["interactive", RPC_GOAL_CONTINUATION_MODE]);
	const manager = resume
		? await SessionManager.open(resume, path.dirname(resume), undefined, { initialCwd: cwd, throwIfMissing: true })
		: SessionManager.create(cwd, await SessionManager.getDefaultSessionDirAsync(cwd, agentDir));
	let result: CreateAgentSessionResult | undefined;
	try {
		if (path.resolve(manager.getCwd()) !== path.resolve(cwd)) {
			throw new Error("Resume session belongs to a different cwd");
		}
		if (providers) restoreAccounts(settings, manager.getEntriesView());
		if (spec.about) manager.appendCustomEntry(SIDE_CHAT_ENTRY, { about: spec.about.id });
		const about = aboutOf(manager.getEntriesView());
		const options: CreateAgentSessionOptions = {
			cwd,
			agentDir,
			settings,
			sessionManager: manager,
			extensions: gateway && providers ? [gatewayExtension(gateway.url, providers, key)] : [],
			...(about ? sideChatOptions(about) : undefined),
			interactivePrompts: true,
			backgroundLifecycle: "externalHost",
			autoTitle: true,
		};
		try {
			result = await createAgentSession(options);
		} catch (error) {
			// The login its last model came from is gone, or the profile left the gateway.
			if (gateway || !(error instanceof SessionModelRestoreError)) throw error;
			const model = await ownModel(agentDir, settings);
			if (!model) throw error;
			result = await createAgentSession({ ...options, model });
		}
		const { session } = result;
		// Brings back subagents an earlier host of this chat had; the lifecycle here is the chat's own.
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session,
				authStorage: session.modelRegistry.authStorage,
				modelRegistry: session.modelRegistry,
				settings,
				enableLsp: true,
				eventBus: result.eventBus,
				subagentEventBus: result.subagentEventBus,
			}),
			() => Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(settings)) || 0),
		);
		// Edits to the profile's settings, from the browser or a terminal, reach a chat that is already open.
		settings.startWatching();
		session.addDisposer(() => settings.stopWatching());
		if (providers) {
			session.addDisposer(followAccounts(session, AgentRegistry.global()));
			// Saved selectors use exact lookup and can bypass enabledModels and disabledProviders on resumes.
			if (!session.model || !providers.has(session.model.provider) || onExcludedAccount(session)) {
				const selected = allowedModel(session);
				if (!selected) throw new Error(result.modelFallbackMessage ?? "No gateway model available");
				await session.setModelTemporary(selected);
			}
		} else if (!session.model) {
			throw new Error("This chat has no model to use. Sign in to a provider under Accounts first.");
		}
		if (spec.about) {
			const start = sideChatModel(session, !!gateway);
			if (start) await session.setModelTemporary(start.model, start.thinkingLevel);
			if (spec.about.title) await session.setSessionName(`About ${spec.about.title}`, "user");
		}
		if (!resume) await manager.ensureOnDisk();
		return result;
	} catch (error) {
		if (result) await result.session.dispose();
		else await manager.close();
		throw error;
	}
}
