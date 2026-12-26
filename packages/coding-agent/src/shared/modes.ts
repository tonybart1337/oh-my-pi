/**
 * Goal, loop, plan and precise mode of a hosted chat, work it does in the background or later, driven by its clients. The goal, loop and plan
 * controllers are the RPC host's; this adds what that host does around them: the prompts that start a
 * mode, a person's Stop, and picking a mode up again when another process opens the chat.
 */
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { cfgGoalEnabled } from "../goals/settings";
import { TanCommandController } from "../modes/controllers/tan-command-controller";
import { parseLoopArgs } from "../modes/loop-limit";
import { RpcGoalController } from "../modes/rpc/rpc-goal";
import { RpcLoopController, type RpcLoopSaved } from "../modes/rpc/rpc-loop";
import { RpcPlanController } from "../modes/rpc/rpc-plan";
import { cfgPlanEnabled } from "../plan-mode/settings";
import type { CreateAgentSessionResult } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import { resolveScheduleWhen } from "../session/scheduled-prompts";

const LOOP_ENTRY = "shared-loop";
/** How long `reset` waits for the provider to say when. */
const RESET_LOOKUP_MS = 8_000;

/** Sends a mode's first prompt as the user's message; `reached` runs once the agent has it. */
export type SendPrompt = (text: string, reached?: () => void) => Promise<string>;
export type ModeName = "goal" | "loop" | "plan" | "precise";
type Exclusive = Exclude<ModeName, "loop">;

export class ModeError extends Error {}

export class SessionModes {
	readonly #session: AgentSession;
	readonly #created: CreateAgentSessionResult;
	readonly #goal: RpcGoalController;
	readonly #loop: RpcLoopController;
	readonly #plan: RpcPlanController;
	/** As journaled by the process before; the plan controller journals leaving plan mode as it starts. */
	readonly #journaled: { mode: string; modeData?: Record<string, unknown> };

	constructor(created: CreateAgentSessionResult, approve: ConstructorParameters<typeof RpcPlanController>[1]) {
		const { session } = created;
		this.#session = session;
		this.#created = created;
		this.#journaled = session.sessionManager.buildSessionContext();
		this.#loop = new RpcLoopController(session, {
			onUpdate: loop => {
				session.sessionManager.appendCustomEntry(LOOP_ENTRY, this.#loop.saved ?? null);
				if (loop === null) this.#goal.continuationUnblocked();
			},
			onNotice: (level, message) => session.emitNotice(level, message, "loop"),
			onIterationDropped: () => {},
			prepare: async prompt => () => session.prompt(prompt, { throwOnDrop: true, expandPromptTemplates: false, byClock: true }),
		});
		// A loop owns the next turn; the goal goes on once it ends.
		this.#goal = new RpcGoalController(session, undefined, () => this.#loop.enabled);
		this.#plan = new RpcPlanController(session, approve);
		session.subscribe(event => {
			this.#goal.observe(event);
			this.#loop.observe(event);
		});
		session.onUserInterrupt = () => {
			this.#goal.stopForHostAbort();
			this.#loop.stopForHostAbort();
		};
	}

	/**
	 * Picks up the journaled modes. A goal or loop that was running goes on only when the chat `moved`
	 * here from another host at work; opened any other way it waits, paused, for the user.
	 */
	async restore(moved: boolean): Promise<void> {
		const manager = this.#session.sessionManager;
		const { mode, modeData } = this.#journaled;
		await this.#goal.reconcile({ preserveActiveGoal: moved });
		await this.#goal.settled();
		if (mode === "plan") {
			const planFilePath = modeData?.planFilePath;
			if (typeof planFilePath === "string") this.#session.setPlanModeState({ enabled: false, planFilePath });
			await this.#plan.setEnabled(true);
		}
		if (mode === "precise") this.#session.setPreciseModeState({ enabled: true });
		const entry = manager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === LOOP_ENTRY);
		if (entry?.type === "custom" && isRecord(entry.data)) this.#loop.restore(entry.data as unknown as RpcLoopSaved, moved);
	}

	/** Once the chat is open and an interrupted turn is back: the next one is due if there was none. */
	goOn(): void {
		// Sends at once what came due while the chat slept; the app wakes it for that.
		this.#session.scheduledPrompts.start();
		if (this.#session.isStreaming || this.#session.isRunActive) return;
		this.#loop.iterationDue();
		this.#goal.continuationUnblocked();
	}

	/** A turn is about to start by itself. */
	get turnPending(): boolean {
		return this.#goal.continuationPending || this.#loop.iterationPending;
	}

	get view() {
		const session = this.#session;
		const goal = session.getGoalModeState()?.goal;
		const loop = this.#loop.state;
		return {
			offers: {
				goal: cfgGoalEnabled.get(session.settings),
				loop: true,
				plan: cfgPlanEnabled.get(session.settings),
				precise: true,
				background: session.asyncJobManager !== undefined,
				later: true,
			},
			scheduled: session.scheduledPrompts.prompts.map(({ id, text, dueAt }) => ({ id, text, dueAt })),
			plan: session.getPlanModeState()?.enabled === true,
			precise: session.getPreciseModeState()?.enabled === true,
			...(goal && goal.status !== "dropped" && {
				goal: {
					objective: goal.objective,
					status: goal.status,
					tokensUsed: goal.tokensUsed,
					tokenBudget: goal.tokenBudget,
					timeUsedSeconds: goal.timeUsedSeconds,
				},
			}),
			...(loop && {
				loop: { state: loop.state, prompt: this.#loop.saved?.prompt, limit: loop.limit, condition: loop.condition?.command },
			}),
		};
	}

	#active(): Exclusive | undefined {
		const { goal, plan, precise } = this.view;
		return goal && goal.status !== "complete" ? "goal" : plan ? "plan" : precise ? "precise" : undefined;
	}

	/** Goal, plan and precise exclude each other, as in the terminal. */
	async #makeRoom(wanted: Exclusive, replace: boolean): Promise<void> {
		const active = this.#active();
		if (!active || (active === wanted && wanted !== "goal")) return;
		if (!replace) throw new ModeError("mode_conflict");
		await this.stop(active);
	}

	/**
	 * Starts a goal on `objective`, whose first turn is the user's own message.
	 * @param budget tokens it may use, or none for no limit
	 */
	async startGoal(objective: string, budget: number | undefined, replace: boolean, send: SendPrompt): Promise<string> {
		if (!cfgGoalEnabled.get(this.#session.settings)) throw new ModeError("goal_disabled");
		await this.#makeRoom("goal", replace);
		let release: (() => void) | undefined;
		try {
			const { prompt } = await this.#goal.runCommand(`set ${objective}`, {
				queued: true,
				onFirstTurnReserved: reserved => { release = reserved; },
			});
			if (budget !== undefined) await this.#goal.runCommand(`budget ${budget}`);
			return await send(prompt ?? objective);
		} catch (error) {
			// Without its first turn the goal would sit there, on, doing nothing.
			await this.stop("goal").catch(() => {});
			throw error;
		} finally {
			release?.();
		}
	}

	/**
	 * Repeats a prompt after every reply.
	 * @param limit as after `/loop`: a count or duration, `--while` or `--until`; empty for no end.
	 *   Without one, `text` is all that was typed after `/loop`.
	 */
	async startLoop(limit: string | undefined, text: string, send: SendPrompt): Promise<string> {
		// Given apart, "10" and "minutes of …" stay a count and a prompt.
		const parsed = parseLoopArgs(limit ?? text);
		if (typeof parsed === "string") throw new Error(parsed);
		const prompt = limit === undefined ? parsed.prompt : text;
		if (!prompt || (limit !== undefined && parsed.prompt)) throw new ModeError("loop_usage");
		if (this.#loop.enabled) this.#loop.command("off");
		const started = this.#loop.command(limit ?? text.trimEnd().slice(0, -prompt.length));
		if ("error" in started) throw new Error(started.error);
		return this.#sendLoopPrompt(prompt, send);
	}

	async #sendLoopPrompt(prompt: string, send: SendPrompt): Promise<string> {
		let message = "";
		try {
			await this.#loop.capture(prompt, async reached => {
				message = await send(prompt, reached);
				return true;
			});
			return message;
		} catch (error) {
			this.#loop.command("off");
			throw error;
		}
	}

	async pause(mode: ModeName): Promise<void> {
		if (mode === "goal") await this.#goal.handle({ op: "pause" });
		else if (mode === "loop") this.#loop.stopForHostAbort();
		else throw new ModeError("mode_usage");
	}

	/** @param budget a goal's new limit; one that ran into its limit goes on with a higher one */
	async resume(mode: ModeName, budget: number | undefined, send: SendPrompt): Promise<void> {
		if (mode === "goal") {
			await this.#goal.handle({ op: "resume" });
			if (budget !== undefined) await this.#goal.runCommand(`budget ${budget}`);
		}
		else if (mode === "loop") {
			const prompt = this.#loop.saved?.prompt;
			if (!prompt || this.#loop.state?.state !== "paused") throw new ModeError("mode_gone");
			await this.#sendLoopPrompt(prompt, send);
		} else throw new ModeError("mode_usage");
	}

	async set(mode: "plan" | "precise", replace: boolean): Promise<void> {
		if (mode === "plan" && !cfgPlanEnabled.get(this.#session.settings)) throw new ModeError("plan_disabled");
		await this.#makeRoom(mode, replace);
		if (mode === "plan") await this.#plan.setEnabled(true);
		else if (!this.view.precise) {
			this.#session.setPreciseModeState({ enabled: true });
			this.#session.sessionManager.appendModeChange("precise");
		}
	}

	async stop(mode: ModeName): Promise<void> {
		if (mode === "goal") {
			if (this.#session.getGoalModeState()) await this.#goal.handle({ op: "drop" });
		} else if (mode === "loop") this.#loop.command("off");
		else if (mode === "plan") await this.#plan.setEnabled(false);
		else if (this.view.precise) {
			this.#session.setPreciseModeState(undefined);
			this.#session.sessionManager.appendModeChange("none");
		}
	}

	/** Hands `work` to a background copy of the chat, as `/tan` does; this one goes on with its own. */
	async background(work: string, images: ImageContent[] | undefined): Promise<string> {
		const session = this.#session;
		let refusal = "It could not be started in the background.";
		let status = "";
		const started = await new TanCommandController({
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			mcpManager: this.#created.mcpManager,
			eventBus: this.#created.eventBus,
			subagentEventBus: this.#created.subagentEventBus,
			showStatus: message => { status = message; },
			showError: message => { refusal = message; },
		}).start(work, images);
		if (!started) throw new Error(refusal);
		return status;
	}

	/** @param when as after `/schedule` (`2h`, `14:05`, `reset`), or the time itself in epoch ms */
	async later(text: string, when: string | number): Promise<void> {
		const session = this.#session;
		const due = typeof when === "number" ? { dueAt: when } : await resolveScheduleWhen(when, Date.now(), () =>
			session.resolveRateLimitResetAt(AbortSignal.timeout(RESET_LOOKUP_MS)),
		);
		if ("message" in due) throw new Error(due.message);
		session.scheduledPrompts.add(text, due.dueAt);
	}

	/** False when it was sent already. */
	forget(id: number): boolean {
		return this.#session.scheduledPrompts.cancel(id);
	}

	dispose(): void {
		this.#session.onUserInterrupt = undefined;
		this.#loop.dispose();
	}
}

const attached = new WeakMap<AgentSession, SessionModes>();

/** The chat's modes; none for a subagent or a chat about another one. */
export const modesOf = (session: AgentSession): SessionModes | undefined => attached.get(session);

export async function attachModes(
	created: CreateAgentSessionResult,
	approve: ConstructorParameters<typeof RpcPlanController>[1],
	moved: boolean,
): Promise<void> {
	const { session } = created;
	const modes = new SessionModes(created, approve);
	attached.set(session, modes);
	session.addDisposer(() => modes.dispose());
	await modes.restore(moved).catch(error => logger.warn("Could not restore the chat's modes", { error: String(error) }));
}
