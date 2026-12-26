import { isRecord } from "@oh-my-pi/pi-utils";
import type { ExtensionUIContext } from "./types";

/** Runs a dialog that waits for the user's answer, so its session can treat the time as the user's, not the agent's. */
export type UserWaitTracker = <T>(dialog: () => Promise<T>) => Promise<T>;

/** What each dialog gives when nobody can be asked: the answer of one that was closed. */
const CLOSED: Record<string, unknown> = { confirm: false, declinableFormDialog: "cancel", approve: "deny" };

/** The {@link ExtensionUIContext} methods that wait for the user's answer. */
const DIALOGS: Record<string, true> = {
	select: true,
	searchSelect: true,
	confirm: true,
	input: true,
	editor: true,
	custom: true,
	askDialog: true,
	formDialog: true,
	declinableFormDialog: true,
	approve: true,
};

type Method = (...args: unknown[]) => unknown;

/**
 * `ui` with each dialog run through `track`, unless its options give it a deadline (`ask.timeout`): such a dialog
 * settles on its own and the agent goes on, possibly with nobody at the machine, so its time stays the agent's. Every
 * other member passes through. Where `absent` says that nobody is there, a dialog closes before it opens.
 * Members are read from `ui` on every access, so one it replaces later is the one called.
 */
export function trackUserWaits(
	ui: ExtensionUIContext,
	track: UserWaitTracker,
	absent: (dialog: string) => boolean = () => false,
): ExtensionUIContext {
	// Wrappers keep their identity while the member they wrap does.
	const methods = new Map<PropertyKey, { value: Method; method: Method }>();
	return new Proxy(ui, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const cached = methods.get(property);
			if (cached?.value === value) return cached.method;
			const method: Method = Object.hasOwn(DIALOGS, property)
				? (...args) => {
						if (absent(String(property))) return Promise.resolve(CLOSED[String(property)]);
						return args.some(arg => isRecord(arg) && typeof arg.timeout === "number" && arg.timeout > 0)
							? value.apply(target, args)
							: track(() => value.apply(target, args));
					}
				: value.bind(target);
			methods.set(property, { value: value as Method, method });
			return method;
		},
	});
}
