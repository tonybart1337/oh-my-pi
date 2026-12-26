/** Whole chats on a shared host of their own, against stand-ins for the relay, a model provider and the gateway. */
import { afterAll, beforeAll, expect, it } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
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
