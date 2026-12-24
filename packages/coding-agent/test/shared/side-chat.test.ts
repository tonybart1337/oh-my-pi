import { expect, it } from "bun:test";
import type { SessionEntry } from "../../src/session/session-entries";
import { aboutOf, mayCall } from "../../src/shared/side-chat";

const ABOUT = "01a2f000-0000-7000-8000-00000000abcd";

it("lets a side chat read anything and message its chat, and nothing else", () => {
	expect(mayCall(ABOUT, "read", { path: "/etc/hosts" })).toBe(true);
	expect(mayCall(ABOUT, "grep", { pattern: "x" })).toBe(true);
	expect(mayCall(ABOUT, "write", { path: `session://${ABOUT}`, content: "hi" })).toBe(true);
	expect(mayCall(ABOUT, "write", { path: `session://${ABOUT}?profile=work`, content: "hi" })).toBe(true);
	for (const path of ["notes.md", `session://${ABOUT}0`, "session://other", `./session://${ABOUT}`, "agent://all", undefined]) {
		expect(mayCall(ABOUT, "write", { path, content: "hi" })).toBe(false);
	}
	for (const tool of ["bash", "edit", "eval", "task"]) expect(mayCall(ABOUT, tool, { path: `session://${ABOUT}` })).toBe(false);
});

it("stays about its chat when it is opened again", () => {
	const entry = (customType: string, data?: unknown) => ({ type: "custom", customType, data }) as SessionEntry;
	expect(aboutOf([entry("session_activation"), entry("side_chat", { about: ABOUT }), entry("session_exit")])).toBe(ABOUT);
	expect(aboutOf([entry("session_activation")])).toBeUndefined();
});
