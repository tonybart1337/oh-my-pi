import { afterEach, beforeEach, expect, it } from "bun:test";
import { AgentPauseGate, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import type { SessionEntry } from "../../src/session/session-entries";
import { carriedWork, Handoff } from "../../src/shared/handoff";

beforeEach(() => AgentRegistry.resetGlobalForTests());
afterEach(() => AgentRegistry.resetGlobalForTests());

/** A chat whose agent is in the given calls. */
function chat(...calls: { id: string; name: string; command?: string }[]) {
	const content = calls.map(({ id, name, command }) => ({ type: "toolCall", id, name, arguments: { command } }));
	const loop = {
		isPaused: false,
		state: {
			messages: [{ role: "assistant", content }] as unknown as AgentMessage[],
			pendingToolCalls: new Set(calls.map(call => call.id)),
		},
	};
	const session = {
		sessionId: "s1",
		isStreaming: true,
		isCompacting: false,
		agent: loop,
		yieldQueue: { has: () => false },
		ircWakesPending: false,
		asyncJobManager: { getRunningJobs: () => [], hasPendingDeliveries: () => false },
	} as unknown as AgentSession;
	const gate = new AgentPauseGate();
	const handoff = new Handoff(session, gate, () => false);
	return { loop, gate, handoff };
}

it("holds the agents, names the command they finish, and is ready once they stand still", async () => {
	const { loop, gate, handoff } = chat({ id: "1", name: "bash", command: "make all\n# slow" });
	expect(await handoff.waitingFor(false)).toEqual(["make all"]);
	expect([gate.paused, gate.userPaused]).toEqual([true, false]);
	loop.state.pendingToolCalls.clear();
	loop.isPaused = true;
	expect(await handoff.waitingFor(false)).toEqual([]);
	handoff.cancel();
	expect(gate.paused).toBe(false);
});

it("does not wait for a call that only waits for other agents", async () => {
	const { handoff } = chat({ id: "1", name: "wait" });
	expect(await handoff.waitingFor(false)).toEqual([]);
	handoff.cancel();
});

it("leaves the agents working while a question is open", async () => {
	const { gate, handoff } = chat({ id: "1", name: "ask" });
	const asking = new Handoff(handoff.session, gate, () => true);
	expect(await asking.waitingFor(false)).toEqual(["your answer"]);
	expect(gate.paused).toBe(false);
	asking.cancel();
});

it("picks a handover up once: the next opening of the chat finds none", () => {
	const entry = (customType: string, data?: unknown) => ({ type: "custom", customType, data }) as SessionEntry;
	const carried = { paused: false, enabled: [], steering: [], followUp: [] };
	const written = [entry("session_activation"), entry("shared-handoff", carried), entry("session_exit")];
	expect(carriedWork(written)).toEqual(carried);
	expect(carriedWork([...written, entry("session_activation")])).toBeUndefined();
	expect(carriedWork([])).toBeUndefined();
});
