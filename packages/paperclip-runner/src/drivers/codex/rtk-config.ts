import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { stringify } from "smol-toml";

export const CODEX_RTK_SETTING = "PAPERCLIP_CODEX_RTK";
const CODEX_RTK_MISSING = "[paperclip] RTK is enabled but rtk is missing from the Codex runner PATH. Skipping the hook.";
export const CODEX_RTK_ENV = {
  RTK_CONFIG_DIR: process.platform === "win32" ? "NUL" : "/dev/null",
  // RTK 1.3.0 can touch a file even with SQLite's :memory: path.
  // A child of a device cannot be opened, and RTK treats tracking errors as best effort.
  RTK_DB_PATH: process.platform === "win32" ? "NUL\\rtk.db" : "/dev/null/rtk.db",
  RTK_RECALL: "0",
  RTK_TELEMETRY_DISABLED: "1",
};

export async function findRtkOnPath(pathValue: string | undefined): Promise<string | undefined> {
  for (const directory of (pathValue ?? "").split(delimiter)) {
    if (!isAbsolute(directory) || (process.platform === "win32" && /[%!"]/u.test(directory))) continue;
    const executable = join(directory, process.platform === "win32" ? "rtk.exe" : "rtk");
    try {
      if (!(await stat(executable)).isFile()) continue;
      await access(executable, constants.X_OK);
      return executable;
    } catch {
      // Continue the PATH lookup.
    }
  }
}

// The independently distributed legacy adapters use the same hook definition
// in adapter-utils/src/codex-rtk.ts for their per-launch overrides.
function codexRtkPolicy(source: string, executable: string) {
  // Hooks run in Codex's hook environment. Apply the RTK settings to that
  // invocation as well as to the subsequent sandboxed command.
  const binary = process.platform === "win32"
    ? `"${executable}"`
    : `'${executable.replaceAll("'", "'\\''")}'`;
  const command = process.platform === "win32"
    ? Object.entries(CODEX_RTK_ENV).map(([key, value]) => `set "${key}=${value}"&&`).join("") + `${binary} hook codex`
    : "/usr/bin/env " + Object.entries(CODEX_RTK_ENV).map(([key, value]) => `${key}=${value}`).join(" ") + ` ${binary} hook codex`;
  const handler = { type: "command", command, timeout: 5 };
  const matcher = "Bash";
  // Codex 0.172 discovery.rs normalizes the handler before fingerprint.rs
  // hashes its recursively sorted JSON. Keep the normalized keys in order.
  const identity = {
    event_name: "pre_tool_use",
    hooks: [{ async: false, command: handler.command, timeout: handler.timeout, type: handler.type }],
    matcher,
  };
  const key = `${source}:pre_tool_use:0:0`;
  const trustedHash = `sha256:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
  return { matcher, handler, key, trustedHash };
}

export function codexRtkConfigToml(configPath: string, executable: string): string {
  const { matcher, handler, key, trustedHash } = codexRtkPolicy(configPath, executable);
  return stringify({
    hooks: { PreToolUse: [{ matcher, hooks: [handler] }], state: { [key]: { trusted_hash: trustedHash } } },
    shell_environment_policy: { set: CODEX_RTK_ENV },
  });
}

export function codexRtkSessionArgs(executable: string): string[] {
  const source = process.platform === "win32" ? "C:\\<session-flags>\\config.toml" : "/<session-flags>/config.toml";
  const { matcher, handler, key, trustedHash } = codexRtkPolicy(source, executable);
  const command = `{type="command",command=${JSON.stringify(handler.command)},timeout=${handler.timeout}}`;
  const group = `{matcher=${JSON.stringify(matcher)},hooks=[${command}]}`;
  return [
    "-c", "features.hooks=true",
    "-c", `hooks={PreToolUse=[${group}],state={${JSON.stringify(key)}={trusted_hash=${JSON.stringify(trustedHash)}}}}`,
    ...Object.entries(CODEX_RTK_ENV).flatMap(([name, value]) => ["-c", `shell_environment_policy.set.${name}=${JSON.stringify(value)}`]),
  ];
}

export async function resolveCodexRtk(
  environment: NodeJS.ProcessEnv,
  warn: (line: string) => void = console.warn,
): Promise<string | undefined> {
  if (environment[CODEX_RTK_SETTING] !== "1") return undefined;
  const executable = await findRtkOnPath(environment.PATH);
  if (!executable) warn(CODEX_RTK_MISSING);
  return executable;
}
