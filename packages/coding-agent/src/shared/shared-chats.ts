import { isRecord } from "@oh-my-pi/pi-utils";

/** How `agent-omp-ui shared-chat` ends when nobody shares such a chat with this computer's person. */
const NOT_SHARED = 3;

/** A chat that somebody shares with this computer's person, or one of its subagents, as saved on its own computer. */
export interface SharedChat {
	title: string;
	agents: { agentId: string; modified: Date }[];
	/** The session file. */
	content: string;
}

/** Reads it through the hub; undefined when there is none. */
export async function readSharedChat(
	id: string,
	agent?: string,
	signal?: AbortSignal,
): Promise<SharedChat | undefined> {
	const command = process.env.AGENT_OMP_UI_EXE ?? Bun.which("agent-omp-ui");
	if (!command) return undefined;
	const deadline = AbortSignal.timeout(120_000);
	const child = Bun.spawn([command, "shared-chat", id, ...(agent ? [agent] : [])], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
	});
	const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	signal?.throwIfAborted();
	// 2: an older one, which does not know the command.
	if (code === NOT_SHARED || code === 2) return undefined;
	if (code !== 0)
		throw new Error(
			`This chat is on another computer and could not be read: ${stderr.trim().replace(/^Error: /, "") || "no answer"}`,
		);
	const end = stdout.indexOf("\n");
	const about: unknown = JSON.parse(stdout.slice(0, end));
	if (!isRecord(about) || !Array.isArray(about.agents))
		throw new Error("This chat is on another computer, which gave an unexpected answer.");
	return {
		title: String(about.title),
		agents: about.agents.map(({ id, updated }) => ({ agentId: String(id), modified: new Date(Number(updated)) })),
		content: stdout.slice(end + 1),
	};
}
