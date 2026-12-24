import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentPauseGate, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import type { IrcMessage } from "../../src/irc/irc-types";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { IrcBridge, type IrcBridgeHost } from "../../src/session/irc-bridge";
import { control } from "../../src/shared/controls";
import type { OpenSpec } from "../../src/shared/types";
import { WriteTool } from "../../src/tools/write";
import { toolSession } from "../helpers/ucodingagen7";

const SENDER = "01a2f000-0000-7000-8000-00000000aaaa";
const TARGET = "01a2f000-0000-7000-8000-00000000bbbb";

let root: string;
let server: ReturnType<typeof Bun.serve>;
let delivered: IrcMessage[];
let refusal: string | undefined;
const before = getAgentDir();
const launcher = process.env.AGENT_OMP_UI_EXE;

/** The other chat: its host answers on a socket, and its launcher prints where, as for a sleeping one. */
beforeEach(async () => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	delivered = [];
	refusal = undefined;
	root = await fs.mkdtemp(path.join(os.tmpdir(), "session-messages-"));
	const timestamp = "2026-12-23T10:00:00.000Z";
	for (const [profile, id, title] of [["personal", TARGET, "Garden"], ["work", SENDER, "Planner"]] as const) {
		const dir = path.join(root, profile, "omp-home", "sessions", `-tmp-${profile}`);
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(
			path.join(dir, `2026-12-23T10-00-00-000Z_${id}.jsonl`),
			`${JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: `/tmp/${profile}`, title })}\n`,
		);
	}
	setAgentDir(path.join(root, "work", "omp-home"));
	const socket = path.join(root, "host.sock");
	const bin = path.join(root, "bin");
	await fs.mkdir(bin);
	await fs.writeFile(path.join(bin, "agent-omp-ui"), `#!/bin/sh\n[ "$3" = "personal:${TARGET}" ] || exit 1\necho ${socket}\n`, { mode: 0o755 });
	process.env.AGENT_OMP_UI_EXE = path.join(bin, "agent-omp-ui");
	const chat = { sessionId: TARGET } as AgentSession;
	server = Bun.serve({
		unix: socket,
		fetch: async request => {
			if (refusal) return Response.json({ ok: false, error: refusal });
			const { request: body } = (await request.json()) as { request: Record<string, unknown> };
			return Response.json(
				await control(chat, new AgentPauseGate(), { agentDir: "/agent" } as OpenSpec, {
					sessionId: TARGET, agentHome: "/agent", generation: 1, ...body,
				}),
			);
		},
	});
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		session: {
			sessionManager: { getSessionId: () => SENDER },
			deliverIrcMessage: async (message: IrcMessage) => { delivered.push(message); return "woken"; },
		} as unknown as AgentSession,
	});
});
afterEach(async () => {
	if (launcher === undefined) delete process.env.AGENT_OMP_UI_EXE;
	else process.env.AGENT_OMP_UI_EXE = launcher;
	setAgentDir(before);
	await server.stop(true);
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	await fs.rm(root, { recursive: true, force: true });
});

const write = (url: string, content: string, crossInstance = true) =>
	new WriteTool(
		toolSession("/tmp", {
			settings: Settings.isolated({ "task.crossInstance": crossInstance }),
			getSessionSpawns: () => "*",
			getAgentId: () => "Main",
			agentRegistry: AgentRegistry.global(),
		}),
	).execute("w", { path: url, content });

it("writes to a chat of another profile, which reads who sent it and where to reply", async () => {
	const result = await write(`session://${TARGET}?profile=personal`, "is the gate open?");
	expect(result.isError).toBeFalsy();
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Delivered to") });
	expect(delivered).toMatchObject([{ from: `session://${SENDER}`, fromLabel: "Planner", to: "Main", body: "is the gate open?" }]);

	const read: AgentMessage[] = [];
	await new IrcBridge({
		agent: {},
		isDisposed: () => false,
		isStreaming: () => false,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: (records: AgentMessage[]) => read.push(...records),
	} as unknown as IrcBridgeHost).deliver(delivered[0]!);
	const text = JSON.stringify(read);
	expect(text).toContain(`path: \\"session://${SENDER}\\"`);
	expect(text).not.toContain("agent://session://");
	expect(text).not.toContain("?progress");
});

it("stops two chats from waking each other without end", async () => {
	for (let i = 0; i < 20; i++) await write(`session://${TARGET}`, `ping ${i}`).catch(() => {});
	await expect(write(`session://${TARGET}`, "one more")).rejects.toThrow("until its user types");
	expect(delivered.length).toBeLessThanOrEqual(20);
});

it("says why a message cannot go out", async () => {
	await expect(write(`session://${SENDER}`, "me")).rejects.toThrow("this chat");
	await expect(write("session://01a2f000-0000-7000-8000-00000000cccc", "hi")).rejects.toThrow("Session not found");
	await expect(write(`session://${TARGET}`, "hi", false)).rejects.toThrow("unavailable");
	refusal = "unsupported_operation";
	await expect(write(`session://${TARGET}`, "hi")).rejects.toThrow("older omp");
	expect(delivered).toEqual([]);
});
