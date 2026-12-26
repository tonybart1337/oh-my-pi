/**
 * Keeps a collab relay from repeating or reordering sealed frames.
 *
 * The relay cannot read or forge a frame, but it can record one and deliver it again. So every sender
 * numbers its frames in the IV, `[6B random stream id][6B counter]`, which AES-GCM authenticates and
 * receivers without this check take for the random bytes it used to be. A guest starts a new stream
 * with each `hello` and names it there; the `welcome` names it back. That also proves to a guest that
 * the welcome is an answer to it, and to the host that a guest numbers its frames at all.
 */
const STREAM_ID_BYTES = 6;
const IV_BYTES = 12;
/**
 * How many streams a host remembers for the life of its room key. It cannot forget one without
 * letting it be repeated, so past the limit it refuses. A guest that does not number its frames uses
 * one up with each, and stops at the lower limit so that others can still join.
 */
const MAX_UNNUMBERED = 1 << 17;
const MAX_STREAMS = 1 << 18;

/** One sender's numbering; a stream must be used with a single key. */
export class FrameStream {
	readonly id: number;
	#sent = 0;

	constructor() {
		const random = new DataView(crypto.getRandomValues(new Uint8Array(STREAM_ID_BYTES)).buffer);
		this.id = readUint48(random, 0);
	}

	/** The IV for the next frame. Take it in the order the frames are sent. */
	nextIv(): Uint8Array<ArrayBuffer> {
		const iv = new Uint8Array(IV_BYTES);
		const view = new DataView(iv.buffer);
		writeUint48(view, 0, this.id);
		writeUint48(view, STREAM_ID_BYTES, this.#sent++);
		return iv;
	}
}

interface OpenedFrame {
	t: string;
	stream?: number;
}

interface Position {
	stream: number;
	count: number;
}

function position(sealed: Uint8Array): Position | undefined {
	if (sealed.byteLength < IV_BYTES) return undefined;
	const view = new DataView(sealed.buffer, sealed.byteOffset, IV_BYTES);
	return { stream: readUint48(view, 0), count: readUint48(view, STREAM_ID_BYTES) };
}

/** What a host accepts from the guests of a room: each frame once, in the order it was sent. */
export class GuestFrameOrder {
	/** Every stream seen under this key, and every IV of guests that do not number their frames. */
	readonly #seen = new Set<number>();
	/** Where each guest that numbers its frames is. */
	readonly #guests = new Map<number, Position>();

	/** @param frame the opened frame; an unopened one must never get here. */
	accept(peer: number, sealed: Uint8Array, frame: OpenedFrame): "accepted" | "replayed" | "full" {
		const at = position(sealed);
		if (!at) return "replayed";
		const guest = this.#guests.get(peer);
		if (guest?.stream === at.stream) {
			if (at.count <= guest.count) return "replayed";
			guest.count = at.count;
			return "accepted";
		}
		if (this.#seen.has(at.stream)) return "replayed";
		const numbered = frame.t === "hello" && frame.stream === at.stream;
		if (guest && !numbered) return "replayed";
		if (this.#seen.size >= (numbered ? MAX_STREAMS : MAX_UNNUMBERED)) return "full";
		this.#seen.add(at.stream);
		if (numbered) this.#guests.set(peer, at);
		return "accepted";
	}

	/** The stream `peer` sends in, for its welcome. */
	streamOf(peer: number): number | undefined {
		return this.#guests.get(peer)?.stream;
	}

	leave(peer: number): void {
		this.#guests.delete(peer);
	}

	/** The relay hands out its peer ids anew. What was seen stays seen: the key is the same. */
	leaveAll(): void {
		this.#guests.clear();
	}
}

/** What a guest accepts from its host. Checks nothing until a welcome shows that the host numbers its frames. */
export class HostFrameOrder {
	#host: Position | undefined;

	/** @param hello the stream this guest's latest `hello` began. */
	accept(sealed: Uint8Array, frame: OpenedFrame, hello: number): boolean {
		const at = position(sealed);
		if (!at) return false;
		const known = this.#host;
		if (known && (at.stream !== known.stream || at.count <= known.count)) return false;
		if (frame.t === "welcome" && (known || frame.stream !== undefined)) {
			if (frame.stream !== hello) return false;
			this.#host = at;
		} else if (known) known.count = at.count;
		return true;
	}
}

function readUint48(view: DataView, offset: number): number {
	return view.getUint16(offset) * 2 ** 32 + view.getUint32(offset + 2);
}

function writeUint48(view: DataView, offset: number, value: number): void {
	view.setUint16(offset, Math.floor(value / 2 ** 32));
	view.setUint32(offset + 2, value % 2 ** 32);
}
