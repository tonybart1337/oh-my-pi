import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { type SharedSessionScope, withSharedSession } from "@oh-my-pi/pi-utils/dirs";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

/** The `skill://` and `rule://` completions of a caller that names no session. */
async function unscoped(): Promise<{ skills: string[]; rules: string[] }> {
	return {
		skills: (await new SkillProtocolHandler().complete()).map(entry => entry.value),
		rules: (await new RuleProtocolHandler().complete()).map(entry => entry.value),
	};
}

describe("skill:// and rule:// lists of conversations in one shared host", () => {
	const cleanups: (() => void | Promise<void>)[] = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
	});

	/** Hosts a conversation whose own skill and rule are `<name>-skill` and `<name>-rule`; returns its scope. */
	async function host(name: string): Promise<SharedSessionScope> {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-shared-session-lists-"));
		cleanups.push(() => removeSyncWithRetries(root));
		const scope: SharedSessionScope = {
			profile: name,
			agentDir: path.join(root, "agent"),
			cwd: root,
			state: new Map(),
		};
		const skill: Skill = {
			name: `${name}-skill`,
			description: name,
			filePath: `/skills/${name}/SKILL.md`,
			baseDir: `/skills/${name}`,
			source: "test",
		};
		const rule: Rule = {
			name: `${name}-rule`,
			path: `/rules/${name}.md`,
			content: name,
			description: name,
			_source: { provider: "test", providerName: "Test", path: `/rules/${name}.md`, level: "project" },
		};
		await withSharedSession(scope, async () => {
			const authStorage = await AuthStorage.create(":memory:");
			cleanups.push(() => authStorage.close());
			const { session } = await createAgentSession({
				...bareSessionOptions(),
				cwd: root,
				agentDir: scope.agentDir,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage),
				settings: Settings.isolated(),
				sessionManager: SessionManager.inMemory(root),
				skills: [skill],
				rules: [rule],
				toolNames: [],
			});
			cleanups.push(() => withSharedSession(scope, () => session.dispose()));
			await session.proposeHeadRefresh();
		});
		return scope;
	}

	it("gives each conversation its own lists and leaves the process-wide ones alone", async () => {
		const outside = await unscoped();
		const first = await host("first");
		const second = await host("second");

		expect(await withSharedSession(first, unscoped)).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
		expect(await withSharedSession(second, unscoped)).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
		expect(await unscoped()).toEqual(outside);
	});
});
