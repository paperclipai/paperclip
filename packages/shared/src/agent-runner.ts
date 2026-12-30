export type AgentRunnerChoice = "auto" | "paperclip" | "legacy";
export type AgentRunner = Exclude<AgentRunnerChoice, "auto">;
export type ProviderApiRunnerProvider =
  | "cursor_cloud"
  | "azure_foundry"
  | "aws_agentcore";

export function isProviderApiRunnerProvider(
  value: unknown,
): value is ProviderApiRunnerProvider {
  return (
    value === "cursor_cloud" ||
    value === "azure_foundry" ||
    value === "aws_agentcore"
  );
}

/**
 * Distinguishes Boundary C2 hired AgentCore Runtime agents (`InvokeAgentRuntime`
 * / A2A custom containers such as Strands or LangGraph, which use
 * `ProviderApiPlacement` and run on AWS) from Boundary C1 `InvokeHarness`
 * agents (`agentCoreProfileId`, which run `paperclip-runnerd` inside a sandbox).
 */
export function isAwsAgentCoreRuntimeAgentConfig(
  config: Record<string, unknown> | null | undefined,
): boolean {
  if (!config || config.provider !== "aws_agentcore") return false;
  return (
    config.agentCoreMode === "runtime" ||
    (typeof config.runtimeArn === "string" &&
      config.runtimeArn.trim().length > 0) ||
    (typeof config.connectionId === "string" &&
      config.connectionId.trim().length > 0) ||
    (typeof config.agentCoreAgentName === "string" &&
      config.agentCoreAgentName.trim().length > 0)
  );
}

export function isProviderApiPlacementAgent(
  agent:
    | {
        adapterType?: string | null;
        adapterConfig?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (!agent || agent.adapterType !== "paperclip_runner") return false;
  if (
    typeof agent.adapterConfig !== "object" ||
    agent.adapterConfig === null ||
    Array.isArray(agent.adapterConfig)
  ) {
    return false;
  }
  const config = agent.adapterConfig as Record<string, unknown>;
  if (config.provider === "aws_agentcore") {
    return isAwsAgentCoreRuntimeAgentConfig(config);
  }
  return isProviderApiRunnerProvider(config.provider);
}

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
