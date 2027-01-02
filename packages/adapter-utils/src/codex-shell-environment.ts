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
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

async function hasGitMarker(directory: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

async function resolveCodexProjectDirectories(cwd: string): Promise<string[]> {
  const startDir = path.resolve(cwd);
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
      return { configPath, variables };
    }
  }
  return null;
}

export function formatCodexProjectShellEnvConflictError(
  conflict: CodexProjectShellEnvConflict,
): string {
  const label = conflict.variables.length === 1 ? "variable" : "variables";
  return (
    `Codex project config "${conflict.configPath}" cannot set Paperclip environment ${label} ` +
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
