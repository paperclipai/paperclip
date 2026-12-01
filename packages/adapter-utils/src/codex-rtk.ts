import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { parse, stringify } from "smol-toml";

export const CODEX_RTK_SETTING = "PAPERCLIP_CODEX_RTK";
const MISSING = "[paperclip] RTK is enabled but rtk is missing from the Codex runner PATH. Skipping the hook.\n";

// The native runner is distributed independently of the legacy adapters.
// Keep this hook definition in sync with its drivers/codex/rtk-config.ts.
function codexRtkPolicy(source: string, executable: string, windows: boolean, groupIndex = 0) {
  const set = {
    RTK_CONFIG_DIR: windows ? "NUL" : "/dev/null",
    RTK_DB_PATH: windows ? "NUL\\rtk.db" : "/dev/null/rtk.db",
    RTK_RECALL: "0",
    RTK_TELEMETRY_DISABLED: "1",
  };
  const binary = windows
    ? `"${executable}"`
    : `'${executable.replaceAll("'", "'\\''")}'`;
  const command = windows
    ? Object.entries(set).map(([key, value]) => `set "${key}=${value}"&&`).join("") + `${binary} hook codex`
    : "/usr/bin/env " + Object.entries(set).map(([key, value]) => `${key}=${value}`).join(" ") + ` ${binary} hook codex`;
  const matcher = "Bash";
  const handler = { type: "command", command, timeout: 5 };
  const identity = {
    event_name: "pre_tool_use",
    hooks: [{ async: false, command, timeout: handler.timeout, type: handler.type }],
    matcher,
  };
  const key = `${source}:pre_tool_use:${groupIndex}:0`;
  const trustedHash = `sha256:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
  return { set, key, trustedHash, matcher, handler };
}

export function codexRtkHomeConfig(configPath: string, executable: string, baseConfig: string): string {
  const { set, key, trustedHash, matcher, handler } = codexRtkPolicy(configPath, executable, false);
  const base = parse(baseConfig);
  return stringify({
    ...base,
    features: { ...base.features as object, hooks: true },
    hooks: { PreToolUse: [{ matcher, hooks: [handler] }], state: { [key]: { trusted_hash: trustedHash } } },
    shell_environment_policy: { set },
  });
}

export function codexRtkSessionConfig(remote: boolean, executable: string, groupIndex = 0) {
  const windows = !remote && process.platform === "win32";
  return codexRtkPolicy(windows ? "C:\\<session-flags>\\config.toml" : "/<session-flags>/config.toml", executable, windows, groupIndex);
}

export function codexRtkCliArgs(rtk: ReturnType<typeof codexRtkSessionConfig>): string[] {
  const { set, key, trustedHash, matcher, handler } = rtk;
  // Codex splits dotted CLI keys before parsing TOML, so keep the literal
  // source path (including its dots) inside an inline table.
  const command = `{type="command",command=${JSON.stringify(handler.command)},timeout=${handler.timeout}}`;
  const group = `{matcher=${JSON.stringify(matcher)},hooks=[${command}]}`;
  const state = `{${JSON.stringify(key)}={trusted_hash=${JSON.stringify(trustedHash)}}}`;
  return [
    "-c", "features.hooks=true",
    "-c", `hooks={PreToolUse=[${group}],state=${state}}`,
    ...Object.entries(set).flatMap(([name, value]) => ["-c", `shell_environment_policy.set.${name}=${JSON.stringify(value)}`]),
  ];
}

async function findLocalRtk(pathValue: string | undefined): Promise<string | undefined> {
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

export const CODEX_RTK_REMOTE_PROBE = `rtk_path=$(command -v rtk) && case "$rtk_path" in
  /*) test -f "$rtk_path" && test -x "$rtk_path" && printf '\\000%s\\000' "$rtk_path";;
  *) exit 1;;
esac`;

export function remoteRtkExecutable(result: { exitCode: number | null; timedOut: boolean; stdout: string }): string | undefined {
  if (result.exitCode !== 0 || result.timedOut) return undefined;
  return result.stdout.match(/\0(\/[^\0]+)\0/)?.[1];
}

export async function resolveCodexRtk(input: {
  path?: string;
  probeRemote?: () => Promise<string | undefined>;
  onLog: (stream: "stderr", message: string) => void | Promise<void>;
}): Promise<string | undefined> {
  if (process.env[CODEX_RTK_SETTING] !== "1") return undefined;
  const executable = input.probeRemote
    ? await input.probeRemote().catch(() => undefined)
    : await findLocalRtk(input.path);
  if (!executable) await input.onLog("stderr", MISSING);
  return executable;
}
