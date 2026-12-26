/** One place a chat's models come from. */
export interface Source {
	/** `own` is OMP's own logins and the `models.yml` of the agent directory; `local` is this computer's gateway. */
	name: string;
	/** None for `own`, and for a source that cannot be used. */
	gateway?: Gateway;
	/** Why it cannot be used. */
	problem?: string;
}

export interface Gateway {
	/** Without a `/` at its end; it may have a path. */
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
	/** Where the chat's models come from. When one fails, the next takes over. */
	sources: Source[];
	/** A new chat about another one, by id; see `side-chat.ts`. */
	about?: { id: string; title?: string };
}
