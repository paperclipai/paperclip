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
  "muse_external",
  "cursor_cloud_api",
]);

const DECLARED_PROVIDER_BACKENDS: ReadonlyMap<string, PaperclipRunnerProviderProfile["backend"]> = new Map([
  ["openai_dot", "openai_dot_mcp"],
  ["grok_bot", "grok_bot_mcp"],
  ["muse", "muse_external"],
  ["cursor_cloud", "cursor_cloud_api"],
]);

function resolveDeclaredWarmProviderSelection(adapterConfig: unknown): WarmProviderSelection | null {
  if (typeof adapterConfig !== "object" || adapterConfig === null || Array.isArray(adapterConfig)) return null;
  const config = adapterConfig as Record<string, unknown>;
  if (config.provider === "acpx") {
    return { backend: "acpx_runtime", acpxAgent: config.acpxAgent ?? "claude" };
  }
  const backend = typeof config.provider === "string" ? DECLARED_PROVIDER_BACKENDS.get(config.provider) : undefined;
  return backend ? { backend } : null;
}

/**
 * Harnesses whose native sessions must always run per-turn (never warm), shared
 * by both the heartbeat native session policy and the run-scoped environment
 * lifecycle view (plugin task and sandbox lease retention):
 * - `openai_dot_mcp`, `grok_bot_mcp`, `muse_external`, and `cursor_cloud_api`:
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
 * Harnesses whose warm session is proven with a managed AI account outside a
 * plugin task host. Add one only with successful warm follow-up runs.
 * Copilot carries a token in its fenced session environment, not a temporary
 * auth file; a credential generation change retires the exact warm owner.
 */
export function supportsManagedNativeWarmSession(
  profile: WarmProviderSelection,
  attribution: { provider: string; method: string } | undefined,
): boolean {
  return profile.backend === "codex_app_server" ||
    (profile.backend === "acpx_runtime" && profile.acpxAgent === "copilot" &&
      attribution?.provider === "github" && attribution.method === "api_key");
}

/** The managed AI account of a run; null when it uses none. */
export type ManagedAiSelection = { attribution?: { provider: string; method: string } } | null;

/**
 * The one rule for a new run outside a plugin task host that must use one turn
 * at a time whatever lifecycle is saved. The environment view (lease retention)
 * and the native session policy both ask it, so a run never keeps an
 * environment for a session that is not warm. Google Antigravity has a proven
 * warm session only on a plugin task host that declares it; a managed AI
 * account needs a harness with a proven managed warm session.
 */
export function requiresPerTurnOutsideTaskHost(profile: WarmProviderSelection, managedAi: ManagedAiSelection): boolean {
  return (profile.backend === "acpx_runtime" && profile.acpxAgent === "antigravity") ||
    (managedAi !== null && !supportsManagedNativeWarmSession(profile, managedAi.attribution));
}

export function requiresPerTurnOutsideTaskHostForConfig(adapterConfig: unknown, managedAi: ManagedAiSelection): boolean {
  const profile = resolveWarmProviderSelection(adapterConfig) ?? resolveDeclaredWarmProviderSelection(adapterConfig);
  return profile !== null && requiresPerTurnOutsideTaskHost(profile, managedAi);
}

/**
 * Harnesses measured to start a follow-up turn faster on a live runner
 * (doc/plans/2026-11-07-warm-follow-up-ttft.md, doc/plans/2026-11-08-large-workspace-speed.md).
 * Locally, ACPX harnesses (Claude) relaunch their provider process on every
 * follow-up turn, so warm does not shorten their follow-up. On a remote sandbox
 * the dominant cost is a new sandbox and a full workspace upload, so Claude
 * gains from warm there too.
 */
export function defaultsToWarmFollowUp(profile: WarmProviderSelection, target: "local" | "remote_sandbox"): boolean {
  if (profile.backend === "codex_app_server" || profile.backend === "opencode_server") return true;
  return target === "remote_sandbox" && profile.backend === "acpx_runtime" && profile.acpxAgent === "claude";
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
  managedAi: ManagedAiSelection;
}): boolean {
  return input.reusableLeaseSupported
    && defaultsToWarmFollowUp(input.profile, "remote_sandbox")
    && (input.managedAi === null || supportsManagedNativeWarmSession(input.profile, input.managedAi.attribution));
}
