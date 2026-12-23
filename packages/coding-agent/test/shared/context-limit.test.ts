import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { AgentPauseGate } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir, withSharedSession } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import type { AgentSession } from "../../src/session/agent-session";
import { cfgCompactionThresholdTokens } from "../../src/session/context-settings";
import { compactionTokens, modelContextLimit } from "../../src/session/model-compaction-threshold";
import { control } from "../../src/shared/controls";
import type { OpenSpec } from "../../src/shared/types";

const opus = { ...getBundledModel("anthropic", "claude-opus-5-6"), provider: "agentgw-main" } as Model;
const haiku = { ...getBundledModel("anthropic", "claude-haiku-5-5"), provider: "agentgw-main", contextWindow: 100_000 } as Model;
const haikuTiers = { standard: 100_000, extended: 1_000_000 };

const dirs: TempDir[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await dir.remove();
});

async function profile(config: string) {
	const dir = await TempDir.create("@omp-limit-");
	dirs.push(dir);
	await Bun.write(path.join(dir.path(), "config.yml"), config);
	return { agentDir: dir.path(), file: path.join(dir.path(), "config.yml") };
}

function limitRequest(settings: Settings, agentDir: string, model: Model, tokens: unknown, tiers?: typeof haikuTiers) {
	const session = { sessionId: "s1", model, settings, modelRegistry: { contextWindowTiers: () => tiers } };
	return control(session as unknown as AgentSession, new AgentPauseGate(), { agentDir } as OpenSpec, {
		sessionId: "s1",
		agentHome: agentDir,
		generation: 1,
		op: "limit",
		tokens,
	});
}

describe("a chat's context limit", () => {
	it("raises one model past the profile's limit, saves it, and resets to the profile's", async () => {
		const { agentDir, file } = await profile("compaction:\n  thresholdTokens: 500000\n");
		const settings = await Settings.loadIsolated({ cwd: agentDir, agentDir });
		expect(modelContextLimit(settings, opus, undefined)).toMatchObject({ compactsAt: 500_000, defaultAt: 500_000, own: false });

		const raised = await limitRequest(settings, agentDir, opus, 750_000);
		expect(raised).toMatchObject({ ok: true, limit: { compactsAt: 750_000, defaultAt: 500_000, own: true } });
		expect(await Bun.file(file).text()).toContain("f750000");
		expect(compactionTokens(settings, { ...opus, id: "another" })).toBe(500_000);

		const reset = await limitRequest(settings, agentDir, opus, null);
		expect(reset).toMatchObject({ ok: true, limit: { compactsAt: 500_000, own: false } });
		expect(await Bun.file(file).text()).not.toContain("f750000");
	});

	it("offers the larger window's sizes and where its price rises, and refuses anything else", async () => {
		const { agentDir } = await profile("{}\n");
		const settings = await Settings.loadIsolated({ cwd: agentDir, agentDir });
		const limit = modelContextLimit(settings, haiku, haikuTiers);
		expect(limit).toMatchObject({ window: 100_000, maxWindow: 1_000_000, premiumFrom: 100_000 });
		expect(limit!.choices.at(-1)).toBeGreaterThan(750_000);
		expect(limit!.choices.at(-1)).toBeLessThan(1_000_000);
		for (const tokens of [1_000_000, 123, "500000", undefined]) {
			expect(await limitRequest(settings, agentDir, haiku, tokens, haikuTiers)).toMatchObject({ ok: false, error: "limit_unavailable" });
		}
	});
});

describe("settings of an open shared session", () => {
	it("follow edits made to the profile's config elsewhere", async () => {
		const { agentDir, file } = await profile("compaction:\n  thresholdTokens: 500000\n");
		await withSharedSession({ profile: "test", agentDir, cwd: agentDir, state: new Map() }, async () => {
			const settings = await Settings.init({ cwd: agentDir, agentDir });
			settings.startWatching();
			try {
				const changed = Promise.withResolvers<number>();
				cfgCompactionThresholdTokens.listen(settings, value => changed.resolve(value));
				await Bun.write(file, "compaction:\n  thresholdTokens: 300000\n");
				expect(await changed.promise).toBe(300_000);
			} finally {
				settings.stopWatching();
			}
		});
	});
});
