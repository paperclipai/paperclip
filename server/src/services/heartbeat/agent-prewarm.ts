import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import {
  DEFAULT_TRUST_PRESET,
  aiRuntimeConnectionBindingSchema,
  type PluginEnvironmentConfig,
} from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { logger } from "../../middleware/logger.js";
import { companySkillService } from "../company-skills.js";
import { environmentService } from "../environments.js";
import { instanceSettingsService } from "../instance-settings.js";
import {
  probePluginEnvironmentDriver,
  resumePluginEnvironmentLease,
} from "../plugin-environment-driver.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { abandonedWorkspaceFilesParked } from "../remote-workspace-abandoned-files-hold.js";
import { secretService } from "../secrets.js";
import type { TrustPresetResolution } from "../trust-preset-resolver.js";
import { prepareHeartbeatExecutionConfiguration } from "./execution-configuration.js";
import {
  computeWarmTurnWorkspacePolicyScope,
  defaultWarmTurnPrepareCache,
  type WarmTurnPrepareCache,
} from "./warm-turn-prepare-cache.js";

export const PREWARM_DEBOUNCE_MS = 60_000;
export const PREWARM_MAX_ACTIVE_PER_USER = 2;
export const PREWARM_IDLE_TTL_MS = 150_000;
export const PREWARM_ENV_WAKE_TIMEOUT_MS = 10_000;
export const PREWARM_SYNTHETIC_ISSUE_ID = "00000000-0000-4000-8000-000000000000";

const NON_INVOKABLE_AGENT_STATUSES = new Set(["paused", "terminated", "pending_approval"]);

export type AgentPrewarmSource = "composer" | "onboarding";
export type AgentPrewarmStatus = "started" | "debounced" | "skipped";

export interface AgentPrewarmRequest {
  companyId: string;
  userId: string;
  agentId: string;
  source?: AgentPrewarmSource;
  previousAgentId?: string | null;
}

export interface AgentPrewarmResult {
  status: AgentPrewarmStatus;
  agentId: string;
  reason?: string;
  cancelledPreviousAgentId?: string | null;
  evictedAgentId?: string | null;
}

export interface AgentPrewarmRunnerInput {
  companyId: string;
  userId: string;
  agentId: string;
  source: AgentPrewarmSource;
  signal: AbortSignal;
}

export type AgentPrewarmRunner = (input: AgentPrewarmRunnerInput) => Promise<void>;

export interface AgentPrewarmCoordinatorOptions {
  runner: AgentPrewarmRunner;
  now?: () => number;
  debounceMs?: number;
  maxActivePerUser?: number;
  idleTtlMs?: number;
}

interface ActivePrewarmEntry {
  agentId: string;
  startedAtMs: number;
  expiresAtMs: number;
  controller: AbortController;
  idleTimer: ReturnType<typeof setTimeout>;
  done: Promise<void>;
}

export function isAgentPrewarmEligibleStatus(status: string | null | undefined): boolean {
  return typeof status === "string" && status.length > 0 && !NON_INVOKABLE_AGENT_STATUSES.has(status);
}

export class AgentPrewarmCoordinator {
  private readonly runner: AgentPrewarmRunner;
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly maxActivePerUser: number;
  private readonly idleTtlMs: number;
  private readonly activeByUser = new Map<string, Map<string, ActivePrewarmEntry>>();
  private readonly inFlightByUser = new Map<string, Map<string, Promise<void>>>();
  private readonly lastTriggeredAt = new Map<string, number>();

  constructor(options: AgentPrewarmCoordinatorOptions) {
    this.runner = options.runner;
    this.now = options.now ?? (() => Date.now());
    this.debounceMs = options.debounceMs ?? PREWARM_DEBOUNCE_MS;
    this.maxActivePerUser = options.maxActivePerUser ?? PREWARM_MAX_ACTIVE_PER_USER;
    this.idleTtlMs = options.idleTtlMs ?? PREWARM_IDLE_TTL_MS;
  }

  private userScopeKey(companyId: string, userId: string): string {
    return `${companyId}:${userId}`;
  }

  private debounceKey(companyId: string, userId: string, agentId: string): string {
    return `${companyId}:${userId}:${agentId}`;
  }

  private pruneExpired(userKey: string, nowMs: number): void {
    const userMap = this.activeByUser.get(userKey);
    if (!userMap) return;
    for (const [agentId, entry] of userMap.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        clearTimeout(entry.idleTimer);
        entry.controller.abort();
        userMap.delete(agentId);
      }
    }
    if (userMap.size === 0) {
      this.activeByUser.delete(userKey);
    }
  }

  private pruneStaleDebounce(nowMs: number): void {
    if (this.lastTriggeredAt.size < 256) return;
    for (const [key, ts] of this.lastTriggeredAt.entries()) {
      if (nowMs - ts >= this.debounceMs) {
        this.lastTriggeredAt.delete(key);
      }
    }
  }

  cancel(companyId: string, userId: string, agentId: string): boolean {
    const userKey = this.userScopeKey(companyId, userId);
    const userMap = this.activeByUser.get(userKey);
    this.lastTriggeredAt.delete(this.debounceKey(companyId, userId, agentId));
    if (!userMap) return false;
    const existing = userMap.get(agentId);
    if (!existing) return false;
    clearTimeout(existing.idleTimer);
    existing.controller.abort();
    userMap.delete(agentId);
    if (userMap.size === 0) {
      this.activeByUser.delete(userKey);
    }
    return true;
  }

  request(input: AgentPrewarmRequest): AgentPrewarmResult {
    const nowMs = this.now();
    const userKey = this.userScopeKey(input.companyId, input.userId);
    const source: AgentPrewarmSource = input.source ?? "composer";

    this.pruneExpired(userKey, nowMs);
    this.pruneStaleDebounce(nowMs);

    let cancelledPreviousAgentId: string | null = null;
    if (input.previousAgentId && input.previousAgentId !== input.agentId) {
      if (this.cancel(input.companyId, input.userId, input.previousAgentId)) {
        cancelledPreviousAgentId = input.previousAgentId;
      }
    }

    const inFlightMap = this.inFlightByUser.get(userKey);
    if (inFlightMap?.has(input.agentId)) {
      return {
        status: "debounced",
        agentId: input.agentId,
        reason: "in_flight",
        cancelledPreviousAgentId,
      };
    }

    const dKey = this.debounceKey(input.companyId, input.userId, input.agentId);
    const previousTs = this.lastTriggeredAt.get(dKey);
    if (previousTs !== undefined && nowMs - previousTs < this.debounceMs) {
      return {
        status: "debounced",
        agentId: input.agentId,
        reason: "debounced",
        cancelledPreviousAgentId,
      };
    }

    let userMap = this.activeByUser.get(userKey);
    if (!userMap) {
      userMap = new Map();
      this.activeByUser.set(userKey, userMap);
    }

    const existingForTarget = userMap.get(input.agentId);
    if (existingForTarget) {
      clearTimeout(existingForTarget.idleTimer);
      existingForTarget.controller.abort();
      userMap.delete(input.agentId);
    }

    let evictedAgentId: string | null = null;
    while (userMap.size >= this.maxActivePerUser) {
      const oldestAgentId = userMap.keys().next().value;
      if (oldestAgentId === undefined) break;
      const oldest = userMap.get(oldestAgentId);
      if (oldest) {
        clearTimeout(oldest.idleTimer);
        oldest.controller.abort();
      }
      userMap.delete(oldestAgentId);
      this.lastTriggeredAt.delete(this.debounceKey(input.companyId, input.userId, oldestAgentId));
      evictedAgentId = oldestAgentId;
    }

    if ((this.inFlightByUser.get(userKey)?.size ?? 0) >= this.maxActivePerUser) {
      return {
        status: "skipped",
        agentId: input.agentId,
        reason: "concurrency_limit",
        cancelledPreviousAgentId,
        evictedAgentId,
      };
    }

    const controller = new AbortController();
    const idleTimer = setTimeout(() => {
      const currentMap = this.activeByUser.get(userKey);
      const current = currentMap?.get(input.agentId);
      if (current && current.controller === controller) {
        controller.abort();
        currentMap?.delete(input.agentId);
        if (currentMap && currentMap.size === 0) {
          this.activeByUser.delete(userKey);
        }
      }
    }, this.idleTtlMs);
    idleTimer.unref?.();

    this.lastTriggeredAt.set(dKey, nowMs);

    let runPromise: Promise<void>;
    try {
      runPromise = Promise.resolve(
        this.runner({
          companyId: input.companyId,
          userId: input.userId,
          agentId: input.agentId,
          source,
          signal: controller.signal,
        }),
      );
    } catch (err) {
      runPromise = Promise.reject(err);
    }

    let userInFlight = this.inFlightByUser.get(userKey);
    if (!userInFlight) {
      userInFlight = new Map();
      this.inFlightByUser.set(userKey, userInFlight);
    }

    const done = runPromise
      .catch((err) => {
        if (!controller.signal.aborted) {
          logger.debug(
            { err, companyId: input.companyId, agentId: input.agentId, source },
            "agent prewarm background task failed",
          );
        }
      })
      .finally(() => {
        const currentInFlight = this.inFlightByUser.get(userKey);
        if (currentInFlight?.get(input.agentId) === done) {
          currentInFlight.delete(input.agentId);
          if (currentInFlight.size === 0) {
            this.inFlightByUser.delete(userKey);
          }
        }
      });

    userInFlight.set(input.agentId, done);

    userMap.set(input.agentId, {
      agentId: input.agentId,
      startedAtMs: nowMs,
      expiresAtMs: nowMs + this.idleTtlMs,
      controller,
      idleTimer,
      done,
    });

    return {
      status: "started",
      agentId: input.agentId,
      cancelledPreviousAgentId,
      evictedAgentId,
    };
  }

  activeCountForUser(companyId: string, userId: string): number {
    const userKey = this.userScopeKey(companyId, userId);
    this.pruneExpired(userKey, this.now());
    return this.activeByUser.get(userKey)?.size ?? 0;
  }

  activeAgentIdsForUser(companyId: string, userId: string): string[] {
    const userKey = this.userScopeKey(companyId, userId);
    this.pruneExpired(userKey, this.now());
    return [...(this.activeByUser.get(userKey)?.keys() ?? [])];
  }

  getPendingPromise(companyId: string, userId: string, agentId: string): Promise<void> | undefined {
    return this.activeByUser.get(this.userScopeKey(companyId, userId))?.get(agentId)?.done;
  }

  dispose(): void {
    for (const userMap of this.activeByUser.values()) {
      for (const entry of userMap.values()) {
        clearTimeout(entry.idleTimer);
        entry.controller.abort();
      }
    }
    this.activeByUser.clear();
    this.inFlightByUser.clear();
    this.lastTriggeredAt.clear();
  }
}

async function raceWithAbortAndTimeout<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const opPromise = Promise.resolve().then(operation);
  void opPromise.catch(() => undefined);
  try {
    return await Promise.race([
      opPromise,
      new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

export interface AgentPrewarmRuntimeDeps {
  pluginWorkerManager?: PluginWorkerManager;
  warmPrepareCache?: WarmTurnPrepareCache;
  envWakeTimeoutMs?: number;
  resumePluginEnvironmentLease?: typeof resumePluginEnvironmentLease;
  probePluginEnvironmentDriver?: typeof probePluginEnvironmentDriver;
}

export async function runAgentPrewarmWork(
  db: Db,
  deps: AgentPrewarmRuntimeDeps,
  input: AgentPrewarmRunnerInput,
): Promise<void> {
  if (input.signal.aborted) return;

  const agent = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)))
    .then((rows) => rows[0] ?? null);

  if (!agent || !isAgentPrewarmEligibleStatus(agent.status)) return;
  if (input.signal.aborted) return;

  const warmCache = deps.warmPrepareCache ?? defaultWarmTurnPrepareCache;
  const instanceSettings = instanceSettingsService(db);
  const environmentsSvc = environmentService(db);
  const secretsSvc = secretService(db);
  const companySkills = companySkillService(db);

  const resolvedInstanceSettings = await instanceSettings.get();
  if (input.signal.aborted) return;

  const rawSelectedEnvironmentId =
    agent.defaultEnvironmentId ?? resolvedInstanceSettings.defaultEnvironmentId ?? null;
  const rawSelectedEnvironment = rawSelectedEnvironmentId
    ? await environmentsSvc.getById(rawSelectedEnvironmentId)
    : null;
  const envCompanyId =
    rawSelectedEnvironment && "companyId" in rawSelectedEnvironment
      ? (rawSelectedEnvironment as { companyId?: string | null }).companyId ?? null
      : null;
  const selectedEnvironmentForConfig =
    rawSelectedEnvironment && (envCompanyId === null || envCompanyId === agent.companyId)
      ? rawSelectedEnvironment
      : null;
  const selectedEnvironmentId = selectedEnvironmentForConfig ? rawSelectedEnvironmentId : null;
  if (input.signal.aborted) return;

  const trustPreset: TrustPresetResolution = {
    kind: "standard",
    preset: DEFAULT_TRUST_PRESET,
    boundary: null,
    sourcePresets: {},
  };
  const agentSnapshotKey = {
    companyId: agent.companyId,
    agentId: agent.id,
    actingUserId: input.userId,
    adapterType: agent.adapterType,
    workspacePolicyScope: computeWarmTurnWorkspacePolicyScope({
      projectId: null,
      selectedEnvironmentId,
      trustPreset,
      requestedExecutionWorkspaceMode: "shared_workspace",
      useIsolatedTaskDirectory: false,
      explicitTaskDirectory: false,
      routineId: null,
    }),
  };

  const tasks: Array<Promise<unknown>> = [];

  if (!warmCache.hasAgentSnapshot(agentSnapshotKey)) {
    tasks.push(
      (async () => {
        if (input.signal.aborted) return;
        const sourceWorkspaceConfig = parseObject(agent.adapterConfig);
        const preconfiguredHome =
          agent.adapterType === "paperclip_runner" && sourceWorkspaceConfig.homeMode === "preconfigured";
        const parsedAiBinding =
          !preconfiguredHome && agent.runtimeConfig?.aiConnection
            ? aiRuntimeConnectionBindingSchema.safeParse(agent.runtimeConfig.aiConnection)
            : null;
        const requestedAiBinding = parsedAiBinding?.success ? parsedAiBinding.data : undefined;
        const aiBinding = requestedAiBinding?.mode === "router" ? undefined : requestedAiBinding;
        const now = new Date();
        const syntheticRun = {
          id: randomUUID(),
          companyId: agent.companyId,
          agentId: agent.id,
          invocationSource: "on_demand",
          triggerDetail: "prewarm",
          status: "running",
          startedAt: now,
          finishedAt: null,
          error: null,
          wakeupRequestId: null,
          exitCode: null,
          signal: null,
          usageJson: null,
          resultJson: null,
          sessionIdBefore: null,
          sessionIdAfter: null,
          logStore: null,
          logRef: null,
          logBytes: null,
          logSha256: null,
          logCompressed: false,
          stdoutExcerpt: null,
          stderrExcerpt: null,
          errorCode: null,
          externalRunId: null,
          processPid: null,
          processStartedAt: null,
          retryOfRunId: null,
          processLossRetryCount: 0,
          runnerInstanceId: null,
          environmentLeaseId: null,
          contextSnapshot: { prewarmSource: input.source },
          createdAt: now,
          updatedAt: now,
        } as unknown as typeof heartbeatRuns.$inferSelect;

        let acquiredManagedAi: { cleanup: () => Promise<void> } | undefined;
        try {
          await prepareHeartbeatExecutionConfiguration(db, {
            run: syntheticRun,
            agent,
            task: {
              issueId: PREWARM_SYNTHETIC_ISSUE_ID,
              context: { prewarmSource: input.source },
              responsibleUserId: input.userId,
              acceptedPlanContinuationWake: false,
              acceptedPlanWakeRoutingDecision: null,
              taskProjectContext: null,
              routineEnvContext: {
                routineId: null,
                env: null,
                responsibleUserId: null,
              },
              pinnedSkillTest: null,
              adoptingLiveRunner: false,
              prewarmSyntheticIssue: {
                originKind: input.source === "onboarding" ? "onboarding_first_task" : "manual",
                signal: input.signal,
              },
            },
            config: {
              sourceWorkspaceConfig,
              aiBinding,
            },
            policy: {
              trustPreset,
              useIsolatedTaskDirectory: false,
              explicitTaskDirectory: false,
              requestedExecutionWorkspaceMode: "shared_workspace",
            },
            environment: {
              selectedEnvironmentId,
              selectedEnvironmentForConfig,
              resolvedInstanceSettings,
              persistedNativeExecutionInput: null,
            },
            services: {
              secretsSvc,
              companySkills,
              appendRunEvent: async () => undefined,
              finalizeAiConnectionBusyDeferral: async () => undefined,
              pluginWorkerManager: deps.pluginWorkerManager,
              warmPrepareCache: warmCache,
            },
            onManagedAiRuntimeAcquired: (runtime) => {
              acquiredManagedAi = runtime;
            },
            onFailureSecretsResolved: () => undefined,
            onIdentityRedactorPrepared: () => undefined,
          });
        } finally {
          if (acquiredManagedAi) {
            await acquiredManagedAi.cleanup().catch(() => undefined);
          }
        }
      })(),
    );
  }

  if (
    selectedEnvironmentForConfig &&
    selectedEnvironmentForConfig.driver === "plugin" &&
    deps.pluginWorkerManager
  ) {
    const workerManager = deps.pluginWorkerManager;
    const envConfig = selectedEnvironmentForConfig.config as unknown as PluginEnvironmentConfig;
    const envId = selectedEnvironmentForConfig.id;
    const timeoutMs = deps.envWakeTimeoutMs ?? PREWARM_ENV_WAKE_TIMEOUT_MS;
    tasks.push(
      raceWithAbortAndTimeout(
        async () => {
          if (input.signal.aborted) return;
          const candidateLeases = await environmentsSvc.listLeases(envId, {
            companyId: agent.companyId,
            leasePolicy: "reuse_by_environment",
            agentId: agent.id,
            excludeKeptAfterReplacement: true,
          });
          const reusableLease =
            candidateLeases.find(
              (lease) =>
                lease.status === "retained" &&
                lease.leasePolicy === "reuse_by_environment" &&
                lease.metadata?.agentId === agent.id &&
                Boolean(lease.providerLeaseId) &&
                !abandonedWorkspaceFilesParked(lease),
            ) ?? null;

          if (input.signal.aborted) return;
          const resumeLease = deps.resumePluginEnvironmentLease ?? resumePluginEnvironmentLease;
          const probeDriver = deps.probePluginEnvironmentDriver ?? probePluginEnvironmentDriver;
          if (reusableLease?.providerLeaseId) {
            await resumeLease({
              db,
              workerManager,
              companyId: agent.companyId,
              environmentId: envId,
              config: envConfig,
              providerLeaseId: reusableLease.providerLeaseId,
              leaseMetadata: parseObject(reusableLease.metadata),
            });
          } else {
            await probeDriver({
              db,
              workerManager,
              companyId: agent.companyId,
              environmentId: envId,
              config: envConfig,
            });
          }
        },
        input.signal,
        timeoutMs,
      ),
    );
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

export function createAgentPrewarmCoordinator(
  db: Db,
  deps: AgentPrewarmRuntimeDeps = {},
): AgentPrewarmCoordinator {
  return new AgentPrewarmCoordinator({
    runner: (input) => runAgentPrewarmWork(db, deps, input),
  });
}
