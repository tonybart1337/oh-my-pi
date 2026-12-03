import { afterEach, describe, expect, it, vi } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { createPromptActionAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/prompt-actions";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { feedback } from "@oh-my-pi/pi-coding-agent/modes/view-model/chrome/status-notice";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { Composer } from "../../../src/ui/composer/composer";

function cutContext(text: string) {
	const composer = new Composer();
	composer.setText(text);
	const showStatus = vi.fn();
	const showWarning = vi.fn();
	const ctx = { composer, session: {}, showStatus, showWarning } as unknown as InteractiveModeContext;
	return { controller: new InputController(ctx), composer, showStatus, showWarning };
}

describe("'#' Cut whole prompt", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("is offered among the prompt actions and runs the host's cut", async () => {
		const cutPrompt = vi.fn();
		const noop = () => {};
		const provider = createPromptActionAutocompleteProvider({
			commands: [],
			basePath: "/tmp",
			keybindings: KeybindingsManager.inMemory(),
			copyCurrentLine: noop,
			copyPrompt: noop,
			cutPrompt,
			undo: noop,
			moveCursorToMessageEnd: noop,
			moveCursorToMessageStart: noop,
			moveCursorToLineStart: noop,
			moveCursorToLineEnd: noop,
		});
		const suggestions = await provider.getSuggestions(["#cut"], 0, 4);
		const item = suggestions?.items.find(entry => entry.label === "Cut whole prompt");
		expect(item).toBeDefined();
		provider.applyCompletion(["#cut"], 0, 4, item!, suggestions!.prefix).onApplied?.();
		expect(cutPrompt).toHaveBeenCalledTimes(1);
	});

	it("copies the composer's draft to the clipboard and clears it", async () => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const { controller, composer, showStatus } = cutContext("draft to move elsewhere");
		await controller.handleCutPrompt();
		expect(copy).toHaveBeenCalledWith("draft to move elsewhere");
		expect(composer.text()).toBe("");
		expect(showStatus).toHaveBeenCalledWith("Cut: draft to move elsewhere", feedback.receipt);
	});

	it("keeps the draft when the clipboard refuses it", async () => {
		vi.spyOn(clipboard, "copyToClipboard").mockRejectedValue(new Error("no clipboard"));
		const { controller, composer, showWarning } = cutContext("keep me");
		await controller.handleCutPrompt();
		expect(composer.text()).toBe("keep me");
		expect(showWarning).toHaveBeenCalledWith("Failed to copy to clipboard");
	});

	it("cuts a structured skill chip without losing its path in the clipboard payload", async () => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const { controller, composer } = cutContext("");
		const skill = { type: "skill", name: "demo", path: "/tmp/demo/SKILL.md" } as const;
		composer.setRichText(["use ", skill]);
		await controller.handleCutPrompt();
		expect(JSON.parse(copy.mock.calls[0]![1]!.richText!).parts).toEqual(["use ", skill]);
		expect(composer.text()).toBe("");
	});

	it("does not clear edits made while the clipboard write is pending", async () => {
		const clipboardWrite = Promise.withResolvers<void>();
		vi.spyOn(clipboard, "copyToClipboard").mockReturnValue(clipboardWrite.promise);
		const { controller, composer, showStatus } = cutContext("old draft");
		const cutting = controller.handleCutPrompt();
		composer.setText("new draft");
		clipboardWrite.resolve();
		await cutting;
		expect(composer.text()).toBe("new draft");
		expect(showStatus).toHaveBeenCalledWith("Copied: old draft", feedback.receipt);
	});
});
