import * as path from "node:path";
import { relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";

export const SESSION_LEASES_KIND = "session-leases";

/** Only this module version can coordinate journal ownership and project moves. */
export const SESSION_LEASES_CAPABILITY = { kind: SESSION_LEASES_KIND, version: 1 };

export interface ProjectPathMove {
	from: string;
	to: string;
}

export type MoveControl =
	| { phase: "freeze"; token: string; ids: string[] }
	| { phase: "moved"; token: string; paths: ProjectPathMove[] }
	| { phase: "thaw"; token: string };

export interface SessionOwnerInfo {
	id: string;
	file: string;
	cwd?: string;
	directories?: readonly string[];
}

/** The process holding a session's lease, as the daemon's `owners` call reports it. */
export interface SessionLeaseOwner {
	pid: number;
	/** When that process started (ms since epoch), to tell it from a later one with its pid; absent if unknown. */
	startedAt?: number;
}

/** Apply one move only: an explicit journal or bucket mapping wins over its containing project. */
export function remapMovePath(value: string, paths: readonly ProjectPathMove[]): string {
	if (!path.isAbsolute(value)) return value;
	let best: ProjectPathMove | undefined;
	let suffix = "";
	for (const move of paths) {
		if (best && best.from.length >= move.from.length) continue;
		const relative = relativePathWithinNormalizedRoot(move.from, value);
		if (relative === null) continue;
		best = move;
		suffix = relative;
	}
	return best ? path.join(best.to, suffix) : value;
}
