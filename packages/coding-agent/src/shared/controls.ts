import type { AgentPauseGate } from "@oh-my-pi/pi-agent-core";
import { type ImageContent, resolveUsedFraction, type UsageReport } from "@oh-my-pi/pi-ai";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { lookup } from "../config/registry";
import { IrcBus } from "../irc/bus";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import { parseCompactArgs } from "../session/compaction/registry";
import { formatShakeSummary } from "../session/compaction/types";
import { computeSessionContextBreakdown } from "../session/context-usage-runtime";
import { buildSessionContextView } from "../session/context-view";
import type { ContextViewCategory } from "../session/context-view-model";
import { modelContextLimit, setModelCompactionPoint } from "../session/model-compaction-threshold";
import { accounts, excludeAccounts, leaveExcludedAccount, refuseCredits } from "./accounts";
import { PEOPLE_NOTE } from "../session/session-entries";
import { collapseSharedUsageReports, summarizeUsageResetCredits } from "../session/usage-display";
import {
	formatActiveAccountLabel,
	formatCodexUsageReportLabel,
	usageReportIdentity,
} from "../slash-commands/helpers/active-oauth-account";
import { AUTO_THINKING, canTurnThinkingOff, parseConfiguredThinkingLevel } from "../thinking/levels";
import { ModeError, modesOf, type SendPrompt } from "./modes";
import { prediction } from "./prediction";
import { wakeBudget } from "./session-messages";
import type { OpenSpec } from "./types";

// A shared host never switches the session behind an open handle.
const GENERATION = 1;
const COMMAND = /^\/([a-z][a-z0-9-]*)(?: +(.+))?$/;
const IMAGE_TYPES: Record<string, true> = { "image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true };
const COMMANDS: Record<string, { usage: string; description: string; whileBusy: boolean }> = {
	switch: { usage: "<provider/model-id>", description: "Switch the model for this session only", whileBusy: false },
	rename: { usage: "<title>", description: "Rename this session to the supplied title", whileBusy: false },
	compact: {
		usage: "[soft|remote|snapcompact] or [focus instructions]",
		description: "Manually compact the session context",
		whileBusy: false,
	},
	shake: {
		usage: "[elide|images|thinking]",
		description: "Drop heavy content from context (tool results, large blocks)",
		whileBusy: false,
	},
	queue: { usage: "<message>", description: "Send a message after the agent finishes its current work", whileBusy: true },
	thinking: {
		usage: "<auto|off|minimal|low|medium|high|xhigh|max>",
		description: "Set the thinking level for this session",
		whileBusy: true,
	},
	pause: { usage: "", description: "Freeze all agents (main, subagents, advisor) until unpaused", whileBusy: true },
	unpause: { usage: "", description: "Let paused agents continue", whileBusy: true },
};

const mutating = new WeakSet<AgentSession>();
const deliveries = new WeakMap<AgentSession, Map<string, Promise<string>>>();
const DELIVERY_RECEIPT = "shared-prompt-receipt";
/** How the ids of messages begin that the server sent for a scheduled job. */
const SCHEDULED_JOB = "job-";

class ControlError extends Error {}

function fail(code: string): never {
	throw new ControlError(code);
}

function busy(session: AgentSession): boolean {
	return session.isStreaming || session.isCompacting || session.isRetrying || session.queuedMessageCount > 0;
}

function thinking(session: AgentSession) {
	const model = session.model;
	const efforts = model?.reasoning ? model.thinking?.efforts : undefined;
	const off = model?.reasoning && canTurnThinkingOff(model) ? ["off"] : [];
	return {
		level: session.thinkingLevel ?? null,
		auto: session.configuredThinkingLevel() === AUTO_THINKING,
		levels: efforts?.length ? [AUTO_THINKING, ...off, ...efforts] : off,
	};
}

/**
 * Extensions a client can switch on and off: a command `name` registered by an extension
 * together with a boolean setting `<name>.enabled` (agent-desktop's `/desktop` and
 * `desktop.enabled`). Switching sets a session-only override, as `/<name> on|off` does.
 */
export function toggles(session: AgentSession) {
	const out: { name: string; description: string; enabled: boolean }[] = [];
	for (const command of session.extensionRunner?.getRegisteredCommands() ?? []) {
		const setting = lookup(`${command.name}.enabled`);
		if (setting?.type !== "boolean") continue;
		out.push({
			name: command.name,
			description: command.description ?? "",
			enabled: setting.get(session.settings) === true,
		});
	}
	return out;
}

function setToggle(session: AgentSession, name: unknown, enabled: unknown) {
	if (typeof name !== "string" || typeof enabled !== "boolean") fail("extension_usage");
	if (!toggles(session).some(toggle => toggle.name === name)) fail("extension_unavailable");
	lookup(`${name}.enabled`)!.override(session.settings, enabled);
	return `${name} ${enabled ? "on" : "off"} for this session.`;
}

function controls(session: AgentSession, gate: AgentPauseGate) {
	const locked = mutating.has(session);
	const working = locked || busy(session);
	const paused = gate.userPaused;
	const commands = Object.entries(COMMANDS).map(([name, command]) => {
		let reason: string | undefined;
		if (name === "pause") reason = paused ? "Agents are already paused." : undefined;
		else if (name === "unpause") reason = paused ? undefined : "Agents are not paused.";
		else if (locked || (working && !command.whileBusy)) reason = "Wait for the host to become idle.";
		return { name, ...command, available: !reason, reason };
	});
	const { model } = session;
	return {
		available: true,
		busy: working,
		prompt: true,
		/** Scheduled jobs may write here: their messages are marked, and nobody is asked anything in their turns. */
		byClock: true,
		note: true,
		paused,
		...(paused ? { pausedAt: gate.pausedAt } : {}),
		models: session.modelRegistry.getAvailable().map(({ provider, id, name }) => ({ provider, id, name })),
		commands,
		...(model ? { model: { provider: model.provider, id: model.id } } : {}),
		thinking: thinking(session),
		extensions: toggles(session),
		modes: modesOf(session)?.view,
		accounts: accounts(session),
		...(working ? {} : { prediction: prediction(session) }),
	};
}

function accountLabel(report: UsageReport, peers: UsageReport[]) {
	const identity = usageReportIdentity(report);
	const base = identity.email || identity.accountId || identity.projectId;
	return report.provider === "openai-codex" && base
		? formatCodexUsageReportLabel(report, peers, base)
		: (formatActiveAccountLabel(identity) ?? null);
}

const CONTEXT_ENTRIES = 1000;
const CONTEXT_TEXT = 64 * 1024;

/**
 * `/context` for clients, one level per request so a transcript never crosses the wire whole:
 * the overview (window and category weights), one category's entries, or one entry's text.
 * Category weights are attribution, not usage; clients split `used` by them as the TUI does.
 */
function contextView(session: AgentSession, request: Record<string, unknown>) {
	const { category, entry } = request;
	if ((category !== undefined && typeof category !== "string") || (entry !== undefined && typeof entry !== "string")) {
		fail("invalid_context_request");
	}
	const view = buildSessionContextView(session, computeSessionContextBreakdown(session));
	const groups: { key: string; group: ContextViewCategory; parent?: string }[] = [];
	for (const group of view.categories) {
		groups.push({ key: group.id, group });
		for (const child of group.children ?? [])
			groups.push({ key: child.key ?? `${group.id}/${child.label}`, group: child, parent: group.id });
	}
	const summary = ({ id, label, tokens, info, path, timestamp }: ContextViewCategory["entries"][number]) => ({
		id,
		label,
		tokens,
		info,
		path,
		timestamp,
	});
	if (entry !== undefined) {
		for (const { group } of groups) {
			const found = group.entries.find(item => item.id === entry);
			if (!found) continue;
			return {
				...summary(found),
				category: group.id,
				text: found.text.slice(0, CONTEXT_TEXT),
				truncated: found.text.length > CONTEXT_TEXT,
			};
		}
		fail("context_entry_gone");
	}
	if (category !== undefined) {
		const found = groups.find(item => item.key === category);
		if (!found) fail("context_category_gone");
		const entries = found.group.entries.toSorted((a, b) => b.tokens - a.tokens);
		return {
			key: found.key,
			id: found.group.id,
			label: found.group.label,
			total: entries.length,
			entries: entries.slice(0, CONTEXT_ENTRIES).map(summary),
		};
	}
	const { breakdown } = view;
	return {
		model: breakdown.model?.name,
		window: breakdown.contextWindow,
		used: breakdown.usedTokens,
		buffer: breakdown.autoCompactBufferTokens,
		free: breakdown.freeTokens,
		threshold: breakdown.thresholdTokens,
		limit: contextLimit(session),
		rows: groups.map(({ key, group, parent }) => ({
			key,
			id: group.id,
			label: group.label,
			weight: group.tokens,
			entries: group.entries.length,
			parent,
		})),
		notices: view.notices ?? [],
	};
}

function contextLimit({ model, modelRegistry, settings }: AgentSession) {
	return model && modelContextLimit(settings, model, modelRegistry.contextWindowTiers(model));
}

/**
 * Sets where chats on this session's model compact, for the whole profile; `null` returns the
 * model to the profile's general policy. Clients name the price of a larger window beforehand.
 */
async function setLimit(session: AgentSession, tokens: unknown) {
	const { model, modelRegistry, settings } = session;
	const limit = contextLimit(session);
	if (!model || !limit) fail("limit_unavailable");
	if (tokens !== null && !limit.choices.some(choice => choice === tokens)) fail("limit_unavailable");
	try {
		setModelCompactionPoint(settings, model, tokens === null ? "" : `f${tokens}`, {
			tiers: modelRegistry.contextWindowTiers(model),
			confirmed: true,
		});
	} catch {
		// The choice fits the window, so only a higher settings layer refuses it.
		fail("limit_overridden");
	}
	await settings.flush();
	return contextLimit(session);
}

async function usage({ modelRegistry }: AgentSession) {
	const reports = (await modelRegistry.authStorage.usage.reports({
		baseUrlResolver: provider => modelRegistry.getProviderBaseUrl(provider),
	})) ?? [];
	const now = Date.now();
	const grouped = Map.groupBy(collapseSharedUsageReports(reports), report => report.provider);
	return {
		fetchedAt: reports.reduce((latest, report) => Math.max(latest, report.fetchedAt ?? 0), 0),
		providers: [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([id, peers]) => ({
			id,
			name: providerDisplayName(id),
			notes: [...new Set(peers.flatMap(report => report.notes ?? []))],
			accounts: peers.map(report => {
				const resets = summarizeUsageResetCredits(report.resetCredits, now);
				return {
					label: accountLabel(report, peers),
					resets: resets && resets.bankedCount > 0 ? resets : null,
					limits: report.limits.map(limit => {
						const { tier } = limit.scope;
						const { label } = limit;
						return {
							label: tier && !label.toLowerCase().includes(tier.toLowerCase()) ? `${label} (${tier})` : label,
							usedFraction: resolveUsedFraction(limit) ?? null,
							status: limit.status ?? null,
							resetsAt: limit.window?.resetsAt ?? null,
							resetLabel: limit.window?.resetLabel ?? "resets",
							notes: limit.notes ?? [],
						};
					}),
				};
			}),
		})),
	};
}

async function setModel(session: AgentSession, provider: unknown, id: unknown) {
	if (typeof provider !== "string" || typeof id !== "string") fail("invalid_model");
	const model = session.modelRegistry.getAvailable().find(m => m.provider === provider && m.id === id);
	if (!model) fail("model_unavailable");
	if (!session.modelRegistry.hasConfiguredAuth(model)) fail("model_auth_unavailable");
	await session.setModelTemporary(model);
	if (session.model?.provider !== provider || session.model.id !== id) fail("model_not_changed");
	return `Model changed to ${provider}/${id}.`;
}

// Acknowledge admission, not turn completion. Browser text is never interpreted as an extension command.
async function deliver(session: AgentSession, text: string, queue: boolean, images?: ImageContent[], reached?: () => void, byClock?: string) {
	const working = busy(session);
	const admitted = Promise.withResolvers<void>();
	let queued = false;
	const turn = session.prompt(text, {
		images,
		expandPromptTemplates: false,
		streamingBehavior: queue ? "followUp" : "steer",
		throwOnDrop: true,
		onPromptQueued: () => { queued = true; },
		onPromptAdmitted: admitted.resolve,
		onPromptReachedAgent: reached,
		byClock,
	});
	try {
		await Promise.race([admitted.promise, turn]);
	} catch {
		fail("prompt_dropped");
	}
	if (!working && !queued) return "Message sent.";
	return queue ? "Message queued for after the current turn." : "Message queued to steer the current turn.";
}

function imagesOf(images: unknown[]): ImageContent[] {
	return images.map(image => {
		const { mimeType, data } = (image ?? {}) as Record<string, unknown>;
		if (typeof mimeType !== "string" || !Object.hasOwn(IMAGE_TYPES, mimeType) || typeof data !== "string" || !data) {
			fail("prompt_usage");
		}
		return { type: "image", mimeType, data };
	});
}

/** Starts, pauses, resumes or stops one of the chat's modes, or work for the background or later; see `modes.ts`. */
async function changeMode(session: AgentSession, request: Record<string, unknown>): Promise<string> {
	const modes = modesOf(session);
	if (!modes) fail("modes_unavailable");
	const { mode, action, text, images = [], budget, limit, replace, when, scheduled } = request;
	if (mode === "later" && action === "stop") {
		if (!modes.forget(Number(scheduled))) throw new ModeError("mode_gone");
		return "Cancelled.";
	}
	if (mode === "background" || mode === "later") {
		if (action !== "start" || !Array.isArray(images)) fail("mode_usage");
		if (typeof text !== "string" || !text.trim() || text.length > 256 * 1024) fail("prompt_usage");
		if (mode === "background") return modes.background(text, images.length ? imagesOf(images) : undefined);
		if (images.length || (typeof when !== "string" && !Number.isSafeInteger(when))) fail("mode_usage");
		await modes.later(text, when as string | number);
		return "Scheduled.";
	}
	if (mode !== "goal" && mode !== "loop" && mode !== "plan" && mode !== "precise") fail("mode_usage");
	if (!Array.isArray(images) || (limit !== undefined && typeof limit !== "string") || (budget !== undefined && !Number.isSafeInteger(budget))) fail("mode_usage");
	const attached = imagesOf(images);
	const send: SendPrompt = (words, reached) => {
		wakeBudget(session.sessionId).attended();
		return deliver(session, words, false, attached.length ? attached : undefined, reached);
	};
	switch (action) {
		case "start":
			if (mode === "plan" || mode === "precise") {
				await modes.set(mode, replace === true);
				return typeof text === "string" && text.trim() ? send(text) : "On.";
			}
			if (typeof text !== "string" || !text.trim() || text.length > 256 * 1024) fail("prompt_usage");
			return mode === "goal"
				? modes.startGoal(text, budget as number | undefined, replace === true, send)
				: modes.startLoop(limit, text, send);
		case "pause":
			await modes.pause(mode);
			return "Paused.";
		case "resume":
			await modes.resume(mode, budget as number | undefined, send);
			return "Resumed.";
		case "stop":
			await modes.stop(mode);
			return "Stopped.";
		default:
			fail("mode_usage");
	}
}

/** Runs `act` once for a browser-minted `id`: an outbox retry after sleep or an upgrade must not do it again. */
async function once(session: AgentSession, id: string, act: () => Promise<string>): Promise<string> {
	let seen = deliveries.get(session);
	if (!seen) {
		seen = new Map();
		const entries = session.sessionManager.getEntriesView();
		for (let i = entries.length - 1; i >= 0 && seen.size < 256; i--) {
			const entry = entries[i];
			if (entry?.type === "custom" && entry.customType === DELIVERY_RECEIPT && typeof entry.data === "string") {
				seen.set(entry.data, Promise.resolve("Message already delivered."));
			}
		}
		seen = new Map(Array.from(seen).reverse());
		deliveries.set(session, seen);
	}
	const prior = seen.get(id);
	if (prior) {
		await prior;
		return "Message already delivered.";
	}
	const delivery = act().then(message => {
		session.sessionManager.appendCustomEntry(DELIVERY_RECEIPT, id);
		return message;
	});
	seen.set(id, delivery);
	if (seen.size > 256) seen.delete(seen.keys().next().value!);
	try {
		return await delivery;
	} catch (error) {
		if (seen.get(id) === delivery) seen.delete(id);
		throw error;
	}
}

const isMessage = (id: unknown, text: unknown, images: unknown): boolean =>
	typeof id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(id) &&
	typeof text === "string" && text.length <= 256 * 1024 && Array.isArray(images) && (!!text.trim() || images.length > 0);

async function prompt(session: AgentSession, { id, mode, text, images }: Record<string, unknown>) {
	if (!isMessage(id, text, images) || (mode !== "steer" && mode !== "queue")) fail("prompt_usage");
	const attached = imagesOf(images as unknown[]);
	const byClock = (id as string).startsWith(SCHEDULED_JOB) ? (id as string) : undefined;
	return once(session, id as string, () => {
		const delivery = deliver(session, text as string, mode === "queue", attached.length ? attached : undefined, undefined, byClock);
		if (!byClock) wakeBudget(session.sessionId).attended();
		return delivery;
	});
}

/** One person writes to the others in the chat: kept and shown, never read by the agent, and no turn starts. */
async function note(session: AgentSession, { id, from, text, images }: Record<string, unknown>) {
	if (!isMessage(id, text, images) || typeof from !== "string" || !from.trim() || from.length > 64) fail("prompt_usage");
	const attached = imagesOf(images as unknown[]);
	const words = text as string;
	const content = attached.length ? [...(words.trim() ? [{ type: "text" as const, text: words }] : []), ...attached] : words;
	return once(session, id as string, async () => {
		session.sessionManager.appendCustomMessageEntry(PEOPLE_NOTE, content, true, { from }, "user", undefined, true);
		return "Message sent.";
	});
}

/** Another chat's agent writes to this one's: marked as an agent's words, never as the user's. */
async function takeMessage(session: AgentSession, { from, label, text }: Record<string, unknown>) {
	if (
		typeof from !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(from) || from === session.sessionId ||
		(label !== undefined && typeof label !== "string") ||
		typeof text !== "string" || !text.trim() || text.length > 256 * 1024
	) fail("message_usage");
	if (!wakeBudget(session.sessionId).spend(from)) fail("too_many_messages");
	const receipt = await IrcBus.global().send({
		from: `session://${from}`,
		...(label ? { fromLabel: label } : {}),
		to: MAIN_AGENT_ID,
		body: text,
		localOnly: true,
	});
	if (receipt.outcome === "failed") fail("message_failed");
	return "Message delivered.";
}

async function command(session: AgentSession, name: string, args: string) {
	switch (name) {
		case "switch": {
			const separator = args.indexOf("/");
			if (separator < 1 || separator === args.length - 1) fail("model_usage");
			return setModel(session, args.slice(0, separator), args.slice(separator + 1));
		}
		case "rename":
			if (!args || args.length > 256) fail("rename_usage");
			await session.setSessionName(args, "user");
			if (session.sessionName !== args) fail("rename_failed");
			return "Session renamed.";
		case "compact": {
			const compact = parseCompactArgs(args);
			if ("error" in compact) fail("compact_usage");
			if (compact.mode && compact.instructions) fail("compact_mode_focus_unavailable");
			try {
				await session.compact(compact.instructions, { mode: compact.mode });
			} catch {
				fail("compact_not_completed");
			}
			return "Session context compacted.";
		}
		case "shake": {
			const mode = args || "elide";
			if (mode !== "elide" && mode !== "images" && mode !== "thinking") fail("shake_usage");
			try {
				return formatShakeSummary(await session.shake(mode));
			} catch {
				fail("shake_not_completed");
			}
		}
		case "queue":
			if (!args) fail("queue_usage");
			return deliver(session, args, true);
		case "thinking": {
			if (!args || args.includes(" ")) fail("thinking_usage");
			const level = parseConfiguredThinkingLevel(args);
			if (!level || !thinking(session).levels.includes(args)) fail("thinking_unavailable");
			session.setThinkingLevel(level);
			const after = thinking(session);
			if (after.auto !== (level === AUTO_THINKING)) fail("thinking_not_changed");
			return after.auto
				? `Thinking set to auto (${after.level ?? "off"} until the next prompt is classified).`
				: `Thinking set to ${after.level ?? level}.`;
		}
		default:
			fail("command_unavailable");
	}
}

async function mutate(session: AgentSession, gate: AgentPauseGate, request: Record<string, unknown>) {
	let name = "";
	let args = "";
	if (request.op === "command") {
		const text = request.command;
		if (typeof text !== "string" || text.length > 4096 || /[\x00-\x1f\x7f]/.test(text)) fail("invalid_command");
		const parsed = COMMAND.exec(text.trim());
		if (!parsed || !Object.hasOwn(COMMANDS, parsed[1])) fail("command_unavailable");
		name = parsed[1];
		args = parsed[2]?.trim() ?? "";
		// Pause must remain available even while another control waits on the agent.
		if (name === "pause") {
			if (args) fail("pause_usage");
			return gate.pause() ? "Paused. Agents stop at their next step until unpaused." : "Agents are already paused.";
		}
		if (name === "unpause") {
			if (args) fail("unpause_usage");
			return gate.resume() === undefined ? "Agents are not paused." : "Agents are running again.";
		}
	} else if (request.op !== "model") fail("unsupported_operation");
	if (mutating.has(session) || (!COMMANDS[name]?.whileBusy && busy(session))) fail("host_busy");
	mutating.add(session);
	try {
		return request.op === "model"
			? await setModel(session, request.provider, request.modelId)
			: await command(session, name, args);
	} finally {
		mutating.delete(session);
	}
}

/** Native control wire envelope. Never expose provider errors or credentials to clients. */
export async function control(
	session: AgentSession,
	gate: AgentPauseGate,
	spec: OpenSpec,
	request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	try {
		if (request.sessionId !== session.sessionId || request.agentHome !== spec.agentDir) fail("stale_session");
		if (request.op === "controls") {
			return { v: 1, ok: true, generation: GENERATION, controls: controls(session, gate) };
		}
		if (request.generation !== GENERATION) fail("stale_session");
		if (request.op === "usage") return { v: 1, ok: true, usage: await usage(session) };
		if (request.op === "context") return { v: 1, ok: true, context: contextView(session, request) };
		if (request.op === "limit") return { v: 1, ok: true, limit: await setLimit(session, request.tokens) };
		if (request.op === "prompt") return { v: 1, ok: true, message: await prompt(session, request) };
		if (request.op === "note") return { v: 1, ok: true, message: await note(session, request) };
		if (request.op === "mode") {
			const message = await changeMode(session, request);
			return { v: 1, ok: true, message, controls: controls(session, gate) };
		}
		if (request.op === "message") return { v: 1, ok: true, message: await takeMessage(session, request) };
		if (request.op === "extension") {
			const message = setToggle(session, request.name, request.enabled);
			return { v: 1, ok: true, message, controls: controls(session, gate) };
		}
		if (request.op === "accounts") {
			if (!excludeAccounts(session, request.excluded)) fail("accounts_unavailable");
			// A running turn finishes on its account first, which the client need not wait for.
			if (!busy(session)) await leaveExcludedAccount(session);
			return { v: 1, ok: true, controls: controls(session, gate) };
		}
		if (request.op === "credits") {
			if (!refuseCredits(session, request.off)) fail("accounts_unavailable");
			return { v: 1, ok: true, controls: controls(session, gate) };
		}
		const message = await mutate(session, gate, request);
		return { v: 1, ok: true, message, controls: controls(session, gate) };
	} catch (error) {
		if (error instanceof ControlError || error instanceof ModeError) return { v: 1, ok: false, error: error.message };
		// The mode controllers' own refusals are written for the user.
		if (request.op === "mode" && error instanceof Error) return { v: 1, ok: false, error: "mode_failed", detail: error.message };
		return { v: 1, ok: false, error: "native_operation_failed" };
	}
}
