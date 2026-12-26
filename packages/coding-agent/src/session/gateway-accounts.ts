import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { cfgRetryFallbackChains } from "./settings";

const GATEWAY_PROVIDER = "agentgw-";

/** Accounts the gateway must not fall back to for this request. */
export const EXCLUDE_HEADER = "x-agentgw-exclude";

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

/** What `provider`'s gateway must not fall back to: its own accounts only, by the names it knows. */
export function excludedBeside(settings: Settings, provider: string): string[] {
	return excludedAccounts(settings)
		.filter(account => sourceOf(provider) === sourceOf(gatewayProvider(account)))
		.map(account => account.slice(account.indexOf("/") + 1));
}

/** Whether another source takes over when `provider`'s gateway fails; see `chainSources`. */
export function hasNextSource(settings: Settings, provider: string): boolean {
	return !!cfgRetryFallbackChains.get(settings)[`${provider}/*`] && gatewayAccount(provider) !== undefined;
}

/** The gateway accounts `disabledProviders` turns off. */
export function excludedAccounts(settings: Settings): string[] {
	return cfgDisabledProviders.get(settings).flatMap(provider => gatewayAccount(provider) ?? []);
}
