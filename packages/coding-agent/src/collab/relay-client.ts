/**
 * Client-side WebSocket wrapper for collab live-session sharing.
 *
 * Connects to a relay room, seals/opens AES-GCM frames, and reconnects with
 * exponential backoff on transient drops. Guests also survive the relay's
 * host-drop room teardown while the host recreates the room, and a host whose
 * connection dropped outlasts the relay still holding that connection; other
 * fatal relay close codes (host conflict, room full) and guest decryption
 * failures never reconnect. Hosts discard undecryptable guest frames without
 * closing the room.
 */
import { getProxyForUrl } from "@oh-my-pi/pi-ai/utils/proxy";
import { logger } from "@oh-my-pi/pi-utils";
import { sealText } from "@oh-my-pi/pi-utils/aes-gcm";
import { FrameStream, GuestFrameOrder, HostFrameOrder } from "@oh-my-pi/pi-wire/frame-order";
import { RelayRetry } from "@oh-my-pi/pi-wire/relay-retry";
import { open } from "./crypto";
import { type CollabFrame, type EncodedFrame, encodeEventFrame, type RelayControlMessage } from "./protocol";
import { packEnvelope, unpackEnvelope } from "./protocol";
import { MAX_REPLICATED_PAYLOAD_BYTES } from "./replication-shrink";

type CollabEvent = Extract<CollabFrame, { t: "event" }>["event"];

const RELAY_CLOSE_REASONS: Record<number, string> = {
	4001: "room closed",
	4004: "no such room",
	4009: "a host is already connected for this room",
	4029: "room is full",
};

/**
 * How long after a transient drop a host keeps retrying the relay's duplicate-host
 * close (4009). The client can see its connection end before the relay does, and
 * the relay refuses the reconnect until its liveness check retires the old socket:
 * the public relay took about 40 s for a connection that went silent, and Bun's
 * default WebSocket idle timeout, which the reference relay inherits, is 120 s. A
 * refusal after this window, or on a first connect, is a real second host.
 */
export const HOST_RECLAIM_WINDOW_MS = 150_000;
/**
 * Backoff cap for those reclaim retries. Each one is a single upgrade the relay
 * refuses at once, so a short cap costs little and lands the reclaim within a few
 * seconds of the relay retiring the old socket instead of up to 30 s later.
 */
export const HOST_RECLAIM_BACKOFF_MAX_MS = 5_000;
/**
 * How long a reclaim-time open stays provisional. The relay refuses a duplicate
 * host from its open handler, so the 4009 close frame follows the upgrade
 * response directly; an open that outlives this (or delivers any relay message
 * first) is accepted. Until then the room reset, `onOpen` and the send queue stay
 * untouched, so a refusal cannot drop the guest roster or drain the backlog into
 * a doomed socket.
 */
export const HOST_RECLAIM_CONFIRM_MS = 1_000;
/**
 * How often an open relay socket is pinged. A network that drops without a
 * reset (Wi-Fi lost, a laptop sleeping) leaves the socket reading as open, and
 * nothing reveals the loss until the next write: an idle host would stay
 * unreachable, its room long since retired by the relay, until someone typed.
 */
export const RELAY_PING_INTERVAL_MS = 15_000;
/** A socket that has heard nothing, not even a pong, for this long is dropped and retried. */
export const RELAY_SILENCE_LIMIT_MS = 40_000;
/**
 * Ceiling on the queue's summed charge: a frame's serialized length, or the bytes a
 * lazy batch's iterator keeps reachable, plus {@link PENDING_SEND_OVERHEAD_BYTES} per
 * entry. The head's charge is waived (see {@link CollabSocket.#fits}), so the true
 * ceiling is this plus one entry. It is the queue's only global bound: a flood of tiny
 * frames is bounded by the same number as a few large ones. There is deliberately no
 * entry-count cap: a welcome snapshot holds the head for as long as the relay takes to
 * drain it, and a count cap would end the room for the live frames a busy agent emits
 * meanwhile, however little memory they hold (#17286).
 */
const MAX_PENDING_SEND_BYTES = 16 * 1024 * 1024;
/** Charged per queued entry on top of its payload: the entry record, its iterator, and its seal promise. */
const PENDING_SEND_OVERHEAD_BYTES = 1024;
/** Entries one guest may hold. A peer at its share is shed, not the room. */
const MAX_PEER_PENDING_SENDS = 32;
/**
 * Settled retirement records kept, as a memory backstop only. Correctness is an
 * *ordering* obligation, not a count: a record must outlive the frames that were
 * already on {@link CollabSocket.#recvChain} when the departure arrived, so only
 * settled records are evicted. Needed because relay ids climb for the room's
 * lifetime, so a view-link client could add one entry per connect/disconnect cycle.
 */
const MAX_RETIRED_PEERS = 256;
const WS_BACKPRESSURE_THRESHOLD = 64 * 1024;
const WS_BACKPRESSURE_DRAIN_THRESHOLD = 32 * 1024;
const WS_BACKPRESSURE_DRAIN_RETRY_MS = 25;

/** An assistant streaming delta queued by {@link CollabSocket.sendLatest}, kept so a superseding update can carry it. */
interface PendingMessageDelta {
	contentIndex: number;
	type: "text_delta" | "thinking_delta" | "toolcall_delta";
	delta: string;
}

interface PendingSend {
	frames: Iterator<CollabFrame | string>;
	targetPeer: number;
	/** Numbers these frames as they are sealed. */
	stream: FrameStream;
	/** Payload charged against {@link MAX_PENDING_SEND_BYTES} on top of the per-entry overhead; waived while this entry is the head. */
	bytes: number;
	/** Materializes frames as the transport drains; the welcome-plus-snapshot batch. */
	lazy: boolean;
	/** Carries no replica state (notice mirrors, `state`, `agents`), so it is dropped under pressure. */
	advisory: boolean;
	cancelled: boolean;
	eager: boolean;
	onPrepared?: () => void;
	preparedEnvelope?: Uint8Array;
	/** Next batch frame, pulled right after a write so an exhausted batch leaves the head at once. */
	head?: CollabFrame | string;
	/** Supersession key from {@link CollabSocket.sendLatest}; a newer send under it cancels this one while queued. */
	key?: string;
	/** The streaming delta this `sendLatest` frame carries; folded into the update that supersedes it. */
	messageDelta?: PendingMessageDelta;
}

export interface CollabSocketOptions {
	/** wss://host[:port]/r/<roomId> — no query string. */
	wsUrl: string;
	role: "host" | "guest";
	key: CryptoKey;
	/** Local terminal only. Never pass this capability through a proxy or to a remote relay. */
	loopbackGuestToken?: string;
}

export class CollabSocket {
	/** Fires after every successful (re)connect. */
	onOpen?: () => void;
	onFrame?: (frame: CollabFrame, fromPeer: number) => void;
	onControl?: (msg: RelayControlMessage) => void;
	/** Fires on each close; `willReconnect` distinguishes retries from terminal shutdown. */
	onClose?: (reason: string, willReconnect: boolean) => void;
	/** A targeted backlog was discarded to keep the room alive; the peer must resync. Always deferred to a microtask. */
	onPeerOverload?: (peerId: number) => void;
	/**
	 * Host only: the send backlog overflowed with no peer left to shed, was
	 * discarded, and the transport has since drained. Every peer missed frames, so
	 * the owner must send each one its full state again (welcome + snapshot).
	 * `discardedPeers` holds the targets of discarded targeted frames, which may
	 * include peers the owner no longer registers. Fires at most once per drain.
	 */
	onResync?: (discardedPeers: ReadonlySet<number>) => void;

	readonly #opts: CollabSocketOptions;
	#ws: WebSocket | null = null;
	readonly #retry = new RelayRetry();
	#backpressureDrainTimer: NodeJS.Timeout | undefined;
	#attempt = 0;
	/** Terminal state: intentional close or fatal failure. Cleared by connect(). */
	#closed = false;
	/** Allows a previously joined guest to outlive room recreation races. */
	#retryMissingRoom = false;
	/** Set while a transient drop is being retried; the next open is a new room. */
	#rejoining = false;
	/**
	 * Until when a host takes the relay's duplicate-host close to be its own dropped connection.
	 * Left set after a reclaim holds: only a reconnect can draw a 4009, and every reconnect
	 * starts from the transient-drop path, which re-arms the window from that drop.
	 */
	#hostReclaimUntil: number | undefined;
	/** Backoff for those retries: the relay completes each upgrade before refusing it, so `onopen` cannot reset it. */
	#reclaimAttempt = 0;
	/** A reclaim-time open not yet confirmed by the relay: not writable, not reported open. */
	#provisional: WebSocket | undefined;
	#confirmTimer: NodeJS.Timeout | undefined;
	#heartbeatTimer: NodeJS.Timeout | undefined;
	/** When the current socket last received anything, pongs included. */
	#lastHeard = 0;
	#sending = false;
	#sendGeneration = 0;
	#wakeSender: (() => void) | undefined;
	/**
	 * Admitted regular sends not yet sealed or discarded; {@link flush} awaits a
	 * snapshot of it. A set, not a chain: refused and discarded sends leave no
	 * trace, so a backed-up head cannot accumulate history behind it.
	 */
	#preparing = new Set<Promise<void>>();
	/** Numbers what this side sends; a guest's `hello` begins a new one. */
	#stream = new FrameStream();
	/** Refuse what the relay repeats. They outlive reconnects, as the key does. */
	readonly #fromGuests = new GuestFrameOrder();
	readonly #fromHost = new HostFrameOrder();
	/** Serializes open() so frames are delivered in arrival order. */
	#recvChain: Promise<void> = Promise.resolve();
	#pendingSends: PendingSend[] = [];
	/**
	 * Host overflow recovery in progress: sends are refused until the transport
	 * drains, so nothing refills the queue and each drain costs one snapshot.
	 */
	#resyncing = false;
	/** Targets of the targeted frames the overflow discarded, reported by {@link onResync}. */
	#resyncDiscardedPeers = new Set<number>();
	/**
	 * Peers the relay has retired. Sole authority for the queue invariant: **every
	 * entry in {@link #pendingSends} with a non-zero `targetPeer` is work for a
	 * peer absent from here** (and from {@link #shedPeers}).
	 *
	 * Entered synchronously in {@link #handleMessage}, before any owner callback
	 * runs, so it changes atomically with respect to anything that can enqueue.
	 * Kept past the departure because decryption reorders dispatch: a frame that
	 * finishes opening after its sender's `peer-left` must still be recognised as
	 * stale. The value is whether that obligation is met — whether the frames
	 * received before the departure have been dispatched; only settled records
	 * are evicted.
	 */
	#retiredPeers = new Map<number, boolean>();
	/** Peers whose backlog was just shed; cleared when {@link onPeerOverload} reports them. */
	#shedPeers = new Set<number>();
	/**
	 * Bumped when the relay recreates the room. Ids are reissued, so work deferred
	 * from the old room must not act on the new occupant of the same id.
	 */
	#roomGeneration = 0;

	constructor(opts: CollabSocketOptions) {
		this.#opts = opts;
	}

	get isOpen(): boolean {
		return this.#isWritable(this.#ws);
	}

	/**
	 * False once the relay has retired this peer. Owners read this instead of
	 * keeping their own departure bookkeeping: a frame that finishes decrypting
	 * after its sender's `peer-left` sees `false` here, because reception order is
	 * exact even though dispatch order is not.
	 */
	isServing(peerId: number): boolean {
		return !this.#retiredPeers.has(peerId);
	}

	/**
	 * False while targeted work for the peer is refused outright: it left, or it was
	 * shed and its overload report is pending. A targeted send refused while this
	 * holds was refused for capacity alone.
	 */
	isAdmitting(peerId: number): boolean {
		return !this.#retiredPeers.has(peerId) && !this.#shedPeers.has(peerId);
	}

	/** How `peer` numbers its frames, for the welcome that answers it; undefined for a guest that does not. */
	streamOf(peerId: number): number | undefined {
		return this.#fromGuests.streamOf(peerId);
	}

	/** Fires on every reconnect: the relay recreated the room and reissues peer ids from 1. */
	onRoomRecreated?: () => void;

	connect(): void {
		if (this.#ws || this.#retry.pending) return;
		this.#closed = false;
		this.#resyncing = false;
		this.#retryMissingRoom = false;
		this.#hostReclaimUntil = undefined;
		this.#attempt = 0;
		this.#openSocket();
	}

	/** @returns whether the frame was admitted to the queue; a caller awaiting a reply to it has to settle when it was not. */
	send(frame: CollabFrame | EncodedFrame, targetPeer = 0): boolean {
		if (this.#closed) return false;
		return this.#sendOne(frame, targetPeer);
	}

	/**
	 * Queue a broadcast frame that supersedes every frame still waiting under the
	 * same `key`, for cumulative snapshots where only the newest matters — the
	 * host's streaming `message_update` carries the whole message so far. Bounds
	 * the queue by live keys instead of by emitted frames, so a stream that
	 * outpaces the uplink does not hit the admission cap and end the room (#16956).
	 *
	 * The queue head is never superseded: it may already be sealing or waiting on
	 * backpressure, and cancelling it on every newer frame would starve the guest
	 * of updates for as long as the stream outpaces the drain. Survivors keep
	 * emission order: the newest frame is appended, never moved ahead of frames
	 * queued before it.
	 *
	 * Pass the event an {@link EncodedFrame} carries as `event` so a superseded
	 * assistant text, thinking, or tool-call delta is not lost: its delta string
	 * is prepended to the newest update's delta for the same content block, so
	 * incremental consumers still see every fragment while the snapshot stays the
	 * newest. A fold that would exceed the replication ceiling is skipped; the
	 * guest then recovers superseded text and thinking from the snapshots. A
	 * {@link flush} that covered a superseded frame settles only once its
	 * successor is sealed or refused, so a graceful close still delivers the folded deltas.
	 *
	 * @returns whether the newest frame was admitted.
	 */
	sendLatest(key: string, frame: CollabFrame | EncodedFrame, event?: CollabEvent): boolean {
		if (this.#closed || this.#resyncing) return false;
		const head = this.#pendingSends[0];
		const carried = typeof frame === "string" ? event : frame.t === "event" ? frame.event : undefined;
		const update = carried?.type === "message_update" ? carried : undefined;
		const delta = update?.message.role === "assistant" ? update.assistantMessageEvent : undefined;
		const messageDelta: PendingMessageDelta | undefined =
			delta && (delta.type === "text_delta" || delta.type === "thinking_delta" || delta.type === "toolcall_delta")
				? { contentIndex: delta.contentIndex, type: delta.type, delta: delta.delta }
				: undefined;
		const supersededPrepared: (() => void)[] = [];
		let folded = "";
		for (const pending of this.#pendingSends) {
			if (pending === head || pending.key !== key) continue;
			if (pending.onPrepared) supersededPrepared.push(pending.onPrepared);
			pending.onPrepared = undefined;
			const previous = pending.messageDelta;
			if (
				messageDelta &&
				previous?.contentIndex === messageDelta.contentIndex &&
				previous.type === messageDelta.type
			) {
				folded += previous.delta;
			}
		}
		let outgoing = frame;
		if (update && delta && messageDelta && folded) {
			const combined = folded + messageDelta.delta;
			// Never retain the caller's event: providers mutate their messages after each callback.
			const encoded = encodeEventFrame(
				JSON.stringify({ ...update, assistantMessageEvent: { ...delta, delta: combined } }),
			);
			if (Buffer.byteLength(encoded) <= MAX_REPLICATED_PAYLOAD_BYTES) {
				outgoing = encoded;
				messageDelta.delta = combined;
			}
		}
		this.#discardWhere(pending => pending !== head && pending.key === key);
		return this.#sendOne(outgoing, 0, key, false, messageDelta, supersededPrepared);
	}

	#sendOne(
		frame: CollabFrame | EncodedFrame,
		targetPeer: number,
		key?: string,
		advisory = false,
		messageDelta?: PendingMessageDelta,
		supersededPrepared: readonly (() => void)[] = [],
	): boolean {
		const settleSuperseded = (): void => {
			for (const resolve of supersededPrepared) resolve();
		};
		// The goodbye still goes out: the resync it would supersede never happens.
		if (this.#closed || (this.#resyncing && (typeof frame === "string" || frame.t !== "bye"))) {
			settleSuperseded();
			return false;
		}
		let serialized: string;
		try {
			if (typeof frame !== "string" && frame.t === "hello") {
				this.#stream = new FrameStream();
				frame = { ...frame, stream: this.#stream.id };
			}
			serialized = typeof frame === "string" ? frame : JSON.stringify(frame);
		} catch (err) {
			settleSuperseded();
			this.#failFatal(`could not serialize collab frame: ${String(err)}; rejoin to resync`);
			return false;
		}
		const prepared = Promise.withResolvers<void>();
		let done = false;
		const onPrepared = (): void => {
			done = true;
			this.#preparing.delete(prepared.promise);
			prepared.resolve();
			settleSuperseded();
		};
		const admitted = this.#enqueueSend({
			frames: [serialized].values(),
			targetPeer,
			stream: this.#stream,
			bytes: Buffer.byteLength(serialized),
			lazy: false,
			advisory,
			cancelled: false,
			eager: true,
			onPrepared,
			key,
			messageDelta,
		});
		if (admitted && !done) this.#preparing.add(prepared.promise);
		return admitted;
	}

	/**
	 * Queue a welcome-plus-snapshot as one entry, so welcome and chunks are admitted
	 * together and nothing interleaves with them. A newer batch for the same peer
	 * supersedes a queued one.
	 *
	 * @param retainedBytes bytes {@link frames} keeps reachable until it drains; the batch's charge.
	 * @returns whether the batch was admitted.
	 */
	sendBatch(frames: Iterable<CollabFrame | EncodedFrame>, targetPeer: number, retainedBytes: number): boolean {
		if (this.#closed || this.#resyncing) return false;
		return this.#enqueueSend({
			frames: frames[Symbol.iterator](),
			targetPeer,
			stream: this.#stream,
			bytes: retainedBytes,
			lazy: true,
			advisory: false,
			cancelled: false,
			eager: false,
		});
	}

	/** Broadcast carrying no replica state; dropped rather than shedding a peer or ending the room. */
	broadcastAdvisory(frame: CollabFrame | EncodedFrame): boolean {
		return this.#sendOne(frame, 0, undefined, true);
	}

	/**
	 * Discard everything still queued for a peer that left. The queue is shared
	 * and strictly FIFO, so a half-delivered snapshot would otherwise hold its
	 * head and stall every later frame — including the next guest's welcome —
	 * behind a retransmission the relay drops on arrival.
	 *
	 * @returns how many queued entries were discarded.
	 */
	dropPeer(peerId: number): number {
		if (peerId === 0) return 0;
		return this.#discardWhere(pending => pending.targetPeer === peerId);
	}

	/** Single eviction path: cancels an in-flight head cleanly and refunds its accounting. */
	#discardWhere(match: (pending: PendingSend) => boolean): number {
		if (this.#pendingSends.length === 0) return 0;
		const keep: PendingSend[] = [];
		for (const pending of this.#pendingSends) {
			if (!match(pending)) {
				keep.push(pending);
				continue;
			}
			pending.cancelled = true;
			pending.onPrepared?.();
			pending.onPrepared = undefined;
			pending.frames.return?.(undefined);
		}
		const discarded = this.#pendingSends.length - keep.length;
		this.#pendingSends = keep;
		return discarded;
	}

	/**
	 * A reconnect lands in a room the relay recreated: `local-relay.ts` deletes the
	 * room when the host socket closes, closes every guest with 4001, and hands
	 * out peer ids from 1 again. No `peer-left` announces any of it, so every id
	 * this socket knew is meaningless and may already have been reissued.
	 *
	 * Targeted work is therefore undeliverable and must go. A lazy batch is the
	 * pressing case: nothing else stops it iterating a whole session at a retired
	 * id while every new guest's welcome waits behind it. Retirement records go too —
	 * keeping them would permanently refuse a reissued id, and so does the owner's
	 * view of who is in the room — see {@link onRoomRecreated}, because an id is
	 * also what the owner keys write permission off. Broadcast work is addressed to
	 * whoever is in the room and survives, which is the reconnect backlog contract
	 * the drain tests pin.
	 */
	#resetForRecreatedRoom(): void {
		this.#roomGeneration++;
		this.#fromGuests.leaveAll();
		this.#retiredPeers.clear();
		this.#shedPeers.clear();
		this.#resyncDiscardedPeers.clear();
		const discarded = this.#discardWhere(pending => pending.targetPeer !== 0);
		if (discarded > 0) logger.debug("collab: discarded targeted sends across a reconnect", { discarded });
	}

	/**
	 * The single admission point. One FIFO serves every peer, so pressure is kept
	 * attributable to the peer that causes it:
	 *
	 * - Targeted work for a retired or just-shed peer is refused.
	 * - An admitted batch supersedes the same peer's queued batch: only the newest welcome is consistent.
	 * - A peer at its {@link MAX_PEER_PENDING_SENDS} share is shed, not the room.
	 * - Over capacity, advisories and targeted work never evict another peer: an
	 *   advisory is refused, targeted work may only displace queued advisories.
	 *   A replica-bearing broadcast displaces advisories, then sheds the peer
	 *   holding most of the exhausted resource; a queue of nothing but replica
	 *   broadcasts is the host's own overload: a guest ends its connection, a host
	 *   discards the backlog and resyncs every peer once drained ({@link onResync}).
	 * - The head's charge is waived, so a session larger than the whole budget is
	 *   shareable and live traffic queues behind it instead of shedding its peer.
	 *
	 * @returns whether the entry was queued; a refused entry's `onPrepared` has run.
	 */
	#enqueueSend(entry: PendingSend): boolean {
		const peer = entry.targetPeer;
		if (peer !== 0) {
			if (this.#retiredPeers.has(peer) || this.#shedPeers.has(peer)) return this.#refuse(entry);
			const superseded = entry.lazy
				? (pending: PendingSend) => pending.targetPeer === peer && pending.lazy
				: undefined;
			if (this.#pendingForPeer(peer, superseded) >= MAX_PEER_PENDING_SENDS) {
				this.#shedPeer(peer);
				return this.#refuse(entry);
			}
			// Decided against the queue the supersede would leave, so a refused batch
			// keeps the peer's queued one instead of leaving it with neither.
			if (!this.#fits(entry.bytes, false, superseded)) return this.#refuse(entry);
			if (superseded) this.#discardWhere(superseded);
		}
		if (!this.#fits(entry.bytes, true)) {
			if (entry.advisory) return this.#refuse(entry);
			this.#discardWhere(pending => pending.advisory);
			while (!this.#fits(entry.bytes, true)) {
				if (this.#shedHeaviestPeer()) continue;
				this.#failOverload();
				return this.#refuse(entry);
			}
		}
		this.#pendingSends.push(entry);
		this.#pumpSends();
		return true;
	}

	#refuse(entry: PendingSend): false {
		logger.debug("collab: send refused", { targetPeer: entry.targetPeer, advisory: entry.advisory });
		entry.onPrepared?.();
		return false;
	}

	/**
	 * Whether {@link bytes} more fits the queue, optionally as if its advisories, or the
	 * entries {@link without} matches, were gone. The head is not charged: it is the one
	 * entry draining, and an entry larger than the budget must still be able to.
	 */
	#fits(bytes: number, withAdvisories: boolean, without?: (pending: PendingSend) => boolean): boolean {
		let count = 0;
		let charged = 0;
		for (const pending of this.#pendingSends) {
			if ((!withAdvisories && pending.advisory) || without?.(pending)) continue;
			count++;
			if (pending !== this.#pendingSends[0]) charged += pending.bytes + PENDING_SEND_OVERHEAD_BYTES;
		}
		return count === 0 || charged + bytes + PENDING_SEND_OVERHEAD_BYTES <= MAX_PENDING_SEND_BYTES;
	}

	#pendingForPeer(peerId: number, without?: (pending: PendingSend) => boolean): number {
		let count = 0;
		for (const pending of this.#pendingSends) {
			if (pending.targetPeer === peerId && !without?.(pending)) count++;
		}
		return count;
	}

	/**
	 * Shed the peer holding the largest charge. A head's waived bytes still count: its
	 * drain is what holds every later entry. False when no peer holds any.
	 */
	#shedHeaviestPeer(): boolean {
		const load = new Map<number, number>();
		for (const pending of this.#pendingSends) {
			if (pending.targetPeer === 0) continue;
			const charge = pending.bytes + PENDING_SEND_OVERHEAD_BYTES;
			load.set(pending.targetPeer, (load.get(pending.targetPeer) ?? 0) + charge);
		}
		let heaviest = 0;
		let most = 0;
		for (const [peerId, amount] of load) {
			if (amount > most) {
				heaviest = peerId;
				most = amount;
			}
		}
		if (heaviest === 0) return false;
		this.#shedPeer(heaviest);
		return true;
	}

	/**
	 * Drop a peer's backlog and report it. The report is deferred so the owner's
	 * reaction (a resync error, a notice) cannot re-enter the admission that shed it;
	 * until then the peer is refused, so it is shed and reported once.
	 */
	#shedPeer(peerId: number): void {
		this.dropPeer(peerId);
		if (this.#shedPeers.has(peerId)) return;
		this.#shedPeers.add(peerId);
		const generation = this.#roomGeneration;
		queueMicrotask(() => {
			if (generation !== this.#roomGeneration || !this.#shedPeers.delete(peerId)) return;
			if (this.isServing(peerId)) this.onPeerOverload?.(peerId);
		});
	}

	#failOverload(): void {
		// A guest's queue holds its own prompts and commands: dropping them silently
		// would lose user input, so its overflow stays terminal. The host's queue only
		// holds state it can rebuild from the session, so it resyncs instead.
		if (this.#opts.role === "host") {
			this.#shedBacklogForResync();
			return;
		}
		this.#failFatal(
			"collab send backlog exceeded its limit; rejoin to resync and check whether pending commands ran before retrying",
		);
	}

	#shedBacklogForResync(): void {
		if (this.#closed) return;
		const discarded = this.#pendingSends.length;
		for (const pending of this.#pendingSends) {
			if (pending.targetPeer !== 0) this.#resyncDiscardedPeers.add(pending.targetPeer);
		}
		this.discardPendingSends();
		if (this.#resyncing) return;
		logger.warn("collab: send backlog exceeded its limit; resyncing guests once the transport drains", {
			discarded,
		});
		this.#resyncing = true;
		void this.#resyncWhenWritable();
	}

	async #resyncWhenWritable(): Promise<void> {
		// A reconnect in between is fine: the open wakes this wait, and the owner
		// resyncs whoever is in the room by then.
		while (this.#resyncing && !this.#closed) {
			if (await this.#waitForWritable(this.#sendGeneration)) break;
		}
		if (!this.#resyncing || this.#closed) return;
		this.#resyncing = false;
		const discardedPeers = this.#resyncDiscardedPeers;
		this.#resyncDiscardedPeers = new Set();
		this.onResync?.(discardedPeers);
	}

	/** Host overflow recovery is waiting for the transport to drain; every send but a goodbye is refused. */
	get resyncPending(): boolean {
		return this.#resyncing;
	}

	#pumpSends(): void {
		if (this.#sending || this.#closed) return;
		this.#sending = true;
		const generation = this.#sendGeneration;
		void this.#sendPending(generation)
			.catch((err: unknown) => {
				if (generation === this.#sendGeneration) {
					this.#failFatal(`collab send failed: ${String(err)}; rejoin to resync`);
				}
			})
			.finally(() => {
				if (generation !== this.#sendGeneration) return;
				this.#sending = false;
				if (this.#pendingSends.length > 0) this.#pumpSends();
			});
	}

	async #sendPending(generation: number): Promise<void> {
		while (!this.#closed && generation === this.#sendGeneration) {
			const pending = this.#pendingSends[0];
			if (!pending) return;
			if (pending.lazy) {
				// Advance before the writability gate: resuming past the last frame
				// releases the snapshot, which must not wait on the socket buffer.
				const next = pending.frames.next();
				if (next.done) {
					this.#pendingSends.shift();
					continue;
				}
				if (!(await this.#waitForWritable(generation))) return;
				if (this.#closed || generation !== this.#sendGeneration) return;
				if (pending.cancelled) continue;
				const serialized = typeof next.value === "string" ? next.value : JSON.stringify(next.value);
				const sealed = await sealText(this.#opts.key, serialized, pending.stream.nextIv());
				if (this.#closed || generation !== this.#sendGeneration) return;
				if (pending.cancelled) continue;
				if ((await this.#sendEnvelope(pending, packEnvelope(pending.targetPeer, sealed), generation)) === "stop") {
					return;
				}
				continue;
			}
			// Regular sends are prepared eagerly so flush() can settle before close()
			// hands their envelope to the open socket.
			if (!pending.eager && !(await this.#waitForWritable(generation))) return;
			if (this.#closed || generation !== this.#sendGeneration) return;
			if (pending.cancelled) continue;
			let value = pending.head;
			pending.head = undefined;
			if (value === undefined) {
				const next = pending.frames.next();
				if (next.done) {
					pending.onPrepared?.();
					pending.onPrepared = undefined;
					this.#pendingSends.shift();
					continue;
				}
				value = next.value;
			}
			const serialized = typeof value === "string" ? value : JSON.stringify(value);
			const sealed = await sealText(this.#opts.key, serialized, pending.stream.nextIv());
			if (this.#closed || generation !== this.#sendGeneration) return;
			if (pending.cancelled) continue;
			const envelope = packEnvelope(pending.targetPeer, sealed);
			pending.preparedEnvelope = envelope;
			pending.onPrepared?.();
			pending.onPrepared = undefined;
			const outcome = await this.#sendEnvelope(pending, envelope, generation);
			if (outcome === "stop") return;
			if (outcome === "sent") {
				pending.preparedEnvelope = undefined;
				if (pending.eager) {
					this.#pendingSends.shift();
				} else {
					const next = pending.frames.next();
					if (next.done) this.#pendingSends.shift();
					else pending.head = next.value;
				}
			}
		}
	}

	async #sendEnvelope(
		pending: PendingSend,
		envelope: Uint8Array,
		generation: number,
	): Promise<"sent" | "cancelled" | "stop"> {
		while (!this.#closed && generation === this.#sendGeneration) {
			if (pending.cancelled) return "cancelled";
			const ws = await this.#waitForWritable(generation);
			if (!ws || this.#closed || generation !== this.#sendGeneration) return "stop";
			if (pending.cancelled) return "cancelled";
			if (ws !== this.#ws || !this.#isWritable(ws) || ws.bufferedAmount >= WS_BACKPRESSURE_THRESHOLD) continue;
			ws.send(envelope);
			return "sent";
		}
		return "stop";
	}

	async #waitForWritable(generation: number): Promise<WebSocket | undefined> {
		let threshold = WS_BACKPRESSURE_THRESHOLD;
		while (!this.#closed && generation === this.#sendGeneration) {
			const ws = this.#ws;
			if (this.#isWritable(ws) && !(ws.bufferedAmount >= threshold)) return ws;
			const wake = Promise.withResolvers<void>();
			this.#wakeSender = wake.resolve;
			let timer: NodeJS.Timeout | undefined;
			if (this.#isWritable(ws)) {
				threshold = WS_BACKPRESSURE_DRAIN_THRESHOLD;
				timer = setTimeout(wake.resolve, WS_BACKPRESSURE_DRAIN_RETRY_MS);
				this.#backpressureDrainTimer = timer;
			}
			await wake.promise;
			if (this.#backpressureDrainTimer === timer) this.#clearBackpressureDrain();
			if (this.#wakeSender === wake.resolve) this.#wakeSender = undefined;
		}
		return undefined;
	}

	/**
	 * Resolves once regular sends queued before this call have been sealed and are
	 * either written to the transport or retained as a prepared envelope.
	 */
	flush(): Promise<void> {
		if (this.#preparing.size === 0) return Promise.resolve();
		return Promise.all(this.#preparing).then(() => {});
	}

	/** Revoke unsent frames, including sealing work, before admitting a final frame. */
	discardPendingSends(): void {
		this.#sendGeneration++;
		for (const pending of this.#pendingSends) {
			pending.cancelled = true;
			pending.onPrepared?.();
			pending.frames.return?.(undefined);
		}
		this.#pendingSends.length = 0;
		this.#sending = false;
		this.#preparing.clear();
		this.#clearBackpressureDrain();
		this.#wakeSender?.();
	}

	/** Terminal-only: every caller is closing for good, so no peer is served any more. */
	#discardPendingSends(): void {
		this.discardPendingSends();
		// The room ends here as surely as it does on a reconnect, and `connect()` may
		// reopen this same socket onto a new one — a documented, tested reuse. Advance
		// the generation with the records it clears, or bookkeeping deferred from the
		// closed room applies to the reopened one, which is the reconnect hole with a
		// synchronous trigger instead of a timer.
		this.#roomGeneration++;
		this.#fromGuests.leaveAll();
		this.#retiredPeers.clear();
		this.#shedPeers.clear();
		this.#resyncDiscardedPeers.clear();
	}

	#clearBackpressureDrain(): void {
		if (this.#backpressureDrainTimer !== undefined) {
			clearTimeout(this.#backpressureDrainTimer);
			this.#backpressureDrainTimer = undefined;
		}
	}

	/** Intentional close: clears any retry timer, suppresses reconnect. A later connect() starts fresh. */
	close(): void {
		const hadActivity = this.#ws !== null || this.#retry.pending;
		this.#retry.clear();
		this.#clearProvisional();
		this.#stopHeartbeat();
		const wasClosed = this.#closed;
		this.#closed = true;
		this.#retryMissingRoom = false;
		const ws = this.#ws;
		this.#ws = null;
		const prepared = this.#pendingSends.flatMap(pending =>
			pending.preparedEnvelope ? [pending.preparedEnvelope] : [],
		);
		this.#discardPendingSends();
		if (ws) {
			try {
				// Closing is terminal, so backpressure no longer matters: every
				// prepared envelope (typically a final `bye`) enters the socket buffer
				// ahead of the close frame.
				if (ws.readyState === WebSocket.OPEN) {
					for (const envelope of prepared) ws.send(envelope);
				}
				ws.close(1000);
			} catch {
				// already closing/closed
			}
		}
		if (hadActivity && !wasClosed) this.onClose?.("closed", false);
	}

	#openSocket(): void {
		this.#clearBackpressureDrain();
		const url = `${this.#opts.wsUrl}?role=${this.#opts.role}`;
		const token = this.#opts.loopbackGuestToken;
		const target = new URL(url);
		let options: Bun.WebSocketOptions;
		if (token !== undefined) {
			if (this.#opts.role !== "guest" || !["127.0.0.1", "[::1]"].includes(target.hostname)) {
				throw new Error("Authenticated terminal requires a numeric loopback relay");
			}
			// Bun's WebSocket handshake rejects redirects. Bypass configured collab proxies too.
			options = { headers: { Authorization: `Bearer ${token}` } };
		} else {
			options = { proxy: getProxyForUrl("collab", target) };
		}
		const ws: WebSocket = Reflect.construct(WebSocket, [url, options]);
		ws.binaryType = "arraybuffer";
		this.#ws = ws;
		ws.onopen = () => {
			if (this.#ws !== ws) return;
			this.#startHeartbeat(ws);
			if (this.#rejoining && this.#hostReclaimUntil !== undefined && Date.now() < this.#hostReclaimUntil) {
				// The relay may still refuse this socket as a duplicate host; commit only
				// once it has had the chance to.
				this.#provisional = ws;
				this.#confirmTimer = setTimeout(() => this.#commitOpen(ws), HOST_RECLAIM_CONFIRM_MS);
				return;
			}
			this.#commitOpen(ws);
		};
		ws.onmessage = (event: MessageEvent) => {
			if (this.#ws !== ws) return;
			this.#lastHeard = Date.now();
			// The relay only talks to a host it accepted; commit before dispatching so
			// the room reset still precedes every frame.
			if (this.#provisional === ws) this.#commitOpen(ws);
			this.#handleMessage(ws, event.data);
		};
		ws.addEventListener("pong", () => {
			if (this.#ws === ws) this.#lastHeard = Date.now();
		});
		ws.onerror = () => {
			// The paired close event carries the actionable state; nothing to do here.
		};
		ws.onclose = (event: CloseEvent) => {
			if (this.#ws !== ws) return;
			this.#clearBackpressureDrain();
			this.#clearProvisional();
			this.#stopHeartbeat();
			this.#ws = null;
			this.#handleClose(event.code, event.reason);
		};
	}

	/**
	 * Pings `ws` every {@link RELAY_PING_INTERVAL_MS} and treats it as a transient
	 * drop once it has heard nothing for {@link RELAY_SILENCE_LIMIT_MS}. No close
	 * handshake can finish over a dead network, so the socket is terminated and the
	 * drop handled here rather than waiting for a close event that may never come.
	 */
	#startHeartbeat(ws: WebSocket): void {
		this.#stopHeartbeat();
		this.#lastHeard = Date.now();
		this.#heartbeatTimer = setInterval(() => {
			if (this.#ws !== ws) {
				this.#stopHeartbeat();
				return;
			}
			if (Date.now() - this.#lastHeard <= RELAY_SILENCE_LIMIT_MS) {
				try {
					ws.ping();
				} catch {
					// A failed write surfaces as the socket's own close event.
				}
				return;
			}
			logger.debug("collab: relay connection went silent; reconnecting", { role: this.#opts.role });
			this.#clearBackpressureDrain();
			this.#clearProvisional();
			this.#stopHeartbeat();
			this.#ws = null;
			try {
				ws.terminate();
			} catch {
				// already gone
			}
			this.#handleClose(1006, "relay stopped responding");
		}, RELAY_PING_INTERVAL_MS);
	}

	#stopHeartbeat(): void {
		if (this.#heartbeatTimer !== undefined) {
			clearInterval(this.#heartbeatTimer);
			this.#heartbeatTimer = undefined;
		}
	}

	#commitOpen(ws: WebSocket): void {
		if (this.#ws !== ws) return;
		this.#clearProvisional();
		if (!this.#retryMissingRoom) this.#attempt = 0;
		// Before waking the sender, or it resumes a stale targeted iterator.
		if (this.#rejoining) {
			this.#rejoining = false;
			this.#resetForRecreatedRoom();
			// Before onOpen, and before onmessage can dispatch anything: the owner
			// keys permissions off peer ids the relay is about to reissue.
			this.onRoomRecreated?.();
		}
		this.#wakeSender?.();
		this.onOpen?.();
	}

	#isWritable(ws: WebSocket | null | undefined): ws is WebSocket {
		return ws?.readyState === WebSocket.OPEN && ws !== this.#provisional;
	}

	#clearProvisional(): void {
		if (this.#confirmTimer !== undefined) {
			clearTimeout(this.#confirmTimer);
			this.#confirmTimer = undefined;
		}
		this.#provisional = undefined;
	}

	#handleMessage(ws: WebSocket, data: unknown): void {
		if (typeof data === "string") {
			let msg: RelayControlMessage;
			try {
				msg = JSON.parse(data) as RelayControlMessage;
			} catch {
				logger.debug("collab: ignoring malformed control message");
				return;
			}
			this.#applyPeerLifecycle(msg);
			this.onControl?.(msg);
			return;
		}
		const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data instanceof Uint8Array ? data : null;
		if (!bytes) return;
		const envelope = unpackEnvelope(bytes);
		if (!envelope) return;
		// A frame received on the live socket belongs to this room even if the
		// socket closes while it is still decrypting — a host's goodbye lands just
		// before the relay tears the room down. Only a terminal close or a room
		// recreation makes it stale; a mere disconnect ahead of a retry does not.
		const generation = this.#roomGeneration;
		const stale = (): boolean => this.#closed || generation !== this.#roomGeneration;
		this.#recvChain = this.#recvChain
			.then(async () => {
				if (stale()) return;
				let frame: CollabFrame;
				try {
					frame = await open(this.#opts.key, envelope.payload);
				} catch {
					if (stale()) return;
					if (this.#opts.role === "host") {
						logger.debug("collab: ignoring undecryptable guest frame", { peer: envelope.peerId });
					} else {
						this.#failFatal("bad key or corrupted frame");
					}
					return;
				}
				if (stale()) return;
				if (!this.#inOrder(frame, envelope.payload, envelope.peerId)) return;
				if (this.#ws === ws) {
					this.#retryMissingRoom = false;
					this.#attempt = 0;
				}
				this.onFrame?.(frame, envelope.peerId);
			})
			.catch((err: unknown) => {
				logger.debug("collab: frame handler failed", { error: String(err) });
			});
	}

	/** Whether a frame the relay delivered is new. An honest relay never delivers one that is not. */
	#inOrder(frame: CollabFrame, sealed: Uint8Array, peer: number): boolean {
		if (this.#opts.role === "guest") {
			if (this.#fromHost.accept(sealed, frame, this.#stream.id)) return true;
		} else {
			const verdict = this.#fromGuests.accept(peer, sealed, frame);
			if (verdict === "accepted") return true;
			if (verdict === "full") {
				this.send({ t: "error", message: "This room has seen too many messages; reload to join it again" }, peer);
			}
		}
		logger.warn("collab: refused a frame the relay repeated or reordered", { type: frame.t, peer });
		return false;
	}

	/**
	 * Peer lifetime, applied synchronously so no owner callback can enqueue for a
	 * peer whose departure this socket has already seen. Dropping the backlog here
	 * rather than in the owner keeps the invariant with the set that defines it.
	 */
	#applyPeerLifecycle(msg: RelayControlMessage): void {
		if (msg.t !== "peer-left") return;
		const peer = msg.peer;
		const generation = this.#roomGeneration;
		this.#retiredPeers.set(peer, false);
		this.dropPeer(peer);
		// The obligation is discharged once everything received before this control
		// message has been dispatched; nothing can arrive from the id afterwards.
		//
		// In this room only. The chain outlives a reconnect, so a settlement queued
		// behind a held decryption can run after the room was recreated — and by
		// then the id has been reissued and the records cleared, so marking "peer"
		// settled marks the *new* occupant's record instead. That record is then
		// evictable before the frames received ahead of its departure have been
		// dispatched, and once it is gone the id reads as served again: a departed
		// peer's frame reaches the owner with authority the relay already withdrew.
		void this.#recvChain.then(() => {
			if (generation !== this.#roomGeneration) return;
			if (this.#retiredPeers.has(peer)) this.#retiredPeers.set(peer, true);
			this.#fromGuests.leave(peer);
			this.#trimRetired();
		});
	}

	/** Forget the oldest *settled* retirements past the cap; insertion order is Map order. */
	#trimRetired(): void {
		if (this.#retiredPeers.size <= MAX_RETIRED_PEERS) return;
		for (const [peer, settled] of this.#retiredPeers) {
			if (this.#retiredPeers.size <= MAX_RETIRED_PEERS) return;
			if (settled) this.#retiredPeers.delete(peer);
		}
	}

	#handleClose(code: number, reason: string): void {
		if (this.#closed) return;
		if (code === 4009 && this.#hostReclaimUntil !== undefined && Date.now() < this.#hostReclaimUntil) {
			logger.debug("collab: relay still holds this host's dropped connection; retrying", {
				attempt: this.#reclaimAttempt,
			});
			this.#rejoining = true;
			this.onClose?.("the relay still holds this host's previous connection", true);
			this.#scheduleRetry(this.#reclaimAttempt++, HOST_RECLAIM_BACKOFF_MAX_MS);
			return;
		}
		const fatalReason = RELAY_CLOSE_REASONS[code];
		const closeReason = fatalReason ?? (reason || `connection lost (code ${code})`);
		const retryRoom = this.#opts.role === "guest" && (code === 4001 || (code === 4004 && this.#retryMissingRoom));
		if (retryRoom) {
			this.#retryMissingRoom = true;
			this.#rejoining = true;
			this.onClose?.(closeReason, true);
			this.#scheduleRetry(this.#attempt++);
			return;
		}
		if (fatalReason !== undefined) {
			this.#closed = true;
			this.#discardPendingSends();
			this.onClose?.(fatalReason, false);
			return;
		}
		this.#clearBackpressureDrain();
		this.#rejoining = true;
		if (this.#opts.role === "host") {
			this.#hostReclaimUntil = Date.now() + HOST_RECLAIM_WINDOW_MS;
			this.#reclaimAttempt = 0;
		}
		this.onClose?.(closeReason, true);
		this.#scheduleRetry(this.#attempt++);
	}

	/** Decryption failure: wrong key or corrupted frame. Never reconnect. */
	#failFatal(reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#retry.clear();
		this.#clearProvisional();
		this.#stopHeartbeat();
		this.#discardPendingSends();
		const ws = this.#ws;
		this.#ws = null;
		if (ws) {
			try {
				ws.close(1000);
			} catch {
				// already closing/closed
			}
		}
		this.onClose?.(reason, false);
	}

	#scheduleRetry(attempt: number, maxMs?: number): void {
		this.#retry.schedule(
			attempt,
			() => {
				if (!this.#closed) this.#openSocket();
			},
			maxMs,
		);
	}
}
