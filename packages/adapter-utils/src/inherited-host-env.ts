// Closed projections of the Paperclip server environment that a spawned agent
// process may inherit. Agent processes run inside the long-lived Paperclip
// server process. A child needs a small amount of host context (PATH, locale,
// certificate/proxy settings, and provider authentication), but it must not
// inherit the server's complete environment. Server-only secrets such as
// DATABASE_URL, BETTER_AUTH_SECRET, or GH_TOKEN are never part of any
// projection. Explicit adapter/runtime env is merged later by the caller and is
// intentionally not restricted by these projections.
//
// This module is a leaf: it imports nothing from the package.

const INHERITED_HOST_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
]);

const INHERITED_LOCALE_ENV_KEY = /^LC_[A-Z0-9_]{1,32}$/;

type ProviderEnvKeyMap = Readonly<Record<string, ReadonlySet<string>>>;

// Provider authentication a host ACPX agent may inherit (ACP lane).
const ACPX_INHERITED_PROVIDER_ENV_KEYS: ProviderEnvKeyMap = {
  codex: new Set([
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
  ]),
  claude: new Set([
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_USE_BEDROCK",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_PROFILE",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
  ]),
  pi: new Set(["OPENROUTER_API_KEY"]),
  gemini: new Set([
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GENAI_USE_GCA",
  ]),
  kimi: new Set([
    "KIMI_API_KEY",
    "MOONSHOT_API_KEY",
    "KIMI_MODEL_NAME",
    "KIMI_MODEL_API_KEY",
    "KIMI_MODEL_BASE_URL",
    "KIMI_MODEL_PROVIDER_TYPE",
    "KIMI_CODE_HOME",
  ]),
  grok: new Set(["XAI_API_KEY"]),
};

// The LLM provider API keys that the ACPX lists above name.
const ACPX_PROVIDER_API_KEYS: readonly string[] = [
  ...new Set(
    Object.values(ACPX_INHERITED_PROVIDER_ENV_KEYS)
      .flatMap((keys) => [...keys])
      .filter((key) => key.endsWith("_API_KEY")),
  ),
];

// The credential names that the pinned Pi SDK reads. This list follows
// PI_CREDENTIAL_NAMES in packages/paperclip-runner/src/drivers/acpx/pi-provider-config.ts.
// It leaves out COPILOT_GITHUB_TOKEN (a GitHub credential) and
// PAPERCLIP_PI_PROVIDERS (Paperclip configuration that the server reads).
const PI_SDK_CREDENTIAL_ENV_KEYS: readonly string[] = [
    "OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_OAUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_CLOUD_API_KEY", "XAI_API_KEY",
    "GROQ_API_KEY", "CEREBRAS_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "NVIDIA_API_KEY",
    "AZURE_OPENAI_API_KEY", "AI_GATEWAY_API_KEY", "ZAI_API_KEY", "ZAI_CODING_CN_API_KEY",
    "MINIMAX_API_KEY", "MINIMAX_CN_API_KEY", "MOONSHOT_API_KEY", "HF_TOKEN",
    "FIREWORKS_API_KEY", "TOGETHER_API_KEY", "BASETEN_API_KEY", "OPENCODE_API_KEY",
    "KIMI_API_KEY", "META_API_KEY", "CLOUDFLARE_API_KEY", "XIAOMI_API_KEY",
    "XIAOMI_TOKEN_PLAN_CN_API_KEY", "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
    "XIAOMI_TOKEN_PLAN_SGP_API_KEY", "ANT_LING_API_KEY", "QWEN_TOKEN_PLAN_API_KEY",
    "QWEN_TOKEN_PLAN_CN_API_KEY", "TYPESAFE_API_KEY", "RADIUS_API_KEY",
    "AWS_BEARER_TOKEN_BEDROCK",
];

// Local-lane additions: keys a local CLI adapter's process reads from the
// inherited server environment beyond the ACPX map above, where dropping them
// would break a normal setup. The ACP lane never sees these.
const LOCAL_ADAPTER_INHERITED_PROVIDER_ENV_KEYS: ProviderEnvKeyMap = {
  // OpenCode providers read their API key from the environment when the config
  // sets no `apiKey`, and OpenCode resolves `{env:NAME}` placeholders in its
  // config from its own environment. The profile allows the provider API keys
  // that the ACPX lists name, plus OpenRouter and DeepSeek.
  opencode: new Set([
    ...ACPX_PROVIDER_API_KEYS,
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
  ]),
  // Pi discovers provider credentials from its environment.
  pi: new Set(PI_SDK_CREDENTIAL_ENV_KEYS),
  // grok-local leaves GROK_HOME unset when the company home has no usable
  // login, so the CLI falls back to the host GROK_HOME (or ~/.grok) (#13568).
  grok: new Set(["GROK_HOME"]),
  // cursor-local treats a host CURSOR_API_KEY as Cursor authentication for
  // local runs (environment test and billing detection).
  cursor: new Set(["CURSOR_API_KEY"]),
  // The Hermes environment test counts these host keys as provider auth.
  hermes: new Set([
    "ANTHROPIC_API_KEY",
    "OPENROUTER_API_KEY",
    "OPENAI_API_KEY",
    "ZAI_API_KEY",
    "KIMI_API_KEY",
    "MINIMAX_API_KEY",
  ]),
};

function providerEnvKeysFor(map: ProviderEnvKeyMap, profile: string | null | undefined): ReadonlySet<string> | null {
  if (!profile || !Object.hasOwn(map, profile)) return null;
  return map[profile] ?? null;
}

function projectOntoProviderKeys(
  env: NodeJS.ProcessEnv,
  providerKeySets: ReadonlyArray<ReadonlySet<string> | null>,
): Record<string, string> {
  const projected: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const normalizedKey = key.toUpperCase();
    const allowed =
      INHERITED_HOST_ENV_KEYS.has(normalizedKey) ||
      INHERITED_LOCALE_ENV_KEY.test(normalizedKey) ||
      providerKeySets.some((keys) => keys?.has(normalizedKey) === true);
    if (allowed) projected[key] = value;
  }
  return projected;
}

/**
 * Project an environment onto host context plus the ACPX provider keys of
 * `acpxAgent`. This is the ACP lane: local-lane additions are not included.
 */
export function projectAcpxHostEnvironment(
  env: NodeJS.ProcessEnv,
  acpxAgent: string,
): Record<string, string> {
  return projectOntoProviderKeys(env, [providerEnvKeysFor(ACPX_INHERITED_PROVIDER_ENV_KEYS, acpxAgent)]);
}

/**
 * Project an environment onto what a local adapter process may inherit: host
 * context, `LC_*`, and the provider keys of `profile` (its ACPX keys plus its
 * local-lane additions). Without a known profile only host context remains.
 * Keys match case-insensitively and keep their original spelling; only string
 * values are kept.
 */
export function projectInheritedHostEnvironment(
  env: NodeJS.ProcessEnv,
  profile?: string | null,
): Record<string, string> {
  return projectOntoProviderKeys(env, [
    providerEnvKeysFor(ACPX_INHERITED_PROVIDER_ENV_KEYS, profile),
    providerEnvKeysFor(LOCAL_ADAPTER_INHERITED_PROVIDER_ENV_KEYS, profile),
  ]);
}
