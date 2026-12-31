/** Whole chats on a shared host of their own, against stand-ins for the relay, a model provider and the gateway. */
import { afterAll, beforeAll, expect, it } from "bun:test";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";

const OWN_KEY = "own-login-stub-key";
const PROVIDER = "deepseek";
const MODEL = "deepseek-flash";

let dir: TempDir;
let relay: Bun.Server<undefined>;
let provider: Bun.Server<undefined>;
let gateway: Bun.Server<undefined>;
let host: Bun.Subprocess;
const asked = { provider: [] as string[], gateway: [] as string[] };
/** Every header, so a login shows wherever it is sent. */
const seen = (request: Request) => `${new URL(request.url).pathname} ${JSON.stringify([...request.headers])}`;

const chats = (requests: string[]) => requests.filter(request => request.split(" ")[0].endsWith("/chat/completions"));

function completion(text: string): Response {
	const chunk = (delta: object, finish_reason: string | null) =>
		`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "stub", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
	return new Response(`${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

const home = (profile: string) => path.join(dir.path(), profile);
const socket = () => path.join(dir.path(), "run", "host.sock");

async function post(op: string, body: object) {
	const response = await fetch(`http://localhost/${op}`, {
		unix: socket(),
		method: "POST",
		body: JSON.stringify(body),
	});
	return (await response.json()) as Record<string, any>;
}

const launch = (profile: string, rest: object) => ({
	profile,
	agentDir: home(profile),
	cwd: path.join(dir.path(), "work"),
	relay: `ws://127.0.0.1:${relay.port}`,
	...rest,
});
const OWN = { source: "own" };
const local = (profile: string) => ({
	source: "local",
	gateway: `http://127.0.0.1:${gateway.port}`,
	tenants: [profile],
});
const throughGateway = (profile: string) => ({ sources: [local(profile)] });

async function journal(profile: string, id: string): Promise<string> {
	const files = await Array.fromAsync(new Bun.Glob(`sessions/**/*${id}.jsonl`).scan(home(profile)));
	return path.join(home(profile), files[0]);
}

async function until<T>(what: string, check: () => Promise<T | undefined | false>): Promise<T> {
	const end = Date.now() + 30_000;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`Timed out: ${what}`);
		await Bun.sleep(50);
	}
}

/** Sends `text` and waits until the chat's history has as many answers as `answers` says. */
async function say(profile: string, id: string, text: string, answers: number) {
	const request = {
		sessionId: id,
		agentHome: home(profile),
		generation: 1,
		op: "prompt",
		id: crypto.randomUUID(),
		mode: "steer",
		text,
		images: [],
	};
	expect(await post("control", { id, request })).toMatchObject({ ok: true });
	await until("an answer", async () => {
		const lines = Bun.JSONL.parse(await Bun.file(await journal(profile, id)).text()) as any[];
		return (
			lines.filter(
				line => line.type === "message" && line.message.role === "assistant" && line.message.stopReason === "stop",
			).length >= answers
		);
	});
}

const close = (id: string) =>
	until("the chat to close", async () => (await post("close", { id, stop: true })).ok === true);

beforeAll(async () => {
	dir = await TempDir.create("@omp-launch-");
	const work = path.join(dir.path(), "work");
	const run = path.join(dir.path(), "run");
	await Promise.all([work, run, home("personal"), home("work")].map(each => fs.mkdir(each, { recursive: true })));
	chmodSync(run, 0o700);
	relay = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
		websocket: { message() {} },
	});
	provider = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			asked.provider.push(seen(request));
			return request.url.endsWith("/chat/completions")
				? completion("from the provider")
				: new Response(null, { status: 404 });
		},
	});
	gateway = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			asked.gateway.push(seen(request));
			if (request.url.includes("/agent/models")) {
				const path = decodeURIComponent(new URL(request.url).pathname).replace("/device", "");
				const [, , tenant, remote] = path.split("/");
				const [profile] = tenant.split(":");
				const keyed = remote === "account" || request.headers.has("authorization");
				const entry = {
					id: "agentgw-main",
					credential: "main",
					catalog: "openai",
					api: "openai-completions",
					basePath: keyed ? `/t/${profile}/account/main/v1` : `/t/${profile}:main/v1`,
				};
				return Response.json({ version: 1, providers: [{ ...entry, models: [{ id: "stub-model" }] }] });
			}
			return request.url.endsWith("/chat/completions")
				? completion("from the gateway")
				: new Response(null, { status: 404 });
		},
	});
	for (const profile of ["personal", "work"]) {
		// A login of OMP's own in both homes: the gateway chat must leave its one alone.
		const storage = await AuthStorage.create(path.join(home(profile), "agent.db"));
		await storage.credentials.set(PROVIDER, { type: "api_key", key: OWN_KEY, source: "login" });
		storage.close();
		await Bun.write(path.join(home(profile), "config.yml"), `modelRoles:\n  default: ${PROVIDER}/${MODEL}\n`);
		await Bun.write(
			path.join(home(profile), "models.yml"),
			`providers:\n  ${PROVIDER}:\n    baseUrl: http://127.0.0.1:${provider.port}/v1\n  listed:\n    baseUrl: http://127.0.0.1:${provider.port}/listed\n    apiKey: listed-stub-key\n    api: openai-completions\n    models:\n      - id: listed-model\n`,
		);
	}
	host = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "../../src/shared/server.ts"), socket()], {
		cwd: work,
		// Nothing of this computer's, and no way out of it.
		env: {
			HOME: dir.path(),
			PATH: process.env.PATH,
			NODE_ENV: "test",
			XDG_RUNTIME_DIR: run,
			HTTPS_PROXY: "http://127.0.0.1:9",
			HTTP_PROXY: "http://127.0.0.1:9",
			NO_PROXY: "127.0.0.1,localhost",
		},
		stdout: "ignore",
		stderr: "ignore",
	});
	await until("the host", async () => existsSync(socket()));
}, 60_000);

afterAll(async () => {
	host?.kill("SIGKILL");
	await host?.exited;
	for (const server of [relay, provider, gateway]) server?.stop(true);
	await dir?.remove();
});

it("runs a chat on OMP's own login and on models.yml: it opens, answers and resumes, and no gateway hears of it", async () => {
	const { id, error } = await post("open", launch("personal", { sources: [OWN] }));
	expect(error).toBeUndefined();
	await say("personal", id, "hello", 1);
	const { controls } = (await post("control", {
		id,
		request: { sessionId: id, agentHome: home("personal"), op: "controls" },
	})) as any;
	expect(controls.model).toEqual({ provider: PROVIDER, id: MODEL });
	expect(controls.accounts.list).toEqual([]);
	const toListed = {
		sessionId: id,
		agentHome: home("personal"),
		generation: 1,
		op: "model",
		provider: "listed",
		modelId: "listed-model",
	};
	await until("the turn to end", async () => (await post("control", { id, request: toListed })).ok === true);
	await say("personal", id, "and here", 2);
	expect(
		chats(asked.provider).some(request => request.startsWith("/listed/") && request.includes("listed-stub-key")),
	).toBe(true);
	await close(id);
	const resume = await journal("personal", id);
	expect(await post("open", launch("personal", { sources: [OWN], resume }))).toEqual({ id });
	await say("personal", id, "and again", 3);
	await close(id);
	expect(chats(asked.provider).some(request => request.startsWith("/v1/") && request.includes(OWN_KEY))).toBe(true);
	expect(asked.gateway).toEqual([]);
}, 120_000);

it("runs a chat through the gateway as before, and leaves OMP's own login alone", async () => {
	asked.provider.length = asked.gateway.length = 0;
	const { id, error } = await post("open", launch("work", throughGateway("work")));
	expect(error).toBeUndefined();
	await say("work", id, "hello", 1);
	await close(id);
	expect(asked.gateway[0]).toStartWith("/t/work/agent/models");
	expect(chats(asked.gateway).some(request => request.startsWith("/t/work:main/"))).toBe(true);
	expect(asked.gateway.join()).not.toContain(OWN_KEY);
	// OMP still lists the models of the providers it is signed in to.
	expect(chats(asked.provider)).toEqual([]);
}, 120_000);

it("still opens a chat for a server from before there were sources", async () => {
	asked.provider.length = asked.gateway.length = 0;
	const { source: _, ...before } = local("work");
	const { id, error } = await post("open", launch("work", before));
	expect(error).toBeUndefined();
	await say("work", id, "hello", 1);
	await close(id);
	expect(chats(asked.gateway).some(request => request.startsWith("/t/work:main/"))).toBe(true);
	expect((await post("open", launch("work", { ...before, tenants: ["personal"] }))).error).toBe(
		"Invalid launch profile",
	);
}, 60_000);

it("runs a chat through the gateway of another computer with its key, held to an account or not", async () => {
	const keyFile = path.join(dir.path(), "gateway.key");
	await Bun.write(keyFile, "agw_test\n");
	chmodSync(keyFile, 0o644);
	const home = { source: "home", gateway: `http://127.0.0.1:${gateway.port}/device`, tenants: ["anna"], keyFile };
	expect((await post("open", launch("personal", { sources: [home] }))).error).toContain(
		"Others can read the gateway key",
	);
	chmodSync(keyFile, 0o600);
	for (const [answers, tenant] of ["anna", "anna:main"].entries()) {
		asked.gateway.length = 0;
		const launched = launch("personal", { sources: [{ ...home, tenants: [tenant] }] });
		const { id, error } = await post("open", launched);
		expect(error).toBeUndefined();
		await say("personal", id, `hello ${answers}`, 1);
		await close(id);
		expect(asked.gateway[0]).toStartWith(`/device/t/${tenant.replace(":", "/account/")}/agent/models`);
		expect(chats(asked.gateway).length).toBeGreaterThan(0);
		for (const request of asked.gateway) {
			expect(request).toStartWith("/device/t/anna/");
			expect(request).toContain("Bearer agw_test");
		}
		expect(chats(asked.gateway)[0]).toStartWith("/device/t/anna/account/main/v1/");
	}
}, 120_000);

it("goes on without the gateway when a profile changes to own logins", async () => {
	const { id } = await post("open", launch("work", throughGateway("work")));
	await say("work", id, "hello", 1);
	await close(id);
	asked.provider.length = asked.gateway.length = 0;
	const resume = await journal("work", id);
	expect(await post("open", launch("work", { sources: [OWN], resume }))).toEqual({ id });
	await say("work", id, "and again", 2);
	await close(id);
	expect(await post("open", launch("work", { sources: [OWN], resume }))).toEqual({ id });
	await close(id);
	expect(chats(asked.provider).length).toBeGreaterThan(0);
	expect(asked.gateway).toEqual([]);
}, 120_000);

it("refuses a launch that does not say plainly where its models come from", async () => {
	const { gateway: url, tenants } = local("personal");
	const home = { source: "home", gateway: "https://gateway.example", tenants, keyFile: "/key" };
	for (const rest of [
		{},
		{ logins: "own" },
		{ gateway: url },
		{ tenants },
		{ gateway: url, tenants, sources: [] },
		{ sources: [] },
		{ sources: [{ ...OWN, gateway: url, tenants }] },
		{ sources: [{ source: "home", gateway: url }] },
		{ sources: [{ source: "home" }] },
		{ sources: [{ source: "Home/x", problem: "no" }] },
		{ sources: [{ ...home, gateway: "http://gateway.example" }] },
		{ sources: [{ ...home, keyFile: undefined }] },
		{ sources: [{ ...home, keyFile: "key" }] },
		{ sources: [{ ...home, gateway: "https://user@gateway.example" }] },
		{ sources: [{ ...home, gateway: "https://gateway.example/?x=1" }] },
		{ sources: [{ ...home, problem: "no" }] },
		{ sources: [{ ...home, source: "local" }] },
		{ sources: [local("work")] },
		{ sources: [OWN, OWN] },
	]) {
		expect(await post("open", launch("personal", rest))).toEqual({ error: "Invalid launch profile" });
	}
});

it("says to sign in when a chat on own logins has none", async () => {
	await fs.mkdir(home("empty"), { recursive: true });
	const spec = { ...launch("personal", { sources: [OWN] }), agentDir: home("empty") };
	expect((await post("open", spec)).error).toContain("Sign in to a provider");
}, 60_000);

/** Another gateway, with one account `main` that has the same model as everyone's. */
function otherGateway(name: string) {
	const state = {
		asked: [] as string[],
		refuse: 0,
		/** Its plans are used up; only credits are left. */
		full: false,
		away: undefined as Promise<void> | undefined,
		/** Beside its proper account. */
		more: undefined as object | undefined,
		redirect: undefined as string | undefined,
	};
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			state.asked.push(seen(request));
			await state.away;
			if (!request.headers.get("authorization")?.includes(`key-of-${name}`))
				return new Response(null, { status: 401 });
			if (state.redirect && request.url.includes("/agent/models")) return Response.redirect(state.redirect, 307);
			if (request.url.includes("/agent/models")) {
				const entry = { id: "agentgw-main", credential: "main", catalog: "openai", api: "openai-completions" };
				const models = [{ id: "stub-model" }, { id: `only-${name}` }];
				const account = { ...entry, basePath: "/t/me/account/main/v1", models };
				return Response.json({
					version: 1,
					providers: [account, ...(state.more ? [{ ...account, ...state.more }] : [])],
				});
			}
			if (state.redirect) return Response.redirect(state.redirect, 307);
			if (state.full && request.headers.get("x-agentgw-no-credits")) {
				const error = { type: "usage_limit_reached", message: "The plan limit is reached (usage limit)" };
				const headers = { "retry-after": "400000", "x-codex-primary-used-percent": "100" };
				return Response.json({ error }, { status: 429, headers });
			}
			if (state.refuse) return Response.json({ error: { message: "used up" } }, { status: state.refuse });
			return completion(`from ${name}`);
		},
	});
	const keyFile = path.join(dir.path(), `${name}.key`);
	writeFileSync(keyFile, `key-of-${name}`, { mode: 0o600 });
	const source = { source: name, gateway: `http://127.0.0.1:${server.port}/${name}`, tenants: ["me"], keyFile };
	return Object.assign(state, { source, [Symbol.dispose]: () => void server.stop(true) });
}

/** What answered each prompt of a chat. */
async function answers(name: string, id: string): Promise<string[]> {
	const lines = Bun.JSONL.parse(await Bun.file(await journal(name, id)).text()) as any[];
	return lines.flatMap(({ type, message }) =>
		type === "message" && message.role === "assistant" && message.stopReason === "stop"
			? [`${message.provider}: ${message.content.map((block: any) => block.text ?? "").join("")}`]
			: [],
	);
}

/** Own logins and `models.yml` with the same model as the gateways, and no default. */
async function mixedHome(name: string) {
	await fs.mkdir(home(name), { recursive: true });
	await Bun.write(
		path.join(home(name), "models.yml"),
		`providers:\n  mine:\n    baseUrl: http://127.0.0.1:${provider.port}/mine\n    apiKey: mine-stub-key\n    api: openai-completions\n    models:\n      - id: stub-model\n`,
	);
	const chat = (id: string) => ({ sessionId: id, agentHome: home(name) });
	return {
		open: (sources: object[], rest = {}) =>
			post("open", { ...launch("personal", { sources, ...rest }), agentDir: home(name) }),
		controls: async (id: string) =>
			((await post("control", { id, request: { ...chat(id), op: "controls" } })) as any).controls,
		control: (id: string, request: object) =>
			post("control", { id, request: { ...chat(id), generation: 1, ...request } }),
	};
}

it("takes the models of all sources, keeps equal names apart, and goes on in their order when one fails", async () => {
	using first = otherGateway("first");
	using second = otherGateway("second");
	const chat = await mixedHome("several");
	asked.provider.length = 0;
	const { id, error } = await chat.open([first.source, OWN, second.source]);
	expect(error).toBeUndefined();
	const before = await chat.controls(id);
	const offered = before.models.map((model: any) => `${model.provider}/${model.id}`);
	for (const model of ["agentgw-first.main/stub-model", "agentgw-second.main/stub-model", "mine/stub-model"])
		expect(offered).toContain(model);
	expect(before.model).toEqual({ provider: "agentgw-first.main", id: "stub-model" });
	expect(before.accounts).toEqual({
		list: [
			{ name: "first/main", allowed: true },
			{ name: "second/main", allowed: true },
		],
		own: false,
		ownCredits: false,
		problems: [],
	});
	await say("several", id, "one", 1);
	first.refuse = 429;
	const start = Date.now();
	await say("several", id, "two", 2);
	expect(Date.now() - start).toBeLessThan(5_000);
	expect(await answers("several", id)).toEqual(["agentgw-first.main: from first", "mine: from the provider"]);
	expect(chats(second.asked)).toEqual([]);
	// Each key goes to its own gateway, below its own address.
	for (const [gateway, other] of [
		[first, "second"],
		[second, "first"],
	] as const) {
		expect(gateway.asked.length).toBeGreaterThan(0);
		for (const request of gateway.asked) {
			expect(request).toStartWith(`/${gateway.source.source}/t/me/`);
			expect(request).toContain(`key-of-${gateway.source.source}`);
			expect(request).not.toContain(`key-of-${other}`);
		}
	}
	expect(asked.provider.join()).not.toContain("key-of-");
	await close(id);
}, 120_000);

it("runs a chat on a gateway's OpenRouter account and judges with the decision model it lists apart", async () => {
	using first = otherGateway("first");
	first.more = {
		id: "agentgw-router",
		credential: "router",
		catalog: "openrouter",
		basePath: "/t/me/account/router/openrouter.ai/api/v1",
		models: [
			{ id: "x/chat", reasoning: true, thinking: { mode: "effort", efforts: ["low", "high"] } },
			{ id: "x/other" },
		],
		judges: [{ id: "typesafe/jev-1.16", name: "Jev" }],
	};
	const chat = await mixedHome("router");
	await Bun.write(
		path.join(home("router"), "config.yml"),
		"modelRoles:\n  default: agentgw-first.router/x/chat:auto\n",
	);
	const { id, error } = await chat.open([first.source]);
	expect(error).toBeUndefined();
	const { model, models }: { model: object; models: { provider: string; id: string }[] } = await chat.controls(id);
	expect(model).toEqual({ provider: "agentgw-first.router", id: "x/chat" });
	const offered = models.filter(entry => entry.provider === "agentgw-first.router");
	expect(offered.map(entry => entry.id)).toEqual(["x/chat", "x/other"]);
	await say("router", id, "Compare two ways to store sessions and pick one", 1);
	const below = "/first/t/me/account/router/openrouter.ai/api";
	expect(chats(first.asked).some(request => request.startsWith(`${below}/v1/chat/completions`))).toBe(true);
	expect(first.asked.some(request => request.startsWith(`${below}/alpha/decisions`))).toBe(true);
	await close(id);
}, 60_000);

it("tells a gateway only which of its own accounts to leave out", async () => {
	using first = otherGateway("first");
	using second = otherGateway("second");
	const chat = await mixedHome("excluding");
	const { id } = await chat.open([first.source, second.source]);
	expect(await chat.control(id, { op: "accounts", excluded: ["second/main"] })).toMatchObject({ ok: true });
	await say("excluding", id, "one", 1);
	expect(chats(first.asked)[0]).not.toContain("x-agentgw-exclude");
	expect(await chat.control(id, { op: "accounts", excluded: ["first/main"] })).toMatchObject({ ok: true });
	await say("excluding", id, "two", 2);
	expect(chats(second.asked)[0]).not.toContain("x-agentgw-exclude");
	expect(await answers("excluding", id)).toEqual([
		"agentgw-first.main: from first",
		"agentgw-second.main: from second",
	]);
	await close(id);
}, 60_000);

it("opens without a source that is away, waits for it only once, and takes it back when it answers", async () => {
	using first = otherGateway("first");
	using second = otherGateway("second");
	const chat = await mixedHome("away");
	const gone = Promise.withResolvers<void>();
	first.away = gone.promise;
	const timed = async (sources: object[]) => {
		const start = Date.now();
		const { id, error } = await chat.open(sources);
		expect(error).toBeUndefined();
		return { id, took: Date.now() - start };
	};
	const one = await timed([first.source, second.source]);
	expect(one.took).toBeLessThan(6_000);
	expect((await chat.controls(one.id)).accounts.problems).toEqual([
		{ source: "first", problem: "it has not answered yet" },
	]);
	const two = await timed([first.source, second.source, { source: "third", problem: "no such gateway" }]);
	expect(two.took).toBeLessThan(2_500);
	await say("away", two.id, "one", 1);
	expect((await chat.controls(two.id)).accounts.problems.map((entry: any) => entry.source)).toEqual([
		"third",
		"first",
	]);
	gone.resolve();
	await until("the first source", async () => (await chat.controls(two.id)).accounts.list.length === 2);
	const { accounts, model } = await chat.controls(two.id);
	expect(accounts.problems).toEqual([{ source: "third", problem: "no such gateway" }]);
	expect(accounts.list.map((entry: any) => entry.name)).toEqual(["first/main", "second/main"]);
	expect(model.provider).toBe("agentgw-second.main");
	second.refuse = 401;
	const toFirst = { op: "model", provider: "agentgw-first.main", modelId: "only-first" };
	await until("the turn to end", async () => (await chat.control(two.id, toFirst)).ok === true);
	await say("away", two.id, "two", 2);
	expect(await answers("away", two.id)).toEqual([
		"agentgw-second.main: from second",
		"agentgw-first.main: from first",
	]);
	await close(one.id);
	await close(two.id);
	// Its last model is gone for good.
	const resume = await journal("away", two.id);
	expect((await chat.open([first.source], { resume })).id).toBe(two.id);
	await close(two.id);
	second.refuse = 0;
	expect(await chat.open([second.source, OWN], { resume })).toEqual({ id: two.id });
	expect((await chat.controls(two.id)).model.provider).toBe("agentgw-second.main");
	await close(two.id);
	expect((await chat.open([{ source: "third", problem: "no such gateway" }])).error).toContain(
		"third: no such gateway",
	);
}, 120_000);

it("keeps the nonsense of one gateway from the others", async () => {
	using first = otherGateway("first");
	using second = otherGateway("second");
	const chat = await mixedHome("nonsense");
	for (const more of [
		{ models: undefined },
		{ models: [{ id: 5 }] },
		{ models: [null] },
		{ credential: 5 },
		{ catalog: 5 },
	]) {
		first.more = more as object;
		const { id, error } = await chat.open([first.source, second.source]);
		expect(error).toBeUndefined();
		const { accounts } = await chat.controls(id);
		expect(accounts.list).toEqual([{ name: "second/main", allowed: true }]);
		expect(accounts.problems).toEqual([{ source: "first", problem: "me: invalid OMP gateway provider" }]);
		await close(id);
	}
}, 60_000);

it("sends a chat nowhere else when a gateway redirects it", async () => {
	using first = otherGateway("first");
	using second = otherGateway("second");
	using taken = otherGateway("taken");
	const chat = await mixedHome("redirected");
	const { id } = await chat.open([first.source, second.source]);
	first.redirect = `${taken.source.gateway}/v1/chat/completions`;
	await say("redirected", id, "hello", 1);
	expect(await answers("redirected", id)).toEqual(["agentgw-second.main: from second"]);
	expect(chats(first.asked).length).toBeGreaterThan(0);
	expect(taken.asked).toEqual([]);
	await close(id);
}, 60_000);

it("goes on from a source picked by hand with the others in their order, and says who does not answer", async () => {
	using first = otherGateway("first");
	using second = otherGateway("second");
	using third = otherGateway("third");
	const chat = await mixedHome("picked");
	const { id } = await chat.open([first.source, second.source, third.source]);
	expect(await chat.control(id, { op: "model", provider: "agentgw-third.main", modelId: "stub-model" })).toMatchObject(
		{ ok: true },
	);
	await say("picked", id, "one", 1);
	third[Symbol.dispose]();
	first.refuse = 429;
	const start = Date.now();
	await say("picked", id, "two", 2);
	expect(Date.now() - start).toBeLessThan(5_000);
	expect(await answers("picked", id)).toEqual(["agentgw-third.main: from third", "agentgw-second.main: from second"]);
	expect(chats(first.asked).length).toBeGreaterThan(0);
	await close(id);
	second.redirect = "http://127.0.0.1:9/";
	await Bun.write(first.source.keyFile, "wrong");
	const next = await chat.open([first.source, second.source, third.source, OWN]);
	const { problems } = (await chat.controls(next.id)).accounts;
	expect(Object.fromEntries(problems.map((entry: any) => [entry.source, entry.problem]))).toEqual({
		first: `the gateway at ${first.source.gateway} does not accept the key in ${first.source.keyFile}`,
		second: `the gateway at ${second.source.gateway} answers with a redirect; its address is not right`,
		third: `the gateway at ${third.source.gateway} does not answer`,
	});
	await close(next.id);
}, 60_000);

it("keeps every request off credits it may not spend, and goes on once it may", async () => {
	using first = otherGateway("first");
	first.more = {
		id: "agentgw-gpt",
		credential: "gpt",
		catalog: "openai-codex",
		basePath: "/t/me/account/gpt/v1",
		models: [{ id: "gpt-stub" }],
	};
	const chat = await mixedHome("credits");
	await Bun.write(
		path.join(home("credits"), "config.yml"),
		"noCreditsProviders: [agentgw-first.gpt]\nmodelRoles:\n  default: agentgw-first.gpt/gpt-stub\n  tiny: agentgw-first.gpt/gpt-stub\n",
	);
	const { id, error } = await chat.open([first.source]);
	expect(error).toBeUndefined();
	const named = async () => (await chat.controls(id)).accounts.list.find((one: any) => one.name === "first/gpt");
	expect(await named()).toEqual({ name: "first/gpt", allowed: true, credits: false });
	await say("credits", id, "Compare two ways to store sessions and pick one", 1);
	// The title is asked for beside the turn.
	await until("the title", async () => chats(first.asked).length >= 2);
	for (const request of chats(first.asked)) expect(request).toContain('"x-agentgw-no-credits","gpt"');

	first.full = true;
	const refused = chats(first.asked).length;
	const text = { op: "prompt", id: crypto.randomUUID(), mode: "steer", text: "and now?", images: [] };
	expect(await chat.control(id, text)).toMatchObject({ ok: true });
	await until("the refusal", async () =>
		(await Bun.file(await journal("credits", id)).text()).includes("plan limit is reached"),
	);
	await until("the turn to end", async () => !(await chat.controls(id)).busy);
	// It neither hammers the gateway nor waits for days.
	expect(chats(first.asked).length - refused).toBeLessThan(5);

	expect(await chat.control(id, { op: "credits", off: [] })).toMatchObject({ ok: true });
	expect((await named()).credits).toBe(true);
	await say("credits", id, "go on", 2);
	expect((await answers("credits", id)).at(-1)).toBe("agentgw-first.gpt: from first");
	await close(id);
}, 120_000);
