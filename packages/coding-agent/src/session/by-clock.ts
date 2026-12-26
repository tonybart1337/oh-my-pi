import nobodyThereText from "../prompts/system/nobody-there.md" with { type: "text" };
import type { SessionManager } from "./session-manager";

/** Journal entry of a question that was not put to anybody, because a clock had started the turn. */
export const NOBODY_THERE_ENTRY = "nobody-there";

/** What the agent is told in place of an answer. */
export const NOBODY_THERE = nobodyThereText.trim();

/**
 * Whether the newest word from outside the agent came from a clock (`byClock`): nobody may be there to answer.
 * A user who writes in the middle of such a turn is there again.
 */
export function startedByClock(manager: Pick<SessionManager, "getBranch">): boolean {
	const branch = manager.getBranch();
	for (let at = branch.length - 1; at >= 0; at--) {
		const entry = branch[at]!;
		if (entry.type === "custom_message" && entry.attribution === "user") return false;
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const { message } = entry;
		if (!message.synthetic && message.attribution !== "agent") return !!message.byClock;
	}
	return false;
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
