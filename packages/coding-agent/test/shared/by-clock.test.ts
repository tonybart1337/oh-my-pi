/**
 * Contract: a message that was due, and that nobody typed just then, says so in the journal itself, also
 * when it waited behind a turn, was reworded by a command, or moved to another process while it waited.
 */
import { afterEach, expect, it, setSystemTime } from "bun:test";
import { scheduler as eventLoop } from "node:timers/promises";
import { AgentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { CreateAgentSessionResult } from "../../src/sdk";
import type { AgentSession } from "../../src/session/agent-session";
import type { SessionEntry } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";
import { control } from "../../src/shared/controls";
import { continueWork, Handoff } from "../../src/shared/handoff";
import { wakeBudget } from "../../src/shared/session-messages";
import type { OpenSpec } from "../../src/shared/types";
import { EventBus } from "../../src/utils/event-bus";
import { promptBegins, startedByClock } from "../../src/session/by-clock";
import { createExtensionSession, createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const answer = (text: string): MockResponse => ({ content: [text] });

/** A turn that stands still until it is let go. */
function held() {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const response = async (): Promise<MockResponse> => {
		reached.resolve();
		await gate.promise;
		return answer("first answer");
	};
	return { response, reached: reached.promise, letGo: gate.resolve };
}

const send = (session: AgentSession, id: string, text: string, mode = "queue") =>
	control(session, new AgentPauseGate(), { agentDir: "/agent" } as OpenSpec, {
		sessionId: session.sessionId,
		agentHome: "/agent",
		generation: 1,
		op: "prompt",
		id,
		mode,
		text,
		images: [],
	});

/** The user messages of a journal: their text, and whether they are marked. */
function said(entries: readonly SessionEntry[]) {
	return entries.flatMap(entry => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const { content, byClock, attribution } = entry.message;
		const text =
			typeof content === "string" ? content : content.map(part => ("text" in part ? part.text : "")).join("");
		return [[text, byClock ?? false, attribution]];
	});
}

async function settled(session: AgentSession) {
	while (session.isStreaming || session.queuedMessageCount > 0) await eventLoop.yield();
}

it("marks a job's message, not the user's, whichever was sent first", async () => {
	const turn = held();
	const { session, sessionManager } = createTestSession({
		responses: [turn.response, answer("a"), answer("b"), answer("c")],
	});
	const running = session.prompt("first");
	await turn.reached;
	expect((await send(session, "job-11112222", "nightly")).ok).toBe(true);
	expect((await send(session, "11112222-3333", "mine")).ok).toBe(true);
	turn.letGo();
	await running;
	await settled(session);
	expect((await send(session, "job-33334444", "nightly again")).ok).toBe(true);
	await settled(session);
	expect(said(sessionManager.getEntries())).toEqual([
		["first", false, "user"],
		["nightly", "job-11112222", "user"],
		["mine", false, "user"],
		["nightly again", "job-33334444", "user"],
	]);
});

it("does not let a job's message lift the limit on chats that wake each other, only the user's", async () => {
	const { session } = createTestSession({ responses: [answer("a"), answer("b")] });
	const budget = wakeBudget(session.sessionId);
	budget.sent("other");
	while (budget.spend("other"));
	expect((await send(session, "job-11112222", "nightly")).ok).toBe(true);
	await settled(session);
	expect(budget.spend("other")).toBe(false);
	expect((await send(session, "11112222-3333", "mine")).ok).toBe(true);
	await settled(session);
	expect(budget.spend("other")).toBe(true);
});

it("marks a message an extension sends for a job, idle and at work", async () => {
	const turn = held();
	const { session, sessionManager } = createTestSession({ responses: [turn.response, answer("a"), answer("b")] });
	const running = session.sendUserMessage("idle", { byClock: true });
	await turn.reached;
	await session.sendUserMessage("at work", { byClock: true, deliverAs: "followUp" });
	turn.letGo();
	await running;
	await settled(session);
	expect(said(sessionManager.getEntries())).toEqual([
		["idle", true, "user"],
		["at work", true, "user"],
	]);
});

it("marks what `/schedule` sends, and not the same words typed by the user", async () => {
	const { session, sessionManager } = createTestSession({ responses: [answer("a"), answer("b")] });
	session.scheduledPrompts.add("look", Date.now() - 1);
	session.scheduledPrompts.start();
	while (session.scheduledPrompts.prompts.length > 0) await eventLoop.yield();
	await settled(session);
	await session.prompt("look");
	expect(said(sessionManager.getEntries())).toEqual([
		["look", true, "user"],
		["look", false, "user"],
	]);
});

it("keeps the mark and the author of messages that wait while the chat moves", async () => {
	const { session, sessionManager } = createTestSession({
		sessionManager: "persisted",
		responses: [answer("first answer")],
	});
	await session.prompt("first");
	const queued = (content: string, more: object) => ({
		role: "user" as const,
		content,
		timestamp: Date.now(),
		attribution: "user" as const,
		...more,
	});
	session.agent.replaceQueues(
		[],
		[
			queued("nightly", { byClock: "job-11112222" }),
			queued("from an agent", { attribution: "agent" }),
			queued("mine", {}),
		],
	);
	await new Handoff(session, new AgentPauseGate(), () => false).write();
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	await session.dispose();

	const next = createTestSession({
		sessionManager: await SessionManager.open(file),
		responses: [answer("a"), answer("b"), answer("c")],
	});
	const buses = { eventBus: new EventBus(), subagentEventBus: new EventBus() } as unknown as CreateAgentSessionResult;
	await continueWork(next.session, buses, new AgentPauseGate());
	while (said(next.sessionManager.getEntries()).length < 4) await eventLoop.yield();
	await settled(next.session);
	expect(said(next.sessionManager.getEntries())).toEqual([
		["first", false, "user"],
		["nightly", "job-11112222", "user"],
		["from an agent", false, "agent"],
		["mine", false, "user"],
	]);
});

it("is by a clock before its message is journaled, and while an extension adds one of its own", async () => {
	const seen: [string, boolean][] = [];
	const { session, sessionManager } = await createExtensionSession(
		pi => {
			pi.on("before_agent_start", (event, ctx) => {
				seen.push([event.prompt, startedByClock(ctx.sessionManager as SessionManager)]);
				return { message: { customType: "note", content: "by the way", display: false, attribution: "user" } };
			});
			pi.on("turn_start", (_event, ctx) => {
				seen.push(["turn", startedByClock(ctx.sessionManager as SessionManager)]);
			});
		},
		{ responses: [answer("a"), answer("b"), answer("c")] },
	);
	await session.prompt("nightly", { byClock: "job-1" });
	// The last word in the journal is still the job's.
	await session.prompt("mine");
	await session.prompt("nightly again", { byClock: "job-2" });
	expect(seen).toEqual([
		["nightly", true],
		["turn", true],
		["mine", false],
		["turn", false],
		["nightly again", true],
		["turn", true],
	]);
	expect(startedByClock(sessionManager)).toBe(true);
});

it("is the user's again once they write in the middle of a job's turn, not when a job waits behind theirs", async () => {
	const first = held();
	const second = held();
	const { session, sessionManager } = createTestSession({ responses: [first.response, second.response, answer("c")] });
	const running = session.prompt("nightly", { byClock: "job-1" });
	await first.reached;
	expect(startedByClock(sessionManager)).toBe(true);
	expect((await send(session, "11112222-3333", "I am here")).ok).toBe(true);
	first.letGo();
	await second.reached;
	while (said(sessionManager.getEntries()).length < 2) await eventLoop.yield();
	expect(startedByClock(sessionManager)).toBe(false);
	expect((await send(session, "job-33334444", "nightly again")).ok).toBe(true);
	expect(startedByClock(sessionManager)).toBe(false);
	second.letGo();
	await running;
	await settled(session);
	expect(startedByClock(sessionManager)).toBe(true);
});

it("forgets a job's prompt that failed or was stopped before it began", async () => {
	for (const end of ["error", "abort"]) {
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const { session, sessionManager } = createTestSession({ responses: [answer("a"), answer("b")] });
		await session.prompt("mine");
		const getApiKey = session.modelRegistry.getApiKey.bind(session.modelRegistry);
		session.modelRegistry.getApiKey = async (...args) => {
			reached.resolve();
			await gate.promise;
			if (end === "error") throw new Error("no key");
			return getApiKey(...args);
		};
		const job = session.prompt("nightly", { byClock: "job-1" }).catch(() => {});
		await reached.promise;
		expect(startedByClock(sessionManager)).toBe(true);
		const stopped = end === "abort" ? session.abort() : undefined;
		gate.resolve();
		await Promise.all([job, stopped]);
		expect([end, startedByClock(sessionManager)]).toEqual([end, false]);
	}
});

it("is the user's once they have the agent continue after a job's turn that failed", async () => {
	for (const answered of [true, false]) {
		const { session, sessionManager } = createTestSession({
			responses: [answered ? answer("a") : { throw: new Error("no network") }, answer("b")],
		});
		await session.prompt("nightly", { byClock: "job-1" }).catch(() => {});
		await settled(session);
		expect(startedByClock(sessionManager)).toBe(true);
		await session.resume();
		while (
			sessionManager.getEntries().filter(entry => entry.type === "message" && entry.message.role === "assistant")
				.length < 2
		) {
			await eventLoop.yield();
		}
		await settled(session);
		expect([answered, startedByClock(sessionManager)]).toEqual([answered, false]);
		await session.dispose();
	}
});

it("goes by a queued message while its turn is set up, whoever sent the one before", async () => {
	const seen: unknown[] = [];
	const turn = held();
	const { session } = await createExtensionSession(
		pi => {
			pi.on("before_agent_start", (event, ctx) => {
				seen.push([event.prompt, startedByClock(ctx.sessionManager as SessionManager)]);
			});
		},
		{ responses: [turn.response, answer("b"), answer("c")] },
	);
	const running = session.prompt("mine");
	await turn.reached;
	expect((await send(session, "job-11112222", "nightly")).ok).toBe(true);
	expect((await send(session, "11112222-3333", "mine again")).ok).toBe(true);
	turn.letGo();
	await running;
	await settled(session);
	expect(seen).toEqual([
		["mine", false],
		["nightly", true],
		["mine again", false],
	]);
});

it("knows a user who writes after the computer's clock was set back", async () => {
	const { session, sessionManager } = createTestSession();
	const ends = promptBegins(sessionManager, true);
	const now = Date.now();
	setSystemTime(now - 3_600_000);
	try {
		sessionManager.appendMessage({ role: "user", content: "I am here", attribution: "user", timestamp: Date.now() });
		expect(startedByClock(sessionManager)).toBe(false);
	} finally {
		setSystemTime();
		ends();
		await session.dispose();
	}
});
