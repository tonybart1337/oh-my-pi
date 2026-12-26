# tonybart1337 omp fork

Branch `tony/stable` = newest upstream release tag + the commits on top of it.
`omp-fork` keeps a standalone binary built from that branch installed as
`~/.local/bin/omp-dev` (a symlink into `~/.local/lib/omp-fork/<version>-<sha>/`).
The stock `omp` is left alone; switching to the fork is a separate, manual decision.

| Command | Effect |
|---|---|
| `omp-fork update` | fetch upstream tags; rebase the patches onto the newest `vX.Y.Z` whose natives are on npm (tags upstream never published are skipped; patches already upstream drop out); type-check, run the collab tests, build, install, push `tony/stable` |
| `omp-fork install` | rebuild and install the branch as it is |
| `omp-fork status` | installed build, patch series, newest upstream release |
| `omp-fork setup` | install the script and the `omp-fork` systemd user timer (every 6h) |

`omp-dev update` runs `omp-fork update` (`--check` runs `omp-fork status`), so
upstream's updater never replaces the patched binary.

Failures (rebase conflict, failed gate, failed build) leave the installed binary and
the branch untouched and notify via `agent-notify` (Telegram). Network steps (git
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

After every install, `omp-fork` starts the new build once per omp home
(`~/.local/share/agent/*/omp-home`, `~/.omp/agent`; rpc mode with stdin closed, so no
model call) and notifies any `Failed to load extension` it prints. Extensions import
`@oh-my-pi/*` modules from the binary's bundle, so an upstream release that moves one
(v19.2.0 moved most of `pi-tui` into `pi-coding-agent`) breaks them silently otherwise.
The install is not rolled back: the fix belongs in the extension.

## OMP for packaged computers

`omp-release` gives computers with the OMP package (Macs and Linux) their OMP: Bun, this branch's sources
and the native addon, as one archive for each system, named in its set file `omp-<system>.json` in
`~/.local/state/agent-omp-ui/releases/`, beside the app and the web app that belong to it. Each computer
checks the set, tries it and switches. Chats that run keep the version they started with.

| Command | Effect |
|---|---|
| `omp-release publish` | builds the version this PC runs, tries it with the app those computers have, and gives it to them |
| `omp-release block VERSION` | never give this version to them; those that have it go back |
| `omp-release rollback` | blocks the version they have, so they go back to the one before |
| `omp-release status` | what this PC runs, what they get, and what is blocked |
| `omp-release setup` | installs the script and its service |

`darwin-arm64` or `linux-x64` before the command limits it to one system.

`install-shared` starts `publish` as the user service `omp-release` after every install here and does
not wait for it. If it fails, this PC keeps its new version, the others keep their old one, and Telegram says so.

Everything is built on this PC, in a worktree of its own under `~/.cache/omp-mac`. The addon comes from
npm unless patches touch native code; then upstream's Bazel build makes it, for glibc 2.17 and later on
Linux. That needs `clang`, Python and mise, and on the Mac leaves out Apple's on-device models. Bun is the same
version as the global one of this PC, which shared hosts here run on. It is pinned with its checksums in
`omp-release`: after a Bun update here, change them there, or the next build fails and says so.

Messages go to the Telegram chat `OMP_FORK_NOTIFY_TO` in `~/.config/omp-fork.env`; without it there are none.

## Adding a patch

Commit it on `tony/stable` (upstreamable fixes also go on their own branch for a PR),
then `omp-fork install`.
