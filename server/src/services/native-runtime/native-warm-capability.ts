import { agentHarnessName, isAwsAgentCoreRuntimeAgentConfig } from "@paperclipai/shared";
import { resolvePaperclipRunnerProviderProfile, type PaperclipRunnerProviderProfile } from "./provider-profile.js";

type WarmProviderSelection = { backend: PaperclipRunnerProviderProfile["backend"]; acpxAgent?: unknown };

/**
 * The harness an agent config selects, resolved exactly as the runtime resolves
 * it (an omitted provider is Codex; ACPX without an agent is Claude). Null when
 * the runtime would refuse the config.
 */
export function resolveWarmProviderSelection(adapterConfig: unknown, companyId?: string): WarmProviderSelection | null {
  try {
    const profile = resolvePaperclipRunnerProviderProfile(adapterConfig, { companyId });
    return { backend: profile.backend, acpxAgent: profile.provider === "acpx" ? profile.acpxAgent : undefined };
  } catch {
    return null;
  }
}

/** Providers with a session-owned home and the current instruction-grant handoff. */
export function supportsNativeWarmFiles(profile: WarmProviderSelection): boolean {
  return profile.backend === "codex_app_server" ||
    (profile.backend === "acpx_runtime" && profile.acpxAgent === "copilot");
}

const PER_TURN_ONLY_BACKENDS: ReadonlySet<PaperclipRunnerProviderProfile["backend"]> = new Set([
  "openai_dot_mcp",
  "grok_bot_mcp",
  "claude_duet_mcp",
  "muse_external",
  "cursor_cloud_api",
  "azure_foundry_agent_api",
  "aws_agentcore_runtime_api",
]);

const DECLARED_PROVIDER_BACKENDS: ReadonlyMap<string, PaperclipRunnerProviderProfile["backend"]> = new Map([
  ["openai_dot", "openai_dot_mcp"],
  ["grok_bot", "grok_bot_mcp"],
  ["claude_duet", "claude_duet_mcp"],
  ["muse", "muse_external"],
  ["cursor_cloud", "cursor_cloud_api"],
  ["azure_foundry", "azure_foundry_agent_api"],
]);

function resolveDeclaredWarmProviderSelection(adapterConfig: unknown): WarmProviderSelection | null {
  if (typeof adapterConfig !== "object" || adapterConfig === null || Array.isArray(adapterConfig)) return null;
  const config = adapterConfig as Record<string, unknown>;
  if (config.provider === "acpx") {
    return { backend: "acpx_runtime", acpxAgent: config.acpxAgent ?? "claude" };
  }
  if (config.provider === "aws_agentcore" && isAwsAgentCoreRuntimeAgentConfig(config)) {
    return { backend: "aws_agentcore_runtime_api" };
  }
  const backend = typeof config.provider === "string" ? DECLARED_PROVIDER_BACKENDS.get(config.provider) : undefined;
  return backend ? { backend } : null;
}

/**
 * Harnesses whose native sessions must always run per-turn (never warm), shared
 * by both the heartbeat native session policy and the run-scoped environment
 * lifecycle view (plugin task and sandbox lease retention):
 * - `openai_dot_mcp`, `grok_bot_mcp`, `claude_duet_mcp`, `muse_external`, and `cursor_cloud_api`:
 *   external/cloud-hosted backends whose configuration validators accept only a
 *   per-turn lifecycle.
 */
export function requiresPerTurnNativeSession(profile: WarmProviderSelection): boolean {
  return PER_TURN_ONLY_BACKENDS.has(profile.backend);
}

/**
 * True when an adapter configuration targets a per-turn-only harness, including
 * when full provider-profile resolution refuses the configuration (for example,
 * an incomplete/invalid external backend config). Keeps plugin task and sandbox
 * lease retention aligned with `requiresPerTurnNativeSession`.
 */
export function requiresPerTurnNativeSessionForConfig(adapterConfig: unknown, companyId?: string): boolean {
  const profile = resolveWarmProviderSelection(adapterConfig, companyId)
    ?? resolveDeclaredWarmProviderSelection(adapterConfig);
  return profile !== null && requiresPerTurnNativeSession(profile);
}

/**
 * Google Antigravity has a proven warm session only on a plugin task host that
 * declares it. Everywhere else a new run uses one turn at a time, whatever
 * lifecycle is saved.
 */
export function requiresPerTurnOutsideTaskHost(profile: WarmProviderSelection): boolean {
  return profile.backend === "acpx_runtime" && profile.acpxAgent === "antigravity";
}

export function requiresPerTurnOutsideTaskHostForConfig(adapterConfig: unknown): boolean {
  const profile = resolveWarmProviderSelection(adapterConfig) ?? resolveDeclaredWarmProviderSelection(adapterConfig);
  return profile !== null && requiresPerTurnOutsideTaskHost(profile);
}

/**
 * Harnesses whose warm session is proven with a managed AI account outside a
 * plugin task host. Add one only with successful warm follow-up runs.
 * Copilot and Claude API-key accounts carry a token in their fenced session
 * environment, not a temporary auth file; a credential generation change
 * retires the exact warm owner.
 */
export function supportsManagedNativeWarmSession(
  profile: WarmProviderSelection,
  attribution: { provider: string; method: string } | undefined,
): boolean {
  return profile.backend === "codex_app_server" ||
    (profile.backend === "acpx_runtime" && profile.acpxAgent === "copilot" &&
      attribution?.provider === "github" && attribution.method === "api_key") ||
    (profile.backend === "acpx_runtime" && profile.acpxAgent === "claude" &&
      attribution?.provider === "anthropic" && attribution.method === "api_key");
}

/**
 * Harnesses measured to start a follow-up turn faster on a live runner
 * (doc/plans/2026-11-07-warm-follow-up-ttft.md, doc/plans/2026-11-08-large-workspace-speed.md).
 * An idle warm Claude runner replaces its provider process before the next
 * message arrives, so the follow-up adopts a ready process.
 */
export function defaultsToWarmFollowUp(profile: WarmProviderSelection, _target: "local" | "remote_sandbox"): boolean {
  if (profile.backend === "codex_app_server" || profile.backend === "opencode_server") return true;
  return profile.backend === "acpx_runtime" && profile.acpxAgent === "claude";
}

/**
 * The one rule for the remote-sandbox warm default. The run-scoped environment
 * view (lease retention) and the native session policy (runner retention) both
 * call it, and apply it only when no lifecycle was chosen anywhere (admitted
 * session, environment, agent). It holds only when the sandbox provider keeps
 * reusable leases, so a default never turns a run that works per-turn into a
 * refused warm run, and only when a selected managed AI account supports a
 * warm session.
 */
export function defaultsRemoteSandboxRunToWarm(input: {
  profile: WarmProviderSelection;
  reusableLeaseSupported: boolean;
  managedAi: { attribution?: { provider: string; method: string } } | null;
}): boolean {
  return input.reusableLeaseSupported
    && defaultsToWarmFollowUp(input.profile, "remote_sandbox")
    && (input.managedAi === null || supportsManagedNativeWarmSession(input.profile, input.managedAi.attribution));
}

/** Harnesses proven to stay warm on a plugin Runner-task driver without a declaration. */
const PROVEN_WARM_TASK_HARNESSES = ["claude_local", "codex_local"];

/**
 * The harnesses (`supportedAdapters` names) a plugin Runner-task driver may keep
 * warm: the proven ones and those it declares in `warmAdapters`. A new run of any
 * other harness uses one turn at a time whatever lifecycle is saved, also when an
 * older or not yet refreshed plugin manifest carries no declaration.
 */
export function warmHarnessesForTaskDriver(driver: { warmTaskVersion?: 1; warmAdapters?: readonly string[] }): string[] {
  return driver.warmTaskVersion === 1 ? [...new Set([...PROVEN_WARM_TASK_HARNESSES, ...driver.warmAdapters ?? []])] : [];
}

/**
 * The harness name of a new Runner run on a plugin environment, for the driver's
 * warm list. Undefined for a run that recovers with its admitted lifecycle.
 */
export function newTaskHostRunHarness(driver: string, run: {
  adapterType?: string | null;
  adapterConfig?: Record<string, unknown>;
  admittedLifecycleMode?: "warm" | "per_turn";
}): string | undefined {
  return driver === "plugin" && run.adapterType === "paperclip_runner" && !run.admittedLifecycleMode
    ? agentHarnessName(run.adapterType, run.adapterConfig) : undefined;
}
