import { cfgDisabledProviders, cfgNoCreditsProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { cfgRetryFallbackChains } from "./settings";

const GATEWAY_PROVIDER = "agentgw-";

/** Accounts the gateway must not fall back to for this request. */
export const EXCLUDE_HEADER = "x-agentgw-exclude";
/** Accounts the gateway must not use for this request once only their credits could pay for it. */
export const NO_CREDITS_HEADER = "x-agentgw-no-credits";

/** The gateway of this computer. Its accounts are called by their name alone, those of others `<source>/<name>`. */
export const LOCAL_SOURCE = "local";
/** OMP's own logins and `models.yml`. */
export const OWN_SOURCE = "own";

/** The gateway account a provider stands for; none for providers of any other kind. */
export function gatewayAccount(provider: string): string | undefined {
	return provider.startsWith(GATEWAY_PROVIDER) ? provider.slice(GATEWAY_PROVIDER.length).replace(".", "/") : undefined;
}

/** A selector is split at its first `/`, so a provider's id has none. */
export const gatewayProvider = (account: string): string => `${GATEWAY_PROVIDER}${account.replace("/", ".")}`;

/** Where the models of `provider` come from. */
export function sourceOf(provider: string): string {
	const account = gatewayAccount(provider);
	if (account === undefined) return OWN_SOURCE;
	return account.includes("/") ? account.split("/")[0] : LOCAL_SOURCE;
}

/** Those of `accounts` that `provider`'s gateway has, by the names it knows. */
function beside(accounts: readonly string[], provider: string): string {
	return accounts
		.filter(account => sourceOf(provider) === sourceOf(gatewayProvider(account)))
		.map(account => account.slice(account.indexOf("/") + 1))
		.join(",");
}

/** What a request to `provider` tells its gateway about the accounts there; nothing when there is nothing to tell. */
export function accountHeaders(settings: Settings, provider: string): Record<string, string> | undefined {
	const excluded = beside(excludedAccounts(settings), provider);
	const noCredits = beside(withoutCredits(settings), provider);
	if (!excluded && !noCredits) return undefined;
	return { ...(excluded && { [EXCLUDE_HEADER]: excluded }), ...(noCredits && { [NO_CREDITS_HEADER]: noCredits }) };
}

/** Whether another source takes over when `provider`'s gateway fails; see `chainSources`. */
export function hasNextSource(settings: Settings, provider: string): boolean {
	return !!cfgRetryFallbackChains.get(settings)[`${provider}/*`] && gatewayAccount(provider) !== undefined;
}

/** The gateway accounts `disabledProviders` turns off. */
export function excludedAccounts(settings: Settings): string[] {
	return cfgDisabledProviders.get(settings).flatMap(provider => gatewayAccount(provider) ?? []);
}

/** The gateway accounts whose credits `noCreditsProviders` keeps from being spent. */
export function withoutCredits(settings: Settings): string[] {
	return cfgNoCreditsProviders.get(settings).flatMap(provider => gatewayAccount(provider) ?? []);
}
