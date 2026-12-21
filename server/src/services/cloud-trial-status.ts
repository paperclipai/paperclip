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
  DEFAULT_ONBOARDING_VARIANT,
  FREE_INFERENCE_ONBOARDING_VARIANT,
  isAgentUsingCloudTrialInference,
  isFreeInferenceOnboardingVariant,
  normalizeOnboardingVariant,
  type CloudTrialBlockedRunSummary,
  type CloudTrialGateReason,
  type CloudTrialHeldIssueSummary,
  type CloudTrialInferenceState,
  type CloudTrialInferenceStatus,
  type OnboardingVariant,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { accessService } from "./access.js";
import type { AuthorizationActor } from "./authorization.js";
import { isAgentSetupDraft } from "../modules/agent-lifecycle/index.js";
import { instanceSettingsService } from "./instance-settings.js";
import {
  getResolvedCloudTrialInferenceEnabled,
  getResolvedOnboardingVariant,
  setResolvedCloudTrialInferenceEnabled,
  setResolvedOnboardingVariant,
} from "./cloud-posthog-cohort.js";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { resolveOnboardingVariant } from "./cloud-posthog-config.js";
import { publishLiveEvent } from "./live-events.js";
import { trackCloudPostHogEvent } from "../telemetry.js";
import {
  CloudTrialExhaustedError,
  CloudTrialWorkRequiresModelError,
  type CloudTrialKeyStore,
} from "./cloud-trial-key-store.js";
import { inspectManagedAiPluginCompanyState } from "./managed-ai-exhaustion.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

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

export interface EffectiveOnboardingConfig {
  onboardingVariant: OnboardingVariant;
  trialInferenceEnabled: boolean;
}

/**
 * Resolves the effective onboarding variant and whether starter trial inference
 * is enabled, combining the Cloud control-plane `/v1/tenant/onboarding-config`
 * response with `PAPERCLIP_ONBOARDING_VARIANT`, `PAPERCLIP_MANAGED_CONFIG`, and
 * the instance's `enableCloudTrialInference` experimental flag.
 */
export async function resolveEffectiveOnboardingConfig(
  db: Db,
  keyStore?: CloudTrialKeyStore,
  options: { forceRefresh?: boolean; allowRemoteFetch?: boolean } = {},
): Promise<EffectiveOnboardingConfig> {
  const allowRemoteFetch = options.allowRemoteFetch !== false;
  const [experimental, remote] = await Promise.all([
    instanceSettingsService(db)
      .getExperimental()
      .catch(() => null),
    keyStore
      ? allowRemoteFetch
        ? keyStore.fetchOnboardingConfig(Boolean(options.forceRefresh))
        : Promise.resolve(
            keyStore.getCachedOnboardingConfig() ?? keyStore.fallbackOnboardingConfig(),
          )
      : Promise.resolve(null),
  ]);

  const legacyFlagEnabled = experimental?.enableCloudTrialInference === true;
  let onboardingVariant: OnboardingVariant;
  let trialInferenceEnabled: boolean;

  if (remote && (remote.source === "cloud" || remote.source === "env")) {
    onboardingVariant = normalizeOnboardingVariant(remote.onboardingVariant);
    trialInferenceEnabled =
      remote.trialInferenceEnabled ||
      isFreeInferenceOnboardingVariant(onboardingVariant) ||
      legacyFlagEnabled;
  } else if (legacyFlagEnabled) {
    onboardingVariant = FREE_INFERENCE_ONBOARDING_VARIANT;
    trialInferenceEnabled = true;
  } else if (remote) {
    onboardingVariant = normalizeOnboardingVariant(remote.onboardingVariant);
    trialInferenceEnabled =
      remote.trialInferenceEnabled || isFreeInferenceOnboardingVariant(onboardingVariant);
  } else {
    onboardingVariant = resolveOnboardingVariant(process.env);
    trialInferenceEnabled = isFreeInferenceOnboardingVariant(onboardingVariant);
  }

  if (!keyStore || keyStore.env === process.env) {
    setResolvedOnboardingVariant(onboardingVariant);
    setResolvedCloudTrialInferenceEnabled(trialInferenceEnabled);
  }

  return { onboardingVariant, trialInferenceEnabled };
}

/**
 * Enforces server-side eligibility before any route permits setting
 * `runtimeConfig.cloudTrialInference: true`: either the instance flag or the
 * assigned onboarding variant must enable trial inference, and the company
 * must not already have an active AI connection.
 */
export async function assertCloudTrialInferenceEligible(
  db: Db,
  companyId: string,
  keyStore?: CloudTrialKeyStore,
): Promise<void> {
  const effective = await resolveEffectiveOnboardingConfig(db, keyStore);
  if (!effective.trialInferenceEnabled) {
    throw unprocessable("Cloud starter inference is not enabled on this instance.", {
      code: "cloud_trial_disabled",
    });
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
  if (existingAiConnection) {
    throw unprocessable(
      "Cloud starter inference is only available before a model provider is connected.",
      { code: "cloud_trial_ineligible_existing_connection" },
    );
  }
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
  keyStore: CloudTrialKeyStore,
): Promise<{
  held: boolean;
  heldIssueIds: string[];
  heldIssues: CloudTrialHeldIssueSummary[];
}> {
  // Fast-path skip on non-Cloud / self-hosted stacks without trial config and
  // stubbed unit-test DBs. On any Cloud-managed stack, always check persisted
  // trial agents in DB even after a cold restart before caches are warm.
  const trialMayBeActive =
    isCloudManagedInstance(keyStore.env) ||
    keyStore.getGateReason(companyId) !== null ||
    keyStore.getCached() !== null ||
    (keyStore.env === process.env &&
      (getResolvedCloudTrialInferenceEnabled() === true ||
        isFreeInferenceOnboardingVariant(getResolvedOnboardingVariant()))) ||
    isFreeInferenceOnboardingVariant(resolveOnboardingVariant(keyStore.env));
  if (!trialMayBeActive || typeof (db as { select?: unknown }).select !== "function") {
    return { held: false, heldIssueIds: [], heldIssues: [] };
  }

  const { trialOnly } = await isCompanyOnTrialOnlyInference(db, companyId);
  if (!trialOnly) {
    return { held: false, heldIssueIds: [], heldIssues: [] };
  }

  const cached = keyStore.getCached();
  const gateReason: CloudTrialGateReason =
    cached?.status === "exhausted" ? "exhausted" : "work_requires_model";

  // Record the in-memory hold FIRST so the gate and OpenRouter proxy fail
  // closed immediately even if durable marker persistence hits a transient DB error.
  const { heldIssues, newlyHeld } = keyStore.holdIssue(companyId, issue);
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
      status: cached?.status ?? "active",
      gateReason,
      llmBlocked: true,
      heldIssueCount: heldIssueIds.length,
    },
  });

  if (newlyHeld) {
    trackCloudPostHogEvent(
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
  keyStore: CloudTrialKeyStore,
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
    keyStore.clearHeldIssues(companyId);
    return [];
  }

  const inMemory = keyStore.getHeldIssues(companyId);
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
  // were closed/parked), sync keyStore with DB. When `fromDb` is empty but
  // `inMemory` is non-empty, verify whether those in-memory IDs are still open
  // executable issues in DB (handles unit tests where activityLog insert is mocked).
  if (fromDb.length > 0) {
    const dbIds = new Set(fromDb.map((item) => item.id));
    for (const stale of inMemory) {
      if (!dbIds.has(stale.id)) {
        keyStore.removeHeldIssue(companyId, stale.id);
      }
    }
    for (const item of fromDb) {
      keyStore.holdIssue(companyId, item);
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
          keyStore.removeHeldIssue(companyId, item.id);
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
      return keyStore.getHeldIssues(companyId);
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
  keyStore: CloudTrialKeyStore,
): Promise<void> {
  const inMemoryGateReason = keyStore.getGateReason(companyId);
  const trialMayBeActive =
    inMemoryGateReason !== null ||
    keyStore.getCached() !== null ||
    getResolvedCloudTrialInferenceEnabled() === true ||
    isFreeInferenceOnboardingVariant(getResolvedOnboardingVariant());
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
    const heldIssueIds = keyStore.getHeldIssues(companyId).map((h) => h.id);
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
  const heldIssues = await resolveHeldTrialIssues(db, companyId, keyStore, true);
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

  const recentRuns = await db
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
    .limit(Math.max(trialAgentIds.length * 4, 20));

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

export async function getCompanyCloudTrialStatus(
  db: Db,
  companyId: string,
  keyStore: CloudTrialKeyStore,
  options: {
    refreshUsage?: boolean;
    actor?: AuthorizationActor;
    pluginWorkerManager?: PluginWorkerManager;
  } = {},
): Promise<CloudTrialInferenceStatus> {
  const [effective, companyAgents] = await Promise.all([
    resolveEffectiveOnboardingConfig(db, keyStore, {
      forceRefresh: Boolean(options.refreshUsage),
    }),
    db
      .select({
        id: agents.id,
        companyId: agents.companyId,
        name: agents.name,
        role: agents.role,
        title: agents.title,
        runtimeConfig: agents.runtimeConfig,
        createdByUserId: agents.createdByUserId,
        lifecycleState: agents.lifecycleState,
        pauseReason: agents.pauseReason,
      })
      .from(agents)
      .where(
        and(
          eq(agents.companyId, companyId),
          ne(agents.status, "terminated"),
          ne(agents.status, "pending_approval"),
        ),
      ),
  ]);
  const enabled = effective.trialInferenceEnabled;
  const onboardingVariant = effective.onboardingVariant;

  const legacyTrialAgentRows = companyAgents.filter((a) => isAgentUsingCloudTrialInference(a.runtimeConfig));
  const managedAiState = await inspectManagedAiPluginCompanyState(db, companyId, companyAgents, {
    pluginWorkerManager: options.pluginWorkerManager,
    checkLiveExhaustion: true,
  });
  const managedAgentIds = managedAiState.managedAgents.map((a) => a.id);
  const managedBlockedRun =
    managedAgentIds.length > 0 && !managedAiState.hasNonManagedAiConnection
      ? await findLatestExhaustedTrialRun(db, companyId, managedAgentIds).catch(() => null)
      : null;
  const effectiveExhaustedPluginKeys = new Set(managedAiState.exhaustedPluginKeys);
  if (managedBlockedRun) {
    const blockedPluginKey = managedAiState.agentPluginKeyById.get(managedBlockedRun.agentId);
    if (blockedPluginKey && !managedAiState.liveHealthyPluginKeys.has(blockedPluginKey)) {
      effectiveExhaustedPluginKeys.add(blockedPluginKey);
    }
  }
  const exhaustedManagedAgentRows = managedAiState.managedAgents.filter((agent) => {
    const pluginKey = managedAiState.agentPluginKeyById.get(agent.id);
    return Boolean(pluginKey && effectiveExhaustedPluginKeys.has(pluginKey));
  });
  const managedAiExhausted =
    exhaustedManagedAgentRows.length > 0 && !managedAiState.hasNonManagedAiConnection;

  const seenTrialIds = new Set(legacyTrialAgentRows.map((a) => a.id));
  const trialAgentRows = managedAiExhausted
    ? [
        ...legacyTrialAgentRows,
        ...exhaustedManagedAgentRows.filter((a) => !seenTrialIds.has(a.id)),
      ]
    : legacyTrialAgentRows;
  const trialAgents = trialAgentRows.map((a) => ({
    id: a.id,
    name: a.name,
    role: a.role,
    title: a.title,
  }));
  const trialAgentIds = trialAgents.map((a) => a.id);

  const canMigratePromise = (async (): Promise<boolean> => {
    if (!options.actor) return true;
    if (options.actor.type !== "board" || !options.actor.userId) return false;
    if (options.actor.isInstanceAdmin) return true;
    const membership = options.actor.memberships?.find(
      (m) => m.companyId === companyId && m.status === "active",
    );
    if (membership?.membershipRole === "viewer") return false;
    if (trialAgentRows.length > 0) {
      const checks = await Promise.all(
        trialAgentRows.map((agent) => canActorConfigureTrialAgent(db, options.actor!, agent)),
      );
      return checks.every(Boolean);
    }
    const decision = await accessService(db).decide({
      actor: options.actor,
      action: "agent_config:update",
      resource: { type: "company", companyId },
    });
    return decision.allowed;
  })();

  const heldIssuesPromise =
    legacyTrialAgentRows.length > 0
      ? (async () => {
          const allHeldIssues = await resolveHeldTrialIssues(db, companyId, keyStore, true);
          if (!enabled) {
            return { allHeldIssues, heldIssues: [] as CloudTrialHeldIssueSummary[] };
          }
          const heldIssues = await filterReadableHeldIssues(db, companyId, allHeldIssues, options.actor);
          return { allHeldIssues, heldIssues };
        })()
      : Promise.resolve({
          allHeldIssues: [] as CloudTrialHeldIssueSummary[],
          heldIssues: [] as CloudTrialHeldIssueSummary[],
        });

  const keyStatePromise = enabled
    ? (async () => {
        let state = keyStore.getCached();
        if (!state || options.refreshUsage) {
          try {
            state = await keyStore.fetchKeyFromCloudOrLocal(Boolean(options.refreshUsage));
            if (options.refreshUsage && state.status === "active") {
              await keyStore.probeOpenRouterUsage(companyId, true);
              state = keyStore.getCached() ?? state;
            }
          } catch (err) {
            logger.warn({ err, companyId }, "Failed to fetch Cloud trial inference status");
            state = {
              status: "unavailable",
              reason: "cloud_unavailable",
              apiKey: null,
              limitUsdCents: 0,
              spentUsdCents: 0,
              remainingUsdCents: 0,
              defaultModel: keyStore.configuredDefaultModel(),
              fetchedAtMs: keyStore.now(),
              lastUsageProbeAtMs: 0,
            };
          }
        }
        return state;
      })()
    : Promise.resolve(null);

  const [canMigrate, blockedRun, { allHeldIssues, heldIssues }, keyState] = await Promise.all([
    canMigratePromise,
    findLatestExhaustedTrialRun(db, companyId, trialAgentIds),
    heldIssuesPromise,
    keyStatePromise,
  ]);
  const heldIssueIds = heldIssues.map((h) => h.id);

  if (!enabled || !keyState) {
    if (managedAiExhausted) {
      return {
        enabled: true,
        onboardingVariant,
        provider: "openrouter",
        status: "exhausted",
        reason: "managed_ai_budget_exhausted",
        gateReason: "exhausted",
        llmBlocked: true,
        heldIssueIds: [],
        heldIssues: [],
        limitUsdCents: 0,
        spentUsdCents: 0,
        remainingUsdCents: 0,
        defaultModel: keyStore.configuredDefaultModel(),
        canMigrate,
        trialAgentIds,
        trialAgents,
        blockedRun: blockedRun ?? managedBlockedRun,
      };
    }
    return {
      enabled: false,
      onboardingVariant,
      provider: "openrouter",
      status: "unavailable",
      reason: "feature_disabled",
      gateReason: null,
      llmBlocked: false,
      heldIssueIds: [],
      heldIssues: [],
      limitUsdCents: 0,
      spentUsdCents: 0,
      remainingUsdCents: 0,
      defaultModel: keyStore.configuredDefaultModel(),
      canMigrate,
      trialAgentIds,
      trialAgents,
      blockedRun,
    };
  }

  const state = keyState;

  // If the user already migrated every trial agent to their own subscription, report migrated.
  const effectiveStatus: CloudTrialInferenceState =
    managedAiExhausted
      ? "exhausted"
      : state.status === "exhausted" && trialAgentIds.length === 0 && companyAgents.length > 0
        ? "migrated"
        : blockedRun && state.status === "active"
          ? "exhausted"
          : state.status;

  const gateReason: CloudTrialGateReason | null =
    trialAgentIds.length === 0
      ? null
      : effectiveStatus === "exhausted"
        ? "exhausted"
        : allHeldIssues.length > 0
          ? "work_requires_model"
          : null;

  return {
    enabled: true,
    onboardingVariant,
    provider: "openrouter",
    status: effectiveStatus,
    ...(state.reason ? { reason: state.reason } : {}),
    gateReason,
    llmBlocked: gateReason !== null,
    heldIssueIds,
    heldIssues,
    limitUsdCents: state.limitUsdCents,
    spentUsdCents: state.spentUsdCents,
    remainingUsdCents: effectiveStatus === "exhausted" ? 0 : state.remainingUsdCents,
    defaultModel: state.defaultModel,
    canMigrate,
    trialAgentIds,
    trialAgents,
    blockedRun,
  };
}
