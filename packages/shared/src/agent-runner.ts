export type AgentRunnerChoice = "auto" | "paperclip" | "legacy";
export type AgentRunner = Exclude<AgentRunnerChoice, "auto">;

export interface AgentRunnerAvailability {
  supportedRunners: AgentRunner[];
  defaultRunner: AgentRunner;
}

export function paperclipRunnerProfileForHarness(harness: string): { provider: "codex" | "opencode" | "cursor_cloud" } | { provider: "acpx"; acpxAgent: "claude" | "pi" | "grok" } | undefined {
  if (harness === "codex_local") return { provider: "codex" };
  if (harness === "claude_local") return { provider: "acpx", acpxAgent: "claude" };
  if (harness === "pi_local") return { provider: "acpx", acpxAgent: "pi" };
  if (harness === "grok_local") return { provider: "acpx", acpxAgent: "grok" };
  if (harness === "opencode_local") return { provider: "opencode" };
  if (harness === "cursor_cloud") return { provider: "cursor_cloud" };
  return undefined;
}

/**
 * The lifecycle a new native agent stores. Codex, OpenCode and Claude store
 * none, so the server applies the product default (warm on a local target for
 * Codex and OpenCode). Other harnesses keep an explicit per_turn.
 */
export function paperclipRunnerCreationLifecycle(
  profile: NonNullable<ReturnType<typeof paperclipRunnerProfileForHarness>>,
): { lifecycleMode?: "per_turn" } {
  return profile.provider === "codex" || profile.provider === "opencode"
    || (profile.provider === "acpx" && profile.acpxAgent === "claude")
    ? {} : { lifecycleMode: "per_turn" };
}

export const PAPERCLIP_RUNNER_MINIMUM_GLIBC_VERSION = "2.39";

/** The Runner's Linux libc floor: glibc at or above the minimum version. */
export function supportsLinuxLibc(libc?: "glibc" | "musl" | "unknown", version?: string): boolean {
  if (libc !== undefined && libc !== "glibc") return false;
  if (version === undefined) return true;
  const match = typeof version === "string" ? version.trim().match(/^(?:glibc\s+)?(\d+)\.(\d+)(?:\.\d+)?$/) : null;
  if (!match) return false;
  const major = Number(match[1]), minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return false;
  const [requiredMajor, requiredMinor] = PAPERCLIP_RUNNER_MINIMUM_GLIBC_VERSION.split(".").map(Number);
  return major > requiredMajor! || (major === requiredMajor && minor >= requiredMinor!);
}

export function paperclipRunnerSupportsPlatform(harness: string, platform: string, architecture: string, libc?: "glibc" | "musl" | "unknown", glibcVersion?: string): boolean {
  return !!paperclipRunnerProfileForHarness(harness)
    && (harness !== "grok_local" || (platform === "linux" && architecture === "x64") || (platform === "darwin" && architecture === "arm64"))
    && !(["opencode_local", "pi_local"].includes(harness) && platform === "linux" && architecture === "arm64")
    && ((platform === "linux" && supportsLinuxLibc(libc, glibcVersion) && (architecture === "x64" || architecture === "arm64"))
      || (platform === "darwin" && (architecture === "arm64" || architecture === "x64")));
}

export function agentHarnessType(adapterType: string, config: Record<string, unknown> = {}): string {
  if (adapterType !== "paperclip_runner") return adapterType;
  if (config.provider === undefined || config.provider === "codex") return "codex_local";
  if (config.provider === "opencode") return "opencode_local";
  if (config.provider === "acpx") {
    const agent = config.acpxAgent ?? "claude";
    return ({ codex: "codex_local", claude: "claude_local", grok: "grok_local", cursor: "cursor", pi: "pi_local", kimi: "kimi_local", antigravity: "antigravity_runtime" } as Record<string, string>)[String(agent)] ?? `acpx:${String(agent)}`;
  }
  return String(config.provider);
}

export const HARNESS_SCOPED_TASK_OVERRIDE_KEYS: readonly string[] = [
  "provider", "acpxAgent", "model", "modelReasoningEffort", "reasoningEffort", "effort", "thinking", "variant", "fastMode",
];

export function staleTaskOverrideHarness(overrides: unknown, currentHarness: string): string | null {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return null;
  const { harnessType, adapterConfig } = overrides as { harnessType?: unknown; adapterConfig?: unknown };
  if (typeof harnessType !== "string" || !harnessType || harnessType === currentHarness) return null;
  if (!adapterConfig || typeof adapterConfig !== "object" || Array.isArray(adapterConfig)) return null;
  return Object.keys(adapterConfig).some((key) => HARNESS_SCOPED_TASK_OVERRIDE_KEYS.includes(key)) ? harnessType : null;
}

const TASK_OVERRIDE_MODEL_IDENTITY_KEYS = ["model", "provider", "acpxAgent"] as const;

function taskOverrideModelIdentity(overrides: unknown): string {
  const record = overrides && typeof overrides === "object" && !Array.isArray(overrides) ? overrides as { adapterConfig?: unknown } : {};
  const config = record.adapterConfig && typeof record.adapterConfig === "object" && !Array.isArray(record.adapterConfig)
    ? record.adapterConfig as Record<string, unknown> : {};
  return JSON.stringify(TASK_OVERRIDE_MODEL_IDENTITY_KEYS.map((key) => config[key] ?? null));
}

export function reconcileTaskOverrideHarness<T>(previous: unknown, next: T): T {
  if (!next || typeof next !== "object" || Array.isArray(next)) return next;
  const { harnessType: _incoming, ...rest } = next as Record<string, unknown>;
  const recorded = previous && typeof previous === "object" && !Array.isArray(previous)
    ? (previous as { harnessType?: unknown }).harnessType : undefined;
  return (typeof recorded === "string" && recorded
    && taskOverrideModelIdentity(previous) === taskOverrideModelIdentity(rest)
    ? { ...rest, harnessType: recorded } : rest) as T;
}

export function agentRunner(adapterType: string): AgentRunner {
  return adapterType === "paperclip_runner" ? "paperclip" : "legacy";
}

/** Product name of the harness an agent runs; reported as telemetry `adapter_type`. */
export function agentHarnessName(adapterType: string, config: Record<string, unknown> = {}): string {
  const harness = agentHarnessType(adapterType, config);
  return harness === "acpx:copilot" ? "copilot_runtime" : harness;
}

/** Stable configuration group across native and legacy execution backends. */
export function agentRuntimeSettingsHarness(adapterType: string, config: Record<string, unknown> = {}): string {
  const harness = agentHarnessName(adapterType, config);
  return harness === "cursor" ? "cursor_local" : harness;
}
