import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { AGENT_OBSERVABILITY_ENV_KEYS } from "./agent-observability.js";

const SECRET_NAME = /key|secret|token/i;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PAPERCLIP_ENV_KEY_RE = /^PAPERCLIP_/i;
const PROVIDER_ONLY_KEYS: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY", "CODEX_API_KEY", "PAPERCLIP_AI_PROVIDER_KEY",
  ...AGENT_OBSERVABILITY_ENV_KEYS,
]);
const IDENTITY_KEYS = ["PAPERCLIP_AGENT_KEY_ID", "PAPERCLIP_AGENT_PUBLIC_KEY", "PAPERCLIP_AGENT_PRIVATE_KEY"];
// Paperclip's gh and git launchers in the shell fetch the run's GitHub credential with this capability.
const GITHUB_LAUNCHER_KEYS = ["PAPERCLIP_GITHUB_BROKER_TOKEN", "PAPERCLIP_GITHUB_BRIDGE_TOKEN"];

export interface CodexProjectShellEnvConflict {
  configPath: string;
  variables: string[];
  source?: "project_config" | "cli_config";
}

export interface CodexProjectConfigFile {
  configPath: string;
  content: string;
}

export type RemoteCodexProjectConfigReadResult =
  | { ok: true; files: CodexProjectConfigFile[]; unreadablePath: string | null }
  | { ok: false };

export const CODEX_PROJECT_CONFIG_PROBE_START_MARKER = "__PAPERCLIP_CODEX_PROJECT_CONFIG_START__";
export const CODEX_PROJECT_CONFIG_PROBE_END_MARKER = "__PAPERCLIP_CODEX_PROJECT_CONFIG_END__";

const CODEX_CLI_OTHER_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-m",
  "--model",
  "-p",
  "--profile",
  "-s",
  "--sandbox",
  "-a",
  "--ask-for-approval",
  "-i",
  "--image",
  "-o",
  "--output-last-message",
  "--output-schema",
  "--add-dir",
  "--color",
  "--local-provider",
]);

const CODEX_CLI_NON_CONFIG_VALUE_FLAGS = new Set([
  "-C",
  "--cd",
  "-m",
  "--model",
  "-p",
  "--profile",
  "-s",
  "--sandbox",
  "-a",
  "--ask-for-approval",
  "-i",
  "--image",
  "-o",
  "--output-last-message",
  "--output-schema",
  "--add-dir",
  "--color",
  "--local-provider",
]);

const CODEX_CLI_UNQUOTED_SHELL_ENV_SET_RE =
  /^\s*(?:profiles\.(?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\.)?shell_environment_policy\.set\.(?:"(PAPERCLIP_[^"]+)"|'(PAPERCLIP_[^']+)'|(PAPERCLIP_[A-Za-z0-9_]*))\s*=/i;

function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/** Extract directory overrides passed to Codex CLI via --cd / -C (stopping at `--`). */
export function extractCodexCliDirectoryOverrides(cliArgs: readonly string[]): string[] {
  const dirs: string[] = [];
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i]!;
    if (arg === "--") break;
    if (arg === "--cd" || arg === "-C") {
      const next = cliArgs[i + 1];
      if (typeof next === "string") {
        const trimmed = next.trim();
        if (trimmed.length > 0) dirs.push(trimmed);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--cd=")) {
      const value = arg.slice("--cd=".length).trim();
      if (value.length > 0) dirs.push(value);
      continue;
    }
    if (arg.startsWith("-C=")) {
      const value = arg.slice("-C=".length).trim();
      if (value.length > 0) dirs.push(value);
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      const value = arg.slice(2).trim();
      if (value.length > 0) dirs.push(value);
      continue;
    }
    if (CODEX_CLI_OTHER_VALUE_FLAGS.has(arg)) {
      i += 1;
    }
  }
  return dirs;
}

/** Extract `-c` / `--config` override expressions passed to Codex CLI (stopping at `--`). */
export function extractCodexCliConfigOverrides(cliArgs: readonly string[]): string[] {
  const overrides: string[] = [];
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i]!;
    if (arg === "--") break;
    if (arg === "-c" || arg === "--config") {
      const next = cliArgs[i + 1];
      if (typeof next === "string") {
        const trimmed = next.trim();
        if (trimmed.length > 0) overrides.push(trimmed);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length).trim();
      if (value.length > 0) overrides.push(value);
      continue;
    }
    if (arg.startsWith("-c=")) {
      const value = arg.slice("-c=".length).trim();
      if (value.length > 0) overrides.push(value);
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      const value = arg.slice(2).trim();
      if (value.length > 0) overrides.push(value);
      continue;
    }
    if (CODEX_CLI_NON_CONFIG_VALUE_FLAGS.has(arg)) {
      i += 1;
    }
  }
  return overrides;
}

/** Detect PAPERCLIP_* variable names set via CLI `-c` / `--config` shell_environment_policy.set overrides.
 * Never returns values so secrets cannot leak into diagnostics.
 */
export function findPaperclipShellEnvOverrideInCodexCliArgs(
  cliArgs: readonly string[],
): CodexProjectShellEnvConflict | null {
  const found = new Set<string>();
  for (const override of extractCodexCliConfigOverrides(cliArgs)) {
    for (const key of findPaperclipShellEnvOverrideKeysInCodexConfig(override)) {
      found.add(key);
    }
    const bareMatch = CODEX_CLI_UNQUOTED_SHELL_ENV_SET_RE.exec(override);
    const bareKey = bareMatch?.[1] ?? bareMatch?.[2] ?? bareMatch?.[3];
    if (bareKey) {
      found.add(bareKey);
    }
  }
  if (found.size === 0) return null;
  return {
    configPath: "CLI --config override",
    variables: [...found].sort(),
    source: "cli_config",
  };
}

/** Resolve the deduplicated list of directories whose project .codex/config.toml
 * hierarchy must be inspected: baseCwd plus any `--cd` / `-C` directory overrides.
 */
export function resolveCodexProjectInspectionDirectories(
  baseCwd: string,
  cliArgs: readonly string[],
  pathStyle: "native" | "posix" = "native",
): string[] {
  const resolveDir = pathStyle === "posix" ? path.posix.resolve : path.resolve;
  const resolvedBase = resolveDir(baseCwd);
  const dirs = new Set<string>([resolvedBase]);
  for (const override of extractCodexCliDirectoryOverrides(cliArgs)) {
    dirs.add(resolveDir(resolvedBase, override));
  }
  return [...dirs];
}

async function hasGitMarker(directory: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

async function resolveCodexProjectDirectoriesFromStart(startDir: string): Promise<string[]> {
  const ancestors: string[] = [];
  let current = startDir;
  for (;;) {
    ancestors.push(current);
    if (await hasGitMarker(current)) {
      return ancestors.reverse();
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return [startDir];
    }
    current = parent;
  }
}

async function resolveCodexProjectDirectories(cwd: string): Promise<string[]> {
  const logicalStart = path.resolve(cwd);
  const dirs = await resolveCodexProjectDirectoriesFromStart(logicalStart);
  const realStart = await fs.realpath(logicalStart).catch(() => null);
  if (realStart && realStart !== logicalStart) {
    const seen = new Set(dirs);
    for (const dir of await resolveCodexProjectDirectoriesFromStart(realStart)) {
      if (!seen.has(dir)) {
        seen.add(dir);
        dirs.push(dir);
      }
    }
  }
  return dirs;
}

function collectPaperclipKeysFromPolicy(policy: unknown, found: Set<string>): void {
  if (!isPlainRecord(policy)) return;
  const setTable = policy.set;
  if (!isPlainRecord(setTable)) return;
  for (const key of Object.keys(setTable)) {
    if (PAPERCLIP_ENV_KEY_RE.test(key)) {
      found.add(key);
    }
  }
}

/** Return sorted PAPERCLIP_* variable names set via shell_environment_policy.set in a Codex config.toml.
 * Never reads or returns values so secrets cannot leak into diagnostics.
 */
export function findPaperclipShellEnvOverrideKeysInCodexConfig(tomlContent: string): string[] {
  let parsed: unknown;
  try {
    parsed = parseToml(tomlContent);
  } catch {
    return [];
  }
  if (!isPlainRecord(parsed)) return [];

  const found = new Set<string>();
  collectPaperclipKeysFromPolicy(parsed.shell_environment_policy, found);
  if (isPlainRecord(parsed.profiles)) {
    for (const profile of Object.values(parsed.profiles)) {
      if (isPlainRecord(profile)) {
        collectPaperclipKeysFromPolicy(profile.shell_environment_policy, found);
      }
    }
  }
  return [...found].sort();
}

/** Inspect decoded project .codex/config.toml files in order and return the first conflict. */
export function findCodexProjectShellEnvConflictInFiles(
  files: readonly CodexProjectConfigFile[],
): CodexProjectShellEnvConflict | null {
  for (const file of files) {
    const variables = findPaperclipShellEnvOverrideKeysInCodexConfig(file.content);
    if (variables.length > 0) {
      return { configPath: file.configPath, variables, source: "project_config" };
    }
  }
  return null;
}

/** Walk project .codex/config.toml files from the repository root down to cwd (matching Codex)
 * and report the first file whose shell_environment_policy.set names any PAPERCLIP_* variable.
 */
export async function findCodexProjectShellEnvConflict(
  cwd: string,
): Promise<CodexProjectShellEnvConflict | null> {
  const directories = await resolveCodexProjectDirectories(cwd);
  for (const directory of directories) {
    const configPath = path.join(directory, ".codex", "config.toml");
    let content: string;
    try {
      content = await fs.readFile(configPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
        continue;
      }
      throw error;
    }
    const variables = findPaperclipShellEnvOverrideKeysInCodexConfig(content);
    if (variables.length > 0) {
      return { configPath, variables, source: "project_config" };
    }
  }
  return null;
}

/** Inspect multiple local project directories (e.g. cwd plus --cd / -C overrides)
 * and return the first conflict found.
 */
export async function findCodexProjectShellEnvConflictInDirectories(
  directories: readonly string[],
): Promise<CodexProjectShellEnvConflict | null> {
  for (const directory of directories) {
    const conflict = await findCodexProjectShellEnvConflict(directory);
    if (conflict) return conflict;
  }
  return null;
}

/** Build a POSIX shell command that walks each target directory from its git root down to the
 * directory (matching Codex project config discovery) and emits base64-encoded `.codex/config.toml`
 * records wrapped in sentinel lines.
 */
export function buildRemoteCodexProjectConfigReadCommand(
  remoteDirectories: readonly string[],
): string {
  const script = [
    "set -eu",
    "emit_config() {",
    '  cfg="${1%/}/.codex/config.toml"',
    '  if [ -e "$cfg" ] && [ ! -d "$cfg" ]; then',
    '    if [ ! -r "$cfg" ]; then',
    "      p=$(printf '%s' \"$cfg\" | base64 | tr -d '\\r\\n')",
    "      printf 'UNREADABLE %s\\n' \"$p\"",
    "      return 0",
    "    fi",
    '    if [ -f "$cfg" ]; then',
    "      p=$(printf '%s' \"$cfg\" | base64 | tr -d '\\r\\n')",
    "      c=$(base64 < \"$cfg\" | tr -d '\\r\\n')",
    "      printf 'FILE %s %s\\n' \"$p\" \"$c\"",
    "    fi",
    "  fi",
    "}",
    "walk_to_git_root() {",
    '  if [ -e "${1%/}/.git" ] || [ -L "${1%/}/.git" ]; then',
    '    emit_config "$1"',
    "    return 0",
    "  fi",
    '  if [ "$(dirname -- "$1")" = "$1" ]; then',
    "    return 1",
    "  fi",
    '  if walk_to_git_root "$(dirname -- "$1")"; then',
    '    emit_config "$1"',
    "    return 0",
    "  fi",
    "  return 1",
    "}",
    `printf '%s\\n' ${posixShellQuote(CODEX_PROJECT_CONFIG_PROBE_START_MARKER)}`,
    'for raw_dir in "$@"; do',
    '  case "$raw_dir" in /*) ;; *) continue ;; esac',
    '  walk_to_git_root "$raw_dir" || emit_config "$raw_dir"',
    '  if [ -d "$raw_dir" ]; then',
    '    real_dir=$(CDPATH= cd -- "$raw_dir" 2>/dev/null && pwd -P) || real_dir=""',
    '    if [ -n "$real_dir" ] && [ "$real_dir" != "$raw_dir" ]; then',
    '      walk_to_git_root "$real_dir" || emit_config "$real_dir"',
    "    fi",
    "  fi",
    "done",
    `printf '%s\\n' ${posixShellQuote(CODEX_PROJECT_CONFIG_PROBE_END_MARKER)}`,
  ].join("\n");
  const quotedDirs = remoteDirectories.map((dir) => posixShellQuote(dir));
  return `sh -c ${posixShellQuote(script)} paperclip-codex-project-config${quotedDirs.length > 0 ? ` ${quotedDirs.join(" ")}` : ""}`;
}

/** Parse output produced by `buildRemoteCodexProjectConfigReadCommand`. */
export function parseRemoteCodexProjectConfigReadOutput(
  stdout: string,
): RemoteCodexProjectConfigReadResult {
  const lines = stdout.split(/\r?\n/);
  const startIndex = lines.findIndex((line) => line === CODEX_PROJECT_CONFIG_PROBE_START_MARKER);
  if (startIndex < 0) return { ok: false };
  const endIndex = lines.findIndex(
    (line, index) => index > startIndex && line === CODEX_PROJECT_CONFIG_PROBE_END_MARKER,
  );
  if (endIndex < 0) return { ok: false };

  const files: CodexProjectConfigFile[] = [];
  const seenPaths = new Set<string>();
  let unreadablePath: string | null = null;
  for (let i = startIndex + 1; i < endIndex; i += 1) {
    const line = lines[i]!;
    if (!line) continue;
    if (line.startsWith("UNREADABLE ")) {
      const encodedPath = line.slice("UNREADABLE ".length).trim();
      if (!encodedPath) return { ok: false };
      unreadablePath ??= Buffer.from(encodedPath, "base64").toString("utf8");
      continue;
    }
    if (line.startsWith("FILE ")) {
      const rest = line.slice("FILE ".length);
      const separator = rest.indexOf(" ");
      if (separator <= 0) return { ok: false };
      const encodedPath = rest.slice(0, separator);
      const encodedContent = rest.slice(separator + 1);
      const configPath = Buffer.from(encodedPath, "base64").toString("utf8");
      if (!configPath.startsWith("/")) return { ok: false };
      if (seenPaths.has(configPath)) continue;
      seenPaths.add(configPath);
      files.push({
        configPath,
        content: encodedContent ? Buffer.from(encodedContent, "base64").toString("utf8") : "",
      });
      continue;
    }
    return { ok: false };
  }
  return { ok: true, files, unreadablePath };
}

export function formatCodexProjectShellEnvConflictError(
  conflict: CodexProjectShellEnvConflict,
): string {
  const label = conflict.variables.length === 1 ? "variable" : "variables";
  const sourceLabel = conflict.source === "cli_config"
    ? "Codex CLI --config override"
    : `Codex project config "${conflict.configPath}"`;
  return (
    `${sourceLabel} cannot set Paperclip environment ${label} ` +
    `${conflict.variables.join(", ")} in shell_environment_policy.set. ` +
    `Remove PAPERCLIP_* entries from shell_environment_policy.set before running codex_local.`
  );
}

/** Only resolved adapter configuration can opt a service secret into shell access.
 * The launch environment here is Paperclip-built, never ambient process.env.
 * Return names only: values must stay out of provider config and argv.
 */
export function codexShellEnvironmentKeys(
  environment: Record<string, string>,
  configuredEnvironment: Record<string, unknown>,
  hasAgentIdentity: boolean,
): string[] {
  const configuredSecrets = new Set(Object.entries(configuredEnvironment)
    .filter(([key, value]) => ENVIRONMENT_NAME.test(key) && typeof value === "string" && typeof environment[key] === "string"
      && !/^PAPERCLIP_(?:GITHUB_|RUNNER_|NATIVE_|ACPX_)/i.test(key)
      && SECRET_NAME.test(key) && !PROVIDER_ONLY_KEYS.has(key.toUpperCase()))
    .map(([key]) => key));
  return [...new Set([
    "PATH", "HOME", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP", "CODEX_HOME",
    // Certificate-trust names stay inheritable even when the launch environment
    // does not carry them yet: sandboxes inject the values at execution time.
    "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "DENO_CERT", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
    ...Object.keys(environment).filter(key => ENVIRONMENT_NAME.test(key) && !PROVIDER_ONLY_KEYS.has(key.toUpperCase())
      && (key === "PAPERCLIP_API_KEY" || configuredSecrets.has(key) || !SECRET_NAME.test(key))),
    ...GITHUB_LAUNCHER_KEYS.filter(key => environment[key]),
    ...(hasAgentIdentity ? IDENTITY_KEYS : []),
  ])].sort();
}
