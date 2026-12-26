# tonybart1337 omp fork

Branch `tony/stable` = newest upstream release tag + the commits on top of it.
`omp-fork` tests that branch and publishes it for every computer with the OMP package, this PC included.
It installs nothing itself. Only while this PC does not have the package yet, it also keeps a standalone binary
as `~/.local/bin/omp-dev` (a symlink into `~/.local/lib/omp-fork/<version>-<sha>/`) and the shared runtime.

| Command | Effect |
|---|---|
| `omp-fork update` | fetch upstream tags; rebase the patches onto the newest `vX.Y.Z` whose natives are on npm (tags upstream never published are skipped; patches already upstream drop out); type-check, run the collab tests, build, publish, push `tony/stable` |
| `omp-fork install` | test and publish the branch as it is |
| `omp-fork status` | published build, patch series, newest upstream release |
| `omp-fork setup` | install the script and the `omp-fork` systemd user timer (every 6h); a timer you stopped stays stopped |

`omp update` gets the newest package (`agent omp-ui update`), or without the package runs `omp-fork update`, so
upstream's updater never replaces the patched OMP.

Failures (rebase conflict, failed gate, failed build) leave what computers get and
the branch untouched and notify via `agent-notify` (Telegram), once for as long as the failure stays the same. Network steps (git
fetch/push to GitHub, npm, `bun install`, the notification itself) retry up to 5 times
with doubling waits from 5s before they count as failed.

A rebase conflict starts a headless agent (`agent run -p system omp --auto-approve -p
<prompt>`) in the transient user unit `omp-fork-resolve`; the timer run exits at once.
The agent redoes the rebase on a detached HEAD, resolves the conflicts, runs the gates,
and finishes with `omp-fork update`. When the unit ends, `omp-fork resolve` checks the
repo itself (on `tony/stable`, clean, on the target tag, that build installed) and
notifies success or failure; on failure it aborts any rebase the agent left behind and
returns the worktree to `tony/stable`. The agent's own `omp-fork update` runs only log, so
that is the one message per attempt. While the unit is active, other `update`/`install`
runs skip. Each target tag gets 3 attempts, one per `omp-fork` run, so the 6h timer
spacing lets a provider rate or usage limit reset in between
(`~/.local/state/omp-fork/resolve-target` holds `<tag> <attempts>`). After the third
failure, rebase by hand in the `tony/stable` worktree, then run `omp-fork update`. The
agent's final summary lands in `journalctl --user -u omp-fork-resolve`. The unit is
capped at 8 cores, 18 GiB RAM (throttled from 14 GiB) and 4 GiB swap, and an OOM kill
there ends only the killed process, so a runaway test run cannot exhaust the machine;
the prompt forbids whole-suite runs and limits the agent to the type check, the collab
tests, and the test files covering what it changed.

Gates and the build run on the bun version in the repo's `.bun-version`, installed through
mise for that run only; mise's global bun pin is not changed.

Native addons come prebuilt from npm (`@oh-my-pi/pi-natives-linux-x64@<version>`, one
`pi_natives.linux-x64.node` since 19.4.1); when the patches touch `crates/` or
`packages/natives`, that addon is then compiled locally over its prebuilt one, since the
build refuses an addon stamped with another version.

Extensions import `@oh-my-pi/*` modules from the OMP that loads them, so an upstream release that moves one
(v19.2.0 moved most of `pi-tui` into `pi-coding-agent`) breaks them silently otherwise. Every computer therefore starts
a new OMP once for each agent home, without a model call, and tells its owner what does not load. The update
is not undone: the fix belongs in the extension.

## Publishing

The signing keys are in the user's KeePass database, which `~/.config/omp-fork.env` names (agents-tools, "Publish releases"). Until
the user has logged in after a start they cannot be read. A run then ends before it builds, says so once, and the next one goes on.

`omp-release` builds OMP for `linux-x64` and `darwin-arm64` (Bun, this branch's sources and the native addon, as one archive
for each), runs the gates, and hands the archives to the publisher of agents-tools
(`~/.local/lib/omp-publisher`, from `crates/omp-ui/package`). That tries the OMP together with the app computers have, signs the set and
offers it. A part that fails is told once and leaves the last good set in place.

| Command | Effect |
|---|---|
| `omp-release publish [VERSION]` | builds, tests and offers that version, or the branch's |
| `omp-release block VERSION` | no computer runs this version any more; those that have it go back |
| `omp-release SYSTEM unblock VERSION [--offer]` | it may be published again; `--offer` if the set still names it, because every such computer then gets it at once |
| `omp-release rollback` | blocks the version they get, and offers the one before |
| `omp-release status` | what they get, what is blocked, and which step fails |
| `omp-release setup` | installs the script and its service |

`darwin-arm64` or `linux-x64` before the command limits it to one system.

Upstream's code (`bun install`, the addon's build, type check, tests) runs only in the publisher's sandbox, on a worktree of its own
under `~/.cache/omp-publisher`: it sees neither this user's files and keys nor what is published, and has no network except to
fetch packages, which reaches public addresses only. Git runs without the repository's hooks. The agent that resolves a conflict is the exception: it is a chat like any other.

The addon comes from npm unless patches touch native code; then upstream's Bazel build makes it, for glibc 2.17 and later on
Linux, and on the Mac without Apple's on-device models. Bun is pinned with its checksums in `omp-release`.

## Adding a patch

Commit it on `tony/stable` (upstreamable fixes also go on their own branch for a PR),
then `omp-fork install`.
