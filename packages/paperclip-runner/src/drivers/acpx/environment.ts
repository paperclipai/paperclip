import { isOpenRouterUrl, openRouterClaudeHeaders } from "../openrouter-attribution.js";
import { sanitizeAntigravityEnvironment } from "./antigravity-environment.js";
import { claudeGatewayRetryEnvironment } from "./claude-gateway-retry.js";
import { providerObservabilityEnvironment } from "../agent-observability.js";
import { CERTIFICATE_ENVIRONMENT_KEYS, CONFIGURED_ENVIRONMENT_KEYS, configuredEnvironment, configuredEnvironmentKeys } from "../../configured-environment.js";
import { PI_CREDENTIAL_NAMES, PI_GENERAL_IAM_CREDENTIAL_NAMES, piCredentialNames } from "./pi-provider-config.js";
import { PRECONFIGURED_HOME_KEYS, PRECONFIGURED_IDENTITY_KEYS, preconfiguredIdentityEnvironment, usesPreconfiguredHome } from "../preconfigured-home.js";
import type { QualifiedAcpxAgent } from "./qualified-profiles.js";

export const ACPX_CREDENTIAL_BINDING_ENV = "PAPERCLIP_ACPX_CREDENTIAL_BINDING";
export const ACPX_CREDENTIAL_NAMES: Readonly<Record<QualifiedAcpxAgent, readonly string[]>> = {
  antigravity: ["GEMINI_API_KEY", "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET"],
  grok: ["XAI_API_KEY"],
  kimi: ["KIMI_API_KEY"],
  pi: PI_CREDENTIAL_NAMES,
  cursor: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"],
  copilot: ["COPILOT_GITHUB_TOKEN"],
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "PAPERCLIP_AI_PROVIDER_KEY"],
};
/** Enables Claude Code's TaskCreate/TaskUpdate tools, which feed the native plan. */
export const CLAUDE_TODO_TOOLS_ENV = "CLAUDE_CODE_ENABLE_TODO_TOOLS";
export const CLAUDE_CRON_DISABLE_ENV = "CLAUDE_CODE_DISABLE_CRON";
export const CLAUDE_ROUTING_ENV_KEYS =["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_USE_BEDROCK", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_EC2_METADATA_DISABLED", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"] as const;

/** Keep the task projection consistent when excluding general IAM from Pi. */
function removePiIamCredentials(environment: NodeJS.ProcessEnv): void {
  const names = configuredEnvironmentKeys(environment);
  for (const name of PI_GENERAL_IAM_CREDENTIAL_NAMES) delete environment[name];
  if (environment[CONFIGURED_ENVIRONMENT_KEYS] !== undefined) {
    environment[CONFIGURED_ENVIRONMENT_KEYS] = JSON.stringify(names.filter(name => !PI_GENERAL_IAM_CREDENTIAL_NAMES.includes(name)));
  }
}

function removeKimiRuntimeOverrides(environment: NodeJS.ProcessEnv): void {
  const isOverride = (name: string) => /^KIMI_MODEL_/.test(name.toUpperCase())
    || ["KIMI_SECONDARY_MODEL", "KIMI_CODE_HOME"].includes(name.toUpperCase());
  const names = configuredEnvironmentKeys(environment);
  for (const name of Object.keys(environment)) if (isOverride(name)) delete environment[name];
  if (environment[CONFIGURED_ENVIRONMENT_KEYS] !== undefined) {
    environment[CONFIGURED_ENVIRONMENT_KEYS] = JSON.stringify(names.filter(name => !isOverride(name)));
  }
}

const isCandidate = (agent: QualifiedAcpxAgent) => agent === "pi" || agent === "cursor" || agent === "copilot" || agent === "kimi" || agent === "antigravity";

/** Mint only at the controller's explicit task-environment boundary, never by copying a marker. */
export function createAcpxCredentialBinding(
  environment: NodeJS.ProcessEnv | undefined,
  agent: QualifiedAcpxAgent,
  sessionId: string,
): string | undefined {
  if (!isCandidate(agent)) return undefined;
  return JSON.stringify({
    schema: "paperclip.acpx_credential_binding.v1", agent, sessionId,
    names: (agent === "pi" ? piCredentialNames(environment) : ACPX_CREDENTIAL_NAMES[agent]).filter(name => environment !== undefined
      && Object.hasOwn(environment, name) && Boolean(environment[name]?.trim())),
  });
}

/** process.env at the sidecar is not itself proof of a task credential binding. */
export function createAcpxSidecarHostEnvironment(
  environment: NodeJS.ProcessEnv,
  agent: QualifiedAcpxAgent,
  sessionId: string,
): NodeJS.ProcessEnv {
  if (!isCandidate(agent)) return environment;
  const invalid = () => new Error("Candidate ACPX credentials require an explicit matching session binding");
  const raw = environment[ACPX_CREDENTIAL_BINDING_ENV];
  const credentialNames = agent === "pi" ? piCredentialNames(environment) : ACPX_CREDENTIAL_NAMES[agent];
  let names: string[] = [];
  if (raw !== undefined) {
    if (Buffer.byteLength(raw) > 4_096) throw invalid();
    let binding: unknown;
    try { binding = JSON.parse(raw); } catch { throw invalid(); }
    if (binding === null || typeof binding !== "object" || Array.isArray(binding)) throw invalid();
    const value = binding as Record<string, unknown>;
    if (Object.keys(value).sort().join(",") !== "agent,names,schema,sessionId"
      || value.schema !== "paperclip.acpx_credential_binding.v1" || value.agent !== agent
      || value.sessionId !== sessionId || !Array.isArray(value.names)
      || value.names.length > credentialNames.length
      || value.names.some(name => typeof name !== "string" || !credentialNames.includes(name))
      || new Set(value.names).size !== value.names.length) throw invalid();
    names = value.names as string[];
  }
  const result = { ...environment };
  delete result[ACPX_CREDENTIAL_BINDING_ENV];
  for (const name of credentialNames) {
    if (names.includes(name)) {
      if (!Object.hasOwn(environment, name) || !environment[name]?.trim()) throw invalid();
    } else {
      if (environment[name]?.trim()) throw invalid();
      delete result[name];
    }
  }
  if (agent === "pi") removePiIamCredentials(result);
  if (agent === "kimi") removeKimiRuntimeOverrides(result);
  if (agent === "antigravity") sanitizeAntigravityEnvironment(result);
  return result;
}

declare const sanitizedAcpxSpawnInputBrand: unique symbol;

/**
 * Opaque child-process input produced only after the host environment crosses
 * the ACPX credential allowlist. Future ACPX launchers accept this boundary
 * object rather than an arbitrary `process.env`-shaped value.
 */
export interface SanitizedAcpxSpawnInput {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly [sanitizedAcpxSpawnInputBrand]: true;
}

/**
 * Build the only host-environment input that may cross an ACPX child-process
 * launch boundary. Agent-specific homes are added by the later runtime sandbox;
 * Paperclip transport and native MCP credentials are never inherited from the
 * host process.
 */
export function createSanitizedAcpxSpawnInput(
  environment: NodeJS.ProcessEnv | undefined,
  agent: QualifiedAcpxAgent,
): SanitizedAcpxSpawnInput {
  const source = agent === "claude" && environment?.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME !== undefined
    ? { ...environment, CLAUDE_CONFIG_DIR: environment.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME }
    : environment ?? process.env;
  const candidate = isCandidate(agent);
  const result: NodeJS.ProcessEnv = { ...configuredEnvironment(environment), ...providerObservabilityEnvironment(environment, agent) };
  const credentialNames = agent === "pi" ? piCredentialNames(environment) : ACPX_CREDENTIAL_NAMES[agent];
  const allowAccountIdentity = usesPreconfiguredHome(source)
    || (agent === "claude" && Boolean(environment?.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME));
  if (allowAccountIdentity) {
    preconfiguredIdentityEnvironment(source, { fallbackToHostUser: false });
  }
  const allowed = new Set([
    ...CERTIFICATE_ENVIRONMENT_KEYS,
    "PATH",
    "LANG",
    "LANGUAGE",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
    "RUST_BACKTRACE",
    "PAPERCLIP_RUNTIME_NOTIFICATION_CONTEXT",
    "PAPERCLIP_RUNTIME_NOTIFICATION_HELPER",
    ...(environment === undefined ? [] : ["PAPERCLIP_AGENT_KEY_ID", "PAPERCLIP_AGENT_PUBLIC_KEY", "PAPERCLIP_AGENT_PRIVATE_KEY"]),
    ...credentialNames,
    ...(agent === "claude" ? CLAUDE_ROUTING_ENV_KEYS : []),
    // The environment owner supplies helper paths, not a replacement provider executable.
    ...(agent === "claude" && environment !== undefined ? ["MCP_TOOL_TIMEOUT"] : []),
    ...(agent === "claude" && environment?.PAPERCLIP_GITHUB_LAUNCHER_DIR?.trim()
      ? ["BASH_ENV", "ZDOTDIR", "GH_CONFIG_DIR", "PAPERCLIP_GITHUB_LAUNCHER_DIR",
        "PAPERCLIP_GITHUB_BROKER_URL", "PAPERCLIP_GITHUB_BROKER_TOKEN", "PAPERCLIP_GITHUB_BRIDGE_TOKEN"] : []),
    ...(usesPreconfiguredHome(source)
      ? [...PRECONFIGURED_HOME_KEYS, ...PRECONFIGURED_IDENTITY_KEYS, "PAPERCLIP_RUNNER_HOME_MODE", "ACPX_CLAUDE_INCLUDE_USER_SETTINGS"]
      : []),
    ...(agent === "claude" && environment?.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME
      ? [...PRECONFIGURED_HOME_KEYS, ...PRECONFIGURED_IDENTITY_KEYS, "PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME"] : []),
  ]);
  let retainedBytes = 0;
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string") continue;
    // Candidate credentials must be explicitly bound to this run. Locale and
    // transport settings may come from the host; login state never does.
    if (candidate && environment === undefined && credentialNames.includes(key)) continue;
    if (!allowed.has(key) && !/^LC_[A-Z0-9_]{1,32}$/.test(key)) continue;
    if (key.includes("\0") || value.includes("\0")) {
      throw new Error("ACPX environment contains a null byte");
    }
    const entryBytes = Buffer.byteLength(key) + Buffer.byteLength(value);
    if (entryBytes > 64 * 1024 || retainedBytes + entryBytes > 256 * 1024) {
      throw new Error("ACPX environment exceeds its bounded launch size");
    }
    retainedBytes += entryBytes;
    result[key] = value;
  }
  if (agent === "pi") removePiIamCredentials(result);
  if (agent === "kimi") removeKimiRuntimeOverrides(result);
  if (agent === "antigravity") sanitizeAntigravityEnvironment(result);
  // The controller-to-sidecar document is staged under a lifetime fence. The
  // native child receives the private token file, never its launch document.
  if (agent === "antigravity") delete result.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET;
  // Headless Claude Code withholds its task-list tools from current models.
  // Paperclip renders that list as the turn plan (ACP `plan` -> `plan.updated`),
  // so the launcher owns this value; a host setting cannot switch it off.
  if (agent === "claude") result[CLAUDE_TODO_TOOLS_ENV] = "1";
  if (agent === "claude") result[CLAUDE_CRON_DISABLE_ENV] = "1";
  // An explicitly supplied lower gateway retry limit must survive the
  // sanitized launch projection. Project only the normalized number, never
  // the raw caller value, and never inherit an ambient override.
  if (agent === "claude" && environment !== undefined && Object.hasOwn(environment, "CLAUDE_CODE_MAX_RETRIES")) {
    const policy = claudeGatewayRetryEnvironment({
      ...result, CLAUDE_CODE_MAX_RETRIES: environment.CLAUDE_CODE_MAX_RETRIES,
    });
    if (policy.CLAUDE_CODE_MAX_RETRIES !== undefined) {
      result.CLAUDE_CODE_MAX_RETRIES = policy.CLAUDE_CODE_MAX_RETRIES;
    }
  }
  if (agent === "claude" && isOpenRouterUrl(result.ANTHROPIC_BASE_URL)) {
    result.ANTHROPIC_CUSTOM_HEADERS = openRouterClaudeHeaders(result.ANTHROPIC_CUSTOM_HEADERS);
  }
  return Object.freeze({
    env: Object.freeze(result),
  }) as SanitizedAcpxSpawnInput;
}
