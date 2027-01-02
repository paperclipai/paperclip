import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
} from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../../__tests__/helpers/embedded-postgres.js";
import { resetTables } from "../../../__tests__/helpers/reset-tables.js";
import * as usageReceipts from "../../usage-receipts.js";
import { createAgentIdentityRedactor } from "../../agent-identity-redaction.js";
import {
  createHeartbeatLifecycle,
  type HeartbeatLifecycleDependencies,
} from "../run-lifecycle.js";
import { createHeartbeatRunPreparation } from "../run-preparation.js";
import { createHeartbeatRunState, getAdapterSessionCodec } from "../run-state.js";
import { buildEffectiveRunSessionConfigMetadata } from "../workspaces.js";
import {
  createHeartbeatRunCompletion,
  type CompleteHeartbeatRunInput,
  type FailHeartbeatRunInput,
  type HeartbeatRunCompletionDependencies,
} from "../run-completion.js";

export type Dependencies = HeartbeatRunCompletionDependencies;

export function callbacks(db: Db) {
  const state = createHeartbeatRunState(db);
  const lifecycleDeps = {
    ...state,
    ...createHeartbeatRunPreparation(db),
    issuesSvc: { addComment: vi.fn(), listReviewAttention: vi.fn() },
    recovery: { escalateStrandedAssignedIssue: vi.fn() },
    companySkills: { completeTestRunForIssue: vi.fn() },
    budgets: { getInvocationBlock: vi.fn(async () => null) },
    treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
    enqueueWakeup: vi.fn(),
    getCurrentUserRedactionOptions: vi.fn<HeartbeatLifecycleDependencies["getCurrentUserRedactionOptions"]>(
      async () => ({ enabled: false }),
    ),
    getAgentInvokability: vi.fn<HeartbeatLifecycleDependencies["getAgentInvokability"]>(
      async () => ({ invokable: true }),
    ),
    emitTerminalAgentTaskRun: vi.fn(),
    budgetHooks: {},
  } satisfies HeartbeatLifecycleDependencies;
  const lifecycle = createHeartbeatLifecycle(db, lifecycleDeps);
  return {
    ...state,
    ...lifecycle,
    setRunStatusIfRunning: vi.fn(lifecycle.setRunStatusIfRunning),
    setWakeupStatus: vi.fn(lifecycle.setWakeupStatus),
    upsertTaskSession: vi.fn(state.upsertTaskSession),
    clearTaskSessions: vi.fn(state.clearTaskSessions),
    classifyAndPersistRunLiveness: vi.fn<Dependencies["classifyAndPersistRunLiveness"]>(async (run) => run),
    completeSkillTestRunForHeartbeatOutcome: vi.fn<Dependencies["completeSkillTestRunForHeartbeatOutcome"]>(
      async () => null,
    ),
    refreshContinuationSummaryForRun: vi.fn<Dependencies["refreshContinuationSummaryForRun"]>(async () => null),
    findRunIssueComment: vi.fn<Dependencies["findRunIssueComment"]>(async () => null),
    findLatestCompletedFinalAgentMessage: vi.fn<Dependencies["findLatestCompletedFinalAgentMessage"]>(
      async () => null,
    ),
    finalizeIssueCommentPolicy: vi.fn<Dependencies["finalizeIssueCommentPolicy"]>(async () => ({
      outcome: "not_applicable",
      queuedRun: null,
    })),
    handleIssueReviewPathDisposition: vi.fn<Dependencies["handleIssueReviewPathDisposition"]>(
      async () => undefined,
    ),
    handleRunLivenessContinuation: vi.fn<Dependencies["handleRunLivenessContinuation"]>(),
    handleSuccessfulRunHandoff: vi.fn<Dependencies["handleSuccessfulRunHandoff"]>(),
    updateRuntimeState: vi.fn<Dependencies["updateRuntimeState"]>(),
    scheduleBoundedRetryForRun: vi.fn<Dependencies["scheduleBoundedRetryForRun"]>(),
    scheduleInteractionContinuationInfrastructureRetryIfEligible: vi.fn<
      Dependencies["scheduleInteractionContinuationInfrastructureRetryIfEligible"]
    >(async () => null),
    scheduleTransientSpawnLikeFailureRetryIfEligible: vi.fn<
      Dependencies["scheduleTransientSpawnLikeFailureRetryIfEligible"]
    >(async () => null),
    timerClaimWasFirstHeartbeat: vi.fn<Dependencies["timerClaimWasFirstHeartbeat"]>(() => undefined),
    releaseIssueExecutionAndPromote: vi.fn<Dependencies["releaseIssueExecutionAndPromote"]>(
      async () => undefined,
    ),
    finalizeAgentStatus: vi.fn<Dependencies["finalizeAgentStatus"]>(async () => undefined),
    enqueueWakeup: vi.fn<Dependencies["enqueueWakeup"]>(),
    issuesSvc: { addComment: vi.fn<Dependencies["issuesSvc"]["addComment"]>() },
    recovery: {
      reconcileLegacyContinuation: vi.fn<Dependencies["recovery"]["reconcileLegacyContinuation"]>(),
      reconcileResolvedDependencyWakeBackstop: vi.fn<
        Dependencies["recovery"]["reconcileResolvedDependencyWakeBackstop"]
      >(),
    },
    getCurrentUserRedactionOptions: lifecycleDeps.getCurrentUserRedactionOptions,
    budgetHooks: {},
    runLogStore: {
      finalize: vi.fn<Dependencies["runLogStore"]["finalize"]>(async () => ({
        bytes: 123,
        sha256: "log-hash",
        compressed: true,
      })),
    },
    traceStore: { finalize: vi.fn<Dependencies["traceStore"]["finalize"]>() },
    processRunCancellationSettlements: new Map<string, { settled: Promise<void>; failed: boolean }>(),
    failedProcessRunCancellations: new Map<string, { settled: Promise<void>; failed: boolean }>(),
  } satisfies Dependencies;
}

export const support = await getEmbeddedPostgresTestSupport();
export let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
export let db: Db;

export function useRunCompletionHarness(dbName = "paperclip-heartbeat-completion") {
  beforeAll(async () => {
    // Keep the accounting transaction real without reading provider receipt files.
    vi.spyOn(usageReceipts, "indexPendingUsageReceipts").mockResolvedValue(new Map());
    vi.spyOn(usageReceipts, "recoverPendingRunUsageReceipts").mockResolvedValue([]);
    const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
    if (external) db = createDb(external);
    else {
      database = await startEmbeddedPostgresTestDatabase(dbName);
      db = createDb(database.connectionString);
    }
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  // Removing this suite's Postgres data directory took about 90 seconds under load.
  afterAll(async () => {
    try {
      await db?.$client.end({ timeout: 1 });
    } finally {
      vi.restoreAllMocks();
      await database?.cleanup();
    }
  }, 2 * EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  beforeEach(async () => {
    await resetTables(db, "companies");
  });
}

export async function fixture(patch: Partial<typeof heartbeatRuns.$inferInsert> = {}, issuePrefix = "CMP") {
  const [company] = await db.insert(companies).values({ name: "Completion", issuePrefix }).returning();
  const [agent] = await db
    .insert(agents)
    .values({ companyId: company.id, name: "Completing agent", adapterType: "process" })
    .returning();
  const [wake] = await db
    .insert(agentWakeupRequests)
    .values({ companyId: company.id, agentId: agent.id, source: "on_demand", status: "claimed" })
    .returning();
  const [run] = await db
    .insert(heartbeatRuns)
    .values({
      companyId: company.id,
      agentId: agent.id,
      wakeupRequestId: wake.id,
      status: "running",
      runtimeMode: "legacy",
      ...patch,
    })
    .returning();
  const deps = callbacks(db);
  const controller = new AbortController();
  const input: CompleteHeartbeatRunInput = {
    run,
    agent,
    issueId: null,
    issueRef: null,
    signal: controller.signal,
    output: {
      handle: { store: "local_file", logRef: "test-log" },
      outputProgressState: { pending: { bytes: 7 } },
      flushOutputProgress: vi.fn(async () => {}),
      stdoutExcerpt: "answer",
      stderrExcerpt: "diagnostic",
    },
    session: {
      runtimeForAdapter: { sessionId: null, sessionDisplayId: null },
      previousSessionParams: null,
      taskKey: "completion-task",
      configuredModel: "test-model",
      sessionConfigMetadata: await buildEffectiveRunSessionConfigMetadata({
        adapterType: agent.adapterType,
        effectiveAdapterConfig: {},
        agentRuntimeConfig: {},
        issueOverrides: null,
        workspaceConfig: null,
        environment: null,
        environmentEnv: null,
        projectEnv: null,
        routineEnv: null,
        runtimeSkills: [],
      }),
    },
    readFailureReportSecrets: () => [],
    adapterResult: {
      exitCode: 0,
      signal: null,
      timedOut: false,
      sessionId: "provider-session",
      sessionParams: { sessionId: "provider-session" },
      usage: { inputTokens: 20, cachedInputTokens: 5, outputTokens: 8 },
      usageBasis: "per_run",
      costUsd: 0.01,
      provider: "test",
      model: "test-model",
      resultJson: { finalResponse: "Completed the work." },
    },
    sessionCodec: getAdapterSessionCodec(agent.adapterType),
    taskSessionForRun: null,
    sessionCompaction: { rotate: false, reason: null },
    configFreshnessResultMetadata: { version: 1 },
    runLedgerScope: {},
    currentUserRedactionOptions: { enabled: false },
    providerTraceCapture: true,
    onProviderTraceFinalized: vi.fn(),
    issueContext: null,
    onLog: vi.fn(async () => {}),
  };
  const completion = createHeartbeatRunCompletion(db, deps);
  const failure = (err: unknown): FailHeartbeatRunInput => ({
    ...input,
    runId: run.id,
    err,
    identityRedactor: createAgentIdentityRedactor("private-identity-material"),
    requiredWorkspaceRestoreEvidence: { workspaceRestoreFailure: { reason: "missing_base" } },
    legacyAdapterEntered: true,
    goalCheckpointSession: { current: null },
    previousSessionDisplayId: "previous-session",
    taskSession: null,
  });
  const setup = (outerErr: unknown, providerDispatchStarted = false) => ({
    run,
    runId: run.id,
    outerErr,
    signal: controller.signal,
    providerDispatchStarted,
    identityRedactor: createAgentIdentityRedactor(),
    readFailureReportSecrets: () => [],
  });
  void createHash;
  return { run, agent, wake, deps, controller, input, completion, failure, setup };
}

export const read = (id: string) =>
  db
    .select()
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, id))
    .then((rows) => rows[0]!);
