import { describe, expect, it } from "bun:test";
import { AgentPauseGate } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { Settings } from "../../src/config/settings";
import type { AgentSession } from "../../src/session/agent-session";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { control } from "../../src/shared/controls";
import type { OpenSpec } from "../../src/shared/types";

const spec = { agentDir: "/agent" } as OpenSpec;

/** Runs one control request against a session on a reasoning model with the given `off` support. */
async function request(requiresEffort: boolean, body: Record<string, unknown>) {
	const applied: unknown[] = [];
	const session = {
		sessionId: "s1",
		model: {
			provider: "p",
			id: "m",
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High], requiresEffort },
		},
		settings: Settings.isolated({}),
		modelRegistry: { getAvailable: () => [], getAll: () => [] },
		thinkingLevel: Effort.High,
		configuredThinkingLevel: () => Effort.High,
		setThinkingLevel: (level: unknown) => applied.push(level),
		queuedMessageCount: 0,
	} as unknown as AgentSession;
	const response = await control(session, new AgentPauseGate(), spec, {
		sessionId: "s1",
		agentHome: "/agent",
		generation: 1,
		...body,
	});
	return { response, applied };
}

describe("shared session thinking controls", () => {
	it("offers and applies off on a model that can run without thinking", async () => {
		const { response } = await request(false, { op: "controls" });
		expect(response).toMatchObject({ ok: true, controls: { thinking: { levels: ["auto", "off", "low", "high"] } } });
		const off = await request(false, { op: "command", command: "/thinking off" });
		expect(off.response.ok).toBe(true);
		expect(off.applied).toEqual(["off"]);
	});

	it("neither offers nor accepts off on a model that always thinks", async () => {
		const { response } = await request(true, { op: "controls" });
		expect(response).toMatchObject({ ok: true, controls: { thinking: { levels: ["auto", "low", "high"] } } });
		const off = await request(true, { op: "command", command: "/thinking off" });
		expect(off.response).toEqual({ v: 1, ok: false, error: "thinking_unavailable" });
		expect(off.applied).toEqual([]);
	});
});

describe("a message for the people of a chat only", () => {
	const ask = (session: AgentSession, body: Record<string, unknown>) =>
		control(session, new AgentPauseGate(), spec, { sessionId: "s1", agentHome: "/agent", generation: 1, ...body });
	const image = { mimeType: "image/png", data: "iVBORw0KGgo=" };
	const words = { op: "note", id: "note-0001", from: "Anna", text: "the door code is 4711", images: [] };

	it("is kept with its author, starts nothing and never reaches the agent", async () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		// Without `prompt`: whatever starts a turn fails here.
		const session = { sessionId: "s1", sessionManager, queuedMessageCount: 0, isStreaming: true } as unknown as AgentSession;
		for (let i = 0; i < 2; i++) expect(await ask(session, words)).toMatchObject({ ok: true });
		expect(await ask(session, { ...words, id: "note-0002", text: "", images: [image] })).toMatchObject({ ok: true });
		// Another process opened the chat since: it knows the message from the file.
		const reopened = { sessionId: "s1", sessionManager, queuedMessageCount: 0 } as unknown as AgentSession;
		expect(await ask(reopened, words)).toMatchObject({ message: "Message already delivered." });

		const notes = sessionManager.getEntries().filter(entry => entry.type === "custom_message");
		expect(notes).toMatchObject([
			{ customType: "people-note", content: words.text, details: { from: "Anna" }, display: true, attribution: "user" },
			{ customType: "people-note", content: [{ type: "image" }], details: { from: "Anna" } },
		]);
		expect(notes).toHaveLength(2);
		const seen = JSON.stringify(convertToLlm(sessionManager.buildSessionContext().messages));
		expect(seen).toContain("hello");
		expect(seen).not.toContain("4711");
		expect(seen).not.toContain("image");
	});

	it("is refused without an author or anything to say", async () => {
		const session = { sessionId: "s1", sessionManager: SessionManager.inMemory(), queuedMessageCount: 0 } as unknown as AgentSession;
		for (const bad of [{ from: undefined }, { from: " " }, { text: " " }, { id: "x" }, { images: [{ mimeType: "text/html", data: "PGI+" }] }]) {
			expect(await ask(session, { ...words, ...bad })).toMatchObject({ ok: false, error: "prompt_usage" });
		}
		expect(session.sessionManager.getEntries()).toHaveLength(0);
	});
});
