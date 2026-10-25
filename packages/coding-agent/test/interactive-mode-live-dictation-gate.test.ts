import { describe, expect, it, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/live-command-controller";
import { type SttCallbacks, STTController } from "@oh-my-pi/pi-coding-agent/stt";
import * as asrClient from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";
import { cfgSttEnabled, cfgSttWakePhrase } from "@oh-my-pi/pi-coding-agent/stt/settings";
import { vocalizer } from "@oh-my-pi/pi-coding-agent/tts/vocalizer";
import { nativeShell } from "./helpers/native-shell";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode live mode vs. composer dictation", () => {
	const h = useModeHarness({ setup: () => cfgSttEnabled.override(settings, true) });

	async function wakeCallbacks(): Promise<SttCallbacks> {
		cfgSttWakePhrase.override(h.mode.settings, "hey coach");
		let captured: SttCallbacks | undefined;
		vi.spyOn(STTController.prototype, "toggle").mockImplementation(async (_target, options) => {
			captured = options;
		});
		await h.mode.handleSTTToggle();
		if (!captured) throw new Error("Expected explicit speech toggle callbacks");
		return captured;
	}

	it("refuses live mode while a microphone click is still loading the recognizer", async () => {
		const pendingStart = Promise.withResolvers<void>();
		// The controller stays `idle` until the recognizer finishes loading.
		vi.spyOn(STTController.prototype, "start").mockReturnValue(pendingStart.promise);
		const liveCommand = vi.spyOn(LiveCommandController.prototype, "handleCommand").mockResolvedValue(undefined);
		const showWarning = vi.spyOn(h.mode, "showWarning").mockImplementation(() => {});

		await h.mode.handleLiveCommand();
		expect(liveCommand).toHaveBeenCalledTimes(1);

		await using ui = await nativeShell(h.mode.shell);
		ui.click("row", "dictation");
		await h.mode.handleLiveCommand();

		expect(liveCommand).toHaveBeenCalledTimes(1);
		expect(showWarning).toHaveBeenCalledWith("Finish the current speech-to-text capture before starting live mode.");
		pendingStart.resolve();
	});

	it("pauses wake commands while the agent works, assistant speech is audible, or the draft is not dictation's", async () => {
		const options = await wakeCallbacks();
		expect(options.continuous).toBe(true);
		const speaking = vi.spyOn(vocalizer, "isSpeaking").mockReturnValue(false);
		let streaming = false;
		Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => streaming });
		expect(options.acceptInput?.("")).toBe(true);
		streaming = true;
		expect(options.acceptInput?.("")).toBe(false);
		streaming = false;
		speaking.mockReturnValue(true);
		expect(options.acceptInput?.("")).toBe(false);
		speaking.mockReturnValue(false);
		h.mode.composer.setText("voice draft");
		expect(options.acceptInput?.("voice draft")).toBe(true);
		expect(options.acceptInput?.("")).toBe(false);
	});

	it("does not duck assistant playback for the lifetime of continuous wake listening", async () => {
		const options = await wakeCallbacks();
		const duck = vi.spyOn(vocalizer, "duck").mockImplementation(() => {});
		const unduck = vi.spyOn(vocalizer, "unduck").mockImplementation(() => {});
		try {
			options.onStateChange("recording");
			expect(duck).not.toHaveBeenCalled();
			expect(unduck).toHaveBeenCalledTimes(1);
		} finally {
			options.onStateChange("idle");
		}
	});

	it.each([
		["replaced", (text: string) => h.mode.composer.setText(text), "typed draft stays here"],
		["typed after the preview", (text: string) => h.mode.composer.insertText(text), "proposed command, then typed"],
	] as const)("keeps the user's draft when it is %s mid-utterance", async (_case, edit, expected) => {
		const options = await wakeCallbacks();
		h.mode.settings.setModelRole("dictation", "local/nemotron-streaming-en-0.6b");
		vi.spyOn(vocalizer, "isSpeaking").mockReturnValue(false);
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
		let streamOptions: asrClient.SttStreamOptions | undefined;
		const cancel = vi.fn();
		vi.spyOn(asrClient.sttClient, "startStream").mockImplementation((_key, supplied) => {
			streamOptions = supplied;
			return { pushAudio: vi.fn(), stop: vi.fn().mockResolvedValue(""), cancel };
		});
		const controller = new STTController(async () => ({ stop: vi.fn() }), {
			settings: h.mode.settings,
			registry: h.session.modelRegistry,
		});
		const submit = vi.spyOn(h.mode.composer, "submit");
		try {
			await controller.start(h.mode.composer, options);
			streamOptions?.onPartial?.("hey coach proposed command");
			edit(_case === "replaced" ? expected : ", then typed");
			streamOptions?.onSegment?.("hey coach proposed command", 0);
			expect(h.mode.composer.text()).toBe(expected);
			expect(submit).not.toHaveBeenCalled();
			expect(cancel).toHaveBeenCalled();
		} finally {
			controller.dispose();
			options.onStateChange("idle");
		}
	});
});
