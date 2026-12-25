import { currentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { CollabUiRequestDraft } from "@oh-my-pi/pi-wire";
import { CollabController } from "../collab/controller";
import type { CollabHostSnapshot } from "../collab/registry";
import { createNoOpUIContext } from "../extensibility/extensions/noop-ui-context";
import type { ExtensionUIContext, ExtensionUIDialogOptions } from "../extensibility/extensions/types";
import { initializeExtensions } from "../modes/runtime-init";
import { AgentRegistry } from "../registry/agent-registry";
import type { CreateAgentSessionResult } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import { carriedWork } from "./handoff";
import { attachModes, modesOf } from "./modes";
import { aboutOf } from "./side-chat";
import type { OpenSpec } from "./types";

export interface HostedSession {
	instanceId: string;
	publication(): { snapshot: CollabHostSnapshot; url: string } | undefined;
	url(): Promise<string>;
	connected(): boolean;
	working(): boolean;
	inputRequired(): boolean;
	close(reason?: string): Promise<void>;
}

/** Ask's field-by-field fallback and tool approvals both use these selectors and editors. */
function guestUi(session: AgentSession, controller: CollabController, onDialog: () => void): ExtensionUIContext {
	const ui = createNoOpUIContext(() => false);
	ui.timeoutStartsOnPresentation = true;
	async function request(draft: CollabUiRequestDraft, options?: ExtensionUIDialogOptions): Promise<string | undefined> {
		const host = controller.host;
		if (!host || options?.secret) return undefined;
		const timeout = options?.timeout;
		const deadline = timeout === undefined ? undefined : new AbortController();
		const signal = deadline
			? options?.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal
			: options?.signal;
		let timer: Timer | undefined;
		try {
			const pending = host.requestGuestUi(draft, signal, {
				retainOnReconnect: true,
				ask: true,
				onPresented: deadline && (() => {
					options?.onTimeoutStart?.();
					timer = setTimeout(() => {
						options?.onTimeout?.();
						deadline.abort();
					}, timeout);
				}),
			});
			if (!pending) return undefined;
			onDialog();
			const result = await pending;
			return result.kind === "answered" ? result.value : undefined;
		} finally {
			clearTimeout(timer);
		}
	}
	ui.select = (title, items, options) => request({
		kind: "select",
		title,
		options: items.map(item => typeof item === "string" ? item : { label: item.label, description: item.description }),
		initialIndex: options?.initialIndex,
		selectionMarker: options?.selectionMarker,
		checkedIndices: options?.checkedIndices ? [...options.checkedIndices] : undefined,
		markableCount: options?.markableCount,
		helpText: options?.helpText,
		approval: options?.approval,
	}, options);
	ui.confirm = async (title, message, options) => (await request({
		kind: "select", title: `${title}\n\n${message}`, options: ["Yes", "No"], approval: true,
	}, options)) === "Yes";
	ui.editor = (title, prefill, options) => request({ kind: "editor", title, prefill }, options);
	ui.input = (title, placeholder, options) => request({
		kind: "editor", title: placeholder ? `${title}\n${placeholder}` : title,
	}, options);
	ui.notify = (message, level = "info") => session.emitNotice(level, message, "extension");
	return ui;
}

/** More of a plan than this is read in its file. */
const PLAN_CHARS = 32_000;

export async function hostSession(
	session: AgentSession,
	spec: OpenSpec,
	created: CreateAgentSessionResult,
): Promise<HostedSession> {
	const policy = { access: "control", relay: spec.relay } as const;
	const controller = new CollabController({
		pauseGate: currentPauseGate(),
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		eventBus: created.eventBus,
		subagentEventBus: created.subagentEventBus,
		showStatus: message => session.emitNotice("info", message, "collab"),
		turnPending: () => modesOf(session)?.turnPending ?? false,
	}, policy);
	const registry = AgentRegistry.global();
	const close = (reason = "session closed") => controller.shutdown(reason);
	let starting = true;
	let sends = 0;
	try {
		await controller.start(policy);
		// A session_start hook can itself need approval. Make the room attachable at that point,
		// but keep prompts gated by the controller until all startup hooks have returned.
		const dialog = Promise.withResolvers<void>();
		const uiContext = guestUi(session, controller, dialog.resolve);
		created.setToolUIContext(uiContext, true);
		if (!aboutOf(session.sessionManager.getEntriesView())) {
			await attachModes(
				session,
				async ({ options, planFilePath }, signal) => {
					const plan = await Bun.file(planFilePath).text();
					return uiContext.select(`Approve this plan?\n\n${plan.slice(0, PLAN_CHARS)}`, options, { signal, approval: true });
				},
				carriedWork(session.sessionManager.getEntriesView()) !== undefined,
			);
		}
		const sent = () => { sends--; };
		const startup = initializeExtensions(session, {
			mode: "rpc",
			uiContext,
			reportSendError: (action, error) => session.emitNotice("error", error.message, action),
			reportRuntimeError: error => session.emitNotice("error", error.error, error.event),
			trackExtensionSend: task => {
				sends++;
				void task.then(sent, sent);
			},
		}).then(() => controller.startupComplete()).finally(() => { starting = false; });
		await Promise.race([startup, dialog.promise]);
		if (starting) void startup.catch(error => session.emitNotice("error", String(error), "session_start"));
	} catch (error) {
		await close();
		throw error;
	}
	const working = (): boolean => {
		const jobs = session.asyncJobManager;
		return starting || sends > 0 || !!modesOf(session)?.turnPending || session.isRunActive || session.isBusyForSnapshot || session.isAborting ||
			session.isSessionTransitioning || session.queuedMessageCount > 0 || session.hasPendingWake ||
			!!controller.host?.inputRequired || !!jobs?.hasPendingDeliveries() || !!jobs?.getRunningJobs().length ||
			registry.list().some(ref => ref.kind !== "main" && ref.status === "running");
	};
	return {
		instanceId: controller.instanceId,
		publication: () => {
			const host = controller.host;
			if (!host || session.isSessionTransitioning) return undefined;
			return { snapshot: host.registrySnapshot(), url: host.link };
		},
		url: async () => {
			const host = await controller.start(policy);
			if (!host.relayConnected) throw new Error("Collab relay disconnected");
			return host.link;
		},
		connected: () => controller.host?.relayConnected ?? false,
		working,
		inputRequired: () => controller.host?.inputRequired ?? false,
		close,
	};
}
