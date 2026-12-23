import { logger } from "@oh-my-pi/pi-utils";
import { ComposerPredictionController } from "../modes/controllers/composer-prediction-controller";
import type { AgentSession } from "../session/agent-session";

type PredictionContext = ConstructorParameters<typeof ComposerPredictionController>[0];

const controllers = new WeakMap<AgentSession, ComposerPredictionController>();

/**
 * Predict the user's next message after each finished turn, as the terminal's composer does. A
 * hosted session has no composer of its own: clients read {@link prediction} and show it in theirs.
 */
export function predictReplies(session: AgentSession): void {
	const context = {
		settings: session.settings,
		viewSession: session,
		focusedAgentId: undefined,
		// Drafts live in the clients, which show the prediction only in an empty box.
		composer: { text: () => "" },
	};
	const controller = new ComposerPredictionController(context as unknown as PredictionContext);
	controllers.set(session, controller);
	controller.restore();
	let run = 0;
	session.subscribe(event => {
		if (event.type === "agent_start") {
			run++;
			controller.cancel();
			return;
		}
		if (event.type !== "agent_end") return;
		const last = event.messages.findLast(message => message.role === "assistant");
		if (!last || last.stopReason === "error" || last.stopReason === "aborted" || session.activeVoiceCall) return;
		// The run still counts as streaming inside its own end event, and queued input may start another.
		const ended = run;
		void session.waitForStreamEnd().then(
			() => {
				if (run === ended) controller.request();
			},
			error => logger.debug("Reply prediction skipped", { error: String(error) }),
		);
	});
}

/** The likeliest next message for the conversation as it stands, if one is ready. */
export function prediction(session: AgentSession): string | undefined {
	return controllers.get(session)?.choices?.[0];
}
