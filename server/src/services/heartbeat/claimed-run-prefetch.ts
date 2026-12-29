import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, chatActions, heartbeatRuns, issues, projectWorkspaces } from "@paperclipai/db";
import { CHAT_COMPLETION_WAKE_REASON } from "../chat-completion-delivery.js";
import { retryIdempotentDatabaseOperation, retryIdempotentDatabaseWave } from "../../database-retry.js";
import { parseObject } from "../../adapters/utils.js";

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

export type InitialRunAttemptResult =
  | { status: "suppressed" }
  | { status: "missing" }
  | {
      status: "ready";
      run: ClaimedRunRow;
      prefetchedAgent: ClaimedAgentRow | null;
      conversationIdentity: ConversationIdentityRow | null | undefined;
      wakeupActionIsFailedRunRetry: boolean | undefined;
    };

export async function loadInitialRunAttempt(params: {
  db: Db;
  runId: string;
  attemptStartedAtMs: number;
  nativeLeaseOwner?: boolean;
  nativeRestartRecovery?: boolean;
  prefetchCache: ClaimedRunPrefetchCache;
  getSchedulingSuppression: () => Promise<{ suppressed: boolean }>;
  releaseSuppressedRun: (runId: string) => Promise<void>;
  getRun: (runId: string) => Promise<ClaimedRunRow | null>;
  timeInitialWave: <T>(work: () => Promise<T>) => Promise<T>;
}): Promise<InitialRunAttemptResult> {
  const prefetched = params.prefetchCache.take(params.runId, {
    nowMs: params.attemptStartedAtMs,
    nativeLeaseOwner: params.nativeLeaseOwner,
    nativeRestartRecovery: params.nativeRestartRecovery,
  });

  if (prefetched) {
    const hintedContext = parseObject(prefetched.run.contextSnapshot);
    const hintedIssueId = readNonEmptyString(hintedContext.issueId);
    const hintedHasChatFailedRunRetryKey = Object.hasOwn(hintedContext, "chatFailedRunRetry");
    const [suppressionRes, runRes, conversationIdentityRes, failedRetryRes] = await params.timeInitialWave(() =>
      retryIdempotentDatabaseWave([
        () => params.getSchedulingSuppression(),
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
  if (suppressionRes.value.suppressed) {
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
}) {
  const { db, companyId, issueId, externalProvider, scope, timeWorkspaceContext, getStoredExecutionWorkspace, loadProjectContext } = params;
  return Promise.all([
    issueId && !externalProvider
      ? timeWorkspaceContext(() =>
          retryIdempotentDatabaseOperation(() =>
            db
              .select({ intent: issues.workspaceSelection })
              .from(issues)
              .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))),
          ),
        )
      : Promise.resolve([]),
    !externalProvider && scope.executionWorkspaceId
      ? timeWorkspaceContext(() =>
          retryIdempotentDatabaseOperation(() =>
            getStoredExecutionWorkspace(companyId, scope.executionWorkspaceId!),
          ),
        )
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
    loadProjectContext(scope.taskProjectId),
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
}): Promise<{ readiness: TReadiness; selectionChanged: boolean }> {
  const [readiness, issueWorkspaceProbe] = await Promise.all([
    params.readReadiness(),
    params.canApplyWorkspaceSelection && params.issueId
      ? params.db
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
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);
  if (!params.canApplyWorkspaceSelection || !params.issueId) {
    return { readiness, selectionChanged: false };
  }
  const changed =
    issueWorkspaceProbe?.workspacePendingSelection != null
      ? await params.applyPendingSelection()
      : false;
  const needsAncestorReleaseCheck =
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
