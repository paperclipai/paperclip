import { AGENT_OBSERVABILITY_ENV_KEYS } from "./agent-observability.js";

const SECRET_NAME = /key|secret|token/i;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROVIDER_ONLY_KEYS: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY", "CODEX_API_KEY", "PAPERCLIP_AI_PROVIDER_KEY",
  ...AGENT_OBSERVABILITY_ENV_KEYS,
]);
const IDENTITY_KEYS = ["PAPERCLIP_AGENT_KEY_ID", "PAPERCLIP_AGENT_PUBLIC_KEY", "PAPERCLIP_AGENT_PRIVATE_KEY"];
// Paperclip's gh and git launchers in the shell fetch the run's GitHub credential with this capability.
const GITHUB_LAUNCHER_KEYS = ["PAPERCLIP_GITHUB_BROKER_TOKEN", "PAPERCLIP_GITHUB_BRIDGE_TOKEN"];

/** Retain the host's Windows platform paths for local Codex sandbox launches.
 * Do not project arbitrary host variables or forward host paths to remote runners.
 */
export function codexWindowsPlatformEnvironment(
  environment: Record<string, string>,
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  isRemote: boolean,
): Record<string, string> {
  if (platform !== "win32" || isRemote) return {};
  const allowed = new Set(["SYSTEMROOT", "WINDIR", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA"]);
  const present = new Set(Object.keys(environment).map((key) => key.toUpperCase()));
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    const name = key.toUpperCase();
    if (allowed.has(name) && !present.has(name) && typeof value === "string" && value.trim()) {
      result[key] = value;
      present.add(name);
    }
  }
  return result;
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
