/**
 * Check for and install updates.
 */

import chalk from "@oh-my-pi/pi-utils/chalk";
import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { updateHelp as commandHelp } from "../cli/command-help";
import * as pluginCli from "../cli/plugin-cli";
import { CliUsageError } from "../cli/usage-error";
import { initTheme } from "../ui/theme/service";

export default class Update extends Command {
	static description = commandHelp.description;
	static flags = {
		force: Flags.boolean({ char: "f", description: "Force update", default: false }),
		check: Flags.boolean({ char: "c", description: "Check for updates without installing", default: false }),
		plugins: Flags.boolean({ char: "l", description: "Update installed plugins", default: false }),
		canary: Flags.boolean({ description: "Switch to the canary channel and update", default: false }),
		stable: Flags.boolean({ description: "Switch back to the stable channel", default: false }),
	};

	static examples = ["omp update", "omp update --check", "omp update --canary"];

	async run(): Promise<void> {
		const { flags } = await this.parse(Update);
		initTheme();
		if (flags.canary && flags.stable) throw new CliUsageError("--canary and --stable are mutually exclusive");
		if (flags.plugins) {
			await pluginCli.runPluginCommand({ action: "upgrade", args: [], flags: flags.check ? { dryRun: true } : {} });
		} else {
			// Fork build. Upstream's updater would replace it with an unpatched release. The OMP package
			// updates itself with everything that belongs to it; elsewhere omp-fork rebuilds this binary.
			if (flags.canary || flags.stable || flags.force) {
				throw new CliUsageError("This omp is a fork build; --canary/--stable/--force are not supported");
			}
			const packaged = import.meta.dir.includes("/omp-shared/releases/") && Bun.which("agent-omp-ui") !== null;
			const command = [packaged ? "agent-omp-ui" : "omp-fork", flags.check ? "status" : "update"];
			let proc: Bun.Subprocess;
			try {
				proc = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] });
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				console.error(
					chalk.red(`This omp is a fork build; updates run through \`${command.join(" ")}\`: ${reason}`),
				);
				process.exit(1);
			}
			process.exitCode = await proc.exited;
		}
	}
}
