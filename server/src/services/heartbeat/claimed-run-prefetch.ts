import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { publishDatabaseWorkSettled } from "@paperclipai/db/work-signals";
import {
  agents,
  chatActions,
  heartbeatRuns,
  issues,
  projectWorkspaces,
} from "@paperclipai/db";
import { CHAT_COMPLETION_WAKE_REASON } from "../chat-completion-delivery.js";
import { retryIdempotentDatabaseOperation, retryIdempotentDatabaseWave } from "../../database-retry.js";
import { parseObject } from "../../adapters/utils.js";
import { deriveCommentId, extractWakeCommentIds } from "../../modules/run-dispatch/index.js";
import { deriveTaskKeyWithHeartbeatFallback } from "./run-state.js";
import { readByEarlierTurnCommentIds } from "../queued-comment-delivery.js";
import { readHeartbeatWakeComments } from "./run-preparation.js";
import { defaultWarmTurnPrepareCache, type WarmTurnEarlyFingerprintPrefetch } from "./warm-turn-prepare-cache.js";
import {
  loadWarmAttemptWave1Sidecar,
  type WarmAttemptWave1SidecarResult,
} from "./warm-attempt-sidecar.js";

export {
  loadWarmAttemptWave1Sidecar,
  type WarmAttemptWave1SidecarResult,
} from "./warm-attempt-sidecar.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export type ClaimedRunRow = typeof heartbeatRuns.$inferSelect;
export type ClaimedAgentRow = typeof agents.$inferSelect;
export type ConversationIdentityRow = {
  conversationAgentId: string | null;
  conversationUserId: string | null;
};

export interface ClaimedRunPrefetchEntry {
  run: ClaimedRunRow;
  agent: ClaimedAgentRow;
  capturedAtMs: number;
}

export interface ClaimedRunPrefetchCache {
  capture: (run: ClaimedRunRow, agent: ClaimedAgentRow, nowMs?: number) => void;
  take: (
    runId: string,
    options: {
      nowMs?: number;
      nativeLeaseOwner?: boolean;
      nativeRestartRecovery?: boolean;
    },
  ) => ClaimedRunPrefetchEntry | null;
}

export function createClaimedRunPrefetchCache(options?: {
  maxEntries?: number;
  ttlMs?: number;
}): ClaimedRunPrefetchCache {
  const maxEntries = options?.maxEntries ?? 128;
  const ttlMs = options?.ttlMs ?? 1_000;
  const entries = new Map<string, ClaimedRunPrefetchEntry>();

  return {
    capture(run, agent, nowMs = Date.now()) {
      if (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey) entries.delete(oldestKey);
      }
      entries.set(run.id, { run, agent, capturedAtMs: nowMs });
    },
    take(runId, opts) {
      const entry = entries.get(runId);
      if (!entry) return null;
      entries.delete(runId);
      const nowMs = opts.nowMs ?? Date.now();
      if (
        entry.run.id !== runId ||
        entry.run.status !== "running" ||
        opts.nativeLeaseOwner ||
        opts.nativeRestartRecovery ||
        nowMs - entry.capturedAtMs > ttlMs
      ) {
        return null;
      }
      return entry;
    },
  };
}

export function needsChatCompletionPreparation(run: Pick<ClaimedRunRow, "contextSnapshot">): boolean {
  const snapshot = parseObject(run.contextSnapshot);
  const wakeReason = readNonEmptyString(snapshot.wakeReason);
  if (wakeReason === "issue_children_completed" || wakeReason === CHAT_COMPLETION_WAKE_REASON) {
    return true;
  }
  return (
    Array.isArray(snapshot.chatCompletionDeliveryIds) &&
    snapshot.chatCompletionDeliveryIds.some((value) => typeof value === "string")
  );
}

export async function readIssueConversationIdentity(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<ConversationIdentityRow | null> {
  return retryIdempotentDatabaseOperation(() =>
    db
      .select({
        conversationAgentId: issues.conversationAgentId,
        conversationUserId: issues.conversationUserId,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
      .then((rows) => rows[0] ?? null),
  );
}

export async function readWakeupActionIsFailedRunRetry(
  db: Db,
  wakeupRequestId: string | null,
): Promise<boolean> {
  if (!wakeupRequestId) return false;
  return retryIdempotentDatabaseOperation(() =>
    db
      .select({ kind: chatActions.kind })
      .from(chatActions)
      .where(eq(chatActions.id, wakeupRequestId))
      .limit(1)
      .then((rows) => rows[0]?.kind === "failed_run_retry"),
  );
}

/**
 * 1-RTT atomic checkout adoption for an already `in_progress` non-conversation
 * task assigned to `agentId` whose preflight guards (assignable org chain, no
 * active subtree pause hold, no unresolved dependency blockers) were verified
 * in Wave 1. Returns `null` if any row predicate changed concurrently so the
 * caller falls back fail-closed to `issuesSvc.checkout(...)`.
 */
export async function adoptInProgressIssueCheckoutFast(
  db: Db,
  params: {
    companyId: string;
    issueId: string;
    agentId: string;
    runId: string;
  },
): Promise<typeof issues.$inferSelect | null> {
  const now = new Date();
  const [updated] = await db
    .update(issues)
    .set({
      checkoutRunId: params.runId,
      executionRunId: params.runId,
      executionLockedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(issues.id, params.issueId),
        eq(issues.companyId, params.companyId),
        eq(issues.status, "in_progress"),
        eq(issues.assigneeAgentId, params.agentId),
        sql`(${issues.checkoutRunId} IS NULL OR ${issues.checkoutRunId} = ${params.runId}::uuid)`,
        sql`(${issues.executionRunId} IS NULL OR ${issues.executionRunId} = ${params.runId}::uuid)`,
      ),
    )
    .returning();
  if (updated) {
    publishDatabaseWorkSettled(db, "live_run_recovery");
  }
  return updated ?? null;
}

export type InitialRunAttemptPrefetchedWave1<
  TIssueContext = unknown,
  TRuntimeState = unknown,
  TTaskSession = unknown,
  TEnvironment = unknown,
  TWakeComments = unknown,
> = {
  hintedIssueId: string | null;
  hintedTaskKey: string | null;
  hintedWakeCommentIds: string[];
  hintedCandidateEnvironmentId: string | null;
  issueContext: TIssueContext | null;
  sidecar: WarmAttemptWave1SidecarResult;
  runtimeState: TRuntimeState;
  taskSession: TTaskSession | null;
  candidateEnvironment: TEnvironment | null;
  localEnvironment: TEnvironment | null;
  wakeComments: TWakeComments;
  readByEarlierTurnCommentIds: Set<string> | undefined;
};

export type InitialRunAttemptResult<
  TIssueContext = unknown,
  TRuntimeState = unknown,
  TTaskSession = unknown,
  TEnvironment = unknown,
  TWakeComments = unknown,
> =
  | { status: "suppressed" }
  | { status: "missing" }
  | {
      status: "ready";
      run: ClaimedRunRow;
      prefetchedAgent: ClaimedAgentRow | null;
      conversationIdentity: ConversationIdentityRow | null | undefined;
      wakeupActionIsFailedRunRetry: boolean | undefined;
      prefetchedWave1?: InitialRunAttemptPrefetchedWave1<
        TIssueContext,
        TRuntimeState,
        TTaskSession,
        TEnvironment,
        TWakeComments
      >;
    };

export async function loadInitialRunAttempt<
  TIssueContext = unknown,
  TRuntimeState = unknown,
  TTaskSession = unknown,
  TEnvironment = unknown,
  TWakeComments = unknown,
>(params: {
  db: Db;
  runId: string;
  attemptStartedAtMs: number;
  nativeLeaseOwner?: boolean;
  nativeRestartRecovery?: boolean;
  prefetchCache: ClaimedRunPrefetchCache;
  /** Pass the run's agent, so a task drain that exempts that agent does not hold the run. */
  getSchedulingSuppression: (agentId?: string | null) => Promise<{ suppressed: boolean }>;
  releaseSuppressedRun: (runId: string) => Promise<void>;
  getRun: (runId: string) => Promise<ClaimedRunRow | null>;
  timeInitialWave: <T>(work: () => Promise<T>) => Promise<T>;
  buildWarmWave1Loaders?: (prefetched: ClaimedRunPrefetchEntry) => {
    hintedIssueId: string | null;
    hintedTaskKey: string | null;
    hintedWakeCommentIds: string[];
    hintedCandidateEnvironmentId: string | null;
    checkFailedRetry: boolean;
    loadIssueContext: () => Promise<TIssueContext | null>;
    loadRuntimeState: () => Promise<TRuntimeState>;
    loadTaskSession: () => Promise<TTaskSession | null>;
    loadCandidateEnvironment: () => Promise<TEnvironment | null>;
    loadLocalEnvironment?: () => Promise<TEnvironment | null>;
    loadWakeComments: () => Promise<TWakeComments>;
    loadReadByEarlierTurn: () => Promise<Set<string> | undefined>;
    onWave1Started?: () => void;
    onWave1Aborted?: () => Promise<void>;
  } | null;
}): Promise<
  InitialRunAttemptResult<
    TIssueContext,
    TRuntimeState,
    TTaskSession,
    TEnvironment,
    TWakeComments
  >
> {
  const prefetched = params.prefetchCache.take(params.runId, {
    nowMs: params.attemptStartedAtMs,
    nativeLeaseOwner: params.nativeLeaseOwner,
    nativeRestartRecovery: params.nativeRestartRecovery,
  });

  if (prefetched) {
    const warmLoaders = params.buildWarmWave1Loaders?.(prefetched) ?? null;
    if (warmLoaders) {
      warmLoaders.onWave1Started?.();
      const [
        suppressionRes,
        runRes,
        issueContextRes,
        sidecarRes,
        runtimeRes,
        taskSessionRes,
        candidateEnvRes,
        localEnvRes,
        wakeCommentsRes,
        readByEarlierRes,
      ] = await params.timeInitialWave(() =>
        retryIdempotentDatabaseWave([
          () => params.getSchedulingSuppression(prefetched.run.agentId),
          () => params.getRun(params.runId),
          () => warmLoaders.loadIssueContext(),
          () =>
            loadWarmAttemptWave1Sidecar(params.db, {
              companyId: prefetched.run.companyId,
              agentId: prefetched.agent.id,
              adapterType: prefetched.agent.adapterType,
              taskKey: warmLoaders.hintedTaskKey,
              runId: params.runId,
              runResponsibleUserId: prefetched.run.responsibleUserId,
              issueId: warmLoaders.hintedIssueId,
              wakeupRequestId: prefetched.run.wakeupRequestId,
              checkFailedRetry: warmLoaders.checkFailedRetry,
              wakeCommentIds: warmLoaders.hintedWakeCommentIds,
              candidateEnvironmentId: warmLoaders.hintedCandidateEnvironmentId,
              nowMs: params.attemptStartedAtMs,
            }),
          () => warmLoaders.loadRuntimeState(),
          () => warmLoaders.loadTaskSession(),
          () => warmLoaders.loadCandidateEnvironment(),
          () =>
            warmLoaders.loadLocalEnvironment
              ? warmLoaders.loadLocalEnvironment()
              : Promise.resolve(null),
          () => warmLoaders.loadWakeComments(),
          () => warmLoaders.loadReadByEarlierTurn(),
        ]),
      );
      if (suppressionRes.status === "rejected") {
        await warmLoaders.onWave1Aborted?.();
        throw suppressionRes.reason;
      }
      if (suppressionRes.value.suppressed) {
        await warmLoaders.onWave1Aborted?.();
        await params.releaseSuppressedRun(params.runId);
        return { status: "suppressed" };
      }
      if (runRes.status === "rejected") {
        await warmLoaders.onWave1Aborted?.();
        throw runRes.reason;
      }
      if (!runRes.value) {
        await warmLoaders.onWave1Aborted?.();
        return { status: "missing" };
      }
      const freshRun = runRes.value;
      const freshContext = parseObject(freshRun.contextSnapshot);
      const freshIssueId = readNonEmptyString(freshContext.issueId);
      const matchesHintedAgent = freshRun.agentId === prefetched.agent.id;
      const matchesHintedIssue = freshIssueId === warmLoaders.hintedIssueId;
      const matchesHintedWakeup = freshRun.wakeupRequestId === prefetched.run.wakeupRequestId;
      const loadedIssue =
        matchesHintedIssue && issueContextRes.status === "fulfilled"
          ? (issueContextRes.value as (TIssueContext & Partial<ConversationIdentityRow>) | null)
          : null;
      const canUseWave1 =
        matchesHintedAgent &&
        matchesHintedIssue &&
        matchesHintedWakeup &&
        freshRun.status === "running" &&
        issueContextRes.status === "fulfilled" &&
        sidecarRes.status === "fulfilled" &&
        runtimeRes.status === "fulfilled" &&
        taskSessionRes.status === "fulfilled" &&
        candidateEnvRes.status === "fulfilled" &&
        localEnvRes.status === "fulfilled" &&
        wakeCommentsRes.status === "fulfilled" &&
        readByEarlierRes.status === "fulfilled";
      if (!canUseWave1) {
        await warmLoaders.onWave1Aborted?.();
      }
      return {
        status: "ready",
        run: freshRun,
        prefetchedAgent: matchesHintedAgent ? prefetched.agent : null,
        conversationIdentity:
          matchesHintedIssue && issueContextRes.status === "fulfilled"
            ? loadedIssue
              ? {
                  conversationAgentId: loadedIssue.conversationAgentId ?? null,
                  conversationUserId: loadedIssue.conversationUserId ?? null,
                }
              : null
            : undefined,
        wakeupActionIsFailedRunRetry:
          matchesHintedWakeup && sidecarRes.status === "fulfilled"
            ? sidecarRes.value.wakeupActionIsFailedRunRetry
            : undefined,
        ...(canUseWave1
          ? {
              prefetchedWave1: {
                hintedIssueId: warmLoaders.hintedIssueId,
                hintedTaskKey: warmLoaders.hintedTaskKey,
                hintedWakeCommentIds: warmLoaders.hintedWakeCommentIds,
                hintedCandidateEnvironmentId: warmLoaders.hintedCandidateEnvironmentId,
                issueContext: issueContextRes.value,
                sidecar: sidecarRes.value,
                runtimeState: runtimeRes.value,
                taskSession: taskSessionRes.value,
                candidateEnvironment: candidateEnvRes.value,
                localEnvironment: localEnvRes.value,
                wakeComments: wakeCommentsRes.value,
                readByEarlierTurnCommentIds: readByEarlierRes.value,
              },
            }
          : {}),
      };
    }

    const hintedContext = parseObject(prefetched.run.contextSnapshot);
    const hintedIssueId = readNonEmptyString(hintedContext.issueId);
    const hintedHasChatFailedRunRetryKey = Object.hasOwn(hintedContext, "chatFailedRunRetry");
    const [suppressionRes, runRes, conversationIdentityRes, failedRetryRes] = await params.timeInitialWave(() =>
      retryIdempotentDatabaseWave([
        () => params.getSchedulingSuppression(prefetched.run.agentId),
        () => params.getRun(params.runId),
        () =>
          hintedIssueId
            ? readIssueConversationIdentity(params.db, prefetched.run.companyId, hintedIssueId)
            : Promise.resolve(null),
        () =>
          !hintedHasChatFailedRunRetryKey
            ? readWakeupActionIsFailedRunRetry(params.db, prefetched.run.wakeupRequestId)
            : Promise.resolve(false),
      ]),
    );
    if (suppressionRes.status === "rejected") throw suppressionRes.reason;
    if (suppressionRes.value.suppressed) {
      await params.releaseSuppressedRun(params.runId);
      return { status: "suppressed" };
    }
    if (runRes.status === "rejected") throw runRes.reason;
    if (!runRes.value) return { status: "missing" };
    const freshRun = runRes.value;
    const freshContext = parseObject(freshRun.contextSnapshot);
    const freshIssueId = readNonEmptyString(freshContext.issueId);
    const matchesHintedIssue = freshIssueId === hintedIssueId;
    const matchesHintedWakeup = freshRun.wakeupRequestId === prefetched.run.wakeupRequestId;
    return {
      status: "ready",
      run: freshRun,
      prefetchedAgent: freshRun.agentId === prefetched.agent.id ? prefetched.agent : null,
      conversationIdentity:
        matchesHintedIssue && conversationIdentityRes.status === "fulfilled"
          ? conversationIdentityRes.value
          : undefined,
      wakeupActionIsFailedRunRetry:
        matchesHintedWakeup && failedRetryRes.status === "fulfilled"
          ? failedRetryRes.value
          : undefined,
    };
  }

  const [suppressionRes, runRes] = await params.timeInitialWave(() =>
    retryIdempotentDatabaseWave([() => params.getSchedulingSuppression(), () => params.getRun(params.runId)]),
  );
  if (suppressionRes.status === "rejected") throw suppressionRes.reason;
  // The run's agent is known only once the run is read. Ask again for that
  // agent only when scheduling is held, so the common path stays one wave.
  const held = suppressionRes.value.suppressed
    && !(runRes.status === "fulfilled" && runRes.value
      && !(await params.getSchedulingSuppression(runRes.value.agentId)).suppressed);
  if (held) {
    await params.releaseSuppressedRun(params.runId);
    return { status: "suppressed" };
  }
  if (runRes.status === "rejected") throw runRes.reason;
  if (!runRes.value) return { status: "missing" };
  return {
    status: "ready",
    run: runRes.value,
    prefetchedAgent: null,
    conversationIdentity: undefined,
    wakeupActionIsFailedRunRetry: undefined,
  };
}

export async function settleWorkspaceAndContextWave<TWorkspace, TIssue, TDeps, TSettings, TTaskSession = null>(params: {
  loadWorkspaceSelection: () => Promise<TWorkspace>;
  loadIssueContext: () => Promise<TIssue>;
  loadDependencyReadiness: () => Promise<TDeps>;
  loadExperimentalSettings: () => Promise<TSettings>;
  loadTaskSession?: () => Promise<TTaskSession>;
  shouldRefetchIssueContext: () => boolean;
}): Promise<{
  freshWorkspace: TWorkspace;
  issueContext: TIssue;
  issueDependencyReadiness: TDeps;
  experimentalInstanceSettings: TSettings;
  taskSession: TTaskSession;
}> {
  const [workspaceRes, issueContextRes, dependencyRes, settingsRes, taskSessionRes] =
    await retryIdempotentDatabaseWave(
      [
        params.loadWorkspaceSelection,
        params.loadIssueContext,
        params.loadDependencyReadiness,
        params.loadExperimentalSettings,
        params.loadTaskSession ? params.loadTaskSession : () => Promise.resolve(null as TTaskSession),
      ],
      { nonRetriedIndices: [0] },
    );
  if (workspaceRes.status === "rejected") throw workspaceRes.reason;
  if (issueContextRes.status === "rejected") throw issueContextRes.reason;
  if (dependencyRes.status === "rejected") throw dependencyRes.reason;
  if (settingsRes.status === "rejected") throw settingsRes.reason;
  if (taskSessionRes.status === "rejected") throw taskSessionRes.reason;

  let issueContext = issueContextRes.value;
  if (params.shouldRefetchIssueContext()) {
    issueContext = await retryIdempotentDatabaseOperation(() => params.loadIssueContext());
  }
  return {
    freshWorkspace: workspaceRes.value,
    issueContext,
    issueDependencyReadiness: dependencyRes.value,
    experimentalInstanceSettings: settingsRes.value,
    taskSession: taskSessionRes.value,
  };
}

export async function executePostCheckoutPreparationWave<
  TRoutineEnv,
  TPlanWake,
  TIdentity,
  TWorkspaceBranch,
  TSshAuth,
>(params: {
  loadRoutineEnv: () => Promise<TRoutineEnv>;
  loadPlanWake: () => Promise<TPlanWake>;
  applyPlanWakeBeforeIdentity: (decision: TPlanWake) => void;
  waitForPlanWakeBeforeIdentity: boolean;
  loadIdentity: (routineEnv: TRoutineEnv) => Promise<TIdentity>;
  loadWorkspaceAndTrust: () => Promise<TWorkspaceBranch>;
  loadEarlySshAuth?: () => Promise<TSshAuth>;
}): Promise<{
  routineEnvContext: TRoutineEnv;
  acceptedPlanWakeRoutingDecision: TPlanWake;
  identity: TIdentity;
  workspaceAndTrust: TWorkspaceBranch;
  earlySshAuth: TSshAuth;
}> {
  const routineEnvPromise = params.loadRoutineEnv();
  const planWakePromise = params.loadPlanWake();
  const identityPromise = (async () => {
    const routineEnv = await routineEnvPromise;
    if (params.waitForPlanWakeBeforeIdentity) {
      const decision = await planWakePromise;
      params.applyPlanWakeBeforeIdentity(decision);
    }
    return params.loadIdentity(routineEnv);
  })();
  const workspaceAndTrustPromise = params.loadWorkspaceAndTrust();
  const earlySshAuthPromise = params.loadEarlySshAuth
    ? params.loadEarlySshAuth()
    : Promise.resolve(null as TSshAuth);

  const [workspaceAndTrustRes, planWakeRes, routineEnvRes, identityRes, earlySshAuthRes] =
    await Promise.allSettled([
      workspaceAndTrustPromise,
      planWakePromise,
      routineEnvPromise,
      identityPromise,
      earlySshAuthPromise,
    ]);

  if (workspaceAndTrustRes.status === "rejected") throw workspaceAndTrustRes.reason;
  if (planWakeRes.status === "rejected") throw planWakeRes.reason;
  if (routineEnvRes.status === "rejected") throw routineEnvRes.reason;
  if (!params.waitForPlanWakeBeforeIdentity) {
    params.applyPlanWakeBeforeIdentity(planWakeRes.value);
  }
  if (identityRes.status === "rejected") throw identityRes.reason;
  if (earlySshAuthRes.status === "rejected") throw earlySshAuthRes.reason;

  return {
    routineEnvContext: routineEnvRes.value,
    acceptedPlanWakeRoutingDecision: planWakeRes.value,
    identity: identityRes.value,
    workspaceAndTrust: workspaceAndTrustRes.value,
    earlySshAuth: earlySshAuthRes.value,
  };
}

export interface PostCheckoutReadPrefetchScope {
  taskProjectId: string | null;
  executionWorkspaceId: string | null | undefined;
  projectWorkspaceId: string | null | undefined;
  taskEnvironmentId: string | null;
}

export interface PostCheckoutReadPrefetch<TRoutineEnv, TWorkspaceReads, TSshAuth> {
  scope: PostCheckoutReadPrefetchScope;
  routineEnvPromise: Promise<TRoutineEnv>;
  workspaceReadsPromise: Promise<TWorkspaceReads>;
  earlySshAuthPromise: Promise<TSshAuth> | undefined;
  drain: () => Promise<unknown>;
}

/** Starts read-only post-checkout preparation queries in parallel with issue
 * checkout. Attaches rejection handlers immediately so aborting before the wave
 * consumes them never emits an unhandled rejection; callers must drain on error
 * or scope mismatch. */
export function startReadOnlyPostCheckoutPrefetch<TRoutineEnv, TWorkspaceReads, TSshAuth>(params: {
  scope: PostCheckoutReadPrefetchScope;
  loadRoutineEnv: () => Promise<TRoutineEnv>;
  loadWorkspaceReads: () => Promise<TWorkspaceReads>;
  loadEarlySshAuth?: () => Promise<TSshAuth>;
}): PostCheckoutReadPrefetch<TRoutineEnv, TWorkspaceReads, TSshAuth> {
  const routineEnvPromise = params.loadRoutineEnv();
  const workspaceReadsPromise = params.loadWorkspaceReads();
  const earlySshAuthPromise = params.loadEarlySshAuth ? params.loadEarlySshAuth() : undefined;
  routineEnvPromise.catch(() => {});
  workspaceReadsPromise.catch(() => {});
  earlySshAuthPromise?.catch(() => {});
  return {
    scope: params.scope,
    routineEnvPromise,
    workspaceReadsPromise,
    earlySshAuthPromise,
    drain: () => Promise.allSettled([routineEnvPromise, workspaceReadsPromise, earlySshAuthPromise]),
  };
}

export async function selectReusablePostCheckoutPrefetch<TRoutineEnv, TWorkspaceReads, TSshAuth>(
  prefetch: PostCheckoutReadPrefetch<TRoutineEnv, TWorkspaceReads, TSshAuth> | null,
  currentScope: PostCheckoutReadPrefetchScope,
): Promise<PostCheckoutReadPrefetch<TRoutineEnv, TWorkspaceReads, TSshAuth> | null> {
  if (!prefetch) return null;
  const matches =
    prefetch.scope.taskProjectId === currentScope.taskProjectId &&
    prefetch.scope.executionWorkspaceId === currentScope.executionWorkspaceId &&
    prefetch.scope.projectWorkspaceId === currentScope.projectWorkspaceId &&
    prefetch.scope.taskEnvironmentId === currentScope.taskEnvironmentId;
  if (matches) return prefetch;
  await prefetch.drain();
  return null;
}

export function loadPostCheckoutWorkspaceReads<TBoundWorkspace, TProjectContext>(params: {
  db: Db;
  companyId: string;
  issueId: string | null;
  externalProvider: unknown;
  scope: {
    taskProjectId: string | null;
    executionWorkspaceId: string | null | undefined;
    projectWorkspaceId: string | null | undefined;
  };
  timeWorkspaceContext: <T>(work: () => Promise<T>) => Promise<T>;
  getStoredExecutionWorkspace: (companyId: string, executionWorkspaceId: string) => Promise<TBoundWorkspace | null>;
  loadProjectContext: (projectId: string | null | undefined) => Promise<TProjectContext>;
  preloadedWorkspaceSelection?: typeof issues.$inferSelect["workspaceSelection"] | undefined;
  hasPreloadedWorkspaceSelection?: boolean;
  preloadedBoundWorkspacePromise?: Promise<TBoundWorkspace | null>;
  preloadedProjectContextPromise?: Promise<TProjectContext>;
}) {
  const {
    db,
    companyId,
    issueId,
    externalProvider,
    scope,
    timeWorkspaceContext,
    getStoredExecutionWorkspace,
    loadProjectContext,
  } = params;
  return Promise.all([
    issueId && !externalProvider
      ? params.hasPreloadedWorkspaceSelection
        ? timeWorkspaceContext(() =>
            Promise.resolve([{ intent: params.preloadedWorkspaceSelection ?? null }]),
          )
        : timeWorkspaceContext(() =>
            retryIdempotentDatabaseOperation(() =>
              db
                .select({ intent: issues.workspaceSelection })
                .from(issues)
                .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))),
            ),
          )
      : Promise.resolve([]),
    !externalProvider && scope.executionWorkspaceId
      ? (params.preloadedBoundWorkspacePromise ??
        timeWorkspaceContext(() =>
          retryIdempotentDatabaseOperation(() =>
            getStoredExecutionWorkspace(companyId, scope.executionWorkspaceId!),
          ),
        ))
      : Promise.resolve(null as TBoundWorkspace | null),
    !externalProvider && !scope.executionWorkspaceId && scope.projectWorkspaceId
      ? timeWorkspaceContext(() =>
          retryIdempotentDatabaseOperation(() =>
            db
              .select({ projectId: projectWorkspaces.projectId })
              .from(projectWorkspaces)
              .where(and(eq(projectWorkspaces.id, scope.projectWorkspaceId!), eq(projectWorkspaces.companyId, companyId))),
          ),
        )
      : Promise.resolve([]),
    params.preloadedProjectContextPromise ?? loadProjectContext(scope.taskProjectId),
  ]);
}

export async function runTaskWorkspaceSelectionAtAdmission<TReadiness extends { mode?: string } | null>(params: {
  db: Db;
  companyId: string;
  issueId: string | null;
  processLossRetryCount: number;
  canApplyWorkspaceSelection: boolean;
  readReadiness: () => Promise<TReadiness>;
  applyPendingSelection: () => Promise<boolean>;
  releaseAncestorBinding: () => Promise<boolean>;
  reconcileStaleProjectWorkspace: () => Promise<boolean>;
  preloadedIssueProbe?: {
    projectId: string | null;
    executionWorkspaceId: string | null;
    projectWorkspaceId: string | null;
    workspaceSelection: typeof issues.$inferSelect["workspaceSelection"];
    workspacePendingSelection: typeof issues.$inferSelect["workspacePendingSelection"];
    boundWorkspaceSourceIssueId?: string | null;
  } | null;
}): Promise<{ readiness: TReadiness; selectionChanged: boolean }> {
  const [readiness, issueWorkspaceProbe] = await Promise.all([
    params.readReadiness(),
    params.canApplyWorkspaceSelection && params.issueId
      ? params.preloadedIssueProbe !== undefined
        ? Promise.resolve(params.preloadedIssueProbe)
        : params.db
            .select({
              projectId: issues.projectId,
              executionWorkspaceId: issues.executionWorkspaceId,
              projectWorkspaceId: issues.projectWorkspaceId,
              workspaceSelection: issues.workspaceSelection,
              workspacePendingSelection: issues.workspacePendingSelection,
            })
            .from(issues)
            .where(and(eq(issues.id, params.issueId), eq(issues.companyId, params.companyId)))
            .limit(1)
            .then((rows) =>
              rows[0] ? { ...rows[0], boundWorkspaceSourceIssueId: undefined } : null,
            )
      : Promise.resolve(null),
  ]);
  if (!params.canApplyWorkspaceSelection || !params.issueId) {
    return { readiness, selectionChanged: false };
  }
  const changed =
    issueWorkspaceProbe?.workspacePendingSelection != null
      ? await params.applyPendingSelection()
      : false;
  const boundToOwnIssue =
    !changed &&
    issueWorkspaceProbe?.executionWorkspaceId != null &&
    issueWorkspaceProbe.boundWorkspaceSourceIssueId !== undefined &&
    issueWorkspaceProbe.boundWorkspaceSourceIssueId === params.issueId;
  const needsAncestorReleaseCheck =
    !boundToOwnIssue &&
    params.processLossRetryCount === 0 &&
    !(readiness && readiness.mode !== "fresh_isolated_workspace") &&
    (changed || issueWorkspaceProbe?.executionWorkspaceId != null);
  const released = needsAncestorReleaseCheck ? await params.releaseAncestorBinding() : false;
  const probeNeedsProjectReconcile =
    issueWorkspaceProbe != null &&
    issueWorkspaceProbe.executionWorkspaceId == null &&
    issueWorkspaceProbe.workspacePendingSelection == null &&
    ((issueWorkspaceProbe.projectId != null &&
      issueWorkspaceProbe.projectWorkspaceId == null &&
      issueWorkspaceProbe.workspaceSelection == null) ||
      (issueWorkspaceProbe.workspaceSelection?.source === "project" &&
        issueWorkspaceProbe.workspaceSelection.selection.kind === "configured_source"));
  const reconciledProjectWorkspace =
    params.processLossRetryCount === 0 && (changed || released || probeNeedsProjectReconcile)
      ? await params.reconcileStaleProjectWorkspace()
      : false;
  return {
    readiness,
    selectionChanged: changed || released || reconciledProjectWorkspace,
  };
}

export function createWarmAttemptWave1Loaders<
  TIssueContext,
  TRuntimeState,
  TTaskSession,
  TEnvironment,
  TSettings,
>(params: {
  db: Db;
  runId: string;
  timeIssueContext: <T>(work: () => Promise<T>) => Promise<T>;
  timeRuntimeState: <T>(work: () => Promise<T>) => Promise<T>;
  getIssueExecutionContext: (companyId: string, issueId: string) => Promise<TIssueContext | null>;
  ensureRuntimeState: (agent: ClaimedAgentRow) => Promise<TRuntimeState>;
  getTaskSession: (
    companyId: string,
    agentId: string,
    adapterType: string,
    taskKey: string,
  ) => Promise<TTaskSession | null>;
  getEnvironmentById: (id: string) => Promise<TEnvironment | null>;
  ensureLocalEnvironment: () => Promise<TEnvironment>;
  loadInstanceSettings: () => Promise<TSettings>;
  onSettingsPrefetched: (promise: Promise<TSettings>) => void;
  onEarlyFingerprintPrefetch: (prefetch: WarmTurnEarlyFingerprintPrefetch | null) => void;
  getEarlyFingerprintPrefetch: () => WarmTurnEarlyFingerprintPrefetch | null;
}) {
  return (prefetched: ClaimedRunPrefetchEntry) => {
    if (needsChatCompletionPreparation(prefetched.run)) return null;
    const hintedContext = parseObject(prefetched.run.contextSnapshot);
    const hintedIssueId = readNonEmptyString(hintedContext.issueId);
    const hintedTaskKey = deriveTaskKeyWithHeartbeatFallback(hintedContext, null);
    const hintedDerivedCommentId = deriveCommentId(hintedContext, null);
    const hintedWakeCommentIds = [
      ...new Set([
        ...extractWakeCommentIds(hintedContext),
        ...(hintedDerivedCommentId ? [hintedDerivedCommentId] : []),
      ]),
    ];
    const hintedCandidateEnvironmentId = prefetched.agent.defaultEnvironmentId ?? null;
    const checkFailedRetry = !Object.hasOwn(hintedContext, "chatFailedRunRetry");
    let sharedLocalEnvPromise: Promise<TEnvironment> | null = null;
    const getLocalEnvOnce = () => {
      sharedLocalEnvPromise ??= params.ensureLocalEnvironment();
      return sharedLocalEnvPromise;
    };
    return {
      hintedIssueId,
      hintedTaskKey,
      hintedWakeCommentIds,
      hintedCandidateEnvironmentId,
      checkFailedRetry,
      loadIssueContext: () =>
        hintedIssueId
          ? params.timeIssueContext(() =>
              params.getIssueExecutionContext(prefetched.run.companyId, hintedIssueId),
            )
          : Promise.resolve(null),
      loadRuntimeState: () =>
        params.timeRuntimeState(() => params.ensureRuntimeState(prefetched.agent)),
      loadTaskSession: () =>
        hintedTaskKey
          ? params.getTaskSession(
              prefetched.run.companyId,
              prefetched.agent.id,
              prefetched.agent.adapterType,
              hintedTaskKey,
            )
          : Promise.resolve(null),
      loadCandidateEnvironment: () =>
        hintedCandidateEnvironmentId
          ? params.getEnvironmentById(hintedCandidateEnvironmentId)
          : getLocalEnvOnce(),
      loadLocalEnvironment: () => getLocalEnvOnce(),
      loadWakeComments: () =>
        readHeartbeatWakeComments(
          params.db,
          prefetched.run.companyId,
          hintedIssueId,
          hintedWakeCommentIds,
          prefetched.run.id,
        ),
      loadReadByEarlierTurn: () =>
        hintedIssueId &&
        hintedWakeCommentIds.length > 0 &&
        hintedWakeCommentIds.length <= 8
          ? readByEarlierTurnCommentIds(params.db, {
              companyId: prefetched.run.companyId,
              issueId: hintedIssueId,
              agentId: prefetched.agent.id,
              commentIds: hintedWakeCommentIds,
              currentRunId: params.runId,
            }).catch(() => new Set<string>())
          : Promise.resolve(undefined),
      onWave1Started: () => {
        const settingsPromise = params.loadInstanceSettings();
        settingsPromise.catch(() => {});
        params.onSettingsPrefetched(settingsPromise);
        if (hintedIssueId) {
          params.onEarlyFingerprintPrefetch(
            defaultWarmTurnPrepareCache.startEarlyFingerprintPrefetch(params.db, {
              key: {
                companyId: prefetched.run.companyId,
                agentId: prefetched.agent.id,
                issueId: hintedIssueId,
              },
              selectedEnvironmentId: hintedCandidateEnvironmentId ?? undefined,
              wakeCommentIds: hintedWakeCommentIds,
            }),
          );
        }
      },
      onWave1Aborted: async () => {
        await params.getEarlyFingerprintPrefetch()?.drain();
        params.onEarlyFingerprintPrefetch(null);
      },
    };
  };
}
