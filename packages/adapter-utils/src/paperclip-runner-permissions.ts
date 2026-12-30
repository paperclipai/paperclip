export type PaperclipRunnerProvider =
  "codex" | "opencode" | "claude_managed" | "aws_agentcore" | "azure_foundry" | "acpx" | "openai_dot" | "grok_bot" | "claude_duet" | "muse" | "cursor_cloud";

export type CodexPermissionMode = "never" | "on-request" | "untrusted";
export type OpenCodePermissionMode = "allow" | "ask" | "deny";
export type AcpxPermissionMode = "approve-all" | "approve-paperclip" | "approve-reads" | "deny-all";

export type PaperclipRunnerPermissionMode =
  CodexPermissionMode | OpenCodePermissionMode | AcpxPermissionMode;

export const PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS = 1_800_000;
export const PAPERCLIP_RUNNER_IDLE_TIMEOUT_MAX_MS = 86_400_000;
export const PAPERCLIP_RUNNER_DEFAULT_MODELS = {
  codex: "gpt-6.1-sol",
  acpx: "claude-opus-5-5",
  opencode: "openrouter/deepseek/deepseek-v4-flash-0731",
} as const;
export const PAPERCLIP_RUNNER_DEFAULT_ACPX_GROK_MODEL = "grok-4.7" as const;

export interface PaperclipRunnerPermissionOption<
  TMode extends string = string,
> {
  value: TMode;
  label: string;
  description: string;
}

export type PaperclipRunnerPermissionCapability =
  | {
      configurable: true;
      configKey:
        "codexPermissionMode" | "opencodePermissionMode" | "acpxPermissionMode";
      defaultMode: PaperclipRunnerPermissionMode;
      options: readonly PaperclipRunnerPermissionOption<PaperclipRunnerPermissionMode>[];
      description: string;
    }
  | {
      configurable: false;
      defaultMode: "provider-managed";
      options: readonly [];
      description: string;
    };

/**
 * Control-plane catalog for Paperclip Runner permission UX and validation.
 * Runtime contracts validate the same native values again at the process
 * boundary; this catalog must remain browser-safe.
 */
export const PAPERCLIP_RUNNER_PERMISSION_CAPABILITIES = {
  codex: {
    configurable: true,
    configKey: "codexPermissionMode",
    defaultMode: "never",
    // `never` disables provider approval pauses; it does not disable the
    // runner's independent security boundary. Native Codex may use this mode
    // only through the root-denied, workspace-scoped, network-disabled, and
    // environment-allowlisted profile assembled by codex-security-config.ts.
    description:
      "Codex runs automatically inside a root-denied, workspace-scoped, network-disabled Paperclip environment.",
    options: [
      {
        value: "never",
        label: "Automatic (isolated)",
        description:
          "Run without Codex approval pauses while Paperclip keeps its independent workspace, network, and environment restrictions.",
      },
    ],
  },
  opencode: {
    configurable: true,
    configKey: "opencodePermissionMode",
    defaultMode: "allow",
    description:
      "Controls OpenCode tool permissions inside the assigned Paperclip environment.",
    options: [
      {
        value: "allow",
        label: "Full auto (allow)",
        description: "Allow OpenCode operations without approval pauses.",
      },
      {
        value: "ask",
        label: "Ask for permission",
        description: "Prompt before protected OpenCode operations.",
      },
      {
        value: "deny",
        label: "Deny operations",
        description: "Reject protected OpenCode operations.",
      },
    ],
  },
  claude_managed: {
    configurable: false,
    defaultMode: "provider-managed",
    options: [],
    description:
      "Claude Managed runs non-interactively under its qualified provider profile and Paperclip policy.",
  },
  aws_agentcore: {
    configurable: false,
    defaultMode: "provider-managed",
    options: [],
    description:
      "AWS AgentCore runs non-interactively under its qualified harness profile and Paperclip policy.",
  },
  azure_foundry: {
    configurable: false,
    defaultMode: "provider-managed",
    options: [],
    description:
      "Microsoft Foundry runs your deployed custom agent over Responses or A2A. Optional scoped Paperclip MCP tools retain company permissions.",
  },
  claude_duet: { configurable: false, defaultMode: "provider-managed", options: [], description: "Claude Duet uses the assigned Paperclip tools and its own apps. Anthropic manages the model. Usage and remote interruption are unavailable." },
  grok_bot: { configurable: false, defaultMode: "provider-managed", options: [], description: "Grok Bot uses first-party Paperclip tools and retains its native apps. Grok manages its model; spending, live steering, provider transcript streaming and remote interruption are unavailable." },
  muse: { configurable: false, defaultMode: "provider-managed", options: [], description: "Muse uses the admitted Paperclip tool catalog and its own approved tools. Provider usage is unavailable and remote stop is best effort." },
  openai_dot: { configurable: false, defaultMode: "provider-managed", options: [], description: "Dot uses the admitted Paperclip tool catalog. OpenAI manages its model and other tools; provider usage and global interruption are unavailable." },
  cursor_cloud: { configurable: false, defaultMode: "provider-managed", options: [], description: "Cursor manages commands and files in its cloud environment. Assigned Paperclip tools retain company permissions. Provider command approvals and verified model identity are unavailable." },
  acpx: {
    configurable: true,
    configKey: "acpxPermissionMode",
    defaultMode: "approve-all",
    description:
      "Controls ACPX agent operations inside the assigned Paperclip environment.",
    options: [
      {
        value: "approve-all",
        label: "Full auto (approve all)",
        description: "Approve ACPX operations without approval pauses.",
      },
      {
        value: "approve-paperclip",
        label: "Automatic Paperclip actions",
        description:
          "Automatically run assigned Paperclip planning and task tools, including reassignment. Company permissions and approval requirements still apply. Other operations require permission.",
      },
      {
        value: "approve-reads",
        label: "Allow Paperclip reads",
        description:
          "Automatically allow assigned Paperclip read tools. Other operations request a supported permission decision. Company permissions and execution boundaries still apply.",
      },
      {
        value: "deny-all",
        label: "Deny all",
        description: "Reject harness permission requests.",
      },
    ],
  },
} as const satisfies Record<
  PaperclipRunnerProvider,
  PaperclipRunnerPermissionCapability
>;

export function isPaperclipRunnerProvider(
  value: unknown,
): value is PaperclipRunnerProvider {
  return (
    value === "codex" ||
    value === "opencode" ||
    value === "claude_managed" ||
    value === "aws_agentcore" ||
    value === "azure_foundry" ||
    value === "acpx" || value === "openai_dot" || value === "grok_bot" || value === "claude_duet" || value === "muse" || value === "cursor_cloud"
  );
}

export function resolvePaperclipRunnerPermissionMode(
  provider: PaperclipRunnerProvider,
  value: unknown,
): PaperclipRunnerPermissionMode | "provider-managed" {
  const capability = PAPERCLIP_RUNNER_PERMISSION_CAPABILITIES[provider];
  if (!capability.configurable) return capability.defaultMode;
  return capability.options.some((option) => option.value === value)
    ? (value as PaperclipRunnerPermissionMode)
    : capability.defaultMode;
}

/** Native session behavior is independent of tool permission policy. */
export function resolvePaperclipRunnerCursorMode(
  provider: unknown,
  agent: unknown,
  value: unknown,
): "agent" | "plan" | "ask" | undefined {
  if (provider !== "acpx" || agent !== "cursor") {
    if (value !== undefined) throw new Error("acpxSessionMode is supported only for Cursor");
    return undefined;
  }
  if (value === undefined) return "agent";
  if (value === "agent" || value === "plan" || value === "ask") return value;
  throw new Error("Cursor session mode must be agent, plan, or ask");
}

export function resolvePaperclipRunnerModel(
  provider: keyof typeof PAPERCLIP_RUNNER_DEFAULT_MODELS,
  value: unknown,
): string {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : PAPERCLIP_RUNNER_DEFAULT_MODELS[provider];
}

export const PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV = "PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_MS";
export const PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_MIN_MS = 30_000;
export const PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_MAX_MS = 1_800_000;

export function resolveDefaultPaperclipRunnerIdleTimeoutMs(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): number {
  const raw = env[PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS;
  }
  return Math.min(
    PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_MAX_MS,
    Math.max(PAPERCLIP_RUNNER_WARM_IDLE_TIMEOUT_MIN_MS, parsed),
  );
}

export function resolvePaperclipRunnerIdleTimeoutMs(
  value: unknown,
  defaultMs = PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS,
): number {
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= PAPERCLIP_RUNNER_IDLE_TIMEOUT_MAX_MS
  ) {
    return value;
  }
  return Number.isSafeInteger(defaultMs) &&
    defaultMs > 0 &&
    defaultMs <= PAPERCLIP_RUNNER_IDLE_TIMEOUT_MAX_MS
    ? defaultMs
    : PAPERCLIP_RUNNER_IDLE_TIMEOUT_DEFAULT_MS;
}

/**
 * Native providers that store no lifecycle so the server applies the product
 * default (warm on a local target for Codex and OpenCode; per-turn for Claude
 * until its follow-up relaunch is removed). Others keep an explicit per_turn.
 */
export function paperclipRunnerFollowsLifecycleDefault(config: Record<string, unknown>): boolean {
  return config.provider === "codex" || config.provider === "opencode"
    || (config.provider === "acpx" && config.acpxAgent === "claude");
}

/** Defaults for converting a local adapter; the operator may override the provider. */
export function paperclipRunnerTransitionConfig(
  previousAdapterType: string,
  previousModel: unknown,
  providerOverride?: unknown,
): Record<string, unknown> {
  if (previousAdapterType === "cursor_cloud" && (providerOverride === undefined || providerOverride === "cursor_cloud")) {
    return { provider: "cursor_cloud", model: typeof previousModel === "string" ? previousModel.trim() : "", lifecycleMode: "per_turn" };
  }
  const previousProvider =
    (["claude_local", "pi_local", "grok_local"].includes(previousAdapterType))
      ? "acpx"
      : previousAdapterType === "opencode_local"
        ? "opencode"
        : "codex";
  const provider =
    providerOverride === "codex" ||
    providerOverride === "opencode" ||
    providerOverride === "acpx"
      ? providerOverride
      : previousProvider;
  const converted: Record<string, unknown> = {
    provider,
    model: provider === "acpx" && previousAdapterType === "grok_local"
      ? typeof previousModel === "string" && previousModel.trim() && previousModel.trim() !== "grok-build" ? previousModel.trim() : PAPERCLIP_RUNNER_DEFAULT_ACPX_GROK_MODEL
      : provider === "acpx" && previousAdapterType === "pi_local"
      ? typeof previousModel === "string" ? previousModel.trim() : ""
      : resolvePaperclipRunnerModel(
      provider,
      provider === previousProvider ? previousModel : undefined,
    ),
    ...(provider === "acpx" ? { acpxAgent: previousAdapterType === "grok_local" ? "grok" : previousAdapterType === "pi_local" ? "pi" : "claude" } : {}),
    [PAPERCLIP_RUNNER_PERMISSION_CAPABILITIES[provider].configKey]:
      PAPERCLIP_RUNNER_PERMISSION_CAPABILITIES[provider].defaultMode,
  };
  return paperclipRunnerFollowsLifecycleDefault(converted) ? converted : { ...converted, lifecycleMode: "per_turn" };
}

/** Old ACPX Codex agent settings use native Codex on their next configuration write. */
export function normalizeLegacyRunnerProvider(
  config: Record<string, unknown>,
): Record<string, unknown> {
  if (config.provider !== "acpx" || config.acpxAgent !== "codex") return config;
  const {
    acpxAgent: _agent,
    acpxPermissionMode: _permission,
    ...rest
  } = config;
  return { ...rest, provider: "codex", codexPermissionMode: "never" };
}

/** Qualification is a release property, never an operator-configurable bypass. */
export const PAPERCLIP_RUNNER_ACPX_PROFILES = Object.freeze([
  { value: "grok", label: "Grok Build", qualified: true, credentialEnvironment: ["XAI_API_KEY"] },
  { value: "claude", label: "Claude", qualified: true, credentialEnvironment: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] },
  { value: "cursor", label: "Cursor", qualified: true, credentialEnvironment: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"] },
  { value: "copilot", label: "GitHub Copilot", qualified: true, credentialEnvironment: ["COPILOT_GITHUB_TOKEN"] },
  { value: "pi", label: "Pi", qualified: true, credentialEnvironment: ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"] },
  { value: "kimi", label: "Kimi Code", qualified: true, credentialEnvironment: ["KIMI_API_KEY"] },
  { value: "antigravity", label: "Google Antigravity", qualified: true, credentialEnvironment: ["GEMINI_API_KEY"] },
] as const);

/** Exact Pi native thinking levels; aliases that silently clamp are not configuration. */
export type PaperclipRunnerPiThinkingLevel = "off" | "low" | "high" | "max";
export function resolvePaperclipRunnerPiThinkingLevel(provider: unknown, agent: unknown, value: unknown): PaperclipRunnerPiThinkingLevel | undefined {
  if (provider !== "acpx" || agent !== "pi") {
    if (value !== undefined) throw new Error("piThinkingLevel is supported only for Pi");
    return undefined;
  }
  if (value === undefined) return "low";
  if (value === "off" || value === "low" || value === "high" || value === "max") return value;
  throw new Error("Pi thinking level must be off, low, high, or max");
}
