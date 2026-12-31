import type { Model } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { resolveRoleSelection } from "../config/model-resolver";
import { cfgDisabledProviders, cfgNoCreditsProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import type { AgentRef, AgentRegistryApi } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import {
	excludedAccounts,
	gatewayAccount,
	gatewayProvider,
	LOCAL_SOURCE,
	sourceOf,
	withoutCredits,
} from "../session/gateway-accounts";
import type { RetryFallbackChains } from "../session/retry-fallback-chains";
import type { SessionEntry } from "../session/session-entries";
import { cfgRetryFallbackChains } from "../session/settings";
import type { Source } from "./types";

/** Journals the accounts a chat may not use, so its choice survives sleep; `null` follows the profile. */
const ACCOUNTS_ENTRY = "gateway_accounts";
/** The same for the accounts whose credits it may not spend. */
const CREDITS_ENTRY = "gateway_no_credits";

/** Where a chat's models come from, in the order they are used, and what is wrong with a source now. */
interface ChatSources {
	readonly sources: readonly Pick<Source, "name">[];
	readonly problems: ReadonlyMap<string, string>;
	/** By provider id, what each gateway account is. */
	readonly providers?: ReadonlyMap<string, { readonly catalog: string }>;
}
const LOCAL_ONLY: ChatSources = { sources: [{ name: LOCAL_SOURCE }], problems: new Map() };
const chatSources = new WeakMap<Settings, ChatSources>();

export function setSources(settings: Settings, sources: ChatSources): void {
	chatSources.set(settings, sources);
}

const sourcesOf = (settings: Settings) => chatSources.get(settings) ?? LOCAL_ONLY;
const rankOf = (settings: Settings) => {
	const names = sourcesOf(settings).sources.map(({ name }) => name);
	return (provider: string) => names.indexOf(sourceOf(provider));
};

/** Those of `models` that come from the chat's sources, the first source's first. */
export function fromSources(settings: Settings, models: readonly Model[]): Model[] {
	const rank = rankOf(settings);
	return models.filter(model => rank(model.provider) >= 0).sort((a, b) => rank(a.provider) - rank(b.provider));
}

/**
 * Has the other sources take over, in the order of the list, when a whole source fails: the same model
 * there. That holds for a source picked by hand too, wherever it stands. Within a gateway, the gateway
 * itself goes on to the next account. What the profile says about a model or provider itself comes first.
 */
export function chainSources(settings: Settings, models: readonly Model[]): void {
	if (sourcesOf(settings).sources.length < 2) return;
	const rank = rankOf(settings);
	const own = (settings.underlyingValue(cfgRetryFallbackChains) ?? {}) as RetryFallbackChains;
	const providers = Array.from(new Set(fromSources(settings, models).map(model => model.provider)));
	const chains: RetryFallbackChains = {};
	for (const provider of providers) {
		const next = providers.filter(other => rank(other) !== rank(provider)).map(other => `${other}/*`);
		if (next.length) chains[`${provider}/*`] = [...next, ...(own.default ?? [])];
	}
	const all = { ...chains, ...own };
	if (!Bun.deepEquals(cfgRetryFallbackChains.get(settings), all)) cfgRetryFallbackChains.override(settings, all);
}

/** Only ChatGPT goes on with an account's credits by itself once its plan is used up. */
const hasCredits = (settings: Settings, account: string) =>
	sourcesOf(settings).providers?.get(gatewayProvider(account))?.catalog === "openai-codex";

/**
 * Every gateway account, whether this chat may use it and, where there can be any, its credits. `own` and
 * `ownCredits` when the chat does not follow its profile there.
 */
export function accounts({ settings, modelRegistry }: AgentSession) {
	const excluded = new Set(excludedAccounts(settings));
	const noCredits = new Set(withoutCredits(settings));
	const known = fromSources(settings, modelRegistry.getAll());
	const names = new Set(known.flatMap(model => gatewayAccount(model.provider) ?? []));
	return {
		list: Array.from(names, name => ({
			name,
			allowed: !excluded.has(name),
			...(hasCredits(settings, name) && { credits: !noCredits.has(name) }),
		})),
		own: settings.hasRuntimeOverride(cfgDisabledProviders),
		ownCredits: settings.hasRuntimeOverride(cfgNoCreditsProviders),
		problems: Array.from(sourcesOf(settings).problems, ([source, problem]) => ({ source, problem })),
	};
}

function apply(settings: Settings, excluded: readonly string[] | null): void {
	if (!excluded) return cfgDisabledProviders.clearOverride(settings);
	// The override replaces the profile's list, whose other providers stay off.
	const profile = (settings.underlyingValue(cfgDisabledProviders) ?? []) as string[];
	cfgDisabledProviders.override(settings, [
		...profile.filter(provider => !gatewayAccount(provider)),
		...excluded.map(gatewayProvider),
	]);
}

function applyCredits(settings: Settings, off: readonly string[] | null): void {
	if (off) cfgNoCreditsProviders.override(settings, off.map(gatewayProvider));
	else cfgNoCreditsProviders.clearOverride(settings);
}

/** Before the session picks its model: a resumed chat keeps what was chosen for it. */
export function restoreAccounts(settings: Settings, entries: readonly SessionEntry[]): void {
	const last = (type: string) => {
		const entry = entries.findLast(entry => entry.type === "custom" && entry.customType === type);
		return entry?.type === "custom" && Array.isArray(entry.data) ? (entry.data as string[]) : null;
	};
	const excluded = last(ACCOUNTS_ENTRY);
	const noCredits = last(CREDITS_ENTRY);
	if (excluded) apply(settings, excluded);
	if (noCredits) applyCredits(settings, noCredits);
}

/** Whether `model`, by default the chat's own, is on an account the chat may no longer use. */
export function onExcludedAccount({ model: own, settings }: AgentSession, model = own): boolean {
	return !!model && cfgDisabledProviders.get(settings).includes(model.provider);
}

/** What can take over from `model`, best first: the same model on an allowed account, the default one, any. */
function allowedModels({ settings, modelRegistry }: AgentSession, model: Pick<Model, "id"> | undefined): Model[] {
	const available = fromSources(settings, modelRegistry.getAvailable());
	return [
		...available.filter(candidate => candidate.id === model?.id),
		resolveRoleSelection(["default"], settings, available)?.model,
		available[0],
	].filter(candidate => candidate !== undefined);
}

export function allowedModel(
	session: AgentSession,
	model: Pick<Model, "id"> | undefined = session.model,
): Model | undefined {
	return allowedModels(session, model)[0];
}

const leaving = new WeakMap<AgentSession, Promise<void>>();

/** Moves the chat off an excluded account, once the turn running on it has ended. */
export function leaveExcludedAccount(session: AgentSession): Promise<void> {
	let left = leaving.get(session);
	if (!left) {
		left = (async () => {
			await session.waitForStreamEnd();
			const next = !session.isDisposed && onExcludedAccount(session) && allowedModel(session);
			if (next) await session.setModelTemporary(next);
		})().finally(() => leaving.delete(session));
		leaving.set(session, left);
	}
	return left;
}

/**
 * Keeps the chat and its agents off excluded accounts as the choice changes. An agent's whole run is
 * one turn, so it moves at its next request instead of at the end. Returns the unsubscribe function.
 */
export function followAccounts(session: AgentSession, registry: AgentRegistryApi): () => void {
	// Once per choice: an agent held to one exact model refuses, and would be asked again at every event.
	let asked = new WeakSet<AgentSessionHandle>();
	const move = ({ kind, id, session: agent }: AgentRef) => {
		if (kind !== "sub" || !agent || asked.has(agent) || !onExcludedAccount(session, agent.model)) return;
		asked.add(agent);
		const patterns = allowedModels(session, agent.model).map(model => `${model.provider}/${model.id}`);
		agent
			.applyAgentModelChange({ kind: id, patterns })
			.catch(error => logger.warn("An agent cannot leave an excluded account", { agent: id, error: String(error) }));
	};
	const stopSettings = cfgDisabledProviders.listen(session.settings, () => {
		leaveExcludedAccount(session).catch(error =>
			logger.warn("Cannot leave an excluded account", { error: String(error) }),
		);
		asked = new WeakSet();
		registry.list().forEach(move);
	});
	// An agent that was starting, or asleep, when the choice changed.
	const stopAgents = registry.onChange(({ ref }) => move(ref));
	return () => {
		stopSettings();
		stopAgents();
	};
}

/** Sets the accounts this chat and its agents may not use; false when that leaves none or names an unknown one. */
export function excludeAccounts(session: AgentSession, excluded: unknown): boolean {
	const known = new Set(accounts(session).list.map(account => account.name));
	if (excluded !== null) {
		if (!Array.isArray(excluded) || !excluded.every(name => known.has(name))) return false;
		if (new Set(excluded).size >= known.size) return false;
		// An account the gateway cannot reach just now is not on the client's list.
		excluded = [...excludedAccounts(session.settings).filter(name => !known.has(name)), ...new Set(excluded)];
	}
	session.sessionManager.appendCustomEntry(ACCOUNTS_ENTRY, excluded);
	apply(session.settings, excluded as string[] | null);
	return true;
}

/**
 * Sets the accounts whose credits this chat and its agents may not spend, from their next request on; `null`
 * follows the profile. False when it names an unknown account or one without credits.
 */
export function refuseCredits(session: AgentSession, off: unknown): boolean {
	const { settings } = session;
	const known = new Set(accounts(session).list.flatMap(({ name, credits }) => (credits === undefined ? [] : name)));
	if (off !== null) {
		if (!Array.isArray(off) || !off.every(name => known.has(name))) return false;
		// An account the gateway cannot reach just now is not on the client's list.
		off = [...withoutCredits(settings).filter(name => !known.has(name)), ...new Set(off)];
	}
	session.sessionManager.appendCustomEntry(CREDITS_ENTRY, off);
	applyCredits(settings, off as string[] | null);
	return true;
}
