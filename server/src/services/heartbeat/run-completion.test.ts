import { RepositoryBusyError, RepositoryNotWritableError } from "@paperclipai/adapter-utils/repository-lock";
import { PaperclipRunnerProviderProfileError } from "../native-runtime/provider-profile.js";
import { promises as fs } from "node:fs";
import { createDurableRunLogStore } from "../run-log-store.js";
import { createServer } from "node:http";
import { registerLocalRuntimeApiServer } from "../../runtime-api.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executePaperclipNativeSession, closeIdleWarmNativeSessionsForRestart, nativeSessionFailureDisposition, nativeSessionFailureSourceCode } from "../native-runtime/native-session-executor.js";
import { nativeStagedAttachmentRefusal } from "../native-runtime/native-staged-attachment-diagnostics.js";
import { createHeartbeatRunOutput } from "./run-output.js";
import { createHeartbeatRunControl } from "./run-control.js";
import { callbacks as controlCallbacks } from "./__tests__/run-control-fixtures.js";
import { objectLogFixture } from "./__tests__/object-log-fixture.js";
import { createNativeUsageDelivery } from "../native-runtime/native-usage-delivery.js";
import type { PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { createNativeRunLogCoverageVerifier, formatNativeRunLogEvent } from "../native-runtime/native-run-log-export.js";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, agentWakeupRequests, approvals, companySecrets, companySecretVersions, issueApprovals, budgetIncidents, budgetPolicies, budgetReservations, companies, completionContracts, costEvents, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, environmentLeases, environments, heartbeatRuns, heartbeatRunEvents, issueComments, issueQuestionResponseDeliveries, issueRecoveryActions, issues, issueThreadInteractions, nativeRunFinalizations } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import * as usageReceipts from "../usage-receipts.js";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { UnresolvedWorkspaceBaseRefError } from "../workspace-runtime.js";
import { LegacyControllerLeaseLostError } from "../legacy-controller-lease.js";
import { requestedRunCancellation } from "../run-cancellation.js";
import { ProjectAccessDeniedError } from "../project-access-denial.js";
import { REMOTE_WORKSPACE_SANDBOX_DISK_FULL, RemoteWorkspaceOperationError, RemoteWorkspaceOperationTimeoutError, RemoteWorkspacePreparationTimeoutError, RemoteWorkspaceRestoreError } from "../remote-workspace-transport.js";
import { EnvironmentRunError, environmentRunOrchestrator } from "../environment-run-orchestrator.js";
import { ReusableSandboxResumeError } from "../reusable-sandbox-resume-error.js";
import { PluginWorkerUnavailableError } from "../plugin-worker-unavailable-error.js";
import { PluginRunnerTaskCleanupPendingError } from "../plugin-runner-task-cleanup-pending-error.js";
import { ReviewedChatBindingDeniedError, ReviewedChatBindingNotReadyError } from "../reviewed-chat-binding-diagnostics.js";
import { environmentTaskErrorCodeData, JsonRpcCallError, PLUGIN_RPC_ERROR_CODES, PluginEnvironmentTaskError, PluginWorkspaceOperationError, workspaceOperationErrorData } from "@paperclipai/plugin-sdk";
import { RUNNER_REVISION_MISMATCH_RETRY } from "../runner-revision-mismatch.js";
import { STORAGE_CREDENTIALS_REJECTED_HELD_MESSAGE, STORAGE_UNAVAILABLE_CODE, STORAGE_UNAVAILABLE_EXHAUSTED_MESSAGE, STORAGE_UNAVAILABLE_HELD_MESSAGE, STORAGE_UNAVAILABLE_MESSAGE, STORAGE_UNAVAILABLE_RETRY } from "../../storage/storage-unavailable.js";
import { withS3FailureDiagnostics } from "../../storage/s3-failure.js";
import { WORKSPACE_RUNTIME_UPDATING_RETRY, WorkspaceProviderFailureError, workspaceProviderCallFailure } from "../workspace-provider-failure.js";
import { GitConnectionFailureError } from "../git-connection-failure.js";
import { SecretProviderClientError } from "../../secrets/types.js";
import { agentRunFailureCause } from "../agent-task-run-telemetry.js";
import { logger } from "../../middleware/logger.js";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../../errors.js";
import { continuesAutomatically, continuesAutomaticallySql, setupFailureBeforeProviderWorkSql } from "../continuation-cause.js";
import { sourceRunPersonOwnedReason } from "../fresh-continuation-fallback.js";
import { MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL } from "../trust-preset-resolver.js";
import { ACCOUNTING_CONTENTION_MESSAGE, AccountingContentionError } from "../accounting-transaction.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "./run-lifecycle.js";
import { createHeartbeatRunPreparation, ConfigurationIncompleteFailure, classifyManagedProjectAuthFailure, resolveExecutionRunAdapterConfig } from "./run-preparation.js";
import { secretService } from "../secrets.js";
import { createHeartbeatRunState, getAdapterSessionCodec } from "./run-state.js";
import { buildEffectiveRunSessionConfigMetadata, WorkspaceValidationFailure } from "./workspaces.js";
import { createHeartbeatRunCompletion, type CompleteHeartbeatRunInput, type FailHeartbeatRunInput, type HeartbeatRunCompletionDependencies } from "./run-completion.js";
import { createHeartbeatAgentStatus } from "./agent-status.js";
import { createHeartbeatRetries } from "./retries.js";
import { prepareNativeHeartbeatRun } from "../native-runtime/prepare-native-run.js";
import { buildNativeCompletionContract } from "../native-runtime/completion-contracts.js";
import { readPendingNativeRunStop } from "../native-runtime/native-cancellation-request.js";
import { reserveRunBudget } from "../budget-reservations.js";
import { hasAcknowledgedNativeReassignmentStopIntent } from "../acknowledged-native-stop.js";
import { questionResponseDeliveryService } from "../question-response-delivery.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import { heartbeatService } from "../heartbeat.js";
import { publishLiveEvent } from "../live-events.js";
import { reportRunFailure } from "../run-failure-report.js";
import { reportServerRunFailure as captureRunFailure } from "../../error-reporter.js";
import { SshWorkspacePathUnavailableError } from "../ssh-workspace-path-reason.js";
import { RepositoryCatalogUnavailableError } from "../repository-catalog-unavailable-error.js";
import { ManagedProjectAuthCheckUnavailableError } from "../managed-project-auth-check-unavailable-error.js";
import { failedPreparationOwnsBoundedRetry } from "../failed-preparation-retry.js";
import { deliverBudgetResumeContinuations, markBudgetCancelledWorkForResume } from "../budget-resume-continuation.js";
import { NativePredecessorRetirementUnprovenError } from "../native-runtime/predecessor-retirement.js";
import { createUnconfirmedPluginCheckpointError } from "../environment-task-runtime.js";
import { pluginTaskResumeRefused } from "../plugin-task-resume.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { resetTables } from "../../__tests__/helpers/reset-tables.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../../error-reporter.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../error-reporter.js")>();
  return { ...actual, reportServerRunFailure: vi.fn(actual.reportServerRunFailure) };
});
vi.mock("../run-failure-report.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../run-failure-report.js")>();
  return { ...actual, reportRunFailure: vi.fn(actual.reportRunFailure) };
});

const diagnosticNativeFixture = vi.hoisted(() => ({
  enabled: false,
  retireWarm: false,
  beforeWarmClose: undefined as (() => Promise<void>) | undefined,
  backendOptions: undefined as Parameters<typeof import("../../vendor/paperclip-runner/index.js").createNativeSessionBackend>[1],
}));
vi.mock("../native-runtime/native-codex-runner.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../native-runtime/native-codex-runner.js")>();
  return {
    ...actual,
    resolvePaperclipRunnerBinary: () => diagnosticNativeFixture.enabled ? process.execPath : actual.resolvePaperclipRunnerBinary(),
    resolvePaperclipRunnerBinaryAsync: async () => diagnosticNativeFixture.enabled ? process.execPath : actual.resolvePaperclipRunnerBinaryAsync(),
  };
});
vi.mock("../../vendor/paperclip-runner/index.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>();
  return { ...actual,
    createNativeSessionBackend: (...args: Parameters<typeof actual.createNativeSessionBackend>) => {
      if (!diagnosticNativeFixture.enabled) return actual.createNativeSessionBackend(...args);
      diagnosticNativeFixture.backendOptions = args[1];
      return { descriptor: () => ({ kind: "test" }) };
    },
    executeNativeSession: async (options: Parameters<typeof actual.executeNativeSession>[0]) => {
      if (!diagnosticNativeFixture.enabled) return actual.executeNativeSession(options);
      const transport = diagnosticNativeFixture.backendOptions!.codexTransportFactory!();
      const session = { close: async ({ reason }: { reason: string }) => { await transport.close(reason); } };
      await options.onSession?.(session as never);
      await diagnosticNativeFixture.beforeWarmClose?.();
      if (diagnosticNativeFixture.retireWarm) await closeIdleWarmNativeSessionsForRestart();
      return { result: { summary: "accepted result" }, terminal: { runTerminalState: "succeeded" }, turnId: "test-turn",
        normalizedSessionId: options.input.session.normalizedSessionId, providerSessionId: "synthetic-provider",
        driverKind: "test", driverVersion: "1", nativeEventCount: 1, highestContiguousSourceSeq: 1, usage: null };
    },
  };
});


type Dependencies = HeartbeatRunCompletionDependencies;
function callbacks(db: Db) {
  const state = createHeartbeatRunState(db);
  const lifecycleDeps = {
    ...state, ...createHeartbeatRunPreparation(db),
    issuesSvc: { addComment: vi.fn(), listReviewAttention: vi.fn() },
    recovery: { escalateStrandedAssignedIssue: vi.fn() },
    companySkills: { completeTestRunForIssue: vi.fn() },
    budgets: { getInvocationBlock: vi.fn(async () => null) },
    treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
    enqueueWakeup: vi.fn(),
    getCurrentUserRedactionOptions: vi.fn<HeartbeatLifecycleDependencies["getCurrentUserRedactionOptions"]>(async () => ({ enabled: false })),
    getAgentInvokability: vi.fn<HeartbeatLifecycleDependencies["getAgentInvokability"]>(async () => ({ invokable: true })),
    emitTerminalAgentTaskRun: vi.fn(), budgetHooks: {},
  } satisfies HeartbeatLifecycleDependencies;
  const lifecycle = createHeartbeatLifecycle(db, lifecycleDeps);
  return {
    ...state, ...lifecycle,
    setRunStatusIfRunning: vi.fn(lifecycle.setRunStatusIfRunning),
    setWakeupStatus: vi.fn(lifecycle.setWakeupStatus),
    upsertTaskSession: vi.fn(state.upsertTaskSession),
    clearTaskSessions: vi.fn(state.clearTaskSessions),
    classifyAndPersistRunLiveness: vi.fn<Dependencies["classifyAndPersistRunLiveness"]>(async run => run),
    completeSkillTestRunForHeartbeatOutcome: vi.fn<Dependencies["completeSkillTestRunForHeartbeatOutcome"]>(async () => null),
    refreshContinuationSummaryForRun: vi.fn<Dependencies["refreshContinuationSummaryForRun"]>(async () => null),
    findRunIssueComment: vi.fn<Dependencies["findRunIssueComment"]>(async () => null),
    findLatestCompletedFinalAgentMessage: vi.fn<Dependencies["findLatestCompletedFinalAgentMessage"]>(async () => null),
    finalizeIssueCommentPolicy: vi.fn<Dependencies["finalizeIssueCommentPolicy"]>(async () => ({ outcome: "not_applicable", queuedRun: null })),
    handleIssueReviewPathDisposition: vi.fn<Dependencies["handleIssueReviewPathDisposition"]>(async () => undefined),
    handleRunLivenessContinuation: vi.fn<Dependencies["handleRunLivenessContinuation"]>(),
    handleSuccessfulRunHandoff: vi.fn<Dependencies["handleSuccessfulRunHandoff"]>(),
    updateRuntimeState: vi.fn<Dependencies["updateRuntimeState"]>(),
    scheduleBoundedRetryForRun: vi.fn<Dependencies["scheduleBoundedRetryForRun"]>(),
    scheduleInteractionContinuationInfrastructureRetryIfEligible: vi.fn<Dependencies["scheduleInteractionContinuationInfrastructureRetryIfEligible"]>(async () => null),
    timerClaimWasFirstHeartbeat: vi.fn<Dependencies["timerClaimWasFirstHeartbeat"]>(() => undefined),
    releaseIssueExecutionAndPromote: vi.fn<Dependencies["releaseIssueExecutionAndPromote"]>(async () => undefined),
    finalizeAgentStatus: vi.fn<Dependencies["finalizeAgentStatus"]>(async () => undefined),
    enqueueWakeup: vi.fn<Dependencies["enqueueWakeup"]>(),
    issuesSvc: { addComment: vi.fn<Dependencies["issuesSvc"]["addComment"]>() },
    recovery: { reconcileLegacyContinuation: vi.fn<Dependencies["recovery"]["reconcileLegacyContinuation"]>(), reconcileResolvedDependencyWakeBackstop: vi.fn<Dependencies["recovery"]["reconcileResolvedDependencyWakeBackstop"]>() },
    getCurrentUserRedactionOptions: lifecycleDeps.getCurrentUserRedactionOptions,
    budgetHooks: {},
    runLogStore: { finalize: vi.fn<Dependencies["runLogStore"]["finalize"]>(async () => ({ bytes: 123, sha256: "log-hash", compressed: true })) },
    traceStore: { finalize: vi.fn<Dependencies["traceStore"]["finalize"]>() },
    processRunCancellationSettlements: new Map<string, { settled: Promise<void>; failed: boolean }>(),
    failedProcessRunCancellations: new Map<string, { settled: Promise<void>; failed: boolean }>(),
  } satisfies Dependencies;
}

it("constructs completion handlers without querying or starting work", () => {
  const access = vi.fn(() => { throw new Error("Unexpected database access"); });
  const db = new Proxy({}, { get: access }) as Db;
  const deps = callbacks(db);
  createHeartbeatRunCompletion(db, deps);
  expect(access).not.toHaveBeenCalled();
  for (const callback of Object.values(deps)) if (vi.isMockFunction(callback)) expect(callback).not.toHaveBeenCalled();
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported && !process.env.PAPERCLIP_TEST_DATABASE_URL)("heartbeat run completion boundary", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    // Keep the accounting transaction real without reading provider receipt files.
    vi.spyOn(usageReceipts, "indexPendingUsageReceipts").mockResolvedValue(new Map());
    vi.spyOn(usageReceipts, "recoverPendingRunUsageReceipts").mockResolvedValue([]);
    const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
    if (external) db = createDb(external);
    else {
      database = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-completion");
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
  beforeEach(async () => { await resetTables(db, "companies"); });

  async function fixture(patch: Partial<typeof heartbeatRuns.$inferInsert> = {}, issuePrefix = "CMP") {
    const [company] = await db.insert(companies).values({ name: "Completion", issuePrefix }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Completing agent", adapterType: "process" }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: company.id, agentId: agent.id, source: "on_demand", status: "claimed" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, wakeupRequestId: wake.id, status: "running", runtimeMode: "legacy", ...patch }).returning();
    const deps = callbacks(db);
    const controller = new AbortController();
    const input: CompleteHeartbeatRunInput = {
      run, agent, issueId: null, issueRef: null, signal: controller.signal,
      output: { handle: { store: "local_file", logRef: "test-log" }, outputProgressState: { pending: { bytes: 7 } }, flushOutputProgress: vi.fn(async () => {}), stdoutExcerpt: "answer", stderrExcerpt: "diagnostic" },
      session: { runtimeForAdapter: { sessionId: null, sessionDisplayId: null }, previousSessionParams: null, taskKey: "completion-task", configuredModel: "test-model",
        sessionConfigMetadata: await buildEffectiveRunSessionConfigMetadata({ adapterType: agent.adapterType, effectiveAdapterConfig: {}, agentRuntimeConfig: {}, issueOverrides: null, workspaceConfig: null, environment: null, environmentEnv: null, projectEnv: null, routineEnv: null, runtimeSkills: [] }),
      },
      readFailureReportSecrets: () => [],
      adapterResult: { exitCode: 0, signal: null, timedOut: false, sessionId: "provider-session", sessionParams: { sessionId: "provider-session" }, usage: { inputTokens: 20, cachedInputTokens: 5, outputTokens: 8 }, usageBasis: "per_run", costUsd: 0.01, provider: "test", model: "test-model", resultJson: { finalResponse: "Completed the work." } },
      sessionCodec: getAdapterSessionCodec(agent.adapterType), taskSessionForRun: null, sessionCompaction: { rotate: false, reason: null }, configFreshnessResultMetadata: { version: 1 }, runLedgerScope: {}, currentUserRedactionOptions: { enabled: false }, providerTraceCapture: true, onProviderTraceFinalized: vi.fn(), issueContext: null, onLog: vi.fn(async () => {}),
    };
    const completion = createHeartbeatRunCompletion(db, deps);
    const failure = (err: unknown): FailHeartbeatRunInput => ({ ...input, runId: run.id, err, identityRedactor: createAgentIdentityRedactor("private-identity-material"), requiredWorkspaceRestoreEvidence: { workspaceRestoreFailure: { reason: "missing_base" } }, legacyAdapterEntered: true, goalCheckpointSession: { current: null }, previousSessionDisplayId: "previous-session", taskSession: null });
    const setup = (outerErr: unknown, providerDispatchStarted = false) => ({ run, runId: run.id, outerErr, signal: controller.signal, providerDispatchStarted, identityRedactor: createAgentIdentityRedactor(), readFailureReportSecrets: () => [] });
    return { run, agent, wake, deps, controller, input, completion, failure, setup };
  }
  const read = (id: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)).then(rows => rows[0]!);

  it("replays saved user intent through normal Retry after a first-attempt retained runner failure", async () => {
    for (const mode of ["unattached", "archive_failed", "provider_started", "system_wake", "stopped", "stopped_failed", "promoted"] as const) {
      const f = await fixture({ runtimeMode: mode === "promoted" ? "legacy" : "native" }, `CMP${randomUUID().slice(0, 6)}`);
      const failureMessage = mode === "archive_failed"
        ? "runner_continuity_break_archive_failed: exit=1 timedOut=false mv: cannot remove 'runner': Directory not empty"
        : "runner_remote_process_identity_unavailable";
      const retryExpected = mode === "unattached" || mode === "archive_failed" || mode === "promoted";
      const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Continue saved work",
        assigneeAgentId: f.agent.id, status: "in_progress" }).returning();
      const [comment] = await db.insert(issueComments).values({ companyId: f.run.companyId, issueId: issue.id,
        authorType: "user", authorUserId: "local-board", body: "Please finish the saved change." }).returning();
      await db.update(agentWakeupRequests).set({ runId: f.run.id, reason: "issue_reopened_via_comment",
        requestedByActorType: mode === "system_wake" ? "system" : "user", requestedByActorId: "local-board",
        payload: { issueId: issue.id, commentId: comment.id } }).where(eq(agentWakeupRequests.id, f.wake.id));
      const [run] = await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: issue.id, responsibleUserId: "local-board",
        contextSnapshot: { issueId: issue.id, wakeReason: "issue_reopened_via_comment", wakeCommentId: comment.id } })
        .where(eq(heartbeatRuns.id, f.run.id)).returning();
      await db.insert(nativeRunFinalizations).values({ companyId: run.companyId, issueId: issue.id, runId: run.id,
        phase: "terminal_failure", failureCode: nativeSessionFailureSourceCode(new Error(failureMessage)) });
      if (mode === "provider_started") await appendHeartbeatRunEvent(db, { companyId: run.companyId, runId: run.id,
        agentId: run.agentId, eventType: "turn.started", stream: "system", level: "info", message: "Provider started" });
      if (mode === "stopped_failed") await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(),
        error: failureMessage, errorCode: nativeSessionFailureSourceCode(new Error(failureMessage)) }).where(eq(heartbeatRuns.id, run.id));
      if (mode === "stopped" || mode === "stopped_failed") f.controller.abort();
      const observedRun = mode === "promoted" ? { ...run, runtimeMode: f.run.runtimeMode } : run;
      await f.completion.failRun({ ...f.failure(new Error(failureMessage)), run: observedRun,
        issueId: issue.id, requiredWorkspaceRestoreEvidence: {}, legacyAdapterEntered: false });
      const requests = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, run.companyId),
        eq(agentWakeupRequests.reason, "task_retry")));
      expect.soft(requests, mode).toHaveLength(retryExpected ? 1 : 0);
      if (retryExpected && requests[0]) expect(requests[0]).toMatchObject({ status: "deferred_issue_execution",
        requestedByActorType: "user", requestedByActorId: "local-board", payload: { taskRetry: { sourceRunId: run.id } } });
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it.each(["ordinary", "stalled append", "object admission"] as const)("finishes accepted output before ordinary lease teardown without writing to a retired recorder (%s)", async mode => {
    const stalledAppend = mode === "stalled append", stalledAdmission = mode === "object admission";
    const f = await fixture({ runtimeMode: "native",
      resultJson: { durable: "accepted result" } });
    const workspace = await realpath(await mkdtemp(join(tmpdir(), "diagnostic-completion-")));
    onTestFinished(() => rm(workspace, { recursive: true, force: true }));
    let holdUploads = false, uploadEntered = false, finalizeEntered = false;
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>(resolve => { releaseUpload = resolve; });
    const store = stalledAppend ? createDurableRunLogStore({ basePath: join(workspace, "run-logs") }) : objectLogFixture(async input => {
      if (stalledAdmission && holdUploads && input.objectKey.includes("/objects/")) {
        uploadEntered = true;
        await uploadGate;
      }
    });
    let latestOutputSeq = 0, admittedBytes = 0;
    const diagnosticAdmissions: Array<{ chunk: string; admitted?: boolean; error?: string }> = [];
    if (store.enqueue) {
      const originalEnqueue = store.enqueue.bind(store);
      vi.spyOn(store, "enqueue").mockImplementation(async (handle, event) => {
        latestOutputSeq = event.seq ?? latestOutputSeq;
        const observation = event.chunk.includes("runnerd diagnostic") ? { chunk: event.chunk } as typeof diagnosticAdmissions[number] : undefined;
        if (observation) diagnosticAdmissions.push(observation);
        let receipt;
        try { receipt = await originalEnqueue(handle, event); if (observation) observation.admitted = true; }
        catch (error) { if (observation) observation.error = error instanceof Error ? error.message : String(error); throw error; }
        if (holdUploads) admittedBytes += Buffer.byteLength(JSON.stringify({ ts: event.ts,
          attemptId: handle.attemptId, stream: event.stream, chunk: event.chunk, seq: event.seq }) + "\n");
        return receipt;
      });
    }
    const originalFinalize = store.finalize.bind(store);
    vi.spyOn(store, "finalize").mockImplementation((...args) => {
      finalizeEntered = true;
      return originalFinalize(...args);
    });
    const readLog = async () => {
      let content = "", offset = 0;
      do {
        const page = await store.read(output.handle!, { offset, limitBytes: 4 * 1024 * 1024 });
        content += page.content;
        if (page.nextOffset === undefined) break;
        offset = page.nextOffset;
      } while (true);
      return { content };
    };
    let releaseAppend!: () => void, observeAppend!: () => void;
    const appendGate = new Promise<void>(resolve => { releaseAppend = resolve; });
    const appendStarted = new Promise<void>(resolve => { observeAppend = resolve; });
    const originalAppend = fs.appendFile.bind(fs);
    const append = vi.spyOn(fs, "appendFile").mockImplementation(async (...args) => {
      if (stalledAppend && String(args[1]).includes("runnerd diagnostic")) { observeAppend(); await appendGate; }
      return originalAppend(...args);
    });
    const warning = vi.spyOn(console, "warn");
    onTestFinished(() => { releaseAppend(); append.mockRestore(); warning.mockRestore(); });
    const output = createHeartbeatRunOutput(db, { run: f.run, runId: f.run.id, issueId: null, runLogStore: store,
      identityRedactor: { chunk: (_stream, chunk) => chunk, redact: value => value }, secretKeys: new Set(),
      appendRunEvent: f.deps.appendRunEvent, getCurrentUserRedactionOptions: async () => ({ enabled: false }) });
    const handlers = await output.begin(f.run);
    await handlers.onLog("stdout", "accepted output for this exact run\n");
    const { execution, issue } = await admitNativeExecution(f);
    await db.update(issues).set({ assigneeAgentId: f.run.agentId, executionRunId: f.run.id, status: "in_progress" }).where(eq(issues.id, issue.id));
    vi.stubEnv("PAPERCLIP_HOME", join(workspace, "synthetic-controller-home"));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    execution.workspace.cwd = workspace;
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: execution } }).where(eq(heartbeatRuns.id, f.run.id));
    Object.assign(execution.session, { lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60000 } });
    await db.insert(nativeRunFinalizations).values({ runId: f.run.id, companyId: f.run.companyId, issueId: issue.id, phase: "observed" });
    const api = createServer((_req, response) => { response.writeHead(404).end(); });
    registerLocalRuntimeApiServer(api);
    await new Promise<void>((resolve, reject) => { api.once("error", reject); api.listen(0, "127.0.0.1", resolve); });
    onTestFinished(() => new Promise<void>(resolve => api.close(() => resolve())));
    diagnosticNativeFixture.enabled = true;
    diagnosticNativeFixture.retireWarm = stalledAppend || stalledAdmission;
    if (stalledAdmission) diagnosticNativeFixture.beforeWarmClose = async () => {
      await store.flush!(output.handle!);
      holdUploads = true;
      const target = 8 * 1024 * 1024 - 1;
      while (admittedBytes < target) {
        const overhead = Buffer.byteLength(JSON.stringify({ ts: new Date().toISOString(),
          attemptId: output.handle!.attemptId, stream: "stdout", chunk: "", seq: latestOutputSeq + 1 }) + "\n");
        const chunk = "x".repeat(Math.min(64 * 1024, target - admittedBytes - overhead));
        await handlers.onLog("stdout", chunk);
      }
      expect(admittedBytes).toBe(target);
      expect(uploadEntered).toBe(true);
    };
    let completed = false;
    const diagnosticWrites: Promise<void>[] = [];
    const finishing = (async () => {
      const event: PrpEvent = { schema: "paperclip.prp.event.v1", schemaVersion: 1,
        sourceInstanceId: randomUUID(), sourceEventId: randomUUID(), sourceSeq: 1, sourceKind: "runner",
        runId: f.run.id, normalizedSessionId: execution.session.normalizedSessionId,
        eventType: "item.delta", priority: 2, emittedAt: new Date().toISOString(), payload: { text: "canonical accepted output 再開" } };
      const persisted = await appendHeartbeatRunEvent(db, { companyId: f.run.companyId, runId: f.run.id,
        agentId: f.run.agentId, eventType: event.eventType, payload: { prpEvent: event },
        nativeSource: { sourceInstanceId: event.sourceInstanceId, sourceEventId: event.sourceEventId,
          sourceSeq: event.sourceSeq, protocolSchemaVersion: 1, canonicalPayload: event as unknown as Record<string, unknown> } });
      if (!stalledAppend) await handlers.onPersistedNativeLog!(persisted.row.seq, formatNativeRunLogEvent(event));
      const adapter = await executePaperclipNativeSession({ db, execution: execution as never,
        runnerInstanceId: "synthetic-controller", useRunnerd: true, onLog: (stream, chunk) => {
          const write = handlers.onLog(stream, chunk);
          if (chunk.includes("runnerd diagnostic")) diagnosticWrites.push(write);
          return write;
        },
        runnerEnvironment: { HOME: workspace, CODEX_HOME: join(workspace, "synthetic-codex-home") } });
      await db.update(heartbeatRuns).set({ status: "succeeded", nativePhase: "committed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.run.id));
      Object.assign(f.run, await read(f.run.id));
      f.agent.adapterType = "paperclip_runner";
      f.input.sessionCodec = getAdapterSessionCodec(f.agent.adapterType);
      f.input.adapterResult = adapter;
      const completionDeps: Dependencies = { ...f.deps, runLogStore: store };
      f.input.output = output;
      f.input.onLog = handlers.onLog;
      await createHeartbeatRunCompletion(db, completionDeps).completeRun(f.input);
      completed = true;
      return { persisted, event };
    })();
    void finishing.catch(() => undefined);
    try {
      if (stalledAdmission) {
        await vi.waitFor(() => expect(finalizeEntered).toBe(true), { timeout: 10_000 });
        expect(diagnosticWrites.length).toBeGreaterThan(0);
        releaseUpload();
      }
      if (stalledAppend) {
        await appendStarted;
        await vi.waitFor(() => expect(completed).toBe(true), { timeout: 10_000 });
      }
      const { persisted, event } = await finishing;
      const before = await readLog();
      expect(before.content).toContain("accepted output for this exact run");
      const settled = await read(f.run.id);
      expect(settled).toMatchObject({ companyId: f.run.companyId, status: "succeeded", resultJson: { durable: "accepted result" } });
      expect(settled).toMatchObject({ costAccountingPending: true, costAccountedAt: null, usageJson: { accountingReceiptReady: false } });
      expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), expect.any(Object));
      if (stalledAppend) {
        expect(settled).toMatchObject({ logBytes: null, logSha256: null });
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("final log size and hash are unknown"));
      } else {
        const chunks = before.content.trimEnd().split("\n").map(line => JSON.parse(line).chunk);
        expect(chunks).toContain(formatNativeRunLogEvent(event));
        expect(settled).toMatchObject({ logBytes: Buffer.byteLength(before.content),
          logSha256: createHash("sha256").update(before.content).digest("hex") });
      }
      const deps = controlCallbacks(db);
      deps.options.closeWarmNativeSessionsForRun.mockImplementation(async ({ runId }) => {
        expect(runId).toBe(f.run.id);
        await closeIdleWarmNativeSessionsForRestart();
        return { closed: 1, busy: 0, failed: 0 };
      });
      await createHeartbeatRunControl(db, deps).releaseEnvironmentLeasesForRun({ runId: f.run.id, companyId: f.run.companyId,
        agentId: f.run.agentId, status: "succeeded", providerResourceDisposition: "destroy" });
      expect(deps.options.closeWarmNativeSessionsForRun).toHaveBeenCalledOnce();
      const after = await readLog();
      expect(after.content).toBe(before.content);
      if (!stalledAppend) {
        const coverage = createNativeRunLogCoverageVerifier(db, f.run.companyId, f.run.id, { redactChunks: chunk => [chunk] });
        await coverage.write(Buffer.from(after.content));
        expect(await coverage.finish()).toBe(persisted.row.seq);
      }
      if (stalledAdmission) {
        await Promise.allSettled(diagnosticWrites);
        expect(diagnosticAdmissions.length).toBeGreaterThan(0);
        const storedChunks = before.content.trimEnd().split("\n").map(line => JSON.parse(line).chunk);
        for (const admission of diagnosticAdmissions) {
          expect(admission).toMatchObject({ admitted: true });
          expect(admission.error).toBeUndefined();
          expect(storedChunks).toContain(admission.chunk);
        }
      }
      const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.run.id));
      expect(events.filter(event => (event.payload as { reason?: string } | null)?.reason === "object_log_persistence_failed")).toEqual([]);
    } finally {
      releaseAppend();
      releaseUpload();
      await Promise.allSettled(diagnosticWrites);
      await finishing;
      if (stalledAppend) expect(await read(f.run.id)).toMatchObject({ logBytes: null, logSha256: null });
      await closeIdleWarmNativeSessionsForRestart();
      diagnosticNativeFixture.enabled = false;
      diagnosticNativeFixture.retireWarm = false;
      diagnosticNativeFixture.beforeWarmClose = undefined;
    }
  });

  async function admitNativeExecution(f: Awaited<ReturnType<typeof fixture>>) {
    await db.update(agents).set({ adapterType: "paperclip_runner" }).where(eq(agents.id, f.agent.id));
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Interrupted native task" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue.id, issueId: issue.id,
      contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, f.run.id));
    Object.assign(f.run, await read(f.run.id));
    const native = await prepareNativeHeartbeatRun({ db, run: f.run, issue, environmentLeaseId: randomUUID() });
    const [contract] = await db.select().from(completionContracts).where(eq(completionContracts.issueId, issue.id));
    const binding = { companyId: f.run.companyId, runId: f.run.id, issueId: issue.id, agentId: f.agent.id, executionWorkspaceId: f.run.id };
    const execution = { schema: "paperclip.native-execution-input.v1", binding,
      provider: { kind: "codex", model: "test-model" },
      task: { identifier: issue.id, title: issue.title, description: null, prompt: "Complete the task.", workMode: "standard" },
      workspace: { cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
      session: { normalizedSessionId: native.normalizedSessionId, driverKind: "codex_app_server", protocolVersion: 1,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
      completionContract: { id: contract.id, sha256: contract.canonicalSha256, schemaVersion: "paperclip.completion-contract.v1",
        contract: buildNativeCompletionContract(issue, { revision: contract.revision }) },
      interactionResponses: [], credentialBindings: [] };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: execution } }).where(eq(heartbeatRuns.id, f.run.id));
    return { issue, native, binding, execution };
  }

  it("persists usage, accounting, final logs, presentation and the next task session", async () => {
    const f = await fixture();
    await f.completion.completeRun(f.input);
    expect(await read(f.run.id)).toMatchObject({ status: "succeeded", sessionIdAfter: "provider-session", logBytes: 123, logSha256: "log-hash", logCompressed: true, stdoutExcerpt: "answer", costAccountingPending: false, costAccountedAt: expect.any(Date), usageJson: { inputTokens: 20, cachedInputTokens: 5, outputTokens: 8, usageSource: "per_run", configFreshness: { version: 1 } }, resultJson: { presentationDecision: { commentAction: "none" } } });
    expect(await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, f.run.id))).toHaveLength(1);
    expect((await f.deps.getTaskSession(f.agent.companyId, f.agent.id, f.agent.adapterType, "completion-task"))?.sessionDisplayId).toBe("provider-session");
    expect(f.input.output.outputProgressState.pending?.bytes).toBe(123);
    expect(f.input.onProviderTraceFinalized).toHaveBeenCalledOnce();
    expect(f.deps.setWakeupStatus).toHaveBeenCalledWith(f.wake.id, "completed", expect.any(Object));
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledOnce();
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(f.agent.id, "succeeded", null, expect.any(Object));
  });

  // A chat turn can finish while its task keeps waiting: a resubmitted hire
  // approval, an execution stage or a dependency blocker holds the status.
  // The accepted final answer must still reach the conversation. Only a card
  // the run itself left pending in the thread presents the turn instead.
  it.each([
    { hold: "pending approval", reasonCode: "governed_response_waiting", replies: true },
    { hold: "approval sent back for revision", reasonCode: "governed_response_waiting", replies: true },
    { hold: "execution stage", reasonCode: "governed_response_waiting", replies: true },
    { hold: "dependency blocker", reasonCode: "durable_dependency_blocker_bound", replies: true },
    { hold: "finished turn", reasonCode: "conversation_turn_finished", replies: true },
    { hold: "own question card", reasonCode: "governed_response_waiting", replies: false },
    { hold: "execution stage and own question card", reasonCode: "governed_response_waiting", replies: false },
    // A card the board addressed to someone else holds the task, but this run
    // did not create it, so it cannot be the turn's response.
    { hold: "someone else's confirmation card", reasonCode: "governed_response_waiting", replies: true },
    { hold: "earlier turn's question card", reasonCode: "governed_response_waiting", replies: true },
  ] as const)("posts a waiting conversation turn's accepted answer: $hold", async ({ hold, reasonCode, replies }) => {
    const f = await fixture({ runtimeMode: "native" }, `CNV${randomUUID().slice(0, 6)}`);
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Chat with CEO",
      status: "in_progress", assigneeAgentId: f.agent.id, responsibleUserId: "local-board",
      conversationAgentId: f.agent.id, conversationUserId: "local-board", conversationState: "active",
      ...(hold.startsWith("execution stage") ? { executionState: { status: "pending" } } : {}),
    }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue.id, responsibleUserId: "local-board",
      contextSnapshot: { issueId: issue.id, conversationSessionGeneration: 0 } }).where(eq(heartbeatRuns.id, f.run.id));
    if (hold.includes("approval")) {
      const [approval] = await db.insert(approvals).values({ companyId: f.run.companyId, type: "hire_agent",
        status: hold === "pending approval" ? "pending" : "revision_requested", payload: { name: "Researcher" } }).returning();
      await db.insert(issueApprovals).values({ companyId: f.run.companyId, issueId: issue.id, approvalId: approval.id });
    }
    if (hold.endsWith("own question card")) {
      await issueThreadInteractionService(db).create(issue, { kind: "ask_user_questions", sourceRunId: f.run.id,
        continuationPolicy: "wake_assignee", payload: { version: 1, questions: [{ id: "model", prompt: "Which model?",
          selectionMode: "single", required: true, options: [{ id: "flash", label: "Flash" }] }] } },
        { agentId: f.agent.id, runId: f.run.id });
    }
    if (hold === "someone else's confirmation card") {
      // Saved as the board's create route saves it: no source run.
      await db.insert(issueThreadInteractions).values({ companyId: f.run.companyId, issueId: issue.id,
        kind: "request_confirmation", status: "pending", continuationPolicy: "none", title: "Riley's website proposal",
        requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only", resolverPolicyProvenance: "explicit",
        addresseeUserId: "riley", createdByUserId: "local-board",
        payload: { version: 1, prompt: "Riley: approve creating the website implementation task?" } });
    }
    if (hold === "earlier turn's question card") {
      const [earlier] = await db.insert(heartbeatRuns).values({ companyId: f.run.companyId, agentId: f.agent.id,
        status: "succeeded", runtimeMode: "native", responsibleUserId: "local-board" }).returning();
      await issueThreadInteractionService(db).create(issue, { kind: "request_confirmation", sourceRunId: earlier.id,
        resolverPolicy: "human_only", continuationPolicy: "wake_assignee",
        payload: { version: 1, prompt: "Create the website implementation task?" } },
        { agentId: f.agent.id, runId: earlier.id });
    }
    const answer = "Resubmitted the hire with the cheaper model. [Review the pending approval](/CNV/approvals/a1).";
    f.input.issueId = issue.id;
    f.input.issueRef = issue;
    f.input.issueContext = await createHeartbeatRunPreparation(db).getIssueExecutionContext(f.run.companyId, issue.id);
    // The finalizer's saved shape, unchanged from the previous release.
    f.input.adapterResult.resultJson = {
      nativeResult: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "yielded",
        summary: "Waiting for the approval decision.",
        continuation: { kind: "response_wake", summary: "Wait for the decision.", idempotencyKey: "hire-wait" } },
      finalizationPhase: "committed", finalizationReasonCode: reasonCode,
    };
    f.deps.findLatestCompletedFinalAgentMessage.mockResolvedValue({ seq: 1, text: answer, sourceEventId: "final-event", channel: "final",
      reasonCode: "latest_non_empty_completed_final_agent_message" });
    f.deps.issuesSvc.addComment.mockImplementation(async (issueId, body) => {
      const [comment] = await db.insert(issueComments).values({ companyId: f.run.companyId, issueId,
        authorAgentId: f.agent.id, authorType: "agent", createdByRunId: f.run.id, body }).returning();
      return { ...comment, authorType: "agent" as const };
    });

    await f.completion.completeRun(f.input);

    const posted = (await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id)))
      .filter(comment => comment.createdByRunId === f.run.id);
    expect(posted.map(comment => comment.body)).toEqual(replies ? [answer] : []);
    expect((await read(f.run.id)).resultJson).toMatchObject({ presentationDecision: replies
      ? { chosenSource: "final_agent_message", commentAction: "create", commentId: posted[0]?.id }
      : { chosenSource: "none", commentAction: "none" } });
    // The posted answer (or the run's own card) is the turn's response: the
    // conversation waits for the person.
    expect((await db.select().from(issues).where(eq(issues.id, issue.id)))[0].conversationState).toBe("waiting");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("settles the accepted native exact rate-card price without replacing it with zero", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const runnerInstanceId = randomUUID();
    const delivery = await createNativeUsageDelivery(db, { companyId: f.run.companyId, runId: f.run.id, runnerInstanceId,
      provider: { kind: "codex", model: "gpt-6.1-sol" }, billing: { provider: "openai", biller: "openai", billingType: "metered_api" } });
    const event = (sourceSeq: number, eventType: string, payload: Record<string, unknown>): PrpEvent => ({
      sourceKind: "runner", sourceInstanceId: runnerInstanceId, runId: f.run.id, sourceSeq, sourceEventId: `rate-card-${sourceSeq}`,
      turnId: "price-turn", eventType, emittedAt: new Date().toISOString(), payload,
    } as PrpEvent);
    await delivery.capture(event(1, "usage.reported", { runDeltaBasis: "run", runDeltaAvailable: true,
      runDelta: { inputTokens: 1000, outputTokens: 100000, providerCostUsd: 0 } }));
    await delivery.capture(event(2, "turn.completed", {}));
    const accepted = await usageReceipts.readAcceptedRunUsageCheckpoint(db, { companyId: f.run.companyId, runId: f.run.id });
    expect(accepted?.costStatus).toBe("estimated");
    const exact = accepted!.costUsdExact;
    f.input.adapterResult = { exitCode: 0, signal: null, timedOut: false, ...accepted, usageComplete: accepted!.complete };
    await f.completion.completeRun(f.input);
    const saved = await read(f.run.id);
    expect(saved).toMatchObject({ status: "succeeded", costAccountingPending: false, costAccountedAt: expect.any(Date),
      usageJson: { costUsdExact: exact, costStatus: "estimated" } });
    const ledger = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, f.run.id));
    expect(ledger).toHaveLength(1);
    expect(ledger[0].costCents).toBe(100.2);
  });

  it("retains newer accepted native usage when completion consumed an older receipt", async () => {
    const f = await fixture({ runtimeMode: "native", usageJson: { sessionRotated: true, configFreshness: { version: 0 } } });
    const runnerInstanceId = randomUUID();
    const delivery = await createNativeUsageDelivery(db, { companyId: f.run.companyId, runId: f.run.id, runnerInstanceId,
      provider: { kind: "codex", model: "test-model" }, billing: { provider: "openai", biller: "openai", billingType: "metered_api" } });
    const event = (sourceSeq: number, eventType: string, inputTokens = 100): PrpEvent => ({
      sourceInstanceId: runnerInstanceId, runId: f.run.id, sourceSeq, sourceEventId: `racing-${sourceSeq}`, turnId: "turn-1",
      emittedAt: new Date().toISOString(), eventType, payload: eventType === "usage.reported"
        ? { runDeltaBasis: "run", runDeltaAvailable: true, runDelta: { inputTokens, outputTokens: 10, providerCostUsd: inputTokens / 1000 } } : {},
    } as PrpEvent);
    await delivery.capture(event(1, "usage.reported"));
    await delivery.capture(event(2, "turn.completed"));
    const acceptedA = await usageReceipts.readAcceptedRunUsageCheckpoint(db, { companyId: f.run.companyId, runId: f.run.id });
    await delivery.capture(event(3, "usage.reported", 120));
    f.input.adapterResult = { exitCode: 0, signal: null, timedOut: false, ...acceptedA, usageComplete: acceptedA!.complete };
    await f.completion.completeRun(f.input);
    expect(await read(f.run.id)).toMatchObject({ status: "succeeded", costAccountingPending: true, costAccountedAt: null,
      usageJson: { inputTokens: 120, costUsd: 0.12, accountingReceiptSequence: 3, accountingReceiptReady: false, sessionRotated: false, configFreshness: { version: 1 } } });
    expect(await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, f.run.id))).toHaveLength(0);
    await delivery.capture(event(4, "turn.completed", 120));
    expect(await (await import("../run-cost-accounting.js")).accountRunCost(db, f.run.id)).toBe(true);
    const ledger = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, f.run.id));
    expect(ledger).toHaveLength(1);
    expect(ledger[0].costCents).toBe(12);
  });

  it.each([
    { timedOut: true, expected: "timed_out", errorCode: "timeout" },
    { signal: "SIGTERM", expected: "failed", errorCode: "adapter_failed" },
    { errorMessage: "provider quota", errorCode: "provider_quota", expected: "failed" },
  ])("keeps adapter outcome classification ($expected, $errorCode)", async ({ expected, ...result }) => {
    const f = await fixture();
    Object.assign(f.input.adapterResult, result);
    await f.completion.completeRun(f.input);
    expect(await read(f.run.id)).toMatchObject({ status: expected, errorCode: result.errorCode });
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(f.agent.id, expected, expect.any(String), expect.objectContaining({ keepIdleOnFailure: result.errorCode === "provider_quota" }));
  });

  it.each(["completeRun", "failRun"] as const)("waits for an owned Stop before %s can write a competing outcome", async operation => {
    const f = await fixture();
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    f.deps.processRunCancellationSettlements.set(f.run.id, { settled, failed: false });
    const completion = operation === "completeRun" ? f.completion.completeRun(f.input) : f.completion.failRun(f.failure(new Error("late adapter error")));
    await Promise.resolve();
    expect(f.deps.setRunStatusIfRunning).not.toHaveBeenCalled();
    await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.run.id));
    f.controller.abort();
    settle();
    await completion;
    expect((await read(f.run.id)).status).toBe("cancelled");
    if (operation === "completeRun") {
      expect((await read(f.run.id)).sessionIdAfter).toBe("provider-session");
      expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(f.agent.id, "cancelled", expect.any(String), expect.any(Object));
    } else expect(f.deps.finalizeAgentStatus).not.toHaveBeenCalled();
  });

  it.each(["completeRun", "failRun"] as const)("finalizes the run log in %s only after a reattach's deferred log recovery settles", async operation => {
    const f = await fixture();
    let finishRecovery!: () => void;
    const recovery = new Promise<void>(resolve => { finishRecovery = resolve; });
    let recovered = false;
    const output = { ...f.input.output, settleDeferredLogRecovery: () => recovery.then(() => { recovered = true; }) };
    const finalizedAfterRecovery: boolean[] = [];
    f.deps.runLogStore.finalize.mockImplementation(async () => {
      finalizedAfterRecovery.push(recovered);
      return { bytes: 123, sha256: "log-hash", compressed: true };
    });
    const completion = operation === "completeRun" ? f.completion.completeRun({ ...f.input, output })
      : f.completion.failRun({ ...f.failure(new Error("reattach preparation failed")), output });
    await new Promise(resolve => setTimeout(resolve, 50));
    const finalizedEarly = f.deps.runLogStore.finalize.mock.calls.length;
    finishRecovery();
    await completion;
    expect(finalizedEarly).toBe(0);
    expect(finalizedAfterRecovery).toEqual([true]);
  });

  it("attributes an adapter stop caused by a lost controller lease", async () => {
    const f = await fixture();
    Object.assign(f.input.adapterResult, { exitCode: null, errorCode: "cancelled", errorMessage: "Grok execution was cancelled" });
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_deadline"));
    await f.completion.completeRun(f.input);
    expect(await read(f.run.id)).toMatchObject({ status: "cancelled", resultJson: { cancellation: {
      source: "controller_lease", expected: false, initiator: { type: "system" }, reason: "Legacy controller lease lost (renewal_deadline)" } } });
  });

  it("attributes a lost controller lease when the adapter throws the abort reason", async () => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_rejected"));
    await f.completion.failRun(f.failure(f.controller.signal.reason));
    expect(await read(f.run.id)).toMatchObject({ status: "cancelled", resultJson: {
      workspaceRestoreFailure: { reason: "missing_base" },
      cancellation: { source: "controller_lease", expected: false, reason: "Legacy controller lease lost (renewal_rejected)" } } });
  });

  it("records the watchdog timings with a lease loss that stops the adapter", async () => {
    const f = await fixture();
    Object.assign(f.input.adapterResult, { exitCode: null, errorCode: "cancelled", errorMessage: "Grok execution was cancelled" });
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_deadline",
      { sinceRenewalMs: 61_000, renewalPendingMs: 58_000, deadlineLateMs: 2, renewalCount: 41 }));
    await f.completion.completeRun(f.input);
    expect((await read(f.run.id)).resultJson).toMatchObject({ controllerLeaseLoss: {
      cause: "renewal_deadline", sinceRenewalMs: 61_000, renewalPendingMs: 58_000, deadlineLateMs: 2, renewalCount: 41 } });
  });

  it("records the lease-loss cause and timings when setup fails on the abort reason", async () => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_deadline",
      { sinceRenewalMs: 60_004, renewalPendingMs: null, deadlineLateMs: 55_000, renewalCount: 3 }));
    await f.completion.failRunSetup(f.setup(f.controller.signal.reason));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "controller_lease_lost", resultJson: {
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      controllerLeaseLoss: { cause: "renewal_deadline", sinceRenewalMs: 60_004, renewalPendingMs: null,
        deadlineLateMs: 55_000, renewalCount: 3 } } });
  });

  it("keeps a stop requested before the lease loss when the adapter throws", async () => {
    const f = await fixture();
    const requested = requestedRunCancellation({ cancelledByActorType: "user", cancelledByUserId: "operator-1" }, "Stopped from the board");
    await db.update(heartbeatRuns).set({ resultJson: { cancellation: requested } }).where(eq(heartbeatRuns.id, f.run.id));
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_error"));
    await f.completion.failRun(f.failure(f.controller.signal.reason));
    expect(await read(f.run.id)).toMatchObject({ status: "cancelled", resultJson: { cancellation: {
      source: "operator", expected: true, initiator: { type: "user", id: "operator-1" }, reason: "Stopped from the board" } } });
  });

  it("does not publish or overwrite a conflicting terminal transition that wins the compare-and-set", async () => {
    const f = await fixture();
    const write = f.deps.setRunStatusIfRunning.getMockImplementation()!;
    f.deps.setRunStatusIfRunning.mockImplementationOnce(async (...args) => {
      await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "cancelled", resultJson: { winner: "Stop" } }).where(eq(heartbeatRuns.id, f.run.id));
      return write(...args);
    });
    await f.completion.completeRun(f.input);
    expect(await read(f.run.id)).toMatchObject({ status: "cancelled", resultJson: { winner: "Stop" }, sessionIdAfter: null });
    expect(f.deps.setWakeupStatus).not.toHaveBeenCalled();
    expect(f.deps.updateRuntimeState).not.toHaveBeenCalled();
    expect(f.deps.releaseIssueExecutionAndPromote).not.toHaveBeenCalled();
    expect(f.deps.finalizeAgentStatus).not.toHaveBeenCalled();
  });

  it("retains native completion metadata when reconciliation already committed the same terminal status", async () => {
    const finishedAt = new Date("2026-10-09T12:00:00Z");
    const f = await fixture({ runtimeMode: "native", status: "succeeded", finishedAt, resultJson: { durable: "accepted" }, usageJson: { durableReceipt: "native" } });
    await db.update(agents).set({ adapterType: "paperclip_runner" }).where(eq(agents.id, f.agent.id));
    f.agent.adapterType = "paperclip_runner";
    f.input.sessionCodec = getAdapterSessionCodec(f.agent.adapterType);
    const nativeSessionId = randomUUID(), providerSessionId = randomUUID();
    f.input.adapterResult.sessionId = nativeSessionId;
    delete f.input.adapterResult.sessionParams;
    f.input.adapterResult.sessionDisplayId = providerSessionId;
    f.input.adapterResult.nativeFinalization = { schema: "paperclip.native-finalization.v1", runtimeMode: "native", runId: f.run.id, companyId: f.run.companyId, issueId: "unused", result: {}, terminal: { schema: "paperclip.prp.terminal.v1", turnTerminalState: "completed", runTerminalState: "succeeded", reportedWorkDisposition: "done" }, turnId: null, sourceInstanceId: "test", normalizedSessionId: nativeSessionId, providerSessionId, driverKind: "test", driverVersion: "1", nativeEventCount: 1, highestContiguousSourceSeq: 1, workspaceFinalizeStatus: "succeeded" };
    await f.completion.completeRun(f.input);
    expect(await read(f.run.id)).toMatchObject({ status: "succeeded", finishedAt, sessionIdAfter: providerSessionId, resultJson: { durable: "accepted" }, usageJson: { durableReceipt: "native", inputTokens: 20 } });
    expect(f.deps.updateRuntimeState).toHaveBeenCalledOnce();
  });

  it("keeps the committed native finalization record when the stored result is larger than the read projection", async () => {
    const decisionId = randomUUID();
    const diagnostics = randomBytes(120_000).toString("base64");
    const f = await fixture({ runtimeMode: "native", resultJson: { finalizationPhase: "committed",
      finalizationReasonCode: "conversation_turn_finished", decisionId, diagnostics } });
    await db.update(agents).set({ adapterType: "paperclip_runner" }).where(eq(agents.id, f.agent.id));
    f.agent.adapterType = "paperclip_runner";
    f.input.sessionCodec = getAdapterSessionCodec(f.agent.adapterType);
    const nativeSessionId = randomUUID(), providerSessionId = randomUUID();
    f.input.adapterResult.sessionId = nativeSessionId;
    delete f.input.adapterResult.sessionParams;
    f.input.adapterResult.sessionDisplayId = providerSessionId;
    f.input.adapterResult.nativeFinalization = { schema: "paperclip.native-finalization.v1", runtimeMode: "native", runId: f.run.id, companyId: f.run.companyId, issueId: "unused", result: {}, terminal: { schema: "paperclip.prp.terminal.v1", turnTerminalState: "completed", runTerminalState: "succeeded", reportedWorkDisposition: "yielded" }, turnId: null, sourceInstanceId: "test", normalizedSessionId: nativeSessionId, providerSessionId, driverKind: "test", driverVersion: "1", nativeEventCount: 1, highestContiguousSourceSeq: 1, workspaceFinalizeStatus: "succeeded" };
    expect((await f.deps.getRun(f.run.id))?.resultJson).toMatchObject({ truncated: true });
    await f.completion.completeRun(f.input);
    const completed = await read(f.run.id);
    expect(completed.status).toBe("succeeded");
    expect(completed.resultJson).toMatchObject({ finalizationReasonCode: "conversation_turn_finished", decisionId, diagnostics });
    expect(completed.resultJson).not.toHaveProperty("truncated");
  });

  it("reports trace completion before a later write throws and reads output after log finalization", async () => {
    const f = await fixture();
    let excerpt = "before finalize";
    Object.defineProperty(f.input.output, "stdoutExcerpt", { get: () => excerpt });
    f.deps.runLogStore.finalize.mockImplementationOnce(async () => { excerpt = "last provider output"; return { bytes: 99, compressed: false }; });
    const writeError = new Error("write failed");
    f.deps.setRunStatusIfRunning.mockRejectedValueOnce(writeError);
    await expect(f.completion.completeRun(f.input)).rejects.toBe(writeError);
    expect(f.input.onProviderTraceFinalized).toHaveBeenCalledOnce();
    expect(f.deps.setRunStatusIfRunning).toHaveBeenCalledWith(f.run.id, "succeeded", expect.objectContaining({ stdoutExcerpt: "last provider output", logBytes: 99 }), expect.any(Object));
  });

  it("keeps a failed trace finalization eligible for the executor's cleanup retry", async () => {
    const f = await fixture();
    f.deps.traceStore.finalize.mockRejectedValueOnce(new Error("trace store unavailable"));
    await f.completion.completeRun(f.input);
    expect((await read(f.run.id)).status).toBe("succeeded");
    expect(f.input.onProviderTraceFinalized).not.toHaveBeenCalled();
  });

  it.each([
    { runtimeMode: "native" as const, conversation: true, createsFinal: true },
    { runtimeMode: "native" as const, conversation: false, createsFinal: false },
    { runtimeMode: "legacy" as const, conversation: true, createsFinal: false },
  ])("scopes final-response precedence to native standing conversations: %j", async ({ runtimeMode, conversation, createsFinal }) => {
    const f = await fixture({ runtimeMode });
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Conversation reply",
      ...(conversation ? { assigneeAgentId: f.agent.id, conversationAgentId: f.agent.id,
        conversationUserId: "board-person", conversationState: "active" } : {}),
    }).returning();
    const [earlier] = await db.insert(issueComments).values({ companyId: f.run.companyId, issueId: issue.id,
      authorAgentId: f.agent.id, createdByRunId: f.run.id, body: "Checking the request.",
    }).returning();
    f.input.issueId = issue.id;
    f.input.issueRef = issue;
    f.input.issueContext = await createHeartbeatRunPreparation(db).getIssueExecutionContext(f.run.companyId, issue.id);
    f.input.adapterResult.resultJson = { nativeResult: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "The complete answer" } };
    f.deps.findRunIssueComment.mockResolvedValue(earlier);
    f.deps.issuesSvc.addComment.mockImplementation(async (issueId, body) => {
      const [comment] = await db.insert(issueComments).values({ companyId: f.run.companyId, issueId,
        authorAgentId: f.agent.id, authorType: "agent", createdByRunId: f.run.id, body }).returning();
      return { ...comment, authorType: "agent" as const };
    });
    await f.completion.completeRun(f.input);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id));
    expect(comments.some(comment => comment.id === earlier.id && comment.body === earlier.body)).toBe(true);
    expect(comments.filter(comment => comment.body === "The complete answer")).toHaveLength(createsFinal ? 1 : 0);
    expect((await read(f.run.id)).resultJson).toMatchObject({ presentationDecision: {
      chosenSource: createsFinal ? "semantic_result_summary" : "existing_issue_comment",
      commentAction: createsFinal ? "create" : "reuse",
    } });
  });

  it("keeps completion and session persistence moving after a response comment fails", async () => {
    const f = await fixture();
    f.input.adapterResult.resultJson = { finalResponseDisposition: "final", finalResponse: "Completed the work." };
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Report the result" }).returning();
    f.input.issueId = issue.id;
    f.input.issueRef = issue;
    f.input.issueContext = await createHeartbeatRunPreparation(db).getIssueExecutionContext(f.run.companyId, issue.id);
    f.deps.issuesSvc.addComment.mockRejectedValueOnce(new Error("comment unavailable"));
    await f.completion.completeRun(f.input);
    expect(f.deps.issuesSvc.addComment).toHaveBeenCalledOnce();
    expect(f.input.onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("comment unavailable"));
    expect((await read(f.run.id)).status).toBe("succeeded");
    expect(f.deps.upsertTaskSession).toHaveBeenCalledOnce();
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledOnce();
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledOnce();
  });

  it("clears only the completed task session when the adapter requests a reset", async () => {
    const f = await fixture();
    f.input.adapterResult.clearSession = true;
    await f.completion.completeRun(f.input);
    expect(f.deps.clearTaskSessions).toHaveBeenCalledWith(f.run.companyId, f.agent.id, { taskKey: "completion-task", adapterType: "process", expectedRunId: f.run.id });
    expect(f.deps.upsertTaskSession).not.toHaveBeenCalled();
  });

  it("redacts execution failures, retains restore evidence and resumes the latest checkpoint", async () => {
    const f = await fixture();
    const failure = f.failure(new Error("private-identity-material crashed"));
    failure.goalCheckpointSession.current = { params: { sessionId: "checkpoint" }, displayId: "checkpoint" };
    await f.completion.failRun(failure);
    const run = await read(f.run.id);
    expect(run).toMatchObject({ status: "failed", errorCode: "adapter_failed", logBytes: 123, resultJson: { workspaceRestoreFailure: { reason: "missing_base" } } });
    expect(run.error).not.toContain("private-identity-material");
    expect((await f.deps.getTaskSession(f.agent.companyId, f.agent.id, f.agent.adapterType, "completion-task"))?.sessionDisplayId).toBe("checkpoint");
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledOnce();
  });

  it.each(["execution", "setup"] as const)("retains a provider startup cause at the outer %s settlement boundary", async phase => {
    const f = await fixture();
    const providerFailure = { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup",
      category: "rate_limit", message: "This request would exceed your account's rate limit.", httpStatus: 429, retryability: "unknown" };
    const error = Object.assign(new Error("PRP command session.open failed"), {
      runnerCommandResult: { result: { code: "command_execution_failed", providerFailure } },
    });
    f.deps.runLogStore.finalize.mockRejectedValueOnce(new Error("secondary log cleanup failure"));
    if (phase === "setup") await f.completion.failRunSetup(f.setup(error));
    else await f.completion.failRun(f.failure(error));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", error: "PRP command session.open failed",
      resultJson: { providerFailure } });
  });

  it.each(["run", "setup", "restore"] as const)("waits a minute and suppresses rapid recovery when %s fails because storage is unavailable (storage chaos ST1)", async phase => {
    const f = await fixture();
    const outage = await withS3FailureDiagnostics("put_object", async () => {
      throw Object.assign(new Error("Injected storage outage"), { name: "ServiceUnavailable",
        $fault: "server", $metadata: { httpStatusCode: 503, attempts: 3 } });
    }).catch(error => error as Error);
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled", run: { id: "wait" } } as never);
    if (phase === "restore") await f.completion.failRunSetup(f.setup(new RemoteWorkspaceRestoreError("snapshot_download", true, outage)));
    else if (phase === "setup") await f.completion.failRunSetup(f.setup(outage));
    else await f.completion.failRun(f.failure(outage));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: STORAGE_UNAVAILABLE_CODE, error: STORAGE_UNAVAILABLE_MESSAGE });
    expect(failed.error).not.toContain("Injected storage outage");
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent, STORAGE_UNAVAILABLE_RETRY);
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }));
    expect(f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible).not.toHaveBeenCalled();
  });

  it.each(["run", "setup"] as const)("ends the task's automatic recovery once its storage wait is exhausted (%s)", async phase => {
    const f = await fixture();
    const outage = await withS3FailureDiagnostics("put_object", async () => {
      throw Object.assign(new Error("Injected storage outage"), { name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } });
    }).catch(error => error as Error);
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "retry_exhausted", attempt: 11, maxAttempts: 10 } as never);
    if (phase === "setup") await f.completion.failRunSetup(f.setup(outage));
    else await f.completion.failRun(f.failure(outage));
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent, STORAGE_UNAVAILABLE_RETRY);
    expect(f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible).not.toHaveBeenCalled();
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: STORAGE_UNAVAILABLE_CODE,
      error: STORAGE_UNAVAILABLE_EXHAUSTED_MESSAGE });
  });

  // Staging incident shape: a server restart reattached a remote native runner whose turn was
  // still in flight. A storage outage then failed the reattachment, restart
  // recovery kept the workspace under a no-replay hold, and the run reported
  // "Paperclip will retry automatically when storage is back" with no storage
  // wait scheduled. The task sat blocked for 15 hours behind a false promise.
  it.each([
    ["an outage", "ServiceUnavailable", 503, STORAGE_UNAVAILABLE_HELD_MESSAGE],
    ["rejected credentials", "ExpiredToken", 403, STORAGE_CREDENTIALS_REJECTED_HELD_MESSAGE],
  ] as const)("never promises a storage retry when native recovery holds the run after %s", async (_label, name, status, expected) => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Daily staging review",
      assigneeAgentId: f.agent.id, status: "in_progress" }).returning();
    await db.update(agentWakeupRequests).set({ runId: f.run.id, reason: "issue_monitor_due", requestedByActorType: "system" })
      .where(eq(agentWakeupRequests.id, f.wake.id));
    const [run] = await db.update(heartbeatRuns).set({ nativeIssueId: issue.id,
      contextSnapshot: { issueId: issue.id, wakeReason: "issue_monitor_due", wakeSource: "automation" } })
      .where(eq(heartbeatRuns.id, f.run.id)).returning();
    await appendHeartbeatRunEvent(db, { companyId: run.companyId, runId: run.id, agentId: run.agentId,
      eventType: "turn.started", stream: "system", level: "info", message: "Provider turn started" });
    // Restart recovery's workspace preservation already settled the coordinator.
    await db.insert(nativeRunFinalizations).values({ companyId: run.companyId, issueId: issue.id, runId: run.id,
      phase: "terminal_failure", attempt: 1, controllerGeneration: 3, recoveryState: "blocked",
      failureCode: "native_continuation_requires_reconciliation" });
    const outage = await withS3FailureDiagnostics("put_object", async () => {
      throw Object.assign(new Error("Injected storage outage"), { name, $metadata: { httpStatusCode: status, attempts: 3 } });
    }).catch(error => error as Error);
    await f.completion.failRun({ ...f.failure(outage), run, issueId: issue.id, requiredWorkspaceRestoreEvidence: {}, legacyAdapterEntered: false });
    const failed = await read(run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "native_continuation_requires_reconciliation", error: expected });
    expect(failed.error).not.toMatch(/retry automatically/i);
    expect(failed.error).toContain("Retry");
    // No storage wait is created for a run native recovery owns: it could only be refused.
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    const events = await db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, run.id),
      eq(heartbeatRunEvents.eventType, "error")));
    expect(events.map(event => event.message)).toEqual([expected]);
  });

  it.each([
    ["run", "not scheduled"], ["setup", "not scheduled"], ["run", "scheduling failed"], ["setup", "scheduling failed"],
  ] as const)("withdraws the storage retry promise when no storage wait could be scheduled (%s, %s)", async (phase, mode) => {
    const f = await fixture();
    const outage = await withS3FailureDiagnostics("put_object", async () => {
      throw Object.assign(new Error("Injected storage outage"), { name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } });
    }).catch(error => error as Error);
    if (mode === "not scheduled") f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled",
      reason: "Scheduled retry suppressed because the agent is not invokable", errorCode: "agent_not_invokable", issueId: null } as never);
    else f.deps.scheduleBoundedRetryForRun.mockRejectedValueOnce(new Error("retry write failed"));
    if (phase === "setup") await f.completion.failRunSetup(f.setup(outage));
    else await f.completion.failRun(f.failure(outage));
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent, STORAGE_UNAVAILABLE_RETRY);
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: STORAGE_UNAVAILABLE_CODE,
      error: STORAGE_UNAVAILABLE_HELD_MESSAGE });
    const events = await db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, f.run.id),
      eq(heartbeatRunEvents.eventType, "error")));
    expect(events.map(event => event.message)).toEqual([STORAGE_UNAVAILABLE_HELD_MESSAGE]);
  });

  it.each(["execution", "setup"] as const)("names the nested cause of a generic %s failure and keeps SQL text off the board", async phase => {
    const f = await fixture();
    const logged = vi.spyOn(logger, "error");
    onTestFinished(() => logged.mockRestore());
    const driver = Object.assign(new Error("could not serialize access due to concurrent update"), { code: "40001" });
    const query = new Error('Failed query: update "heartbeat_runs" set "usage_json" = $1 where "id" = $2\nparams: {"apiKey":"sk-live-secret"},run-1',
      { cause: new Error("transaction aborted", { cause: driver }) });
    const error = new Error(`Usage write failed: ${query.message}`, { cause: query });
    if (phase === "setup") await f.completion.failRunSetup(f.setup(error));
    else await f.completion.failRun(f.failure(error));
    const run = await read(f.run.id);
    expect(run).toMatchObject({ status: "failed", errorCode: phase === "setup" ? "setup_failed" : "adapter_failed",
      error: "Usage write failed: Database query failed (40001)", resultJson: { failureCause: "40001" } });
    expect(JSON.stringify(run.resultJson)).not.toMatch(/heartbeat_runs|sk-live-secret|params/);
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ runId: f.run.id, failureCause: "40001" }), expect.any(String));
  });

  it("bounds the failure cause to a closed-shape token and falls back to the error class", async () => {
    const f = await fixture();
    class QueryTimeoutError extends Error { override name = "QueryTimeoutError"; }
    const unsafe = Object.assign(new QueryTimeoutError("timed out"), { code: `${"X".repeat(81)}` },
      { cause: { code: "select * from users" } });
    await f.completion.failRun(f.failure(unsafe));
    expect((await read(f.run.id)).resultJson).toMatchObject({ failureCause: "QueryTimeoutError" });
  });

  it("names why an adapter result failed without a code", async () => {
    const f = await fixture();
    await f.completion.completeRun({ ...f.input, adapterResult: { ...f.input.adapterResult, exitCode: 137, signal: null, errorMessage: null } });
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "adapter_failed", error: "Adapter failed",
      resultJson: { stopReason: "adapter_failed", failureCause: "exit_code_137" } });
  });

  it("keeps SQL text out of a cancelled adapter result's error", async () => {
    const f = await fixture();
    await f.completion.completeRun({ ...f.input, adapterResult: { ...f.input.adapterResult, exitCode: 1,
      errorMessage: 'Failed query: select "secret_value" from x where id = $1\nparams: sk-secret', resultJson: { status: "cancelled" } } });
    const run = await read(f.run.id);
    expect(run.status).toBe("cancelled");
    expect(run.error).toBe("Database query failed");
  });

  it("records no failure cause when the failure already has a named code", async () => {
    const f = await fixture();
    await f.completion.completeRun({ ...f.input, adapterResult: { ...f.input.adapterResult, exitCode: 1, errorCode: "provider_quota", errorMessage: "quota" } });
    const run = await read(f.run.id);
    expect(run.errorCode).toBe("provider_quota");
    expect(run.resultJson).not.toHaveProperty("failureCause");
  });

  it("keeps an ordinary adapter failure on the normal recovery path", async () => {
    const f = await fixture();
    await f.completion.failRun(f.failure(new Error("adapter crashed")));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "adapter_failed" });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: false }));
  });

  it("still records failure and releases issue ownership when log finalization and progress flushing fail", async () => {
    const f = await fixture();
    f.deps.runLogStore.finalize.mockRejectedValueOnce(new Error("log unavailable"));
    f.input.output.flushOutputProgress = vi.fn(async () => { throw new Error("progress unavailable"); });
    await f.completion.failRun(f.failure(new Error("adapter failed")));
    expect((await read(f.run.id)).status).toBe("failed");
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledOnce();
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledOnce();
  });

  it("keeps durable result-less native failure authoritative and suppresses generic replacement recovery", async () => {
    const f = await fixture({ runtimeMode: "native", status: "failed", errorCode: "native_result_missing" });
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Native recovery" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue.id }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({ runId: f.run.id, companyId: f.run.companyId, issueId: issue.id, phase: "terminal_failure", failureCode: "native_result_missing" });
    await f.completion.failRun(f.failure(new Error("transport ended")));
    expect((await read(f.run.id)).errorCode).toBe("native_result_missing");
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), { suppressImmediateRecovery: true });
  });

  describe("a same-run exact-checkpoint resume refused before its provider claim", () => {
    const originalMessage = "PRP command turn.start failed: ACPX turn start failed closed: classification=session_resume_required";
    const refusal = "Plugin Runner retained session is not authorized";
    async function resumeClaim(recoveryHistory: Array<Record<string, unknown>>, attempt = 1) {
      const f = await fixture({ runtimeMode: "native" });
      const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Native resume" }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: issue.id }).where(eq(heartbeatRuns.id, f.run.id));
      const leaseOwner = `runner:resume:${randomUUID()}`;
      await db.insert(nativeRunFinalizations).values({ runId: f.run.id, companyId: f.run.companyId, issueId: issue.id,
        phase: "observed", attempt, leaseOwner, leaseExpiresAt: new Date(Date.now() + 20 * 60_000), recoveryHistory });
      return { f, issue, leaseOwner, attempt };
    }
    const interruption = { at: "2099-01-01T00:00:00.000Z", disposition: "retryable_failure", reason: "native_session_interrupted",
      providerAttempt: 1, stderrTail: originalMessage, providerSessionEstablished: true, checkpointExists: true };

    it("reports the interrupted first attempt in the terminal error, result and coordinator detail", async () => {
      const { f, leaseOwner, attempt } = await resumeClaim([interruption]);
      await f.completion.failRun(f.failure(new Error(refusal)));
      const expected = `native_session_interrupted: ${originalMessage}; exact checkpoint resume refused: ${refusal}`;
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({ status: "failed", errorCode: "adapter_failed", error: expected });
      expect(failed.resultJson).toMatchObject({ nativeExactResumeRefusal: {
        originalFailureCode: "native_session_interrupted", originalMessage, interruptedAttempt: 1, refusal } });
      const [errorEvent] = await db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, f.run.id),
        eq(heartbeatRunEvents.eventType, "error")));
      expect(errorEvent?.message).toBe(expected);

      // The dispatcher then releases its unstarted claim; the coordinator keeps
      // the same named cause and its unchanged eligibility fields.
      const { settleUnstartedNativeSessionResume } = await import("../native-runtime/native-failed-run-owner-release.js");
      await expect(settleUnstartedNativeSessionResume(db, { runId: f.run.id, leaseOwner, attempt })).resolves.toBe(true);
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
      expect(coordinator).toMatchObject({ phase: "terminal_failure", failureCode: "adapter_failed",
        failureDetail: { message: expected, originalFailureCode: "adapter_failed" } });
    });

    it("masks usernames in both texts before their length budgets cut them", async () => {
      // Each username crosses a cut: 1,500 characters for the original message
      // and 480 for the refusal. A cut before masking would keep "casp".
      const userName = "casperhost";
      const original = `${"x".repeat(1_495)} ${userName} could not resume`;
      const longRefusal = `${"r".repeat(475)} ${userName} retained session is not authorized`;
      const { f } = await resumeClaim([{ ...interruption, stderrTail: original }]);
      f.deps.getCurrentUserRedactionOptions.mockResolvedValue({ enabled: true, userNames: [userName], homeDirs: [] });
      await f.completion.failRun(f.failure(new Error(longRefusal)));
      const failed = await read(f.run.id);
      const recorded = (failed.resultJson as { nativeExactResumeRefusal: Record<string, string> }).nativeExactResumeRefusal;
      expect(failed.error).toHaveLength(2_000);
      expect(failed.error!.startsWith("native_session_interrupted: xxx")).toBe(true);
      expect(failed.error!.endsWith(`; exact checkpoint resume refused: ${"r".repeat(475)} c***`)).toBe(true);
      expect(recorded.originalMessage).toBe(`${"x".repeat(1_495)} c***`);
      expect(recorded.refusal).toBe(`${"r".repeat(475)} c********* retained session is not authorized`);
      for (const text of [failed.error!, recorded.originalMessage, recorded.refusal]) expect(text).not.toContain("casp");
    });

    it("saves the failure when an emoji crosses each cut", async () => {
      const emoji = "\u{1F642}";
      const { f } = await resumeClaim([{ ...interruption, stderrTail: `${"x".repeat(1_499)}${emoji} could not resume` }]);
      await f.completion.failRun(f.failure(new Error(`${"r".repeat(479)}${emoji} retained session is not authorized`)));
      const failed = await read(f.run.id);
      expect(failed.status).toBe("failed");
      const recorded = (failed.resultJson as { nativeExactResumeRefusal: Record<string, string> }).nativeExactResumeRefusal;
      expect(recorded.originalMessage).toBe("x".repeat(1_499));
      expect(failed.error!.endsWith(`; exact checkpoint resume refused: ${"r".repeat(479)}`)).toBe(true);
    });

    it.each([
      ["has no prior interruption", [], 0],
      ["follows a bootstrap retry", [{ ...interruption, checkpointExists: false, providerSessionEstablished: false }], 1],
      ["already claimed a later provider attempt", [interruption], 2],
    ])("keeps the thrown error unchanged when the run %s", async (_name, history, attempt) => {
      const { f } = await resumeClaim(history, attempt);
      await f.completion.failRun(f.failure(new Error(refusal)));
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({ status: "failed", errorCode: "adapter_failed", error: refusal });
      expect(failed.resultJson).not.toHaveProperty("nativeExactResumeRefusal");
    });

    it("persists safe closed-enum pluginTaskError metadata on failed runs without leaking worker text", async () => {
      const f = await fixture({ runtimeMode: "native" });
      const err = Object.assign(
        new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
        { pluginTaskError: { operation: "read_state", rpcErrorCode: "timeout", errorCode: "runner_revision_mismatch" } },
      );
      await f.completion.failRun(f.failure(err));
      const failed = await read(f.run.id);
      expect(failed.resultJson).toMatchObject({
        pluginTaskError: { operation: "read_state", rpcErrorCode: "timeout", errorCode: "runner_revision_mismatch" },
      });
    });

    it("persists the closed predecessor status behind an unconfirmed exact-resume checkpoint", async () => {
      const f = await fixture({ runtimeMode: "native" });
      const err = Object.assign(
        new Error("Plugin Runner retained session is not authorized (reason: checkpoint_status_unconfirmed)"),
        { pluginTaskCheckpointStatus: { executionStopped: false, phase: "running", detail: "private worker text" } },
      );
      await f.completion.failRun(f.failure(err));
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({ status: "failed", errorCode: "native_session_interrupted" });
      expect((failed.resultJson as Record<string, unknown>).pluginTaskCheckpointStatus)
        .toEqual({ executionStopped: false, phase: "running" });
      expect(JSON.stringify(failed.resultJson)).not.toContain("private worker text");
    });

    it("persists safe closed-enum pluginTaskError metadata on setup failures without leaking worker text", async () => {
      const f = await fixture();
      f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
      const err = Object.assign(
        new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
        { pluginTaskError: { operation: "submit", rpcErrorCode: "worker_error", errorCode: "runner_revision_mismatch", rawDetail: "secret" } },
      );
      await f.completion.failRunSetup(f.setup(err));
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({
        errorCode: "plugin_task_operation_unavailable",
        resultJson: {
          pluginTaskError: { operation: "submit", rpcErrorCode: "worker_error", errorCode: "runner_revision_mismatch" },
        },
      });
      expect(JSON.stringify(failed.resultJson)).not.toContain("secret");
    });
  });

  it("persists a project denial without provider work or an automatic retry", async () => {
    const f = await fixture();
    const projectId = randomUUID();
    await f.completion.failRunSetup(f.setup(new ProjectAccessDeniedError(projectId)));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "project_access_denied",
      resultJson: { projectAccessDenied: { projectId }, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    expect(f.deps.enqueueWakeup).not.toHaveBeenCalled();
    expect(f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible).not.toHaveBeenCalled();
    expect(f.deps.finalizeIssueCommentPolicy).not.toHaveBeenCalled();
  });

  it("settles a refused /swarm as its own failure that nothing retries automatically", async () => {
    const f = await fixture();
    const refusal = new PaperclipRunnerProviderProfileError("antigravity_swarm_unavailable",
      "The swarm did not finish after three attempts, so Paperclip stopped retrying it. Send /swarm again to start a new one.");
    await f.completion.failRun(f.failure(refusal));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "antigravity_swarm_unavailable", error: refusal.message });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    expect(f.deps.enqueueWakeup).not.toHaveBeenCalled();
  });

  it("gives a swarm the route refused at session.open a plain run error and agent error reason, which clears on the next success", async () => {
    const f = await fixture();
    const plain = "Swarm is not available with Gemini 4 Neon (Low) yet, so nothing was changed: choose another model for this agent, such as Gemini 4 Argon, and send /swarm again.";
    const providerFailure = { schema: "paperclip.provider-failure.v1", provider: "antigravity", phase: "startup", category: "model_unavailable",
      message: plain, retryability: "requires_action" };
    const raw = `PRP command session.open failed: {"commandType":"session.open","result":{"code":"command_execution_failed","message":"failed to start ACPX provider: ACPX sidecar command session.open was rejected (retryable=false, classification=antigravity_swarm_unavailable)","providerFailure":${JSON.stringify(providerFailure)}},"status":"failed"}`;
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Swarm", status: "in_progress", assigneeAgentId: f.agent.id }).returning();
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: issue!.id, contextSnapshot: { issueId: issue!.id } }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({ companyId: f.run.companyId, issueId: issue!.id, runId: f.run.id,
      phase: "terminal_failure", failureCode: "antigravity_swarm_unavailable" });
    const statuses = createHeartbeatAgentStatus(db);
    f.deps.finalizeAgentStatus.mockImplementation(statuses.finalizeAgentStatus);
    await f.completion.failRun(f.failure(Object.assign(new Error(raw), { runnerCommandResult: { result: { providerFailure } } })));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "antigravity_swarm_unavailable", error: plain });
    const [refused] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    expect(refused!.errorReason ?? null).not.toMatch(/PRP command|[{}]|antigravity_swarm/);
    if (refused!.status === "error") expect(refused!.errorReason).toBe(plain);
    await statuses.finalizeAgentStatus(f.agent.id, "succeeded");
    const [recovered] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    expect(recovered).toMatchObject({ status: "idle", errorReason: null });
  });

  it("names a full sandbox disk that the sandbox provider reported during setup", async () => {
    const f = await fixture();
    const refusal = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "internal server error: failed to create session config directory: "
        + "mkdir /home/daytona/.daytona/sessions/paperclip-78f6ce53: no space left on device" });
    await f.completion.failRunSetup(f.setup(new Error("Could not reconnect to the running agent", { cause: refusal })));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "sandbox_disk_full" });
    expect(failed?.resultJson).not.toHaveProperty("failureCause");
  });

  it.each([
    ["the save", () => new Error(REMOTE_WORKSPACE_SANDBOX_DISK_FULL)],
    ["the save and its read-only fallback", () => new Error(REMOTE_WORKSPACE_SANDBOX_DISK_FULL, { cause: new Error(
      "remote_workspace_readonly_capture_failed: stage=transfer reason=operation_failed transport=unknown") })],
  ])("names a full sandbox disk that stopped %s of the workspace during setup", async (_name, failure) => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(failure()));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "sandbox_disk_full", error: REMOTE_WORKSPACE_SANDBOX_DISK_FULL });
    expect(failed?.resultJson).not.toHaveProperty("failureCause");
  });

  it("keeps another failed workspace save as a setup failure", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(new Error("remote_workspace_archive_changed")));
    expect((await read(f.run.id))?.errorCode).toBe("setup_failed");
  });

  it("keeps a full disk on the Paperclip host out of the sandbox disk code", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })));
    expect((await read(f.run.id))?.errorCode).not.toBe("sandbox_disk_full");
  });

  it("records a setup configuration gap without inventing provider work or applying comment policy", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(new ConfigurationIncompleteFailure("missing credential", { configurationIncomplete: { reason: "missing_binding" } })));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "configuration_incomplete", resultJson: { configurationIncomplete: { reason: "missing_binding" }, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect(f.deps.finalizeIssueCommentPolicy).not.toHaveBeenCalled();
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledOnce();
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledOnce();
  });

  it.each(["current", "stale_snapshot", "stale_profile", "prior_attempt_only", "concurrent_ack", "handoff_ack"] as const)("retains an existing native Stop and receipt debt when recovery configuration fails (%s)", async mode => {
    const f = await fixture({ runtimeMode: "native", costAccountingPending: true,
      usageJson: { accountingReceiptReady: false, accountingReceiptSequence: 0 } });
    const { issue, native, binding, execution } = await admitNativeExecution(f);
    const intentAuditId = randomUUID();
    await db.insert(activityLog).values({ id: intentAuditId, companyId: f.run.companyId, actorType: "user", actorId: "test-board",
      action: "native.cancellation_intent_recorded", entityType: "heartbeat_run", entityId: f.run.id, runId: f.run.id, agentId: f.agent.id });
    const nativeCancellation = { schema: "paperclip.native-cancellation.v1", ...binding, scope: "run", reasonCode: "cancellation_run_only",
      intentId: `native-cancellation:${randomUUID()}`, intentAuditId, dispatchState: "pending", dispatched: false, effects: ["release_run_resources"] };
    await db.insert(nativeRunFinalizations).values({ runId: f.run.id, companyId: f.run.companyId, issueId: issue.id, phase: "observed", attempt: 1 });
    await reserveRunBudget(db, f.run.companyId, f.run.id, null);
    await db.update(budgetReservations).set({ providerStartedAt: new Date() }).where(eq(budgetReservations.runId, f.run.id));
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: execution,
      ...(mode === "prior_attempt_only" ? {} : { sessionCheckpoint: { identity: { ...binding, sessionId: native.normalizedSessionId }, providerSessionId: "existing-provider-session", activeTurnId: native.turnId } }) },
      resultJson: { oldNonControlField: "replace this stale projection", nativeCancellation, startupCancellation: { requestedAt: new Date().toISOString(), beforeNativeSelection: false },
        ...(mode === "handoff_ack" ? { reassignmentStopRequested: true } : {}),
        executionCancellation: { state: "requested", requestedAt: new Date().toISOString() } } }).where(eq(heartbeatRuns.id, f.run.id));
    Object.assign(f.run, await read(f.run.id));
    expect(await readPendingNativeRunStop(db, f.run)).toBe(true);
    const setup = f.setup(new ConfigurationIncompleteFailure("The AI account changed while suspended.", {
      configurationIncomplete: { reason: "ai_connection_changed" } }));
    if (mode === "stale_snapshot") setup.run = { ...setup.run, resultJson: {} };
    if (mode === "stale_profile" || mode === "prior_attempt_only") setup.run = { ...setup.run, runnerProfileJson: {} };
    let expectedCancellation: Record<string, unknown> = nativeCancellation;
    const acknowledged = mode === "concurrent_ack" || mode === "handoff_ack";
    if (acknowledged) {
      const acknowledgementAuditId = randomUUID();
      await db.insert(activityLog).values({ id: acknowledgementAuditId, companyId: f.run.companyId, actorType: "system", actorId: "native-session-cancellation",
        action: "native.cancellation_dispatch_acknowledged", entityType: "heartbeat_run", entityId: f.run.id, runId: f.run.id, agentId: f.agent.id });
      expectedCancellation = { ...nativeCancellation, dispatchState: "acknowledged", dispatched: true, acknowledgementAuditId };
      let enter!: () => void, release!: () => void, blockerPid = 0;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      const writer = db.transaction(async tx => {
        const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        blockerPid = backend.pid;
        const [current] = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id)).for("update");
        enter(); await released;
        const [committed] = await tx.update(heartbeatRuns).set({ resultJson: { ...current.resultJson, nativeCancellation: expectedCancellation } })
          .where(eq(heartbeatRuns.id, f.run.id)).returning();
        expect(hasAcknowledgedNativeReassignmentStopIntent(committed)).toBe(mode === "handoff_ack");
      });
      await entered;
      const failure = f.completion.failRunSetup(setup);
      try {
        await vi.waitFor(async () => {
          const waiting = await db.execute(sql`select pid from pg_stat_activity
            where ${blockerPid} = any(pg_blocking_pids(pid)) and wait_event_type = 'Lock'`);
          expect(waiting.length).toBeGreaterThan(0);
        }, { timeout: 5_000 });
      } finally { release(); await writer; await failure; }
    } else await f.completion.failRunSetup(setup);
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "configuration_incomplete" });
    expect.soft(failed.resultJson?.nativeCancellation).toEqual(expectedCancellation);
    expect.soft(await readPendingNativeRunStop(db, failed)).toBe(!acknowledged);
    expect.soft(hasAcknowledgedNativeReassignmentStopIntent(failed)).toBe(mode === "handoff_ack");
    expect(failed.resultJson).not.toHaveProperty("oldNonControlField");
    expect.soft((failed.resultJson?.executionRecovery as Record<string, unknown> | undefined)?.providerWorkStarted).not.toBe(false);
    expect.soft(await (await import("../run-cost-accounting.js")).accountRunCost(db, f.run.id)).toBe(false);
    expect.soft(await read(f.run.id)).toMatchObject({ costAccountingPending: true, costAccountedAt: null,
      usageJson: { accountingReceiptReady: false, accountingReceiptSequence: 0 } });
    const [hold] = await db.select().from(budgetReservations).where(eq(budgetReservations.runId, f.run.id));
    expect.soft(hold).toMatchObject({ state: "held", settledAt: null });
    expect(await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, f.run.id))).toHaveLength(0);
  }, 30_000);

  it.each([
    { runtimeMode: "native", providerDispatchStarted: false },
    { runtimeMode: "legacy", providerDispatchStarted: false },
    { runtimeMode: "native", providerDispatchStarted: true },
    { runtimeMode: "legacy", providerDispatchStarted: true },
  ] as const)("settles only a genuinely pre-provider setup failure ($runtimeMode, dispatched=$providerDispatchStarted)", async ({ runtimeMode, providerDispatchStarted }) => {
    const f = await fixture({ runtimeMode, costAccountingPending: true,
      usageJson: { accountingReceiptReady: false, accountingReceiptSequence: 0 } });
    await reserveRunBudget(db, f.run.companyId, f.run.id, null);
    if (providerDispatchStarted) await db.update(budgetReservations).set({ providerStartedAt: new Date() }).where(eq(budgetReservations.runId, f.run.id));
    await f.completion.failRunSetup(f.setup(new ConfigurationIncompleteFailure("missing credential", {
      configurationIncomplete: { reason: "missing_binding" } }), providerDispatchStarted));
    expect(await (await import("../run-cost-accounting.js")).accountRunCost(db, f.run.id)).toBe(!providerDispatchStarted);
    expect(await read(f.run.id)).toMatchObject({ costAccountingPending: providerDispatchStarted,
      costAccountedAt: providerDispatchStarted ? null : expect.any(Date) });
    const [hold] = await db.select().from(budgetReservations).where(eq(budgetReservations.runId, f.run.id));
    expect(hold.state).toBe(providerDispatchStarted ? "held" : "released");
    expect(await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, f.run.id))).toHaveLength(0);
  });

  it.each(["run", "company", "issue", "task_scope"] as const)("does not preserve a foreign or task-scoped cancellation projection (%s)", async mismatch => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Scoped metadata" }).returning();
    const nativeCancellation = { schema: "paperclip.native-cancellation.v1", scope: mismatch === "task_scope" ? "issue" : "run",
      reasonCode: "cancellation_run_only", runId: mismatch === "run" ? randomUUID() : f.run.id,
      companyId: mismatch === "company" ? randomUUID() : f.run.companyId, issueId: mismatch === "issue" ? randomUUID() : issue.id,
      dispatchState: "pending", dispatched: false };
    await db.update(heartbeatRuns).set({ nativeIssueId: issue.id, resultJson: { nativeCancellation, oldNonControlField: true } })
      .where(eq(heartbeatRuns.id, f.run.id));
    const resultJson = { configurationIncomplete: { reason: "missing_binding" } };
    await f.deps.setRunStatusIfRunning(f.run.id, "failed", { errorCode: "configuration_incomplete", resultJson });
    expect((await read(f.run.id)).resultJson).toEqual(resultJson);
  });

  it("keeps ordinary adapter pre-provider receipts outside setup-history checks", async () => {
    const f = await fixture({ runtimeMode: "native", costAccountingPending: true,
      runnerProfileJson: { nativeExecutionInput: { schema: "paperclip.native-execution-input.v1" } } });
    await reserveRunBudget(db, f.run.companyId, f.run.id, null);
    await f.completion.completeRun({ ...f.input, adapterResult: { exitCode: 1, signal: null, timedOut: false,
      errorCode: "provider_not_started", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect(await read(f.run.id)).toMatchObject({ status: "failed", costAccountingPending: false,
      costAccountedAt: expect.any(Date), resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    const [hold] = await db.select().from(budgetReservations).where(eq(budgetReservations.runId, f.run.id));
    expect(hold.state).toBe("released");
  });

  it.each(["stale", "loaded", "foreign_coordinator"] as const)("settles fresh input admitted by this attempt when no provider work started (%s)", async mode => {
    const f = await fixture({ runtimeMode: "native", costAccountingPending: true,
      usageJson: { accountingReceiptReady: false, accountingReceiptSequence: 0 } });
    const setup = { ...f.setup(new ConfigurationIncompleteFailure("fresh preparation failed", {
      configurationIncomplete: { reason: "missing_binding" } })), run: { ...f.run } };
    const { issue } = await admitNativeExecution(f);
    await db.insert(nativeRunFinalizations).values({ runId: f.run.id, companyId: f.run.companyId,
      issueId: issue.id, phase: "observed" });
    if (mode === "foreign_coordinator") {
      const [otherIssue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Other task" }).returning();
      const [otherRun] = await db.insert(heartbeatRuns).values({ companyId: f.run.companyId, agentId: f.agent.id,
        nativeIssueId: otherIssue.id, status: "running", runtimeMode: "native" }).returning();
      await db.insert(nativeRunFinalizations).values({ runId: otherRun.id, companyId: otherRun.companyId,
        issueId: otherIssue.id, phase: "observed", attempt: 1 });
    }
    await reserveRunBudget(db, f.run.companyId, f.run.id, null);
    if (mode !== "stale") setup.run = await read(f.run.id);
    await f.completion.failRunSetup(setup);
    expect.soft(await read(f.run.id)).toMatchObject({ status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect.soft(await (await import("../run-cost-accounting.js")).accountRunCost(db, f.run.id)).toBe(true);
    expect.soft(await read(f.run.id)).toMatchObject({ costAccountingPending: false, costAccountedAt: expect.any(Date) });
    const [hold] = await db.select().from(budgetReservations).where(eq(budgetReservations.runId, f.run.id));
    expect.soft(hold).toMatchObject({ state: "released", providerStartedAt: expect.any(Date) });
    expect(await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, f.run.id))).toHaveLength(0);
  });

  it("retains receipt debt when a first execution claim commits during setup failure", async () => {
    const f = await fixture({ runtimeMode: "native", costAccountingPending: true,
      usageJson: { accountingReceiptReady: false, accountingReceiptSequence: 0 } });
    const setup = f.setup(new ConfigurationIncompleteFailure("preparation failed", {
      configurationIncomplete: { reason: "missing_binding" } }));
    const { issue } = await admitNativeExecution(f);
    await db.insert(nativeRunFinalizations).values({ runId: f.run.id, companyId: f.run.companyId,
      issueId: issue.id, phase: "observed" });
    await reserveRunBudget(db, f.run.companyId, f.run.id, null);
    let enter!: () => void, release!: () => void, blockerPid = 0;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const claimant = db.transaction(async tx => {
      const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      blockerPid = backend.pid;
      await tx.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id)).for("update");
      await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id)).for("update");
      enter(); await released;
      await tx.update(nativeRunFinalizations).set({ attempt: 1 }).where(eq(nativeRunFinalizations.runId, f.run.id));
      await tx.update(heartbeatRuns).set({ nativePhase: "observed", updatedAt: new Date() }).where(eq(heartbeatRuns.id, f.run.id));
    });
    await entered;
    const failure = f.completion.failRunSetup(setup);
    try {
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select pid from pg_stat_activity
          where ${blockerPid} = any(pg_blocking_pids(pid)) and wait_event_type = 'Lock'`);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5_000 });
    } finally { release(); await claimant; await failure; }
    const failed = await read(f.run.id);
    expect.soft((failed.resultJson?.executionRecovery as Record<string, unknown> | undefined)?.providerWorkStarted).not.toBe(false);
    expect.soft(await (await import("../run-cost-accounting.js")).accountRunCost(db, f.run.id)).toBe(false);
    expect.soft(await read(f.run.id)).toMatchObject({ status: "failed", costAccountingPending: true, costAccountedAt: null });
    const [hold] = await db.select().from(budgetReservations).where(eq(budgetReservations.runId, f.run.id));
    expect(hold.state).toBe("held");
  }, 30_000);

  it("lets a completed Stop advance its budget delivery metadata", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Budget Stop delivery" }).returning();
    const intentAuditId = randomUUID(), acknowledgementAuditId = randomUUID();
    await db.insert(activityLog).values([
      { id: intentAuditId, companyId: f.run.companyId, actorType: "system", actorId: "native-session-cancellation",
        action: "native.cancellation_intent_recorded", entityType: "heartbeat_run", entityId: f.run.id, runId: f.run.id, agentId: f.agent.id },
      { id: acknowledgementAuditId, companyId: f.run.companyId, actorType: "system", actorId: "native-session-cancellation",
        action: "native.cancellation_dispatch_acknowledged", entityType: "heartbeat_run", entityId: f.run.id, runId: f.run.id, agentId: f.agent.id },
    ]);
    const nativeCancellation = { schema: "paperclip.native-cancellation.v1", companyId: f.run.companyId, runId: f.run.id, issueId: issue.id,
      scope: "run", reasonCode: "cancellation_run_only", intentAuditId, acknowledgementAuditId, dispatched: true, dispatchState: "acknowledged" };
    const startupCancellation = { requestedAt: new Date().toISOString(), beforeNativeSelection: false,
      budgetEnforcement: { companyId: f.run.companyId, scopeType: "agent", scopeId: f.agent.id, policyId: randomUUID(), version: 1 } };
    await db.update(heartbeatRuns).set({ nativeIssueId: issue.id, resultJson: { nativeCancellation, startupCancellation } })
      .where(eq(heartbeatRuns.id, f.run.id));
    const deliveredAt = new Date().toISOString();
    const outcome = await f.deps.setRunStatusFromLive(f.run.id, "cancelled", ["running"], {
      finishedAt: new Date(), resultJson: { nativeCancellation, startupCancellation: {
        ...startupCancellation, budgetEnforcement: { ...startupCancellation.budgetEnforcement, deliveredAt } } },
    });
    expect(outcome.updated).toBe(true);
    expect(await read(f.run.id)).toMatchObject({ status: "cancelled", resultJson: {
      nativeCancellation, startupCancellation: { budgetEnforcement: { deliveredAt } } } });
  });

  it("retains the default branch needed to repair an unresolved workspace base ref", async () => {
    const f = await fixture();
    const error = new UnresolvedWorkspaceBaseRefError({
      requestedRef: "main", recoveryIdentityRef: "origin/main", attemptedRefs: ["origin/main"], defaultBranch: "master",
    });
    await f.completion.failRunSetup(f.setup(error));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "configuration_incomplete", resultJson: {
      configurationIncomplete: { reason: "workspace_base_ref_unresolved", requestedRef: "main", defaultBranch: "master", attemptedRefs: ["origin/main"], fingerprint: "workspace_base_ref:origin/main" },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    } });
  });

  it.each(["fresh", "started", "untrusted", "retained"] as const)("routes a %s workspace preparation timeout through bootstrap recovery", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    const cause = new RemoteWorkspaceOperationTimeoutError("prepare", 300_000);
    const error = scenario === "untrusted" ? new Error(cause.message) : new RemoteWorkspacePreparationTimeoutError(cause);
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: scenario === "fresh" ? "remote_workspace_prepare_timeout" : "setup_failed" });
    if (scenario === "fresh") {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each(["before_adapter", "adapter_entered", "untrusted", "native"] as const)("names a remote preparation timeout raised %s during execution", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "native" ? "native" : "legacy" });
    const cause = new RemoteWorkspaceOperationTimeoutError("prepare", 30_000);
    const message = "Could not exclude agent files from task Git staging (reason=timed_out)";
    const error = scenario === "untrusted" ? new Error(message) : new RemoteWorkspacePreparationTimeoutError(cause, message);
    await f.completion.failRun({ ...f.failure(error), requiredWorkspaceRestoreEvidence: {}, legacyAdapterEntered: scenario === "adapter_entered" });
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", error: message,
      errorCode: scenario === "before_adapter" ? "remote_workspace_prepare_timeout" : expect.not.stringMatching(/^remote_workspace_prepare_timeout$/) });
    if (scenario === "before_adapter") expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
  });

  it.each(["fresh", "started", "untrusted", "retained"] as const)("routes a %s preserved sandbox resume failure through bounded bootstrap recovery", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    const providerError = Object.assign(new Error("Sandbox abc is not in a valid state: stopping /home/daytona/secret"), { statusCode: 400 });
    const resume = new ReusableSandboxResumeError({ provider: "daytona", providerLeaseId: "lease-1", cause: providerError });
    // The orchestrator wraps the runtime error, exactly as staging recorded it.
    const wrapped = new EnvironmentRunError("lease_acquire_failed",
      `Failed to acquire lease for environment "Paperclip Sandbox" (sandbox): ${resume.message}`, { cause: resume });
    const error = scenario === "untrusted" ? new Error(wrapped.message) : wrapped;
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: scenario === "fresh" ? "reusable_sandbox_resume_failed" : "setup_failed" });
    // The closed-label cause is recorded; provider text never is.
    expect(failed.error).toContain("cause=provider_error status=400");
    expect(failed.error).not.toContain("/home/daytona");
    if (scenario === "fresh") {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each(["fresh", "started", "untrusted", "retained"] as const)("routes a %s stopped plugin worker refusal through bounded bootstrap recovery", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    const refusal = new PluginWorkerUnavailableError({ pluginId: "plugin-1", workerStatus: "stopped",
      message: 'Cannot call "environmentExecute" — worker for "plugin-1" is stopped' });
    const error = scenario === "untrusted" ? new Error(refusal.message)
      : new EnvironmentRunError("workspace_realization_failed", refusal.message, { cause: refusal });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: scenario === "fresh" ? "plugin_worker_unavailable" : "setup_failed" });
    if (scenario === "fresh") {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  // Daytona returned HTTP 502 on sandbox create and cleanup of the
  // provisional allocation could not be confirmed. The orchestrator wraps the
  // worker refusal exactly as staging recorded it.
  const daytonaCreate502 = (withEnvelope = true) => new JsonRpcCallError({ code: -32000,
    message: "Daytona sandbox creation failed (HTTP 502); cleanup could not be confirmed for paperclip-create-05f81d77",
    data: withEnvelope ? { schema: "paperclip/environment-creation-cleanup/v1", providerDiagnostic: { httpStatus: 502 },
      cleanup: { providerLeaseId: "paperclip-create-05f81d77", companyId: "company", environmentId: "environment",
        attemptId: "05f81d77", accountFingerprint: "a".repeat(64), labels: {} } } : undefined });
  const acquireThroughOrchestrator = async (refusal: unknown) => {
    const orchestrator = environmentRunOrchestrator(db, { environmentRuntime: {
      acquireRunLease: async () => { throw refusal; },
    } as never });
    return orchestrator.acquireLease({ companyId: randomUUID(), environment: { id: randomUUID(), name: "Paperclip Sandbox", driver: "sandbox" } as never,
      issueId: null, agentId: randomUUID(), heartbeatRunId: randomUUID(), persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null, adapterType: null }).then(() => { throw new Error("expected a refusal"); }, (error: unknown) => error);
  };

  it.each(["fresh", "started", "message_only", "permanent", "retained"] as const)("routes a %s sandbox provider lease refusal through bounded bootstrap recovery", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    const refusal = scenario === "message_only" ? daytonaCreate502(false)
      : scenario === "permanent" ? new JsonRpcCallError({ code: -32000, message: "Daytona sandbox creation failed (HTTP 400)",
        data: { schema: "paperclip/environment-acquire-error/v1", providerDiagnostic: { httpStatus: 400 } } })
      : daytonaCreate502();
    const error = await acquireThroughOrchestrator(refusal);
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    const retried = scenario === "fresh";
    expect(failed).toMatchObject({ status: "failed", errorCode: retried ? "environment_provider_unavailable" : "setup_failed" });
    // The staging message is kept verbatim for diagnostics.
    expect(failed.error).toContain("Daytona sandbox creation failed");
    if (retried) {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        providerFailure: { provider: "sandbox", phase: "startup", category: "overloaded", httpStatus: 502, retryability: "transient" } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  // Staging run fc7ccb71: the SSH host's workspace probe ended with ssh exit
  // 255 and no output. The SSH driver marks that transport failure.
  it.each(["fresh", "started", "unmarked"] as const)("routes a %s SSH host connection failure through bounded bootstrap recovery", async scenario => {
    const f = await fixture();
    const sshExit = Object.assign(new Error("Process exited with code 255"), { code: 255, stdout: "", stderr: "", killed: false });
    const refusal = scenario === "unmarked" ? sshExit
      : Object.assign(new Error(`SSH connection to the environment host failed: ${sshExit.message}`, { cause: sshExit }), { code: "CONNECTION_FAILED" });
    const orchestrator = environmentRunOrchestrator(db, { environmentRuntime: { acquireRunLease: async () => { throw refusal; } } as never });
    const error = await orchestrator.acquireLease({ companyId: randomUUID(), environment: { id: randomUUID(), name: "Operator SSH host", driver: "ssh" } as never,
      issueId: null, agentId: randomUUID(), heartbeatRunId: randomUUID(), persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null, adapterType: null }).then(() => { throw new Error("expected a refusal"); }, (err: unknown) => err);
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    const retried = scenario === "fresh";
    expect(failed).toMatchObject({ status: "failed", errorCode: retried ? "environment_provider_unavailable" : "setup_failed" });
    expect(failed.error).toContain("Process exited with code 255");
    if (retried) {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        providerFailure: { provider: "ssh", phase: "startup", providerCode: "CONNECTION_FAILED", retryability: "transient" } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  // Staging run 4e4e5067: the SSH user could not create
  // the environment's remote workspace path, and every retry repeats that.
  it("stops an SSH workspace path the SSH user cannot create as an owner configuration gap", async () => {
    // The staging run failed while it was still preparing its environment.
    const f = await fixture({ executionStage: "preparing" });
    const refusal = Object.assign(new Error("mkdir: cannot create directory '/Users/coder': Permission denied"),
      { code: 1, stdout: "", stderr: "mkdir: cannot create directory '/Users/coder': Permission denied\n", killed: false });
    const orchestrator = environmentRunOrchestrator(db, { environmentRuntime: {
      acquireRunLease: async () => {
        throw new SshWorkspacePathUnavailableError("/Users/coder/Paperclip", refusal.message, refusal);
      },
    } as never });
    const environmentId = randomUUID();
    const error = await orchestrator.acquireLease({ companyId: f.run.companyId,
      environment: { id: environmentId, name: "Operator SSH host", driver: "ssh" } as never,
      issueId: null, agentId: f.run.agentId, heartbeatRunId: f.run.id, persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null, adapterType: null }).then(() => { throw new Error("expected a refusal"); }, (err: unknown) => err);
    await f.completion.failRunSetup(f.setup(error));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "configuration_incomplete" });
    expect(failed.error).toContain("/Users/coder/Paperclip");
    expect(failed.error).toContain("Permission denied");
    expect(failed.resultJson).toMatchObject({
      configurationIncomplete: { reason: "ssh_workspace_path_unavailable", environmentId, environmentDriver: "ssh",
        actionUrl: "/company/settings/instance/environments" },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(failed.resultJson).not.toHaveProperty("providerFailure");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    // The terminal status write reports the failure with these options;
    // replay that report under the deployed reporting mode.
    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).toMatchObject({ phase: "setup", error });
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "unexpected");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.mocked(captureRunFailure).mockClear();
    await reportRunFailure(db, failed, write?.[3]);
    expect(captureRunFailure).not.toHaveBeenCalled();
  });

  // Staging run f41857b6: the Daytona create was still pending at the
  // acquisition deadline, so the worker returned the cleanup envelope with a
  // create-phase diagnostic and no provider status.
  const daytonaLeaseTimeout = (elapsedMs: number) => new JsonRpcCallError({ code: -32000,
    message: "Daytona lease acquisition timed out; allocation cleanup is pending",
    data: { schema: "paperclip/environment-creation-cleanup/v1",
      cleanup: { providerLeaseId: "paperclip-create-05f81d77", companyId: "company", environmentId: "environment",
        runId: "f41857b6", attemptId: "05f81d77", accountFingerprint: "a".repeat(64),
        labels: { "paperclip-provider": "daytona", "paperclip-create-attempt": "05f81d77" } },
      acquisitionDiagnostic: { phase: "create", elapsedMs, budgetMs: 300_000, providerState: "creating" } } });

  it.each(["fresh", "started", "early_failure"] as const)("routes a %s sandbox create that timed out through bounded bootstrap recovery", async scenario => {
    const f = await fixture();
    const error = await acquireThroughOrchestrator(daytonaLeaseTimeout(scenario === "early_failure" ? 100 : 300_004));
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    const retried = scenario === "fresh";
    expect(failed).toMatchObject({ status: "failed", errorCode: retried ? "environment_provider_unavailable" : "setup_failed" });
    expect(failed.error).toContain("Daytona lease acquisition timed out");
    if (retried) {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        providerFailure: { provider: "sandbox", phase: "startup", category: "timeout", retryability: "transient" } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each(["fresh", "started", "untrusted", "denied", "retained", "session", "runner"] as const)("bounds only an owned pre-dispatch chat binding wait: %s", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy",
      ...(scenario === "session" ? { nativeSessionId: randomUUID() } : {}),
      ...(scenario === "runner" ? { runnerInstanceId: randomUUID() } : {}) });
    const error = scenario === "untrusted" ? new Error("reviewed_chat_execution_binding_not_ready")
      : scenario === "denied" ? new ReviewedChatBindingDeniedError("principal_denied")
      : new ReviewedChatBindingNotReadyError();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled" } as never);
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: scenario === "fresh" ? "reviewed_chat_execution_binding_not_ready" : "setup_failed" });
    if (scenario === "fresh") {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "interaction continuation missing response",
      denialReason: "question_response_missing",
      contextSnapshot: {
        source: "issue.interaction.respond",
        externalChatContinuation: true,
        interactionId: randomUUID(),
        interactionStatus: "answered",
        interactionKind: "ask_user_questions",
        mutation: "interaction",
        wakeReason: "issue_commented",
      },
    },
    {
      label: "direct external chat principal denial",
      denialReason: "principal_denied",
      contextSnapshot: {
        source: "chat:slack",
        paperclipWake: { externalChatProvider: "slack" },
      },
    },
  ] as const)(
    "does not mark ReviewedChatBindingDeniedError ($label) as a bootstrap automatic retry in TS or SQL",
    async ({ denialReason, contextSnapshot }) => {
      const f = await fixture({ contextSnapshot });
      await f.completion.failRunSetup(f.setup(new ReviewedChatBindingDeniedError(denialReason)));
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: "setup_failed",
        error: "reviewed_chat_execution_binding_not_authorized",
        resultJson: expect.objectContaining({
          reviewedChatBinding: { denialReason },
        }),
      });
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      expect(f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible).not.toHaveBeenCalled();
      expect(continuesAutomatically(failed!)).toBe(false);
      const [sqlRow] = await db
        .select({
          continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
          setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, f.run.id));
      expect(sqlRow).toEqual({ continues: false, setupBeforeWork: false });

      // A retry child that later hits a binding denial must also be terminal in TS and SQL.
      const retryChild = await fixture(
        {
          retryOfRunId: f.run.id,
          scheduledRetryReason: "interaction_continuation_infra_retry",
          contextSnapshot: {
            ...contextSnapshot,
            wakeReason: "interaction_continuation_infra_retry",
          },
        },
        `RC${randomUUID().slice(0, 4)}`,
      );
      await retryChild.completion.failRunSetup(retryChild.setup(new ReviewedChatBindingDeniedError(denialReason)));
      const failedChild = await read(retryChild.run.id);
      expect(failedChild).toMatchObject({
        status: "failed",
        errorCode: "setup_failed",
        error: "reviewed_chat_execution_binding_not_authorized",
        resultJson: expect.objectContaining({
          reviewedChatBinding: { denialReason },
        }),
      });
      expect(retryChild.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      expect(retryChild.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible).not.toHaveBeenCalled();
      expect(continuesAutomatically(failedChild!)).toBe(false);
      const [childSqlRow] = await db
        .select({
          continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
          setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, retryChild.run.id));
      expect(childSqlRow).toEqual({ continues: false, setupBeforeWork: false });
    },
  );

  it("keeps an answered chat interaction on its own bounded continuation retry", async () => {
    const f = await fixture({ contextSnapshot: { source: "issue.interaction.respond", externalChatContinuation: true,
      interactionId: "interaction-1", interactionStatus: "answered", interactionKind: "ask_user_questions",
      mutation: "interaction", wakeReason: "issue_commented" } });
    await f.completion.failRunSetup(f.setup(new ReviewedChatBindingNotReadyError()));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "reviewed_chat_execution_binding_not_ready" });
    expect(f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible)
      .toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([false, true])("selects the answer retry from the real delivery producer and heartbeat queue (legacy context=%s)", async legacy => {
    const f = await fixture();
    await db.update(agents).set({ adapterType: "paperclip_runner", status: "idle",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } }).where(eq(agents.id, f.agent.id));
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Answer delivery retry",
      status: "in_progress", assigneeAgentId: f.agent.id, responsibleUserId: "local-board" }).returning();
    const [questionRun] = await db.insert(heartbeatRuns).values({ companyId: f.run.companyId, agentId: f.agent.id,
      issueId: issue.id, nativeIssueId: issue.id, runtimeMode: "native", status: "succeeded", finishedAt: new Date(),
      contextSnapshot: { issueId: issue.id, source: "chat:telegram" } }).returning();
    const interactions = issueThreadInteractionService(db);
    const interaction = await interactions.create(issue, { kind: "ask_user_questions", sourceRunId: questionRun.id,
      continuationPolicy: "wake_assignee", payload: { version: 1, questions: [{ id: "choice", prompt: "Choose",
        selectionMode: "single", required: true, options: [{ id: "yes", label: "Yes" }] }] } },
      { agentId: f.agent.id, runId: questionRun.id });
    await interactions.answerQuestions(issue, interaction.id, { answers: [{ questionId: "choice", optionIds: ["yes"] }] },
      { userId: "local-board" });
    const heartbeat = heartbeatService(db);
    const answerHeartbeat = legacy ? { ...heartbeat, wakeup: (...[agentId, options]: Parameters<typeof heartbeat.wakeup>) => {
      const contextSnapshot = { ...options?.contextSnapshot };
      delete contextSnapshot.mutation;
      return heartbeat.wakeup(agentId, { ...options, contextSnapshot });
    } } : heartbeat;
    await questionResponseDeliveryService(db, { heartbeat: answerHeartbeat }).deliver(interaction.id);
    const [delivery] = await db.select().from(issueQuestionResponseDeliveries)
      .where(eq(issueQuestionResponseDeliveries.interactionId, interaction.id));
    expect(delivery).toMatchObject({ status: "fallback_queued", deliveryMode: "wake_fallback" });
    expect(delivery.targetRunId).toBeTruthy();
    const [admitted] = await db.update(heartbeatRuns).set({ status: "running", executionStage: "preparing", startedAt: new Date() })
      .where(eq(heartbeatRuns.id, delivery.targetRunId!)).returning();
    f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible.mockImplementation(async run => {
      await heartbeat.scheduleBoundedRetry(run.id, { now: new Date(), random: () => 0,
        retryReason: "interaction_continuation_infra_retry", wakeReason: "interaction_continuation_infra_retry", maxAttempts: 2 });
      return null;
    });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValue({ outcome: "not_scheduled",
      reason: "Wrong retry owner fixture", issueId: issue.id });
    await f.completion.failRunSetup({ ...f.setup(new ReviewedChatBindingNotReadyError()), run: admitted, runId: admitted.id });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    expect(f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible)
      .toHaveBeenCalledWith(expect.objectContaining({ id: admitted.id }), expect.anything());
    const children = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, admitted.id));
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ scheduledRetryReason: "interaction_continuation_infra_retry",
      contextSnapshot: { interactionId: interaction.id, interactionStatus: "answered", mutation: "interaction" } });
    expect((await db.select().from(issueQuestionResponseDeliveries)
      .where(eq(issueQuestionResponseDeliveries.id, delivery.id)))[0]).toEqual(delivery);
  }, 30_000);

  const runnerMismatch = () => new JsonRpcCallError({ code: -32002, message: "The installed Runner does not match the expected revision",
    data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")) });

  it.each(["fresh", "wrapped", "started", "untrusted", "retained"] as const)("waits for the Runner update after a %s Runner mismatch", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    const refusal = runnerMismatch();
    const error = scenario === "untrusted" ? new Error(refusal.message)
      : scenario === "wrapped" ? new Error("Plugin Runner task failed", { cause: refusal })
      : classifyManagedProjectAuthFailure(refusal, f.agent.id);
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    const retried = scenario === "fresh" || scenario === "wrapped" || scenario === "retained";
    expect(failed).toMatchObject({ status: "failed", errorCode: retried ? "runner_revision_mismatch" : "setup_failed" });
    expect(failed.resultJson).not.toHaveProperty("configurationIncomplete");
    if (retried) {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent, RUNNER_REVISION_MISMATCH_RETRY);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("waits for the Runner update on an answered interaction instead of its two-attempt continuation retry", async () => {
    const f = await fixture({ contextSnapshot: { interactionId: "interaction-1", interactionStatus: "answered", interactionKind: "ask_user_questions",
      mutation: "interaction", wakeReason: "issue_commented" } });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(runnerMismatch()));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "runner_revision_mismatch" });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent, RUNNER_REVISION_MISMATCH_RETRY);
    expect(f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible).not.toHaveBeenCalled();
  });

  it("waits for the Runner update when a native run fails pre-turn with runner_revision_mismatch", async () => {
    const f = await fixture({
      runtimeMode: "native",
      contextSnapshot: {
        interactionId: "interaction-1",
        interactionStatus: "answered",
        interactionKind: "ask_user_questions",
        mutation: "interaction",
        wakeReason: "issue_commented",
      },
    });
    const mismatch = Object.assign(
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: f.run,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 10,
      reusedExisting: false,
    });
    await f.completion.failRun(f.failure(mismatch));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "runner_revision_mismatch",
      resultJson: expect.objectContaining({
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      }),
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id, errorCode: "runner_revision_mismatch" }),
      f.agent,
      RUNNER_REVISION_MISMATCH_RETRY,
    );
    expect(f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible).not.toHaveBeenCalled();
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }),
    );
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(
      f.agent.id,
      "failed",
      expect.any(String),
      expect.objectContaining({ keepIdleOnFailure: true }),
    );
  });

  it.each(["scheduled", "retry_exhausted", "not_scheduled", "scheduler_failed"] as const)(
    "reports a native Runner mismatch only after its Runner update wait decision: %s", async scenario => {
      const f = await fixture({ runtimeMode: "native" });
      vi.mocked(reportRunFailure).mockClear();
      const mismatch = Object.assign(
        new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
        { data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
          pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" } },
      );
      if (scenario === "scheduler_failed") f.deps.scheduleBoundedRetryForRun.mockRejectedValueOnce(new Error("fixture scheduler failure"));
      else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(scenario === "scheduled"
        ? { outcome: "scheduled", run: f.run, dueAt: new Date("2099-01-01T00:00:00.000Z"), attempt: 1, maxAttempts: 10, reusedExisting: false }
        : { outcome: scenario, reason: "Fixture scheduler boundary", issueId: null } as never);
      await f.completion.failRun(f.failure(mismatch));
      expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "runner_revision_mismatch" });
      const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
      expect(write?.[3]).toMatchObject({ phase: "execute", runnerRevisionRetry: "pending" });
      expect(reportRunFailure).toHaveBeenCalledOnce();
      expect(reportRunFailure).toHaveBeenCalledWith(db,
        expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "runner_revision_mismatch" }),
        expect.objectContaining({ phase: "execute", error: mismatch,
          runnerRevisionRetry: scenario === "scheduled" ? "scheduled" : "not_scheduled" }));
    });

  // The native executor settles a pre-turn Runner mismatch as its coordinator's
  // terminal failure. The native projection can write the run's failed status
  // before this boundary does; the report still waits for the wait decision.
  it.each(["scheduled", "not_scheduled"] as const)(
    "reports a native Runner mismatch that the native projection ended first only after its wait decision: %s", async scenario => {
      const f = await fixture({ runtimeMode: "native" });
      const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Runner update",
        assigneeAgentId: f.agent.id, status: "in_progress" }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: issue!.id, contextSnapshot: { issueId: issue!.id } })
        .where(eq(heartbeatRuns.id, f.run.id));
      await db.insert(nativeRunFinalizations).values({ companyId: f.run.companyId, issueId: issue!.id, runId: f.run.id,
        phase: "terminal_failure", failureCode: "runner_revision_mismatch" });
      const mismatch = Object.assign(
        new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
        { data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
          pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" } },
      );
      // The native projection committed the terminal status first.
      await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), error: mismatch.message,
        errorCode: "runner_revision_mismatch" }).where(eq(heartbeatRuns.id, f.run.id));
      vi.mocked(reportRunFailure).mockClear();
      f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(scenario === "scheduled"
        ? { outcome: "scheduled", run: f.run, dueAt: new Date("2099-01-01T00:00:00.000Z"), attempt: 1, maxAttempts: 10, reusedExisting: false }
        : { outcome: scenario, reason: "Fixture scheduler boundary", issueId: null } as never);
      await f.completion.failRun({ ...f.failure(mismatch), issueId: issue!.id, requiredWorkspaceRestoreEvidence: {},
        legacyAdapterEntered: false });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: f.run.id, errorCode: "runner_revision_mismatch" }), f.agent, RUNNER_REVISION_MISMATCH_RETRY);
      expect(reportRunFailure).toHaveBeenCalledOnce();
      expect(reportRunFailure).toHaveBeenCalledWith(db,
        expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "runner_revision_mismatch" }),
        expect.objectContaining({ phase: "execute", error: mismatch, runnerRevisionRetry: scenario }));
    });

  it("still reports a native Runner mismatch when completion fails before its Runner update wait", async () => {
    const f = await fixture({ runtimeMode: "native" });
    vi.mocked(reportRunFailure).mockClear();
    f.deps.classifyAndPersistRunLiveness.mockRejectedValueOnce(new Error("fixture liveness failure"));
    const mismatch = Object.assign(new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      { data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")) });
    await expect(f.completion.failRun(f.failure(mismatch))).rejects.toThrow("fixture liveness failure");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    expect(reportRunFailure).toHaveBeenCalledOnce();
    expect(reportRunFailure).toHaveBeenCalledWith(db, expect.objectContaining({ id: f.run.id, errorCode: "runner_revision_mismatch" }),
      expect.objectContaining({ phase: "execute", runnerRevisionRetry: "not_scheduled" }));
  });

  it("does not defer the report of a native failure that is not a Runner mismatch", async () => {
    const f = await fixture({ runtimeMode: "native" });
    await f.completion.failRun(f.failure(new Error("runner_revision_mismatch")));
    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).not.toHaveProperty("runnerRevisionRetry");
  });

  it.each(["scheduled", "not_scheduled", "scheduler_failed"] as const)(
    "reports a setup Runner mismatch only after its Runner update wait decision: %s", async scenario => {
      const f = await fixture();
      vi.mocked(reportRunFailure).mockClear();
      if (scenario === "scheduler_failed") f.deps.scheduleBoundedRetryForRun.mockRejectedValueOnce(new Error("fixture scheduler failure"));
      else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(scenario === "not_scheduled"
        ? { outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null } : { outcome: "scheduled" } as never);
      const error = runnerMismatch();
      await f.completion.failRunSetup(f.setup(error));
      expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "runner_revision_mismatch" });
      const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
      expect(write?.[3]).toMatchObject({ phase: "setup", runnerRevisionRetry: "pending" });
      expect(reportRunFailure).toHaveBeenCalledOnce();
      expect(reportRunFailure).toHaveBeenCalledWith(db,
        expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "runner_revision_mismatch" }),
        expect.objectContaining({ phase: "setup", error, runnerRevisionRetry: scenario === "scheduled" ? "scheduled" : "not_scheduled" }));
    });

  it("does not classify an untrusted plain runner_revision_mismatch message on a native run", async () => {
    const f = await fixture({ runtimeMode: "native" });
    await f.completion.failRun(f.failure(new Error("runner_revision_mismatch")));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "adapter_failed" });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("saves a bounded cause and keeps the retryable generic code when accounting retries are exhausted", async () => {
    const f = await fixture();
    const logged = vi.spyOn(logger, "error");
    onTestFinished(() => logged.mockRestore());
    const driverError = Object.assign(new Error("could not serialize access due to concurrent update"),
      { name: "PostgresError", code: "40001" });
    const queryError = new Error("Failed query: select \"id\" from \"heartbeat_runs\" where \"id\" = $1 for update\nparams: secret-run-id",
      { cause: driverError });
    await f.completion.failRun(f.failure(new AccountingContentionError(queryError, 4)));
    const failed = await read(f.run.id);
    // adapter_failed keeps chat and recovery retry paths that key on it.
    expect(failed).toMatchObject({ status: "failed", errorCode: "adapter_failed", error: ACCOUNTING_CONTENTION_MESSAGE,
      resultJson: { failureCause: "40001" } });
    expect(JSON.stringify(failed)).not.toMatch(/heartbeat_runs|secret-run-id|Failed query/);
    const failureLog = logged.mock.calls.find(call => call[1] === "heartbeat execution failed");
    expect(failureLog?.[0]).toMatchObject({ runId: f.run.id, agentId: f.agent.id, errorCode: "adapter_failed", failureCause: "40001" });
  });

  it.each(["stopped during the failure", "already settled by another path"] as const)(
    "logs a warning, not the execution failure error, for a run %s",
    async (mode) => {
      const f = await fixture();
      const errors = vi.spyOn(logger, "error");
      const warnings = vi.spyOn(logger, "warn");
      onTestFinished(() => { errors.mockRestore(); warnings.mockRestore(); });
      if (mode === "stopped during the failure") f.controller.abort();
      else await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "cancelled", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, f.run.id));
      await f.completion.failRun(f.failure(new Error("adapter exited after stop")));
      expect((await read(f.run.id)).status).toBe("cancelled");
      expect(errors.mock.calls.find(call => call[1] === "heartbeat execution failed")).toBeUndefined();
      const warning = warnings.mock.calls.find(call => call[1] === "heartbeat adapter failed after the run left running state");
      expect(warning?.[0]).toMatchObject({ runId: f.run.id, agentId: f.agent.id, status: "cancelled" });
    },
  );

  it("logs the execution failure error with the stored code when the run fails", async () => {
    const f = await fixture();
    const errors = vi.spyOn(logger, "error");
    onTestFinished(() => errors.mockRestore());
    await f.completion.failRun(f.failure(new Error("adapter crashed")));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "adapter_failed" });
    const failureLogs = errors.mock.calls.filter(call => call[1] === "heartbeat execution failed");
    expect(failureLogs).toHaveLength(1);
    expect(failureLogs[0]?.[0]).toMatchObject({ runId: f.run.id, agentId: f.agent.id, errorCode: "adapter_failed" });
  });

  describe("a native run that fails before provider work", () => {
    const contention = () => new AccountingContentionError(Object.assign(new Error("deadlock detected"),
      { name: "PostgresError", code: "40P01" }), 4);
    const nativeFixture = async () => {
      const f = await fixture({ runtimeMode: "native" }, `NPD${randomUUID().slice(0, 6)}`);
      f.deps.scheduleBoundedRetryForRun.mockResolvedValue({ outcome: "scheduled", run: f.run } as never);
      return { ...f, preDispatch: (err: unknown, nativeDispatchMayHaveStarted?: boolean) =>
        ({ ...f.failure(err), legacyAdapterEntered: false, nativeDispatchMayHaveStarted }) };
    };

    it("records that no provider work started and re-queues itself in the uncharged preparation lane", async () => {
      const f = await nativeFixture();
      await f.completion.failRun(f.preDispatch(contention(), false));
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({ status: "failed", errorCode: "adapter_failed",
        resultJson: { failureCause: "40P01", nativePreDispatchFailure: { version: 1, providerWorkStarted: false } } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent,
        { retryReason: "interrupted_preparation" });
      expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }),
        expect.objectContaining({ suppressImmediateRecovery: true }));
    });

    it("re-queues a setup failure on a transient database fault", async () => {
      const f = await nativeFixture();
      await f.completion.failRunSetup({ ...f.setup(Object.assign(new Error("could not serialize access"),
        { name: "PostgresError", code: "40001" })), nativeDispatchMayHaveStarted: false });
      expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "setup_failed",
        resultJson: { failureCause: "40001", nativePreDispatchFailure: { version: 1, providerWorkStarted: false } } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent,
        { retryReason: "interrupted_preparation" });
    });

    it.each([
      ["08P01", "server login has been failing, cached error: server conn crashed? (server_login_retry)"],
      ["EPIPE", "write EPIPE"],
    ] as const)("re-queues a setup failure on wrapped Database query failed (%s) before dispatch", async (causeCode, detail) => {
      const f = await nativeFixture();
      const driver = Object.assign(new Error(detail), { code: causeCode });
      const queryErr = new Error('Failed query: select "id" from "heartbeat_runs" where "id" = $1\nparams: run-1', { cause: driver });
      await f.completion.failRunSetup({ ...f.setup(queryErr), nativeDispatchMayHaveStarted: false });
      expect(await read(f.run.id)).toMatchObject({
        status: "failed",
        errorCode: "setup_failed",
        error: `Database query failed (${causeCode})`,
        resultJson: {
          failureCause: causeCode,
          nativePreDispatchFailure: { version: 1, providerWorkStarted: false },
        },
      });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: f.run.id }),
        f.agent,
        { retryReason: "interrupted_preparation" },
      );
      expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
        expect.objectContaining({ id: f.run.id }),
        expect.objectContaining({ suppressImmediateRecovery: true }),
      );
    });

    it("keeps the hold once the run's history shows a native process start", async () => {
      const f = await nativeFixture();
      await appendHeartbeatRunEvent(db, { companyId: f.run.companyId, runId: f.run.id, agentId: f.run.agentId,
        eventType: "native.process_start_requested", stream: "system", level: "info", message: "Native execution requested",
        payload: { providerAttempt: 1 } });
      await f.completion.failRun(f.preDispatch(contention(), false));
      const failed = await read(f.run.id);
      expect(failed.resultJson).not.toHaveProperty("nativePreDispatchFailure");
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    });

    it.each([
      ["a dispatch that may have started", true],
      ["a caller that does not report dispatch", undefined],
    ] as const)("keeps the hold for %s", async (_label, mayHaveStarted) => {
      const f = await nativeFixture();
      await f.completion.failRun(f.preDispatch(contention(), mayHaveStarted));
      expect((await read(f.run.id)).resultJson).not.toHaveProperty("nativePreDispatchFailure");
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    });

    it("keeps the hold when a native coordinator was claimed", async () => {
      const f = await nativeFixture();
      const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Claimed native run" }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: issue.id }).where(eq(heartbeatRuns.id, f.run.id));
      await db.insert(nativeRunFinalizations).values({ runId: f.run.id, companyId: f.run.companyId, issueId: issue.id, phase: "observed", attempt: 1, leaseOwner: "executor-lease" });
      await f.completion.failRun(f.preDispatch(contention(), false));
      expect((await read(f.run.id)).resultJson).not.toHaveProperty("nativePreDispatchFailure");
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    });

    it("re-queues when runtime selection created the coordinator but no executor claimed it", async () => {
      const f = await nativeFixture();
      const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Unclaimed native run" }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: issue.id }).where(eq(heartbeatRuns.id, f.run.id));
      await db.insert(nativeRunFinalizations).values({ runId: f.run.id, companyId: f.run.companyId, issueId: issue.id, phase: "observed" });
      await f.completion.failRun(f.preDispatch(contention(), false));
      expect((await read(f.run.id)).resultJson).toMatchObject({ nativePreDispatchFailure: { version: 1, providerWorkStarted: false } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledOnce();
      // The unclaimed coordinator is closed so it cannot hold the successor as pending cleanup.
      expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id)))[0])
        .toMatchObject({ phase: "terminal_failure", failureCode: "native_pre_dispatch_failure" });
    });

    it.each([
      ["a recorded process", { processPid: 4242 }],
      ["a provider session", { sessionIdAfter: "provider-session" }],
    ] as const)("keeps the hold when the run carries %s", async (_label, patch) => {
      const f = await nativeFixture();
      await db.update(heartbeatRuns).set(patch).where(eq(heartbeatRuns.id, f.run.id));
      await f.completion.failRun(f.preDispatch(contention(), false));
      expect((await read(f.run.id)).resultJson).not.toHaveProperty("nativePreDispatchFailure");
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    });

    it("re-queues a follow-up whose process identity was inherited from its warm predecessor", async () => {
      const f = await nativeFixture();
      await db.update(heartbeatRuns).set({ processPid: 4242, runnerProfileJson: { inheritedProcessIdentityRunId: randomUUID() } })
        .where(eq(heartbeatRuns.id, f.run.id));
      await f.completion.failRun(f.preDispatch(contention(), false));
      expect((await read(f.run.id)).resultJson).toMatchObject({ nativePreDispatchFailure: { version: 1, providerWorkStarted: false } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledOnce();
    });

    it("records the proof but does not re-queue a failure that is not a transient database fault", async () => {
      const f = await nativeFixture();
      await f.completion.failRun(f.preDispatch(new Error("adapter crashed"), false));
      expect((await read(f.run.id)).resultJson).toMatchObject({ nativePreDispatchFailure: { version: 1, providerWorkStarted: false } });
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    });
  });

  it("records a workspace provider's reason on the run and in the setup failure log without retrying", async () => {
    const f = await fixture();
    const logged = vi.spyOn(logger, "error");
    onTestFinished(() => logged.mockRestore());
    const rejection = new JsonRpcCallError({ code: -32002, message: "Invalid runtime computer connection",
      data: workspaceOperationErrorData(new PluginWorkspaceOperationError("runtime_connection_invalid")) });
    await f.completion.failRunSetup(f.setup(workspaceProviderCallFailure(rejection)));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "workspace_provider_failed",
      error: "The selected runtime's saved connection is invalid; reprovision the runtime before retrying",
      resultJson: { workspaceProviderFailure: { kind: "provider", reason: "runtime_connection_invalid", retryable: false } } });
    expect(JSON.stringify(failed)).not.toContain("Invalid runtime computer connection");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    const setupLog = logged.mock.calls.find(call => call[1] === "heartbeat execution setup failed");
    expect(setupLog?.[0]).toMatchObject({ runId: f.run.id, errorCode: "workspace_provider_failed",
      workspaceProviderFailure: { kind: "provider", reason: "runtime_connection_invalid", retryable: false } });
  });

  it("logs the driver cause code of a wrapped setup query failure without its text", async () => {
    const f = await fixture();
    const logged = vi.spyOn(logger, "error");
    onTestFinished(() => logged.mockRestore());
    const driverError = Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:5432"), { code: "CONNECTION_CLOSED" });
    await f.completion.failRunSetup(f.setup(new Error("Failed query: select 1", { cause: driverError })));
    const setupLog = logged.mock.calls.find(call => call[1] === "heartbeat execution setup failed");
    expect(setupLog?.[0]).toMatchObject({ runId: f.run.id, errorCode: "setup_failed", causeCode: "CONNECTION_CLOSED" });
    expect(JSON.stringify(setupLog?.[0])).not.toContain("127.0.0.1:5432");
  });

  it("retries a workspace operation the stopped provider worker never received", async () => {
    const f = await fixture();
    const refusal = new PluginWorkerUnavailableError({ pluginId: "plugin-1", workerStatus: "stopped",
      message: 'Cannot call "workspaceOperation" — worker for "plugin-1" is stopped' });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(workspaceProviderCallFailure(refusal)));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "plugin_worker_unavailable",
      error: "Workspace storage provider is not running; retry the same workspace",
      resultJson: { workspaceProviderFailure: { kind: "worker_unavailable", reason: null, retryable: true } } });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  // The workspace provider kept its polled preparation pending until its own
  // deadline, then answered `storage_pending` before any workspace effect, as
  // staging recorded while a project's storage was still provisioning.
  const storagePending = () => workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
    message: "private provider text", data: workspaceOperationErrorData(new PluginWorkspaceOperationError("storage_pending")) }));

  it.each(["fresh", "started", "retained"] as const)("routes a %s pending project storage answer through bounded bootstrap recovery", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(storagePending(), scenario === "started"));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: scenario === "fresh" ? "workspace_storage_pending" : "setup_failed",
      error: "Project storage is still being prepared; retry the same workspace shortly" });
    expect(failed.error).not.toContain("private");
    if (scenario === "fresh") {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "storage_pending", retryable: true } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  const remoteIncomplete = () => workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
    message: "private provider text", data: workspaceOperationErrorData(new PluginWorkspaceOperationError("remote_incomplete")) }));

  it.each(["fresh", "started", "retained"] as const)("routes a %s incomplete workspace storage answer through bounded bootstrap recovery", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(remoteIncomplete(), scenario === "started"));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: scenario === "fresh" ? "workspace_storage_incomplete" : "setup_failed",
      error: "Workspace storage operation is incomplete; retry the same workspace" });
    expect(failed.error).not.toContain("private");
    if (scenario === "fresh") {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "remote_incomplete", retryable: true } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  const providerTimeout = () => workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
    message: "private worker timeout text" }));

  it.each(["fresh", "started", "retained"] as const)("routes a %s timed-out workspace provider call through bounded bootstrap recovery", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(providerTimeout(), scenario === "started"));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: scenario === "fresh" ? "workspace_storage_incomplete" : "setup_failed",
      error: "Workspace storage operation timed out; retry the same workspace" });
    expect(failed.error).not.toContain("private");
    if (scenario === "fresh") {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "timeout", reason: null, retryable: true } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("keeps a failed workspace provider call with an unknown outcome out of the bounded retry", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(workspaceProviderCallFailure(new Error("Workspace provider changed the preparation deadline"))));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "setup_failed",
      resultJson: { workspaceProviderFailure: { kind: "transport", reason: null, retryable: true } } });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  const runtimeUpdating = () => workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
    message: "private provider text", data: workspaceOperationErrorData(new PluginWorkspaceOperationError("runtime_updating")) }));

  const runtimeUnavailable = () => workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
    message: "private placement text", data: workspaceOperationErrorData(new PluginWorkspaceOperationError("runtime_unavailable")) }));

  it.each(["fresh", "started", "retained"] as const)("routes a %s unavailable runtime workspace answer through bounded bootstrap recovery", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(runtimeUnavailable(), scenario === "started"));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: scenario === "fresh" ? "workspace_runtime_unavailable" : "setup_failed",
      error: "The selected runtime is not ready; retry the same workspace once it is ready" });
    expect(failed.error).not.toContain("private");
    if (scenario === "fresh") {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "runtime_unavailable", retryable: true } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([true, false])("sets keepIdleOnFailure=%s for workspace_runtime_updating when retry scheduled=%s", async scheduled => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(
      scheduled
        ? {
            outcome: "scheduled",
            run: f.run,
            dueAt: new Date("2099-01-01T00:00:00.000Z"),
            attempt: 1,
            maxAttempts: 30,
            reusedExisting: false,
          }
        : {
            outcome: "not_scheduled",
            reason: "Retry budget exhausted",
            issueId: null,
          },
    );
    await f.completion.failRunSetup(f.setup(runtimeUpdating()));
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(
      f.agent.id,
      "failed",
      expect.any(String),
      expect.objectContaining({ keepIdleOnFailure: scheduled }),
    );
  });

  it.each([true, false])("sets keepIdleOnFailure=%s for native failRun workspace_runtime_updating when retry scheduled=%s", async scheduled => {
    const f = await fixture({ runtimeMode: "native" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(
      scheduled
        ? {
            outcome: "scheduled",
            run: f.run,
            dueAt: new Date("2099-01-01T00:00:00.000Z"),
            attempt: 1,
            maxAttempts: 30,
            reusedExisting: false,
          }
        : {
            outcome: "not_scheduled",
            reason: "Retry budget exhausted",
            issueId: null,
          },
    );
    await f.completion.failRun(f.failure(runtimeUpdating()));
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(
      f.agent.id,
      "failed",
      expect.any(String),
      expect.objectContaining({ keepIdleOnFailure: scheduled }),
    );
  });

  it.each([true, false])("keeps agent idle and marks heartbeat.run.status autoRetryScheduled=%s across setup, execute, and adapter failures", async scheduled => {
    const retryResult = (run: typeof heartbeatRuns.$inferSelect) =>
      scheduled
        ? {
            outcome: "scheduled" as const,
            run,
            dueAt: new Date("2099-01-01T00:00:00.000Z"),
            attempt: 1,
            maxAttempts: 3,
            reusedExisting: false,
          }
        : {
            outcome: "not_scheduled" as const,
            reason: "Retry budget exhausted",
            issueId: null,
          };

    // 1. failRunSetup (workspace_storage_incomplete)
    const tag = scheduled ? "T" : "F";
    const setupFixture = await fixture(undefined, `AR1${tag}${randomUUID().slice(0, 4)}`);
    vi.mocked(publishLiveEvent).mockClear();
    setupFixture.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(retryResult(setupFixture.run));
    await setupFixture.completion.failRunSetup(setupFixture.setup(remoteIncomplete()));
    expect(setupFixture.deps.finalizeAgentStatus).toHaveBeenCalledWith(
      setupFixture.agent.id,
      "failed",
      expect.any(String),
      expect.objectContaining({ keepIdleOnFailure: scheduled }),
    );
    const setupEvents = vi.mocked(publishLiveEvent).mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === "heartbeat.run.status" && event.payload?.runId === setupFixture.run.id);
    expect(setupEvents).toHaveLength(1);
    if (scheduled) {
      expect(setupEvents[0]?.payload).toMatchObject({ status: "failed", autoRetryScheduled: true });
    } else {
      expect(setupEvents[0]?.payload).toMatchObject({ status: "failed" });
      expect(setupEvents[0]?.payload).not.toHaveProperty("autoRetryScheduled");
    }

    // 2. failRun (workspace_storage_incomplete)
    const execFixture = await fixture({ runtimeMode: "native" }, `AR2${tag}${randomUUID().slice(0, 4)}`);
    vi.mocked(publishLiveEvent).mockClear();
    execFixture.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(retryResult(execFixture.run));
    await execFixture.completion.failRun(execFixture.failure(remoteIncomplete()));
    expect(execFixture.deps.finalizeAgentStatus).toHaveBeenCalledWith(
      execFixture.agent.id,
      "failed",
      expect.any(String),
      expect.objectContaining({ keepIdleOnFailure: scheduled }),
    );
    const execEvents = vi.mocked(publishLiveEvent).mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === "heartbeat.run.status" && event.payload?.runId === execFixture.run.id);
    expect(execEvents).toHaveLength(1);
    if (scheduled) {
      expect(execEvents[0]?.payload).toMatchObject({ status: "failed", autoRetryScheduled: true });
    } else {
      expect(execEvents[0]?.payload).toMatchObject({ status: "failed" });
      expect(execEvents[0]?.payload).not.toHaveProperty("autoRetryScheduled");
    }

    // 3. completeRun (failed transient_upstream outcome)
    const completeFixture = await fixture(undefined, `AR3${tag}${randomUUID().slice(0, 4)}`);
    vi.mocked(publishLiveEvent).mockClear();
    completeFixture.input.adapterResult = {
      ...completeFixture.input.adapterResult,
      exitCode: 1,
      errorMessage: "Upstream 503 service unavailable",
      errorCode: "adapter_failed",
      errorFamily: "transient_upstream",
    };
    completeFixture.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(retryResult(completeFixture.run));
    await completeFixture.completion.completeRun(completeFixture.input);
    expect(completeFixture.deps.finalizeAgentStatus).toHaveBeenCalledWith(
      completeFixture.agent.id,
      "failed",
      expect.any(String),
      expect.objectContaining({ keepIdleOnFailure: scheduled }),
    );
    const completeEvents = vi.mocked(publishLiveEvent).mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === "heartbeat.run.status" && event.payload?.runId === completeFixture.run.id);
    expect(completeEvents).toHaveLength(1);
    if (scheduled) {
      expect(completeEvents[0]?.payload).toMatchObject({ status: "failed", autoRetryScheduled: true });
    } else {
      expect(completeEvents[0]?.payload).toMatchObject({ status: "failed" });
      expect(completeEvents[0]?.payload).not.toHaveProperty("autoRetryScheduled");
    }
  });

  it.each(["fresh", "started", "retained"] as const)("waits for an updating runtime after a %s refusal instead of the two-attempt bootstrap retry", async scenario => {
    const f = await fixture({ runtimeMode: scenario === "retained" ? "native" : "legacy" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(runtimeUpdating(), scenario === "started"));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: scenario === "fresh" ? "workspace_runtime_updating" : "setup_failed",
      error: "The selected runtime is updating; retry the same workspace after the update" });
    expect(failed.error).not.toContain("private");
    if (scenario === "fresh") {
      expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "runtime_updating", retryable: true } });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent, WORKSPACE_RUNTIME_UPDATING_RETRY);
    } else expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("waits for an updating runtime on an answered interaction instead of its two-attempt continuation retry", async () => {
    const f = await fixture({ contextSnapshot: { interactionId: "interaction-1", interactionStatus: "answered", interactionKind: "ask_user_questions",
      mutation: "interaction", wakeReason: "issue_commented" } });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(runtimeUpdating()));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "workspace_runtime_updating" });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent, WORKSPACE_RUNTIME_UPDATING_RETRY);
    expect(f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible).not.toHaveBeenCalled();
  });

  it.each(["scheduled", "not_scheduled", "scheduler_failed", "interaction_scheduled"] as const)(
    "reports an unavailable repository catalog only after its retry decision: %s", async scenario => {
      const f = await fixture(scenario === "interaction_scheduled" ? { contextSnapshot: { interactionId: "interaction-1",
        interactionStatus: "answered", interactionKind: "ask_user_questions", mutation: "interaction", wakeReason: "issue_commented" } } : {});
      vi.mocked(reportRunFailure).mockClear();
      const scheduled = { outcome: "scheduled" } as never;
      if (scenario === "scheduler_failed") f.deps.scheduleBoundedRetryForRun.mockRejectedValueOnce(new Error("fixture scheduler failure"));
      else if (scenario === "interaction_scheduled") f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible.mockResolvedValueOnce(scheduled);
      else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(scenario === "not_scheduled"
        ? { outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null } : scheduled);
      const error = new RepositoryCatalogUnavailableError();
      await f.completion.failRunSetup(f.setup(error));
      expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "repository_catalog_unavailable",
        resultJson: { errorFamily: "transient_upstream", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
      const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
      expect(write?.[3]).toMatchObject({ phase: "setup", repositoryCatalogRetry: "pending" });
      expect(reportRunFailure).toHaveBeenCalledOnce();
      expect(reportRunFailure).toHaveBeenCalledWith(db,
        expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "repository_catalog_unavailable" }),
        expect.objectContaining({ phase: "setup", error,
          repositoryCatalogRetry: scenario === "scheduled" || scenario === "interaction_scheduled" ? "scheduled" : "not_scheduled" }));
    });

  it.each(["scheduled", "not_scheduled", "scheduler_failed"] as const)(
    "retries an unfinished remote project authentication check and reports it only after its retry decision: %s", async scenario => {
      const f = await fixture();
      vi.mocked(reportRunFailure).mockClear();
      if (scenario === "scheduler_failed") f.deps.scheduleBoundedRetryForRun.mockRejectedValueOnce(new Error("fixture scheduler failure"));
      else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(scenario === "not_scheduled"
        ? { outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null } : { outcome: "scheduled" } as never);
      const error = new ManagedProjectAuthCheckUnavailableError("timed out");
      await f.completion.failRunSetup(f.setup(classifyManagedProjectAuthFailure(error, f.agent.id)));
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({ status: "failed", errorCode: "managed_project_auth_check_unavailable", error: error.message,
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
      expect(failedPreparationOwnsBoundedRetry(failed)).toBe(true);
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
      const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
      expect(write?.[3]).toMatchObject({ phase: "setup", projectAuthCheckRetry: "pending" });
      expect(reportRunFailure).toHaveBeenCalledOnce();
      expect(reportRunFailure).toHaveBeenCalledWith(db,
        expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "managed_project_auth_check_unavailable" }),
        expect.objectContaining({ phase: "setup", error, projectAuthCheckRetry: scenario === "scheduled" ? "scheduled" : "not_scheduled" }));
    });

  it.each([
    ["stays in use", new RepositoryBusyError(20_000), (error: Error) => error],
    ["stays in use, and another error names that as its cause", new RepositoryBusyError(20_000), (error: Error) => new Error("setup failed", { cause: error })],
    ["cannot be written", new RepositoryNotWritableError("the disk of the server is full", null), (error: Error) => error],
  ])("schedules a retry by itself when the task's Git repository %s", async (_name, error, wrap) => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled" } as never);
    await f.completion.failRunSetup(f.setup(wrap(error)));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: error.code,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect(failedPreparationOwnsBoundedRetry(failed)).toBe(true);
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it.each(["context_changed", "deadline_exceeded"] as const)("classifies a retryable %s provider answer as workspace_storage_incomplete and schedules bounded retry", async reason => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "private provider text", data: workspaceOperationErrorData(new PluginWorkspaceOperationError(reason)) }))));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "workspace_storage_incomplete",
      resultJson: { workspaceProviderFailure: { kind: "provider", reason, retryable: true } },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("keeps a found project authentication conflict a configuration gap that blocks for the board", async () => {
    const f = await fixture();
    const conflict = unprocessable("This agent's managed AI connection conflicts with project authentication settings in .claude/settings.json.",
      { code: "ai_connection_incompatible" });
    await f.completion.failRunSetup(f.setup(classifyManagedProjectAuthFailure(conflict, f.agent.id)));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "ai_connection_incompatible", actionUrl: `/agents/${f.agent.id}/runtime` } } });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies low-trust secret binding denials as non-retryable binding_not_allowed instead of retryable setup_failed", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(unprocessable(
      "Secret binding is outside the active low-trust boundary",
      { code: "binding_not_allowed" },
    )));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "binding_not_allowed",
      error: "Secret binding is outside the active low-trust boundary",
    });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies 403 low-trust boundary scope denials as non-retryable missing_low_trust_boundary_scope", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(forbidden(
      MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL,
      { code: "missing_low_trust_boundary_scope" },
    )));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "missing_low_trust_boundary_scope",
      error: MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL,
    });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies pre-turn native plugin workspace grant failures as permanent workspace_provider_failed instead of native_session_interrupted", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const pluginError = Object.assign(
      new Error("Project storage access is unavailable or out of date; reconcile the project's storage before retrying"),
      {
        data: workspaceOperationErrorData(new PluginWorkspaceOperationError("storage_grant_unavailable")),
        pluginTaskError: {
          operation: "prepare" as const,
          rpcErrorCode: "worker_error" as const,
          workspaceFailureReason: "storage_grant_unavailable" as const,
        },
      },
    );
    expect(nativeSessionFailureSourceCode(pluginError)).toBe("workspace_provider_failed");
    await f.completion.failRun(f.failure(pluginError));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "workspace_provider_failed",
      error: "Project storage access is unavailable or out of date; reconcile the project's storage before retrying",
      resultJson: {
        pluginTaskError: {
          operation: "prepare",
          rpcErrorCode: "worker_error",
          workspaceFailureReason: "storage_grant_unavailable",
        },
        workspaceProviderFailure: {
          kind: "provider",
          reason: "storage_grant_unavailable",
          retryable: false,
        },
      },
    });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies non-retryable WorkspaceProviderFailureError during setup as permanent workspace_provider_failed instead of retryable setup_failed", async () => {
    const f = await fixture();
    const err = new WorkspaceProviderFailureError({
      kind: "provider",
      reason: "storage_grant_unavailable",
      retryable: false,
      message: "Project storage access is unavailable or out of date; reconcile the project's storage before retrying",
    });
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "workspace_provider_failed",
      error: "Project storage access is unavailable or out of date; reconcile the project's storage before retrying",
      resultJson: {
        workspaceProviderFailure: {
          kind: "provider",
          reason: "storage_grant_unavailable",
          retryable: false,
        },
      },
    });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    {
      reason: "plugin_workspace_owner_mismatch",
      message: "The retained workspace belongs to a different agent, environment, or storage provider.",
      expectedCode: "plugin_workspace_owner_mismatch",
    },
    {
      reason: "plugin_workspace_strategy_unsupported",
      message: "The selected plugin environment does not support Core Git worktree preparation.",
      expectedCode: "configuration_incomplete",
    },
  ] as const)("classifies deterministic plugin workspace $reason as non-retryable $expectedCode instead of workspace_validation_failed", async ({ reason, message, expectedCode }) => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(new WorkspaceValidationFailure(message, { reason })));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "direct GitConnectionFailureError",
      makeError: () => new GitConnectionFailureError(
        "Failed to prepare managed checkout: Authentication failed. No GitHub credential is configured.",
        { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
      ),
      expectedCode: "github_auth_required",
      gitAuthFailure: false,
    },
    {
      label: "WorkspaceValidationFailure wrapping git authentication_failed",
      makeError: () => new WorkspaceValidationFailure(
        "Configured project workspace is unavailable: Failed to prepare managed checkout: No GitHub credential is configured",
        {
          connectionFailure: { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
          workspaceValidation: { reason: "git_worktree_base_materialization_failed" },
        },
      ),
      expectedCode: "workspace_validation_failed",
      gitAuthFailure: true,
    },
    {
      label: "repository visibility unavailable 422",
      makeError: () => unprocessable(
        "Repository visibility is unavailable; retry discovery or refresh the GitHub repository selection before provisioning.",
        { code: "github_repo_not_accessible" },
      ),
      expectedCode: "github_repo_not_accessible",
      gitAuthFailure: false,
    },
  ] as const)("classifies $label as non-retryable $expectedCode", async ({ makeError, expectedCode, gitAuthFailure }) => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(makeError()));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({
      errorCode: failed!.errorCode,
      providerFailureCategory: null,
      gitAuthFailure,
    })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Secret resolution failed", { cause: err })],
  ] as const)("classifies %s AWS Secrets Manager access_denied as non-retryable permission_denied instead of setup_failed", async (_label, wrap) => {
    const f = await fixture();
    const accessDenied = new SecretProviderClientError({
      code: "access_denied",
      provider: "aws_secrets_manager",
      operation: "getSecretValue",
      message: "AWS Secrets Manager denied the request. Check IAM permissions for this provider vault.",
    });
    await f.completion.failRunSetup(f.setup(wrap(accessDenied)));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "permission_denied" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "archived secret (secret_inactive)",
      expectedCode: "secret_inactive",
      version: "latest" as const,
      mutate: async (database: Db, secretId: string) => {
        await database.update(companySecrets).set({ status: "archived" }).where(eq(companySecrets.id, secretId));
      },
    },
    {
      label: "disabled secret version (version_inactive)",
      expectedCode: "version_inactive",
      version: "latest" as const,
      mutate: async (database: Db, secretId: string) => {
        await database.update(companySecretVersions).set({ status: "disabled" }).where(eq(companySecretVersions.secretId, secretId));
      },
    },
    {
      label: "deleted secret (secret_deleted)",
      expectedCode: "secret_deleted",
      version: "latest" as const,
      mutate: async (database: Db, secretId: string) => {
        await database.update(companySecrets).set({ status: "deleted" }).where(eq(companySecrets.id, secretId));
      },
    },
    {
      label: "missing secret version (version_missing)",
      expectedCode: "version_missing",
      version: 999,
      mutate: async () => {},
    },
  ] as const)("preserves real secret preflight $label instead of collapsing to setup_failed", async ({ expectedCode, version, mutate }) => {
    const f = await fixture();
    const secretsSvc = secretService(db);
    const created = await secretsSvc.create(f.run.companyId, {
      name: `preflight-secret-${randomUUID().slice(0, 8)}`,
      provider: "local_encrypted",
      value: "test-secret-material",
    });
    const env = {
      PREFLIGHT_API_KEY: { type: "secret_ref" as const, secretId: created.id, version },
    };
    await secretsSvc.syncEnvBindingsForTarget(f.run.companyId, { targetType: "agent", targetId: f.agent.id }, env);
    await mutate(db, created.id);

    let thrown: unknown;
    try {
      await resolveExecutionRunAdapterConfig({
        db,
        companyId: f.run.companyId,
        agentId: f.agent.id,
        adapterType: f.agent.adapterType,
        heartbeatRunId: f.run.id,
        executionRunConfig: { env },
        projectEnv: null,
        secretsSvc,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(HttpError);
    await f.completion.failRunSetup(f.setup(thrown));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const [sqlRow] = await db
      .select({
        continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
        setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, f.run.id));
    expect(sqlRow).toEqual({ continues: false, setupBeforeWork: false });
  });

  it.each([
    { label: "direct secret_team_access_denied (403)", makeError: () => forbidden("Agent is not a member of the team that owns this secret", { code: "secret_team_access_denied" }), expectedCode: "secret_team_access_denied" },
    { label: "direct secret_system_only (403)", makeError: () => forbidden("System-owned secrets require their server-only consumer", { code: "secret_system_only" }), expectedCode: "secret_system_only" },
    { label: "direct secret_connection_oauth (403)", makeError: () => forbidden("Connection sign-in tokens are used only by their connection", { code: "secret_connection_oauth" }), expectedCode: "secret_connection_oauth" },
    { label: "direct secret_scope_invalid (422)", makeError: () => unprocessable("User-scoped secrets must be resolved through user secret declarations", { code: "secret_scope_invalid" }), expectedCode: "secret_scope_invalid" },
    { label: "direct binding_missing (422)", makeError: () => unprocessable("Secret is not bound", { code: "binding_missing" }), expectedCode: "binding_missing" },
    { label: "direct responsible_user_missing (422)", makeError: () => unprocessable("Responsible user is required", { code: "responsible_user_missing" }), expectedCode: "responsible_user_missing" },
    { label: "direct user_secret_missing (422)", makeError: () => unprocessable("User secret value is not configured", { code: "user_secret_missing" }), expectedCode: "user_secret_missing" },
    { label: "wrapped secret_inactive (422)", makeError: () => new Error("Environment preparation failed", { cause: unprocessable("Secret is not active", { code: "secret_inactive" }) }), expectedCode: "secret_inactive" },
    { label: "wrapped secret_deleted (404)", makeError: () => new Error("Environment preparation failed", { cause: notFound("Secret not found", { code: "secret_deleted" }) }), expectedCode: "secret_deleted" },
    { label: "wrapped version_missing (404)", makeError: () => new Error("Environment preparation failed", { cause: notFound("Secret version not found", { code: "version_missing" }) }), expectedCode: "version_missing" },
  ] as const)("classifies $label as non-retryable $expectedCode with missing_access cause on recovery runs too", async ({ makeError, expectedCode }) => {
    const f = await fixture();
    const [priorRun] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      wakeupRequestId: f.wake.id,
      status: "failed",
      runtimeMode: "legacy",
    }).returning();
    const [recoveryRun] = await db.update(heartbeatRuns).set({
      retryOfRunId: priorRun!.id,
      scheduledRetryReason: "transient_failure",
      contextSnapshot: { wakeReason: "issue_continuation_needed" },
    }).where(eq(heartbeatRuns.id, f.run.id)).returning();

    await f.completion.failRunSetup({ ...f.setup(makeError()), run: recoveryRun! });
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const [sqlRow] = await db
      .select({
        continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
        setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, f.run.id));
    expect(sqlRow).toEqual({ continues: false, setupBeforeWork: false });
  });

  it("classifies stale task workspace binding denials as non-retryable task_workspace_binding_unavailable", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(forbidden(
      "Task workspace binding is unavailable",
      { code: "task_workspace_binding_unavailable" },
    )));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "task_workspace_binding_unavailable" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("task_changed");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Remote prepare failed", { cause: err })],
  ] as const)("classifies %s RemoteWorkspaceOperationError git=auth_failed as non-retryable github_auth_required", async (_label, wrap) => {
    const f = await fixture();
    const err = wrap(new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone git=auth_failed exit=128 program=git",
    ));
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "github_auth_required" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Remote prepare failed", { cause: err })],
  ] as const)("classifies %s RemoteWorkspaceOperationError git=network as retryable provider_transport_failed", async (_label, wrap) => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const err = wrap(new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone git=network exit=128 program=git",
    ));
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "provider_transport_failed" });
    expect(continuesAutomatically(failed!)).toBe(true);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("provider_error");
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("keeps sandbox disk-full precedence when a RemoteWorkspaceOperationError reports both disk=full and git=network", async () => {
    const f = await fixture();
    const err = new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone disk=full git=network exit=128 program=git",
    );
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "sandbox_disk_full" });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("does not classify non-auth, non-network RemoteWorkspaceOperationError as github_auth_required or provider_transport_failed", async () => {
    const f = await fixture();
    const err = new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=checkout_ref git=ref_not_found exit=128 program=git",
    );
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "setup_failed" });
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Workspace preparation failed", { cause: err })],
  ] as const)("classifies %s plugin_workspace_lifecycle_changed 409 in failRunSetup as retryable task_changed", async (_label, wrap) => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const err = wrap(conflict("Workspace lifecycle changed; reopen before preparing", { code: "plugin_workspace_lifecycle_changed" }));
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "plugin_workspace_lifecycle_changed" });
    expect(continuesAutomatically(failed!)).toBe(true);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("task_changed");
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Workspace preparation failed", { cause: err })],
  ] as const)("classifies %s remote_workspace_authority_changed in failRunSetup as retryable task_changed", async (_label, wrap) => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const err = wrap(new Error("remote_workspace_authority_changed"));
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "remote_workspace_authority_changed" });
    expect(continuesAutomatically(failed!)).toBe(true);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("task_changed");
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("classifies retryable WorkspaceProviderFailureError with reason=null in failRunSetup as workspace_storage_incomplete", async () => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const err = new WorkspaceProviderFailureError({
      kind: "provider",
      reason: null,
      retryable: true,
      message: "Workspace storage provider reported a failure; retry the same workspace",
    });
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "workspace_storage_incomplete",
      resultJson: { workspaceProviderFailure: { kind: "provider", reason: null, retryable: true } },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("classifies retryable plugin lease-cleanup pluginTaskError in failRunSetup as plugin_task_operation_unavailable", async () => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const cleanupErr = Object.assign(
      new Error("Plugin Runner termination is unconfirmed; the saved lease requires cleanup"),
      {
        pluginTaskError: {
          operation: "complete" as const,
          rpcErrorCode: "worker_error" as const,
          cause: "worker_exception" as const,
          retryable: true,
        },
      },
    );
    const outer = new EnvironmentRunError(
      "lease_acquire_failed",
      'Failed to acquire lease for environment "Sandbox" (plugin): Plugin Runner termination is unconfirmed; the saved lease requires cleanup',
      { cause: cleanupErr },
    );
    await f.completion.failRunSetup(f.setup(outer));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "plugin_task_operation_unavailable",
      resultJson: {
        pluginTaskError: {
          operation: "complete",
          rpcErrorCode: "worker_error",
          cause: "worker_exception",
          retryable: true,
        },
      },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("classifies non-retryable pluginTaskError in failRunSetup as permanent plugin_task_operation_failed", async () => {
    const f = await fixture();
    const cleanupErr = Object.assign(
      new Error("Plugin Runner termination is unconfirmed; the saved lease requires cleanup"),
      {
        pluginTaskError: {
          operation: "status" as const,
          rpcErrorCode: "capability_denied" as const,
          cause: "capability_denied" as const,
          retryable: false,
        },
      },
    );
    const outer = new EnvironmentRunError("lease_acquire_failed", "Failed to acquire lease", { cause: cleanupErr });
    await f.completion.failRunSetup(f.setup(outer));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "plugin_task_operation_failed" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each(["legacy", "native"] as const)("classifies upstream HTTP 502 JsonRpcCallError in failRunSetup (%s) as environment_provider_unavailable", async (runtimeMode) => {
    const f = await fixture({ runtimeMode });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const rpc502 = new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "Request failed with status code 502",
    });
    await f.completion.failRunSetup(f.setup(rpc502));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "environment_provider_unavailable",
      resultJson: {
        providerFailure: {
          phase: "startup",
          category: "overloaded",
          httpStatus: 502,
          retryability: "transient",
        },
      },
    });
  });

  it("classifies workspace_realization_failed EnvironmentRunError wrapping HTTP 502 JsonRpcCallError as environment_provider_unavailable", async () => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const rpc502 = new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "Request failed with status code 502",
    });
    const wrapped = new EnvironmentRunError("workspace_realization_failed", "Failed to realize workspace", { cause: rpc502 });
    await f.completion.failRunSetup(f.setup(wrapped));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "environment_provider_unavailable",
      resultJson: {
        providerFailure: {
          phase: "startup",
          category: "overloaded",
          httpStatus: 502,
          retryability: "transient",
        },
      },
    });
  });

  it("does not classify non-transient HTTP 400 JsonRpcCallError in failRunSetup as environment_provider_unavailable", async () => {
    const f = await fixture();
    const rpc400 = new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "Request failed with status code 400",
      data: { httpStatus: 400 },
    });
    await f.completion.failRunSetup(f.setup(rpc400));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "setup_failed" });
  });

  it("classifies ephemeral_execution_configuration_required 422 as non-retryable permanent missing_access", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(unprocessable(
      "Volume-free servers require native Paperclip Runner execution with remote workspace storage.",
      { code: "ephemeral_execution_configuration_required" },
    )));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "ephemeral_execution_configuration_required" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies codex_auth_required 422 in failRun as non-retryable missing_access instead of adapter_failed", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const err = unprocessable(
      "The selected AI connection does not provide Codex credentials (auth.json is missing). Connect an OpenAI or Codex account, then retry.",
      { code: "codex_auth_required" },
    );
    await f.completion.failRun(f.failure(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "codex_auth_required" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies runner_remote_artifact_platform_mismatch as a permanent terminal failure instead of retryable native_session_interrupted", () => {
    const err = new Error(
      "runner_remote_artifact_platform_mismatch: configure PAPERCLIP_RUNNER_REMOTE_BINARY_PATH for the remote OS and architecture",
    );
    const sourceCode = nativeSessionFailureSourceCode(err);
    expect(sourceCode).toBe("runner_remote_artifact_platform_mismatch");
    expect(nativeSessionFailureDisposition(1, new Date(), sourceCode)).toEqual({
      phase: "terminal_failure",
      failureCode: "runner_remote_artifact_platform_mismatch",
      nextAttemptAt: null,
    });
    expect(continuesAutomatically({
      status: "failed",
      errorCode: sourceCode,
      error: err.message,
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    })).toBe(false);
    expect(agentRunFailureCause({ errorCode: sourceCode, providerFailureCategory: null })).toBe("missing_access");
  });

  it("classifies runner_remote_codex_artifact_unavailable as a permanent terminal failure with missing_access cause", () => {
    const err = new Error(
      "runner_remote_codex_artifact_unavailable: install codex in the sandbox image or configure PAPERCLIP_RUNNER_REMOTE_CODEX_NPM_SPEC",
    );
    const sourceCode = nativeSessionFailureSourceCode(err);
    expect(sourceCode).toBe("runner_remote_codex_artifact_unavailable");
    expect(nativeSessionFailureDisposition(1, new Date(), sourceCode)).toEqual({
      phase: "terminal_failure",
      failureCode: "runner_remote_codex_artifact_unavailable",
      nextAttemptAt: null,
    });
    expect(continuesAutomatically({
      status: "failed",
      errorCode: sourceCode,
      error: err.message,
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    })).toBe(false);
    expect(agentRunFailureCause({ errorCode: sourceCode, providerFailureCategory: null })).toBe("missing_access");
  });

  it.each([
    "runner_remote_artifact_verification_failed",
    "runner_remote_artifact_verification_failed: build metadata check failed (exitCode=126; timedOut=false; stderr=Exec format error)",
  ])("classifies %s as a permanent terminal failure instead of retryable native_session_interrupted", (message) => {
    const err = new Error(message);
    const sourceCode = nativeSessionFailureSourceCode(err);
    expect(sourceCode).toBe("runner_remote_artifact_verification_failed");
    expect(nativeSessionFailureDisposition(1, new Date(), sourceCode)).toEqual({
      phase: "terminal_failure",
      failureCode: "runner_remote_artifact_verification_failed",
      nextAttemptAt: null,
    });
    expect(continuesAutomatically({
      status: "failed",
      errorCode: sourceCode,
      error: err.message,
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    })).toBe(false);
    expect(agentRunFailureCause({ errorCode: sourceCode, providerFailureCategory: null })).toBe("platform_error");
  });

  it.each([
    "runner_remote_artifact_verification_timed_out: build metadata check timed out (exitCode=null; timedOut=true)",
    "runner_remote_artifact_verification_failed: build metadata check failed (exitCode=null; timedOut=true)",
  ])("keeps remote artifact verification timeouts retryable (%s)", (message) => {
    const sourceCode = nativeSessionFailureSourceCode(new Error(message));
    expect(sourceCode).toBe("native_session_interrupted");
    expect(nativeSessionFailureDisposition(1, new Date(), sourceCode)).toMatchObject({
      phase: "retryable_failure",
      failureCode: "native_session_interrupted",
    });
  });

  it("classifies pre-claim staged attachment refusals in failRun as runner_harness_state_mismatch and settles the matching recovery claim", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Staged attachment restart refusal",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue!.id, nativePhase: "observed" }).where(eq(heartbeatRuns.id, f.run.id));
    const claim = {
      kind: "reattach_remote_runner" as const,
      runId: f.run.id,
      leaseOwner: `restart-recovery:${randomUUID()}`,
      controllerGeneration: 2,
      providerAttempt: 1,
      restartKind: "hard" as const,
      recoveryRequestId: null,
      remote: { providerLeaseId: "old-sandbox-lease", remoteCwd: "/workspace" },
    };
    await db.insert(nativeRunFinalizations).values({
      runId: f.run.id,
      companyId: f.run.companyId,
      issueId: issue!.id,
      phase: "observed",
      attempt: claim.providerAttempt,
      leaseOwner: claim.leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
      controllerGeneration: claim.controllerGeneration,
      recoveryState: "awaiting_runner_reattach",
      nextAttemptAt: new Date(Date.now() + 30_000),
      controlDeadlineAt: new Date(Date.now() + 60_000),
    });
    await f.completion.failRun({
      ...f.failure(nativeStagedAttachmentRefusal({ check: "restart_proof", refusedBy: ["sandbox_replaced"] })),
      issueId: issue!.id,
      nativeRestartRecovery: claim,
    });
    expect(await read(f.run.id)).toMatchObject({
      status: "failed",
      errorCode: "runner_harness_state_mismatch",
      nativePhase: "terminal_failure",
      executionControlDeadlineAt: null,
    });
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator).toMatchObject({
      phase: "terminal_failure",
      failureCode: "runner_harness_state_mismatch",
      recoveryState: "blocked",
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      controlDeadlineAt: null,
      failureDetail: {
        originalFailureCode: "runner_harness_state_mismatch",
        recoverable: false,
        stagedAttachment: { check: "restart_proof", refusedBy: ["sandbox_replaced"] },
        nextAction: expect.stringContaining("staged Runner attachment"),
      },
    });
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue!.id));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      status: "active",
      kind: "active_run_watchdog",
      ownerType: "board",
      ownerAgentId: null,
      returnOwnerAgentId: f.agent.id,
      cause: "runner_harness_state_mismatch",
      wakePolicy: null,
      nextAction: expect.stringContaining("staged Runner attachment"),
      evidence: {
        runId: f.run.id,
        coordinatorAttempt: claim.providerAttempt,
        sourceFailureCode: "runner_harness_state_mismatch",
        stagedAttachment: { check: "restart_proof", refusedBy: ["sandbox_replaced"] },
      },
    });
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }),
    );
  });

  it("settles an unclaimed retryable_failure coordinator on staged attachment refusal without stealing another lease", async () => {
    const unclaimed = await fixture({ runtimeMode: "native" }, `UNC${randomUUID().slice(0, 6)}`);
    const [unclaimedIssue] = await db.insert(issues).values({ companyId: unclaimed.run.companyId, title: "Unclaimed retryable refusal" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: unclaimedIssue!.id, nativePhase: "retryable_failure" }).where(eq(heartbeatRuns.id, unclaimed.run.id));
    await db.insert(nativeRunFinalizations).values({
      runId: unclaimed.run.id,
      companyId: unclaimed.run.companyId,
      issueId: unclaimedIssue!.id,
      phase: "retryable_failure",
      attempt: 1,
      leaseOwner: null,
      nextAttemptAt: new Date(Date.now() + 30_000),
      recoveryState: "resuming_session",
    });
    await unclaimed.completion.failRun({
      ...unclaimed.failure(nativeStagedAttachmentRefusal({ check: "remote_runner_state", refusedBy: ["warm_transition_unproven"] })),
      issueId: unclaimedIssue!.id,
    });
    const [settled] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, unclaimed.run.id));
    expect(settled).toMatchObject({
      phase: "terminal_failure",
      failureCode: "runner_harness_state_mismatch",
      recoveryState: "blocked",
      leaseOwner: null,
      nextAttemptAt: null,
    });

    const otherOwned = await fixture({ runtimeMode: "native" }, `OWN${randomUUID().slice(0, 6)}`);
    const [ownedIssue] = await db.insert(issues).values({ companyId: otherOwned.run.companyId, title: "Other owner held" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: ownedIssue!.id, nativePhase: "observed" }).where(eq(heartbeatRuns.id, otherOwned.run.id));
    const otherLeaseOwner = `other-owner:${randomUUID()}`;
    await db.insert(nativeRunFinalizations).values({
      runId: otherOwned.run.id,
      companyId: otherOwned.run.companyId,
      issueId: ownedIssue!.id,
      phase: "observed",
      attempt: 1,
      leaseOwner: otherLeaseOwner,
      leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
      controllerGeneration: 3,
      recoveryState: "awaiting_runner_reattach",
    });
    await otherOwned.completion.failRun({
      ...otherOwned.failure(nativeStagedAttachmentRefusal({ check: "restart_proof", refusedBy: ["sandbox_replaced"] })),
      issueId: ownedIssue!.id,
    });
    const [untouched] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, otherOwned.run.id));
    expect(untouched).toMatchObject({
      phase: "observed",
      leaseOwner: otherLeaseOwner,
      failureCode: null,
    });
  });

  it("routes pre-turn native plugin storage_pending failures through bounded workspace_storage_pending retry", async () => {
    const f = await fixture({ runtimeMode: "native" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const pluginError = Object.assign(
      new Error("Project storage is still being prepared; retry the same workspace shortly"),
      {
        data: workspaceOperationErrorData(new PluginWorkspaceOperationError("storage_pending")),
        pluginTaskError: {
          operation: "prepare" as const,
          rpcErrorCode: "worker_error" as const,
          workspaceFailureReason: "storage_pending" as const,
        },
      },
    );
    expect(nativeSessionFailureSourceCode(pluginError)).toBe("workspace_storage_pending");
    await f.completion.failRun(f.failure(pluginError));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "workspace_storage_pending",
      error: "Project storage is still being prepared; retry the same workspace shortly",
      resultJson: {
        pluginTaskError: {
          operation: "prepare",
          rpcErrorCode: "worker_error",
          workspaceFailureReason: "storage_pending",
        },
        workspaceProviderFailure: {
          kind: "provider",
          reason: "storage_pending",
          retryable: true,
        },
      },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("routes pre-turn native plugin runtime_updating failures through WORKSPACE_RUNTIME_UPDATING_RETRY", async () => {
    const f = await fixture({ runtimeMode: "native" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const pluginError = Object.assign(
      new Error("The selected runtime is updating; retry the same workspace after the update"),
      {
        data: workspaceOperationErrorData(new PluginWorkspaceOperationError("runtime_updating")),
        pluginTaskError: {
          operation: "prepare" as const,
          rpcErrorCode: "worker_error" as const,
          workspaceFailureReason: "runtime_updating" as const,
        },
      },
    );
    expect(nativeSessionFailureSourceCode(pluginError)).toBe("workspace_runtime_updating");
    await f.completion.failRun(f.failure(pluginError));
    expect(await read(f.run.id)).toMatchObject({
      status: "failed",
      errorCode: "workspace_runtime_updating",
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      f.agent,
      WORKSPACE_RUNTIME_UPDATING_RETRY,
    );
  });

  it.each([
    ["an unavailable Runner identity", new Error("Runner identity unavailable")],
    ["an unreachable execution host", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })],
    ["another 422", unprocessable("Select a saved AI account", { code: "ai_connection_busy" })],
  ])("does not report %s as a project authentication conflict", async (_name, error) => {
    const f = await fixture();
    const classified = classifyManagedProjectAuthFailure(error, f.agent.id);
    expect(classified).toBe(error);
    await f.completion.failRunSetup(f.setup(classified));
    const failed = await read(f.run.id);
    expect(failed.errorCode).not.toBe("configuration_incomplete");
    expect(failed.resultJson).not.toHaveProperty("configurationIncomplete");
  });

  it("routes a lease acquisition refused by a stopped provider worker through bounded bootstrap recovery", async () => {
    const f = await fixture();
    const refusal = new PluginWorkerUnavailableError({ pluginId: "plugin-1", workerStatus: null,
      message: 'Sandbox provider "daytona" is installed via plugin "paperclip.daytona-sandbox-provider", but its worker is not running.' });
    const wrapped = new EnvironmentRunError("lease_acquire_failed",
      `Failed to acquire lease for environment "Paperclip Sandbox" (sandbox): ${refusal.message}`, { cause: refusal });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(wrapped));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "plugin_worker_unavailable",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it.each(["fresh", "started"] as const)("routes a %s plugin task cleanup-pending lease failure through bounded bootstrap recovery only before dispatch", async scenario => {
    const f = await fixture();
    const cleanupErr = new PluginRunnerTaskCleanupPendingError({
      message: "Plugin Runner termination is unconfirmed; the saved lease requires cleanup",
      cleanupDiagnostic: { stage: "complete", terminationConfirmed: true, reason: "credential_writeback_failed" },
      pluginTaskError: { operation: "complete" },
    });
    const wrapped = new EnvironmentRunError("lease_acquire_failed",
      `Failed to acquire lease for environment "Paperclip Sandbox" (plugin): ${cleanupErr.message}`, { cause: cleanupErr });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(wrapped, scenario === "started"));
    expect(await read(f.run.id)).toMatchObject({
      status: "failed",
      errorCode: scenario === "fresh" ? "plugin_runner_task_cleanup_pending" : "setup_failed",
    });
    if (scenario === "fresh") {
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else {
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    }
  });

  it.each(["scheduled", "not_scheduled", "scheduler_failed", "interaction_scheduled"] as const)(
    "reports a plugin task cleanup-pending lease failure only after its retry decision: %s", async scenario => {
      const f = await fixture(scenario === "interaction_scheduled" ? { contextSnapshot: { interactionId: "interaction-1",
        interactionStatus: "answered", interactionKind: "ask_user_questions", mutation: "interaction", wakeReason: "issue_commented" } } : {});
      vi.mocked(reportRunFailure).mockClear();
      const scheduled = { outcome: "scheduled" } as never;
      if (scenario === "scheduler_failed") f.deps.scheduleBoundedRetryForRun.mockRejectedValueOnce(new Error("fixture scheduler failure"));
      else if (scenario === "interaction_scheduled") f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible.mockResolvedValueOnce(scheduled);
      else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(scenario === "not_scheduled"
        ? { outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null } : scheduled);
      const cleanupErr = new PluginRunnerTaskCleanupPendingError({
        message: "Plugin Runner termination is unconfirmed; the saved lease requires cleanup",
        cleanupDiagnostic: { reason: "release_cleanup_failed" },
      });
      const error = new EnvironmentRunError("lease_acquire_failed",
        `Failed to acquire lease for environment "Paperclip Sandbox" (plugin): ${cleanupErr.message}`, { cause: cleanupErr });
      await f.completion.failRunSetup(f.setup(error));
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({ status: "failed", errorCode: "plugin_runner_task_cleanup_pending",
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
      expect(failedPreparationOwnsBoundedRetry(failed)).toBe(scenario !== "interaction_scheduled");
      const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
      expect(write?.[3]).toMatchObject({ phase: "setup", pluginTaskCleanupRetry: "pending" });
      expect(reportRunFailure).toHaveBeenCalledOnce();
      expect(reportRunFailure).toHaveBeenCalledWith(db,
        expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "plugin_runner_task_cleanup_pending" }),
        expect.objectContaining({ phase: "setup", error,
          pluginTaskCleanupRetry: scenario === "scheduled" || scenario === "interaction_scheduled" ? "scheduled" : "not_scheduled" }));
    });

  it.each(["retried", "exhausted", "refused", "started", "in progress"] as const)("names a %s saved workspace restore failure and leaves recovery", async scenario => {
    const f = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Parent task", status: scenario === "in progress" ? "in_progress" : "blocked",
      assigneeAgentId: f.agent.id }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, f.run.id));
    const sandboxCause = scenario === "refused"
      ? "remote_workspace_operation_failed: operation=restore exit=1; remote_workspace_restore_failed: stage=inspect_root reason=occupied_root"
      : "remote_workspace_operation_failed: operation=restore exit=1; remote_workspace_restore_failed: stage=extract code=EIO exit=1";
    const error = new RemoteWorkspaceRestoreError("sandbox_restore", scenario !== "refused", new RemoteWorkspaceOperationError(sandboxCause));
    if (scenario === "retried") f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled" } as never);
    else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "retry_exhausted", attempt: 3, maxAttempts: 2 } as never);
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    // The run names the restore step and the sandbox step instead of a bare exit status.
    expect(failed.error).toBe(`remote_workspace_restore_failed: step=sandbox_restore; ${sandboxCause}`);
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue.id));
    if (scenario === "started") {
      expect(failed.errorCode).toBe("setup_failed");
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      // Started work keeps its existing reconciliation path.
      expect(actions.filter(action => action.cause === "remote_workspace_restore_failed")).toHaveLength(0);
      return;
    }
    expect(failed).toMatchObject({ status: "failed", errorCode: "remote_workspace_restore_failed" });
    expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      remoteWorkspaceRestore: { step: "sandbox_restore", retryable: scenario !== "refused" } });
    if (scenario === "refused") expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    else expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    // Stranded-work recovery owns scanned statuses; a retry owns the next step.
    if (scenario === "retried" || scenario === "in progress") { expect(actions).toHaveLength(0); return; }
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ status: "active", ownerType: "board", cause: "remote_workspace_restore_failed",
      kind: "stranded_assigned_issue", returnOwnerAgentId: f.agent.id });
    expect(actions[0]!.evidence).toMatchObject({ runId: f.run.id, restoreFailure: failed.error });
    expect(actions[0]!.nextAction).toContain("The saved version was kept");
  });

  it("keeps an active recovery action that another writer created for the task", async () => {
    const f = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Parent task", status: "blocked",
      assigneeAgentId: f.agent.id }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, f.run.id));
    const [existing] = await db.insert(issueRecoveryActions).values({ companyId: f.run.companyId, sourceIssueId: issue.id,
      kind: "active_run_watchdog", status: "active", ownerType: "board", cause: "other_failure", fingerprint: "other",
      evidence: { runId: "other-run" }, nextAction: "Handle the other failure.", attemptCount: 1 }).returning();
    const error = new RemoteWorkspaceRestoreError("sandbox_restore", false, new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=restore exit=1; remote_workspace_restore_failed: stage=inspect_root reason=occupied_root"));
    await f.completion.failRunSetup(f.setup(error));
    expect((await read(f.run.id)).errorCode).toBe("remote_workspace_restore_failed");
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue.id));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ id: existing.id, cause: "other_failure", fingerprint: "other", nextAction: "Handle the other failure.",
      attemptCount: 1, evidence: { runId: "other-run" } });
  });

  it.each([
    {
      label: "HTTP 502 JsonRpcCallError",
      cause: () => new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "Request failed with status code 502" }),
      expectedCategory: "overloaded",
      expectedHttpStatus: 502,
    },
    {
      label: "PLUGIN_RPC_ERROR_CODES.TIMEOUT JsonRpcCallError",
      cause: () => new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: 'RPC call "environmentSyncIn" timed out after 300000ms' }),
      expectedCategory: "timeout",
      expectedHttpStatus: undefined,
    },
  ] as const)("classifies retryable RemoteWorkspaceRestoreError wrapping $label as environment_provider_unavailable and defers Sentry reporting", async ({ cause, expectedCategory, expectedHttpStatus }) => {
    const f = await fixture();
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Restore outage task",
      status: "blocked",
      assigneeAgentId: f.agent.id,
    }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, f.run.id));
    vi.mocked(reportRunFailure).mockClear();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled" } as never);
    const error = new RemoteWorkspaceRestoreError("sandbox_restore", true, cause());

    await f.completion.failRunSetup(f.setup(error));

    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "environment_provider_unavailable",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        remoteWorkspaceRestore: { step: "sandbox_restore", retryable: true },
        providerFailure: {
          phase: "startup",
          category: expectedCategory,
          retryability: "transient",
          ...(expectedHttpStatus !== undefined ? { httpStatus: expectedHttpStatus } : {}),
        },
      },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(f.agent.id, "failed", expect.any(String), expect.objectContaining({ keepIdleOnFailure: true }));
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue.id))).toHaveLength(0);
    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).toMatchObject({ phase: "setup", environmentProviderRetry: "pending" });
    expect(reportRunFailure).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "environment_provider_unavailable" }),
      expect.objectContaining({ phase: "setup", error, environmentProviderRetry: "scheduled" }),
    );
  });

  it("keeps non-retryable RemoteWorkspaceRestoreError wrapping HTTP 502 JsonRpcCallError as remote_workspace_restore_failed without auto-retry", async () => {
    const f = await fixture();
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Dirty restore refusal",
      status: "blocked",
      assigneeAgentId: f.agent.id,
    }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, f.run.id));
    const rpc502 = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "Request failed with status code 502" });
    const error = new RemoteWorkspaceRestoreError("sandbox_restore", false, rpc502);

    await f.completion.failRunSetup(f.setup(error));

    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "remote_workspace_restore_failed",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        remoteWorkspaceRestore: { step: "sandbox_restore", retryable: false },
      },
    });
    expect(failed.resultJson).not.toHaveProperty("providerFailure");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).not.toHaveProperty("environmentProviderRetry");
    expect(write?.[3]).not.toHaveProperty("remoteWorkspaceRestoreRetry");
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue.id));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ cause: "remote_workspace_restore_failed" });
  });

  it.each(["scheduled", "not_scheduled"] as const)("defers Sentry reporting for a retryable non-RPC RemoteWorkspaceRestoreError until retry is %s", async scenario => {
    const f = await fixture();
    vi.mocked(reportRunFailure).mockClear();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(
      scenario === "scheduled"
        ? ({ outcome: "scheduled" } as never)
        : ({ outcome: "retry_exhausted", attempt: 3, maxAttempts: 2 } as never),
    );
    const error = new RemoteWorkspaceRestoreError(
      "sandbox_restore",
      true,
      new RemoteWorkspaceOperationError("remote_workspace_operation_failed: operation=restore exit=1; remote_workspace_restore_failed: stage=extract code=EIO exit=1"),
    );

    await f.completion.failRunSetup(f.setup(error));

    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).toMatchObject({ phase: "setup", remoteWorkspaceRestoreRetry: "pending" });
    expect(reportRunFailure).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "remote_workspace_restore_failed" }),
      expect.objectContaining({ phase: "setup", error, remoteWorkspaceRestoreRetry: scenario }),
    );
  });

  it("records a lease lost before dispatch as a retryable host stop, not an opaque setup failure", async () => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_rejected"));
    await f.completion.failRunSetup(f.setup(f.controller.signal.reason));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "controller_lease_lost", resultJson: {
      cancellation: { source: "controller_lease", expected: false, reason: "Legacy controller lease lost (renewal_rejected)" },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledOnce();
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(f.agent.id, "failed", expect.any(String), expect.objectContaining({ keepIdleOnFailure: true }));
  });

  it("attributes a lease loss even when a setup step throws its own abort error", async () => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_deadline"));
    await f.completion.failRunSetup(f.setup(new Error("environment acquisition aborted")));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "controller_lease_lost",
      resultJson: { cancellation: { source: "controller_lease", reason: "Legacy controller lease lost (renewal_deadline)" } } });
  });

  it.each([
    { name: "a rejected AI selection keeps its owner action", selectionFailure: "ai_connection_credential_not_shared", errorCode: "configuration_incomplete" },
    { name: "an unclassified AI preparation error stays a retryable lease loss", selectionFailure: undefined, errorCode: "controller_lease_lost" },
  ] as const)("records a lease lost during AI selection: $name", async ({ selectionFailure, errorCode }) => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_deadline",
      { sinceRenewalMs: 37_725, renewalPendingMs: 29_418, deadlineLateMs: 52, renewalCount: 2 }));
    await f.completion.failRunSetup(f.setup(new ConfigurationIncompleteFailure("This credential is not shared with the responsible user", {
      configurationIncomplete: { reason: "ai_connection_unavailable", ...(selectionFailure ? { selectionFailure } : {}) } })));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode,
      error: "This credential is not shared with the responsible user", resultJson: {
        configurationIncomplete: { reason: "ai_connection_unavailable" },
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        controllerLeaseLoss: { cause: "renewal_deadline", renewalPendingMs: 29_418, renewalCount: 2 },
        cancellation: { source: "controller_lease", reason: "Legacy controller lease lost (renewal_deadline)" } } });
  });

  it("does not make a lease loss retryable once provider work has started", async () => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_error"));
    await f.completion.failRunSetup(f.setup(new Error("usage capture write failed"), true));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "setup_failed",
      resultJson: { cancellation: { source: "controller_lease", reason: "Legacy controller lease lost (renewal_error)" } } });
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(f.agent.id, "failed", expect.any(String), expect.objectContaining({ keepIdleOnFailure: false }));
  });

  it("leaves a winning terminal outcome and agent state untouched after a late setup error", async () => {
    const f = await fixture({ status: "succeeded", resultJson: { winner: "completion" } });
    await f.completion.failRunSetup(f.setup(new Error("late setup error")));
    expect(await read(f.run.id)).toMatchObject({ status: "succeeded", resultJson: { winner: "completion" } });
    expect(f.deps.setWakeupStatus).not.toHaveBeenCalled();
    expect(f.deps.releaseIssueExecutionAndPromote).not.toHaveBeenCalled();
    expect(f.deps.finalizeAgentStatus).not.toHaveBeenCalled();
  });

  it("routes hermes_gateway shutdown interruptions through failed transient retry while keeping deliberate cancels cancelled", async () => {
    const { mapFinalResultForTest } = await import("@paperclipai/hermes-paperclip-adapter/gateway/server");

    const fShutdown = await fixture({}, `HG${randomUUID().slice(0, 6)}`);
    const [hermesAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
      .where(eq(agents.id, fShutdown.agent.id)).returning();
    const shutdownResult = mapFinalResultForTest({
      terminal: {
        runId: "hermes-shutdown-1",
        status: "cancelled",
        payload: { status: "cancelled", error: "Gateway shutdown interrupted the run." },
      },
      outputChunks: [],
      sessionKey: "session-shutdown",
      strategy: "issue",
    });
    await fShutdown.completion.completeRun({
      ...fShutdown.input,
      agent: hermesAgent!,
      adapterResult: shutdownResult,
    });
    expect(await read(fShutdown.run.id)).toMatchObject({
      status: "failed",
      errorCode: "hermes_gateway_run_failed",
      resultJson: {
        status: "interrupted",
        gateway_status: "cancelled",
        errorFamily: "transient_upstream",
        conversationContinuation: "continue_conversation_v1",
      },
    });
    expect(fShutdown.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: fShutdown.run.id, status: "failed" }),
      hermesAgent,
    );

    const fCancel = await fixture({}, `HC${randomUUID().slice(0, 6)}`);
    const [hermesCancelAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
      .where(eq(agents.id, fCancel.agent.id)).returning();
    const cancelResult = mapFinalResultForTest({
      terminal: {
        runId: "hermes-cancel-1",
        status: "cancelled",
        payload: { status: "cancelled", error: "Stopped by operator." },
      },
      outputChunks: [],
      sessionKey: "session-cancel",
      strategy: "issue",
    });
    await fCancel.completion.completeRun({
      ...fCancel.input,
      agent: hermesCancelAgent!,
      adapterResult: cancelResult,
    });
    expect(await read(fCancel.run.id)).toMatchObject({
      status: "cancelled",
      resultJson: { status: "cancelled" },
    });
    expect(fCancel.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const { hasConversationContinuationPolicy } = await import("../conversation-continuation.js");
    const { legacyExecutionNeedsReconciliation } = await import("../legacy-execution-recovery.js");

    const fUnconfirmedTimeout = await fixture({}, `HU${randomUUID().slice(0, 6)}`);
    const [hermesUnconfirmedAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
      .where(eq(agents.id, fUnconfirmedTimeout.agent.id)).returning();
    await fUnconfirmedTimeout.completion.completeRun({
      ...fUnconfirmedTimeout.input,
      agent: hermesUnconfirmedAgent!,
      adapterResult: {
        exitCode: 1,
        signal: null,
        timedOut: true,
        errorCode: "hermes_gateway_timeout",
        errorMessage: "Hermes gateway run timed out after 300s.",
        provider: "hermes_gateway",
        resultJson: { run_id: "hermes-timeout-unconfirmed", status: "timeout" },
      },
    });
    const unconfirmedPersisted = await read(fUnconfirmedTimeout.run.id);
    expect(unconfirmedPersisted?.status).toBe("timed_out");
    expect(hasConversationContinuationPolicy(unconfirmedPersisted?.resultJson)).toBe(false);
    expect(legacyExecutionNeedsReconciliation(unconfirmedPersisted!)).toBe(true);

    const fConfirmedTimeout = await fixture({}, `HT${randomUUID().slice(0, 6)}`);
    const [hermesConfirmedAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
      .where(eq(agents.id, fConfirmedTimeout.agent.id)).returning();
    await fConfirmedTimeout.completion.completeRun({
      ...fConfirmedTimeout.input,
      agent: hermesConfirmedAgent!,
      adapterResult: {
        exitCode: 1,
        signal: null,
        timedOut: true,
        errorCode: "hermes_gateway_timeout",
        errorMessage: "Hermes gateway run timed out after 300s.",
        provider: "hermes_gateway",
        resultJson: { run_id: "hermes-timeout-confirmed", status: "cancelled" },
      },
    });
    const confirmedPersisted = await read(fConfirmedTimeout.run.id);
    expect(confirmedPersisted?.status).toBe("timed_out");
    expect(hasConversationContinuationPolicy(confirmedPersisted?.resultJson)).toBe(true);
    expect(legacyExecutionNeedsReconciliation(confirmedPersisted!)).toBe(false);

    // Ambiguous outbound POST /v1/runs HTTP 429/5xx responses do not prove non-dispatch
    // (a proxy or redirect may have created the remote run), so they fail closed without
    // stamping conversationContinuation and keep legacyExecutionNeedsReconciliation true.
    for (const [tag, errorCode, reason] of [
      ["H4", "hermes_gateway_rate_limited", "rate_limited"],
      ["H5", "hermes_gateway_upstream_error", "remote_unavailable"],
    ] as const) {
      const fCreateErr = await fixture({}, `${tag}${randomUUID().slice(0, 6)}`);
      const [hermesCreateAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
        .where(eq(agents.id, fCreateErr.agent.id)).returning();
      const unreachable = () => { throw new Error("retry scheduling passed the reconciliation gate"); };
      const realRetries = createHeartbeatRetries(db, {
        getAgent: unreachable, getRun: unreachable, resolveSessionBeforeForWakeup: unreachable,
        resolveResponsibleUserIdForRunContext: unreachable, getAgentInvokability: unreachable,
        appendRunEvent: unreachable, escalatePlanApprovalResumeFailureNeedsAttention: unreachable,
        recordPlanApprovalResumeFailureRetry: unreachable, setRunStatusIfRunning: unreachable,
        setWakeupStatus: unreachable, releaseIssueExecutionAndPromote: unreachable, finalizeAgentStatus: unreachable,
        getWorktreeExecutionCutoff: unreachable, applyRunDispatchPostCommitEffects: unreachable,
        runDispatch: { nextScheduledRetryAt: unreachable, evaluateScheduledRetryGate: unreachable,
          promoteDueScheduledRetries: unreachable, promoteScheduledRetry: unreachable },
      });
      fCreateErr.deps.scheduleBoundedRetryForRun.mockImplementation((run, agent, opts) =>
        realRetries.scheduleBoundedRetryForRun(run, agent, opts));
      await fCreateErr.completion.completeRun({
        ...fCreateErr.input,
        agent: hermesCreateAgent!,
        adapterResult: {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorCode,
          errorFamily: "transient_upstream",
          errorMessage: `Hermes gateway ${reason}`,
          provider: "hermes_gateway",
          resultJson: {
            connectionFailure: {
              schemaVersion: 1,
              provider: "hermes_gateway",
              operation: "create_run",
              reason,
            },
          },
        },
      });
      const createErrPersisted = await read(fCreateErr.run.id);
      expect(createErrPersisted?.status).toBe("failed");
      expect(hasConversationContinuationPolicy(createErrPersisted?.resultJson)).toBe(false);
      expect(legacyExecutionNeedsReconciliation(createErrPersisted!)).toBe(true);
      const retryOutcomes = await Promise.all(
        fCreateErr.deps.scheduleBoundedRetryForRun.mock.results.map(result => result.value),
      );
      expect(retryOutcomes).toEqual(retryOutcomes.map(() => expect.objectContaining({
        outcome: "not_scheduled", errorCode: "legacy_execution_requires_reconciliation",
      })));
      expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.retryOfRunId, fCreateErr.run.id))).toEqual([]);
    }
  });

  it("settles a governance pause stop as cancelled without an aborted signal and preserves budget-resume continuation", async () => {
    const f = await fixture({}, `BP${randomUUID().slice(0, 6)}`);
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Paused during plugin prepare",
      status: "in_progress",
      assigneeAgentId: f.agent.id,
    }).returning();
    await db.update(heartbeatRuns).set({
      issueId: issue.id,
      contextSnapshot: { issueId: issue.id },
      resultJson: {
        cancellation: {
          reason: "Agent lifecycle stop requested",
          source: "control_plane",
          expected: true,
          initiator: { type: "system" },
          recordedAt: new Date().toISOString(),
        },
        pauseStop: {
          holds: ["company_paused"],
          companyPauseReason: "budget",
        },
      },
    }).where(eq(heartbeatRuns.id, f.run.id));
    const pausedRun = (await read(f.run.id))!;
    expect(f.controller.signal.aborted).toBe(false);

    await f.completion.failRun({
      ...f.failure(new Error("Plugin Runner operation failed; reconcile the saved task")),
      run: pausedRun,
      issueId: issue.id,
    });

    const persisted = await read(f.run.id);
    expect(persisted?.status).toBe("cancelled");
    expect(persisted?.errorCode).toBe("cancelled");
    expect(persisted?.resultJson).toMatchObject({
      pauseStop: { holds: ["company_paused"], companyPauseReason: "budget" },
      cancellation: { reason: "Agent lifecycle stop requested", expected: true },
    });

    const [policy] = await db.insert(budgetPolicies).values({
      companyId: f.run.companyId,
      scopeType: "company",
      scopeId: f.run.companyId,
      windowKind: "calendar_month_utc",
      amount: 1,
      hardStopEnabled: true,
      isActive: true,
    }).returning();
    const [incident] = await db.insert(budgetIncidents).values({
      companyId: f.run.companyId,
      policyId: policy!.id,
      scopeType: "company",
      scopeId: f.run.companyId,
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      windowStart: new Date(Date.now() - 86_400_000),
      windowEnd: new Date(Date.now() + 86_400_000),
      thresholdType: "hard",
      amountLimit: 1,
      amountObserved: 0,
      createdAt: new Date(Date.now() - 60_000),
    }).returning();

    await markBudgetCancelledWorkForResume(db, {
      companyId: f.run.companyId,
      scopeType: "company",
      scopeId: f.run.companyId,
      incidentId: incident!.id,
      incidentOpenedAt: incident!.createdAt,
      actorUserId: "local-board",
      actorSource: "local_implicit",
    });
    await deliverBudgetResumeContinuations(db);

    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, f.run.companyId),
      eq(agentWakeupRequests.reason, "task_retry"),
    ));
    expect(wakes.some(wake => wake.payload?.issueId === issue.id)).toBe(true);
  });

  it.each(["environment_driver", "plugin_task"] as const)(
    "stamps native_remote_recovery_lease_mismatch instead of generic setup_failed on %s mismatch",
    async (field) => {
      const f = await fixture();
      await f.completion.failRunSetup(
        f.setup(new Error(`native_remote_recovery_lease_mismatch: stage=environment_acquire field=${field}`)),
      );
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: "native_remote_recovery_lease_mismatch",
      });
      expect(failed?.error).toContain(`native_remote_recovery_lease_mismatch: stage=environment_acquire field=${field}`);
    },
  );

  it.each([
    {
      label: "wrapped private project access denial",
      buildError: (projectId: string) =>
        new Error("Inherited workspace could not be restored", {
          cause: new ProjectAccessDeniedError(projectId, "Project is private and the actor is not an access member.", "private_project"),
        }),
      expectedCode: "project_access_denied",
      expectedResult: (projectId: string) => ({ projectAccessDenied: { projectId, reason: "private_project" } }),
    },
    {
      label: "wrapped 422 github_auth_required",
      buildError: () =>
        new Error("Inherited workspace could not be restored", {
          cause: unprocessable("Repository visibility is unavailable; retry discovery or refresh the GitHub repository selection before provisioning.", { code: "github_auth_required" }),
        }),
      expectedCode: "github_auth_required",
      expectedResult: () => ({}),
    },
    {
      label: "wrapped 422 github_repo_not_accessible",
      buildError: () =>
        new Error("Inherited workspace could not be restored", {
          cause: unprocessable("Repository visibility is unavailable; retry discovery or refresh the GitHub repository selection before provisioning.", { code: "github_repo_not_accessible" }),
        }),
      expectedCode: "github_repo_not_accessible",
      expectedResult: () => ({}),
    },
    {
      label: "409 coded task_workspace_binding_unavailable",
      buildError: () => conflict("Workspace storage is retired or awaiting cleanup", { code: "task_workspace_binding_unavailable" }),
      expectedCode: "task_workspace_binding_unavailable",
      expectedResult: () => ({}),
    },
    {
      label: "wrapped ConfigurationIncompleteFailure",
      buildError: (projectId: string) =>
        new Error("Inherited workspace could not be restored", {
          cause: new ConfigurationIncompleteFailure("Configure workspace storage", {
            configurationIncomplete: { reason: "project_storage_environment_incompatible", projectId },
          }),
        }),
      expectedCode: "configuration_incomplete",
      expectedResult: (projectId: string) => ({ configurationIncomplete: { reason: "project_storage_environment_incompatible", projectId } }),
    },
    {
      label: "wrapped GitConnectionFailureError",
      buildError: () =>
        new Error("Inherited workspace could not be restored", {
          cause: new GitConnectionFailureError(
            "Failed to prepare managed checkout: Authentication failed. No GitHub credential is configured.",
            { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
          ),
        }),
      expectedCode: "github_auth_required",
      expectedResult: () => ({ connectionFailure: { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" } }),
    },
  ])("classifies $label without setup_failed loops", async ({ label, buildError, expectedCode, expectedResult }) => {
    const projectId = randomUUID();
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(buildError(projectId)));
    const failed = await read(f.run.id);
    expect(failed, label).toMatchObject({
      status: "failed",
      errorCode: expectedCode,
      resultJson: expectedResult(projectId),
    });
    expect(continuesAutomatically(failed!), `${label}: continuesAutomatically`).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const [sqlRow] = await db
      .select({
        continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
        setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, f.run.id));
    expect(sqlRow, `${label}: sql`).toEqual({ continues: false, setupBeforeWork: false });
  });

  it("excludes persisted setup_failed rows with non-retryable workspaceProviderFailure or git auth failure in SQL and TS continuation checks", async () => {
    const f1 = await fixture({}, "CMP1");
    const err1 = new WorkspaceProviderFailureError({
      kind: "provider",
      reason: "binding_mismatch",
      retryable: false,
      message: "Saved workspace storage no longer matches this workspace; retrying the same workspace will not help",
    });
    await f1.completion.failRunSetup(f1.setup(err1));
    const failed1 = await read(f1.run.id);
    expect(failed1?.resultJson).toMatchObject({
      workspaceProviderFailure: { kind: "provider", reason: "binding_mismatch", retryable: false },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(continuesAutomatically(failed1!)).toBe(false);

    const f2 = await fixture({}, "CMP2");
    await db.update(heartbeatRuns).set({
      status: "failed",
      errorCode: "setup_failed",
      error: "Project storage access is unavailable or out of date; reconcile the project's storage before retrying",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "storage_grant_unavailable", retryable: false },
      },
    }).where(eq(heartbeatRuns.id, f2.run.id));
    const failed2 = await read(f2.run.id);
    expect(continuesAutomatically(failed2!)).toBe(false);

    const f3 = await fixture({}, "CMP3");
    await db.update(heartbeatRuns).set({
      status: "failed",
      errorCode: "setup_failed",
      error: "No GitHub credential is configured",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        connectionFailure: { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
      },
    }).where(eq(heartbeatRuns.id, f3.run.id));

    for (const runId of [f1.run.id, f2.run.id, f3.run.id]) {
      const [sqlRow] = await db
        .select({
          continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
          setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId));
      expect(sqlRow, `run ${runId}`).toEqual({ continues: false, setupBeforeWork: false });
    }
  });

  it("classifies wrapped 422 RepositoryCatalogUnavailableError from visibility discovery as bounded repository_catalog_unavailable with retryNotBefore", async () => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled" } as never);
    const retryAt = Date.parse("2026-12-20T00:15:00.000Z");
    const discoveryError = Object.assign(
      unprocessable("Repository visibility is unavailable; retry discovery or refresh the GitHub repository selection before provisioning."),
      { cause: new RepositoryCatalogUnavailableError(retryAt) },
    );
    const wrapped = new Error("Inherited workspace could not be restored", { cause: discoveryError });
    await f.completion.failRunSetup(f.setup(wrapped));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "repository_catalog_unavailable",
      resultJson: {
        errorFamily: "transient_upstream",
        retryNotBefore: new Date(retryAt).toISOString(),
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
    });
    expect(failedPreparationOwnsBoundedRetry(failed!)).toBe(true);
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it.each([
    {
      label: "WorkspaceValidationFailure wrapping GitConnectionFailureError",
      buildError: () => Object.assign(
        new WorkspaceValidationFailure("Configured project workspace is unavailable", {
          workspaceValidation: { reason: "git_worktree_base_materialization_failed" },
        }),
        {
          cause: new GitConnectionFailureError(
            "Failed to prepare managed checkout: Authentication failed.",
            { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
          ),
        },
      ),
      expectedCode: "github_auth_required",
    },
    {
      label: "WorkspaceValidationFailure wrapping RemoteWorkspaceOperationError git_auth_failed",
      buildError: () => Object.assign(
        new WorkspaceValidationFailure("Configured project workspace is unavailable", {
          workspaceValidation: { reason: "git_worktree_base_materialization_failed" },
        }),
        {
          cause: new RemoteWorkspaceOperationError(
            "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone git=auth_failed exit=128 program=git",
          ),
        },
      ),
      expectedCode: "github_auth_required",
    },
    {
      label: "WorkspaceValidationFailure wrapping 422 github_repo_not_accessible",
      buildError: () => Object.assign(
        new WorkspaceValidationFailure("Configured project workspace is unavailable", {
          workspaceValidation: { reason: "git_worktree_base_materialization_failed" },
        }),
        {
          cause: unprocessable("Repository visibility is unavailable", { code: "github_repo_not_accessible" }),
        },
      ),
      expectedCode: "github_repo_not_accessible",
    },
  ] as const)("prioritizes non-retryable preflight code over workspace_validation_failed for $label in setup and execution failure", async ({ label, buildError, expectedCode }) => {
    const fSetup = await fixture({}, "PRE1");
    await fSetup.completion.failRunSetup(fSetup.setup(buildError()));
    const failedSetup = await read(fSetup.run.id);
    expect(failedSetup, `${label} setup`).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect((failedSetup?.resultJson as Record<string, unknown> | null)?.workspaceValidation).toBeUndefined();
    expect(continuesAutomatically(failedSetup!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failedSetup!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(fSetup.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const fExec = await fixture({}, "PRE2");
    await fExec.completion.failRun(fExec.failure(buildError()));
    const failedExec = await read(fExec.run.id);
    expect(failedExec, `${label} exec`).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect((failedExec?.resultJson as Record<string, unknown> | null)?.workspaceValidation).toBeUndefined();
    expect(continuesAutomatically(failedExec!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failedExec!.errorCode, providerFailureCategory: null })).toBe("missing_access");
  });

  it("waits with runner_revision_wait when a restarted native run hits runner_revision_mismatch in failRunSetup", async () => {
    const f = await fixture({
      runtimeMode: "native",
      nativeSessionId: randomUUID(),
      runnerInstanceId: randomUUID(),
    });
    const mismatch = Object.assign(
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe" as const, rpcErrorCode: "worker_error" as const, errorCode: "runner_revision_mismatch" as const },
      },
    );
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: f.run,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 10,
      reusedExisting: false,
    });
    await f.completion.failRunSetup(f.setup(mismatch));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "runner_revision_mismatch",
      resultJson: expect.objectContaining({
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        pluginTaskError: { operation: "describe", rpcErrorCode: "worker_error", errorCode: "runner_revision_mismatch" },
      }),
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id, errorCode: "runner_revision_mismatch" }),
      f.agent,
      RUNNER_REVISION_MISMATCH_RETRY,
    );
  });

  it("classifies NativePredecessorRetirementUnprovenError in failRun as native_predecessor_retirement_unproven while preserving fresh-sandbox fallback", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Unretired predecessor on reused sandbox",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    const predecessorRunId = randomUUID();
    const err = new NativePredecessorRetirementUnprovenError(
      predecessorRunId,
      "sandbox-lease-1",
      new Error("Controller journal drain timed out"),
    );
    const fallback = {
      version: 1 as const,
      providerWorkStarted: false as const,
      predecessorRunId,
      replacedProviderLeaseIds: ["sandbox-lease-1"],
    };
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: f.run,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 5,
      reusedExisting: false,
    });
    await f.completion.failRun({
      ...f.failure(err),
      issueId: issue!.id,
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: fallback,
    });
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "native_predecessor_retirement_unproven",
      resultJson: expect.objectContaining({
        predecessorRetirementFallback: expect.objectContaining({
          version: 1,
          providerWorkStarted: false,
          predecessorRunId,
          replacedProviderLeaseIds: ["sandbox-lease-1"],
        }),
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      }),
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id, errorCode: "native_predecessor_retirement_unproven" }),
      f.agent,
      { retryReason: "interrupted_preparation" },
    );
    expect(agentRunFailureCause({ errorCode: failed.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failed)).toBe(true);

    const fMissed = await fixture({ runtimeMode: "native" }, "MIS2");
    await fMissed.completion.failRun({
      ...fMissed.failure(err),
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: null,
    });
    const missed = await read(fMissed.run.id);
    expect(missed).toMatchObject({
      status: "failed",
      errorCode: "native_predecessor_retirement_unproven",
    });
    expect(continuesAutomatically(missed)).toBe(false);
    expect(agentRunFailureCause({ errorCode: missed.errorCode, providerFailureCategory: null })).toBe("platform_error");
  });

  // PAPERCLIP-BACKEND-C0: an idle warm Runner on the reused sandbox exited, so
  // its predecessor session could not be retired. The fresh-sandbox retry owns
  // recovery; the report waits for that decision, as a Runner update wait does.
  it.each(["scheduled", "retry_exhausted", "not_scheduled", "scheduler_failed"] as const)(
    "reports an unretired predecessor only after its fresh-sandbox retry decision: %s", async scenario => {
      const f = await fixture({ runtimeMode: "native" });
      const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Unretired predecessor on reused sandbox",
        assigneeAgentId: f.agent.id, status: "in_progress" }).returning();
      const predecessorRunId = randomUUID();
      const err = new NativePredecessorRetirementUnprovenError(predecessorRunId, "sandbox-lease-1",
        new Error("runner_state_identity_mismatch: remote_warm_session_unproven",
          { cause: new Error("native_adopted_runner_exited: the verified runner exited while its durable authority was active") }));
      if (scenario === "scheduler_failed") f.deps.scheduleBoundedRetryForRun.mockRejectedValueOnce(new Error("fixture scheduler failure"));
      else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(scenario === "scheduled"
        ? { outcome: "scheduled", run: f.run, dueAt: new Date("2099-01-01T00:00:00.000Z"), attempt: 1, maxAttempts: 12, reusedExisting: false }
        : { outcome: scenario, reason: "Fixture scheduler boundary", issueId: null } as never);
      vi.mocked(reportRunFailure).mockClear();
      await f.completion.failRun({
        ...f.failure(err),
        issueId: issue!.id,
        legacyAdapterEntered: false,
        nativeDispatchMayHaveStarted: false,
        predecessorRetirementFallback: { version: 1, providerWorkStarted: false, predecessorRunId,
          replacedProviderLeaseIds: ["sandbox-lease-1"] },
      });
      expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "native_predecessor_retirement_unproven" });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: f.run.id }), f.agent, { retryReason: "interrupted_preparation" });
      const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
      expect(write?.[3]).toMatchObject({ phase: "execute", predecessorRetirementRetry: "pending" });
      expect(reportRunFailure).toHaveBeenCalledOnce();
      expect(reportRunFailure).toHaveBeenCalledWith(db,
        expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "native_predecessor_retirement_unproven" }),
        expect.objectContaining({ phase: "execute", error: err,
          predecessorRetirementRetry: scenario === "scheduled" ? "scheduled" : "not_scheduled" }));
    });

  it("still reports an unretired predecessor when completion fails before its fresh-sandbox retry", async () => {
    const f = await fixture({ runtimeMode: "native" });
    vi.mocked(reportRunFailure).mockClear();
    f.deps.classifyAndPersistRunLiveness.mockRejectedValueOnce(new Error("fixture liveness failure"));
    const predecessorRunId = randomUUID();
    const err = new NativePredecessorRetirementUnprovenError(predecessorRunId, "sandbox-lease-1",
      new Error("runner_state_identity_mismatch: remote_warm_session_unproven"));
    await expect(f.completion.failRun({ ...f.failure(err), legacyAdapterEntered: false, nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: { version: 1, providerWorkStarted: false, predecessorRunId,
        replacedProviderLeaseIds: ["sandbox-lease-1"] } })).rejects.toThrow("fixture liveness failure");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    expect(reportRunFailure).toHaveBeenCalledOnce();
    expect(reportRunFailure).toHaveBeenCalledWith(db,
      expect.objectContaining({ id: f.run.id, errorCode: "native_predecessor_retirement_unproven" }),
      expect.objectContaining({ phase: "execute", predecessorRetirementRetry: "not_scheduled" }));
  });

  it("does not defer the report of an unretired predecessor that has no fresh-sandbox fallback", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const err = new NativePredecessorRetirementUnprovenError(randomUUID(), "sandbox-lease-1",
      new Error("runner_state_identity_mismatch: remote_warm_session_unproven"));
    await f.completion.failRun({ ...f.failure(err), legacyAdapterEntered: false, nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: null });
    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).not.toHaveProperty("predecessorRetirementRetry");
  });

  it("records preDispatchTaskWait and suppresses immediate recovery when predecessor fallback retry is waiting on a pending human response", async () => {
    const f = await fixture({ runtimeMode: "native" }, "PTW1");
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Waiting on confirmation",
      assigneeAgentId: f.agent.id,
      status: "in_review",
    }).returning();
    const predecessorRunId = randomUUID();
    const err = new NativePredecessorRetirementUnprovenError(predecessorRunId, "sandbox-lease-1",
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"));
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "not_scheduled",
      reason: "Conversation retry is waiting for a response to a pending question or approval",
      errorCode: "issue_waiting_for_response",
      issueId: issue!.id,
    } as never);

    await f.completion.failRun({
      ...f.failure(err),
      issueId: issue!.id,
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: {
        version: 1,
        providerWorkStarted: false,
        predecessorRunId,
        replacedProviderLeaseIds: ["sandbox-lease-1"],
      },
    });

    const failed = await read(f.run.id);
    expect(failed.resultJson).toMatchObject({
      continuationScheduling: "refused",
      preDispatchTaskWait: {
        version: 1,
        providerWorkStarted: false,
        errorCode: "issue_waiting_for_response",
      },
    });
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }),
    );
  });

  it("does not record preDispatchTaskWait or suppress immediate recovery when predecessor fallback retry is refused for a non-wait reason", async () => {
    const f = await fixture({ runtimeMode: "native" }, "PTW2");
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Agent not invokable",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    const predecessorRunId = randomUUID();
    const err = new NativePredecessorRetirementUnprovenError(predecessorRunId, "sandbox-lease-1",
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"));
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "not_scheduled",
      reason: "Scheduled retry suppressed because the agent is not invokable",
      errorCode: "agent_not_invokable",
      issueId: issue!.id,
    } as never);

    await f.completion.failRun({
      ...f.failure(err),
      issueId: issue!.id,
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: {
        version: 1,
        providerWorkStarted: false,
        predecessorRunId,
        replacedProviderLeaseIds: ["sandbox-lease-1"],
      },
    });

    const failed = await read(f.run.id);
    expect(failed.resultJson).toMatchObject({ continuationScheduling: "refused" });
    expect(failed.resultJson).not.toHaveProperty("preDispatchTaskWait");
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: false }),
    );
  });

  it("records preDispatchTaskWait and suppresses immediate recovery when a transient native pre-dispatch retry is waiting on a pending human response", async () => {
    const f = await fixture({ runtimeMode: "native" }, "PTW3");
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Transient pre-dispatch while waiting",
      assigneeAgentId: f.agent.id,
      status: "in_review",
    }).returning();
    const dbErr = Object.assign(new Error("could not serialize access"), { code: "40001" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "not_scheduled",
      reason: "Conversation retry is waiting for a response to a pending question or approval",
      errorCode: "issue_waiting_for_response",
      issueId: issue!.id,
    } as never);

    await f.completion.failRun({
      ...f.failure(dbErr),
      issueId: issue!.id,
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: null,
    });

    const failed = await read(f.run.id);
    expect(failed.resultJson).toMatchObject({
      nativePreDispatchFailure: { version: 1, providerWorkStarted: false },
      preDispatchTaskWait: {
        version: 1,
        providerWorkStarted: false,
        errorCode: "issue_waiting_for_response",
      },
    });
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }),
    );
  });

  it("classifies refused plugin task resumes in failRun out of adapter_failed while preserving exact resume diagnostics", async () => {
    const interruption = {
      at: "2099-01-01T00:00:00.000Z",
      disposition: "retryable_failure",
      reason: "native_session_interrupted",
      providerAttempt: 1,
      stderrTail: "Failed query during event append",
      providerSessionEstablished: true,
      checkpointExists: true,
    };
    const fTransient = await fixture({ runtimeMode: "native" }, "PT1");
    const [issue1] = await db.insert(issues).values({ companyId: fTransient.run.companyId, title: "Unconfirmed checkpoint" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue1!.id }).where(eq(heartbeatRuns.id, fTransient.run.id));
    const leaseOwner = `runner:resume:${randomUUID()}`;
    await db.insert(nativeRunFinalizations).values({
      runId: fTransient.run.id,
      companyId: fTransient.run.companyId,
      issueId: issue1!.id,
      phase: "observed",
      attempt: 1,
      leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
      recoveryHistory: [interruption],
    });
    const unconfirmed = createUnconfirmedPluginCheckpointError({ executionStopped: true });
    await fTransient.completion.failRun(fTransient.failure(new Error("checkpoint read failed", { cause: unconfirmed })));
    const failedTransient = await read(fTransient.run.id);
    expect(failedTransient).toMatchObject({
      status: "failed",
      errorCode: "native_session_interrupted",
      resultJson: expect.objectContaining({
        nativeExactResumeRefusal: expect.objectContaining({
          originalFailureCode: "native_session_interrupted",
          interruptedAttempt: 1,
          refusal: "checkpoint read failed",
        }),
      }),
    });
    expect(agentRunFailureCause({ errorCode: failedTransient.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failedTransient)).toBe(true);
    const { settleUnstartedNativeSessionResume } = await import("../native-runtime/native-failed-run-owner-release.js");
    await expect(settleUnstartedNativeSessionResume(db, { runId: fTransient.run.id, leaseOwner, attempt: 1 })).resolves.toBe(true);
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, fTransient.run.id));
    expect(coordinator).toMatchObject({ phase: "terminal_failure", failureCode: "native_session_interrupted" });

    const fPermanent = await fixture({ runtimeMode: "native" }, "PT2");
    await fPermanent.completion.failRun(fPermanent.failure(pluginTaskResumeRefused("predecessor_candidate_missing_session_not_retained")));
    const failedPermanent = await read(fPermanent.run.id);
    expect(failedPermanent).toMatchObject({
      status: "failed",
      errorCode: "runner_harness_state_mismatch",
    });
    expect(agentRunFailureCause({ errorCode: failedPermanent.errorCode, providerFailureCategory: null })).toBe("platform_error");
  });

  it.each([
    ["with reason", new Error("native_portable_task_ownership_unverified (reason: portable_claim_missing)")],
    ["wrapped in cause", new Error("reattach failed", { cause: new Error("native_portable_task_ownership_unverified (reason: reused_lease_receipt_missing)") })],
    ["bare prefix", new Error("native_portable_task_ownership_unverified")],
  ] as const)("classifies native_portable_task_ownership_unverified (%s) in failRun and failRunSetup as permanent native_portable_task_ownership_unverified", async (_label, err) => {
    const f = await fixture({ runtimeMode: "native" }, `PO${randomUUID().slice(0, 4)}`);
    await f.completion.failRun({ ...f.failure(err), legacyAdapterEntered: false });
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "native_portable_task_ownership_unverified",
    });
    expect(agentRunFailureCause({ errorCode: failed.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failed)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const fSetup = await fixture({ runtimeMode: "legacy" }, `PS${randomUUID().slice(0, 4)}`);
    await fSetup.completion.failRunSetup(fSetup.setup(err));
    const failedSetup = await read(fSetup.run.id);
    expect(failedSetup).toMatchObject({
      status: "failed",
      errorCode: "native_portable_task_ownership_unverified",
    });
    expect(agentRunFailureCause({ errorCode: failedSetup.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failedSetup)).toBe(false);
    expect(fSetup.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    { label: "settling pending cleanup", mode: "settling" as const, expectedCode: "pending_task_workspace_recovery_settling", retryExpected: true },
    { label: "non-settling failed cleanup", mode: "stalled" as const, expectedCode: "pending_task_workspace_recovery_hold", retryExpected: false },
  ])("classifies $label workspace recovery hold in failRunSetup out of setup_failed and preserves pending selection", async ({ mode, expectedCode, retryExpected }) => {
    const f = await fixture({ runtimeMode: "legacy" }, `WH${randomUUID().slice(0, 4)}`);
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      assigneeAgentId: f.agent.id,
      status: "todo",
      title: "Pending selection behind recovery hold",
    }).returning();
    const [previousRun] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      nativeIssueId: issue.id,
      runtimeMode: "native",
      status: "failed",
      finishedAt: new Date(),
      contextSnapshot: { issueId: issue.id },
    }).returning();
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue.id,
      runId: previousRun.id,
      phase: mode === "settling" ? "committed" : "terminal_failure",
    });
    const [environment] = await db.insert(environments).values({
      name: `recovery-setup-${randomUUID()}`,
      driver: "sandbox",
    }).returning();
    await db.insert(environmentLeases).values({
      companyId: f.run.companyId,
      environmentId: environment.id,
      heartbeatRunId: previousRun.id,
      issueId: issue.id,
      status: mode === "settling" ? "pending_cleanup" : "released",
      leasePolicy: "ephemeral",
      provider: "sandbox",
      providerLeaseId: `sbx-${randomUUID()}`,
      releasedAt: mode === "settling" ? null : new Date(),
      cleanupStatus: "failed",
    });
    const workspaces = executionWorkspaceService(db);
    await workspaces.selectTaskWorkspace({
      companyId: f.run.companyId,
      issueId: issue.id,
      actor: { type: "board", userId: "board-user", companyIds: [f.run.companyId], source: "local_implicit" },
      selection: { kind: "task_directory" },
      expectedBindingRevision: 0,
      requestKey: `selection-${randomUUID()}`,
    });
    const caughtError = await workspaces.applyPendingTaskWorkspaceSelection({
      companyId: f.run.companyId,
      issueId: issue.id,
      runId: f.run.id,
      actor: { type: "agent", agentId: f.agent.id, companyId: f.run.companyId, source: "agent_key" },
    }).then(() => null, (err: unknown) => err);
    expect(caughtError).toBeInstanceOf(Error);

    if (retryExpected) {
      f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled", run: { id: "retry-1" } } as never);
    }
    await f.completion.failRunSetup(f.setup(caughtError));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: expectedCode,
    });
    expect(agentRunFailureCause({ errorCode: failed.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failed)).toBe(false);
    if (retryExpected) {
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledTimes(1);
    } else {
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    }
    if (mode === "settling") {
      expect(sourceRunPersonOwnedReason(failed)).toBe(expectedCode);
    }
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(updatedIssue.workspacePendingSelection).not.toBeNull();
  });

  it.each([
    ["paperclip_runner_attachment_staging_not_authorized", "task_changed", "no longer active or authorized"],
    ["paperclip_runner_attachment_staging_count_denied", "platform_error", "staging limit"],
  ] as const)(
    "classifies pre-claim %s in failRun permanently and settles open restart recovery coordinators",
    async (refusalCode, expectedCause, expectedActionFragment) => {
      const f = await fixture({ runtimeMode: "native" }, `AS${randomUUID().slice(0, 4)}`);
      const [issue] = await db.insert(issues).values({
        companyId: f.run.companyId,
        title: `Attachment staging refusal ${refusalCode}`,
        assigneeAgentId: f.agent.id,
        status: "in_progress",
      }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: issue!.id, nativePhase: "observed" }).where(eq(heartbeatRuns.id, f.run.id));
      const claim = {
        kind: "reattach_remote_runner" as const,
        runId: f.run.id,
        leaseOwner: `restart-recovery:${randomUUID()}`,
        controllerGeneration: 2,
        providerAttempt: 1,
        restartKind: "hard" as const,
        recoveryRequestId: null,
        remote: { providerLeaseId: "sandbox-lease", remoteCwd: "/workspace" },
      };
      await db.insert(nativeRunFinalizations).values({
        runId: f.run.id,
        companyId: f.run.companyId,
        issueId: issue!.id,
        phase: "observed",
        attempt: claim.providerAttempt,
        leaseOwner: claim.leaseOwner,
        leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
        controllerGeneration: claim.controllerGeneration,
        recoveryState: "awaiting_runner_reattach",
        nextAttemptAt: new Date(Date.now() + 30_000),
        controlDeadlineAt: new Date(Date.now() + 60_000),
      });
      await f.completion.failRun({
        ...f.failure(new Error(refusalCode)),
        issueId: issue!.id,
        legacyAdapterEntered: false,
        nativeRestartRecovery: claim,
      });
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: refusalCode,
        nativePhase: "terminal_failure",
        executionControlDeadlineAt: null,
      });
      expect(continuesAutomatically(failed!)).toBe(false);
      expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe(expectedCause);
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
        expect.objectContaining({ id: f.run.id }),
        expect.objectContaining({ suppressImmediateRecovery: true }),
      );
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
      expect(coordinator).toMatchObject({
        phase: "terminal_failure",
        failureCode: refusalCode,
        recoveryState: "blocked",
        leaseOwner: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        controlDeadlineAt: null,
        failureDetail: {
          originalFailureCode: refusalCode,
          recoverable: false,
          nextAction: expect.stringContaining(expectedActionFragment),
        },
      });
      const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue!.id));
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        status: "active",
        kind: "active_run_watchdog",
        ownerType: "board",
        cause: refusalCode,
        wakePolicy: null,
        nextAction: expect.stringContaining(expectedActionFragment),
      });

      const fSetup = await fixture({ runtimeMode: "legacy" }, `SU${randomUUID().slice(0, 4)}`);
      await fSetup.completion.failRunSetup(fSetup.setup(new Error(refusalCode)));
      const failedSetup = await read(fSetup.run.id);
      expect(failedSetup).toMatchObject({ status: "failed", errorCode: refusalCode });
      expect(continuesAutomatically(failedSetup!)).toBe(false);
      expect(agentRunFailureCause({ errorCode: failedSetup!.errorCode, providerFailureCategory: null })).toBe(expectedCause);
      expect(fSetup.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    },
  );

  it("preserves platform error codes instead of flattening pre-execution native failures to adapter_failed", async () => {
    const interruption = {
      at: "2099-01-01T00:00:00.000Z",
      disposition: "retryable_failure",
      reason: "native_session_interrupted",
      providerAttempt: 1,
      stderrTail: "runnerd exited unexpectedly",
      providerSessionEstablished: true,
      checkpointExists: true,
    };
    const cases = [
      {
        name: "runner_remote_process_identity_unavailable",
        err: new Error("runner_remote_process_identity_unavailable"),
        expectedCode: "runner_remote_process_identity_unavailable",
        withExactResume: false,
      },
      {
        name: "native_log_source_coverage_unproven",
        err: new Error("native_log_source_coverage_unproven"),
        expectedCode: "native_log_source_coverage_unproven",
        withExactResume: true,
      },
      {
        name: "runner_state_identity_mismatch: prior_attach_failed",
        err: new Error("runner_state_identity_mismatch: prior_attach_failed: unknown"),
        expectedCode: "runner_harness_state_mismatch",
        withExactResume: true,
      },
      {
        name: "runner_state_identity_mismatch: prior_owner_terminal_state_indeterminate",
        err: new Error("runner_state_identity_mismatch: prior_owner_terminal_state_indeterminate; warm_recovery_refused=journal_terminal_unsettled"),
        expectedCode: "runner_harness_state_mismatch",
        withExactResume: true,
      },
      {
        name: "prior_owner_terminal_state_indeterminate",
        err: new Error("prior_owner_terminal_state_indeterminate"),
        expectedCode: "runner_harness_state_mismatch",
        withExactResume: false,
      },
      {
        name: "native_session_supervisor_busy",
        err: new Error("wrapped", { cause: new Error("native_session_supervisor_busy") }),
        expectedCode: "native_session_supervisor_busy",
        withExactResume: false,
      },
    ] as const;

    for (const scenario of cases) {
      const f = await fixture({ runtimeMode: "native" }, `PF${randomUUID().slice(0, 4)}`);
      const [issue] = await db.insert(issues).values({
        companyId: f.run.companyId,
        title: `Platform failure ${scenario.name}`,
        assigneeAgentId: f.agent.id,
        status: "in_progress",
      }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: issue!.id }).where(eq(heartbeatRuns.id, f.run.id));
      await db.insert(nativeRunFinalizations).values({
        runId: f.run.id,
        companyId: f.run.companyId,
        issueId: issue!.id,
        phase: "observed",
        attempt: 1,
        leaseOwner: `runner:${randomUUID()}`,
        leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
        recoveryHistory: scenario.withExactResume ? [interruption] : [],
      });

      await f.completion.failRun(f.failure(scenario.err));
      const failed = await read(f.run.id);
      expect(failed, scenario.name).toMatchObject({ status: "failed", errorCode: scenario.expectedCode });
      expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null }), scenario.name)
        .toBe("platform_error");
      if (scenario.withExactResume) {
        expect(failed!.resultJson, scenario.name).toHaveProperty("nativeExactResumeRefusal");
      }
    }

    // Ordinary queued-request identity mismatches keep adapter_failed for failed-run-retry compatibility.
    const ordinary = await fixture({ runtimeMode: "native" }, `OR${randomUUID().slice(0, 4)}`);
    await ordinary.completion.failRun(ordinary.failure(new Error("runner_state_identity_mismatch: prior_owner_active")));
    expect(await read(ordinary.run.id)).toMatchObject({ status: "failed", errorCode: "adapter_failed" });
  });

  it("records successorRunId on the native coordinator when runner_revision_wait is scheduled", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Runner update wait",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({
      nativeIssueId: issue!.id,
      contextSnapshot: { issueId: issue!.id },
    }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue!.id,
      runId: f.run.id,
      phase: "terminal_failure",
      failureCode: "runner_revision_mismatch",
    });
    const [successor] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      status: "scheduled_retry",
      retryOfRunId: f.run.id,
      scheduledRetryReason: "runner_revision_wait",
    }).returning();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: successor!,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 10,
      reusedExisting: false,
    });
    const mismatch = Object.assign(
      new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );
    await f.completion.failRun(f.failure(mismatch));
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator?.failureDetail).toMatchObject({ successorRunId: successor!.id });
  });

  it("settles an unclaimed observed native coordinator (including SIGTERM recoveryState) when runner_revision_wait is scheduled so the successor does not hang", async () => {
    const { hasPendingRunCleanup } = await import("../execution-blocker.js");
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Pre-claim runner mismatch during shutdown",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({
      nativeIssueId: issue!.id,
      contextSnapshot: { issueId: issue!.id },
    }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue!.id,
      runId: f.run.id,
      phase: "observed",
      attempt: 0,
      leaseOwner: null,
      controllerBootId: null,
      resultId: null,
      recoveryState: "awaiting_runner_reattach",
    });
    const [successor] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      status: "scheduled_retry",
      retryOfRunId: f.run.id,
      scheduledRetryReason: "runner_revision_wait",
    }).returning();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: successor!,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 10,
      reusedExisting: false,
    });
    const mismatch = Object.assign(
      new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );
    await f.completion.failRun(f.failure(mismatch));
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator).toMatchObject({
      phase: "terminal_failure",
      failureCode: "runner_revision_mismatch",
      recoveryState: null,
      failureDetail: expect.objectContaining({ successorRunId: successor!.id }),
    });
    expect(await hasPendingRunCleanup(db, f.run.companyId, f.run.id)).toBe(false);
  });

  it("settles an unclaimed observed native coordinator even when bounded retry is exhausted", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Pre-claim runner mismatch retry exhausted",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({
      nativeIssueId: issue!.id,
      contextSnapshot: { issueId: issue!.id },
    }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue!.id,
      runId: f.run.id,
      phase: "observed",
      attempt: 0,
      leaseOwner: null,
      controllerBootId: null,
      resultId: null,
      recoveryState: "awaiting_runner_reattach",
    });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "retry_exhausted",
      attempt: 10,
      maxAttempts: 10,
    });
    const mismatch = Object.assign(
      new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );
    await f.completion.failRun(f.failure(mismatch));
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator).toMatchObject({
      phase: "terminal_failure",
      failureCode: "runner_revision_mismatch",
      recoveryState: null,
    });
    const { hasPendingRunCleanup } = await import("../execution-blocker.js");
    expect(await hasPendingRunCleanup(db, f.run.companyId, f.run.id)).toBe(false);
  });

  it("does not overwrite a claimed native coordinator during pre-claim retry settlement", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Claimed coordinator stays intact",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({
      nativeIssueId: issue!.id,
      contextSnapshot: { issueId: issue!.id },
    }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue!.id,
      runId: f.run.id,
      phase: "observed",
      attempt: 1,
      leaseOwner: "controller-1",
      controllerBootId: "boot-1",
      resultId: null,
      recoveryState: "awaiting_runner_reattach",
    });
    const [successor] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      status: "scheduled_retry",
      retryOfRunId: f.run.id,
      scheduledRetryReason: "runner_revision_wait",
    }).returning();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: successor!,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 10,
      reusedExisting: false,
    });
    const mismatch = Object.assign(
      new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );
    await f.completion.failRun(f.failure(mismatch));
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator).toMatchObject({
      phase: "observed",
      attempt: 1,
      leaseOwner: "controller-1",
      recoveryState: "awaiting_runner_reattach",
    });
  });

  it.each(["run", "setup"] as const)(
    "stops promising automatic runner checks once runner_revision_wait retries are exhausted or not scheduled (%s)",
    async (phase) => {
      for (const [outcome, expectedPhrase] of [
        ["retry_exhausted", /exhausted|stopped|Retry/i],
        ["not_scheduled", /not retrying automatically|Retry/i],
      ] as const) {
        const f = await fixture({ runtimeMode: "native" }, `RV${randomUUID().slice(0, 4)}`);
        const mismatch = Object.assign(
          new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
          {
            data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
            pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
          },
        );
        f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(
          outcome === "retry_exhausted"
            ? { outcome: "retry_exhausted", attempt: 11, maxAttempts: 10 }
            : { outcome: "not_scheduled", reason: "unsupported" } as never,
        );
        if (phase === "setup") {
          await f.completion.failRunSetup(f.setup(mismatch));
        } else {
          await f.completion.failRun(f.failure(mismatch));
        }
        const failed = await read(f.run.id);
        expect(failed, `${phase}/${outcome}`).toMatchObject({ status: "failed", errorCode: "runner_revision_mismatch" });
        expect(failed?.error, `${phase}/${outcome}`).not.toContain("Paperclip will check again automatically.");
        expect(failed?.error, `${phase}/${outcome}`).toMatch(expectedPhrase);

        const errorEvents = await db
          .select({ message: heartbeatRunEvents.message })
          .from(heartbeatRunEvents)
          .where(and(eq(heartbeatRunEvents.runId, f.run.id), eq(heartbeatRunEvents.eventType, "error")));
        expect(errorEvents.length).toBeGreaterThan(0);
        for (const event of errorEvents) {
          expect(event.message, `${phase}/${outcome} event`).not.toContain("Paperclip will check again automatically.");
          expect(event.message, `${phase}/${outcome} event`).toMatch(expectedPhrase);
        }
      }
    },
  );
});
