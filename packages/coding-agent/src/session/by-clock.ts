import nobodyThereText from "../prompts/system/nobody-there.md" with { type: "text" };
import type { SessionManager } from "./session-manager";

/** Journal entry of a question that was not put to anybody, because a clock had started the turn. */
export const NOBODY_THERE_ENTRY = "nobody-there";

/** What the agent is told in place of an answer. */
export const NOBODY_THERE = nobodyThereText.trim();

/** The prompt a session is at, by its journal: whether a clock sent it, and when. */
const current = new WeakMap<object, { byClock: boolean; since: number }>();

/**
 * Notes the prompt a session begins with, whose message is journaled only once its turn is set up.
 *
 * @returns ends the note, unless a later prompt took its place
 */
export function promptBegins(manager: object, byClock: boolean, since: number): () => void {
	const prompt = { byClock, since };
	current.set(manager, prompt);
	return () => {
		if (current.get(manager) === prompt) current.delete(manager);
	};
}

/** Whether a prompt is on its way, its turn perhaps not begun. */
export const isPrompting = (manager: object): boolean => current.has(manager);

/**
 * Whether the newest word from outside the agent came from a clock (`byClock`): nobody may be there to answer.
 * A user who writes in the middle of such a turn is there again.
 */
export function startedByClock(manager: Pick<SessionManager, "getBranch">): boolean {
	const prompt = current.get(manager);
	const branch = manager.getBranch();
	for (let at = branch.length - 1; at >= 0; at--) {
		const entry = branch[at]!;
		if (prompt && Date.parse(entry.timestamp) < prompt.since) break;
		if (entry.type === "custom_message" && entry.attribution === "user") return false;
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const { message } = entry;
		if (!message.synthetic && message.attribution !== "agent") return !!message.byClock;
	}
	return !!prompt?.byClock;
}

/** Whether a question must not be asked now. Notes it, so that whoever sent the message learns of it. */
export function nobodyThere(
	manager: Pick<SessionManager, "getBranch" | "appendCustomEntry">,
	question: string,
): boolean {
	if (!startedByClock(manager)) return false;
	manager.appendCustomEntry(NOBODY_THERE_ENTRY, question);
	return true;
}
