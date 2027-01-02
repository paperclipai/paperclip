// Vitest setup file for adapter-utils and the adapter packages. Adapter code
// writes skills and config under the user's home (~/.claude/skills,
// ~/.codex, ~/.gemini, ~/.pi and more), and many tests call a real execute().
// Give each test file a temporary HOME, and drop tool home overrides so their
// defaults resolve under it, so a test run never touches the developer's home.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const TOOL_HOME_VARS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CURSOR_HOME",
  "GEMINI_HOME",
  "GROK_HOME",
  "HERMES_HOME",
  "KIMI_CODE_HOME",
  "PAPERCLIP_HOME",
  "PAPERCLIP_GITHUB_HOST_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
];

const saved = Object.fromEntries(
  ["HOME", "USERPROFILE", ...TOOL_HOME_VARS].map((name) => [name, process.env[name]]),
);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-adapter-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
for (const name of TOOL_HOME_VARS) delete process.env[name];

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});
