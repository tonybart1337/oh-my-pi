import type { Model } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { resolveRoleSelection } from "../config/model-resolver";
import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import type { AgentRef, AgentRegistryApi } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { excludedAccounts, gatewayAccount, gatewayProvider } from "../session/gateway-accounts";
import type { SessionEntry } from "../session/session-entries";

/** Journals the accounts a chat may not use, so its choice survives sleep; `null` follows the profile. */
const ACCOUNTS_ENTRY = "gateway_accounts";

/** Every gateway account, and whether this chat may use it; `own` when it does not follow its profile. */
export function accounts({ settings, modelRegistry }: AgentSession) {
	const excluded = new Set(excludedAccounts(settings));
	const names = new Set(modelRegistry.getAll().flatMap(model => gatewayAccount(model.provider) ?? []));
	return {
		list: Array.from(names, name => ({ name, allowed: !excluded.has(name) })),
		own: settings.hasRuntimeOverride(cfgDisabledProviders),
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

/** Before the session picks its model: a resumed chat keeps the accounts chosen for it. */
export function restoreAccounts(settings: Settings, entries: readonly SessionEntry[]): void {
	const last = entries.findLast(entry => entry.type === "custom" && entry.customType === ACCOUNTS_ENTRY);
	if (last?.type === "custom" && Array.isArray(last.data)) apply(settings, last.data as string[]);
}

/** Whether `model`, by default the chat's own, is on an account the chat may no longer use. */
export function onExcludedAccount({ model: own, settings }: AgentSession, model = own): boolean {
	return !!model && cfgDisabledProviders.get(settings).includes(model.provider);
}

/** What can take over from `model`, best first: the same model on an allowed account, the default one, any. */
function allowedModels({ settings, modelRegistry }: AgentSession, model: Model | undefined): Model[] {
	const available = modelRegistry.getAvailable().filter(candidate => gatewayAccount(candidate.provider));
	return [
		...available.filter(candidate => candidate.id === model?.id),
		resolveRoleSelection(["default"], settings, available)?.model,
		available[0],
	].filter(candidate => candidate !== undefined);
}

export function allowedModel(session: AgentSession): Model | undefined {
	return allowedModels(session, session.model)[0];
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
