import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { getModelDbPath, sharedSessionState } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import { pickDefaultAvailableModel, resolveAllowedModels, resolveRoleSelection } from "../config/model-resolver";
import { parseModelString } from "../config/model-selector";
import { cfgEnabledModels } from "../config/model-settings";
import { Settings } from "../config/settings";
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
import { LOCAL_SOURCE, OWN_SOURCE } from "../session/gateway-accounts";
import { SessionManager } from "../session/session-manager";
import { createPersistedSubagentReviverFactory } from "../task/persisted-revive";
import { cfgTaskAgentIdleTtlMs } from "../task/settings";
import {
	allowedModel,
	chainSources,
	followAccounts,
	fromSources,
	onExcludedAccount,
	restoreAccounts,
	setSources,
} from "./accounts";
import { aboutOf, SIDE_CHAT_ENTRY, sideChatModel, sideChatOptions } from "./side-chat";
import { gatewayExtension, Gateways } from "./sources";
import type { OpenSpec } from "./types";

/**
 * What a chat starts on when OMP cannot tell: the model `last` on another account, the default role's,
 * else OMP's pick of the own logins or the first of the first source.
 */
async function startModel(
	agentDir: string,
	settings: Settings,
	gateways?: Gateways,
	last?: string,
): Promise<Model | undefined> {
	const storage = await discoverAuthStorage(agentDir, { settings });
	try {
		const cacheDbPath = getModelDbPath(agentDir);
		const registry = new ModelRegistry(storage, path.join(agentDir, "models.yml"), { settings, cacheDbPath });
		gateways?.register((id, config) => registry.registerProvider(id, config, "sources"));
		const allowed = await resolveAllowedModels(registry, settings);
		const models = gateways ? fromSources(settings, allowed) : allowed;
		const id = last?.slice(last.indexOf("/") + 1);
		return (
			models.find(model => model.id === id) ??
			resolveRoleSelection(["default"], settings, models)?.model ??
			(gateways?.providers.size ? models[0] : pickDefaultAvailableModel(models))
		);
	} finally {
		storage.close();
	}
}

/** The chat may use the models of `gateways`, and of OMP's own logins what the profile's settings allow. */
function allowModels(settings: Settings, gateways: Gateways, own: boolean): void {
	const listed = (settings.underlyingValue(cfgEnabledModels) ?? []) as string[];
	if (own && !listed.length) return;
	const served = Array.from(gateways.providers.keys(), id => `${id}/**`);
	cfgEnabledModels.override(settings, own ? [...served, ...listed] : served);
}

/** Open within the host's session scope; the host owns UI binding and disposal. */
export async function openSession(spec: OpenSpec): Promise<CreateAgentSessionResult> {
	if (!sharedSessionState()) throw new Error("Shared session requires a host scope");
	const { cwd, agentDir, resume, sources } = spec;
	const own = sources.some(({ name }) => name === OWN_SOURCE);
	// In a shared scope init uses loadIsolated and publishes it only to this root's legacy readers.
	const loading = Settings.init({ cwd, agentDir, overrides: { "startup.quiet": true } });
	const gateways = new Gateways(sources, spec.profile);
	const beside = own && sources.some(({ gateway }) => gateway);
	const [settings] = await Promise.all([
		loading,
		gateways.open(beside ? loading.then(async settings => !!(await startModel(agentDir, settings))) : false),
	]);
	if (!gateways.providers.size && !own) {
		throw new Error(`Missing gateway model catalog: ${gateways.why()}`);
	}
	const several = sources.length > 1;
	const known = gateways.providers.size;
	setSources(settings, gateways);
	const served = gateways.providers.size > 0 || beside;
	if (served) {
		allowModels(settings, gateways, own);
		const judge = settings.getModelRole("judge") ? undefined : gateways.judge();
		settings.overrideModelRoles({ web: "web/hosted", ...(judge && { judge }) });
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
		if (served) restoreAccounts(settings, manager.getEntriesView());
		if (spec.about) manager.appendCustomEntry(SIDE_CHAT_ENTRY, { about: spec.about.id });
		const about = aboutOf(manager.getEntriesView());
		const options: CreateAgentSessionOptions = {
			cwd,
			agentDir,
			settings,
			sessionManager: manager,
			extensions: served ? [gatewayExtension(gateways, settings)] : [],
			...(about ? sideChatOptions(about) : undefined),
			interactivePrompts: true,
			backgroundLifecycle: "externalHost",
			autoTitle: true,
		};
		try {
			result = await createAgentSession(options);
		} catch (error) {
			// The login or the source its last model came from is gone or away.
			if ((!own && !several) || !(error instanceof SessionModelRestoreError)) throw error;
			const last = manager.getEntriesView().findLast(entry => entry.type === "model_change");
			const model = await startModel(
				agentDir,
				settings,
				gateways,
				last?.type === "model_change" ? last.model : undefined,
			);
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
		if (served) {
			chainSources(settings, session.modelRegistry.getAvailable());
			session.addDisposer(followAccounts(session, AgentRegistry.global()));
			const usable = fromSources(settings, session.modelRegistry.getAvailable());
			const wanted = settings.getModelRole("default");
			// OMP does not know the order of the sources, so its own pick may be from the last one.
			const picked = several && !resume && !resolveRoleSelection(["default"], settings, usable);
			const allowed = session.model && gateways.offers(session.model.provider);
			// Saved selectors use exact lookup and can bypass enabledModels and disabledProviders on resumes.
			if (picked || !allowed || onExcludedAccount(session)) {
				const id = picked ? wanted && parseModelString(wanted)?.id : session.model?.id;
				const selected = allowedModel(session, id ? { id } : undefined);
				if (!selected)
					throw new Error(
						[result.modelFallbackMessage ?? "No model available", gateways.why()].filter(Boolean).join("; "),
					);
				await session.setModelTemporary(selected);
			}
			gateways.onLate = () => {
				if (session.isDisposed) return;
				allowModels(settings, gateways, own);
				gateways.register((id, config) => session.modelRegistry.registerProvider(id, config, "sources"));
				chainSources(settings, session.modelRegistry.getAvailable());
			};
			if (gateways.providers.size !== known) gateways.onLate();
		} else if (!session.model) {
			throw new Error("This chat has no model to use. Sign in to a provider under Accounts first.");
		}
		if (spec.about) {
			const start = sideChatModel(session);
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
