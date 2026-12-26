/** Contract: in a turn that a clock started nothing is put to the user, and the journal says what was not. */
import { expect, it } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ExtensionUIContext } from "../../src/extensibility/extensions/types";
import { trackUserWaits } from "../../src/extensibility/extensions/user-wait";
import { NOBODY_THERE, NOBODY_THERE_ENTRY, nobodyThere, startedByClock } from "../../src/session/by-clock";
import { SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools";
import { AskTool } from "../../src/tools/ask";

function chat() {
	const manager = SessionManager.inMemory();
	const say = (content: string, more: object = {}) =>
		manager.appendMessage({ role: "user", content, attribution: "user", timestamp: Date.now(), ...more });
	const noted = () =>
		manager
			.getEntries()
			.flatMap(entry => (entry.type === "custom" && entry.customType === NOBODY_THERE_ENTRY ? [entry.data] : []));
	return { manager, say, noted };
}

it("goes by the newest word from outside the agent", () => {
	const { manager, say } = chat();
	expect(startedByClock(manager)).toBe(false);
	say("nightly", { byClock: "job-1" });
	expect(startedByClock(manager)).toBe(true);
	say("from an agent", { attribution: "agent" });
	say("a reminder", { synthetic: true });
	expect(startedByClock(manager)).toBe(true);
	say("I am here now");
	expect(startedByClock(manager)).toBe(false);
	say("nightly again", { byClock: true });
	expect(startedByClock(manager)).toBe(true);
});

it("closes every dialog before it opens, and only then", async () => {
	const { manager, say, noted } = chat();
	const opened: string[] = [];
	const dialog = (name: string, answer: unknown) => async () => {
		opened.push(name);
		return answer;
	};
	const ui = trackUserWaits(
		{
			select: dialog("select", "Yes"),
			confirm: dialog("confirm", true),
			input: dialog("input", "text"),
			approve: dialog("approve", "once"),
			notify: () => opened.push("notify"),
		} as unknown as ExtensionUIContext,
		wait => wait(),
		question => nobodyThere(manager, question),
	);
	const all = () =>
		Promise.all([
			ui.select("?", ["Yes"], { timeout: 5 }),
			ui.confirm("?", "?"),
			ui.input("?"),
			ui.approve!({ full: "?", compact: "?" }),
		]);
	say("nightly", { byClock: "job-1" });
	expect(await all()).toEqual([undefined, false, undefined, "deny"]);
	ui.notify("shown all the same");
	expect(opened).toEqual(["notify"]);
	expect(noted()).toEqual(["select", "confirm", "input", "approve"]);
	say("I am here now");
	expect(await all()).toEqual(["Yes", true, "text", "once"]);
	expect(noted()).toHaveLength(4);
});

it("answers `ask` at once with what to do instead, and does not end the turn", async () => {
	const { manager, say, noted } = chat();
	say("nightly", { byClock: "job-1" });
	let aborted = false;
	const context = {
		hasUI: true,
		ui: {},
		sessionManager: manager,
		nobodyThere: (question: string) => nobodyThere(manager, question),
		abort: () => {
			aborted = true;
		},
	} as unknown as AgentToolContext;
	const result = await new AskTool({} as ToolSession).execute(
		"1",
		{ html: `<form><label>Which one? <input name="which"></label></form>` } as never,
		undefined,
		undefined,
		context,
	);
	expect(result.content).toEqual([{ type: "text", text: NOBODY_THERE }]);
	expect(aborted).toBe(false);
	expect(noted()).toEqual(["ask"]);
});
