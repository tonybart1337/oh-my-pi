export interface OpenSpec {
	profile: string;
	agentDir: string;
	cwd: string;
	resume?: string;
	relay: string;
	gateway: string;
	tenants: string[];
	/** A new chat about another one, by id; see `side-chat.ts`. */
	about?: { id: string; title?: string };
}
