import { and, asc, desc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  heartbeatRuns,
  issues,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  isAgentUsingCloudTrialInference,
  isFreeInferenceOnboardingVariant,
  type CloudTrialBlockedRunSummary,
  type CloudTrialGateReason,
  type CloudTrialHeldIssueSummary,
} from "@paperclipai/shared";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { logger } from "../middleware/logger.js";
import { accessService } from "./access.js";
import type { AuthorizationActor } from "./authorization.js";
import { isAgentSetupDraft } from "../modules/agent-lifecycle/index.js";
import {
  getResolvedCloudTrialInferenceEnabled,
  getResolvedOnboardingVariant,
  resolveOnboardingVariant,
} from "./cloud-onboarding-state.js";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { publishLiveEvent } from "./live-events.js";
import { emitServerTelemetryPluginEvent } from "../telemetry.js";
import {
  CloudTrialExhaustedError,
  CloudTrialWorkRequiresModelError,
  type CloudTrialState,
} from "./cloud-trial-types.js";

const EXHAUSTION_ERROR_CODES = new Set([
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  "native_provider_usage_limit",
]);

export const CLOUD_TRIAL_WORK_GATE_NON_EXECUTABLE_STATUSES = [
  "backlog",
  "in_review",
  "done",
  "cancelled",
] as const;

const CLOUD_TRIAL_WORK_GATE_NON_EXECUTABLE_STATUS_SET = new Set<string>(
  CLOUD_TRIAL_WORK_GATE_NON_EXECUTABLE_STATUSES,
);

export function isCloudTrialWorkGateExecutableStatus(status?: string | null): boolean {
  return Boolean(status && !CLOUD_TRIAL_WORK_GATE_NON_EXECUTABLE_STATUS_SET.has(status));
}

export const CLOUD_TRIAL_ISSUE_HELD_ACTIVITY_ACTION = "cloud_trial.issue_held" as const;

export const CLOUD_TRIAL_WORK_GATE_EXEMPT_ORIGIN_KINDS = [
  "onboarding_first_task",
  "task_watchdog",
  "harness_liveness_escalation",
  "stale_active_run_evaluation",
  "issue_productivity_review",
  "stranded_issue_recovery",
] as const;

const CLOUD_TRIAL_WORK_GATE_EXEMPT_ORIGIN_KIND_SET = new Set<string>(
  CLOUD_TRIAL_WORK_GATE_EXEMPT_ORIGIN_KINDS,
);

export function isCloudTrialWorkGateExemptOriginKind(originKind?: string | null): boolean {
  return Boolean(originKind && CLOUD_TRIAL_WORK_GATE_EXEMPT_ORIGIN_KIND_SET.has(originKind));
}

export interface TrialAgentCandidate {
  id: string;
  companyId: string;
  createdByUserId?: string | null;
  lifecycleState?: string;
  pauseReason?: string | null;
}

/**
 * Mirrors `assertCanConfigureAgentSetup` in `routes/agents.ts`:
 * requires `agent_config:update` on the target agent, or setup-draft creator
 * authority (`agents:create` + `createdByUserId === actor.userId` + draft state).
 */
export async function canActorConfigureTrialAgent(
  db: Db,
  actor: AuthorizationActor,
  targetAgent: TrialAgentCandidate,
): Promise<boolean> {
  if (actor.type !== "board" || !actor.userId) return false;
  if (actor.isInstanceAdmin) return true;
  const access = accessService(db);
  if (targetAgent.createdByUserId === actor.userId && isAgentSetupDraft(targetAgent)) {
    const createDecision = await access.decide({
      actor,
      action: "agents:create",
      resource: { type: "company", companyId: targetAgent.companyId },
    });
    if (createDecision.allowed) return true;
  }
  const updateDecision = await access.decide({
    actor,
    action: "agent_config:update",
    resource: { type: "agent", companyId: targetAgent.companyId, agentId: targetAgent.id },
  });
  return updateDecision.allowed;
}

export async function isCompanyOnTrialOnlyInference(
  db: Db,
  companyId: string,
): Promise<{ trialOnly: boolean; trialAgentIds: string[] }> {
  const companyAgents = await db
    .select({
      id: agents.id,
      runtimeConfig: agents.runtimeConfig,
    })
    .from(agents)
    .where(
      and(
        eq(agents.companyId, companyId),
        ne(agents.status, "terminated"),
        ne(agents.status, "pending_approval"),
      ),
    );
  const trialAgentIds = companyAgents
    .filter((a) => isAgentUsingCloudTrialInference(a.runtimeConfig))
    .map((a) => a.id);
  if (trialAgentIds.length === 0) {
    return { trialOnly: false, trialAgentIds: [] };
  }
  const [existingAiConnection] = await db
    .select({ id: toolConnections.id })
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.companyId, companyId),
        eq(toolConnections.connectionPurpose, "ai"),
        eq(toolConnections.enabled, true),
        eq(toolConnections.status, "active"),
      ),
    )
    .limit(1);
  return {
    trialOnly: !existingAiConnection,
    trialAgentIds,
  };
}

/**
 * Trigger B: when a subtask or manual task is created while the company only
 * has trial-only inference (active trial agents, no connected AI provider),
 * hold execution before heartbeat dispatch, flip the company gate to
 * `work_requires_model`, and broadcast `cloud_trial.status.updated` so the UI
 * immediately prompts the user to connect a model.
 */
const persistedHeldMarkerIds = new Set<string>();

export async function holdIssueForCloudTrialWorkGate(
  db: Db,
  companyId: string,
  issue: {
    id: string;
    identifier: string | null;
    title: string;
    assigneeAgentId: string | null;
  },
  state: CloudTrialState,
  options: { isExhausted?: boolean; hasActivePlugin?: boolean } = {},
): Promise<{
  held: boolean;
  heldIssueIds: string[];
  heldIssues: CloudTrialHeldIssueSummary[];
}> {
  // Fast-path skip on non-Cloud / self-hosted stacks without an active trial
  // plugin or trial config and stubbed unit-test DBs. On any Cloud-managed
  // stack or when an `ai.trial.provide` plugin is active, always check
  // persisted trial agents in DB even after a cold restart before caches warm.
  const trialMayBeActive =
    options.hasActivePlugin === true ||
    options.isExhausted === true ||
    isCloudManagedInstance(state.env) ||
    state.getHeldIssues(companyId).length > 0 ||
    (state.env === process.env &&
      (getResolvedCloudTrialInferenceEnabled() === true ||
        isFreeInferenceOnboardingVariant(getResolvedOnboardingVariant()))) ||
    isFreeInferenceOnboardingVariant(resolveOnboardingVariant(state.env));
  if (!trialMayBeActive || typeof (db as { select?: unknown }).select !== "function") {
    return { held: false, heldIssueIds: [], heldIssues: [] };
  }

  const { trialOnly } = await isCompanyOnTrialOnlyInference(db, companyId);
  if (!trialOnly) {
    return { held: false, heldIssueIds: [], heldIssues: [] };
  }

  const gateReason: CloudTrialGateReason =
    options.isExhausted === true ? "exhausted" : "work_requires_model";

  // Record the in-memory hold FIRST so the gate and OpenRouter proxy fail
  // closed immediately even if durable marker persistence hits a transient DB error.
  const { heldIssues, newlyHeld } = state.holdIssue(companyId, issue);
  const heldIssueIds = heldIssues.map((h) => h.id);

  const markerKey = `${companyId}:${issue.id}`;
  if (
    !persistedHeldMarkerIds.has(markerKey) &&
    typeof (db as { insert?: unknown }).insert === "function"
  ) {
    try {
      await db.insert(activityLog).values({
        companyId,
        actorType: "system",
        actorId: "cloud_trial_work_gate",
        action: CLOUD_TRIAL_ISSUE_HELD_ACTIVITY_ACTION,
        entityType: "issue",
        entityId: issue.id,
        details: {
          gateReason,
          assigneeAgentId: issue.assigneeAgentId,
        },
      });
      persistedHeldMarkerIds.add(markerKey);
    } catch (err) {
      logger.warn(
        { err, companyId, issueId: issue.id },
        "Failed to persist cloud_trial.issue_held marker; keeping fail-closed in-memory hold for retry",
      );
    }
  }

  // Keep the broadcast payload content-free (no private issue titles/ids);
  // clients refetch `/api/companies/:companyId/cloud-inference/status` which
  // enforces per-actor issue readability.
  publishLiveEvent({
    companyId,
    type: "cloud_trial.status.updated",
    payload: {
      status: options.isExhausted === true ? "exhausted" : "active",
      gateReason,
      llmBlocked: true,
      heldIssueCount: heldIssueIds.length,
    },
  });

  if (newlyHeld) {
    void emitServerTelemetryPluginEvent(
      "cloud_trial.work_gated",
      {
        gate_reason: gateReason,
        issue_id: issue.id,
        held_issue_count: heldIssueIds.length,
      },
      { companyId },
    );
  }

  return { held: true, heldIssueIds, heldIssues };
}

/**
 * Queries all open, executable issues that carry an explicit
 * `cloud_trial.issue_held` marker in `activityLog` via an inner join so
 * historical markers on closed/parked tasks are excluded in SQL and active
 * holds are never truncated by row caps.
 */
export async function findHeldTrialIssuesFromDb(
  db: Db,
  companyId: string,
): Promise<CloudTrialHeldIssueSummary[]> {
  const rows = await db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      assigneeAgentId: issues.assigneeAgentId,
      createdAt: issues.createdAt,
    })
    .from(issues)
    .innerJoin(
      activityLog,
      and(
        eq(activityLog.companyId, issues.companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, sql`${issues.id}::text`),
        eq(activityLog.action, CLOUD_TRIAL_ISSUE_HELD_ACTIVITY_ACTION),
      ),
    )
    .where(
      and(
        eq(issues.companyId, companyId),
        isNull(issues.conversationAgentId),
        isNull(issues.hiddenAt),
        notInArray(issues.status, [...CLOUD_TRIAL_WORK_GATE_NON_EXECUTABLE_STATUSES]),
        notInArray(issues.originKind, [...CLOUD_TRIAL_WORK_GATE_EXEMPT_ORIGIN_KINDS]),
      ),
    )
    .orderBy(asc(issues.createdAt));

  const deduped = new Map<string, CloudTrialHeldIssueSummary>();
  for (const row of rows) {
    if (deduped.has(row.id)) continue;
    deduped.set(row.id, {
      id: row.id,
      identifier: row.identifier ?? null,
      title: row.title,
      assigneeAgentId: row.assigneeAgentId ?? null,
      heldAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date().toISOString(),
    });
  }
  return Array.from(deduped.values());
}

/**
 * Resolves the active held issues for a company, hydrating from Postgres when
 * the company is on trial-only inference and pruning any stale in-memory holds
 * whose issues have moved to a non-executable/terminal status in DB.
 */
export async function resolveHeldTrialIssues(
  db: Db,
  companyId: string,
  state: CloudTrialState,
  hasTrialAgents: boolean,
): Promise<CloudTrialHeldIssueSummary[]> {
  if (!hasTrialAgents) return [];

  let existingAiConnection: { id: string } | undefined;
  try {
    [existingAiConnection] = await db
      .select({ id: toolConnections.id })
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.connectionPurpose, "ai"),
          eq(toolConnections.enabled, true),
          eq(toolConnections.status, "active"),
        ),
      )
      .limit(1);
  } catch {
    existingAiConnection = undefined;
  }
  if (existingAiConnection) {
    state.clearHeldIssues(companyId);
    return [];
  }

  const inMemory = state.getHeldIssues(companyId);
  let fromDb: CloudTrialHeldIssueSummary[] | null = null;
  try {
    fromDb = await findHeldTrialIssuesFromDb(db, companyId);
  } catch {
    fromDb = null;
  }
  if (!fromDb) {
    return inMemory;
  }

  // If DB returned authoritative held issues (or confirmed in-memory entries
  // were closed/parked), sync state with DB. When `fromDb` is empty but
  // `inMemory` is non-empty, verify whether those in-memory IDs are still open
  // executable issues in DB (handles unit tests where activityLog insert is mocked).
  if (fromDb.length > 0) {
    const dbIds = new Set(fromDb.map((item) => item.id));
    for (const stale of inMemory) {
      if (!dbIds.has(stale.id)) {
        state.removeHeldIssue(companyId, stale.id);
      }
    }
    for (const item of fromDb) {
      state.holdIssue(companyId, item);
    }
    return fromDb;
  }

  if (inMemory.length > 0) {
    try {
      const stillOpen = await db
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            inArray(issues.id, inMemory.map((item) => item.id)),
            isNull(issues.hiddenAt),
            notInArray(issues.status, [...CLOUD_TRIAL_WORK_GATE_NON_EXECUTABLE_STATUSES]),
          ),
        );
      const openIds = new Set(stillOpen.map((row) => row.id));
      for (const item of inMemory) {
        if (!openIds.has(item.id)) {
          state.removeHeldIssue(companyId, item.id);
          continue;
        }
        // Self-heal durability if an earlier marker insert failed transiently.
        const markerKey = `${companyId}:${item.id}`;
        if (
          !persistedHeldMarkerIds.has(markerKey) &&
          typeof (db as { insert?: unknown }).insert === "function"
        ) {
          try {
            await db.insert(activityLog).values({
              companyId,
              actorType: "system",
              actorId: "cloud_trial_work_gate",
              action: CLOUD_TRIAL_ISSUE_HELD_ACTIVITY_ACTION,
              entityType: "issue",
              entityId: item.id,
              details: {
                gateReason: "work_requires_model",
                assigneeAgentId: item.assigneeAgentId,
              },
            });
            persistedHeldMarkerIds.add(markerKey);
          } catch {
            // Keep in-memory hold and retry again on next status/gate check.
          }
        }
      }
      return state.getHeldIssues(companyId);
    } catch {
      return inMemory;
    }
  }

  return [];
}

/**
 * Filters held issue summaries to only those readable by `actor` (fail-closed)
 * so private task titles and identifiers never leak to other company members,
 * while preserving the company-wide `gateReason` and `llmBlocked` state.
 */
export async function filterReadableHeldIssues(
  db: Db,
  companyId: string,
  heldIssues: CloudTrialHeldIssueSummary[],
  actor?: AuthorizationActor,
  options?: { throwOnError?: boolean },
): Promise<CloudTrialHeldIssueSummary[]> {
  if (heldIssues.length === 0 || !actor || actor.isInstanceAdmin) {
    return heldIssues;
  }
  try {
    const rows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        status: issues.status,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          inArray(issues.id, heldIssues.map((h) => h.id)),
        ),
      );
    if (rows.length === 0) return [];
    const decisions = await accessService(db).decideReads(
      actor,
      rows.map((row) => ({
        type: "issue" as const,
        companyId: row.companyId,
        issueId: row.id,
        projectId: row.projectId,
        parentIssueId: row.parentId,
        assigneeAgentId: row.assigneeAgentId,
        assigneeUserId: row.assigneeUserId,
        status: row.status,
      })),
    );
    const readableIds = new Set<string>();
    rows.forEach((row, index) => {
      if (decisions[index]?.allowed) readableIds.add(row.id);
    });
    return heldIssues.filter((item) => readableIds.has(item.id));
  } catch (err) {
    if (options?.throwOnError) throw err;
    return [];
  }
}

/**
 * Enforces the "dismissible modal, LLM-blocked until connected" rule:
 * whenever `gateReason !== null` ("exhausted" OR "work_requires_model") and
 * the target agent is still a trial-only agent, refuse new chat/LLM turns
 * with a typed HTTP 402 error. Hydrates from DB on cold restart when trial
 * inference is active on this stack.
 */
export async function assertCompanyTrialLlmNotBlocked(
  db: Db,
  companyId: string,
  agentId: string,
  state: CloudTrialState,
  options: {
    isExhausted?: boolean;
    requiresModelForWork?: boolean;
    hasActivePlugin?: boolean;
  } = {},
): Promise<void> {
  const inMemoryHeldIssues = state.getHeldIssues(companyId);
  const inMemoryGateReason: CloudTrialGateReason | null =
    options.isExhausted === true
      ? "exhausted"
      : inMemoryHeldIssues.length > 0 || options.requiresModelForWork === true
        ? "work_requires_model"
        : null;
  const trialMayBeActive =
    options.hasActivePlugin === true ||
    inMemoryGateReason !== null ||
    isCloudManagedInstance(state.env) ||
    (state.env === process.env &&
      (getResolvedCloudTrialInferenceEnabled() === true ||
        isFreeInferenceOnboardingVariant(getResolvedOnboardingVariant()))) ||
    isFreeInferenceOnboardingVariant(resolveOnboardingVariant(state.env));
  if (!trialMayBeActive) {
    return;
  }

  const [agent] = await db
    .select({
      id: agents.id,
      runtimeConfig: agents.runtimeConfig,
    })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
    .limit(1);
  if (!agent || !isAgentUsingCloudTrialInference(agent.runtimeConfig)) {
    return;
  }

  if (inMemoryGateReason === "exhausted") {
    throw new CloudTrialExhaustedError(undefined, {
      companyId,
      agentId,
      gateReason: "exhausted",
    });
  }
  if (inMemoryGateReason === "work_requires_model") {
    const heldIssueIds = inMemoryHeldIssues.map((h) => h.id);
    throw new CloudTrialWorkRequiresModelError(undefined, {
      companyId,
      agentId,
      gateReason: "work_requires_model",
      heldIssueIds,
    });
  }

  // Cold-start / post-sleep-wake hydration from DB:
  const blockedRun = await findLatestExhaustedTrialRun(db, companyId, [agentId]).catch(() => null);
  if (blockedRun) {
    throw new CloudTrialExhaustedError(undefined, {
      companyId,
      agentId,
      gateReason: "exhausted",
      runId: blockedRun.runId,
    });
  }
  const heldIssues = await resolveHeldTrialIssues(db, companyId, state, true);
  if (heldIssues.length > 0) {
    throw new CloudTrialWorkRequiresModelError(undefined, {
      companyId,
      agentId,
      gateReason: "work_requires_model",
      heldIssueIds: heldIssues.map((h) => h.id),
    });
  }
}

/**
 * Finds the most recent blocked trial run ONLY among agents whose *latest* run
 * ended with a trial exhaustion error. Once credits are restored or a newer
 * run succeeds, older historical failures no longer pin the blocking modal.
 */
export async function findLatestExhaustedTrialRun(
  db: Db,
  companyId: string,
  trialAgentIds: string[],
): Promise<CloudTrialBlockedRunSummary | null> {
  if (trialAgentIds.length === 0) return null;

  // Read-only, so a replay after a transient connection failure is safe.
  const recentRuns = await retryIdempotentDatabaseOperation(() => db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      issueId: heartbeatRuns.issueId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      errorCode: heartbeatRuns.errorCode,
      finishedAt: heartbeatRuns.finishedAt,
      createdAt: heartbeatRuns.createdAt,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        inArray(heartbeatRuns.agentId, trialAgentIds),
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(Math.max(trialAgentIds.length * 4, 20)));

  const seenAgents = new Set<string>();
  for (const run of recentRuns) {
    if (seenAgents.has(run.agentId)) continue;
    seenAgents.add(run.agentId);
    if (run.errorCode && EXHAUSTION_ERROR_CODES.has(run.errorCode)) {
      return {
        runId: run.id,
        agentId: run.agentId,
        issueId: run.nativeIssueId ?? run.issueId ?? null,
        failedAt: (run.finishedAt ?? run.createdAt).toISOString(),
      };
    }
  }
  return null;
}
