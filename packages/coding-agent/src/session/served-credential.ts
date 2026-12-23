import type { Model, ProviderResponseMetadata } from "@oh-my-pi/pi-ai";
import { gatewayAccount } from "./gateway-accounts";

/** Names the account that signed the request, which is another one after the gateway fell back. */
const CREDENTIAL_HEADER = "x-agentgw-credential";

const served = new WeakMap<object, { provider: string; credential: string }>();

/** Remembers which gateway account answered; `owner` is the chat's session manager. */
export function noteServedCredential(owner: object, response: ProviderResponseMetadata, model?: Model): void {
	// A refusal names the account that refused, not one that answers.
	if (!model || !gatewayAccount(model.provider) || response.status < 200 || response.status >= 300) return;
	const credential = response.headers[CREDENTIAL_HEADER];
	if (credential) served.set(owner, { provider: model.provider, credential });
}

/** The other account now answering in place of `model`'s own, if there is one. */
export function standInCredential(
	owner: object,
	model: Pick<Model, "provider"> | undefined,
): { wanted: string; answering: string } | undefined {
	const last = served.get(owner);
	if (!last || last.provider !== model?.provider) return undefined;
	const wanted = gatewayAccount(last.provider)!;
	return last.credential === wanted ? undefined : { wanted, answering: last.credential };
}
