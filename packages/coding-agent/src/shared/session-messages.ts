import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { WakeBudget } from "../irc/mesh-link";

/** Budgets by session id: they outlast a chat's sleep, so sleeping does not start a ping-pong over. */
const budgets = new Map<string, WakeBudget>();

/** What other chats may still wake the chat `id` for; see {@link WakeBudget}. */
export function wakeBudget(id: string): WakeBudget {
	let budget = budgets.get(id);
	if (!budget) budgets.set(id, (budget = new WakeBudget()));
	return budget;
}

const ERRORS: Record<string, string> = {
	unsupported_operation: "That chat still runs an older omp, which takes no messages from other chats. It can once it has slept or been restarted.",
	too_many_messages: "Refused: that chat takes no more messages from this one until its user types.",
};

/** The socket of the shared host that holds the chat, which is woken when it sleeps. */
async function resolveHost(profile: string, id: string, signal: AbortSignal): Promise<string> {
	const child = Bun.spawn([process.env.AGENT_OMP_UI_EXE ?? "agent-omp-ui", "terminal", "--attach", `${profile}:${id}`, "--resolve"], {
		stdin: "ignore", stdout: "pipe", stderr: "pipe", signal,
	});
	const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	const unix = stdout.trim().split("\n").at(-1) ?? "";
	if (code !== 0 || !path.isAbsolute(unix)) throw new Error(stderr.trim() || "That chat could not be woken.");
	return unix;
}

/** Delivers `text` from the chat `from` to the main agent of another chat on a shared host. */
export async function messageSharedSession(
	to: { profile: string; id: string },
	from: { id: string; label?: string },
	text: string,
	signal?: AbortSignal,
): Promise<void> {
	const deadline = AbortSignal.timeout(120_000);
	const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const unix = await resolveHost(to.profile, to.id, lifetime);
	wakeBudget(from.id).sent(to.id);
	const response = await fetch("http://localhost/control", {
		unix,
		method: "POST",
		redirect: "error",
		signal: lifetime,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: to.id, request: { op: "message", from: from.id, label: from.label, text } }),
	});
	const result: unknown = await response.json();
	if (response.ok && isRecord(result) && result.ok === true) return;
	const error = isRecord(result) && typeof result.error === "string" ? result.error : response.statusText;
	throw new Error(ERRORS[error] ?? error);
}
