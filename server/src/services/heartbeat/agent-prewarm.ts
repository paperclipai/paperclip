import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns, projects } from "@paperclipai/db";
import {
  aiRuntimeConnectionBindingSchema,
  type PluginEnvironmentConfig,
} from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { logger } from "../../middleware/logger.js";
import { companySkillService } from "../company-skills.js";
import { environmentService } from "../environments.js";
import { instanceSettingsService } from "../instance-settings.js";
import {
  acquireStandbyPluginEnvironmentLease,
  describePluginEnvironmentTaskForPrewarm,
  probePluginEnvironmentDriver,
  resumePluginEnvironmentLease,
} from "../plugin-environment-driver.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { abandonedWorkspaceFilesParked } from "../remote-workspace-abandoned-files-hold.js";
import { secretService } from "../secrets.js";
import { isIdleTaskDrainActive, trackIdleWork } from "../task-admission.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import { resolveRunnerEnvironmentForRun } from "../runner-environment-lifecycle.js";
import {
  defaultPluginTaskDescribeCache,
  type PluginTaskDescribeCache,
} from "../native-runtime/plugin-task-describe-cache.js";
import {
  defaultPrewarmStandbyLeaseRegistry,
  isPrewarmStandbyLeasesEnabled,
  resolvePrewarmStandbyLeaseTtlMs,
  type PrewarmStandbyLeaseRegistry,
  type PrewarmStandbyLeaseStats,
} from "../native-runtime/prewarm-standby-lease-registry.js";
import { materializeSkillAsset } from "../native-runtime/runtime-context.js";
import { prepareHeartbeatExecutionConfiguration } from "./execution-configuration.js";
import {
  computeWarmTurnWorkspacePolicyScope,
  defaultWarmTurnPrepareCache,
  type WarmTurnPrepareCache,
} from "./warm-turn-prepare-cache.js";

export const PREWARM_DEBOUNCE_MS = 60_000;
export const PREWARM_MAX_ACTIVE_PER_USER = 2;
export const PREWARM_MAX_STARTS_PER_WINDOW = 10;
export const PREWARM_IDLE_TTL_MS = 150_000;
export const PREWARM_ENV_WAKE_TIMEOUT_MS = 10_000;
export const PREWARM_SYNTHETIC_ISSUE_ID = "00000000-0000-4000-8000-000000000000";

const NON_INVOKABLE_AGENT_STATUSES = new Set(["paused", "terminated", "pending_approval"]);

export const PREWARM_MAX_MENTIONED_SKILL_KEYS = 20;
export const PREWARM_MAX_SKILL_KEY_LENGTH = 160;

export function normalizeMentionedSkillKeys(keys?: readonly string[] | null): string[] {
  if (!keys || keys.length === 0) return [];
  const normalized = new Set<string>();
  for (const raw of keys) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > PREWARM_MAX_SKILL_KEY_LENGTH) continue;
    normalized.add(trimmed);
    if (normalized.size >= PREWARM_MAX_MENTIONED_SKILL_KEYS) break;
  }
  return [...normalized].sort();
}

export type AgentPrewarmSource = "composer" | "onboarding";
export type AgentPrewarmMode = "memory_only" | "full";
export type AgentPrewarmStatus = "started" | "debounced" | "skipped";

export function formatPrewarmScopeSignature(
  projectId: string | null,
  mentionedSkillKeys: readonly string[],
  mode: AgentPrewarmMode = "full",
): string {
  return `${projectId ?? ""}\0${mentionedSkillKeys.join("\u001f")}\0${mode}`;
}

export interface AgentPrewarmRequest {
  companyId: string;
  userId: string;
  agentId: string;
  source?: AgentPrewarmSource;
  mode?: AgentPrewarmMode;
  previousAgentId?: string | null;
  projectId?: string | null;
  mentionedSkillKeys?: string[];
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
  mode?: AgentPrewarmMode;
  projectId: string | null;
  mentionedSkillKeys: string[];
  signal: AbortSignal;
}

export type AgentPrewarmRunner = (input: AgentPrewarmRunnerInput) => Promise<void>;

export interface AgentPrewarmCoordinatorOptions {
  runner: AgentPrewarmRunner;
  standbyLeaseRegistry?: PrewarmStandbyLeaseRegistry;
  now?: () => number;
  debounceMs?: number;
  maxActivePerUser?: number;
  maxStartsPerWindow?: number;
  idleTtlMs?: number;
}

interface ActivePrewarmEntry {
  agentId: string;
  scopeSignature: string;
  startedAtMs: number;
  expiresAtMs: number;
  controller: AbortController;
  idleTimer: ReturnType<typeof setTimeout>;
  done: Promise<void>;
}

interface InFlightPrewarmEntry {
  done: Promise<void>;
  controller: AbortController;
  scopeSignature: string;
  mode: AgentPrewarmMode;
  baseScope: string;
  pendingRestart: {
    companyId: string;
    userId: string;
    agentId: string;
    source: AgentPrewarmSource;
    mode: AgentPrewarmMode;
    projectId: string | null;
    mentionedSkillKeys: string[];
    scopeSignature: string;
  } | null;
}

export function isAgentPrewarmEligibleStatus(status: string | null | undefined): boolean {
  return typeof status === "string" && status.length > 0 && !NON_INVOKABLE_AGENT_STATUSES.has(status);
}

export class AgentPrewarmCoordinator {
  private readonly runner: AgentPrewarmRunner;
  private readonly standbyLeaseRegistry: PrewarmStandbyLeaseRegistry;
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly maxActivePerUser: number;
  private readonly maxStartsPerWindow: number;
  private readonly idleTtlMs: number;
  private readonly activeByUser = new Map<string, Map<string, ActivePrewarmEntry>>();
  private readonly inFlightByUser = new Map<string, Map<string, InFlightPrewarmEntry>>();
  private readonly lastTriggeredAt = new Map<string, { ts: number; scopeSignature: string; mode: AgentPrewarmMode; baseScope: string }>();
  private readonly lastRestartedAt = new Map<string, number>();
  private readonly recentStartsByUser = new Map<string, number[]>();
  private disposed = false;

  constructor(options: AgentPrewarmCoordinatorOptions) {
    this.runner = options.runner;
    this.standbyLeaseRegistry = options.standbyLeaseRegistry ?? defaultPrewarmStandbyLeaseRegistry;
    this.now = options.now ?? (() => Date.now());
    this.debounceMs = options.debounceMs ?? PREWARM_DEBOUNCE_MS;
    this.maxActivePerUser = options.maxActivePerUser ?? PREWARM_MAX_ACTIVE_PER_USER;
    this.maxStartsPerWindow = options.maxStartsPerWindow ?? PREWARM_MAX_STARTS_PER_WINDOW;
    this.idleTtlMs = options.idleTtlMs ?? PREWARM_IDLE_TTL_MS;
  }

  getStandbyLeaseStats(companyId: string): PrewarmStandbyLeaseStats {
    return this.standbyLeaseRegistry.getStatsForCompany(companyId);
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
    const [companyId, userId] = userKey.split(":");
    for (const [agentId, entry] of userMap.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        clearTimeout(entry.idleTimer);
        entry.controller.abort();
        if (companyId && userId) {
          void this.standbyLeaseRegistry.cancelForUserAgent(companyId, userId, agentId, "expired");
        }
        userMap.delete(agentId);
      }
    }
    if (userMap.size === 0) {
      this.activeByUser.delete(userKey);
    }
  }

  private pruneStaleDebounce(nowMs: number): void {
    if (this.lastTriggeredAt.size >= 256) {
      for (const [key, entry] of this.lastTriggeredAt.entries()) {
        if (nowMs - entry.ts >= this.debounceMs) {
          this.lastTriggeredAt.delete(key);
        }
      }
    }
    if (this.lastRestartedAt.size >= 256) {
      for (const [key, ts] of this.lastRestartedAt.entries()) {
        if (nowMs - ts >= this.debounceMs) {
          this.lastRestartedAt.delete(key);
        }
      }
    }
    if (this.recentStartsByUser.size >= 256) {
      for (const [userKey, timestamps] of this.recentStartsByUser.entries()) {
        const fresh = timestamps.filter((ts) => nowMs - ts < this.debounceMs);
        if (fresh.length === 0) {
          this.recentStartsByUser.delete(userKey);
        } else {
          this.recentStartsByUser.set(userKey, fresh);
        }
      }
    }
  }

  private isRateLimited(userKey: string, nowMs: number): boolean {
    const timestamps = this.recentStartsByUser.get(userKey);
    if (!timestamps) return false;
    const fresh = timestamps.filter((ts) => nowMs - ts < this.debounceMs);
    if (fresh.length === 0) {
      this.recentStartsByUser.delete(userKey);
      return false;
    }
    this.recentStartsByUser.set(userKey, fresh);
    return fresh.length >= this.maxStartsPerWindow;
  }

  private recordStart(userKey: string, nowMs: number): void {
    const existing = this.recentStartsByUser.get(userKey) ?? [];
    const fresh = existing.filter((ts) => nowMs - ts < this.debounceMs);
    fresh.push(nowMs);
    this.recentStartsByUser.set(userKey, fresh);
  }

  cancel(companyId: string, userId: string, agentId: string): boolean {
    const userKey = this.userScopeKey(companyId, userId);
    void this.standbyLeaseRegistry.cancelForUserAgent(companyId, userId, agentId);
    const inFlightEntry = this.inFlightByUser.get(userKey)?.get(agentId);
    let cancelled = false;
    if (inFlightEntry?.pendingRestart) {
      inFlightEntry.pendingRestart = null;
      cancelled = true;
    }
    const userMap = this.activeByUser.get(userKey);
    if (!userMap) return cancelled;
    const existing = userMap.get(agentId);
    if (!existing) return cancelled;
    clearTimeout(existing.idleTimer);
    existing.controller.abort();
    userMap.delete(agentId);
    if (userMap.size === 0) {
      this.activeByUser.delete(userKey);
    }
    return true;
  }

  private startPrewarmEntry(input: {
    companyId: string;
    userId: string;
    agentId: string;
    source: AgentPrewarmSource;
    mode: AgentPrewarmMode;
    projectId: string | null;
    mentionedSkillKeys: string[];
    scopeSignature: string;
    nowMs: number;
    cancelledPreviousAgentId: string | null;
  }): AgentPrewarmResult {
    if (this.disposed || isIdleTaskDrainActive()) {
      return {
        status: "skipped",
        agentId: input.agentId,
        reason: "shutting_down",
        cancelledPreviousAgentId: input.cancelledPreviousAgentId,
      };
    }

    const userKey = this.userScopeKey(input.companyId, input.userId);
    if (this.isRateLimited(userKey, input.nowMs)) {
      return {
        status: "skipped",
        agentId: input.agentId,
        reason: "rate_limited",
        cancelledPreviousAgentId: input.cancelledPreviousAgentId,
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
      void this.standbyLeaseRegistry.cancelForUserAgent(input.companyId, input.userId, oldestAgentId, "evicted");
      userMap.delete(oldestAgentId);
      evictedAgentId = oldestAgentId;
    }

    if ((this.inFlightByUser.get(userKey)?.size ?? 0) >= this.maxActivePerUser) {
      return {
        status: "skipped",
        agentId: input.agentId,
        reason: "concurrency_limit",
        cancelledPreviousAgentId: input.cancelledPreviousAgentId,
        evictedAgentId,
      };
    }

    const controller = new AbortController();
    const idleTimer = setTimeout(() => {
      const currentMap = this.activeByUser.get(userKey);
      const current = currentMap?.get(input.agentId);
      if (current && current.controller === controller) {
        controller.abort();
        void this.standbyLeaseRegistry.cancelForUserAgent(input.companyId, input.userId, input.agentId, "expired");
        currentMap?.delete(input.agentId);
        if (currentMap && currentMap.size === 0) {
          this.activeByUser.delete(userKey);
        }
      }
    }, this.idleTtlMs);
    idleTimer.unref?.();

    this.lastTriggeredAt.set(
      this.debounceKey(input.companyId, input.userId, input.agentId),
      {
        ts: input.nowMs,
        scopeSignature: input.scopeSignature,
        mode: input.mode,
        baseScope: `${input.projectId ?? ""}\0${input.mentionedSkillKeys.join("\u001f")}`,
      },
    );
    this.recordStart(userKey, input.nowMs);

    let runPromise: Promise<void>;
    try {
      runPromise = Promise.resolve(
        this.runner({
          companyId: input.companyId,
          userId: input.userId,
          agentId: input.agentId,
          source: input.source,
          mode: input.mode,
          projectId: input.projectId,
          mentionedSkillKeys: input.mentionedSkillKeys,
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

    const inFlightEntry: InFlightPrewarmEntry = {
      done: Promise.resolve(),
      controller,
      scopeSignature: input.scopeSignature,
      mode: input.mode,
      baseScope: `${input.projectId ?? ""}\0${input.mentionedSkillKeys.join("\u001f")}`,
      pendingRestart: null,
    };

    const done = trackIdleWork(
      runPromise
        .catch((err) => {
          if (!controller.signal.aborted) {
            logger.debug(
              { err, companyId: input.companyId, agentId: input.agentId, source: input.source },
              "agent prewarm background task failed",
            );
          }
        })
        .finally(() => {
          const currentInFlight = this.inFlightByUser.get(userKey);
          if (currentInFlight?.get(input.agentId) === inFlightEntry) {
            currentInFlight.delete(input.agentId);
            if (currentInFlight.size === 0) {
              this.inFlightByUser.delete(userKey);
            }
            const restart = inFlightEntry.pendingRestart;
            inFlightEntry.pendingRestart = null;
            if (restart && !this.disposed && !isIdleTaskDrainActive()) {
              this.startPrewarmEntry({
                ...restart,
                nowMs: this.now(),
                cancelledPreviousAgentId: null,
              });
            }
          }
        }),
    );

    inFlightEntry.done = done;
    userInFlight.set(input.agentId, inFlightEntry);

    userMap.set(input.agentId, {
      agentId: input.agentId,
      scopeSignature: input.scopeSignature,
      startedAtMs: input.nowMs,
      expiresAtMs: input.nowMs + this.idleTtlMs,
      controller,
      idleTimer,
      done,
    });

    return {
      status: "started",
      agentId: input.agentId,
      cancelledPreviousAgentId: input.cancelledPreviousAgentId,
      evictedAgentId,
    };
  }

  request(input: AgentPrewarmRequest): AgentPrewarmResult {
    const nowMs = this.now();
    const userKey = this.userScopeKey(input.companyId, input.userId);
    const source: AgentPrewarmSource = input.source ?? "composer";
    const mode: AgentPrewarmMode = input.mode ?? "full";
    const projectId = input.projectId ?? null;
    const mentionedSkillKeys = normalizeMentionedSkillKeys(input.mentionedSkillKeys);
    const baseScope = `${projectId ?? ""}\0${mentionedSkillKeys.join("\u001f")}`;
    const scopeSignature = formatPrewarmScopeSignature(projectId, mentionedSkillKeys, mode);

    this.pruneExpired(userKey, nowMs);
    this.pruneStaleDebounce(nowMs);

    let cancelledPreviousAgentId: string | null = null;
    if (input.previousAgentId && input.previousAgentId !== input.agentId) {
      if (this.cancel(input.companyId, input.userId, input.previousAgentId)) {
        cancelledPreviousAgentId = input.previousAgentId;
      }
    }

    if (this.disposed || isIdleTaskDrainActive()) {
      return {
        status: "skipped",
        agentId: input.agentId,
        reason: "shutting_down",
        cancelledPreviousAgentId,
      };
    }

    const dKey = this.debounceKey(input.companyId, input.userId, input.agentId);
    const inFlightEntry = this.inFlightByUser.get(userKey)?.get(input.agentId);
    if (inFlightEntry) {
      if (
        mode === "memory_only" &&
        inFlightEntry.mode === "full" &&
        inFlightEntry.baseScope === baseScope &&
        !inFlightEntry.controller.signal.aborted
      ) {
        return {
          status: "debounced",
          agentId: input.agentId,
          reason: "in_flight",
          cancelledPreviousAgentId,
        };
      }
      if (inFlightEntry.scopeSignature !== scopeSignature && !inFlightEntry.controller.signal.aborted) {
        this.cancel(input.companyId, input.userId, input.agentId);
      }
      if (inFlightEntry.controller.signal.aborted) {
        // If a restart is already queued while settling, update it in-place to the
        // latest requested scope without charging another restart slot.
        if (inFlightEntry.pendingRestart !== null) {
          inFlightEntry.pendingRestart = {
            companyId: input.companyId,
            userId: input.userId,
            agentId: input.agentId,
            source,
            mode,
            projectId,
            mentionedSkillKeys,
            scopeSignature,
          };
          return {
            status: "started",
            agentId: input.agentId,
            reason: "restarting_after_cancel",
            cancelledPreviousAgentId,
          };
        }
        const lastRestartTs = this.lastRestartedAt.get(dKey);
        const restartAllowed = lastRestartTs === undefined || nowMs - lastRestartTs >= this.debounceMs;
        if (restartAllowed && !this.isRateLimited(userKey, nowMs)) {
          this.lastRestartedAt.set(dKey, nowMs);
          inFlightEntry.pendingRestart = {
            companyId: input.companyId,
            userId: input.userId,
            agentId: input.agentId,
            source,
            mode,
            projectId,
            mentionedSkillKeys,
            scopeSignature,
          };
          return {
            status: "started",
            agentId: input.agentId,
            reason: "restarting_after_cancel",
            cancelledPreviousAgentId,
          };
        }
      }
      return {
        status: "debounced",
        agentId: input.agentId,
        reason: "in_flight",
        cancelledPreviousAgentId,
      };
    }

    const previousEntry = this.lastTriggeredAt.get(dKey);
    if (previousEntry !== undefined && nowMs - previousEntry.ts < this.debounceMs) {
      if (mode === "memory_only" && previousEntry.mode === "full" && previousEntry.baseScope === baseScope) {
        return {
          status: "debounced",
          agentId: input.agentId,
          reason: "debounced",
          cancelledPreviousAgentId,
        };
      }
      const isModeUpgrade =
        mode === "full" && previousEntry.mode === "memory_only" && previousEntry.baseScope === baseScope;
      const lastRestartTs = this.lastRestartedAt.get(dKey);
      const scopeRestartAllowed =
        previousEntry.scopeSignature !== scopeSignature &&
        (isModeUpgrade || lastRestartTs === undefined || nowMs - lastRestartTs >= this.debounceMs) &&
        !this.isRateLimited(userKey, nowMs);
      if (!scopeRestartAllowed) {
        return {
          status: "debounced",
          agentId: input.agentId,
          reason: "debounced",
          cancelledPreviousAgentId,
        };
      }
      if (!isModeUpgrade) {
        this.lastRestartedAt.set(dKey, nowMs);
      }
    }

    return this.startPrewarmEntry({
      companyId: input.companyId,
      userId: input.userId,
      agentId: input.agentId,
      source,
      mode,
      projectId,
      mentionedSkillKeys,
      scopeSignature,
      nowMs,
      cancelledPreviousAgentId,
    });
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
    const userKey = this.userScopeKey(companyId, userId);
    return (
      this.activeByUser.get(userKey)?.get(agentId)?.done ??
      this.inFlightByUser.get(userKey)?.get(agentId)?.done
    );
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    const pending: Promise<void>[] = [];
    for (const userMap of this.activeByUser.values()) {
      for (const entry of userMap.values()) {
        clearTimeout(entry.idleTimer);
        entry.controller.abort();
        pending.push(entry.done);
      }
    }
    for (const inFlightMap of this.inFlightByUser.values()) {
      for (const entry of inFlightMap.values()) {
        entry.pendingRestart = null;
        entry.controller.abort();
        pending.push(entry.done);
      }
    }
    this.activeByUser.clear();
    this.inFlightByUser.clear();
    this.lastTriggeredAt.clear();
    this.lastRestartedAt.clear();
    this.recentStartsByUser.clear();
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    await this.standbyLeaseRegistry.shutdown();
  }

  dispose(): void {
    void this.shutdown();
  }
}

export interface AgentPrewarmRuntimeDeps {
  pluginWorkerManager?: PluginWorkerManager;
  warmPrepareCache?: WarmTurnPrepareCache;
  pluginTaskDescribeCache?: PluginTaskDescribeCache;
  standbyLeaseRegistry?: PrewarmStandbyLeaseRegistry;
  envWakeTimeoutMs?: number;
  resumePluginEnvironmentLease?: typeof resumePluginEnvironmentLease;
  probePluginEnvironmentDriver?: typeof probePluginEnvironmentDriver;
  describePluginEnvironmentTaskForPrewarm?: typeof describePluginEnvironmentTaskForPrewarm;
  acquireStandbyPluginEnvironmentLease?: typeof acquireStandbyPluginEnvironmentLease;
  materializeSkillAsset?: typeof materializeSkillAsset;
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

  const resolvedProject = input.projectId
    ? await db
        .select({
          id: projects.id,
          companyId: projects.companyId,
          env: projects.env,
          executionWorkspacePolicy: projects.executionWorkspacePolicy,
        })
        .from(projects)
        .where(and(eq(projects.id, input.projectId), eq(projects.companyId, agent.companyId)))
        .then((rows) => rows[0] ?? null)
    : null;
  // Fail closed if caller supplied a projectId outside agent's company
  if (input.projectId && !resolvedProject) return;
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

  const trustPreset = resolveCoreTrustPreset({
    companyId: agent.companyId,
    agent: {
      companyId: agent.companyId,
      permissions: agent.permissions,
    },
    ...(resolvedProject
      ? {
          project: {
            companyId: resolvedProject.companyId,
            executionWorkspacePolicy: resolvedProject.executionWorkspacePolicy,
          },
        }
      : {}),
  });
  const agentSnapshotKey = {
    companyId: agent.companyId,
    agentId: agent.id,
    actingUserId: input.userId,
    adapterType: agent.adapterType,
    workspacePolicyScope: computeWarmTurnWorkspacePolicyScope({
      projectId: resolvedProject?.id ?? null,
      selectedEnvironmentId,
      trustPreset,
      requestedExecutionWorkspaceMode: "shared_workspace",
      useIsolatedTaskDirectory: false,
      explicitTaskDirectory: false,
      routineId: null,
    }),
  };

  const tasks: Array<Promise<unknown>> = [];

  if (input.mentionedSkillKeys.length > 0 && trustPreset.kind === "standard") {
    const skillKeys = normalizeMentionedSkillKeys(input.mentionedSkillKeys);
    if (skillKeys.length > 0) {
      const materializeAsset = deps.materializeSkillAsset ?? materializeSkillAsset;
      tasks.push(
        (async () => {
          if (input.signal.aborted) return;
          const scopedSkills = companySkillService(db, {
            actor: { type: "agent", agentId: agent.id, companyId: agent.companyId },
          });
          const entries = await scopedSkills.listRuntimeSkillEntries(agent.companyId, {
            onlyKeys: new Set(skillKeys),
            materializeMissing: true,
          });
          for (const entry of entries) {
            if (input.signal.aborted) return;
            if (!entry.source) continue;
            await materializeAsset(entry.source).catch(() => undefined);
          }
        })(),
      );
    }
  }

  if (trustPreset.kind === "standard" && !warmCache.hasAgentSnapshot(agentSnapshotKey)) {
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
          id: randomUUID(), companyId: agent.companyId, agentId: agent.id,
          invocationSource: "on_demand", triggerDetail: "prewarm", status: "running",
          startedAt: now, finishedAt: null, error: null, wakeupRequestId: null,
          exitCode: null, signal: null, usageJson: null, resultJson: null,
          sessionIdBefore: null, sessionIdAfter: null, logStore: null, logRef: null,
          logBytes: null, logSha256: null, logCompressed: false, stdoutExcerpt: null,
          stderrExcerpt: null, errorCode: null, externalRunId: null, processPid: null,
          processStartedAt: null, retryOfRunId: null, processLossRetryCount: 0,
          runnerInstanceId: null, environmentLeaseId: null,
          contextSnapshot: { prewarmSource: input.source }, createdAt: now, updatedAt: now,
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
              taskProjectContext: resolvedProject
                ? { id: resolvedProject.id, env: resolvedProject.env }
                : null,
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
    input.mode !== "memory_only" &&
    selectedEnvironmentForConfig &&
    selectedEnvironmentForConfig.driver === "plugin" &&
    deps.pluginWorkerManager
  ) {
    const workerManager = deps.pluginWorkerManager;
    const envConfig = selectedEnvironmentForConfig.config as unknown as PluginEnvironmentConfig;
    const envId = selectedEnvironmentForConfig.id;
    const timeoutMs = deps.envWakeTimeoutMs ?? PREWARM_ENV_WAKE_TIMEOUT_MS;
    tasks.push(
      (async () => {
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
        const standbyRegistry = deps.standbyLeaseRegistry ?? defaultPrewarmStandbyLeaseRegistry;
        const sourceAdapterConfig = parseObject(agent.adapterConfig);
        const preconfiguredHome =
          agent.adapterType === "paperclip_runner" && sourceAdapterConfig.homeMode === "preconfigured";
        const hasManagedAiBinding =
          !preconfiguredHome && Boolean(agent.runtimeConfig?.aiConnection);
        const resolvedEnvForStandby = resolveRunnerEnvironmentForRun(
          selectedEnvironmentForConfig,
          agent.adapterType,
          sourceAdapterConfig,
          undefined,
          hasManagedAiBinding ? "prewarm-managed" : undefined,
          { reusableLeaseSupported: true },
        );
        const standbyEnvConfig = resolvedEnvForStandby.config as unknown as PluginEnvironmentConfig;
        const acquireStandby = async () => {
          if (
            input.signal.aborted ||
            agent.adapterType !== "paperclip_runner" ||
            !isPrewarmStandbyLeasesEnabled()
          ) {
            return null;
          }
          const acquireFn = deps.acquireStandbyPluginEnvironmentLease ?? acquireStandbyPluginEnvironmentLease;
          const result = await acquireFn({
            db, workerManager, companyId: agent.companyId, userId: input.userId,
            agentId: agent.id, environmentId: envId, config: standbyEnvConfig,
            source: input.source, ttlMs: resolvePrewarmStandbyLeaseTtlMs(), timeoutMs,
            signal: input.signal, standbyRegistry,
          }).catch(() => null);
          if (!input.signal.aborted && result?.status === "acquired" && result.providerLease.providerLeaseId) {
            const describeTask = deps.describePluginEnvironmentTaskForPrewarm ?? describePluginEnvironmentTaskForPrewarm;
            await describeTask({
              db, workerManager, companyId: agent.companyId, agentId: agent.id,
              environmentId: envId, projectId: resolvedProject?.id ?? null,
              config: standbyEnvConfig, providerLeaseId: result.providerLease.providerLeaseId,
              leaseMetadata: parseObject(result.providerLease.metadata), timeoutMs,
              describeCache: deps.pluginTaskDescribeCache ?? defaultPluginTaskDescribeCache,
            }).catch(() => undefined);
          }
          return result;
        };
        if (reusableLease?.providerLeaseId) {
          const useRealDriver = !deps.resumePluginEnvironmentLease;
          const resumeLease = deps.resumePluginEnvironmentLease ?? resumePluginEnvironmentLease;
          let resolveWorkerSettled: (() => void) | undefined;
          const workerSettled = useRealDriver
            ? new Promise<void>((resolve) => {
                resolveWorkerSettled = resolve;
              })
            : Promise.resolve();
          const resumeSettled = await Promise.allSettled([
            resumeLease({
              db,
              workerManager,
              companyId: agent.companyId,
              environmentId: envId,
              config: envConfig,
              providerLeaseId: reusableLease.providerLeaseId,
              leaseMetadata: parseObject(reusableLease.metadata),
              timeoutMs,
              onWorkerSettled: resolveWorkerSettled,
            }),
            workerSettled,
          ]);
          const resumedLease =
            resumeSettled[0]?.status === "fulfilled" ? resumeSettled[0].value : null;
          const activeProviderLeaseId =
            resumedLease?.providerLeaseId ?? reusableLease.providerLeaseId;
          const activeLeaseMetadata = parseObject(
            resumedLease?.metadata ?? reusableLease.metadata,
          );
          if (!input.signal.aborted && activeProviderLeaseId) {
            const useRealDescribe = !deps.describePluginEnvironmentTaskForPrewarm;
            const describeTask =
              deps.describePluginEnvironmentTaskForPrewarm ??
              describePluginEnvironmentTaskForPrewarm;
            let resolveDescribeSettled: (() => void) | undefined;
            const describeSettled = useRealDescribe
              ? new Promise<void>((resolve) => {
                  resolveDescribeSettled = resolve;
                })
              : Promise.resolve();
            await Promise.allSettled([
              describeTask({
                db,
                workerManager,
                companyId: agent.companyId,
                agentId: agent.id,
                environmentId: envId,
                projectId: resolvedProject?.id ?? null,
                config: envConfig,
                providerLeaseId: activeProviderLeaseId,
                leaseMetadata: activeLeaseMetadata,
                timeoutMs,
                onWorkerSettled: resolveDescribeSettled,
                describeCache: deps.pluginTaskDescribeCache ?? defaultPluginTaskDescribeCache,
              }),
              describeSettled,
            ]);
          }
        } else {
          const acquiredStandby = await acquireStandby().catch(() => null);
          if (!acquiredStandby && !input.signal.aborted) {
            const useRealDriver = !deps.probePluginEnvironmentDriver;
            const probeDriver = deps.probePluginEnvironmentDriver ?? probePluginEnvironmentDriver;
            let resolveWorkerSettled: (() => void) | undefined;
            const workerSettled = useRealDriver
              ? new Promise<void>((resolve) => {
                  resolveWorkerSettled = resolve;
                })
              : Promise.resolve();
            await Promise.allSettled([
              probeDriver({
                db,
                workerManager,
                companyId: agent.companyId,
                environmentId: envId,
                config: envConfig,
                timeoutMs,
                onWorkerSettled: resolveWorkerSettled,
              }),
              workerSettled,
            ]);
          }
        }
      })(),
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
    standbyLeaseRegistry: deps.standbyLeaseRegistry,
  });
}
