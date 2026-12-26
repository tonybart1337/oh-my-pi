/**
 * OMP's own logins, for agents.home, which runs this beside the shared host with the profile's agent
 * home in `PI_CODING_AGENT_DIR`: `list`, `remove <id>`, `add <provider>` or `renew <id>`.
 *
 * It answers with one JSON object per line. While a login runs, the user's answers come in the same
 * way, as one JSON string per line; the end of the input gives the login up.
 */
import * as fs from "node:fs";
import { getOAuthProviders, isLoginListed, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import type { AuthStorage, OAuthAuthInfo, OAuthProviderInfo, StoredAuthCredential } from "@oh-my-pi/pi-ai";
import { LoginCancelledError } from "@oh-my-pi/pi-ai/error";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { getAgentDbPath, getAgentDir, logger } from "@oh-my-pi/pi-utils";
import { actionableDisables } from "../cli/usage-cli";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { discoverAuthStorage } from "../sdk";
import { collectStoredAccounts } from "../slash-commands/helpers/usage-accounts";

/** A login nobody finishes ends after this. */
const LOGIN_MS = 15 * 60_000;
const DISMISSED = "shared-login-dismissed:";
/** Dismissals outlast every login they are about. */
const DISMISSED_S = 10 * 365 * 86_400;

export interface Login {
	id: number;
	provider: string;
	apiKey: boolean;
	email: string | null;
	org: string | null;
	/** Epoch ms by which a new sign-in is due, where the provider sets such a date. */
	reloginAt: number | null;
	/** Why OMP signed it out by itself, if it did. */
	problem: string | null;
}

/** What the user does next. `wait` ends by itself, after something to do at `url` if there is one. */
export type LoginPrompt =
	| { kind: "code"; url: string; pasteAddress: boolean; retry: boolean }
	| { kind: "device"; url: string; code: string }
	| { kind: "ask"; url: string | null; message: string; placeholder: string | null; secret: boolean }
	| { kind: "wait"; url: string | null };

function relogin({ provider, credential }: StoredAuthCredential): number | null {
	if (credential.type !== "oauth") return null;
	const { refreshExpires, authorizedAt, expires } = credential;
	const grantTtlMs = authPolicyFor(provider)?.grantTtlMs;
	const end = refreshExpires ?? (authorizedAt && grantTtlMs ? authorizedAt + grantTtlMs : undefined);
	// A long-lived access token works on after its grant has ended.
	return end === undefined ? null : Math.max(end, expires);
}

function describe(row: StoredAuthCredential): Login {
	const { id, provider, credential } = row;
	const oauth = credential.type === "oauth" ? credential : undefined;
	return {
		id,
		provider,
		apiKey: !oauth,
		email: oauth?.email ?? oauth?.accountId ?? null,
		org: oauth?.orgName ?? null,
		reloginAt: relogin(row),
		problem: null,
	};
}

/** The sign-ins OMP offers, as `/login` lists them. */
export function offered(storage: AuthStorage): OAuthProviderInfo[] {
	return getOAuthProviders().filter(provider => provider.available && isLoginListed(provider, storage.credentials));
}

/** Logins OMP gave up on, except those the user removed. */
async function signedOut(storage: AuthStorage, dismissed: ReadonlySet<string>) {
	const all = actionableDisables(await storage.credentials.listDisabled(), collectStoredAccounts(storage));
	return all.filter(({ id }) => !dismissed.has(DISMISSED + id));
}

/** Every login a user can sign in to again; keys of MCP servers and the like are not the panel's. */
export async function logins(storage: AuthStorage, dismissed: ReadonlySet<string>): Promise<Login[]> {
	const known = new Set(getOAuthProviders().map(provider => provider.storeCredentialsAs ?? provider.id));
	const lost = (await signedOut(storage, dismissed)).map(({ id, provider, email, accountId, orgName }) => ({
		id,
		provider,
		apiKey: false,
		email: email ?? accountId ?? null,
		org: orgName ?? null,
		reloginAt: null,
		problem: "The provider no longer accepts this login.",
	}));
	return [...storage.credentials.list().map(describe), ...lost].filter(({ provider }) => known.has(provider));
}

/** Removes a login; one OMP signed out itself is only no longer listed. */
export async function removeLogin(
	storage: AuthStorage,
	store: SqliteAuthCredentialStore,
	id: number,
): Promise<boolean> {
	const row = storage.credentials.list().find(row => row.id === id);
	if (row) {
		const { removed, signOutError } = await storage.oauth.signOut(row.provider, id);
		if (signOutError)
			logger.warn("The provider did not end a removed login", { provider: row.provider, signOutError });
		return removed;
	}
	if (!(await storage.credentials.listDisabled()).some(row => row.id === id)) return false;
	store.setCache(DISMISSED + id, "1", Math.floor(Date.now() / 1000) + DISMISSED_S);
	return true;
}

function waiting({ url, instructions }: OAuthAuthInfo): LoginPrompt {
	const code = /\bcode:\s*(\S+)/i.exec(instructions ?? "")?.[1];
	return code ? { kind: "device", url, code } : { kind: "wait", url };
}

/** Whether the sign-in ends at an address of this computer, which another one's browser cannot open. */
function returnsHere(url: string): boolean {
	const back = URL.parse(new URL(url).searchParams.get("redirect_uri") ?? "");
	return !!back && ["localhost", "127.0.0.1", "[::1]"].includes(back.hostname);
}

/** Runs one of OMP's sign-ins and returns the login it stored, if any. */
export async function signIn(
	storage: AuthStorage,
	provider: OAuthProviderInfo,
	prompt: (prompt: LoginPrompt) => void,
	answer: (signal: AbortSignal) => Promise<string>,
	signal: AbortSignal,
): Promise<Login | undefined> {
	let url: string | null = null;
	let retry = false;
	// Whether a page is to be waited for or to be pasted from shows only in what the flow asks next.
	let told: NodeJS.Timeout | undefined;
	const ask = (next: LoginPrompt, until = signal) => {
		clearTimeout(told);
		prompt(next);
		return answer(until);
	};
	const identity = await storage.oauth
		.login(provider.id, {
			signal,
			onAuth(info) {
				url = info.url;
				told = setTimeout(() => prompt(waiting(info)), 0);
			},
			onPrompt: ({ message, placeholder, secret }) =>
				ask({ kind: "ask", url, message, placeholder: placeholder ?? null, secret: secret ?? false }),
			onManualCodeInput(until) {
				if (!url) throw new Error("The sign-in has no page to open");
				const next: LoginPrompt = { kind: "code", url, pasteAddress: returnsHere(url), retry };
				retry = true;
				return ask(next, until);
			},
		})
		.finally(() => clearTimeout(told));
	if (!identity) return undefined;
	const row = storage.credentials
		.list(provider.storeCredentialsAs ?? provider.id)
		.findLast(({ credential }) =>
			credential.type === "oauth"
				? credential.email === identity.email &&
					credential.accountId === identity.accountId &&
					credential.orgId === identity.orgId
				: identity.type === "api_key",
		);
	return row && describe(row);
}

/** The answers on stdin. One that nothing asked for is dropped: it was for a step that is over. */
function answersFromStdin(ended: () => void) {
	let waiter: ((line: string) => void) | undefined;
	void (async () => {
		for await (const line of console) {
			const next = waiter;
			waiter = undefined;
			next?.(JSON.parse(line) as string);
		}
	})().finally(ended);
	return (signal: AbortSignal): Promise<string> => {
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		waiter = resolve;
		signal.addEventListener("abort", () => reject(new LoginCancelledError()), { once: true });
		return promise;
	};
}

function say(message: object): void {
	fs.writeSync(1, `${JSON.stringify(message)}\n`);
}

async function run(action: string | undefined, argument: string | undefined): Promise<void> {
	const settings = await Settings.init({ cwd: getAgentDir() });
	const storage = await discoverAuthStorage(getAgentDir(), { settings });
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
	const dismissed = new Set(store.listCacheKeys(DISMISSED));
	const id = Number(argument);
	if (action === "list") {
		const providers = offered(storage).map(({ id, name }) => ({ id, name }));
		return say({ event: "list", logins: await logins(storage, dismissed), providers });
	}
	if (action === "remove") return say({ event: "removed", removed: await removeLogin(storage, store, id) });
	const target =
		action === "renew" ? (await logins(storage, dismissed)).find(login => login.id === id)?.provider : argument;
	const providers = getOAuthProviders();
	const provider =
		providers.find(provider => provider.id === target) ??
		providers.find(provider => provider.storeCredentialsAs === target);
	if (!target || !provider) throw new Error("OMP does not know this login any more.");
	const gone = new AbortController();
	const signal = AbortSignal.any([gone.signal, AbortSignal.timeout(LOGIN_MS)]);
	const login = await signIn(
		storage,
		provider,
		prompt => say({ event: "prompt", prompt }),
		answersFromStdin(() => gone.abort()),
		signal,
	);
	if (!login) throw new Error("No login was saved.");
	// As after `omp login`: a model list cached before it would hide what the login unlocks.
	await new ModelRegistry(storage)
		.refreshProvider(login.provider, "online")
		.catch(error => logger.warn("Cannot list the models of a new login", { error: String(error) }));
	say({ event: "done", login });
}

if (import.meta.main) {
	try {
		await run(process.argv[2], process.argv[3]);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		say({
			event: "error",
			message: error instanceof LoginCancelledError ? "The sign-in was not finished. Start it again." : reason,
		});
	}
	process.exit(0);
}
