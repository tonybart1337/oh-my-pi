import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { AgentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { cfgDisabledProviders, cfgNoCreditsProviders } from "../../src/config/model-settings";
import { Settings } from "../../src/config/settings";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import type { AgentKindModelChange, AgentSessionHandle } from "../../src/session/agent-session-handle";
import type { SessionEntry } from "../../src/session/session-entries";
import { createSettingsAwareStreamFn } from "../../src/session/settings-stream-fn";
import { followAccounts, leaveExcludedAccount, restoreAccounts, setSources } from "../../src/shared/accounts";
import { control } from "../../src/shared/controls";
import type { OpenSpec } from "../../src/shared/types";
import { createSubagentSettings } from "../../src/task/executor";

const opus = getBundledModel("anthropic", "claude-opus-5-6") as Model;
const haiku = getBundledModel("anthropic", "claude-haiku-5-5") as Model;
const on = (account: string, model: Model) => ({ ...model, provider: `agentgw-${account}` }) as Model;
const MODELS = [
	on("main", haiku),
	on("main", opus),
	on("sly", haiku),
	on("sly", opus),
	on("codex", { ...opus, id: "sol" }),
];

const dirs: TempDir[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await dir.remove();
});

async function chat(config: string, model: Model) {
	const dir = await TempDir.create("@omp-accounts-");
	dirs.push(dir);
	const agentDir = dir.path();
	await Bun.write(path.join(agentDir, "config.yml"), config);
	const settings = await Settings.loadIsolated({ cwd: agentDir, agentDir });
	const entries: SessionEntry[] = [];
	const turn = { end: undefined as (() => void) | undefined, done: Promise.resolve() };
	const session = {
		sessionId: "s1",
		settings,
		model,
		isDisposed: false,
		queuedMessageCount: 0,
		get isStreaming() {
			return !!turn.end;
		},
		waitForStreamEnd: () => turn.done,
		getContextUsage: () => undefined,
		configuredThinkingLevel: () => undefined,
		modelRegistry: {
			getAll: () => MODELS,
			getAvailable: () => MODELS.filter(m => !cfgDisabledProviders.get(settings).includes(m.provider)),
		},
		sessionManager: {
			appendCustomEntry: (customType: string, data: unknown) =>
				entries.push({ type: "custom", customType, data } as SessionEntry),
		},
		async setModelTemporary(next: Model) {
			session.model = next;
		},
	};
	const ask = async (request: object) =>
		(await control(session as unknown as AgentSession, new AgentPauseGate(), { agentDir } as OpenSpec, {
			sessionId: "s1",
			agentHome: agentDir,
			generation: 1,
			...request,
		})) as {
			ok: boolean;
			error?: string;
			controls: {
				accounts: {
					list: { name: string; allowed: boolean; credits?: boolean }[];
					own: boolean;
					ownCredits: boolean;
				};
			};
		};
	const exclude = (excluded: unknown) => ask({ op: "accounts", excluded });
	const noCredits = (off: unknown) => ask({ op: "credits", off });
	// What each gateway account is, as the gateway says.
	setSources(settings, {
		sources: [{ name: "local" }],
		problems: new Map(),
		providers: new Map([
			["agentgw-main", { catalog: "anthropic" }],
			["agentgw-sly", { catalog: "anthropic" }],
			["agentgw-codex", { catalog: "openai-codex" }],
		]),
	});
	const startTurn = () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		turn.done = promise;
		turn.end = () => {
			turn.end = undefined;
			resolve();
		};
		return turn.end;
	};
	return { session, settings, entries, exclude, noCredits, startTurn, file: path.join(agentDir, "config.yml") };
}

const allowed = (answer: Awaited<ReturnType<Awaited<ReturnType<typeof chat>>["exclude"]>>) =>
	answer.controls.accounts.list.filter(account => account.allowed).map(account => account.name);

describe("the accounts a chat may use", () => {
	it("follow the profile until the chat has its own, which outlives sleep and never touches the profile", async () => {
		const { settings, entries, exclude, file } = await chat(
			"disabledProviders: [ollama, agentgw-codex]\n",
			on("main", opus),
		);
		const own = await exclude(["sly"]);
		expect(allowed(own)).toEqual(["main", "codex"]);
		expect(own.controls.accounts.own).toBe(true);
		// What the profile turns off besides accounts stays off.
		expect(cfgDisabledProviders.get(settings)).toContain("ollama");
		expect(await Bun.file(file).text()).toBe("disabledProviders: [ollama, agentgw-codex]\n");

		const woken = await chat("disabledProviders: [agentgw-codex]\n", on("main", opus));
		restoreAccounts(woken.settings, entries);
		expect(cfgDisabledProviders.get(woken.settings)).toEqual(["agentgw-sly"]);

		const back = await exclude(null);
		expect(allowed(back)).toEqual(["main", "sly"]);
		expect(back.controls.accounts.own).toBe(false);
		const followed = await chat("disabledProviders: [agentgw-codex]\n", on("main", opus));
		restoreAccounts(followed.settings, entries);
		expect(cfgDisabledProviders.get(followed.settings)).toEqual(["agentgw-codex"]);
	});

	it("apply to agents already running under the chat", async () => {
		const { settings, exclude } = await chat("{}\n", on("main", opus));
		const agent = createSubagentSettings(settings);
		await exclude(["codex"]);
		expect(cfgDisabledProviders.get(agent)).toEqual(["agentgw-codex"]);
	});

	it("move the chat to the same model on another account, else to the default model", async () => {
		const { session, exclude } = await chat(
			"modelRoles:\n  default: agentgw-main/claude-opus-5-6\n",
			on("sly", haiku),
		);
		await exclude(["sly"]);
		expect(session.model).toMatchObject({ provider: "agentgw-main", id: haiku.id });
		session.model = on("codex", { ...opus, id: "sol" });
		await exclude(["codex"]);
		expect(session.model).toMatchObject({ provider: "agentgw-main", id: opus.id });
	});

	it("let a running turn finish where it is before moving", async () => {
		const { session, exclude, startTurn } = await chat("{}\n", on("sly", opus));
		const endTurn = startTurn();
		expect((await exclude(["sly"])).ok).toBe(true);
		expect(session.model.provider).toBe("agentgw-sly");
		endTurn();
		await leaveExcludedAccount(session as unknown as AgentSession);
		expect(session.model.provider).toBe("agentgw-main");
	});

	it("move its agents while they run, and late ones as they appear, asking each once", async () => {
		const { session, exclude, startTurn } = await chat(
			"modelRoles:\n  default: agentgw-main/claude-opus-5-6\n",
			on("main", opus),
		);
		startTurn();
		const registry = new AgentRegistry();
		const asked: string[][] = [];
		const agent = (id: string, model: Model, refuses = false) => {
			const handle = {
				model,
				async applyAgentModelChange({ patterns }: AgentKindModelChange) {
					asked.push([id, ...patterns]);
					if (refuses) throw new Error("held to its exact model");
					handle.model = MODELS.find(m => `${m.provider}/${m.id}` === patterns[0])!;
				},
			};
			const attached = handle as unknown as AgentSessionHandle;
			registry.register({ id, displayName: id, kind: "sub", session: attached, status: "running" });
			return handle;
		};
		const stop = followAccounts(session as unknown as AgentSession, registry);
		const haikuOnSly = agent("haiku", on("sly", haiku));
		const elsewhere = agent("elsewhere", on("main", haiku));
		const held = agent("held", on("sly", opus), true);
		await exclude(["sly"]);
		expect(haikuOnSly.model).toMatchObject({ provider: "agentgw-main", id: haiku.id });
		expect(elsewhere.model.provider).toBe("agentgw-main");
		expect(held.model.provider).toBe("agentgw-sly");
		expect(asked.map(([id]) => id)).toEqual(["haiku", "held"]);

		registry.setActivity("held", "reading");
		expect(asked).toHaveLength(2);
		expect(agent("late", on("sly", opus)).model.provider).toBe("agentgw-main");

		// No other account has the model: the chat's default one.
		const sol = agent("sol", on("codex", { ...opus, id: "sol" }));
		await exclude(["codex"]);
		expect(sol.model).toMatchObject({ provider: "agentgw-main", id: opus.id });
		stop();
		await exclude(["main"]);
		expect(elsewhere.model.provider).toBe("agentgw-main");
	});

	it("refuse to leave a chat without any, and names it does not know", async () => {
		const { entries, exclude } = await chat("{}\n", on("main", opus));
		for (const bad of [["main", "sly", "codex"], ["nobody"], "sly", undefined]) {
			expect(await exclude(bad)).toMatchObject({ ok: false, error: "accounts_unavailable" });
		}
		expect(entries).toEqual([]);
	});

	it("reach the gateway with each request, so it does not fall back to an excluded one", async () => {
		const { settings, exclude } = await chat("{}\n", on("main", opus));
		const sent: SimpleStreamOptions[] = [];
		const stream = createSettingsAwareStreamFn(settings, ((_model, _context, options) => {
			sent.push(options!);
		}) as Parameters<typeof createSettingsAwareStreamFn>[1]);
		const context = { systemPrompt: [], messages: [] } as unknown as Parameters<typeof stream>[1];
		stream(on("main", opus), context, { headers: { a: "b" } });
		await exclude(["sly", "codex"]);
		stream(on("main", opus), context, { headers: { a: "b" } });
		stream(opus, context, {});
		expect(sent.map(options => options.headers)).toEqual([
			{ a: "b" },
			{ a: "b", "x-agentgw-exclude": "sly,codex" },
			undefined,
		]);
		// Another gateway hears of its own accounts only, by the names it has for them.
		cfgDisabledProviders.override(settings, ["agentgw-sly", "agentgw-home.max", "agentgw-office.sly", "openai"]);
		stream(on("home.main", opus), context, {});
		stream(on("main", opus), context, {});
		stream(on("cafe.main", opus), context, {});
		expect(sent.slice(-3).map(options => options.headers?.["x-agentgw-exclude"])).toEqual(["max", "sly", undefined]);
	});
});

describe("the credits a chat may spend", () => {
	const sol = () => on("codex", { ...opus, id: "sol" });
	const credits = (answer: Awaited<ReturnType<Awaited<ReturnType<typeof chat>>["noCredits"]>>) =>
		answer.controls.accounts.list.map(account => [account.name, account.credits]);

	it("follow the profile until the chat has its own choice, either way, which outlives sleep", async () => {
		const off = "noCreditsProviders: [agentgw-codex]\n";
		const { settings, entries, noCredits, exclude, file } = await chat(off, on("main", opus));
		expect(cfgNoCreditsProviders.get(settings)).toEqual(["agentgw-codex"]);
		const on_ = await noCredits([]);
		// Only a ChatGPT account has any to spend.
		expect(credits(on_)).toEqual([
			["main", undefined],
			["sly", undefined],
			["codex", true],
		]);
		expect(on_.controls.accounts).toMatchObject({ own: false, ownCredits: true });
		expect(await Bun.file(file).text()).toBe(off);
		// Beside the choice of accounts, not in place of it.
		expect((await exclude(["sly"])).controls.accounts).toMatchObject({ own: true, ownCredits: true });
		const woken = await chat(off, on("main", opus));
		restoreAccounts(woken.settings, entries);
		expect(cfgNoCreditsProviders.get(woken.settings)).toEqual([]);
		expect(cfgDisabledProviders.get(woken.settings)).toEqual(["agentgw-sly"]);

		const back = await noCredits(null);
		expect(credits(back)).toContainEqual(["codex", false]);
		expect(back.controls.accounts.ownCredits).toBe(false);
		const followed = await chat("{}\n", on("main", opus));
		restoreAccounts(followed.settings, entries);
		expect(cfgNoCreditsProviders.get(followed.settings)).toEqual([]);
		const refused = await followed.noCredits(["codex"]);
		expect(credits(refused)).toContainEqual(["codex", false]);
		expect(cfgNoCreditsProviders.get(createSubagentSettings(followed.settings))).toEqual(["agentgw-codex"]);
	});

	it("reach the gateway with each request", async () => {
		const { settings, noCredits } = await chat("{}\n", sol());
		const sent: SimpleStreamOptions[] = [];
		const stream = createSettingsAwareStreamFn(settings, ((_model, _context, options) => {
			sent.push(options!);
		}) as Parameters<typeof createSettingsAwareStreamFn>[1]);
		const context = { systemPrompt: [], messages: [] } as unknown as Parameters<typeof stream>[1];
		stream(sol(), context, {});
		await noCredits(["codex"]);
		stream(sol(), context, { headers: { a: "b" } });
		await noCredits([]);
		stream(sol(), context, {});
		expect(sent.map(options => options.headers)).toEqual([
			undefined,
			{ a: "b", "x-agentgw-no-credits": "codex" },
			undefined,
		]);
	});

	it("refuse accounts without any, and names they do not know", async () => {
		const { entries, noCredits } = await chat("{}\n", on("main", opus));
		for (const bad of [["main"], ["nobody"], "codex", undefined])
			expect(await noCredits(bad)).toMatchObject({ ok: false, error: "accounts_unavailable" });
		expect(entries).toEqual([]);
	});
});
