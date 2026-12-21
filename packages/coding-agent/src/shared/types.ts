export interface OpenSpec {
	profile: string;
	agentDir: string;
	cwd: string;
	resume?: string;
	relay: string;
	gateway: string;
	tenants: string[];
}
