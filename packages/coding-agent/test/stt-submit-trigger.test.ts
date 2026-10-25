import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings, settings } from "../src/config/settings";
import * as asrClient from "../src/stt/asr-client";
import * as downloader from "../src/stt/downloader";
import { STTController, type STTControllerDependencies } from "../src/stt/stt-controller";
import { evaluateSubmitTrigger, type SttSubmitTrigger } from "../src/stt/submit-trigger";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

import { cfgSttSubmitTrigger, cfgSttWakePhrase, cfgSttWakeTimeoutMs } from "@oh-my-pi/pi-coding-agent/stt/settings";

import { dictationEditor, dictationOptions } from "./helpers/Ucodingagen26";

const DICTATION_MODELS = [getBundledModel("local", "whisper-base")];
const WAKE_MODELS = [
	...DICTATION_MODELS,
	getBundledModel("local", "nemotron-streaming-en-0.6b"),
	getBundledModel("openai", "whisper-1"),
];
const registry: STTControllerDependencies["registry"] = {
	getError: () => undefined,
	getAvailable: () => DICTATION_MODELS,
	getAll: () => DICTATION_MODELS,
	resolver: () => () => "test-key",
};
const wakeRegistry: STTControllerDependencies["registry"] = {
	...registry,
	getAvailable: () => WAKE_MODELS,
	getAll: () => WAKE_MODELS,
};

describe("evaluateSubmitTrigger", () => {
	it.each<[SttSubmitTrigger, string, boolean, number?]>([
		["never", "submit.", false],
		["release", "", false],
		["release", "  hello  ", false],
		["release", "hello world", true],
		["release-complete", "hello world", false],
		["release-complete", "hello.", true],
		["release-complete", "hello？", true],
		["release-complete", "hello！", true],
		["release-complete", "hello。", true],
		["release-complete", "hello…", true],
		["say-submit", "SUBMIT", true, 6],
		["say-submit", "submit!", true, 7],
		["say-submit", "please submit", true, 7],
		["say-submit", "please submit.", true, 8],
		["say-submit", "please submit  ", true, 9],
		["say-submit", "please autosubmit", true, 11],
		["say-submit", "please submitting", true, 11],
		["say-submit", "submit please", false],
		["say-submit", "", false],
	])("%s evaluates %j", (trigger, text, submit, trimTrailing = 0) => {
		expect(evaluateSubmitTrigger(text, trigger)).toEqual({ submit, trimTrailing });
	});
});

describe("STTController submit trigger integration", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;

	async function transcribeStream(transcript: string, trigger: SttSubmitTrigger, manualSubmit?: boolean) {
		cfgSttSubmitTrigger.set(settings, trigger);
		vi.spyOn(asrClient.sttClient, "startStream").mockReturnValue({
			pushAudio: vi.fn(),
			stop: vi.fn().mockResolvedValue(transcript),
			cancel: vi.fn(),
		});
		const editor = dictationEditor();
		const options = { ...dictationOptions(), manualSubmit };
		controller = new STTController(async () => ({ stop: vi.fn() }), { settings, registry });

		await controller.toggle(editor, options);
		expect(controller.state).toBe("recording");
		await controller.toggle(editor, options);
		expect(controller.state).toBe("idle");

		return editor;
	}

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		settings.setModelRole("dictation", "local/whisper-base");
		cfgSttSubmitTrigger.set(settings, "never");
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
	});

	it.each<[string, SttSubmitTrigger, boolean, number, number?]>([
		["hello world", "release", false, 1],
		["hello", "release", false, 0],
		["please review this submit.", "say-submit", false, 1, 8],
		["please review this submit.", "say-submit", true, 0],
	])("commits %j with %s (manual submit: %s)", async (text, trigger, manualSubmit, submissions, trim = undefined) => {
		const editor = await transcribeStream(text, trigger, manualSubmit);
		expect(editor.commitVolatileText).toHaveBeenCalledWith(text);
		expect(editor.submit).toHaveBeenCalledTimes(submissions);
		if (trim === undefined) expect(editor.deleteBeforeCursor).not.toHaveBeenCalled();
		else expect(editor.deleteBeforeCursor).toHaveBeenCalledWith(trim);
	});
});

describe("STTController continuous wake-phrase listening", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;
	let onAudio: (error: Error | null, samples: Float32Array) => void;
	let captureStarts = 0;
	const streams: Array<{ options: asrClient.SttStreamOptions; handle: asrClient.SttStreamHandle }> = [];
	const stopCapture = vi.fn();

	function editor() {
		return {
			setVolatileText: vi.fn(),
			clearVolatileText: vi.fn(),
			commitVolatileText: vi.fn(),
			submit: vi.fn(),
			deleteBeforeCursor: vi.fn(),
		};
	}

	function callbacks(acceptInput: (expectedText: string) => boolean = () => true) {
		return {
			showWarning: vi.fn(),
			showStatus: vi.fn(),
			clearStatus: vi.fn(),
			onStateChange: vi.fn(),
			continuous: true,
			acceptInput,
		};
	}

	function createController() {
		controller = new STTController(
			async callback => {
				captureStarts++;
				onAudio = callback;
				return { stop: stopCapture };
			},
			{ settings, registry: wakeRegistry },
		);
		return controller;
	}

	function endpoint(text: string) {
		onAudio(null, Float32Array.of(0));
		streams.at(-1)!.options.onSegment?.(text, 0);
	}

	/** An endpoint followed by the quiet gap that ends the utterance. */
	function utterance(text: string) {
		endpoint(text);
		vi.advanceTimersByTime(700);
	}

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		settings.setModelRole("dictation", "local/nemotron-streaming-en-0.6b");
		cfgSttWakePhrase.set(settings, "hey coach");
		cfgSttSubmitTrigger.set(settings, "never");
		cfgSttWakeTimeoutMs.set(settings, 15_000);
		vi.useFakeTimers();
		streams.length = 0;
		captureStarts = 0;
		stopCapture.mockClear();
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(asrClient.sttClient, "startStream").mockImplementation((_key, options = {}) => {
			const handle = { pushAudio: vi.fn(), stop: vi.fn().mockResolvedValue("ambient tail"), cancel: vi.fn() };
			streams.push({ options, handle });
			return handle;
		});
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		vi.useRealTimers();
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
	});

	it("never opens the microphone or worker before explicit start", () => {
		createController();
		expect(controller?.state).toBe("idle");
		expect(streams).toEqual([]);
		expect(stopCapture).not.toHaveBeenCalled();
	});

	it.each(["background conversation", "hey coaches review this", "hey"])(
		"ignores speech without the complete wake phrase: %s",
		async transcript => {
			const target = editor();
			await createController().start(target, callbacks());
			const { options } = streams[0]!;
			options.onPartial?.(transcript);
			options.onSegment?.(transcript, 0);
			vi.advanceTimersByTime(60_000);
			expect(target.setVolatileText).not.toHaveBeenCalled();
			expect(target.commitVolatileText).not.toHaveBeenCalled();
			expect(target.submit).not.toHaveBeenCalled();
		},
	);

	it("shows the command while speaking and sends it only after the speaker pauses", async () => {
		const target = editor();
		await createController().start(target, callbacks());
		const stream = streams[0]!;
		stream.options.onPartial?.("“HEY, COACH!”: What needs");
		expect(target.setVolatileText).toHaveBeenLastCalledWith("What needs");
		stream.options.onSegment?.("“HEY, COACH!”: What needs attention?", 0);
		vi.advanceTimersByTime(699);
		expect(target.submit).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(target.commitVolatileText).toHaveBeenCalledWith("What needs attention?");
		expect(target.submit).toHaveBeenCalledTimes(1);
		expect(stream.handle.cancel).not.toHaveBeenCalled();
		expect(controller?.state).toBe("recording");
	});

	it("cancels the wake stream and closes a late microphone when the start is cancelled", async () => {
		const opened = Promise.withResolvers<{ stop: () => void }>();
		const requested = Promise.withResolvers<void>();
		let captureSignal: AbortSignal | undefined;
		controller = new STTController(
			(callback, signal) => {
				onAudio = callback;
				captureSignal = signal;
				requested.resolve();
				return opened.promise;
			},
			{ settings, registry: wakeRegistry },
		);
		const options = callbacks();
		const starting = controller.start(editor(), options);
		await requested.promise;
		await controller.stop();
		expect(captureSignal?.aborted).toBe(true);
		opened.resolve({ stop: stopCapture });
		await starting;
		expect(streams[0]!.handle.cancel).toHaveBeenCalledTimes(1);
		expect(stopCapture).toHaveBeenCalledTimes(1);
		expect(controller.state).toBe("idle");
		onAudio(null, Float32Array.of(0));
		expect(streams).toHaveLength(1);
		expect(options.showStatus).not.toHaveBeenCalled();
	});

	it("meters every chunk and warns once on a device fallback across reopened listening streams", async () => {
		let accepting = true;
		const options = { ...callbacks(() => accepting), onLevel: vi.fn() };
		await createController().start(editor(), options);
		onAudio(null, Float32Array.of(0.5, -0.5));
		expect(options.onLevel).toHaveBeenLastCalledWith(0.5);
		// Unavailable input drops the stream; the next accepted chunk opens a fresh one.
		accepting = false;
		onAudio(null, Float32Array.of(0.125, -0.125));
		expect(options.onLevel).toHaveBeenLastCalledWith(0.125);
		expect(streams[0]!.handle.cancel).toHaveBeenCalled();
		accepting = true;
		onAudio(null, Float32Array.of(0.25, -0.25));
		expect(streams).toHaveLength(2);
		expect(options.onLevel).toHaveBeenLastCalledWith(0.25);
		const fallback = { device: "cuda", fallbackDevice: "cpu", error: "no CUDA runtime\ndetails" };
		streams[0]!.options.onDeviceFallback?.(fallback);
		streams[1]!.options.onDeviceFallback?.(fallback);
		expect(options.showWarning).toHaveBeenCalledTimes(1);
		expect(options.showWarning).toHaveBeenCalledWith(
			"Dictation model could not load on cuda (no CUDA runtime); running on cpu instead, which may be slower.",
		);
	});

	it("takes a one-breath command with lead-in words and endpoints inside the sentence", async () => {
		const target = editor();
		await createController().start(target, callbacks());
		const stream = streams[0]!;
		stream.options.onSegment?.("okay hey coach what tasks", 0);
		vi.advanceTimersByTime(500);
		// Speech resumes before the utterance-end gap: the same command continues.
		stream.options.onPartial?.("are running");
		vi.advanceTimersByTime(5_000);
		expect(target.submit).not.toHaveBeenCalled();
		stream.options.onSegment?.("are running right now", 1);
		vi.advanceTimersByTime(700);
		expect(target.commitVolatileText.mock.calls).toEqual([["what tasks are running right now"]]);
		expect(target.submit).toHaveBeenCalledTimes(1);
	});

	it("accepts a delayed command after the phrase alone, then requires a fresh phrase", async () => {
		const target = editor();
		const options = callbacks();
		await createController().start(target, options);
		const stream = streams[0]!;
		endpoint("hey coach");
		expect(options.showStatus).toHaveBeenLastCalledWith("“hey coach” heard · listening for your command");
		vi.advanceTimersByTime(14_000);
		utterance("first command");
		utterance("another ambient utterance");
		utterance("hey coach second command");
		expect(target.commitVolatileText.mock.calls).toEqual([["first command"], ["second command"]]);
		expect(target.submit).toHaveBeenCalledTimes(2);
		await controller?.stop();
		expect(stream.handle.stop).not.toHaveBeenCalled();
		expect(stream.handle.cancel).toHaveBeenCalled();
		expect(stopCapture).toHaveBeenCalledTimes(1);
	});

	it("closes the phrase-only window at the configured timeout", async () => {
		cfgSttWakeTimeoutMs.set(settings, 5_000);
		const target = editor();
		const options = callbacks();
		await createController().start(target, options);
		endpoint("hey coach");
		vi.advanceTimersByTime(5_000);
		expect(options.showStatus).toHaveBeenLastCalledWith("Microphone on · listening for “hey coach …”");
		utterance("late command without a new phrase");
		expect(target.commitVolatileText).not.toHaveBeenCalled();
		utterance("hey coach fresh command");
		expect(target.commitVolatileText.mock.calls).toEqual([["fresh command"]]);
	});

	it.each(["agent activity", "assistant playback", "typed draft"])(
		"clears a phrase-only window when host availability rejects %s",
		async () => {
			let available = true;
			const target = editor();
			const options = callbacks(() => available);
			await createController().start(target, options);
			endpoint("hey coach");
			available = false;
			onAudio(null, Float32Array.of(0));
			expect(options.showStatus).toHaveBeenLastCalledWith(
				"Microphone on · listening paused while input is unavailable",
			);
			available = true;
			utterance("interrupted command without a phrase");
			expect(options.showStatus).toHaveBeenCalledWith("Microphone on · listening for “hey coach …”");
			utterance("hey coach fresh command");
			expect(target.commitVolatileText.mock.calls).toEqual([["fresh command"]]);
			expect(target.submit).toHaveBeenCalledTimes(1);
		},
	);

	it("toggle-off keeps words already heard as an unsent draft and suppresses late callbacks", async () => {
		const target = editor();
		const options = callbacks();
		await createController().toggle(target, options);
		const stream = streams[0]!;
		stream.options.onPartial?.("hey coach unfinished command");
		await controller?.toggle(target, options);
		expect(target.commitVolatileText.mock.calls).toEqual([["unfinished command"]]);
		const statusCount = options.showStatus.mock.calls.length;
		vi.advanceTimersByTime(60_000);
		stream.options.onSegment?.("hey coach unfinished command", 0);
		expect(target.submit).not.toHaveBeenCalled();
		expect(options.showStatus).toHaveBeenCalledTimes(statusCount);
		expect(controller?.state).toBe("idle");
		expect(stopCapture).toHaveBeenCalledTimes(1);
	});

	it("toggle-off closes a phrase-only window; rearming needs the phrase again", async () => {
		const target = editor();
		const options = callbacks();
		await createController().toggle(target, options);
		endpoint("hey coach");
		await controller?.toggle(target, options);
		await controller?.start(target, options);
		utterance("old command after rearming without a phrase");
		expect(target.commitVolatileText).not.toHaveBeenCalled();
		expect(target.submit).not.toHaveBeenCalled();
	});

	it("discards busy or echoed utterances, resumes a fresh stream, and ignores stale endpoints", async () => {
		let available = true;
		const target = editor();
		await createController().start(
			target,
			callbacks(() => available),
		);
		const beforePause = streams[0]!;
		beforePause.options.onPartial?.("hey coach interrupted");
		available = false;
		onAudio(null, Float32Array.of(1));
		beforePause.options.onSegment?.("hey coach assistant echo", 0);
		expect(beforePause.handle.cancel).toHaveBeenCalled();
		available = true;
		onAudio(null, Float32Array.of(2));
		expect(streams).toHaveLength(2);
		beforePause.options.onSegment?.("hey coach stale queued command", 1);
		utterance("interrupted tail without a phrase");
		beforePause.options.onSegment?.("hey coach stale after ambient", 2);
		utterance("hey coach fresh command");
		expect(target.commitVolatileText.mock.calls).toEqual([["fresh command"]]);
		expect(target.submit).toHaveBeenCalledTimes(1);
	});

	it("rechecks availability at the endpoint and when the utterance ends", async () => {
		let available = true;
		const target = editor();
		await createController().start(
			target,
			callbacks(() => available),
		);
		const stream = streams[0]!;
		stream.options.onPartial?.("hey coach queued command");
		available = false;
		stream.options.onSegment?.("hey coach queued command", 0);
		expect(stream.handle.cancel).toHaveBeenCalled();
		available = true;
		endpoint("hey coach second command");
		available = false;
		vi.advanceTimersByTime(700);
		expect(target.commitVolatileText).not.toHaveBeenCalled();
		expect(target.submit).not.toHaveBeenCalled();
		await controller?.stop();
		expect(stopCapture).toHaveBeenCalledTimes(1);
	});

	it.each([true, false])(
		"dispose cancels the window without accepting later input (phrase only: %s)",
		async phraseOnly => {
			const target = editor();
			const options = callbacks();
			await createController().start(target, options);
			const stream = streams[0]!;
			if (phraseOnly) endpoint("hey coach");
			else stream.options.onSegment?.("hey coach pending", 0);
			controller?.dispose();
			const statusCount = options.showStatus.mock.calls.length;
			vi.advanceTimersByTime(60_000);
			stream.options.onSegment?.("hey coach pending", 0);
			onAudio(null, Float32Array.of(1));
			expect(target.commitVolatileText).not.toHaveBeenCalled();
			expect(target.submit).not.toHaveBeenCalled();
			expect(options.showStatus).toHaveBeenCalledTimes(statusCount);
			expect(stopCapture).toHaveBeenCalledTimes(1);
		},
	);

	it.each(["local/whisper-base", "openai/whisper-1"])(
		"rejects non-online or cloud dictation before opening the microphone: %s",
		async model => {
			settings.setModelRole("dictation", model);
			const options = callbacks();
			await createController().start(editor(), options);
			expect(controller?.state).toBe("idle");
			expect(streams).toEqual([]);
			expect(captureStarts).toBe(0);
			expect(downloader.downloadSttModel).not.toHaveBeenCalled();
			expect(options.showWarning).toHaveBeenCalledTimes(1);
		},
	);

	it("keeps the recording's phrase until stopped, then reads the new setting on the next start", async () => {
		const target = editor();
		const options = callbacks();
		await createController().start(target, options);
		cfgSttWakePhrase.set(settings, "hello assistant");
		utterance("hello assistant rejected during old capture");
		utterance("hey coach original phrase");
		await controller?.stop();
		await controller?.start(target, options);
		utterance("hello assistant updated phrase");
		expect(target.commitVolatileText.mock.calls).toEqual([["original phrase"], ["updated phrase"]]);
		expect(target.submit).toHaveBeenCalledTimes(2);
	});

	it("rejects a punctuation-only wake setting instead of accepting every utterance", async () => {
		cfgSttWakePhrase.set(settings, "! ...");
		const options = callbacks();
		await createController().start(editor(), options);
		expect(captureStarts).toBe(0);
		expect(streams).toEqual([]);
		expect(options.showWarning).toHaveBeenCalledTimes(1);
	});

	it("open-microphone listening without a wake phrase keeps dictation as a draft", async () => {
		cfgSttWakePhrase.set(settings, "");
		const target = editor();
		const options = callbacks();
		await createController().start(target, options);
		expect(options.showStatus).toHaveBeenLastCalledWith("Microphone on · hands-free dictation");
		utterance("first thought");
		utterance("second thought");
		expect(target.commitVolatileText.mock.calls).toEqual([["first thought"], ["second thought"]]);
		expect(target.submit).not.toHaveBeenCalled();
	});

	it("leaves manual-submit composer dictation ungated and does not auto-submit it", async () => {
		const target = editor();
		const options = { ...callbacks(() => false), manualSubmit: true };
		await createController().start(target, options);
		const stream = streams[0]!;
		stream.options.onPartial?.("ordinary draft");
		stream.options.onSegment?.("ordinary draft", 0);
		expect(target.setVolatileText).toHaveBeenCalledWith("ordinary draft");
		expect(target.commitVolatileText).toHaveBeenCalledWith("ordinary draft");
		await controller?.stop();
		expect(stream.handle.stop).toHaveBeenCalledTimes(1);
		expect(target.submit).not.toHaveBeenCalled();
	});
});
