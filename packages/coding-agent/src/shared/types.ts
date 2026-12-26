export interface Gateway {
	url: string;
	/** What it knows the profile by; one `<profile>:<account>` for each account the chat is held to. */
	tenants: string[];
	/** On another computer: the file with the client key that opens `tenants` there. */
	keyFile?: string;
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
