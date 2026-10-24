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

describe("STTController explicitly armed wake-phrase listening", () => {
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

	function callbacks(acceptInput = () => true) {
		return { showWarning: vi.fn(), showStatus: vi.fn(), clearStatus: vi.fn(), onStateChange: vi.fn(), acceptInput };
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

	it.each(["background conversation", "please hey coach review this", "hey coaches review this", "hey"])(
		"rejects ambient or non-prefix speech without touching the editor: %s",
		async transcript => {
			const target = editor();
			await createController().start(target, callbacks());
			const { options } = streams[0]!;
			options.onPartial?.(transcript);
			options.onSegment?.(transcript, 0);
			expect(target.setVolatileText).not.toHaveBeenCalled();
			expect(target.clearVolatileText).not.toHaveBeenCalled();
			expect(target.commitVolatileText).not.toHaveBeenCalled();
			expect(target.submit).not.toHaveBeenCalled();
		},
	);

	it("strips case and punctuation-normalized prefix words and submits only at the endpoint", async () => {
		const target = editor();
		const options = callbacks();
		await createController().start(target, options);
		const stream = streams[0]!;
		stream.options.onPartial?.("“HEY, COACH!”: What needs attention?");
		expect(target.commitVolatileText).not.toHaveBeenCalled();
		expect(target.setVolatileText).not.toHaveBeenCalled();
		stream.options.onSegment?.("“HEY, COACH!”: What needs attention?", 0);
		expect(target.commitVolatileText).toHaveBeenCalledWith("What needs attention?");
		expect(target.submit).toHaveBeenCalledTimes(1);
		expect(target.deleteBeforeCursor).not.toHaveBeenCalled();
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

	it("meters every chunk and warns once on a device fallback across reopened wake streams", async () => {
		const options = { ...callbacks(), onLevel: vi.fn() };
		await createController().start(editor(), options);
		onAudio(null, Float32Array.of(0.5, -0.5));
		expect(options.onLevel).toHaveBeenLastCalledWith(0.5);
		// Each endpoint closes the stream; the next chunk opens a fresh one.
		streams[0]!.options.onSegment?.("hey coach status", 0);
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

	it("accepts a delayed next-segment command after the phrase alone, then requires a fresh prefix", async () => {
		const target = editor();
		const options = callbacks();
		await createController().start(target, options);
		const stream = streams[0]!;
		endpoint("hey coach");
		expect(options.showStatus).toHaveBeenLastCalledWith(
			"Microphone on · wake phrase detected; listening for command",
		);
		expect(target.commitVolatileText).not.toHaveBeenCalled();
		vi.advanceTimersByTime(14_000);
		endpoint("first command");
		endpoint("another ambient utterance");
		endpoint("hey coach second command");
		expect(target.commitVolatileText.mock.calls).toEqual([["first command"], ["second command"]]);
		expect(target.submit).toHaveBeenCalledTimes(2);
		await controller?.stop();
		expect(stream.handle.stop).not.toHaveBeenCalled();
		expect(stream.handle.cancel).toHaveBeenCalled();
		expect(target.submit).toHaveBeenCalledTimes(2);
		expect(stopCapture).toHaveBeenCalledTimes(1);
	});

	it("expires at the configured deadline from first detection, not repeated partials or the phrase endpoint", async () => {
		cfgSttWakeTimeoutMs.set(settings, 5_000);
		const target = editor();
		const options = callbacks();
		await createController().start(target, options);
		const phrase = streams[0]!;
		phrase.options.onPartial?.("hey coach");
		vi.advanceTimersByTime(4_000);
		phrase.options.onPartial?.("hey coach");
		phrase.options.onSegment?.("hey coach", 0);
		onAudio(null, Float32Array.of(0));
		const waiting = streams.at(-1)!;
		vi.advanceTimersByTime(999);
		expect(waiting.handle.cancel).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(waiting.handle.cancel).toHaveBeenCalledTimes(1);
		expect(options.showStatus).toHaveBeenLastCalledWith("Microphone on · listening for “hey coach …”");
		waiting.options.onPartial?.("late command");
		waiting.options.onSegment?.("hey coach stale command", 0);
		endpoint("late command without a new prefix");
		expect(target.commitVolatileText).not.toHaveBeenCalled();
		endpoint("hey coach fresh command");
		expect(target.commitVolatileText.mock.calls).toEqual([["fresh command"]]);
		expect(target.submit).toHaveBeenCalledTimes(1);
	});

	it.each([true, false])(
		"allows speech recognized before expiry to finalize much later (separate phrase: %s)",
		async separatePhrase => {
			const target = editor();
			await createController().start(target, callbacks());
			if (separatePhrase) endpoint("hey coach");
			else streams[0]!.options.onPartial?.("hey coach");
			vi.advanceTimersByTime(14_999);
			onAudio(null, Float32Array.of(0));
			const command = streams.at(-1)!;
			const prefix = separatePhrase ? "" : "hey coach ";
			command.options.onPartial?.(`${prefix}explain the`);
			vi.advanceTimersByTime(60_000);
			expect(command.handle.cancel).not.toHaveBeenCalled();
			command.options.onPartial?.(`${prefix}explain the entire long command`);
			command.options.onSegment?.(`${prefix}explain the entire long command`, 0);
			endpoint("unaddressed tail after the command");
			expect(target.commitVolatileText.mock.calls).toEqual([["explain the entire long command"]]);
			expect(target.submit).toHaveBeenCalledTimes(1);
		},
	);

	it.each(["agent activity", "assistant playback", "typed draft"])(
		"clears a phrase-only window when host availability rejects %s",
		async () => {
			let available = true;
			const target = editor();
			await createController().start(
				target,
				callbacks(() => available),
			);
			endpoint("hey coach");
			available = false;
			onAudio(null, Float32Array.of(0));
			available = true;
			endpoint("interrupted command without a prefix");
			endpoint("hey coach fresh command");
			expect(target.commitVolatileText.mock.calls).toEqual([["fresh command"]]);
			expect(target.submit).toHaveBeenCalledTimes(1);
		},
	);

	it.each([true, false])(
		"toggle-off cancels the window and suppresses late callbacks (phrase only: %s)",
		async phraseOnly => {
			const target = editor();
			const options = callbacks();
			await createController().toggle(target, options);
			const stream = streams[0]!;
			if (phraseOnly) endpoint("hey coach");
			else stream.options.onPartial?.("hey coach unfinished command");
			await controller?.toggle(target, options);
			const statusCount = options.showStatus.mock.calls.length;
			vi.advanceTimersByTime(60_000);
			stream.options.onSegment?.("hey coach unfinished command", 0);
			expect(target.commitVolatileText).not.toHaveBeenCalled();
			expect(target.submit).not.toHaveBeenCalled();
			expect(options.showStatus).toHaveBeenCalledTimes(statusCount);
			expect(controller?.state).toBe("idle");
			expect(stopCapture).toHaveBeenCalledTimes(1);
			await controller?.start(target, options);
			endpoint("old command after rearming without a prefix");
			expect(target.commitVolatileText).not.toHaveBeenCalled();
		},
	);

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
		beforePause.options.onSegment?.("hey coach stale queued command", 1);
		endpoint("interrupted tail without prefix");
		beforePause.options.onSegment?.("hey coach stale after ambient", 2);
		endpoint("hey coach fresh command");
		expect(target.commitVolatileText.mock.calls).toEqual([["fresh command"]]);
		expect(target.submit).toHaveBeenCalledTimes(1);
	});

	it("rechecks availability at the endpoint even if no microphone chunk observed the busy transition", async () => {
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
		expect(target.commitVolatileText).not.toHaveBeenCalled();
		expect(target.submit).not.toHaveBeenCalled();
		expect(stream.handle.cancel).toHaveBeenCalled();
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
			else stream.options.onPartial?.("hey coach pending");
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

	it("keeps the recording's prefix until stopped, then reads the new setting on the next start", async () => {
		const target = editor();
		const options = callbacks();
		await createController().start(target, options);
		cfgSttWakePhrase.set(settings, "hello assistant");
		endpoint("hello assistant rejected during old capture");
		endpoint("hey coach original prefix");
		await controller?.stop();
		await controller?.start(target, options);
		endpoint("hello assistant updated prefix");
		expect(target.commitVolatileText.mock.calls).toEqual([["original prefix"], ["updated prefix"]]);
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
