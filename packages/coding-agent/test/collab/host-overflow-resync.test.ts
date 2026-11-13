import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

/** Frames per burst, emitted synchronously: no send can drain in between. */
const BURST = 1000;
/**
 * Padding per burst frame. The socket bounds its backlog by bytes alone (16 MiB, each
 * entry charged its payload plus 1 KiB), so BURST padded frames overflow it.
 */
const PAD = "x".repeat(32 * 1024);

interface Notice {
	level: string;
	message: string;
}

function makeHostContext(eventBus: EventBus, notices: Notice[]): InteractiveModeContext {
	return {
		settings: Settings.isolated(),
		sessionManager: SessionManager.inMemory(),
		session: {
			isStreaming: false,
			isAborting: false,
			isSessionTransitioning: false,
			queuedMessageCount: 0,
			getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
			sessionName: "host session",
			model: undefined,
			thinkingLevel: undefined,
			subscribe: () => () => {},
			emitNotice: (level: string, message: string) => notices.push({ level, message }),
			promptCustomMessage: () => Promise.resolve(),
			abort: () => Promise.resolve(),
		},
		eventBus,
		statusLine: {
			setCollabStatus: () => {},
			facts: () => ({ context: { tokens: 0, window: 0, percent: null } }),
		},
		showStatus: () => {},
		collabHost: undefined,
	} as unknown as InteractiveModeContext;
}

function lifecycle(index: number): Record<string, unknown> {
	return {
		id: `Burst${index}`,
		agent: "task",
		agentSource: "bundled",
		status: "started",
		parentToolCallId: `call-${index}`,
		index,
		pad: PAD,
	};
}

/** One subagent's progress so far; the host queues only the newest per id (`sendLatest`). */
function progress(id: string, toolCount: number): Record<string, unknown> {
	return { index: 0, progress: { id, toolCount }, pad: PAD };
}

interface Progress {
	id: string;
	toolCount: number;
}

function progressFrames(frames: CollabFrame[]): Progress[] {
	return frames.flatMap(frame => {
		if (frame.t !== "bus" || frame.channel !== TASK_SUBAGENT_PROGRESS_CHANNEL) return [];
		const { data } = frame;
		if (typeof data !== "object" || data === null || !("progress" in data)) return [];
		const report = data.progress;
		if (typeof report !== "object" || report === null || !("id" in report) || !("toolCount" in report)) return [];
		const { id, toolCount } = report;
		return typeof id === "string" && typeof toolCount === "number" ? [{ id, toolCount }] : [];
	});
}

/**
 * Waits for a frame-level condition. Delivery crosses real WebCrypto sealing and
 * the in-memory relay's async dispatch, which fake timers cannot drive.
 */
async function until(predicate: () => boolean, message: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(message);
		await Bun.sleep(5);
	}
}

/** Whether a marker bus frame (emitted after a burst) has arrived; FIFO puts any earlier frame ahead of it. */
function hasMarker(frames: CollabFrame[], id: string): boolean {
	return frames.some(
		frame =>
			frame.t === "bus" &&
			typeof frame.data === "object" &&
			frame.data !== null &&
			"id" in frame.data &&
			frame.data.id === id,
	);
}

interface Guest {
	socket: CollabSocket;
	frames: CollabFrame[];
	closes: string[];
}

async function joinGuest(host: CollabHost): Promise<Guest> {
	const parsed = parseCollabLink(host.link);
	if ("error" in parsed) throw new Error(parsed.error);
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key: await importRoomKey(parsed.key) });
	const guest: Guest = { socket, frames: [], closes: [] };
	socket.onFrame = frame => guest.frames.push(frame);
	socket.onClose = reason => guest.closes.push(reason);
	socket.onOpen = () => {
		socket.send({
			t: "hello",
			proto: COLLAB_PROTO,
			name: "probe-guest",
			writeToken: parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined,
		});
	};
	socket.connect();
	await until(() => guest.frames.some(frame => frame.t === "snapshot-chunk" && frame.final), "guest never welcomed");
	return guest;
}

function count(frames: CollabFrame[], t: CollabFrame["t"]): number {
	return frames.filter(frame => frame.t === t).length;
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	installInMemoryRelay();
});

afterEach(() => {
	uninstallInMemoryRelay();
	AgentRegistry.resetGlobalForTests();
});

describe("collab host send backlog", () => {
	it("keeps sharing through a burst while no guest is connected, and a later joiner still gets current state", async () => {
		const bus = new EventBus();
		const notices: Notice[] = [];
		const host = new CollabHost(makeHostContext(bus, notices));
		await host.start("ws://localhost:8788");
		try {
			for (let i = 0; i < BURST; i++) bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle(i));

			// Joining proves the room survived the burst.
			const guest = await joinGuest(host);
			// Nothing from before the join is replayed live; the welcome covers it.
			expect(count(guest.frames, "bus")).toBe(0);
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle(BURST));
			await until(() => hasMarker(guest.frames, `Burst${BURST}`), "post-join frame not delivered");
			expect(count(guest.frames, "bus")).toBe(1);
			expect(count(guest.frames, "welcome")).toBe(1);
			expect(notices.filter(notice => notice.level === "warning")).toEqual([]);
			expect(host.relayConnected).toBe(true);
			guest.socket.close();
		} finally {
			await host.stop("test cleanup").catch(() => {});
		}
	}, 20_000);

	it("resyncs connected guests instead of ending sharing when a burst overflows the backlog", async () => {
		const bus = new EventBus();
		const notices: Notice[] = [];
		const host = new CollabHost(makeHostContext(bus, notices));
		await host.start("ws://localhost:8788");
		try {
			const guest = await joinGuest(host);
			expect(count(guest.frames, "welcome")).toBe(1);

			for (let i = 0; i < BURST; i++) bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle(i));
			await until(() => count(guest.frames, "welcome") === 2, "guest was not resynced");
			const resync = guest.frames.findLastIndex(frame => frame.t === "welcome");
			await until(
				() => guest.frames.slice(resync).some(frame => frame.t === "snapshot-chunk" && frame.final),
				"resync snapshot incomplete",
			);

			// The overflowing burst was shed, not partly delivered after the resync.
			expect(guest.frames.slice(resync).some(frame => frame.t === "bus")).toBe(false);
			expect(count(guest.frames, "bus")).toBeLessThan(BURST);
			expect(notices.filter(notice => notice.level === "warning")).toEqual([]);
			expect(guest.closes).toEqual([]);
			expect(host.relayConnected).toBe(true);

			// Live traffic flows again after the resync.
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle(BURST));
			await until(() => hasMarker(guest.frames.slice(resync), `Burst${BURST}`), "post-resync frame not delivered");
			guest.socket.close();
		} finally {
			await host.stop("test cleanup").catch(() => {});
		}
	}, 20_000);

	it("replays an ask posted while the overflowed backlog drains instead of settling it unavailable", async () => {
		const bus = new EventBus();
		const notices: Notice[] = [];
		const host = new CollabHost(makeHostContext(bus, notices));
		await host.start("ws://localhost:8788");
		try {
			const guest = await joinGuest(host);
			for (let i = 0; i < BURST; i++) bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle(i));
			// The recovering socket refuses the ask for every writer; the resync welcome must carry it.
			const ask = host.requestGuestUi({ kind: "select", title: "pick one", options: [{ label: "a" }] });
			if (!ask) throw new Error("host did not offer the ask");
			await until(() => count(guest.frames, "welcome") === 2, "guest was not resynced");
			const resync = guest.frames.findLastIndex(frame => frame.t === "welcome");
			await until(
				() => guest.frames.slice(resync).some(frame => frame.t === "ui-request"),
				"resync did not replay the ask",
			);
			const request = guest.frames.slice(resync).find(frame => frame.t === "ui-request");
			if (request?.t !== "ui-request") throw new Error("missing replayed ask");
			guest.socket.send({ t: "ui-response", reqId: request.request.reqId, value: "a" });
			expect(await ask).toEqual({ kind: "answered", value: "a" });
			guest.socket.close();
		} finally {
			await host.stop("test cleanup").catch(() => {});
		}
	}, 20_000);

	it("resyncs when distinct subagents' progress overflows the backlog, and none of it outlives the resync", async () => {
		const bus = new EventBus();
		const notices: Notice[] = [];
		const host = new CollabHost(makeHostContext(bus, notices));
		await host.start("ws://localhost:8788");
		try {
			const guest = await joinGuest(host);
			// Distinct ids never supersede each other, so the keyed progress fills the queue
			// with nothing but broadcasts: the host's own overload, which resyncs.
			for (let i = 0; i < BURST; i++) bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress(`Burst${i}`, 1));
			// Still draining: the recovering socket refuses keyed progress too.
			bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("Burst0", 2));
			await until(() => count(guest.frames, "welcome") === 2, "guest was not resynced");
			const resync = guest.frames.findLastIndex(frame => frame.t === "welcome");
			await until(
				() => guest.frames.slice(resync).some(frame => frame.t === "snapshot-chunk" && frame.final),
				"resync snapshot incomplete",
			);
			expect(progressFrames(guest.frames.slice(resync))).toEqual([]);
			expect(progressFrames(guest.frames).length).toBeLessThan(BURST);
			expect(progressFrames(guest.frames).some(p => p.toolCount === 2)).toBe(false);

			// Keyed progress flows again after the resync.
			bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("Burst0", 3));
			await until(
				() => progressFrames(guest.frames.slice(resync)).some(p => p.id === "Burst0" && p.toolCount === 3),
				"post-resync progress not delivered",
			);
			expect(notices.filter(notice => notice.level === "warning")).toEqual([]);
			expect(guest.closes).toEqual([]);
			expect(host.relayConnected).toBe(true);
			guest.socket.close();
		} finally {
			await host.stop("test cleanup").catch(() => {});
		}
	}, 20_000);

	it("survives repeated overflow bursts with one resync per drain", async () => {
		const bus = new EventBus();
		const notices: Notice[] = [];
		const host = new CollabHost(makeHostContext(bus, notices));
		await host.start("ws://localhost:8788");
		try {
			const guest = await joinGuest(host);
			for (let round = 1; round <= 5; round++) {
				for (let i = 0; i < BURST; i++) bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle(i));
				await until(() => count(guest.frames, "welcome") === round + 1, `round ${round} not resynced`);
			}
			// A marker after the last burst flushes anything still queued ahead of it,
			// including a duplicate resync.
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle(BURST));
			await until(() => hasMarker(guest.frames, `Burst${BURST}`), "post-burst marker not delivered");
			expect(count(guest.frames, "welcome")).toBe(6);
			expect(notices.filter(notice => notice.level === "warning")).toEqual([]);
			expect(host.relayConnected).toBe(true);
			guest.socket.close();
		} finally {
			await host.stop("test cleanup").catch(() => {});
		}
	}, 20_000);
});
