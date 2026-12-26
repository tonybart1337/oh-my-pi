/**
 * Moves one chat to another omp while it works. Its agents are held between steps by the chat's pause
 * gate, what only this process knows (who was working, what was queued, what was switched on) goes into
 * the journal, and the session ends as one whose process exits. Whoever opens the journal next goes on
 * from there ({@link continueWork}), also when that is much later. Other chats here are not touched.
 */
import type { AgentMessage, AgentPauseGate } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import { lookup } from "../config/registry";
import { heldShellProcesses } from "../exec/bash-executor";
import { type AgentRef, AgentRegistry } from "../registry/agent-registry";
import type { CreateAgentSessionResult } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { hasRestorableTurn, recordSessionActivation, SESSION_ACTIVATION_CUSTOM_TYPE } from "../session/exit-diagnostics";
import type { SessionEntry } from "../session/session-entries";
import { SessionManager } from "../session/session-manager";
import { collectSubSessions } from "../session/sub-sessions";
import { restoreSession, SUBAGENT_REACTIVATION_CUSTOM_TYPE } from "../task/restore";
import { toggles } from "./controls";

const HANDOFF = "shared-handoff";
/** How long agents may stand still for the last of them to finish its step. */
const HOLD_MS = 90_000;
/** How long they work on before the next try, when one did not. */
const RETRY_MS = 30_000;
/** Told to move at once, what still runs after this is cut off. */
const NOW_MS = 10_000;
/** The app asks every second or so; when it stops, the agents go on here. */
const ABANDONED_MS = 15_000;
/** Calls that only wait for other agents: cut off, the restored agent waits again. */
const WAITING_TOOLS: Record<string, true> = { wait: true, task: true };

/** What the journal does not hold otherwise. */
interface Carried {
	/** The user had paused the agents. */
	paused: boolean;
	/** Extensions switched on for this session only. */
	enabled: string[];
	steering: AgentMessage[];
	followUp: AgentMessage[];
}

interface Worker {
	/** Empty for the chat's own agent. */
	id: string;
	parentId?: string;
	sessionFile?: string;
	session: AgentSessionHandle;
}

function workers(session: AgentSession, refs: readonly AgentRef[]): Worker[] {
	const all: Worker[] = session.isStreaming ? [{ id: "", session }] : [];
	for (const ref of refs) {
		if (ref.kind !== "sub" || ref.status !== "running" || !ref.session) continue;
		all.push({ id: ref.id, parentId: ref.parentId, sessionFile: ref.sessionFile ?? undefined, session: ref.session });
	}
	return all;
}

/** The calls an agent is in, as a person would name them. */
function runningCalls({ session }: Worker): { tool: string; text: string }[] {
	const { messages, pendingToolCalls } = session.agent.state;
	const calls: { tool: string; text: string }[] = [];
	for (let i = messages.length - 1; i >= 0 && calls.length < pendingToolCalls.size; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || !pendingToolCalls.has(block.id)) continue;
			const command = isRecord(block.arguments) ? block.arguments.command : undefined;
			calls.push({ tool: block.name, text: typeof command === "string" ? command.trim().split("\n")[0]!.slice(0, 120) : block.name });
		}
	}
	return calls;
}

const named = ({ id }: Worker, text: string) => (id ? `${id}: ${text}` : text);

/** Work a pause does not bring to an end, so the agents go on meanwhile. */
async function longWork(session: AgentSession, inputRequired: boolean): Promise<string[]> {
	const found: string[] = [];
	if (inputRequired) found.push("your answer");
	if (session.isCompacting) found.push("compaction");
	const all = workers(session, AgentRegistry.global().list());
	for (const worker of all) {
		// A cell cannot end while the agents it started are held.
		const cell = runningCalls(worker).some(call => call.tool === "eval");
		if (cell && all.some(other => other.id && (other.parentId ?? "Main") === (worker.id || "Main"))) {
			found.push(named(worker, "eval with agents in it"));
		}
		// Its copy of the project ends with its run.
		if (worker.sessionFile && (await SessionManager.peekSessionInit(worker.sessionFile))?.init?.isolated) {
			found.push(named(worker, "works in its own copy of the project"));
		}
	}
	// Started with `nohup`, a process outlives this one, and the agent finds it again.
	const outliving = new Set(heldShellProcesses(session.sessionId).flatMap(process => (process.detached ? [process.pid] : [])));
	for (const job of session.asyncJobManager?.getRunningJobs() ?? []) {
		if (job.type === "task") {
			// A `/tan` copy reports to the user when its run ends, not through `yield`: a restore cannot finish it.
			if (job.request !== undefined) found.push(`${job.agentId ?? job.id}: works in the background`);
			continue;
		}
		const pids = job.process?.pids() ?? [];
		if (!pids.length || !pids.every(pid => outliving.has(pid))) found.push(job.label);
	}
	return found;
}

/** What held agents still have to finish: a started call, or a reply being written. */
function steps(session: AgentSession): string[] {
	const found: string[] = [];
	for (const worker of workers(session, AgentRegistry.global().list())) {
		if (worker.session.agent.isPaused) continue;
		const calls = runningCalls(worker);
		if (!calls.length) found.push(named(worker, "a reply"));
		else for (const call of calls) if (!WAITING_TOOLS[call.tool]) found.push(named(worker, call.text));
	}
	return found;
}

/** A result or message on its way to an agent, which only takes it in while it works. */
function undelivered(session: AgentSession): boolean {
	const refs = AgentRegistry.global().list();
	return (
		!!session.asyncJobManager?.hasPendingDeliveries() ||
		session.yieldQueue.has() ||
		session.ircWakesPending ||
		workers(session, refs).some(({ id, session: agent }) => id && refs.some(from => agent.hasQueuedIrcFrom(from.id)))
	);
}

/** Brings a chat to a point where it can move. Driven by the app asking; it lets go when the app stops. */
export class Handoff {
	#release: (() => void) | undefined;
	#heldAt = 0;
	#retryAt = 0;
	#abandoned: Timer | undefined;

	constructor(
		readonly session: AgentSession,
		readonly gate: AgentPauseGate,
		readonly inputRequired: () => boolean,
	) {}

	/** What is still waited for; empty once the chat stands still and may be written down. `now` cuts off the rest. */
	async waitingFor(now: boolean): Promise<string[]> {
		clearTimeout(this.#abandoned);
		this.#abandoned = setTimeout(() => this.cancel(), ABANDONED_MS);
		if (!this.#release) {
			const long = now ? [] : await longWork(this.session, this.inputRequired());
			if (long.length) return long;
			if (!now && Date.now() < this.#retryAt) return steps(this.session);
			this.#release = this.gate.hold();
			this.#heldAt = Date.now();
		}
		const until = Date.now() + 1_000;
		for (;;) {
			const left = steps(this.session);
			if (!left.length && !undelivered(this.session)) return left;
			const held = Date.now() - this.#heldAt;
			if (now && held >= NOW_MS) return [];
			if (!now && (!left.length || held >= HOLD_MS)) {
				this.#letGo(left.length ? RETRY_MS : 2_000);
				return left.length ? left : ["a message between agents"];
			}
			if (Date.now() >= until) return left.length ? left : ["a message between agents"];
			await Bun.sleep(50);
		}
	}

	#letGo(pauseMs: number): void {
		this.#release?.();
		this.#release = undefined;
		this.#retryAt = Date.now() + pauseMs;
	}

	/** The agents go on in this process. */
	cancel(): void {
		clearTimeout(this.#abandoned);
		this.#letGo(0);
	}

	/** Writes down what the next host needs. The session must be disposed as an exiting process right after. */
	async write(): Promise<void> {
		clearTimeout(this.#abandoned);
		const { session, gate } = this;
		const { agent, sessionManager } = session;
		// What comes due from here on is the next host's to send.
		session.scheduledPrompts.stop();
		const taken = agent.withdrawUndeliveredQueuedMessages();
		const carried: Carried = {
			paused: gate.userPaused,
			enabled: toggles(session).flatMap(toggle => (toggle.enabled ? [toggle.name] : [])),
			steering: [...taken.steering, ...agent.peekSteeringQueue()],
			followUp: [...taken.followUp, ...agent.peekFollowUpQueue()],
		};
		agent.replaceQueues([], []);
		// restoreSession brings back the subagents named after the activation before its own.
		recordSessionActivation(sessionManager);
		for (const { id } of workers(session, AgentRegistry.global().list())) {
			if (id) sessionManager.appendCustomEntry(SUBAGENT_REACTIVATION_CUSTOM_TYPE, id);
		}
		sessionManager.appendCustomEntry(HANDOFF, carried);
		await sessionManager.flush();
	}
}

/** What was written down and not picked up yet. */
export function carriedWork(entries: readonly SessionEntry[]): Carried | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) return undefined;
		if (entry.customType === HANDOFF) return entry.data as Carried;
	}
	return undefined;
}

async function send(session: AgentSession, message: AgentMessage, streamingBehavior: "steer" | "followUp"): Promise<void> {
	if (message.role === "custom") {
		const { customType, content, display, details, attribution } = message;
		await session.sendCustomMessage(
			{ customType, content, display, details, attribution },
			{ triggerTurn: true, deliverAs: streamingBehavior },
		);
	} else if (message.role === "user") {
		const { content, attribution, byClock } = message;
		const parts = typeof content === "string" ? [] : content;
		const images = parts.filter(part => part.type === "image");
		const text = typeof content === "string" ? content : parts.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		await session.prompt(text, { images, expandPromptTemplates: false, streamingBehavior, attribution, byClock });
	}
}

/** What the app knows of a chat whose host was too old to hand it over, and was paused and ended instead. */
export interface CutOff {
	/** When that host opened the chat (epoch ms). */
	since: number;
	paused: boolean;
	enabled: string[];
}

/** The subagents a chat's ended host left inside a turn. One that had yielded is done, though no answer follows. */
async function cutOffAgents(session: AgentSession, since: number): Promise<string[]> {
	const file = session.sessionFile;
	if (!file) return [];
	return Object.values(await collectSubSessions(file)).flatMap(({ agentId, aborted, entries }) => {
		const messages = entries.flatMap(entry => (entry.type === "message" ? [entry] : []));
		if (aborted || !hasRestorableTurn(entries) || Date.parse(messages.at(-1)?.timestamp ?? "") < since) return [];
		const last = messages.findLast(entry => entry.message.role === "assistant")?.message;
		const yielded = last?.role === "assistant" && last.content.some(block => block.type === "toolCall" && block.name === "yield");
		return yielded ? [] : [agentId];
	});
}

/** Goes on with what a chat was doing when its last host handed it over, or was cut off; nothing for any other chat. */
export async function continueWork(session: AgentSession, created: CreateAgentSessionResult, gate: AgentPauseGate, cutOff?: CutOff): Promise<void> {
	const { sessionManager } = session;
	let carried = carriedWork(sessionManager.getEntriesView());
	if (!carried && cutOff) {
		const agents = await cutOffAgents(session, cutOff.since);
		recordSessionActivation(sessionManager);
		for (const id of agents) sessionManager.appendCustomEntry(SUBAGENT_REACTIVATION_CUSTOM_TYPE, id);
		carried = { paused: cutOff.paused, enabled: cutOff.enabled, steering: [], followUp: [] };
	}
	if (!carried) return;
	recordSessionActivation(sessionManager);
	if (carried.paused) gate.pause();
	for (const name of carried.enabled) lookup(`${name}.enabled`)?.override(session.settings, true);
	const { turn } = await restoreSession(session, {
		eventBus: created.eventBus,
		subagentEventBus: created.subagentEventBus,
	});
	if (turn) {
		session.agent.replaceQueues(carried.steering, carried.followUp);
		return;
	}
	// The turn had ended with these still queued: the first starts the next one.
	const failed = (error: unknown) => session.emitNotice("error", String(error), "handoff");
	for (const message of carried.steering) void send(session, message, "steer").catch(failed);
	for (const message of carried.followUp) void send(session, message, "followUp").catch(failed);
}
