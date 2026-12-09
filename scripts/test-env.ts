/**
 * Test preload (bunfig `[test] preload`): every test process runs against a
 * throwaway agent directory and outside any live session.
 *
 * Tests write real session files under temp dirs, and `SessionManager`
 * registers each one in `<agentDir>/custom-session-files`. A run used to
 * inherit the agent directory of whoever started it (`~/.omp/agent`, or the
 * live session's profile when an agent ran the tests), which collected tens of
 * thousands of markers for deleted temp sessions there. The variables a live
 * session exports to its tool shells are dropped for the same reason: a test
 * must never reach that session's transcript, touch channel or tool bridge.
 */
import { afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const LIVE_SESSION_ENV = [
	"OMP_BASH_SESSION",
	"OMP_PROFILE",
	"PI_PROFILE",
	"PI_SESSION_FILE",
	"PI_SESSION_ID",
	"PI_TERMINAL_OWNER_PID",
	"PI_TOOL_CALL_ID",
	"PI_ARTIFACTS_DIR",
	"PI_TOOL_BRIDGE_URL",
	"PI_TOOL_BRIDGE_TOKEN",
	"PI_TOOL_BRIDGE_SESSION",
	"PI_EVAL_LOCAL_ROOTS",
	"PI_TOUCH_SOCK",
	"PI_TOUCH_ID",
	"PI_TOUCH_SYNC",
	"PI_TOUCH_OVNFS",
];
for (const key of LIVE_SESSION_ENV) delete process.env[key];

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-test-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
// A top-level hook in a preload runs once after the last file (once per worker
// under --parallel); `bun test` skips process "exit" handlers.
afterAll(() => fs.rmSync(agentDir, { recursive: true, force: true }));
