export interface Gateway {
	url: string;
	tenants: string[];
}

export interface OpenSpec {
	profile: string;
	agentDir: string;
	cwd: string;
	resume?: string;
	relay: string;
	/** Where the chat's models come from; without it, OMP's own logins and the `models.yml` of `agentDir`. */
	gateway?: Gateway;
	/** A new chat about another one, by id; see `side-chat.ts`. */
	about?: { id: string; title?: string };
}
