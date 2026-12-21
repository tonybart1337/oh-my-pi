/** @jsxImportSource @oh-my-pi/pi-tui */
/** A disposable view of a shared session. No local agent, settings, credentials or replica file. */
import * as fs from "node:fs";
import * as path from "node:path";
import { batch, createSurface, For, type KeyEvent, settle, Show, signal, startHost, type UiNode } from "@oh-my-pi/pi-tui";
import { normalizeLineEndings, shortenHomeIn, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import type { AgentEvent, HostFrame, SessionEntry, SessionState, WireMessage } from "@oh-my-pi/pi-wire";
import { importRoomKey } from "../collab/crypto";
import { COLLAB_PROTO, type CollabUiRequest, parseCollabLink } from "../collab/protocol";
import { CollabSocket } from "../collab/relay-client";

const [, , initialSocket, id] = Bun.argv;
const token = process.env.AGENT_OMP_GUEST_TOKEN;
if (!initialSocket || !id || !token || !process.stdin.isTTY || !process.stdout.isTTY) {
	throw new Error("Shared terminal requires a TTY, runtime socket, session id and guest credential");
}
const directory = path.dirname(initialSocket);
const markerName = `${id}.active`;
const marker = path.join(directory, markerName);

interface Room {
	unix: string;
	socket: CollabSocket;
	writeToken: string;
	slept: PromiseWithResolvers<boolean>;
}

class SessionUnavailable extends Error {}

interface ControlReply {
	message?: string;
	usage?: unknown;
	controls?: {
		paused: boolean;
		models: { provider: string; id: string }[];
		commands: { name: string; usage: string; description: string }[];
	};
}

const lifetime = new AbortController();

async function post<T>(unix: string, route: string, request?: Record<string, unknown>): Promise<T> {
	const response = await fetch(`http://localhost/${route}`, {
		unix,
		method: "POST",
		redirect: "error",
		signal: lifetime.signal,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id, request }),
	});
	const result = (await response.json()) as T & { ok?: boolean; error?: string };
	if (response.status === 409 && result.error === "Session not available") throw new SessionUnavailable(result.error);
	if (!response.ok || result.ok === false) throw new Error(result.error ?? response.statusText);
	return result;
}

let room: Room | undefined;
let joining: PromiseWithResolvers<Room> | undefined;
let watcher: fs.FSWatcher | undefined;
const done = Promise.withResolvers<void>();
const connection = signal("connecting");
const state = signal<SessionState | undefined>(undefined);
const paused = signal(false);
const draft = signal("");
const cursor = signal(0);
const notice = signal("");
const dialog = signal<CollabUiRequest | undefined>(undefined);
const pending = new Map<number, CollabUiRequest>();
let savedDraft = "";
let savedCursor = 0;

function clean(text: string): string {
	return shortenHomeIn(replaceTabs(stripControl(normalizeLineEndings(text))));
}

function content(value: WireMessage["content"]): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	return value.map(part => {
		switch (part.type) {
			case "text": return part.text;
			case "image": return `[${part.mimeType}]`;
			case "thinking": return `Thinking: ${part.thinking}`;
			case "toolCall": return `${part.name} ${part.intent ?? JSON.stringify(part.arguments)}`;
			default: return "";
		}
	}).join("\n");
}

function messageText(message: WireMessage): string {
	const body = content(message.content);
	switch (message.role) {
		case "assistant": return `Assistant › ${body}${message.errorMessage ? `\n${message.errorMessage}` : ""}`;
		case "user": return `You › ${body}`;
		case "developer": return `Developer › ${body}`;
		case "toolResult": return `${message.toolName} ${message.isError ? "failed" : "done"} › ${body}`;
		default: return "";
	}
}

interface Block { text: string; entryId?: string }
const history = signal<readonly Block[]>([]);
const streaming = signal("");
const tools = new Map<string, string>();
const running = signal("");

function entryBlock(entry: SessionEntry): Block | undefined {
	let text: string;
	switch (entry.type) {
		case "message": text = messageText(entry.message); break;
		case "custom_message":
			if (!entry.display) return;
			text = `${entry.customType} › ${content(entry.content)}`;
			break;
		case "compaction": case "branch_summary": text = `Summary › ${entry.summary}`; break;
		default: return;
	}
	if (text) return { text: clean(text), entryId: entry.id };
}

// Only entries become permanent. The host can coalesce updates; each carries the entire partial message.
function eventReceived(event: AgentEvent): void {
	switch (event.type) {
		case "message_update": streaming.set(clean(messageText(event.message))); break;
		case "message_end": streaming.set(""); break;
		case "tool_execution_start":
			tools.set(event.toolCallId, clean(`${event.toolName} › ${event.intent ?? JSON.stringify(event.args)}`));
			running.set([...tools.values()].join("\n"));
			break;
		case "tool_execution_update": {
			const partial = event.partialResult as { content?: WireMessage["content"] } | null;
			if (!partial?.content) break;
			tools.set(event.toolCallId, clean(`${event.toolName} › ${content(partial.content)}`));
			running.set([...tools.values()].join("\n"));
			break;
		}
		case "tool_execution_end":
			tools.delete(event.toolCallId);
			running.set([...tools.values()].join("\n"));
			break;
		case "agent_end":
			streaming.set("");
			tools.clear();
			running.set("");
			break;
		case "notice": notice.set(clean(event.message)); break;
		case "auto_retry_start": notice.set(clean(`Retry ${event.attempt}/${event.maxAttempts}: ${event.errorMessage}`)); break;
		case "auto_retry_end": notice.set(clean(event.finalError ?? "")); break;
	}
}

function nextDialog(): void {
	const next = pending.values().next().value;
	if (next === dialog()) return;
	if (!dialog()) {
		savedDraft = draft();
		savedCursor = cursor();
	}
	dialog.set(next);
	const text = next?.kind === "editor" ? stripControl(next.prefill ?? "") : next ? "" : savedDraft;
	draft.set(text);
	cursor.set(next ? text.length : savedCursor);
}

function question(request: CollabUiRequest): string {
	if (request.kind === "editor") return clean(`${request.title} (Enter to answer, Esc to cancel)`);
	const options = request.options.map((item, index) => {
		const label = typeof item === "string" ? item : [item.label, item.description].filter(Boolean).join(" — ");
		const checked = request.checkedIndices?.includes(index) ? "[x] " : "";
		return `${index + 1}. ${checked}${label}`;
	});
	return clean([`${request.approval ? "Approval: " : ""}${request.title}`, ...options, request.helpText,
		"Enter a choice number · Esc cancels"].filter(Boolean).join("\n"));
}

async function control(target: Room, command: string): Promise<void> {
	const query = ["/status", "/models", "/model", "/help"].includes(command);
	const request = query ? { op: "controls" } : command === "/usage" ? { op: "usage" } : { op: "command", command };
	if (command === "/exit") {
		await post(target.unix, "close");
		done.resolve();
		return;
	}
	const reply = await post<ControlReply>(target.unix, "control", request);
	const controls = reply.controls;
	if (controls && room === target) paused.set(controls.paused);
	let output = reply.message;
	if (controls && (command === "/models" || command === "/model")) {
		output = ["/switch provider/model", ...controls.models.map(model => `${model.provider}/${model.id}`)].join("\n");
	} else if (controls && command === "/help") {
		output = ["/status · /models · /usage · /abort · /retry · /detach · /exit closes the session · Ctrl+Enter queues · // sends a literal slash",
			...controls.commands.map(item => `/${item.name} ${item.usage} — ${item.description}`)].join("\n");
	} else if (reply.usage) output = JSON.stringify(reply.usage, null, 2);
	if (output) history.update(items => [...items, { text: clean(output) }]);
}

async function submit(input: string, position: number, queue: boolean): Promise<void> {
	const text = input.trim();
	try {
		const action = text === "/abort" ? "abort" : text === "/retry" ? "retry" :
			text === "/resume" || state()?.continueShortcuts?.includes(text) ? "resume" : undefined;
		const command = text.startsWith("/") && !text.startsWith("//");
		const prompt = command || action ? undefined : {
			op: "prompt", id: crypto.randomUUID(), mode: queue ? "queue" : "steer",
			text: text.startsWith("//") ? text.slice(1) : input, images: [],
		};
		for (let attempt = 0; ; attempt++) {
			const target = joining ? await joining.promise : room ?? await attach();
			if (action) {
				if (connection() || !target.socket.send({ t: action })) throw new Error("Not sent");
				return;
			}
			try {
				if (prompt) await post(target.unix, "control", prompt);
				else await control(target, text.replace(/^\/model\s+/, "/switch "));
				return;
			} catch (error) {
				// Only this rejection proves the request never reached the session. HTTP may
				// beat the encrypted bye; never reopen an explicitly closed room.
				if (attempt || !(error instanceof SessionUnavailable)) throw error;
				const deadline = setTimeout(() => target.slept.resolve(false), 2_000);
				const slept = await target.slept.promise;
				clearTimeout(deadline);
				if (!slept || lifetime.signal.aborted) throw error;
			}
		}
	} catch (error) {
		// A dialog or more typing can arrive while a wake or admission is in flight.
		const later = dialog() ? savedDraft : draft();
		const restored = later ? `${input}\n${later}` : input;
		const caret = later ? input.length + 1 + (dialog() ? savedCursor : cursor()) : position;
		if (dialog()) {
			savedDraft = restored;
			savedCursor = caret;
		} else {
			draft.set(restored);
			cursor.set(caret);
		}
		notice.set(clean(`${String(error)} · draft retained · check history before resending`));
	}
}

function keyPressed(key: KeyEvent): boolean {
	if (key.kind === "release") return false;
	const request = dialog();
	const cancel = key.id === "escape" || key.id === "ctrl+c";
	const enter = key.id === "enter" || key.id === "ctrl+enter";
	if (key.id === "ctrl+d") {
		done.resolve();
		return true;
	}
	if (!cancel && !enter) return false;
	const text = draft().trim();
	if (!request && enter && text === "/detach") {
		done.resolve();
		return true;
	}
	if (connection() && (cancel || !text || request)) return true;
	notice.set("");
	if (request) {
		let value = cancel ? undefined : draft();
		if (!cancel && request.kind === "select") {
			const item = /^\d+$/.test(text) ? request.options[Number(text) - 1] : undefined;
			if (item === undefined) {
				notice.set("Choose one of the numbered options");
				return true;
			}
			value = typeof item === "string" ? item : item.label;
		}
		if (room?.socket.send({ t: "ui-response", reqId: request.reqId, value })) {
			pending.delete(request.reqId);
			nextDialog();
		} else notice.set("Answer not sent");
		return true;
	}
	if (cancel) {
		if (!room?.socket.send({ t: "abort" })) notice.set("Interrupt not sent");
		return true;
	}
	if (!text) {
		if (state()?.queuedMessageCount && !room?.socket.send({ t: "deliver-queue" })) notice.set("Not sent");
		return true;
	}
	const input = draft();
	const position = cursor();
	draft.set("");
	cursor.set(0);
	void submit(input, position, key.id === "ctrl+enter");
	return true;
}

const surface = createSurface(() => ({
	main: (
		<>
			<For each={history}>{block => {
				const node = <text wrap="word" text={block.text} /> as UiNode;
				settle(node);
				return node;
			}}</For>
			<Show when={streaming}><text wrap="word" text={streaming} /></Show>
			<Show when={running}><text wrap="word" text={running} /></Show>
			<Show when={dialog}>{request => <text wrap="word" text={question(request)} />}</Show>
		</>
	),
	dock: (
		<col>
			<text text={() => {
				const current = state();
				const activity = connection() || (paused() ? "paused" : current?.isStreaming ? "working" : "ready");
				return clean([activity, current?.sessionName, current?.model?.id, current?.thinkingLevel,
					current?.queuedMessageCount ? `${current.queuedMessageCount} queued` : "", current?.cwd].filter(Boolean).join(" · "));
			}} wrap="none" />
			<Show when={notice}><text text={notice} wrap="word" /></Show>
			<editor text={draft} cursor={cursor} maxLines={8} prompt="› " placeholder="/help · Esc interrupts · Ctrl+D detaches"
				onEdit={edit => {
					if (edit.len !== draft().length) return;
					draft.update(value => value.slice(0, edit.from) + edit.text + value.slice(edit.to));
					cursor.set(edit.cursor);
				}} />
		</col>
	),
}));
surface.focus(surface.dock()[0]!.children().at(-1)!);
const host = await startHost({
	surface,
	theme: currentTheme,
	// The default editor consumes Ctrl+D as forward-delete and Ctrl+Enter as newline.
	intercept: event => event.type === "key" && (event.key.id === "ctrl+d" || event.key.id === "ctrl+enter") && keyPressed(event.key),
	onKey: keyPressed,
});
let snapshot: Block[] | undefined;
let timer: NodeJS.Timeout | undefined;

function reset(status: string): void {
	clearTimeout(timer);
	connection.set(status);
	snapshot = undefined;
	pending.clear();
	nextDialog();
	tools.clear();
	running.set("");
	streaming.set("");
}

async function resolveSocket(): Promise<string> {
	const exe = process.env.AGENT_OMP_UI_EXE;
	const session = process.env.AGENT_OMP_SESSION;
	if (!exe || !session) throw new Error("Missing terminal launcher");
	const child = Bun.spawn([exe, "terminal", "--attach", session, "--resolve"], {
		stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: lifetime.signal,
	});
	const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	const unix = stdout.trim();
	if (code !== 0 || !path.isAbsolute(unix)) throw new Error(stderr.trim() || "Failed to wake session");
	return unix;
}

function disconnect(slept = false): void {
	if (!room) return;
	room.slept.resolve(slept);
	room.socket.onFrame = undefined;
	room.socket.onClose = undefined;
	room.socket.close();
	room = undefined;
}

// Only an explicit submission invokes the launcher. Passive views follow the marker,
// including a publication between the host's unlink-before-bye and our watch setup.
function sleep(byRequest: boolean): void {
	disconnect(byRequest);
	reset("sleeping");
	const follow = async () => {
		let unix: string;
		try {
			unix = (await Bun.file(marker).text()).trim();
		} catch (error) {
			if (!isEnoent(error)) notice.set(clean(String(error)));
			return;
		}
		if (watcher === watch && path.dirname(unix) === directory && unix.endsWith(".sock")) void attach(unix).catch(showError);
	};
	const showError = (error: unknown) => notice.set(clean(String(error)));
	let watch: fs.FSWatcher;
	try {
		watch = fs.watch(directory, (_, name) => {
			if (!name || name === markerName) void follow();
		});
		watch.on("error", showError);
		watcher = watch;
		if (byRequest) void follow();
	} catch (error) {
		showError(error);
	}
}

function failed(error: unknown): void {
	joining?.reject(error);
	joining = undefined;
	if (lifetime.signal.aborted) return;
	sleep(false);
	notice.set(clean(String(error)));
}

function attach(unix?: string): Promise<Room> {
	watcher?.close();
	watcher = undefined;
	reset(unix ? "connecting" : "waking");
	joining = Promise.withResolvers<Room>();
	void connect(unix).catch(failed);
	return joining.promise;
}

async function connect(unix?: string): Promise<void> {
	unix ??= await resolveSocket();
	if (path.dirname(unix) !== directory || !fs.lstatSync(unix).isSocket()) throw new Error("Invalid runtime socket");
	const link = parseCollabLink((await post<{ url: string }>(unix, "attach")).url);
	if ("error" in link || !link.writeToken) throw new Error("Expected a writable local session link");
	const target = new URL(link.wsUrl);
	if (target.origin !== `ws://127.0.0.1:${process.env.AGENT_OMP_SHARED_RELAY_PORT}` || target.username || target.password) {
		throw new Error("Session link is not on the private relay");
	}
	const key = await importRoomKey(link.key);
	if (lifetime.signal.aborted) return;
	const socket = new CollabSocket({ wsUrl: link.wsUrl, role: "guest", key, loopbackGuestToken: token });
	room = { unix, socket, writeToken: Buffer.from(link.writeToken).toString("base64url"), slept: Promise.withResolvers<boolean>() };
	socket.onFrame = frame => batch(() => receive(frame as HostFrame));
	socket.onOpen = introduce;
	socket.onClose = (reason, reconnect) => {
		if (!reconnect) failed(new Error(clean(reason)));
		else {
			reset("reconnecting");
			if (joining) awaitSnapshot();
		}
	};
	awaitSnapshot();
	socket.connect();
}

function awaitSnapshot(): void {
	clearTimeout(timer);
	timer = setTimeout(() => failed(new Error("Session snapshot timed out")), 30_000);
}

function introduce(): void {
	reset("synchronizing");
	awaitSnapshot();
	room?.socket.send({ t: "hello", proto: COLLAB_PROTO, name: "Terminal", writeToken: room.writeToken });
}

function receive(frame: HostFrame): void {
	if (frame.t === "bye") {
		if (frame.reason !== "session sleeping") {
			done.resolve();
			return;
		}
		joining?.reject(new Error("Session went to sleep during connection"));
		joining = undefined;
		sleep(true);
	} else if (frame.t === "error") {
		if (frame.resync && !connection()) introduce();
		else if (!frame.resync && connection()) failed(new Error(clean(frame.message)));
		else notice.set(clean(frame.message));
	} else if (frame.t === "welcome" || frame.t === "snapshot-chunk") {
		if (frame.t === "welcome") {
			if (frame.readOnly || frame.proto !== COLLAB_PROTO) {
				failed(new Error("Incompatible or read-only session"));
				return;
			}
			state.set(frame.state);
			paused.set(frame.state.paused ?? false);
			snapshot = [];
		} else {
			if (!snapshot) return;
			for (const entry of frame.entries) {
				const block = entryBlock(entry);
				if (block) snapshot.push(block);
			}
		}
		if (frame.t === "welcome" ? frame.entryCount === 0 : frame.final) {
			clearTimeout(timer);
			// Reuse settled nodes and local command results when replaying the same journal.
			const previous = history();
			let matched = 0;
			let prefix = 0;
			for (const block of previous) {
				if (block.entryId !== undefined) {
					if (block.entryId !== snapshot[matched]?.entryId) break;
					matched++;
				}
				prefix++;
			}
			if (!prefix) history.set(snapshot);
			else if (prefix !== previous.length || matched !== snapshot.length) {
				const updated = previous.slice(0, prefix);
				for (; matched < snapshot.length; matched++) updated.push(snapshot[matched]!);
				history.set(updated);
			}
			snapshot = undefined;
			connection.set("");
			if (room) joining?.resolve(room);
			joining = undefined;
		} else awaitSnapshot();
	} else if (!connection()) {
		switch (frame.t) {
			case "state":
				state.set(frame.state);
				if (frame.state.paused !== undefined) paused.set(frame.state.paused);
				break;
			case "entry": {
				const block = entryBlock(frame.entry);
				if (block) history.update(items => [...items, block]);
				break;
			}
			case "event": eventReceived(frame.event); break;
			case "ui-request": pending.set(frame.request.reqId, frame.request); nextDialog(); break;
			case "ui-request-end": pending.delete(frame.reqId); nextDialog(); break;
		}
	}
}

for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.once(sig, () => done.resolve());
try {
	void attach(initialSocket).catch(done.reject);
	await done.promise;
} finally {
	lifetime.abort();
	clearTimeout(timer);
	watcher?.close();
	watcher = undefined;
	disconnect();
	await host.stop();
	surface.dispose();
}
