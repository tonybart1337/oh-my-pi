/**
 * Without a daemon two processes may both write one session. Once a daemon runs, it gives the
 * session to one of them: the other goes on as a separate session and loses nothing.
 */
import { expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { daemonClient } from "../../src/daemon/client";
import { daemonEndpoint, moduleStateDir } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION } from "../../src/daemon/protocol";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "../../src/session/move-control";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(30_000);

const NATIVES = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

function userTurns(manager: SessionManager): unknown[] {
	return manager
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));
}

async function savedTurns(file: string): Promise<unknown[]> {
	return userTurns(
		await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), { suppressBreadcrumb: true }),
	);
}

/** A session written while no daemon runs, with what it reports. */
async function offlineSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
	const notices: SessionPersistenceNotice[] = [];
	const errors: Error[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	manager.onPersistenceError(error => errors.push(error));
	await manager.ensureOnDisk();
	manager.appendMessage(userTurn("before"));
	return { manager, notices, errors, original: manager.getSessionFile()!, id: manager.getSessionId() };
}

/** Start the daemon as one that gave `id` to another live process before this one could ask. */
async function daemonOwningFor(daemon: IsolatedDaemon, id: string): Promise<Disposable> {
	const rival = Bun.spawn(["sleep", "60"]);
	daemon.track(rival.pid);
	await Bun.write(
		path.join(moduleStateDir(SESSION_LEASES_KIND), "claims.json"),
		JSON.stringify({
			claims: [{ key: `session:${id}`, pid: rival.pid, profile: getSessionsDir(), until: Date.now() + 60_000 }],
		}),
	);
	daemon.track((await daemonClient()).welcome.daemon.pid);
	return { [Symbol.dispose]: () => rival.kill() };
}

it("an idle session another process holds moves at once, with everything it has", async () => {
	await using daemon = await IsolatedDaemon.create();
	using dir = TempDir.createSync("omp-lease-lost-");
	const { manager, notices, errors, original, id } = await offlineSession(dir);
	try {
		const before = fs.readFileSync(original, "utf8");
		using _rival = await daemonOwningFor(daemon, id);
		await waitFor(() => notices.length > 0, "the session to move without a write");
		const sibling = manager.getSessionFile()!;
		expect(notices).toEqual([{ reason: "open-elsewhere", from: original, to: sibling }]);
		expect(manager.getSessionId()).not.toBe(id);
		expect(await savedTurns(sibling)).toEqual(["before"]);
		manager.appendMessage(userTurn("after"));
		expect(await savedTurns(sibling)).toEqual(["before", "after"]);
		expect(fs.readFileSync(original, "utf8")).toBe(before);
		// The chat's own work under its old id still belongs to it, another chat's does not.
		expect([id, manager.getSessionId(), "other"].map(name => manager.continuesSession(name))).toEqual([true, true, false]);
		expect(errors).toEqual([]);
	} finally {
		await manager.close();
	}
});

it("a session that keeps writing meanwhile saves every entry, in order, and reports no failure", async () => {
	await using daemon = await IsolatedDaemon.create();
	using dir = TempDir.createSync("omp-lease-lost-busy-");
	const { manager, notices, errors, original, id } = await offlineSession(dir);
	try {
		const written: string[] = ["before"];
		const starting = daemonOwningFor(daemon, id);
		while (!notices.length && written.length < 20_000) {
			const text = `turn ${written.length}`;
			written.push(text);
			manager.appendMessage(userTurn(text));
			await Bun.sleep(1);
		}
		using _rival = await starting;
		manager.appendMessage(userTurn("last"));
		await manager.flush();
		expect(notices.map(notice => notice.reason)).toEqual(["open-elsewhere"]);
		expect(await savedTurns(manager.getSessionFile()!)).toEqual([...written, "last"]);
		const kept = await savedTurns(original);
		expect(kept).toEqual(written.slice(0, kept.length));
		expect(errors).toEqual([]);
	} finally {
		await manager.close();
	}
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"reports a move the disk refuses as a failed save, and saves everything with the next entry",
	async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-lost-disk-");
		const { manager, notices, errors, original, id } = await offlineSession(dir);
		try {
			const before = fs.readFileSync(original, "utf8");
			fs.chmodSync(dir.path(), 0o500);
			using _rival = await daemonOwningFor(daemon, id);
			await waitFor(() => errors.length > 0, "the failed save");
			manager.appendMessage(userTurn("unsaved"));
			fs.chmodSync(dir.path(), 0o700);
			manager.appendMessage(userTurn("after"));
			expect(await savedTurns(manager.getSessionFile()!)).toEqual(["before", "unsaved", "after"]);
			expect(fs.readFileSync(original, "utf8")).toBe(before);
			expect([notices.length, errors.length]).toEqual([1, 1]);
		} finally {
			fs.chmodSync(dir.path(), 0o700);
			await manager.close();
		}
	},
);

it("running subagents and commands of a moved session go on in its new directory", async () => {
	await using daemon = await IsolatedDaemon.create();
	using dir = TempDir.createSync("omp-lease-lost-agents-");
	const { manager, notices, original, id } = await offlineSession(dir);
	const childFile = path.join(original.slice(0, -".jsonl".length), "Scout.jsonl");
	const child = await SessionManager.open(childFile, undefined, new FileSessionStorage(), {
		suppressBreadcrumb: true,
		parentSession: original,
	});
	try {
		child.adoptArtifactManager(manager.getArtifactManager());
		child.appendMessage(userTurn("task"));
		await child.flush();
		const spill = await child.allocateArtifactPath();
		const output = fs.openSync(spill.path!, "w");
		fs.writeSync(output, "first ");
		const before = fs.readFileSync(childFile, "utf8");

		using _rival = await daemonOwningFor(daemon, id);
		await waitFor(() => notices.length > 0, "the session to move");
		await manager.waitForArtifactCopy();
		fs.writeSync(output, "second");
		fs.closeSync(output);
		child.appendMessage(userTurn("more"));

		const directory = manager.getSessionFile()!.slice(0, -".jsonl".length);
		expect(child.getSessionFile()).toBe(path.join(directory, "Scout.jsonl"));
		expect(child.getHeader()?.parentSession).toBe(manager.getSessionFile()!);
		expect(await savedTurns(path.join(directory, "Scout.jsonl"))).toEqual(["task", "more"]);
		expect(fs.readFileSync(childFile, "utf8")).toBe(before);
		const saved = await manager.getArtifactManager().getPath(spill.id!);
		expect(saved?.startsWith(directory)).toBe(true);
		expect(fs.readFileSync(saved!, "utf8")).toBe("first second");
		// Both agents still number their outputs together.
		const next = [await child.saveArtifact("a"), await manager.saveArtifact("b")];
		expect(new Set([spill.id, ...next]).size).toBe(3);
	} finally {
		await child.close();
		await manager.close();
	}
});

it("stays one session when the daemon refuses it only for this process's own earlier connection", async () => {
	await using _daemon = await IsolatedDaemon.create();
	using dir = TempDir.createSync("omp-lease-own-");
	const { manager, notices, errors, original } = await offlineSession(dir);
	const welcome = {
		v: DAEMON_PROTOCOL_VERSION,
		daemon: { pid: process.pid, build: daemonBuildId(), startedAt: Date.now() },
		caps: { [SESSION_LEASES_KIND]: SESSION_LEASES_CAPABILITY.version },
	};
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { IpcServer } from ${JSON.stringify(NATIVES)};
const [endpoint, owner, welcome] = process.argv.slice(-3);
let refused = 0;
await IpcServer.listen(endpoint, { framing: "lines" }, conn => {
	let welcomed = false;
	conn.start(line => {
		const { id, op, method, params } = JSON.parse(line);
		if (!welcomed) {
			welcomed = true;
			conn.send(welcome);
			return;
		}
		const session = params?.key?.startsWith("session:");
		const result =
			op === "open" ? { unit: { id: "room" } }
			: op === "attach" ? { unit: { id: "room" } }
			: method === "claim" ? { result: !session }
			: method === "owners" ? { result: [{ pid: Number(owner) }] }
			: { result: "channel" };
		if (method === "claim" && session && ++refused === 3) process.stdout.write("refused");
		conn.send(JSON.stringify({ id, ok: true, result }));
	}, () => {});
});
for await (const _ of console) {}`,
			daemonEndpoint(),
			String(process.pid),
			JSON.stringify(welcome),
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
	);
	try {
		const { value } = await child.stdout.getReader().read();
		expect(new TextDecoder().decode(value)).toBe("refused");
		manager.appendMessage(userTurn("after"));
		expect(await savedTurns(original)).toEqual(["before", "after"]);
		expect([notices, errors]).toEqual([[], []]);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
		await manager.close();
	}
});
