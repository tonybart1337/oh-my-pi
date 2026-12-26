/** @jsxImportSource @oh-my-pi/pi-tui */
/** A disposable OMP view: read-only display settings, no local agent, credentials or replica file. */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { batch, computed, effect, type KeyEvent, Show, signal } from "@oh-my-pi/pi-tui";
import { normalizeLineEndings, shortenHomeIn, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import type { AgentEvent, HostFrame, SessionEntry, SessionState, WireMessage } from "@oh-my-pi/pi-wire";
import { CombinedAutocompleteProvider, type SlashCommand } from "../autocomplete/autocomplete";
import { importRoomKey } from "../collab/crypto";
import { COLLAB_PROTO, type CollabUiRequest, parseCollabLink } from "../collab/protocol";
import { CollabSocket } from "../collab/relay-client";
import { KeybindingsManager, setKeybindings } from "../config/keybindings/keybindings";
import { Settings } from "../config/settings";
import { composerBorderColor } from "../modes/interactive/border-color";
import { AppFrame } from "../modes/interactive/frame";
import { predictedStatusLine } from "../modes/interactive/status-prediction";
import {
	cfgAutocompleteMaxVisible, cfgComposerShape, cfgGitEnabled, cfgShowHardwareCursor, cfgStartupQuiet,
	cfgTuiImeSafeCursor, cfgTuiResizeScrollback, cfgTuiScreen, cfgTuiVimMode, themePreferences,
} from "../modes/settings";
import { statusLinePreferences } from "../modes/status-line-host";
import type { TranscriptBlock } from "../ui/shell";
import type { StatusFacts } from "../ui/status/facts";
import "../ui/styles/messages";
import "../ui/styles/tools";
import { initTheme } from "../ui/theme/service";
import "../ui/tools";
import { AssistantMessageBlock } from "../ui/transcript/messages/assistant-message";
import { UserMessage } from "../ui/transcript/messages/user-message";
import { ToolBlock, ToolCall, type ToolCallResult } from "../ui/transcript/tool-block";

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
/** Why the host ended the room. */
let farewell = "";
const connection = signal("connecting");
const state = signal<SessionState | undefined>(undefined);
const paused = signal(false);
const settings = await Settings.loadReadOnly();
initTheme(themePreferences(settings));
setKeybindings(KeybindingsManager.create());
const app = new AppFrame({
	version: VERSION,
	shape: cfgComposerShape.get(settings),
	quiet: cfgStartupQuiet.get(settings),
	intro: true,
	vim: cfgTuiVimMode.get(settings),
	autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(settings),
	hardwareCursor: cfgShowHardwareCursor.get(settings),
	imeSafeCursor: cfgTuiImeSafeCursor.get(settings),
});
app.screen.set(cfgTuiScreen.get(settings));
const { composer, shell } = app;
const { transcript } = shell;
const draft = composer.text;
const cursor = composer.cursor;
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

const replayed: string[] = [];
const tools = new Map<string, { call: ToolCall; block: TranscriptBlock }>();
const streaming = signal<AssistantMessage | undefined>(undefined);
let liveReply: TranscriptBlock | undefined;
const hideThinking = signal(false);
const expanded = signal(false);
const usage = signal<StatusFacts["usage"]>({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, premiumRequests: 0, cost: 0 });

function showText(text: string): void {
	transcript.settle(transcript.append(() => <text wrap="word" text={clean(text)} />));
}

function showTool(id: string, name: string, args: unknown, timestamp?: number) {
	const existing = tools.get(id);
	if (existing) return existing;
	let call!: ToolCall;
	const block = transcript.append(() => {
		call = new ToolCall({ id, name, args, timestamp });
		call.setArgsComplete();
		effect(() => call.setExpanded(expanded()));
		return <ToolBlock call={call} />;
	});
	const mounted = { call, block };
	tools.set(id, mounted);
	return mounted;
}

function endStream(): void {
	if (liveReply) transcript.remove(liveReply);
	liveReply = undefined;
	streaming.set(undefined);
}

function finishTools(): void {
	for (const { block } of tools.values()) transcript.settle(block);
	tools.clear();
}

function present(entry: SessionEntry): void {
	replayed.push(entry.id);
	switch (entry.type) {
		case "custom_message":
			if (entry.display) showText(`${entry.customType} › ${content(entry.content)}`);
			return;
		case "compaction": case "branch_summary": showText(`Summary › ${entry.summary}`); return;
		case "message": break;
		default: return;
	}
	const message = entry.message;
	switch (message.role) {
		case "user": {
			const richText = message.richText ?? [clean(content(message.content))];
			transcript.settle(transcript.append(() => <UserMessage model={{ richText, timestamp: message.timestamp, synthetic: message.synthetic }} />));
			break;
		}
		case "developer": showText(content(message.content)); break;
		case "assistant": {
			endStream();
			// The collab host sends the original message envelope. WireMessage declares only the portable subset.
			const reply = message as AssistantMessage;
			if (message.content.some(part => part.type !== "toolCall") || message.errorMessage) {
				transcript.settle(transcript.append(() => <AssistantMessageBlock model={{ message: reply, finalized: true, hideThinking, expandThinking: expanded }} />));
			}
			for (const part of message.content) {
				if (part.type === "toolCall") showTool(part.id, part.name, part.arguments, message.timestamp);
			}
			const u = message.usage;
			if (u) usage.update(prev => ({ ...prev, input: prev.input + u.input, output: prev.output + u.output,
				cacheRead: prev.cacheRead + u.cacheRead, cacheWrite: prev.cacheWrite + u.cacheWrite, cost: prev.cost + u.cost.total }));
			break;
		}
		case "toolResult": {
			const { call, block } = showTool(message.toolCallId, message.toolName, {});
			call.updateResult(message, false, message.timestamp);
			transcript.settle(block);
			tools.delete(message.toolCallId);
			break;
		}
	}
}

function eventReceived(event: AgentEvent): void {
	switch (event.type) {
		case "message_update":
			if (event.message.role !== "assistant") break;
			streaming.set(event.message as AssistantMessage);
			liveReply ??= transcript.append(() => <AssistantMessageBlock model={{ message: streaming, transient: true, hideThinking, expandThinking: expanded }} />);
			break;
		case "message_end": endStream(); break;
		case "tool_execution_start":
			showTool(event.toolCallId, event.toolName, event.args).call.setExecutionStarted();
			break;
		case "tool_execution_update": {
			const partial = event.partialResult as ToolCallResult | null;
			if (partial?.content) tools.get(event.toolCallId)?.call.updateResult(partial, true);
			break;
		}
		case "agent_end": endStream(); finishTools(); break;
		case "notice":
			if (event.source !== "collab" || event.level !== "info") notice.set(clean(event.message));
			break;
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
	composer.setText(text);
	composer.setCursor(next ? text.length : savedCursor);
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
	if (output) showText(output);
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
			composer.setText(restored);
			composer.setCursor(caret);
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
	if (composer.completing() && (key.id === "escape" || key.id === "enter")) return false;
	if (key.id === "ctrl+t") { hideThinking.update(value => !value); return true; }
	if (key.id === "ctrl+o") { expanded.update(value => !value); return true; }
	if (key.id === "alt+up" && !request && !connection()) {
		const queue = state()?.queue;
		if (!queue) return false;
		const kind = queue.followUp.length ? "followUp" : "steering";
		const text = queue[kind].at(-1);
		if (!text || (kind === "steering" && queue.steering.length <= queue.liveSteered)) return false;
		if (!room?.socket.send({ t: "unqueue", queue: kind, text, reqId: ++takeBack })) notice.set("Queue not changed");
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
	if (key.id === "enter") return false;
	queueNext = true;
	composer.submit();
	return true;
}

let queueNext = false;
let takeBack = 0;
composer.onSubmit = (input, richText) => {
	const queue = queueNext;
	queueNext = false;
	if (!input.trim()) return;
	if (input.trim() === "/detach") { done.resolve(); return; }
	composer.addToHistory(input, richText);
	notice.set("");
	void submit(input, input.length, queue);
};
composer.addKeyHandler(keyPressed);
shell.dock.slot("ask").set(() => <Show when={dialog}>{request => <text wrap="word" text={question(request)} />}</Show>);
shell.dock.slot("report").set(() => <Show when={notice}><text wrap="word" text={notice} /></Show>);
const bar = statusLinePreferences(settings);
const initial = predictedStatusLine({ settings: bar, facts: { usingSubscription: false, autoCompact: true,
	context: { tokens: 0, window: 0, percent: null } } }, process.cwd()).facts();
const git = signal<StatusFacts["git"]>(undefined);
async function updateCheckout(): Promise<void> {
	const cwd = state()?.cwd;
	if (!cfgGitEnabled.get(settings) || !cwd || cwd !== process.cwd()) return;
	const repo = vcs.repoForDisplay(cwd) ?? vcs.repo(cwd);
	if (!repo) return;
	const [branch, status] = await Promise.all([repo.label(), repo.statusSummary()]);
	git.set({ branch: branch ?? null, status: status ?? null, pr: null });
}
const startedAt = signal<number | undefined>(undefined);
app.setStatusLine({ settings: () => bar, facts: computed(() => {
	const current = state();
	const model = current?.model;
	const ctx = current?.contextUsage;
	return { ...initial, now: Date.now(), cwd: current?.cwd ?? initial.cwd, git: git(), sessionId: id,
		sessionName: current?.sessionName, usage: usage(), turnStartedAt: startedAt(), awaitingAnswer: !!dialog(),
		thinkingLevel: current?.thinkingLevel,
		model: model && { ...model, thinking: current?.thinkingLevel !== undefined, contextWindow: model.contextWindow ?? undefined },
		context: { tokens: ctx?.tokens ?? 0, window: ctx?.contextWindow ?? model?.contextWindow ?? 0, percent: ctx?.percent ?? null },
	};
}) }, null);
effect(() => {
	const current = state();
	composer.setBorderColor(composerBorderColor({ inputMode: undefined, vimMode: composer.vimMode(),
		sessionName: bar.sessionAccent ? current?.sessionName : undefined, thinkingLevel: current?.thinkingLevel ?? "off" }));
	const status = connection() || (paused() ? "paused" : "");
	composer.setNotice(status || undefined);
	const working = !status && current?.isStreaming;
	if (working && !startedAt.peek()) startedAt.set(Date.now());
	if (!working && startedAt.peek()) startedAt.set(undefined);
	app.hud.status.row.set(working ? { kind: "working", spec: { startedAt: startedAt.peek()!, label: "Working…", interruptKey: "escape" } } : undefined);
	const queue = current?.queue;
	app.hud.queue.groups.set(queue ? [
		{ kind: "steering", messages: queue.steering.map(clean) },
		{ kind: "follow-up", messages: queue.followUp.map(clean) },
	] : []);
});
function completeCommands(controls?: ControlReply["controls"]): void {
	const commands = new Map<string, SlashCommand>();
	for (const name of ["help", "usage", "status", "models", "abort", "retry", "resume", "detach", "exit"]) commands.set(name, { name });
	for (const item of controls?.commands ?? []) commands.set(item.name, { name: item.name, description: item.description });
	for (const name of ["model", "switch"]) commands.set(name, { name, description: "Switch model", getArgumentCompletions: prefix =>
		controls?.models.map(model => `${model.provider}/${model.id}`).filter(value => value.includes(prefix)).map(value => ({ value, label: value })) ?? null });
	composer.setAutocomplete(new CombinedAutocompleteProvider([...commands.values()]));
}
completeCommands();
let snapshot: SessionEntry[] | undefined;
let timer: NodeJS.Timeout | undefined;

function reset(status: string): void {
	clearTimeout(timer);
	connection.set(status);
	snapshot = undefined;
	pending.clear();
	nextDialog();
	endStream();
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
			farewell = frame.reason;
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
			for (const entry of frame.entries) snapshot.push(entry);
		}
		if (frame.t === "welcome" ? frame.entryCount === 0 : frame.final) {
			clearTimeout(timer);
			// A wake normally replays an exact prefix. Never duplicate scrollback or local command output.
			if (!replayed.every((entryId, index) => entryId === snapshot?.[index]?.id)) {
				tools.clear();
				transcript.clear({ history: true });
				replayed.length = 0;
				usage.set(initial.usage);
			}
			for (let index = replayed.length; index < snapshot.length; index++) present(snapshot[index]!);
			if (!state()?.isStreaming) finishTools();
			snapshot = undefined;
			connection.set("");
			void updateCheckout().catch(() => git.set(undefined));
			const owner = room;
			if (owner) void post<ControlReply>(owner.unix, "control", { op: "controls" }).then(reply => {
				if (owner === room) completeCommands(reply.controls);
			}, error => { if (owner === room) notice.set(clean(String(error))); });
			if (room) joining?.resolve(room);
			joining = undefined;
		} else awaitSnapshot();
	} else if (!connection()) {
		switch (frame.t) {
			case "state":
				if (state()?.isStreaming && !frame.state.isStreaming) void updateCheckout().catch(() => git.set(undefined));
				state.set(frame.state);
				if (frame.state.paused !== undefined) paused.set(frame.state.paused);
				break;
			case "entry": present(frame.entry); break;
			case "unqueued":
				if (frame.message) composer.insertText(frame.message.text);
				else notice.set("Already delivered");
				break;
			case "event": eventReceived(frame.event); break;
			case "ui-request": pending.set(frame.request.reqId, frame.request); nextDialog(); break;
			case "ui-request-end": pending.delete(frame.reqId); nextDialog(); break;
		}
	}
}

for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.once(sig, () => done.resolve());
try {
	await app.start({ clearHistory: true, resizeScrollback: cfgTuiResizeScrollback.get(settings) });
	app.playWelcomeIntro();
	void attach(initialSocket).catch(done.reject);
	await done.promise;
} finally {
	lifetime.abort();
	clearTimeout(timer);
	watcher?.close();
	watcher = undefined;
	disconnect();
	await shell.stop();
	if (farewell && farewell !== "session closed") console.log(clean(farewell));
}
