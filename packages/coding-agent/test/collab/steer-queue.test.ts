/**
 * Contract: a guest prompt that arrives while the host agent is streaming is
 * steered AND becomes visible as a queued message. The host sends the guest text
 * as `queueChipText` on the queued custom message; the session derives
 * `queuedMessageCount` from the agent-core queue for host and guest UI state, and
 * `state.queue` lists the queued text so a writable guest can take a message back.
 */
import { afterEach, expect, it } from "bun:test";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

interface CapturedPrompt {
	details?: { from?: string };
	options?: { streamingBehavior?: string; queueChipText?: string };
}

/** A host whose agent is mid-turn: guest prompts queue as steers, listed in its queue state and takeable back. */
function streamingHost() {
	const { ctx } = hostFixture();
	const prompts: CapturedPrompt[] = [];
	Object.defineProperties(ctx.session, {
		isStreaming: { value: true },
		queuedMessageCount: { get: () => prompts.filter(prompt => prompt.options?.queueChipText).length },
	});
	Object.assign(ctx, { updatePendingMessagesDisplay: () => {} });
	Object.assign(ctx.session, {
		getQueuedMessages: () => ({
			steering: prompts.flatMap(prompt => prompt.options?.queueChipText ?? []),
			followUp: [],
			liveSteered: 0,
		}),
		takeQueuedMessage: (text: string, queue: "steering" | "followUp") => {
			const index = prompts.findIndex(prompt => queue === "steering" && prompt.options?.queueChipText === text);
			if (index < 0) return undefined;
			prompts.splice(index, 1);
			return { text };
		},
	});
	ctx.session.promptCustomMessage = async (message, options) => {
		prompts.push({ details: message.details as CapturedPrompt["details"], options });
		return true;
	};
	return { ctx, prompts };
}

it("registers the steer as a queued message and reports it to guests via state", async () => {
	installInMemoryRelay();
	const { ctx, prompts } = streamingHost();
	const guest = (await startHost(ctx)).join("writer", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "never welcomed");

	guest.socket.send({ t: "prompt", text: "steer the host" });
	await waitFor(() => prompts.length > 0, "the host never prompted the session");
	expect(prompts).toEqual([
		{ details: { from: "writer" }, options: { streamingBehavior: "steer", queueChipText: "steer the host" } },
	]);
	// The queued steer must reach guests through state: queuedMessageCount drives the
	// web composer's "queued ×N" badge, and state.queue lists the message so a guest can take it back.
	await waitFor(
		() => guest.frames.some(frame => frame.t === "state" && frame.state.queuedMessageCount === 1),
		"guests never saw the queued steer",
	);
	const queued = guest.frames.find(frame => frame.t === "state" && frame.state.queuedMessageCount === 1);
	if (queued?.t !== "state") throw new Error("expected a state frame");
	expect(queued.state.queue).toEqual({ steering: ["steer the host"], followUp: [], liveSteered: 0 });
});

it("hands a queued steer back to the guest that takes it, once", async () => {
	installInMemoryRelay();
	const { ctx, prompts } = streamingHost();
	const guest = (await startHost(ctx)).join("writer", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "never welcomed");

	guest.socket.send({ t: "prompt", text: "edit me" });
	await waitFor(() => prompts.length > 0, "the host never prompted the session");

	const reply = async (reqId: number): Promise<CollabFrame | undefined> => {
		const find = () => guest.frames.find(frame => frame.t === "unqueued" && frame.reqId === reqId);
		await waitFor(() => find() !== undefined, `no unqueued reply ${reqId}`);
		return find();
	};
	guest.socket.send({ t: "unqueue", reqId: 1, queue: "steering", text: "edit me" });
	expect(await reply(1)).toEqual({ t: "unqueued", reqId: 1, message: { text: "edit me" } });
	expect(prompts).toHaveLength(0);
	guest.socket.send({ t: "unqueue", reqId: 2, queue: "steering", text: "edit me" });
	expect(await reply(2)).toEqual({ t: "unqueued", reqId: 2, message: null });
});
