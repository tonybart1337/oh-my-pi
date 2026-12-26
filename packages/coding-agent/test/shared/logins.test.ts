import { afterEach, beforeEach, expect, it } from "bun:test";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type LoginPrompt, logins, removeLogin, signIn } from "../../src/shared/logins";

const ID = "stub-login";
const PROVIDER = { id: ID, name: "Stub", available: true };
const DAY = 86_400_000;
const NONE = new Set<string>();

let dir: TempDir;
let storage: AuthStorage;
let store: SqliteAuthCredentialStore;
beforeEach(async () => {
	dir = await TempDir.create("@omp-logins-");
	storage = await AuthStorage.create(path.join(dir.path(), "agent.db"));
	store = await SqliteAuthCredentialStore.open(path.join(dir.path(), "agent.db"));
});
afterEach(async () => {
	unregisterOAuthProvider(ID);
	storage.close();
	store.close();
	await dir.remove();
});

const grant = (email: string) => ({
	access: `access-${email}`,
	refresh: `refresh-${email}`,
	expires: Date.now() + 3_600_000,
	email,
});

/** Signs in through `flow`, giving `answers` in turn. */
async function run(
	flow: (callbacks: OAuthLoginCallbacks) => Promise<ReturnType<typeof grant> | string>,
	answers: string[] = [],
) {
	registerOAuthProvider({ id: ID, name: "Stub", login: flow });
	const prompts: LoginPrompt[] = [];
	const answer = async () => answers.shift() ?? Promise.withResolvers<string>().promise;
	const login = await signIn(storage, PROVIDER, prompt => prompts.push(prompt), answer, new AbortController().signal);
	return { login, prompts };
}

it("asks for a pasted address again until it is one, and lists the login without its tokens", async () => {
	const url = `https://login.example/?redirect_uri=${encodeURIComponent("http://localhost:54545/callback")}`;
	const { login, prompts } = await run(
		async callbacks => {
			callbacks.onAuth({ url });
			while ((await callbacks.onManualCodeInput!()) !== "good");
			return grant("a@example.test");
		},
		["bad", "good"],
	);
	expect(prompts).toEqual([
		{ kind: "code", url, pasteAddress: true, retry: false },
		{ kind: "code", url, pasteAddress: true, retry: true },
	]);
	const listed = await logins(storage, NONE);
	expect(listed).toEqual([login!]);
	expect(listed[0]).toMatchObject({ provider: ID, apiKey: false, email: "a@example.test", problem: null });
	expect(JSON.stringify(listed)).not.toMatch(/access-|refresh-/);
});

it("shows a device code, a page to wait for, and questions as what they are", async () => {
	const url = "https://login.example/device";
	const device = await run(async callbacks => {
		callbacks.onAuth({ url, instructions: "Enter code: ABCD-1234" });
		await Bun.sleep(5);
		return grant("b@example.test");
	});
	expect(device.prompts).toEqual([{ kind: "device", url, code: "ABCD-1234" }]);
	const page = await run(async callbacks => {
		callbacks.onAuth({ url });
		await Bun.sleep(5);
		return grant("c@example.test");
	});
	expect(page.prompts).toEqual([{ kind: "wait", url }]);
	const key = await run(
		async callbacks => {
			callbacks.onAuth({ url, instructions: "Copy your key" });
			return callbacks.onPrompt({ message: "Paste your key", placeholder: "sk-" });
		},
		["sk-stub-key"],
	);
	expect(key.prompts).toEqual([{ kind: "ask", url, message: "Paste your key", placeholder: "sk-", secret: false }]);
	expect(key.login).toMatchObject({ apiKey: true, email: null });
	expect(JSON.stringify(await logins(storage, NONE))).not.toContain("sk-stub-key");
});

it("renews a login in place, and removes one", async () => {
	const first = await run(async () => grant("a@example.test"));
	const other = await run(async () => grant("b@example.test"));
	const again = await run(async () => grant("a@example.test"));
	expect(again.login!.id).toBe(first.login!.id);
	expect(await removeLogin(storage, store, first.login!.id)).toBe(true);
	expect((await logins(storage, NONE)).map(login => login.id)).toEqual([other.login!.id]);
	expect(await removeLogin(storage, store, 999)).toBe(false);
});

it("keeps a login OMP signed out on the list until it is removed", async () => {
	const { login } = await run(async () => grant("a@example.test"));
	await storage.credentials.disable(login!.id, "oauth refresh failed: invalid_grant");
	expect(await logins(storage, NONE)).toMatchObject([
		{ id: login!.id, email: "a@example.test", problem: expect.any(String) },
	]);
	expect(await removeLogin(storage, store, login!.id)).toBe(true);
	expect(await logins(storage, new Set(store.listCacheKeys("shared-login-dismissed:")))).toEqual([]);
});

it("knows when an Anthropic login ends, and leaves out logins that are not a provider's", async () => {
	const authorizedAt = Date.now() - 10 * DAY;
	const row = { type: "oauth" as const, ...grant("a@example.test") };
	await storage.credentials.set("anthropic", { ...row, authorizedAt });
	await storage.credentials.set("mcp_oauth:server", row);
	expect(await logins(storage, NONE)).toMatchObject([{ provider: "anthropic", reloginAt: authorizedAt + 30 * DAY }]);
});
