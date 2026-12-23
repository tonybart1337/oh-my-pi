import { describe, expect, it } from "bun:test";
import { AgentPauseGate } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { Settings } from "../../src/config/settings";
import type { AgentSession } from "../../src/session/agent-session";
import { noteServedCredential, standInCredential } from "../../src/session/served-credential";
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

describe("gateway account standing in for the model's own", () => {
	const model = (provider: string) => ({ provider }) as Model;
	const answer = (credential: string, status = 200) => ({ status, headers: { "x-agentgw-credential": credential } });

	it("names both accounts until the wanted one answers again", () => {
		const chat = {};
		const anna = model("agentgw-claude-anna");
		noteServedCredential(chat, answer("claude-main"), anna);
		expect(standInCredential(chat, anna)).toEqual({ wanted: "claude-anna", answering: "claude-main" });
		// Another model's account is none of this one's business.
		expect(standInCredential(chat, model("agentgw-claude-main"))).toBeUndefined();
		expect(standInCredential({}, anna)).toBeUndefined();
		noteServedCredential(chat, answer("claude-anna"), anna);
		expect(standInCredential(chat, anna)).toBeUndefined();
	});

	it("takes no refusal or foreign provider for an answer", () => {
		const chat = {};
		noteServedCredential(chat, answer("claude-main", 429), model("agentgw-claude-anna"));
		noteServedCredential(chat, answer("claude-main"), model("openrouter"));
		expect(standInCredential(chat, model("agentgw-claude-anna"))).toBeUndefined();
	});
});
