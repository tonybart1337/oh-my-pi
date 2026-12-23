import type { Model } from "@oh-my-pi/pi-ai";
import { resolveRoleSelection } from "../config/model-resolver";
import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import type { AgentSession } from "../session/agent-session";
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

/** Whether the chat's own model is on an account it may no longer use. */
export function onExcludedAccount({ model, settings }: AgentSession): boolean {
	return !!model && cfgDisabledProviders.get(settings).includes(model.provider);
}

/** The same model on an allowed account, else the default one, else any. */
export function allowedModel({ model, settings, modelRegistry }: AgentSession): Model | undefined {
	const available = modelRegistry.getAvailable().filter(candidate => gatewayAccount(candidate.provider));
	return (
		available.find(candidate => candidate.id === model?.id) ??
		resolveRoleSelection(["default"], settings, available)?.model ??
		available[0]
	);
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
