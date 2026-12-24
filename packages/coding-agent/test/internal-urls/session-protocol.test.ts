import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { SessionProtocolHandler } from "../../src/internal-urls/session-protocol";

const ID = "01a2f000-0000-7000-8000-00000000abcd";

describe("session:// across profiles", () => {
	let root: string;
	const before = getAgentDir();

	async function save(profile: string, text: string): Promise<void> {
		const dir = path.join(root, profile, "omp-home", "sessions", `-tmp-${profile}`);
		await fs.mkdir(dir, { recursive: true });
		const timestamp = "2026-12-23T10:00:00.000Z";
		const lines = [
			{ type: "session", version: 3, id: ID, timestamp, cwd: `/tmp/${profile}` },
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp,
				message: { role: "user", content: text, timestamp: Date.parse(timestamp) },
			},
		];
		await fs.writeFile(
			path.join(dir, `2026-12-23T10-00-00-000Z_${ID}.jsonl`),
			lines.map(line => `${JSON.stringify(line)}\n`).join(""),
		);
	}
	const read = async (url: string) =>
		(await new SessionProtocolHandler().resolve(parseInternalUrl(url), { cwd: "/tmp/work" })).content;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "session-profiles-"));
		await fs.mkdir(path.join(root, "work", "omp-home", "sessions"), { recursive: true });
		setAgentDir(path.join(root, "work", "omp-home"));
	});
	afterEach(async () => {
		setAgentDir(before);
		await fs.rm(root, { recursive: true, force: true });
	});

	it("finds a full id saved under another profile, named or not", async () => {
		await save("personal", "kept in personal");
		expect(await read(`session://${ID}?profile=personal`)).toContain("kept in personal");
		expect(await read(`session://${ID}`)).toContain("kept in personal");
	});

	it("reads the named profile's copy when two profiles have the id", async () => {
		await save("personal", "kept in personal");
		await save("work", "kept in work");
		expect(await read(`session://${ID}`)).toContain("kept in work");
		expect(await read(`session://${ID}?profile=personal`)).toContain("kept in personal");
	});

	it("reads one of its subagents, names them, and says which there are for a wrong one", async () => {
		await save("personal", "kept in personal");
		const dir = path.join(root, "personal", "omp-home", "sessions", "-tmp-personal", `2026-12-23T10-00-00-000Z_${ID}`);
		await fs.mkdir(path.join(dir, "Alpha"), { recursive: true });
		const timestamp = "2026-12-23T11:00:00.000Z";
		for (const [file, text] of [["Alpha.jsonl", "count the beans"], ["Alpha/Alpha.Kid.jsonl", "peel one bean"]] as const) {
			const message = { role: "user", content: text, timestamp: Date.parse(timestamp) };
			const lines = [{ type: "session", version: 3, id: file, timestamp, cwd: "/tmp/personal" }, { type: "message", id: "b1", parentId: null, timestamp, message }];
			await fs.writeFile(path.join(dir, file), lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		}
		expect(await read(`session://${ID}/Alpha`)).toContain("count the beans");
		expect(await read(`session://${ID}/Alpha.Kid`)).toContain("peel one bean");
		const main = await new SessionProtocolHandler().resolve(parseInternalUrl(`session://${ID}`), { cwd: "/tmp/work" });
		expect(main.content).not.toContain("beans");
		expect(main.notes?.join()).toContain("Alpha.Kid");
		await expect(read(`session://${ID}/Beta`)).rejects.toThrow(/No subagent "Beta".*Alpha/);
	});

	it("takes a range of turns written with a comma or a dash", async () => {
		await save("work", "only turn");
		for (const turns of ["1,2", "1-2", "-1", "-2,-1"]) expect(await read(`session://${ID}?turns=${turns}`)).toContain("only turn");
		for (const turns of ["1,2,3", "1-2-3", "x"]) await expect(read(`session://${ID}?turns=${turns}`)).rejects.toThrow("Invalid session:// turns");
	});

	it("still reports an id no profile has", async () => {
		await expect(read(`session://${ID}?profile=personal`)).rejects.toThrow("Session not found");
	});
});
