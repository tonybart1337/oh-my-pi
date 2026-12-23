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

	it("still reports an id no profile has", async () => {
		await expect(read(`session://${ID}?profile=personal`)).rejects.toThrow("Session not found");
	});
});
