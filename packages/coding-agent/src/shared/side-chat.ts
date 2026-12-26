/**
 * A chat about another chat, to ask what goes on in a long one without disturbing it. It reads that
 * chat through `session://`, can message its agent there, and cannot change anything else.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import { resolveModelFromString, resolveRoleSelection } from "../config/model-resolver";
import type { ExtensionFactory } from "../extensibility/extensions/types";
import sideChatPrompt from "../prompts/system/side-chat.md" with { type: "text" };
import type { CreateAgentSessionOptions } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import { gatewayAccount } from "../session/gateway-accounts";
import type { SessionEntry } from "../session/session-entries";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

/** Journals which chat it is about, so it stays that across sleep. Clients read it too. */
export const SIDE_CHAT_ENTRY = "side_chat";
const LOOKING = ["read", "grep", "glob"];

/** The chat this one is about, if it is about one. */
export function aboutOf(entries: readonly SessionEntry[]): string | undefined {
	const entry = entries.find(entry => entry.type === "custom" && entry.customType === SIDE_CHAT_ENTRY);
	return entry?.type === "custom" ? (entry.data as { about: string }).about : undefined;
}

/** Whether a side chat about `about` may make this call: it looks at anything, and writes only messages to that chat. */
export function mayCall(about: string, toolName: string, input: Record<string, unknown>): boolean {
	if (LOOKING.includes(toolName)) return true;
	const path = toolName === "write" && typeof input.path === "string" ? input.path : "";
	return path === `session://${about}` || path.startsWith(`session://${about}?`);
}

const onlyLook = (about: string): ExtensionFactory => omp => {
	omp.on("tool_call", ({ toolName, input }) => {
		if (mayCall(about, toolName, input as Record<string, unknown>)) return;
		return { block: true, reason: `This chat only looks. Ask for changes with write session://${about}.` };
	});
};

export function sideChatOptions(about: string): Pick<CreateAgentSessionOptions, "appendSystemPrompt" | "toolNames" | "topLevelExtensions"> {
	return {
		appendSystemPrompt: prompt.render(sideChatPrompt, { about }).trim(),
		toolNames: [...LOOKING, "write"],
		topLevelExtensions: [onlyLook(about)],
	};
}

/** What a side chat starts on: the `smol` role, else the newest Haiku, on the default model's account if that has it. */
export function sideChatModel({ settings, modelRegistry }: AgentSession, gateway: boolean): { model: Model; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	const available = modelRegistry.getAvailable().filter(model => !gateway || gatewayAccount(model.provider));
	const chosen = resolveRoleSelection(["smol"], settings, available);
	if (chosen) return chosen;
	const account = resolveRoleSelection(["default"], settings, available)?.model.provider;
	const model =
		resolveModelFromString("haiku-latest", available.filter(model => model.provider === account)) ??
		resolveModelFromString("haiku-latest", available);
	return model && { model };
}
