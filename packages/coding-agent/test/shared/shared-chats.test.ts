import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { formatCurrentBranchFullHistory } from "../../src/internal-urls/history-protocol";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { SessionProtocolHandler } from "../../src/internal-urls/session-protocol";
import type { SessionEntry } from "../../src/session/session-entries";

const ID = "01a2f000-0000-7000-8000-00000000eeee";
const before = getAgentDir();
const launcher = process.env.AGENT_OMP_UI_EXE;
const timestamp = "2026-12-23T10:00:00.000Z";
const user = (id: string, parentId: string | null, content: string) => ({
	type: "message",
	id,
	parentId,
	timestamp,
	message: { role: "user", content, timestamp: Date.parse(timestamp) },
});
const ENTRIES = [
	user("q1", null, "which soup"),
	{
		type: "custom_message",
		customType: "people-note",
		id: "n1",
		parentId: "q1",
		timestamp,
		content: "a surprise for her",
		display: true,
		excludeFromContext: true,
		attribution: "user",
		details: { from: "Anna" },
	},
	user("q2", "n1", "borscht then"),
];
const journal = (entries: readonly object[]) =>
	[{ type: "session", version: 3, id: ID, timestamp, cwd: "/home/tony" }, ...entries]
		.map(line => `${JSON.stringify(line)}\n`)
		.join("");
let root: string;

/** What the app of this computer answers for the chat, and for its subagent. */
beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "shared-chats-"));
	setAgentDir(path.join(root, "work", "omp-home"));
	const about = JSON.stringify({
		title: "Dinner",
		updated: Date.parse(timestamp),
		agents: [{ id: "Cook", updated: Date.parse(timestamp) }],
	});
	await fs.writeFile(path.join(root, "main"), `${about}\n${journal(ENTRIES)}`);
	await fs.writeFile(path.join(root, "Cook"), `${about}\n${journal([user("c1", null, "peel the beets")])}`);
	const exe = path.join(root, "agent-omp-ui");
	await fs.writeFile(
		exe,
		`#!/bin/sh
[ "$1" = shared-chat ] || exit 9
[ -e "${root}/away" ] && { echo "Error: This computer is offline" >&2; exit 1; }
[ "$2" = "${ID}" ] || exit 3
cat "${root}/\${3:-main}"
`,
		{ mode: 0o755 },
	);
	process.env.AGENT_OMP_UI_EXE = exe;
});
afterEach(async () => {
	if (launcher === undefined) delete process.env.AGENT_OMP_UI_EXE;
	else process.env.AGENT_OMP_UI_EXE = launcher;
	setAgentDir(before);
	await fs.rm(root, { recursive: true, force: true });
});
const open = (rest: string, id = ID) =>
	new SessionProtocolHandler().resolve(parseInternalUrl(`session://${id}${rest}`), { cwd: "/tmp/work" });

it("reads a chat another person shares, its subagents and single messages", async () => {
	const chat = await open("?profile=personal");
	expect(chat.content).toContain("# Dinner");
	expect(chat.content).toContain("which soup");
	expect(chat.content).toContain("borscht then");
	expect(chat.sourcePath).toBeUndefined();
	expect(chat.content).toMatch(/Another person shares this chat.*Cook/s);
	expect((await open("/Cook")).content).toContain("peel the beets");
	expect((await open("?message=q2")).content).toContain("borscht then");
	await expect(open("/Baker")).rejects.toThrow(/No subagent "Baker".*Cook/);
});

it("says whether it is not there or only away", async () => {
	await expect(open("", "01a2f000-0000-7000-8000-00000000ffff")).rejects.toThrow("Session not found");
	await fs.writeFile(path.join(root, "away"), "");
	await expect(open("")).rejects.toThrow("This computer is offline");
});

it("gives no agent what people write to each other only", async () => {
	expect((await open("?detail=full")).content).not.toContain("surprise");
	await expect(open("?message=n1")).rejects.toThrow("No message");
	const raw = formatCurrentBranchFullHistory(ENTRIES as unknown as SessionEntry[]);
	expect(raw).toContain("which soup");
	expect(raw).not.toContain("surprise");
});
