import { describe, expect, it } from "bun:test";
import { AgentPauseGate } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { control } from "../../src/shared/controls";
import { predictReplies } from "../../src/shared/prediction";
import type { OpenSpec } from "../../src/shared/types";
import { createAssistantMessage } from "../helpers/agent-session-setup";

/** A hosted session whose turns end on demand and whose side turns answer `reply`. */
function hosted(reply: string) {
	const listeners: ((event: AgentSessionEvent) => void)[] = [];
	const sessionManager = SessionManager.inMemory();
	const messages: unknown[] = [];
	let requests = 0;
	const session = {
		sessionId: "s1",
		settings: Settings.isolated({ "composer.predictions": true }),
		sessionManager,
		messages,
		model: { provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages" },
		modelRegistry: { getAvailable: () => [], getAll: () => [] },
		configuredThinkingLevel: () => undefined,
		queuedMessageCount: 0,
		isStreaming: false,
		ephemeralMaxTokensPreservesRequest: () => true,
		subscribe: (listener: (event: AgentSessionEvent) => void) => listeners.push(listener),
		waitForStreamEnd: async () => {
			session.isStreaming = false;
		},
		runEphemeralTurn: async () => {
			requests++;
			return { replyText: reply, assistantMessage: createAssistantMessage(reply), messages: [] };
		},
	};
	const emit = (event: unknown) => {
		for (const listener of listeners) listener(event as AgentSessionEvent);
	};
	const live = session as unknown as AgentSession;
	predictReplies(live);
	return {
		requests: () => requests,
		start() {
			session.isStreaming = true;
			const message = { role: "user" as const, content: "fix the bug", timestamp: 1 };
			sessionManager.appendMessage(message);
			messages.push(message);
			emit({ type: "agent_start" });
		},
		async end(stopReason: "stop" | "aborted" | "error") {
			const message = { ...createAssistantMessage("done"), stopReason };
			sessionManager.appendMessage(message);
			messages.push(message);
			emit({ type: "agent_end", messages: [message] });
			await Bun.sleep(0);
		},
		async offered() {
			const response = await control(live, new AgentPauseGate(), { agentDir: "/agent" } as OpenSpec, {
				op: "controls",
				sessionId: "s1",
				agentHome: "/agent",
			});
			return (response.controls as { prediction?: string }).prediction;
		},
	};
}

describe("shared session reply prediction", () => {
	it("offers the next message once a turn finishes, and retires it when another starts", async () => {
		const chat = hosted("ship it");
		chat.start();
		expect(await chat.offered()).toBeUndefined();
		await chat.end("stop");
		expect(await chat.offered()).toBe("ship it");
		chat.start();
		expect(await chat.offered()).toBeUndefined();
	});

	it("asks for nothing after a stopped or failed turn", async () => {
		const chat = hosted("ship it");
		for (const reason of ["aborted", "error"] as const) {
			chat.start();
			await chat.end(reason);
		}
		expect(chat.requests()).toBe(0);
		expect(await chat.offered()).toBeUndefined();
	});
});
