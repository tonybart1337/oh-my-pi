import { afterEach, beforeEach, expect, it } from "bun:test";
import { importRoomKey, open, seal } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { type CollabFrame, packEnvelope, unpackEnvelope } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { GuestFrameOrder } from "@oh-my-pi/pi-wire/frame-order";

const NativeWebSocket = globalThis.WebSocket;

/** A connection to a relay that records everything and delivers what the test says. */
class RelayedSocket {
	static readonly OPEN = 1;
	binaryType = "arraybuffer";
	bufferedAmount = 0;
	readyState = 0;
	onopen?: () => void;
	onclose?: (event: { code: number; reason: string }) => void;
	onmessage?: (event: { data: unknown }) => void;
	/** Sealed payloads, without the envelope's peer id. */
	readonly sent: Uint8Array[] = [];
	constructor() {
		latest = this;
	}
	addEventListener(): void {}
	ping(): void {}
	terminate(): void {}
	send(data: Uint8Array): void {
		this.sent.push(unpackEnvelope(new Uint8Array(data))!.payload);
	}
	close(): void {}
	open(): void {
		this.readyState = 1;
		this.onopen?.();
	}
	drop(): void {
		this.readyState = 3;
		this.onclose?.({ code: 1006, reason: "gone" });
	}
	deliver(sealed: Uint8Array, peer = 1): void {
		this.onmessage?.({ data: packEnvelope(peer, sealed) });
	}
	control(message: object): void {
		this.onmessage?.({ data: JSON.stringify(message) });
	}
}

let latest: RelayedSocket;
let key: CryptoKey;
const open_: CollabSocket[] = [];

beforeEach(async () => {
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: RelayedSocket });
	key = await importRoomKey(new Uint8Array(32).fill(7));
});
afterEach(() => {
	for (const socket of open_.splice(0)) socket.close();
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: NativeWebSocket });
});

/** One end of a room. `seen` lists what its owner is given. */
function end(role: "host" | "guest") {
	const seen: CollabFrame[] = [];
	const socket = new CollabSocket({ wsUrl: "ws://localhost:1/r/some-room-id", role, key });
	open_.push(socket);
	socket.onFrame = frame => seen.push(frame);
	socket.connect();
	latest.open();
	return {
		socket,
		wire: latest,
		texts: () =>
			seen.map(frame => (frame.t === "prompt" ? frame.text : frame.t === "error" ? frame.message : frame.t)),
	};
}
const settle = () => Bun.sleep(150);
const hello: CollabFrame = { t: "hello", proto: 3, name: "g" };
const prompt = (text: string): CollabFrame => ({ t: "prompt", text });
const welcome = (stream?: number) => ({ t: "welcome", proto: 3, entryCount: 0, stream }) as unknown as CollabFrame;

/** What a guest sends for these frames, sealed. */
async function recorded(...frames: CollabFrame[]): Promise<Uint8Array[]> {
	const guest = end("guest");
	for (const frame of frames) guest.socket.send(frame);
	await settle();
	expect(guest.wire.sent).toHaveLength(frames.length);
	return guest.wire.sent;
}

it("a host takes each guest frame once and in order", async () => {
	const [greeting, first, second, third] = await recorded(hello, prompt("1"), prompt("2"), prompt("3"));
	const host = end("host");
	for (const frame of [greeting!, first!, first!, third!, second!, greeting!, third!]) host.wire.deliver(frame);
	await settle();
	expect(host.texts()).toEqual(["hello", "1", "3"]);
});

it("a recording is worth nothing on another connection to the room", async () => {
	const recording = await recorded(hello, prompt("1"), prompt("withheld"));
	const host = end("host");
	host.wire.deliver(recording[0]!, 1);
	host.wire.deliver(recording[1]!, 1);
	await settle();
	host.wire.control({ t: "peer-left", peer: 1 });
	await settle();
	for (const frame of recording) host.wire.deliver(frame, 1);
	for (const frame of recording) host.wire.deliver(frame, 2);
	await settle();
	expect(host.texts()).toEqual(["hello", "1"]);
});

it("a recording is worth nothing in the room a host opens again after a lost connection", async () => {
	const recording = await recorded(hello, prompt("1"));
	const host = end("host");
	const before = host.wire;
	for (const frame of recording) before.deliver(frame);
	await settle();
	before.drop();
	while (latest === before) await Bun.sleep(20);
	latest.open();
	for (const frame of recording) latest.deliver(frame);
	for (const frame of await recordedOn(latest, hello, prompt("2"))) latest.deliver(frame);
	await settle();
	expect(host.texts()).toEqual(["hello", "1", "hello", "2"]);
}, 10_000);

/** As {@link recorded}, leaving `wire` the socket the test talks through. */
async function recordedOn(wire: RelayedSocket, ...frames: CollabFrame[]): Promise<Uint8Array[]> {
	const sent = await recorded(...frames);
	latest = wire;
	return sent;
}

it("a guest that does not number its frames is served, but each frame once", async () => {
	const host = end("host");
	const old = await Promise.all([hello, prompt("1"), prompt("2")].map(frame => seal(key, frame)));
	for (const frame of [...old, ...old]) host.wire.deliver(frame);
	host.wire.deliver(old[1]!, 2);
	await settle();
	expect(host.texts()).toEqual(["hello", "1", "2"]);
	expect(host.socket.streamOf(1)).toBeUndefined();
});

it("frames of a guest that numbers them do not pass as an old guest's", async () => {
	const [, withheld] = await recorded(hello, prompt("withheld"));
	const [greeting, first] = await recorded(hello, prompt("1"));
	const host = end("host");
	host.wire.deliver(greeting!);
	host.wire.deliver(withheld!);
	host.wire.deliver(await seal(key, prompt("unnumbered")));
	host.wire.deliver(first!);
	await settle();
	expect(host.texts()).toEqual(["hello", "1"]);
});

it("a guest takes only the welcome that answers its hello, then each frame once and in order", async () => {
	const host = end("host");
	const guest = end("guest");
	guest.socket.send(hello);
	await settle();
	host.wire.deliver(guest.wire.sent[0]!);
	await settle();
	host.socket.send(welcome(123), 1);
	host.socket.send(welcome(host.socket.streamOf(1)), 1);
	for (const message of ["a", "b", "c"]) host.socket.send({ t: "error", message });
	await settle();
	const [stale, answer, a, b, c] = host.wire.sent;
	for (const frame of [stale!, answer!, a!, a!, c!, b!, answer!]) guest.wire.deliver(frame, 0);
	await settle();
	expect(guest.texts()).toEqual(["welcome", "a", "c"]);

	const before = guest.wire;
	before.drop();
	while (latest === before) await Bun.sleep(20);
	latest.open();
	guest.socket.send(hello);
	for (const frame of host.wire.sent) latest.deliver(frame, 0);
	host.socket.send(welcome(host.socket.streamOf(1)), 1);
	await settle();
	latest.deliver(host.wire.sent.at(-1)!, 0);
	await settle();
	expect(guest.texts()).toEqual(["welcome", "a", "c"]);
}, 10_000);

it("a guest is served by a host that does not number its frames", async () => {
	const guest = end("guest");
	guest.socket.send(hello);
	const sent = [welcome(), { t: "error", message: "a" }, { t: "error", message: "b" }] as CollabFrame[];
	for (const frame of sent) guest.wire.deliver(await seal(key, frame), 0);
	await settle();
	expect(guest.texts()).toEqual(["welcome", "a", "b"]);
	// An old host reads the hello and ignores what it does not know.
	expect(await open(key, guest.wire.sent[0]!)).toMatchObject(hello);
});

it("an old guest that fills the memory is refused, and others can still join", async () => {
	const order = new GuestFrameOrder();
	const sealed = new Uint8Array(12);
	const view = new DataView(sealed.buffer);
	let verdict = "";
	for (let index = 1; verdict !== "full"; index++) {
		view.setUint32(2, index);
		verdict = order.accept(1, sealed, { t: "fetch-transcript" });
		expect(index).toBeLessThan(1_000_000);
	}
	view.setUint32(2, 1);
	expect(order.accept(1, sealed, { t: "fetch-transcript" })).toBe("replayed");
	view.setUint16(0, 1);
	expect(order.accept(2, sealed, { t: "hello", stream: 2 ** 32 + 1 })).toBe("accepted");
});
