/**
 * Protocol handler for `session://` URLs: past conversations (sessions) stored on disk, rendered
 * with the same concise transcript view as `history://`. Writing to one messages its main agent.
 *
 * URL forms:
 * - `session://` — recent sessions for the caller's cwd (id, title, updated, turns).
 * - `session://<id>` — whole transcript of that session, compacted turns included
 *   (accepts full id or unique prefix). Supports
 *   `?detail=brief|normal|full|user:full,call:brief|brief,user:full`, `?budget=<chars>`,
 *   and `?turns=-5|1,3` (one turn or an inclusive range).
 * - `session://<id>?message=<entry>` — one message in full, and which turn it is in.
 * - `session://<id>/<Agent>` — one of its subagents, with the same options.
 *   A full id is also found among the other profiles' sessions; `?profile=<name>` looks there first.
 *   One that is not on this computer is read from where it is, when somebody shares that chat with this computer's person.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import { getAgentDir, getBaseConfigRoot, getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { readerIncludesThinking } from "@oh-my-pi/snapcompact";
import { agentMesh } from "../irc/mesh";
import { executeSend, isSessionIrcEnabled } from "../irc/messaging";
import sessionPromptDoc from "../prompts/internal-urls/session.md" with { type: "text" };
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import {
	listAllSessionsForPicker,
	listSessionsForPicker,
	sessionDisplayName,
	type SessionInfo,
} from "../session/session-listing";
import { loadSessionMessageReadOnly, loadSessionTranscriptReadOnly } from "../session/session-loader";
import { sessionDirForCwd } from "../session/session-paths";
import { FileSessionStorage, MemorySessionStorage, type SessionStorage } from "../session/session-storage";
import { listSubSessionFiles } from "../session/sub-sessions";
import {
	renderTranscriptMessages,
	TRANSCRIPT_KINDS,
	TRANSCRIPT_LEVELS,
	type TranscriptDetail,
	type TranscriptDetailRequest,
	type TranscriptDetails,
	type TranscriptKind,
	type TranscriptViewOptions,
	withoutThinkingDetail,
} from "../session/transcript-view";
import { messageSharedSession } from "../shared/session-messages";
import { readSharedChat } from "../shared/shared-chats";
import { cfgTaskCrossInstance } from "../task/settings";
import type {
	InternalResource,
	InternalUrl,
	InternalWriteResult,
	ProtocolHandler,
	ResolveContext,
	SchemeHost,
	SchemeSpec,
	UrlCompletion,
	WriteContext,
} from "./types";

const COMPLETE_DETAIL: TranscriptDetails = {
	user: "full",
	assistant: "full",
	thinking: "omit",
	call: "normal",
	result: "omit",
};
const MIN_BUDGET = 500;
const LIST_CAP = 30;
/** The name a chat from another computer has in memory. */
const SHARED_FILE = "/shared.jsonl";

const FULL_ID = /^[0-9a-z-]{20,64}$/i;

const agentIn = (url: InternalUrl): string => decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, "");

/** One level for every kind, `kind:level` pairs, or a level the pairs override (`brief,user:full`). */
function parseDetail(text: string): TranscriptDetailRequest {
	const all = TRANSCRIPT_LEVELS.find(level => level === text);
	if (all) return all;
	let global: TranscriptDetail | "auto" | undefined;
	const pinned: Partial<Record<TranscriptKind, TranscriptDetail | "auto">> = {};
	for (const part of text.split(",")) {
		const [name, value] = part.split(":");
		if (value === undefined) {
			const level = TRANSCRIPT_LEVELS.find(candidate => candidate === name);
			if (!level || global) throw detailError(text);
			global = level;
			continue;
		}
		const kind = TRANSCRIPT_KINDS.find(candidate => candidate === name);
		const level = TRANSCRIPT_LEVELS.find(candidate => candidate === value);
		if (!kind || !level) throw detailError(text);
		pinned[kind] = level;
	}
	const request: Partial<TranscriptDetails> = {};
	for (const kind of TRANSCRIPT_KINDS) {
		// A global level does not opt into thinking; only a `thinking:` pair does.
		const level = pinned[kind] ?? (kind === "thinking" ? undefined : global);
		if (level && level !== "auto") request[kind] = level;
	}
	return request;
}

function detailError(text: string): Error {
	return new Error(
		`Invalid session:// detail "${text}". Use one level (${TRANSCRIPT_LEVELS.join("|")}), kind:level pairs with kinds ${TRANSCRIPT_KINDS.join("|")}, or both, like brief,user:full.`,
	);
}

function parseBudget(text: string): number {
	const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!(value >= MIN_BUDGET)) {
		throw new Error(`Invalid session:// budget "${text}". Expected a whole number >= ${MIN_BUDGET}.`);
	}
	return value;
}

/** `3` (one turn), `3,5` or `3-5` (inclusive); negatives count back from the last turn. */
function parseTurns(text: string): number | [number, number] {
	const match = /^(-?\d+)(?:,(-?\d+))?$/.exec(text.trim()) ?? /^(\d+)-(\d+)$/.exec(text.trim());
	if (!match) {
		throw new Error(`Invalid session:// turns "${text}". Expected a turn or range like 3,5 or -3,-1.`);
	}
	return match[2] === undefined ? Number(match[1]) : [Number(match[1]), Number(match[2])];
}

function sessionViewOptions(url: InternalUrl, title: string): TranscriptViewOptions {
	const detail = url.searchParams.get("detail");
	const budget = url.searchParams.get("budget");
	const turns = url.searchParams.get("turns");
	return {
		budget: budget === null ? Number.POSITIVE_INFINITY : parseBudget(budget),
		detail: detail !== null ? parseDetail(detail) : budget !== null ? "auto" : COMPLETE_DETAIL,
		turns: turns !== null ? parseTurns(turns) : undefined,
		window: undefined,
		title,
	};
}

function formatAge(date: Date): string {
	const sec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
	if (sec < 60) return `${sec}s ago`;
	if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
	if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
	return `${Math.floor(sec / 86400)}d ago`;
}

function matchSession(sessions: readonly SessionInfo[], idQuery: string): SessionInfo | undefined {
	const exact = sessions.find(s => s.id === idQuery);
	if (exact) return exact;
	const lower = idQuery.toLowerCase();
	const prefixed = sessions.filter(s => s.id.toLowerCase().startsWith(lower));
	return prefixed.length === 1 ? prefixed[0] : undefined;
}

async function listProjectSessions(cwd: string): Promise<SessionInfo[]> {
	const storage = new FileSessionStorage();
	const dir = sessionDirForCwd(cwd);
	try {
		await fs.access(dir);
	} catch {
		return [];
	}
	const listing = await listSessionsForPicker(dir, storage, new Set());
	const scanned = await listing.complete;
	return scanned.length > 0 ? scanned : listing.sessions;
}

/** Agent directories of every profile on this machine, by profile name: omp's own and the `agent` launcher's. */
async function profileAgentDirs(): Promise<Map<string, string>> {
	const base = getBaseConfigRoot();
	const agentDir = getAgentDir();
	const launcher =
		path.basename(agentDir) === "omp-home"
			? path.dirname(path.dirname(agentDir))
			: path.join(os.homedir(), ".local/share/agent");
	const names = (dir: string) => fs.readdir(dir).catch(() => []);
	const [native, launched] = await Promise.all([names(path.join(base, "profiles")), names(launcher)]);
	return new Map([
		["native", path.join(base, "agent")],
		...native.map(name => [name, path.join(base, "profiles", name, "agent")] as const),
		...launched.map(name => [name, path.join(launcher, name, "omp-home")] as const),
	]);
}

/** The session whose file carries the full id, in `profile` first, then this profile, then any other. */
async function findInProfiles(id: string, profile: string | null): Promise<SessionInfo | undefined> {
	if (!FULL_ID.test(id)) return undefined;
	const profiles = await profileAgentDirs();
	const named = profile === null ? undefined : profiles.get(profile);
	const roots = new Set([...(named ? [getSessionsDir(named)] : []), getSessionsDir()]);
	for (const dir of profiles.values()) roots.add(getSessionsDir(dir));
	const files = new Bun.Glob(`*/*_${id}.jsonl`);
	for (const root of roots) {
		try {
			for await (const file of files.scan({ cwd: root, absolute: true })) {
				const listing = await listSessionsForPicker(path.dirname(file), new FileSessionStorage(), new Set());
				const found = matchSession(listing.sessions, id) ?? matchSession(await listing.complete, id);
				if (found) return found;
			}
		} catch {
			// A profile without sessions, or one this user cannot read.
		}
	}
	return undefined;
}

/** The profile whose sessions directory holds `file`. */
async function profileOf(file: string): Promise<string | undefined> {
	for (const [name, dir] of await profileAgentDirs()) {
		if (file.startsWith(getSessionsDir(dir) + path.sep)) return name;
	}
	return undefined;
}

interface Subagent {
	agentId: string;
	modified: Date;
}
const lastActiveFirst = <T extends Subagent>(agents: T[]): T[] => agents.sort((a, b) => b.modified.getTime() - a.modified.getTime());

/** The subagents of the session saved at `file`, the last active first. */
async function subagentsOf(file: string) {
	const found = await listSubSessionFiles(file);
	const dated = await Promise.all(
		found.map(async agent => ({ ...agent, modified: (await fs.stat(agent.file).catch(() => undefined))?.mtime ?? new Date(0) })),
	);
	return lastActiveFirst(dated);
}

function agentsNote(id: string, agents: readonly Subagent[]): string | undefined {
	if (agents.length === 0) return undefined;
	const names = agents.slice(0, LIST_CAP).map(agent => `${agent.agentId} (${formatAge(agent.modified)})`);
	const more = agents.length > LIST_CAP ? `, and ${agents.length - LIST_CAP} older` : "";
	return `Subagents, by last activity: ${names.join(", ")}${more}. Read one: session://${id}/<Agent>`;
}

/** The message saved as entry `id` in `file`, a session called `name`, and how to read what is around it. */
async function readMessage(url: InternalUrl, file: string, id: string, name: string, storage?: SessionStorage): Promise<InternalResource> {
	const found = await loadSessionMessageReadOnly(file, id, storage);
	if (!found) throw new Error(`No message "${id}" in ${name}. Read the chat without ?message=.`);
	const view = (messages: readonly AgentMessage[], detail: TranscriptDetailRequest) =>
		renderTranscriptMessages(messages, { budget: Number.POSITIVE_INFINITY, detail, turns: undefined, window: undefined, title: "" });
	const turn = found.upTo && view(found.upTo, "omit").turns;
	// Its own heading: the transcript's counts turns, of which one message has none or one.
	const body = view([found.message], { ...COMPLETE_DETAIL, result: "full" }).text.split("\n").slice(2).join("\n");
	return page(url, `# Message ${id}${turn ? `, in turn ${turn},` : ""} of ${name}\n${body}\n`, storage ? undefined : file, [
		storage && ELSEWHERE,
		turn
			? `Around it: the same address with ?turns=${turn} instead of ?message=`
			: turn === undefined
				? "The chat went on from an earlier message: this one is not in its transcript."
				: undefined,
	]);
}

/** `text` with `notes` for its reader under the heading. */
function page(url: InternalUrl, text: string, sourcePath: string | undefined, notes: readonly (string | undefined)[]): InternalResource {
	const end = text.indexOf("\n") + 1;
	const content = text.slice(0, end) + notes.filter(note => note !== undefined).map(note => `${note}\n`).join("") + text.slice(end);
	return { url: url.href, content, contentType: "text/markdown", size: Buffer.byteLength(content, "utf-8"), sourcePath };
}

const ELSEWHERE = "Another person shares this chat. It can only be read, and its files are on their computer, not here.";

/** Protocol handler for past conversation transcripts (`session://`) and messages to their chats. */
export class SessionProtocolHandler implements ProtocolHandler {
	readonly scheme = "session";
	readonly spec: SchemeSpec = {
		backing: "virtual",
		selectors: "lines",
		immutable: false,
		write: { via: "handler", payload: "verbatim", scope: "coordination", tier: () => "read" },
	};

	promptDoc(host: SchemeHost): string {
		return prompt
			.render(sessionPromptDoc, { messaging: host.crossInstanceAgents === true && host.agentMessaging !== false })
			.trim();
	}

	/** Messages the chat: over the agent mesh when an omp instance has it open, else through its shared host. */
	async write(url: InternalUrl, content: string, context?: WriteContext): Promise<InternalWriteResult> {
		const session = context?.session;
		const registry = session?.agentRegistry;
		const senderId = session?.getAgentId?.();
		if (
			!session || !registry || !senderId || session.enableIrc === false ||
			!isSessionIrcEnabled(session) || !cfgTaskCrossInstance.get(session.settings)
		) {
			throw new Error("Messaging other chats is unavailable in this session.");
		}
		const target = decodeURIComponent(url.rawHost || url.hostname).trim();
		if (!target) throw new Error("session:// messages require a chat: session://<id>");
		if (agentIn(url)) throw new Error(`Messages reach a chat's main agent only: session://${target}`);
		if (!content.trim()) throw new Error("session:// messages require non-empty content.");
		const from = registry.get(MAIN_AGENT_ID)?.session?.sessionManager.getSessionId();
		if (!from) throw new Error("Messaging other chats is unavailable in this session.");
		if (target === from) throw new Error("That is this chat.");
		const peer = agentMesh()?.peers({ allProjects: true }).find(peer => peer.sessionId === target);
		if (peer) {
			const sent = await executeSend({ registry, senderId }, { to: String(peer.pid), message: content, remote: true });
			const text = sent.content.find(item => item.type === "text")?.text ?? "Message delivery failed.";
			return { content: [{ type: "text", text }], details: { message: sent.details }, isError: sent.isError };
		}
		const found = await findInProfiles(target, url.searchParams.get("profile"));
		if (!found) throw new Error(`Session not found: ${target}. Messages need its full id.`);
		const profile = await profileOf(found.path);
		if (!profile) throw new Error(`Session ${target} belongs to no known profile.`);
		// A title only: an untitled chat goes by its first prompt, which would read as part of the message.
		const title = (await findInProfiles(from, null))?.title;
		const label = senderId === MAIN_AGENT_ID ? title : `${title ?? from}/${senderId}`;
		await messageSharedSession({ profile, id: found.id }, { id: from, label }, content, context?.signal);
		return { content: [{ type: "text", text: `Delivered to session://${found.id}. Its reply, if any, arrives here as a message.` }] };
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const cwd = context?.cwd ?? process.cwd();
		const targetId = decodeURIComponent(url.rawHost || url.hostname).trim();
		const profile = url.searchParams.get("profile");
		let found = targetId && profile !== null ? await findInProfiles(targetId, profile) : undefined;
		const local = found ? [] : await listProjectSessions(cwd);

		if (!targetId) {
			const lines = ["# Recent Sessions", ""];
			if (local.length === 0) {
				lines.push("No past sessions found for this project.");
			} else {
				lines.push("| id | title | updated |", "|---|---|---|");
				for (const info of local.slice(0, LIST_CAP)) {
					const title = sessionDisplayName(info).replaceAll("|", "\\|");
					lines.push(`| ${info.id} | ${title} | ${formatAge(info.modified)} |`);
				}
				lines.push("", "Read a session transcript with `read session://<id>`.");
			}
			const content = `${lines.join("\n")}\n`;
			return {
				url: url.href,
				content,
				contentType: "text/markdown",
				size: Buffer.byteLength(content, "utf-8"),
			};
		}

		found ??= matchSession(local, targetId) ?? (await findInProfiles(targetId, profile));
		if (!found) {
			const allListing = await listAllSessionsForPicker(new FileSessionStorage(), new Set(), getSessionsDir());
			found = matchSession(allListing.sessions, targetId) ?? matchSession(await allListing.complete, targetId);
		}
		const name = agentIn(url);
		const missing = (id: string, agents: readonly Subagent[]) => new Error(`No subagent "${name}" in session ${id}. ${agentsNote(id, agents) ?? "It has none."}`);
		if (!found) {
			const shared = FULL_ID.test(targetId) ? await readSharedChat(targetId, undefined, context?.signal) : undefined;
			if (!shared) throw new Error(`Session not found: ${targetId}. List recent project sessions with session://`);
			const agents = lastActiveFirst(shared.agents);
			const agent = agents.find(({ agentId }) => agentId === name);
			if (name && !agent) throw missing(targetId, agents);
			const chat = agent ? await readSharedChat(targetId, name, context?.signal) : shared;
			if (!chat) throw new Error(`Session not found: ${targetId}. It is no longer shared.`);
			const storage = new MemorySessionStorage();
			storage.writeTextSync(SHARED_FILE, chat.content);
			return await this.#show(url, context, { id: targetId, title: shared.title, file: SHARED_FILE, agent, agents, storage });
		}

		const agents = await subagentsOf(found.path);
		const agent = name ? agents.find(({ key, agentId }) => key === name || agentId === name) : undefined;
		if (name && !agent) throw missing(found.id, agents);
		return await this.#show(url, context, {
			id: found.id,
			title: sessionDisplayName(found),
			file: agent?.file ?? found.path,
			agent,
			agents,
		});
	}

	/** `storage` holds the file of a chat on another computer. */
	async #show(
		url: InternalUrl,
		context: ResolveContext | undefined,
		chat: { id: string; title: string; file: string; agent: Subagent | undefined; agents: readonly Subagent[]; storage?: SessionStorage },
	): Promise<InternalResource> {
		const { id, file, agent, storage } = chat;
		const title = `${agent ? `${agent.agentId}, subagent of ` : ""}${chat.title} (${id})`;
		const messageId = url.searchParams.get("message");
		if (messageId !== null) return await readMessage(url, file, messageId, title, storage);
		const messages = await loadSessionTranscriptReadOnly(file, storage);
		const options = sessionViewOptions(url, `# ${title}`);
		const reader = context?.session?.getActiveModel?.();
		// Global detail/budget does not opt into reasoning. Only an explicit per-kind request can do so.
		if (
			typeof options.detail === "string" ||
			!options.detail.thinking ||
			(context?.session && (!reader || !readerIncludesThinking(reader)))
		) {
			options.detail = withoutThinkingDetail(options.detail);
		}
		return page(url, renderTranscriptMessages(messages, options).text, storage ? undefined : file, [
			storage && ELSEWHERE,
			agent ? undefined : agentsNote(id, chat.agents),
		]);
	}

	async complete(_query: string, context?: ResolveContext): Promise<UrlCompletion[]> {
		const cwd = context?.cwd ?? process.cwd();
		const sessions = await listProjectSessions(cwd);
		return sessions.slice(0, LIST_CAP).map(info => ({
			value: info.id,
			label: sessionDisplayName(info),
			description: formatAge(info.modified),
		}));
	}
}
