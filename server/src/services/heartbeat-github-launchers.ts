import { createHash } from "node:crypto";
import { githubBrokerEnvironment } from "@paperclipai/adapter-utils/github-launcher";
import { cleanupGitHubOperationLaunchers, prepareGitHubExecutionEnvironment, prepareGitHubOperationLaunchers } from "@paperclipai/adapter-utils/execution-target";
import type { createRunPreparationTiming } from "./execution-preparation-timing.js";

type HeartbeatGitHubLaunchersInput = Parameters<typeof prepareGitHubOperationLaunchers>[0] & {
  native: boolean;
  githubConfigured: boolean;
  agentId: string;
  brokerUrl: string;
  createBrokerToken: () => string;
};

export async function prepareHeartbeatGitHubExecution(
  input: HeartbeatGitHubLaunchersInput & {
    grokBotController: boolean;
    hostCredentials: boolean;
    networkAccess: boolean;
    providerApiPlacement: boolean;
  },
  measure: ReturnType<typeof createRunPreparationTiming>,
) {
  if (input.native && input.grokBotController && !input.hostCredentials &&
    input.target?.kind === "remote" && input.target.transport === "sandbox" && !input.target.runnerTask) {
    return { env: githubBrokerEnvironment({
      ...input.env,
      PAPERCLIP_GIT_METADATA_ROOTS: "[]",
      PAPERCLIP_RUNNER_NETWORK_ROOTS: "[]",
      PAPERCLIP_GITHUB_AUTH_MODE: "managed",
      PAPERCLIP_RUNNER_NETWORK_ACCESS: input.networkAccess ? "enabled" : "disabled",
    }, { url: "", token: "" }), cleanupLocation: null };
  }
  const env = await measure("github_environment", () => prepareGitHubExecutionEnvironment(input));
  if (input.hostCredentials || input.providerApiPlacement) return { env, cleanupLocation: null };
  return measure("github_launchers", () => prepareHeartbeatGitHubLaunchers({ ...input, env }));
}

const ANONYMOUS_SANDBOX_LAUNCHER_CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHED_ANONYMOUS_SANDBOX_LAUNCHERS = 256;
const anonymousSandboxLauncherCache = new Map<string, { delta: Record<string, string>; cachedAtMs: number }>();

export function clearAnonymousSandboxGitHubLauncherCacheForTests(): void {
  anonymousSandboxLauncherCache.clear();
}

export async function prepareHeartbeatGitHubLaunchers(
  input: HeartbeatGitHubLaunchersInput,
  prepareLaunchers = prepareGitHubOperationLaunchers,
  cleanupLaunchers = cleanupGitHubOperationLaunchers,
) {
  if (input.target?.kind === "remote" && input.target.transport === "sandbox" && input.target.runnerTask) {
    // Provider-owned tasks decide their own runtime layout and command environment.
    return { env: githubBrokerEnvironment(input.env, {
      url: input.githubConfigured ? input.brokerUrl : "",
      token: input.githubConfigured ? input.createBrokerToken() : "",
    }), cleanupLocation: null };
  }
  // Native configured access is owned by the provider session supervisor.
  // Defer staging until it has acquired that session; never mutate a live
  // process's authorization from heartbeat preparation.
  if (input.native && input.githubConfigured) {
    return { env: githubBrokerEnvironment(input.env, { url: "", token: "" }), cleanupLocation: null };
  }
  // An unconfigured sandbox has no managed GitHub identity to broker. Its
  // token-free wrappers still isolate image credentials, but may live as long
  // as the workspace so a warm provider never inherits a deleted run path.
  // Other adapter paths retain their run-scoped capability/retirement rules.
  const anonymous = input.native && !input.githubConfigured &&
    input.target?.kind === "remote" && input.target.transport === "sandbox";
  const location = {
    runId: anonymous
      ? `anonymous-${input.agentId}-${createHash("sha256").update(input.env.PATH ?? "").digest("hex").slice(0, 16)}`
      : input.runId,
    target: input.target,
  };
  const env = githubBrokerEnvironment(input.env, {
    url: anonymous ? "" : input.brokerUrl,
    token: anonymous ? "" : input.createBrokerToken(),
  });
  const sandboxInstanceId =
    anonymous && input.target?.kind === "remote" && input.target.transport === "sandbox"
      ? input.target.sandboxLeaseAcquisition?.providerLeaseId || input.target.leaseId || null
      : null;
  const anonymousCacheKey =
    sandboxInstanceId && input.target?.kind === "remote" && input.target.transport === "sandbox"
      ? `sandbox:${input.target.environmentId ?? ""}:${sandboxInstanceId}:${input.cwd}:${location.runId}:${env.PATH ?? ""}`
      : null;
  if (anonymousCacheKey && prepareLaunchers === prepareGitHubOperationLaunchers) {
    const cached = anonymousSandboxLauncherCache.get(anonymousCacheKey);
    if (cached && Date.now() - cached.cachedAtMs < ANONYMOUS_SANDBOX_LAUNCHER_CACHE_TTL_MS) {
      anonymousSandboxLauncherCache.delete(anonymousCacheKey);
      anonymousSandboxLauncherCache.set(anonymousCacheKey, cached);
      return { env: { ...env, ...cached.delta }, cleanupLocation: null };
    }
    if (cached) anonymousSandboxLauncherCache.delete(anonymousCacheKey);
  }
  try {
    const stagedEnv = await prepareLaunchers({ ...location, cwd: input.cwd, env, ...(anonymous ? { anonymous: true } : {}) });
    if (anonymousCacheKey && prepareLaunchers === prepareGitHubOperationLaunchers) {
      const delta: Record<string, string> = {};
      for (const [key, value] of Object.entries(stagedEnv)) {
        if (env[key] !== value) delta[key] = value;
      }
      while (anonymousSandboxLauncherCache.size >= MAX_CACHED_ANONYMOUS_SANDBOX_LAUNCHERS) {
        anonymousSandboxLauncherCache.delete(anonymousSandboxLauncherCache.keys().next().value!);
      }
      anonymousSandboxLauncherCache.set(anonymousCacheKey, { delta, cachedAtMs: Date.now() });
    }
    return {
      env: stagedEnv,
      cleanupLocation: anonymous ? null : location,
    };
  } catch (error) {
    // The caller cannot retain a cleanup location until staging returns. Clean
    // partial run-specific files here, preserving the original staging failure.
    // Anonymous files may still belong to a live warm provider; never delete them.
    if (!anonymous) await cleanupLaunchers(location).catch(() => undefined);
    throw error;
  }
}
