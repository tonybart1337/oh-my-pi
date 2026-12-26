/**
 * Contract: a message that was due, and that nobody typed just then, says so in the journal itself, also
 * when it waited behind a turn, was reworded by a command, or moved to another process while it waited.
 */
import { afterEach, expect, it } from "bun:test";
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
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";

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
