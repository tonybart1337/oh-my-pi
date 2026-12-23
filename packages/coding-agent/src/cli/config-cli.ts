/** `omp config <command>` handlers; the settings registry (`config/registry.ts`) is the source of truth. */
import { APP_NAME, getAgentDir, isRecord } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { orderedSettings } from "../config/all-settings";
import { acknowledgeDefaultIfTracked } from "../modes/default-changes";
import { type AnySetting, lookup } from "../config/registry";
import type { SettingTab, SubmenuOption } from "../config/settings-defs";
import { Settings, settings } from "../config/settings";
import { initXdg } from "./commands/init-xdg";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

export type ConfigAction = "list" | "get" | "set" | "reset" | "path" | "init-xdg";

/** Layer `list --scope` reads as written: the agent dir's `config.yml`, or the project's settings files. */
export type ConfigScope = "global" | "project";

export interface ConfigCommandArgs {
	action: ConfigAction;
	key?: string;
	value?: string;
	flags: {
		json?: boolean;
		/** `list --json` prints the settings panel's rows instead of every key. */
		ui?: boolean;
		/** `list` shows only the keys this layer sets, with the values as written. */
		scope?: ConfigScope;
		/** Extra `config.yml` overlays layered for `get`/`list`; `set`/`reset` always write global config. */
		config?: string[];
	};
}

/** Printed instead of a credential value in human output only. */
const REDACTED = "********";

const LIST_HINT = `\nRun '${APP_NAME} config list' to see available keys`;

/** Messages for layers that shadow the global config; `env` is handled separately. */
const LAYER_OVERRIDES: Partial<Record<string, string>> = {
	project: "Project settings override this value here; edit or remove it there for the saved value to apply.",
	overlay: "A --config / PI_CONFIG_FILES overlay overrides this value for this process.",
	runtime: "A runtime override supplies the effective value for this process.",
};

function fail(message: string, hint?: string): never {
	console.error(chalk.red(message));
	if (hint) console.error(chalk.dim(hint));
	process.exit(1);
}

/** A credential is redacted only when set: masking an unset or "" one would imply it is configured. */
function isRedacted(setting: AnySetting, value: unknown): boolean {
	return setting.isCredential && !!value;
}

function formatValue(value: unknown): string {
	if (value === undefined || value === null) return chalk.dim("(not set)");
	if (typeof value === "boolean") return value ? chalk.green("true") : chalk.red("false");
	if (typeof value === "number") return chalk.cyan(String(value));
	if (typeof value !== "object") return chalk.yellow(String(value));
	try {
		return chalk.yellow(JSON.stringify(value));
	} catch {
		return chalk.yellow(String(value));
	}
}

function typeDisplay(setting: AnySetting): string {
	const values = setting.enumValues;
	if (values && values.length > 0) return `(${values.join("|")})`;
	return ["boolean", "number", "array", "record"].includes(setting.type) ? `(${setting.type})` : "(string)";
}

/** Value `setting` holds in a raw settings layer, without defaults or other layers. */
function layerValue(layer: unknown, setting: AnySetting): unknown {
	let value = layer;
	for (const segment of setting.segments) value = isRecord(value) ? value[segment] : undefined;
	return value;
}

function writeStdout(text: string): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	process.stdout.write(text, error => (error ? reject(error) : resolve()));
	return promise;
}

/**
 * Print `list` entries. Human output masks set credentials; JSON omits their
 * `value` and says so, since a consumer could write a stand-in back as the credential.
 */
async function printEntries(entries: [AnySetting, unknown][], json: boolean | undefined): Promise<void> {
	if (json) {
		const result: Record<string, { value?: unknown; redacted?: true; type: string; description: string }> = {};
		for (const [setting, value] of entries) {
			const meta = { type: setting.type, description: setting.ui?.description ?? "" };
			result[setting.id] = isRedacted(setting, value) ? { redacted: true, ...meta } : { value, ...meta };
		}
		await writeStdout(`${JSON.stringify(result, null, 2)}\n`);
		return;
	}
	for (const [setting, value] of entries) {
		const valueStr = isRedacted(setting, value) ? REDACTED : formatValue(value);
		console.log(`  ${chalk.white(setting.id)} = ${valueStr} ${chalk.dim(typeDisplay(setting))}`);
	}
}

export async function runConfigCommand(cmd: ConfigCommandArgs): Promise<void> {
	if (cmd.flags.scope !== undefined && cmd.action !== "list") fail("--scope applies to `config list` only");
	if (cmd.flags.ui && (cmd.action !== "list" || !cmd.flags.json || cmd.flags.scope !== undefined)) {
		fail("--ui applies to `config list --json` only");
	}
	const readsEffective = cmd.action === "get" || cmd.action === "list";
	await Settings.init(readsEffective ? { configFiles: cmd.flags.config } : undefined);

	switch (cmd.action) {
		case "list":
			if (cmd.flags.ui) await handleListPanel();
			else if (cmd.flags.scope === undefined) await handleList(cmd.flags.json);
			else await handleListLayer(cmd.flags.scope, cmd.flags.json);
			break;
		case "get":
			handleGet(cmd.key, cmd.flags.json);
			break;
		case "set":
			await handleSet(cmd.key, cmd.value, cmd.flags.json);
			break;
		case "reset":
			await handleReset(cmd.key, cmd.flags.json);
			break;
		case "path":
			console.log(getAgentDir());
			break;
		case "init-xdg":
			await initXdg();
			break;
	}
}

async function handleList(json: boolean | undefined): Promise<void> {
	const entries = orderedSettings().map((setting): [AnySetting, unknown] => [setting, setting.get(settings)]);
	if (json) return printEntries(entries, json);

	console.log(chalk.bold("Settings:\n"));
	const groups = Map.groupBy(entries, ([setting]) => setting.ui?.tab ?? "internal");
	for (const group of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
		console.log(chalk.bold.blue(`[${group}]`));
		await printEntries(groups.get(group) ?? [], false);
		console.log("");
	}
}

/**
 * The rows the settings panel shows, in its order, for a host that draws its own: what each is
 * called, the choices it offers, its value, and whether the global config sets it. A credential
 * tells only whether it is set.
 */
async function handleListPanel(): Promise<void> {
	const [{ createSettingsHost }, { SETTING_TABS, TAB_GROUPS }] = await Promise.all([
		import("../config/settings-ui"),
		import("../config/settings-defs"),
	]);
	const host = createSettingsHost();
	const global = settings.getGlobalSettings();
	const rows = [];
	for (const entry of host.entries) {
		const setting = lookup(entry.path);
		const { ui } = entry;
		if (!setting || !ui || (entry.condition && !entry.condition())) continue;
		const value = host.get(entry.path);
		const provenance = setting.provenance(settings);
		rows.push({
			id: entry.path,
			type: entry.type,
			tab: ui.tab,
			group: ui.group,
			label: ui.label,
			description: ui.description,
			warning: ui.warning,
			options: Array.isArray(ui.options)
				? (ui.options as readonly SubmenuOption[])
						.filter(option => !option.condition || entry.optionCondition?.(option.condition) !== false)
						.map(({ value, label, description }) => ({ value, label, description }))
				: undefined,
			values: entry.enumValues,
			ordered: ui.ordered,
			configured: layerValue(global, setting) !== undefined,
			overriddenBy: provenance in LAYER_OVERRIDES || provenance === "env" ? provenance : undefined,
			...(setting.isCredential ? { credential: true, set: !!value } : { value, default: entry.defaultValue }),
		});
	}
	// Sections in the panel's order; ungrouped rows lead their tab. The sort keeps registration order within one.
	const section = ({ tab, group }: { tab: SettingTab; group?: string }) =>
		SETTING_TABS.indexOf(tab) * 100 + (group === undefined ? 0 : TAB_GROUPS[tab].indexOf(group) + 1);
	rows.sort((a, b) => section(a) - section(b));
	await writeStdout(`${JSON.stringify(rows)}\n`);
}

/**
 * The keys the `scope` layer sets, with the values as written: path-scoped arrays
 * (`enabledModels`, `disabledProviders`) keep their `{ path, … }` entries
 * unresolved, so a host can edit the layer's own value without dropping them.
 */
async function handleListLayer(scope: ConfigScope, json: boolean | undefined): Promise<void> {
	const layer = scope === "project" ? settings.getProjectSettings() : settings.getGlobalSettings();
	const entries: [AnySetting, unknown][] = [];
	for (const setting of orderedSettings()) {
		const value = layerValue(layer, setting);
		if (value !== undefined) entries.push([setting, value]);
	}
	if (!json) console.log(chalk.bold(`Settings in the ${scope} layer:\n`));
	await printEntries(entries, json);
}

/** The setting named by `key`, or exit with `usage` / an unknown-setting error. */
function requireSetting(key: string | undefined, usage: string): AnySetting {
	if (!key) fail(`Usage: ${APP_NAME} config ${usage}`, LIST_HINT);
	return lookup(key) ?? fail(`Unknown setting: ${key}`, LIST_HINT);
}

/** `get <key>` is an explicit single-value request, so credentials are not redacted. */
function handleGet(key: string | undefined, json: boolean | undefined): void {
	const setting = requireSetting(key, "get <key>");
	const value = setting.get(settings);
	if (json) {
		console.log(
			JSON.stringify(
				{ key: setting.id, value, type: setting.type, description: setting.ui?.description ?? "" },
				null,
				2,
			),
		);
		return;
	}
	console.log(formatValue(value));
}

async function writeSetting(write: () => void): Promise<void> {
	try {
		write();
		await settings.flush();
	} catch (err) {
		fail(String(err));
	}
}

async function handleSet(key: string | undefined, value: string | undefined, json: boolean | undefined): Promise<void> {
	const setting = requireSetting(value === undefined ? undefined : key, "set <key> <value>");
	await writeSetting(() => setting.set(settings, setting.parse(value ?? "")));
	await acknowledgeDefaultIfTracked(settings, setting);

	// Report the value written to config.yml. When another layer or an environment variable still
	// supplies the effective value, say which instead of echoing its value as if it had been set.
	const saved = layerValue(settings.getGlobalSettings(), setting);
	const shadow = shadowingSource(setting);
	if (json) {
		console.log(JSON.stringify({ key: setting.id, value: saved, ...shadow?.json }));
		return;
	}
	const { symbols } = currentTheme();
	console.log(chalk.green(`${symbols.symbol("status.success")} Set ${setting.id} = ${formatValue(saved)}`));
	if (shadow) console.log(chalk.yellow(`${symbols.symbol("status.warning")} ${shadow.message}`));
}

/** Where the effective value comes from when it is not the global config (or the default), if anywhere. */
function shadowingSource(setting: AnySetting): { json: Record<string, string>; message: string } | undefined {
	const provenance = setting.provenance(settings);
	if (provenance === "env") {
		const name = setting.envName;
		if (!name) return undefined;
		return setting.envFallback
			? { json: { fallbackEnv: name }, message: `$${name} is used as a fallback while the saved value is blank.` }
			: {
					json: { overriddenBy: name },
					message: `$${name} overrides this value; unset it for the saved value to apply.`,
				};
	}
	const message = LAYER_OVERRIDES[provenance];
	return message ? { json: { overriddenBy: provenance }, message } : undefined;
}

async function handleReset(key: string | undefined, json: boolean | undefined): Promise<void> {
	const setting = requireSetting(key, "reset <key>");
	// Remove the key rather than writing the default, so later default changes still apply.
	await writeSetting(() => setting.unset(settings));

	// The effective value may now come from another layer or the environment: never echo a credential.
	const value = setting.get(settings);
	const redacted = isRedacted(setting, value);
	if (json) {
		console.log(JSON.stringify(redacted ? { key: setting.id, redacted: true } : { key: setting.id, value }));
		return;
	}
	const shown = redacted ? REDACTED : formatValue(value);
	console.log(chalk.green(`${currentTheme().symbols.symbol("status.success")} Reset ${setting.id} to ${shown}`));
}
