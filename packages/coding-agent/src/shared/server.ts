import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { AgentPauseGate, runWithPauseGate } from "@oh-my-pi/pi-agent-core";
import { isRecord, postmortem, type SharedSessionScope, withSharedSession } from "@oh-my-pi/pi-utils";
import { hasLiveDebugger } from "../dap/session";
import { hasVmContextOwnedBy } from "../eval/js/context-manager";
import { livePythonKernelsOwnedBy } from "../eval/py/executor";
import { heldShellProcesses } from "../exec/bash-executor";
import { listLeftoverProcesses } from "../exec/session-processes";
import type { AgentSession } from "../session/agent-session";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import { compactionTokens } from "../session/model-compaction-threshold";
import { AUTO_THINKING } from "../thinking/levels";
import { writeFileAtomicallySync } from "../utils/atomic-file";
import type { HostedSession as Room } from "./hosting";
import { control } from "./controls";
import { continueWork, type CutOff, Handoff } from "./handoff";
import { hostSession } from "./hosting";
import { modesOf } from "./modes";
import { predictReplies, prediction } from "./prediction";
import { openSession } from "./session";
import type { OpenSpec, Source } from "./types";
import { LOCAL_SOURCE, OWN_SOURCE } from "../session/gateway-accounts";

function limit(name: string, fallback: number): number {
	const value = Number(process.env[name] ?? fallback);
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${name}`);
	return value;
}
const maxSessions = limit("OMP_SHARED_MAX_SESSIONS", 16);
const maxBytes = limit("OMP_SHARED_MAX_MIB", 2048) * 1024 * 1024;
const idleMs = limit("OMP_SHARED_IDLE_MS", 5 * 60_000);
/** Eval variables survive this much idleness (15 min by default); a resumed chat is told they are gone. */
const evalIdleMs = 3 * idleMs;
const release = process.env.AGENT_OMP_SHARED_HOST;
const poolProfile = process.env.AGENT_OMP_POOL_PROFILE;
const podGateway = process.env.AGENT_OMP_POOL_GATEWAY;

// The launcher resolves a stable symlink to an immutable release before spawning Bun.
// Never switch imports under a live agent or treat a missing release as an upgrade.
function superseded(): boolean {
	if (podGateway) {
		try {
			return fs.readFileSync(path.join(path.dirname(socket), "current"), "utf8") !== import.meta.path;
		} catch {
			return false;
		}
	}
	if (!release) return false;
	try {
		return fs.realpathSync.native(release) !== import.meta.path;
	} catch {
		return false;
	}
}

function localUrl(value: unknown, protocol: string): value is string {
	if (typeof value !== "string") return false;
	const url = URL.parse(value);
	return (
		!!url &&
		url.protocol === protocol &&
		["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
		!url.username &&
		!url.password
	);
}

/** A gateway elsewhere; it may have a path. */
function webUrl(value: unknown): value is string {
	const url = typeof value === "string" ? URL.parse(value) : null;
	return !!url && url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
}

/**
 * Where the models come from. A gateway on another computer comes with the file of its key, and knows
 * the profile by a name of its own; the one on this computer trusts loopback. A server from
 * before there were several sources sends only that one, as `gateway` and `tenants`.
 */
function sourcesOf({
	profile,
	gateway,
	tenants,
	sources = gateway && [{ source: LOCAL_SOURCE, gateway, tenants }],
}: Record<string, unknown>): Source[] {
	const valid = (source: unknown): source is Record<string, unknown> & { source: string } => {
		if (!isRecord(source) || typeof source.source !== "string" || !/^[a-z0-9-]{1,32}$/.test(source.source))
			return false;
		const { gateway, tenants, keyFile, problem } = source;
		const own = source.source === OWN_SOURCE;
		if (own || problem !== undefined)
			return (
				[gateway, tenants, keyFile].every(value => value === undefined) &&
				(own ? problem === undefined : typeof problem === "string")
			);
		const named = source.source === LOCAL_SOURCE ? profile : undefined;
		return (
			(localUrl(gateway, "http:") || (keyFile !== undefined && webUrl(gateway))) &&
			(keyFile === undefined || (typeof keyFile === "string" && path.isAbsolute(keyFile) && !named)) &&
			Array.isArray(tenants) &&
			tenants.length > 0 &&
			tenants.every(
				t =>
					typeof t === "string" &&
					/^[\w.-]+(:[\w.-]+)?$/.test(t) &&
					(named === undefined || t.split(":")[0] === named),
			)
		);
	};
	if (
		!Array.isArray(sources) ||
		!sources.length ||
		!sources.every(valid) ||
		new Set(sources.map(({ source }) => source)).size < sources.length ||
		(podGateway && (sources.length > 1 || sources[0].source !== LOCAL_SOURCE || !sources[0].gateway))
	) {
		throw new Error("Invalid launch profile");
	}
	return sources.map(({ source: name, gateway, tenants, keyFile, problem }): Source => {
		if (!gateway) return { name, ...(problem ? { problem: String(problem) } : {}) };
		const url = (podGateway ?? String(gateway)).replace(/\/+$/, "");
		return { name, gateway: { url, tenants: tenants as string[], ...(keyFile ? { keyFile: String(keyFile) } : {}) } };
	});
}

function openSpec(data: Record<string, unknown>): OpenSpec {
	const { profile, agentDir, cwd, resume, relay, about } = data;
	if (
		typeof profile !== "string" ||
		!/^[\w.-]{1,128}$/.test(profile) ||
		profile === "." ||
		profile === ".." ||
		(poolProfile === undefined ? profile !== "personal" && profile !== "work" : profile !== poolProfile) ||
		typeof agentDir !== "string" ||
		!path.isAbsolute(agentDir) ||
		typeof cwd !== "string" ||
		!path.isAbsolute(cwd) ||
		!localUrl(relay, "ws:")
	) {
		throw new Error("Invalid launch profile");
	}
	const spec: OpenSpec = { profile, agentDir, cwd, relay, sources: sourcesOf(data) };
	if (resume != null) {
		if (typeof resume !== "string" || !path.isAbsolute(resume) || !resume.endsWith(".jsonl"))
			throw new Error("Invalid journal");
		const file = fs.realpathSync(resume);
		if (!file.startsWith(`${fs.realpathSync(path.join(agentDir, "sessions"))}/`))
			throw new Error("Journal outside profile");
		spec.resume = file;
	} else if (isRecord(about)) {
		const { id, title } = about;
		if (typeof id !== "string" || !/^[\w-]{8,64}$/.test(id)) throw new Error("Invalid chat to be about");
		spec.about = { id, ...(typeof title === "string" && title.trim() ? { title: title.trim().slice(0, 200) } : {}) };
	}
	return spec;
}

class Root {
	readonly gate = new AgentPauseGate();
	readonly scope: SharedSessionScope;
	lastUsed = Date.now();
	clients = 0;
	usedShell = false;
	closing = false;
	handoff?: Handoff;
	constructor(readonly spec: OpenSpec) {
		this.scope = { ...spec, state: new Map() };
	}
	run<T>(fn: () => T): T {
		return withSharedSession(this.scope, () => runWithPauseGate(this.gate, fn));
	}
}
interface Live {
	/** Its key in `sessions`; changes when the session moves to another file. */
	id: string;
	root: Root;
	session: AgentSession;
	room: Room;
}
const sessions = new Map<string, Live>();
const opening = new Set<Root>();
let draining = false;
let lastOccupied = Date.now();
function accepting(): boolean {
	return (
		!draining &&
		sessions.size + opening.size < maxSessions &&
		(!sessions.size || process.memoryUsage.rss() < maxBytes)
	);
}

// A sleeping terminal watches this owner-only directory, not the retiring process.
function marker(id: string): string {
	if (!/^[\w.-]{1,128}$/.test(id) || id === "." || id === "..") throw new Error("Invalid session id");
	return path.join(path.dirname(socket), `${id}.active`);
}

function publish(id: string): void {
	const file = marker(id);
	const temp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temp, socket, { mode: 0o600, flag: "wx" });
	fs.renameSync(temp, file);
}

async function open(spec: OpenSpec, cutOff?: CutOff) {
	if (spec.resume) {
		for (const { root, session } of sessions.values()) {
			if (session.sessionManager.getSessionFile() !== spec.resume) continue;
			if (root.closing || root.spec.profile !== spec.profile) throw new Error("Journal already in use");
			root.lastUsed = Date.now();
			return { id: session.sessionId };
		}
		for (const pending of opening) if (pending.spec.resume === spec.resume) throw new Error("Journal is opening");
	}
	if (!accepting()) throw new Error("Runtime at capacity");
	const root = new Root(spec);
	opening.add(root);
	try {
		return await root.run(async () => {
			const created = await openSession(spec);
			const { session } = created;
			let room: Room | undefined;
			try {
				const id = session.sessionId;
				if (sessions.has(id)) throw new Error("Duplicate session id");
				session.subscribe(event => {
					// Notices are not use: a chat whose relay is gone reports every failed reconnect,
					// which would keep it loaded for good.
					if (event.type === "notice") return;
					root.lastUsed = Date.now();
					if (event.type === "tool_execution_start" && event.toolName === "bash") root.usedShell = true;
				});
				room = await hostSession(session, spec, created);
				const deadline = Date.now() + 15_000;
				while (!room.connected()) {
					if (Date.now() >= deadline) throw new Error("Relay did not connect");
					await Bun.sleep(50);
				}
				predictReplies(session);
				root.lastUsed = Date.now();
				const live: Live = { id: session.sessionId, root, session, room };
				publish(live.id);
				sessions.set(live.id, live);
				session.sessionManager.onPersistenceNotice(() => {
					const { id } = live;
					if (root.closing || session.sessionId === id) return;
					sessions.delete(id);
					live.id = session.sessionId;
					publish(live.id);
					sessions.set(live.id, live);
					fs.rmSync(marker(id), { force: true });
				});
				// The chat is open either way; what it was doing is in its history.
				await continueWork(session, created, root.gate, cutOff).catch(error =>
					session.emitNotice("error", String(error), "handoff"),
				);
				modesOf(session)?.goOn();
				return { id: session.sessionId };
			} catch (error) {
				try {
					await room?.close();
				} finally {
					await session.dispose();
				}
				throw error;
			}
		});
	} finally {
		opening.delete(root);
		lastOccupied = Date.now();
	}
}

function working({ root, session, room }: Live): boolean {
	return (
		root.clients > 0 ||
		room.working() ||
		session.hasAdmittedSubmission ||
		session.hasPostPromptWork ||
		!!session.wakeSources
	);
}

function holdsEvalState({ session }: Live): boolean {
	const owner = session.getEvalKernelOwnerId();
	return hasVmContextOwnedBy(owner) || livePythonKernelsOwnedBy(owner).length > 0;
}

function holdsProcesses({ root, session }: Live): boolean {
	if (hasLiveDebugger()) return true;
	if (!root.usedShell) return false;
	const id = session.sessionId;
	return heldShellProcesses(id).length > 0 || listLeftoverProcesses(id, [], [], () => []).length > 0;
}

// Save the same bounded display facts the guest sees, never prompts or provider details.
// The journal length lets a reader discard a stale snapshot after a later turn.
function captureDisplay(session: AgentSession) {
	const file = session.sessionFile;
	if (!file) return;
	const usage = session.getContextUsage();
	const display = {
		sessionId: session.sessionId,
		model: session.model?.name || session.model?.id || null,
		thinkingLevel: session.thinkingLevel ?? null,
		thinkingAuto: session.configuredThinkingLevel() === AUTO_THINKING,
		contextUsage: usage
			? {
					tokens: usage.tokens,
					contextWindow: usage.contextWindow,
					percent: usage.percent,
					compactsAt: compactionTokens(session.settings, session.model),
				}
			: null,
		prediction: prediction(session),
	};
	// Disposal can append a session_exit record. Stamp the final journal, not the live one.
	return () => {
		const stat = fs.statSync(file, { throwIfNoEntry: false });
		if (stat) writeFileAtomicallySync(`${file}.display.json`, JSON.stringify({ ...display, journalSize: stat.size }));
	};
}

/** How long a forced close waits for an interrupted turn to unwind before giving up. */
const STOP_WAIT_MS = 15_000;

async function close(live: Live, sleeping = false, stop = false) {
	const { root, session } = live;
	// The user confirmed stopping the turn: interrupt it, then close once it has unwound.
	if (stop && !root.closing && working(live)) {
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		const until = Date.now() + STOP_WAIT_MS;
		while (working(live) && Date.now() < until) await Bun.sleep(100);
	}
	if (root.closing || working(live)) throw new Error("Session busy");
	return end(live, sleeping ? "session sleeping" : "session closed");
}

/** `reason` as a process exit cuts running turns off, for the next host to go on with. */
async function end(live: Live, goodbye: string, reason?: postmortem.Reason) {
	const { id, root, session, room } = live;
	fs.rmSync(marker(id), { force: true });
	root.closing = true;
	let saveDisplay: (() => void) | undefined;
	try {
		saveDisplay = captureDisplay(session);
	} catch (error) {
		console.warn("Cannot capture session display", error);
	}
	try {
		try {
			await room.close(goodbye);
		} finally {
			await session.dispose({ reason });
		}
		try {
			saveDisplay?.();
		} catch (error) {
			// A cache write must never block release of the single-writer lease.
			console.warn("Cannot save session display", error);
		}
	} finally {
		sessions.delete(id);
		lastOccupied = Date.now();
	}
	return { ok: true };
}

/** One round of moving a chat to the current release: ends it here once it stands still, else says what it waits for. */
async function handoff(live: Live, data: Record<string, unknown>) {
	const { root, session, room } = live;
	if (data.cancel === true) {
		root.handoff?.cancel();
		root.handoff = undefined;
		return { done: false, waiting: [] };
	}
	root.handoff ??= new Handoff(session, root.gate, room.inputRequired);
	const waiting = await root.handoff.waitingFor(data.now === true);
	if (waiting.length || root.closing) return { done: false, waiting };
	root.closing = true;
	await root.handoff.write();
	await end(live, "session sleeping", postmortem.Reason.EXIT);
	return { done: true, waiting };
}

async function dispatch(route: string, data: Record<string, unknown>) {
	if (route === "/list") {
		return {
			pid: process.pid,
			accepting: accepting(),
			sessions: Array.from(sessions, ([id, { root, room }]) => ({
				...(podGateway && !root.closing ? root.run(() => room.publication()) : undefined),
				id,
				closing: root.closing,
				profile: root.spec.profile,
				agentDir: root.spec.agentDir,
				cwd: root.scope.cwd,
				instanceId: room.instanceId,
			})),
		};
	}
	if (route === "/open")
		return open(openSpec(data), isRecord(data.cutOff) ? (data.cutOff as unknown as CutOff) : undefined);
	const id = data.id;
	if (typeof id !== "string") throw new Error("Missing session id");
	const live = sessions.get(id);
	if (!live || live.root.closing) throw new Error("Session not available");
	const { root, room, session } = live;
	return root.run(async () => {
		if (route === "/close") return close(live, false, data.stop === true);
		if (route === "/handoff") return handoff(live, data);
		root.clients++;
		try {
			if (route === "/attach") {
				root.lastUsed = Date.now();
				return { url: await room.url() };
			}
			if (route !== "/control" || !isRecord(data.request)) throw new Error("Invalid request");
			if (data.request.op !== "controls" && data.request.op !== "usage") root.lastUsed = Date.now();
			return await control(session, root.gate, root.spec, {
				sessionId: session.sessionId,
				agentHome: root.spec.agentDir,
				generation: 1,
				...data.request,
			});
		} finally {
			root.clients--;
		}
	});
}

function sweep() {
	const now = Date.now();
	if (!draining && superseded()) draining = true;
	const grace = draining ? Math.min(idleMs, 10_000) : idleMs;
	if (sessions.size || opening.size) lastOccupied = now;
	for (const live of sessions.values()) {
		const { root } = live;
		if (root.closing || root.gate.paused || now - root.lastUsed < grace) continue;
		root.run(() => {
			// Reading a transcript and polling the control catalog are not agent work.
			if (working(live) || holdsProcesses(live)) root.lastUsed = now;
			else if (now - root.lastUsed >= evalIdleMs || !holdsEvalState(live))
				void close(live, true).catch(error => console.error("Idle disposal failed", error));
		});
	}
	if (!sessions.size && !opening.size && (draining || now - lastOccupied >= 60_000)) {
		draining = true;
		void server.stop(false).then(() => process.exit(0));
	}
}

const socket = process.argv[2];
if (!socket || !path.isAbsolute(socket)) throw new Error("Expected an absolute Unix socket path");
const dir = fs.lstatSync(path.dirname(socket));
if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077 || fs.existsSync(socket))
	throw new Error("Unsafe shared runtime socket");
if (podGateway) {
	if (!poolProfile || !process.env.AGENTGW_CATALOG) throw new Error("Missing isolated profile catalog");
	// The host-side terminal uses this same loopback URL in its own network namespace.
	const port = limit("AGENT_OMP_POOL_RELAY_PORT", 8792);
	const proxy = net.createServer(client => {
		const upstream = net.createConnection(path.join(path.dirname(socket), "relay"));
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		client.on("close", () => upstream.destroy());
		upstream.on("close", () => client.destroy());
		client.pipe(upstream).pipe(client);
	});
	const listening = Promise.withResolvers<void>();
	proxy.once("error", listening.reject);
	proxy.listen(port, "127.0.0.1", listening.resolve);
	await listening.promise;
}
const server = Bun.serve({
	unix: socket,
	maxRequestBodySize: 24 * 1024 * 1024,
	async fetch(request) {
		try {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const data: unknown = await request.json();
			if (!isRecord(data)) throw new Error("Expected JSON object");
			return Response.json(await dispatch(new URL(request.url).pathname, data));
		} catch (error) {
			return Response.json({ error: error instanceof Error ? error.message : "Request failed" }, { status: 409 });
		}
	},
});
fs.chmodSync(socket, 0o600);
process.on("SIGTERM", () => {
	draining = true;
});
setInterval(sweep, Math.min(10_000, idleMs));
