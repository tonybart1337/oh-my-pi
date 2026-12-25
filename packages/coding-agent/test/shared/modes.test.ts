import { describe, expect, it } from "bun:test";
import { Settings } from "../../src/config/settings";
import { RpcLoopController } from "../../src/modes/rpc/rpc-loop";
import type { AgentSession, AgentSessionEvent } from "../../src/session/agent-session";

function loop() {
	const sent: string[] = [];
	const session = {
		settings: Settings.isolated({}),
		sessionManager: { getSessionId: () => "s1", getCwd: () => "/", getSessionFile: () => undefined },
		isDisposed: false,
		isStreaming: false,
		isRunActive: false,
		isCompacting: false,
		hasAdmittedSubmission: false,
		queuedMessageCount: 0,
		isSessionTransitioning: false,
		waitForIdle: async () => {},
	} as unknown as AgentSession;
	const controller = new RpcLoopController(session, {
		onUpdate: () => {},
		onNotice: () => {},
		onIterationDropped: () => {},
		prepare: async prompt => async () => {
			sent.push(prompt);
			return true;
		},
	});
	const yielded = { type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] } as unknown as AgentSessionEvent;
	return { controller, sent, yielded };
}

describe("a loop another process saved", () => {
	const saved = { prompt: "check it", limit: { kind: "iterations" as const, initial: 3, remaining: 2 }, paused: false };

	it("goes on where it was when the chat moved at work", async () => {
		const { controller, sent } = loop();
		controller.restore(saved, true);
		expect(controller.state).toMatchObject({ state: "running", limit: { remaining: 2 } });
		controller.iterationDue();
		await Bun.sleep(20);
		expect(sent).toEqual(["check it"]);
		expect(controller.saved?.limit).toMatchObject({ remaining: 1 });
	});

	it("waits, paused and with its prompt, when the chat was opened again", async () => {
		const { controller, sent, yielded } = loop();
		controller.restore(saved, false);
		controller.observe(yielded);
		controller.iterationDue();
		await Bun.sleep(20);
		expect(sent).toEqual([]);
		expect(controller.state?.state).toBe("paused");
		expect(controller.saved?.prompt).toBe("check it");
	});

	it("keeps its prompt through a stop", () => {
		const { controller } = loop();
		controller.restore(saved, true);
		controller.stopForHostAbort();
		expect(controller.saved).toMatchObject({ prompt: "check it", paused: true });
	});
});
