import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";

const GATEWAY_PROVIDER = "agentgw-";

/** Accounts the gateway must not fall back to for this request. */
export const EXCLUDE_HEADER = "x-agentgw-exclude";

/** The gateway account a provider stands for; none for providers of any other kind. */
export function gatewayAccount(provider: string): string | undefined {
	return provider.startsWith(GATEWAY_PROVIDER) ? provider.slice(GATEWAY_PROVIDER.length) : undefined;
}

export const gatewayProvider = (account: string): string => `${GATEWAY_PROVIDER}${account}`;

/** The gateway accounts `disabledProviders` turns off. */
export function excludedAccounts(settings: Settings): string[] {
	return cfgDisabledProviders.get(settings).flatMap(provider => gatewayAccount(provider) ?? []);
}
