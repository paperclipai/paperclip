import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, agentWakeupRequests, caseEvents, caseHandoffs, cases, companies, environmentLeases, environments, heartbeatRunEvents, heartbeatRuns, issueComments, issues, nativeRunFinalizations } from "@paperclipai/db";
import { eq, inArray, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runningProcesses } from "../../adapters/index.js";
import {
  adapterExecutionControls,
  createAdapterExecutionControl,
  registerPreparationAbortController,
  reportAdapterStopIfUnsettled,
  waitForAdapterStop,
} from "../adapter-execution-control.js";
import { AdapterStopTimeoutError } from "../adapter-stop-timeout.js";
import { HttpError } from "../../errors.js";
import { captureException } from "../../sentry.js";
import { terminateLocalService } from "../local-service-supervisor.js";
import { publishLiveEvent } from "../live-events.js";
import { createHeartbeatRunState } from "./run-state.js";
import { createHeartbeatRunControl, shouldResumeStrandedQueueAfterRelease } from "./run-control.js";
import { createScheduledRetryCancellationRecovery } from "./scheduled-retry-cancellation.js";
import { preserveCancelledNativeWorkspaces } from "../native-runtime/native-failed-workspace-recovery.js";
import { createPostgresRunDispatchAdapter } from "../../modules/run-dispatch/adapters/postgres.js";
import { createPostgresWakeQueueAdapter } from "../../modules/wake-queue/adapters/postgres.js";
import { createReleaseIssueExecution } from "../../modules/wake-queue/application/use-cases.js";
import { caseHandoffService } from "../case-handoffs.js";
import { withQueuedCommentIdsInWakePayload } from "../issue-queued-comment-queue.js";
import { instanceSettingsService } from "../instance-settings.js";
import { issueService } from "../issues.js";
import { buildNativeExecutionInput } from "../native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../native-runtime/runtime-context.test-fixture.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { acknowledgedNativeApiStopExecutionHasStopped } from "../acknowledged-native-stop.js";
import { nativeSha256 } from "../native-runtime/canonical.js";
import { callbacks, runControlPostgresSupport, setupRunControlDatabase } from "./__tests__/run-control-fixtures.js";
import { LEASE_RELEASE_FAST_ATTEMPTS, LEASE_RELEASE_SLOW_RETRY_MS } from "../environment-lease-release-deferral.js";
import { agentExecutionStopBlocker } from "../agent-execution-stop.js";
import { closeWarmNativeSessionsForEnvironment } from "../native-runtime/native-session-executor.js";

vi.mock("../native-runtime/native-session-executor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../native-runtime/native-session-executor.js")>();
  return { ...actual, closeWarmNativeSessionsForEnvironment: vi.fn(actual.closeWarmNativeSessionsForEnvironment) };
});

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../acknowledged-native-stop.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../acknowledged-native-stop.js")>();
  return { ...actual, acknowledgedNativeApiStopExecutionHasStopped: vi.fn(actual.acknowledgedNativeApiStopExecutionHasStopped) };
});
vi.mock("../adapter-execution-control.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../adapter-execution-control.js")>();
  return {
    ...actual,
    waitForAdapterStop: vi.fn(actual.waitForAdapterStop),
    reportAdapterStopIfUnsettled: vi.fn(actual.reportAdapterStopIfUnsettled),
  };
});
vi.mock("../local-service-supervisor.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../local-service-supervisor.js")>(),
  terminateLocalService: vi.fn(async () => undefined),
}));

type Run = typeof heartbeatRuns.$inferSelect;
function guardedDatabase() {
  const access = vi.fn(() => { throw new Error("Unexpected run-control database access"); });
  return { db: new Proxy({}, { get: access }) as Db, access };
}

describe("heartbeat run-control module boundary", () => {
  afterEach(() => adapterExecutionControls.clear());

  it.each([
    { reason: "an explicit request", requested: true, errorCode: null, error: null },
    { reason: "a repair suppressed by existing execution", requested: false,
      errorCode: "legacy_disposition_repair_suppressed", error: "Disposition repair suppressed: existing_execution" },
  ])("resumes a stranded queue for $reason", ({ requested, errorCode, error }) => {
    expect(shouldResumeStrandedQueueAfterRelease({ errorCode, error }, requested)).toBe(true);
  });

  it.each([
    { errorCode: "operator_cancelled", error: null },
    { errorCode: "legacy_disposition_repair_suppressed", error: "Disposition repair suppressed: budget_blocked" },
    { errorCode: "legacy_disposition_repair_suppressed", error: "Disposition repair suppressed: stopped" },
  ])("keeps gated and ordinary releases on the normal queue path", source => {
    expect(shouldResumeStrandedQueueAfterRelease(source, false)).toBe(false);
  });

  it("constructs without database access, cancellation, or cleanup", () => {
    const database = guardedDatabase();
    const deps = callbacks(database.db);
    createHeartbeatRunControl(database.db, deps);
    expect(database.access).not.toHaveBeenCalled();
    for (const callback of Object.values(deps)) if (vi.isMockFunction(callback)) expect(callback).not.toHaveBeenCalled();
    expect(deps.envOrchestrator.releaseForRun).not.toHaveBeenCalled();
    expect(deps.options.closeWarmNativeSessionsForRun).not.toHaveBeenCalled();
  });

  it("keeps an already completed run out of cancellation effects", async () => {
    const database = guardedDatabase();
    const deps = callbacks(database.db);
    const run = { id: "finished", status: "succeeded", runtimeMode: "legacy" } as Run;
    deps.getRun.mockResolvedValue(run);
    expect(await createHeartbeatRunControl(database.db, deps).cancelRunInternal(run.id)).toBe(run);
    expect(database.access).not.toHaveBeenCalled();
    expect(deps.getAgent).not.toHaveBeenCalled();
    expect(deps.appendRunEvent).not.toHaveBeenCalled();
  });

  it("keeps a suppressed saved-input scan out of the database and wake admission", async () => {
    const database = guardedDatabase();
    const deps = callbacks(database.db);
    deps.getSchedulingSuppression.mockResolvedValue({ suppressed: true });
    await createHeartbeatRunControl(database.db, deps).resumeExecutionWaitComments();
    expect(database.access).not.toHaveBeenCalled();
    expect(deps.enqueueWakeup).not.toHaveBeenCalled();
  });

  it("ignores an empty cancellation batch", async () => {
    const database = guardedDatabase();
    const deps = callbacks(database.db);
    expect(await createHeartbeatRunControl(database.db, deps).cancelInvocationsForAgentsInternal(["", ""], "pause")).toEqual({ agentIds: [], runsCancelled: 0, wakeupsCancelled: 0 });
    expect(database.access).not.toHaveBeenCalled();
    expect(deps.getAgent).not.toHaveBeenCalled();
  });

  it("waits for an owned adapter before admitting saved comments", async () => {
    const database = guardedDatabase();
    const deps = callbacks(database.db);
    const run = { id: "owned", status: "cancelled", runtimeMode: "legacy" } as Run;
    adapterExecutionControls.set(run.id, {} as never);
    await createHeartbeatRunControl(database.db, deps).resumeRemoteStopComments(run);
    expect(database.access).not.toHaveBeenCalled();
    expect(deps.enqueueWakeup).not.toHaveBeenCalled();
  });

  it("retains leases while native execution ownership is unverified", async () => {
    const database = guardedDatabase();
    const deps = callbacks(database.db);
    deps.getRunCleanupState.mockResolvedValue({ runtimeMode: "native", status: "running", nativePhase: "terminal_failure", errorCode: "native_execution_ownership_unverified" } as Run);
    await createHeartbeatRunControl(database.db, deps).releaseEnvironmentLeasesForRun({ runId: "held", companyId: "company", agentId: "agent", status: "failed", providerResourceDisposition: "destroy" });
    expect(database.access).not.toHaveBeenCalled();
    expect(deps.options.closeWarmNativeSessionsForRun).not.toHaveBeenCalled();
    expect(deps.envOrchestrator.releaseForRun).not.toHaveBeenCalled();
  });

  it("uses the persisted terminal outcome when choosing warm resource retention", async () => {
    const database = guardedDatabase();
    const deps = callbacks(database.db);
    deps.getRunCleanupState.mockResolvedValue({ status: "failed", runtimeMode: "legacy" } as Run);
    await createHeartbeatRunControl(database.db, deps).releaseEnvironmentLeasesForRun({ runId: "failed", companyId: "company", agentId: "agent", status: "succeeded", providerResourceDisposition: "keep_running" });
    expect(deps.envOrchestrator.releaseForRun).toHaveBeenCalledWith(expect.objectContaining({ heartbeatRunId: "failed", status: "failed", providerResourceDisposition: "stop_and_retain" }));
    expect(database.access).not.toHaveBeenCalled();
  });

  it("defers destruction and records a retry when a warm session remains busy", async () => {
    const database = guardedDatabase();
    const deps = callbacks(database.db);
    deps.getRunCleanupState.mockResolvedValue({ status: "failed", runtimeMode: "legacy" } as Run);
    deps.options.closeWarmNativeSessionsForRun.mockResolvedValue({ closed: 0, busy: 1, failed: 0 });
    await createHeartbeatRunControl(database.db, deps).releaseEnvironmentLeasesForRun({ runId: "busy", companyId: "company", agentId: "agent", status: "failed", providerResourceDisposition: "destroy" });
    expect(deps.options.closeWarmNativeSessionsForRun).toHaveBeenCalledWith({ runId: "busy", reason: "terminal heartbeat run destroyed its environment lease" });
    expect(deps.envOrchestrator.releaseForRun).not.toHaveBeenCalled();
    expect(database.access).toHaveBeenCalledWith(expect.anything(), "select", expect.anything());
  });
});

describe.skipIf(!runControlPostgresSupport.supported)("heartbeat run-control database wiring", () => {
  let db: Db;
  const { fixture, liveRun } = setupRunControlDatabase("paperclip-heartbeat-run-control-module", value => { db = value; });

  it.each([
    { reason: "a repair suppressed by existing execution", errorCode: "legacy_disposition_repair_suppressed",
      error: "Disposition repair suppressed: existing_execution", requested: false, expectedStatus: "queued" },
    { reason: "a budget-blocked repair", errorCode: "legacy_disposition_repair_suppressed",
      error: "Disposition repair suppressed: budget_blocked", requested: false, expectedStatus: "deferred_issue_execution" },
    { reason: "an explicitly requested ordinary retry", errorCode: "operator_cancelled",
      error: "Operator cancelled", requested: true, expectedStatus: "deferred_issue_execution" },
  ] as const)("handles a continuation behind $reason", async ({ errorCode, error, requested, expectedStatus }) => {
    const { company, agent } = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Resume after approval",
      status: "in_progress", assigneeAgentId: agent.id, responsibleUserId: "responsible-user" }).returning();
    const [repair] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id,
      status: "cancelled", finishedAt: new Date(), runtimeMode: "legacy", runtimeModeResolvedAt: new Date(),
      contextSnapshot: { issueId: issue.id, wakeReason: "issue_disposition_repair" },
      errorCode, error }).returning();
    await db.update(issues).set({ executionRunId: repair.id, checkoutRunId: repair.id }).where(eq(issues.id, issue.id));
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: company.id, agentId: agent.id,
      source: "automation", reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: "responsible-user",
      payload: { issueId: issue.id, approvalId: "approval-1", approvalStatus: "approved",
        _paperclipWakeContext: { issueId: issue.id, taskId: issue.id, approvalId: "approval-1",
          approvalStatus: "approved", wakeReason: "approval_approved" } } }).returning();
    const deps = callbacks(db);
    vi.mocked(deps.wakeQueue.releaseIssueExecution).mockImplementation(createReleaseIssueExecution({
      issueLock: createPostgresWakeQueueAdapter(db, {
        resolveResponsibleUserId: async () => "responsible-user",
        getRoutineEnv: async () => ({ routineId: null, env: null, responsibleUserId: null }),
        resolveSessionBeforeForWakeup: async () => null,
      }),
      recovery: { escalateStrandedAssignedIssue: async () => undefined,
        escalateStrandedRecoveryIssueInPlace: async () => undefined },
    }));

    await createHeartbeatRunControl(db, deps).releaseIssueExecutionAndPromote(
      repair,
      requested ? { resumeStrandedQueue: true } : undefined,
    );

    const [promoted] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
    expect(promoted.status).toBe(expectedStatus);
    if (expectedStatus === "queued") {
      expect(promoted.runId).toEqual(expect.any(String));
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, wake.id)))[0])
        .toMatchObject({ status: "queued", contextSnapshot: expect.objectContaining({ wakeReason: "approval_approved" }) });
    } else {
      expect(promoted.runId).toBeNull();
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, wake.id))).toHaveLength(0);
    }
  });

  it.each(["queued", "running", "cancelled", "succeeded"] as const)("does not supersede a retry that becomes %s between lookup and the cancellation fence", async status => {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "scheduled_retry",
      runtimeMode: "legacy", runtimeModeResolvedAt: new Date(),
      scheduledRetryReason: "execution_reconciliation_continuation",
    }).returning();
    const deps = callbacks(db);
    const originalGetRun = deps.getRun.getMockImplementation()!;
    deps.getRun.mockImplementationOnce(async id => {
      const snapshot = await originalGetRun(id);
      await db.update(heartbeatRuns).set({ status, startedAt: new Date() }).where(eq(heartbeatRuns.id, id));
      return snapshot;
    });

    const control = createHeartbeatRunControl(db, deps);
    const result = await control.cancelRunInternal(run.id, undefined, { expectedStatus: "scheduled_retry" });

    expect(result).toBeNull();
    expect(await originalGetRun(run.id)).toMatchObject({ status, resultJson: null });
    expect(deps.envOrchestrator.releaseForRun).not.toHaveBeenCalled();
    expect(deps.options.closeWarmNativeSessionsForRun).not.toHaveBeenCalled();
    expect(deps.appendRunEvent).not.toHaveBeenCalled();

    // An actual Stop still has authority over promoted, nonterminal work.
    if (status === "queued" || status === "running") {
      expect(await control.cancelRunInternal(run.id)).toMatchObject({ status: "cancelled" });
    }
  });

  it("can supersede a retry that is still scheduled", async () => {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "scheduled_retry",
      runtimeMode: "legacy", runtimeModeResolvedAt: new Date(),
    }).returning();
    const deps = callbacks(db);

    expect(await createHeartbeatRunControl(db, deps).cancelRunInternal(
      run.id, undefined, { expectedStatus: "scheduled_retry" },
    )).toMatchObject({ status: "cancelled" });
  });

  it.each(["queued", "running", "scheduled_retry"] as const)("finishes cancellation settlement for %s when the event append fails", async status => {
    const { company, agent } = await fixture();
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: company.id, agentId: agent.id, source: "assignment", status: "claimed",
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status, wakeupRequestId: wake.id,
      runtimeMode: "legacy", runtimeModeResolvedAt: new Date(),
    }).returning();
    const deps = callbacks(db);
    vi.mocked(deps.appendRunEvent).mockRejectedValueOnce(new Error("event storage unavailable"));

    expect(await createHeartbeatRunControl(db, deps).cancelRunInternal(run.id)).toMatchObject({ status: "cancelled" });
    expect(await deps.getRun(run.id)).toMatchObject({ status: "cancelled", finishedAt: expect.any(Date) });
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id)))[0])
      .toMatchObject({ status: "cancelled", finishedAt: expect.any(Date) });
    expect(deps.wakeQueue.releaseIssueExecution).toHaveBeenCalledWith(expect.objectContaining({ runId: run.id, companyId: company.id }));
    expect(deps.finalizeAgentStatus).toHaveBeenCalledWith(agent.id, "cancelled", undefined, expect.any(Object));
    expect(deps.startNextQueuedRunForAgent).toHaveBeenCalledExactlyOnceWith(agent.id);
  });

  it.each([["40P01", 3], ["XX000", 1]] as const)("bounds cancellation transaction attempts for PostgreSQL %s", async (code, attempts) => {
    const { company, agent } = await fixture();
    const run = await liveRun(company.id, agent.id);
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Cancellation failure", status: "in_progress",
      assigneeAgentId: agent.id, executionRunId: run.id }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, run.id));
    await db.execute(sql`create sequence run_control_cancel_attempts`);
    await db.execute(sql.raw(`create function run_control_cancel_fault() returns trigger language plpgsql as $$
      begin
        if new.result_json->'executionCancellation'->>'state' = 'requested' then
          perform nextval('run_control_cancel_attempts');
          raise exception using errcode = '${code}', message = 'Synthetic cancellation transaction failure';
        end if;
        return new;
      end $$`));
    await db.execute(sql`create trigger run_control_cancel_fault before update on heartbeat_runs
      for each row execute function run_control_cancel_fault()`);
    const deps = callbacks(db);
    try {
      await expect(createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Operator Stop", {
        resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
      })).rejects.toMatchObject({ cause: { code } });
      const [counter] = await db.execute<{ count: number }>(sql`select last_value::int as count from run_control_cancel_attempts`);
      expect(counter.count).toBe(attempts);
      expect(await deps.getRun(run.id)).toMatchObject({ status: "running", resultJson: null });
      expect(terminateLocalService).not.toHaveBeenCalled();
      expect(deps.appendRunEvent).not.toHaveBeenCalled();
    } finally {
      await db.execute(sql`drop trigger run_control_cancel_fault on heartbeat_runs`);
      await db.execute(sql`drop function run_control_cancel_fault()`);
      await db.execute(sql`drop sequence run_control_cancel_attempts`);
    }
  });

  it("finishes operator Stop after a concurrent run writer causes a transaction deadlock", async () => {
    const { company, agent } = await fixture();
    const run = await liveRun(company.id, agent.id);
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Stop contention", status: "in_progress",
      assigneeAgentId: agent.id, executionRunId: run.id, checkoutRunId: run.id }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, run.id));
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    let blockerPid = 0;
    const writer = db.transaction(async tx => {
      // Make Stop's default detector see the cycle first, so this reproduces
      // the API-side victim observed in CI rather than a random victim.
      await tx.execute(sql`set local deadlock_timeout = '10s'`);
      const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      blockerPid = backend.pid;
      await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).for("update");
      enter(); await released;
      await tx.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, issue.id));
    });
    await entered;
    const deps = callbacks(db);
    const stopping = createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Operator Stop", {
      resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
    }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    try {
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select pid from pg_stat_activity
          where ${blockerPid} = any(pg_blocking_pids(pid)) and wait_event_type = 'Lock'`);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5000 });
    } finally { release(); }
    await writer;
    const result = await stopping;
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({ status: "cancelled" });
    expect(await deps.getRun(run.id)).toMatchObject({ status: "cancelled" });
  });

  it.each(["queued", "running"] as const)("preserves case intent when a guarded Stop loses to %s promotion", async status => {
    const { company, agent } = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Promoted case work", status: "todo", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id,
      status: "scheduled_retry", runtimeMode: "legacy", runtimeModeResolvedAt: new Date(), contextSnapshot: { issueId: issue.id } }).returning();
    const [caseRow] = await db.insert(cases).values({ companyId: company.id, caseNumber: 1, identifier: `CASE-${randomUUID()}`,
      caseType: "work", title: "Promoted case work", workIssueId: issue.id, handoffVersion: 1 }).returning();
    const [handoff] = await db.insert(caseHandoffs).values({ companyId: company.id, caseId: caseRow.id, issueId: issue.id, version: 1,
      sourceRunId: run.id, fromAgentId: agent.id, toAgentId: agent.id, phase: "verification", instructions: "Verify",
      actorType: "user", actorId: "operator", state: "awaiting_release", wakeupRequestId: randomUUID(),
      idempotencyKey: randomUUID(), inputFingerprint: "fixture" }).returning();
    const deps = callbacks(db), originalGetRun = deps.getRun.getMockImplementation()!;
    deps.getRun.mockImplementationOnce(async id => {
      const snapshot = await originalGetRun(id);
      await db.update(heartbeatRuns).set({ status, startedAt: new Date() }).where(eq(heartbeatRuns.id, id));
      return snapshot;
    });
    expect(await createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Recover previous Stop", {
      expectedStatus: "scheduled_retry", resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
    })).toBeNull();
    expect(await originalGetRun(run.id)).toMatchObject({ status, resultJson: null });
    expect((await db.select().from(caseHandoffs).where(eq(caseHandoffs.id, handoff.id)))[0])
      .toMatchObject({ state: "awaiting_release", cancelledAt: null });
    expect(deps.appendRunEvent).not.toHaveBeenCalled();
  });

  it.each([
    { boundary: "task", actorType: "user" },
    { boundary: "run", actorType: "user" },
    { boundary: "run", actorType: "board" },
  ] as const)("preserves $actorType Stop attribution when recovery wins after the $boundary fence", async ({ boundary, actorType }) => {
    const { company, agent } = await fixture();
    const issue = boundary === "task" ? (await db.insert(issues).values({
      companyId: company.id, title: "Keep operator Stop", status: "in_progress", assigneeAgentId: agent.id,
    }).returning())[0] : undefined;
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, issueId: issue?.id, status: "scheduled_retry",
      runtimeMode: "legacy", runtimeModeResolvedAt: new Date(),
      scheduledRetryAt: new Date(), scheduledRetryReason: "transient_failure",
    }).returning();
    const deps = callbacks(db);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });


    if (boundary === "task") {
      const getAgent = deps.getAgent.getMockImplementation()!;
      deps.getAgent.mockImplementationOnce(async id => { enter(); await held; return getAgent(id); });
    } else {
      const settle = deps.setRunStatusFromLive.getMockImplementation()!;
      deps.setRunStatusFromLive.mockImplementationOnce(async (...args) => { enter(); await held; return settle(...args); });
    }
    const stopping = createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Operator Stop", {
      expectedStatus: "scheduled_retry", resultJson: { cancelledByActorType: actorType, cancelledByUserId: "operator" },
    });
    try {
      await Promise.race([entered, stopping.then(() => { throw new Error("Foreground Stop did not reach its fence"); })]);
      const recovery = createHeartbeatRunControl(db, callbacks(db));
      await createScheduledRetryCancellationRecovery(db, recovery.cancelRunInternal).sweep();
      expect(await deps.getRun(run.id)).toMatchObject({ status: "cancelled", resultJson: {
        cancelledByActorType: actorType, cancelledByUserId: "operator",
        cancellation: { source: "operator", initiator: { type: "user", id: "operator" } },
      } });
    } finally { release(); await stopping; }
    expect(await deps.getRun(run.id)).toMatchObject({ status: "cancelled", resultJson: {
      cancelledByActorType: actorType, cancelledByUserId: "operator",
    } });
  });

  it("blocks promotion after guarded cancellation wins but before it settles", async () => {
    const { company, agent } = await fixture();
    await db.update(companies).set({ defaultResponsibleUserId: "operator" }).where(eq(companies.id, company.id));
    const [issue] = await db.insert(issues).values({
      companyId: company.id, title: "Keep the cancellation claim", status: "in_progress", assigneeAgentId: agent.id,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, issueId: issue.id, status: "scheduled_retry",
      runtimeMode: "legacy", runtimeModeResolvedAt: new Date(), responsibleUserId: "operator",
      scheduledRetryAt: new Date(), scheduledRetryReason: "transient_failure", contextSnapshot: { issueId: issue.id },
    }).returning();
    await db.update(issues).set({ executionRunId: run.id }).where(eq(issues.id, issue.id));
    const deps = callbacks(db);
    const settle = deps.setRunStatusFromLive.getMockImplementation()!;
    let claimed!: () => void, release!: () => void;
    const claimReached = new Promise<void>(resolve => { claimed = resolve; });
    const continueSettlement = new Promise<void>(resolve => { release = resolve; });
    deps.setRunStatusFromLive.mockImplementation(async (...args) => {
      claimed();
      await continueSettlement;
      return settle(...args);
    });
    const cancellation = createHeartbeatRunControl(db, deps).cancelRunInternal(
      run.id, undefined, { expectedStatus: "scheduled_retry" },
    );
    try {
      await Promise.race([claimReached, cancellation.then(() => { throw new Error("Cancellation did not reach settlement"); })]);
      expect((await deps.getRun(run.id))?.resultJson?.startupCancellation).toBeTruthy();
      expect(await createPostgresRunDispatchAdapter(db).promoteOrCancelDueRetry({
        companyId: company.id, runId: run.id, now: new Date(),
      })).toMatchObject({ outcome: "not_promoted" });
      expect(await deps.getRun(run.id)).toMatchObject({ status: "scheduled_retry" });
    } finally {
      release();
      await cancellation;
    }
    expect(await deps.getRun(run.id)).toMatchObject({ status: "cancelled" });
  });

  it.each(["agent", "done"] as const)("fences a concurrent %s handoff before waiting for Stop execution", async destination => {
    const { company, agent } = await fixture();
    await db.update(agents).set({ role: "ceo" }).where(eq(agents.id, agent.id));
    const [recipient] = await db.insert(agents).values({ companyId: company.id, name: "Recipient", role: "engineer", reportsTo: agent.id }).returning();
    const run = await liveRun(company.id, agent.id);
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Concurrent handoff", status: "in_progress",
      assigneeAgentId: agent.id, executionRunId: run.id, checkoutRunId: run.id }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, run.id));
    const [caseRow] = await db.insert(cases).values({ companyId: company.id, caseNumber: 1, identifier: `CASE-${randomUUID()}`,
      caseType: "work", title: "Concurrent handoff", workIssueId: issue.id }).returning();
    await instanceSettingsService(db).updateExperimental({ enableCases: true });
    const deps = callbacks(db), state = createHeartbeatRunState(db);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    // Stop has committed its durable task/run fence, but provider/process
    // cancellation has not started. This was the old acceptance race window.
    deps.getAgent.mockImplementationOnce(async id => { enter(); await released; return state.getAgent(id); });
    const stopping = createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Operator Stop", {
      resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
    });
    try {
      await entered;
      expect((await state.getRun(run.id))?.status).toBe("running");
      const routing = { idempotencyKey: `after-stop-${destination}`, case: { id: caseRow.id }, instructions: "Attempt a late handoff",
        expectedHandoffVersion: 0, expectedIssueStatusVersion: 0 };
      await expect(caseHandoffService(db).handoff(company.id, { type: "agent", companyId: company.id, agentId: agent.id, runId: run.id },
        destination === "done" ? { ...routing, to: "done" } : { ...routing, toAgentId: recipient.id, phase: "verification" }))
        .rejects.toMatchObject({ status: 403, details: { code: "agent_run_cancelled" } });
      expect(await db.select().from(caseHandoffs).where(eq(caseHandoffs.caseId, caseRow.id))).toHaveLength(0);
    } finally { release(); await stopping; }
    expect((await state.getRun(run.id))?.status).toBe("cancelled");
  });

  it.each(["agent", "done"] as const)("does not let a repeated Stop for an old run cancel a newer %s handoff", async destination => {
    const { company, agent } = await fixture();
    const [successor] = await db.insert(agents).values({ companyId: company.id, name: "Successor", role: "ceo", status: "running" }).returning();
    const [oldRun] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id,
      status: "succeeded", runtimeMode: "legacy", runtimeModeResolvedAt: new Date(), finishedAt: new Date() }).returning();
    const [currentRun] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: successor.id,
      status: "running", runtimeMode: "legacy", runtimeModeResolvedAt: new Date() }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Same-task later phase", status: "in_progress",
      assigneeAgentId: successor.id, executionRunId: currentRun.id, checkoutRunId: currentRun.id }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } })
      .where(inArray(heartbeatRuns.id, [oldRun.id, currentRun.id]));
    const [caseRow] = await db.insert(cases).values({ companyId: company.id, caseNumber: 1, identifier: `CASE-${randomUUID()}`,
      caseType: "work", title: issue.title, workIssueId: issue.id, handoffVersion: 1, phase: "implementation" }).returning();
    await db.insert(caseHandoffs).values({ companyId: company.id, caseId: caseRow.id, issueId: issue.id, version: 1,
      sourceRunId: oldRun.id, fromAgentId: agent.id, toAgentId: successor.id, phase: "implementation", instructions: "Continue on the same task",
      actorType: "user", actorId: "operator", state: "delivered", wakeupRequestId: randomUUID(),
      idempotencyKey: randomUUID(), inputFingerprint: "fixture" });
    await instanceSettingsService(db).updateExperimental({ enableCases: true });
    const routing = { idempotencyKey: randomUUID(), case: { id: caseRow.id }, instructions: "The later phase owns this intent",
      expectedHandoffVersion: 1, expectedIssueStatusVersion: issue.statusVersion };
    const receipt = await caseHandoffService(db).handoff(company.id,
      { type: "agent", companyId: company.id, agentId: successor.id, runId: currentRun.id, source: "agent_jwt" },
      destination === "done" ? { ...routing, to: "done" } : { ...routing, toAgentId: agent.id, phase: "verification" });
    const snapshot = async () => ({
      handoffs: await db.select().from(caseHandoffs).orderBy(caseHandoffs.version),
      tasks: await db.select().from(issues), cases: await db.select().from(cases),
      currentRun: await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, currentRun.id)),
      events: await db.select().from(caseEvents).orderBy(caseEvents.id),
      activity: await db.select().from(activityLog).orderBy(activityLog.id),
    });
    const before = await snapshot();
    expect(before.handoffs.find(row => row.id === receipt.handoffId)).toMatchObject({
      sourceRunId: currentRun.id, state: destination === "done" ? "awaiting_completion" : "awaiting_release",
    });
    const deps = callbacks(db), control = createHeartbeatRunControl(db, deps);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await control.cancelRunInternal(oldRun.id, "Delayed operator Stop", {
        resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
      })).toMatchObject({ id: oldRun.id, status: "succeeded" });
      expect(await snapshot()).toEqual(before);
    }
    expect(deps.getAgent).not.toHaveBeenCalled();
    expect(deps.envOrchestrator.releaseForRun).not.toHaveBeenCalled();
    expect(await control.cancelRunInternal(currentRun.id, "Stop the current phase", {
      resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
    })).toMatchObject({ id: currentRun.id, status: "cancelled" });
    expect((await db.select().from(caseHandoffs).orderBy(caseHandoffs.version)).map(row => row.state))
      .toEqual(["delivered", "cancelled"]);
    expect((await db.select().from(caseEvents)).filter(event => event.kind === "handoff_cancelled"))
      .toHaveLength(1);
  });

  async function boardTerminalFixture(requestedWhile: "idle" | "running", runtime: "legacy" | "native" = "legacy",
    options: { staleCheckout?: boolean } = {}) {
    const { company, agent } = await fixture();
    const [oldRun] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id,
      status: "succeeded", runtimeMode: "legacy", runtimeModeResolvedAt: new Date(), finishedAt: new Date() }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Board completion intent", status: "in_progress",
      assigneeAgentId: agent.id }).returning();
    const [caseRow] = await db.insert(cases).values({ companyId: company.id, caseNumber: 1, identifier: `CASE-${randomUUID()}`,
      caseType: "work", title: issue.title, workIssueId: issue.id, status: "in_progress", phase: "verification" }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, oldRun.id));
    await instanceSettingsService(db).updateExperimental({ enableCases: true });
    const startRun = async () => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id,
        nativeIssueId: runtime === "native" ? issue.id : null, contextSnapshot: { issueId: issue.id },
        status: runtime === "native" ? "failed" : "running", runtimeMode: runtime, runtimeModeResolvedAt: new Date(),
        ...(options.staleCheckout ? { executionStage: "preparing" } : {}) }).returning();
      await db.update(issues).set({ executionRunId: run.id, checkoutRunId: options.staleCheckout ? oldRun.id : run.id }).where(eq(issues.id, issue.id));
      if (runtime === "native") await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: company.id,
        issueId: issue.id, phase: "retryable_failure", nextAttemptAt: new Date(Date.now() + 30_000) });
      return run;
    };
    let run = requestedWhile === "running" ? await startRun() : null;
    // Exercise the actual board operation: its sourceRunId is deliberately NULL,
    // including when an agent execution already owns the primary task.
    const receipt = await caseHandoffService(db).handoff(company.id, { type: "board", source: "local_implicit" }, {
      idempotencyKey: randomUUID(), case: { id: caseRow.id }, to: "done", instructions: "Close the case after accepted task completion",
      expectedHandoffVersion: 0, expectedIssueStatusVersion: issue.statusVersion,
    });
    run ??= await startRun();
    expect((await db.select().from(caseHandoffs).where(eq(caseHandoffs.id, receipt.handoffId)))[0])
      .toMatchObject({ sourceRunId: null, destinationKind: "done", state: "awaiting_completion" });
    return { company, agent, issue, caseRow, oldRun, run, receipt };
  }

  it.each(["idle", "running"] as const)("only current Stop cancels board terminal intent accepted while %s", async requestedWhile => {
    const f = await boardTerminalFixture(requestedWhile);
    const snapshot = async () => ({
      handoffs: await db.select().from(caseHandoffs), tasks: await db.select().from(issues), cases: await db.select().from(cases),
      currentRun: await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id)),
      events: await db.select().from(caseEvents).orderBy(caseEvents.id), activity: await db.select().from(activityLog).orderBy(activityLog.id),
    });
    const before = await snapshot(), control = createHeartbeatRunControl(db, callbacks(db));
    const stop = { resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" } };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await control.cancelRunInternal(f.oldRun.id, "Delayed old Stop", stop)).toMatchObject({ status: "succeeded" });
      expect(await snapshot()).toEqual(before);
    }
    expect(await control.cancelRunInternal(f.run.id, "Current Stop", stop)).toMatchObject({ status: "cancelled" });
    expect((await snapshot()).handoffs[0]).toMatchObject({ state: "cancelled", completedAt: null });
    await issueService(db).update(f.issue.id, { status: "done" });
    expect((await snapshot()).cases[0]).toMatchObject({ status: "in_progress", phase: "verification", completedAt: null });
    expect((await snapshot()).events.filter(event => event.kind === "handoff_cancelled")).toHaveLength(1);
    expect((await snapshot()).events.filter(event => event.kind === "handoff_completed")).toHaveLength(0);
  });

  it.each([false, true])("cancels board terminal intent with current failed native retry Stop (correlated=%s)", async correlated => {
    const f = await boardTerminalFixture("running", "native"), control = createHeartbeatRunControl(db, callbacks(db));
    const stop = { resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
      ...(correlated ? { cancellationRequestId: randomUUID(), cancellationRequestedByUserId: "operator" } : {}) };
    expect(await control.cancelRunInternal(f.run.id, "Stop the current native retry", stop)).toMatchObject({ status: "cancelled" });
    expect((await db.select().from(caseHandoffs).where(eq(caseHandoffs.id, f.receipt.handoffId)))[0])
      .toMatchObject({ state: "cancelled", completedAt: null });
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id)))[0])
      .toMatchObject({ phase: "terminal_failure", failureCode: "native_retry_cancelled", nextAttemptAt: null });
    await issueService(db).update(f.issue.id, { status: "done" });
    expect((await db.select().from(cases).where(eq(cases.id, f.caseRow.id)))[0])
      .toMatchObject({ status: "in_progress", phase: "verification", completedAt: null });
  });

  it.each([false, true])("discards rolled-back native Stop claims and activity before retry (authority revoked=%s)", async revokeAuthority => {
    const f = await boardTerminalFixture("running", "native");
    const requestId = randomUUID(), deps = callbacks(db);
    vi.mocked(publishLiveEvent).mockClear();
    const transact = db.transaction.bind(db);
    let injected = false;
    const transaction = vi.spyOn(db, "transaction").mockImplementationOnce(async (operation, config) => {
      try {
        return await transact(async tx => {
          const result = await operation(tx);
          const [claimed] = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
          expect(claimed.resultJson?.startupCancellation).toMatchObject({ cancellationRequestId: requestId });
          expect(claimed.resultJson?.executionCancellation).toMatchObject({ state: "requested" });
          expect((await tx.select().from(caseHandoffs).where(eq(caseHandoffs.id, f.receipt.handoffId)))[0].state).toBe("cancelled");
          expect((await tx.select().from(activityLog).where(eq(activityLog.companyId, f.company.id)))
            .filter(row => row.action === "case.handoff_cancelled")).toHaveLength(1);
          expect(deps.getAgent).not.toHaveBeenCalled();
          injected = true;
          await tx.execute(sql`do $$ begin raise exception using errcode = '40P01', message = 'Deadlock after native Stop claim'; end $$`);
          return result;
        }, config);
      } catch (error) {
        if (injected && revokeAuthority) await db.update(nativeRunFinalizations)
          .set({ phase: "terminal_failure", failureCode: "retry_authority_revoked", nextAttemptAt: null })
          .where(eq(nativeRunFinalizations.runId, f.run.id));
        throw error;
      }
    });
    try {
      const stopping = createHeartbeatRunControl(db, deps).cancelRunInternal(f.run.id, "Retry native Stop", {
        resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
        cancellationRequestId: requestId, cancellationRequestedByUserId: "operator",
      });
      if (revokeAuthority) {
        await expect(stopping).rejects.toMatchObject({ status: 409 });
        expect(await deps.getRun(f.run.id)).toMatchObject({ status: "failed", resultJson: null });
        expect(deps.getAgent).not.toHaveBeenCalled();
        expect(deps.options.closeWarmNativeSessionsForRun).not.toHaveBeenCalled();
        expect(deps.envOrchestrator.releaseForRun).not.toHaveBeenCalled();
      } else {
        await expect(stopping).resolves.toMatchObject({ status: "cancelled" });
        expect((await deps.getRun(f.run.id))?.resultJson?.startupCancellation).toMatchObject({ cancellationRequestId: requestId });
      }
      expect(injected).toBe(true);
      expect(transaction.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect((await db.select().from(caseHandoffs).where(eq(caseHandoffs.id, f.receipt.handoffId)))[0].state)
        .toBe(revokeAuthority ? "awaiting_completion" : "cancelled");
      const expected = revokeAuthority ? 0 : 1;
      expect((await db.select().from(activityLog).where(eq(activityLog.companyId, f.company.id)))
        .filter(row => row.action === "case.handoff_cancelled")).toHaveLength(expected);
      expect(vi.mocked(publishLiveEvent).mock.calls.map(([event]) => event)
        .filter(event => event.companyId === f.company.id && event.type === "activity.logged"
          && event.payload?.action === "case.handoff_cancelled")).toHaveLength(expected);
      expect(terminateLocalService).not.toHaveBeenCalled();
    } finally { transaction.mockRestore(); }
  });

  it("stops current preparing execution despite a prior terminal checkout when cancelling board intent", async () => {
    // Queue admission binds the new execution before preparation adopts its
    // predecessor's checkout. The execution owner is authoritative in this gap.
    const f = await boardTerminalFixture("running", "legacy", { staleCheckout: true });
    const control = createHeartbeatRunControl(db, callbacks(db));
    const stop = { resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" } };
    expect(await control.cancelRunInternal(f.oldRun.id, "Stop the previous checkout", stop)).toMatchObject({ status: "succeeded" });
    expect((await db.select().from(caseHandoffs).where(eq(caseHandoffs.id, f.receipt.handoffId)))[0])
      .toMatchObject({ state: "awaiting_completion", cancelledAt: null });
    expect(await control.cancelRunInternal(f.run.id, "Stop current preparation", stop)).toMatchObject({ status: "cancelled" });
    expect((await db.select().from(caseHandoffs).where(eq(caseHandoffs.id, f.receipt.handoffId)))[0])
      .toMatchObject({ state: "cancelled", completedAt: null });
    await issueService(db).update(f.issue.id, { status: "done" });
    expect((await db.select().from(cases).where(eq(cases.id, f.caseRow.id)))[0])
      .toMatchObject({ status: "in_progress", phase: "verification", completedAt: null });
  });

  it.each(["legacy", "native"] as const)("does not let an older cancellable %s execution cancel the current board terminal intent", async runtime => {
    const f = await boardTerminalFixture("running");
    await db.update(heartbeatRuns).set({ status: runtime === "native" ? "failed" : "running", runtimeMode: runtime,
      nativeIssueId: runtime === "native" ? f.issue.id : null, finishedAt: null }).where(eq(heartbeatRuns.id, f.oldRun.id));
    if (runtime === "native") await db.insert(nativeRunFinalizations).values({ runId: f.oldRun.id, companyId: f.company.id,
      issueId: f.issue.id, phase: "retryable_failure", nextAttemptAt: new Date(Date.now() + 30_000) });
    const control = createHeartbeatRunControl(db, callbacks(db));
    expect(await control.cancelRunInternal(f.oldRun.id, "Stop the superseded execution", {
      resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
    })).toMatchObject({ id: f.oldRun.id, status: "cancelled" });
    expect((await db.select().from(caseHandoffs).where(eq(caseHandoffs.id, f.receipt.handoffId)))[0])
      .toMatchObject({ sourceRunId: null, state: "awaiting_completion", cancelledAt: null });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id)))[0])
      .toMatchObject({ status: "running", resultJson: null });
    await issueService(db).update(f.issue.id, { status: "done" });
    expect((await db.select().from(cases).where(eq(cases.id, f.caseRow.id)))[0])
      .toMatchObject({ status: "done", phase: "done", completedAt: expect.any(Date) });
  });

  it.each(["confirmed", "missing", "wrong_allocation", "unacknowledged", "still_running", "wrong_intent"] as const)("publishes native Stop acknowledgement only after exact remote containment: %s", async proof => {
    const { company, agent } = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Save work after Stop", assigneeAgentId: agent.id }).returning();
    const runId = randomUUID(), leaseId = randomUUID(), providerLeaseId = randomUUID();
    const [run] = await db.insert(heartbeatRuns).values({ id: runId, companyId: company.id, agentId: agent.id,
      nativeIssueId: issue.id, runtimeMode: "native", status: proof === "still_running" ? "running" : "cancelled", finishedAt: proof === "still_running" ? null : new Date(),
      resultJson: { executionCancellation: { state: "requested", requestedAt: new Date().toISOString() },
        cancelledByActorType: "user", cancelledByUserId: "operator", nativeCancellation: {
          schema: "paperclip.native-cancellation.v1", runId: proof === "wrong_intent" ? randomUUID() : runId, companyId: company.id, issueId: issue.id,
          scope: "run", reasonCode: "cancellation_run_only", dispatchState: proof === "unacknowledged" ? "pending" : "acknowledged", dispatched: true,
          intentAuditId: randomUUID(), acknowledgementAuditId: randomUUID(),
        }, workspaceRestoreFailure: "restore_failed", workspaceRestoreRecovery: {
          schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [leaseId],
        } },
    }).returning();
    const receipt = { schema: "paperclip.remote-termination.v1", companyId: company.id, runId, leaseId,
      provider: "daytona", providerLeaseId: proof === "wrong_allocation" ? randomUUID() : providerLeaseId,
      state: "stopped", confirmedAt: new Date().toISOString() };
    await db.insert(environmentLeases).values({ id: leaseId, companyId: company.id, issueId: issue.id, heartbeatRunId: runId,
      provider: "daytona", providerLeaseId, status: proof === "missing" ? "active" : "released", leasePolicy: "retain_on_failure",
      releasedAt: proof === "missing" ? null : new Date(), cleanupStatus: proof === "missing" ? null : "success",
      metadata: proof === "missing" ? {} : { remoteExecutionTermination: receipt } });
    const control = createHeartbeatRunControl(db, callbacks(db));
    vi.mocked(publishLiveEvent).mockClear();
    await control.acknowledgeRemoteStop(run.id, company.id);
    await control.acknowledgeRemoteStop(run.id, company.id);
    const [stopped] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(stopped.resultJson?.executionCancellation).toMatchObject({ state: proof === "confirmed" ? "acknowledged" : "requested" });
    if (proof === "confirmed") expect(stopped.resultJson?.executionCancellation).toMatchObject({ proof: "provider_termination_receipt" });
    expect(stopped.resultJson?.workspaceRestoreFailure).toBe("restore_failed");
    expect(stopped.resultJson?.workspaceRestoreRecovery).toMatchObject({ leaseIds: [leaseId] });
    expect(vi.mocked(publishLiveEvent).mock.calls).toEqual(proof === "confirmed" ? [[{
      companyId: company.id,
      type: "heartbeat.run.status",
      payload: expect.objectContaining({ runId, agentId: agent.id, status: "cancelled" }),
    }]] : []);
  });

  it.each(["confirmed", "missing_process_stop", "later_start", "missing_terminal", "unproven_terminal",
    "foreign_terminal", "foreign_binding", "missing_placement", "unexpected_lease", "running_pid",
    "wrong_intent", "pending_ack", "unresolved_mode", "missing_hash", "wrong_hash", "malformed_terminal",
    "race_event_start", "race_profile_binding", "race_benign_event",
    "natural_completed", "natural_cancelled", "natural_error", "natural_expired",
    "mismatched_terminal_status", "local_failure", "unproven_cancelled",
    "pre_stop_completed", "pre_stop_cancelled", "pre_stop_error", "pre_stop_expired", "pre_stop_interrupted",
    "pre_stop_later_turn", "pre_stop_unproven",
  ] as const)("publishes an API-only native Stop only after its exact provider and controller stopped: %s", async proof => {
    const { company, agent } = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "API-only Stop", assigneeAgentId: agent.id }).returning();
    const runId = randomUUID(), sessionId = randomUUID(), runnerId = randomUUID();
    const recordedAt = new Date(Date.now() - 1_000).toISOString();
    const nativeExecutionInput = buildNativeExecutionInput({ companyId: company.id, agentId: agent.id,
      runId: proof === "foreign_binding" ? randomUUID() : runId, provider: "cursor_cloud", model: "explicit-model",
      cursorCloud: { schema: "paperclip.cursor-cloud.config.v1", repos: [{ url: "https://github.com/example/qualification" }] },
      issue: { id: issue.id, identifier: "RC-1", title: issue.title, description: null, workMode: "standard" },
      taskPrompt: "Stop the foreground command", normalizedSessionId: sessionId,
      workspace: { id: randomUUID(), cwd: "/private/controller", repoUrl: null, repoRef: null, branchName: null },
      completionContract: { id: randomUUID(), sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Stop the foreground command", criteria: [{ id: "objective", requirement: "Stop the foreground command" }] } },
      runtimeContext: nativeRuntimeContextFixture(),
    });
    const profile = { backend: "cursor_cloud_api", nativeExecutionInput,
      ...(proof === "missing_placement" ? {} : { executionPlacement: { kind: "provider_api", provider: "cursor_cloud", controller: "paperclip" } }) };
    const [run] = await db.insert(heartbeatRuns).values({ id: runId, companyId: company.id, agentId: agent.id,
      nativeIssueId: issue.id, runtimeMode: proof === "unresolved_mode" ? "legacy" : "native", driverKind: "cursor_cloud_api",
      nativeSessionId: sessionId, runnerInstanceId: runnerId, runnerProfileJson: profile,
      status: "cancelled", finishedAt: new Date(), processPid: proof === "running_pid" ? process.pid : null,
      resultJson: { executionCancellation: { state: "requested", requestedAt: recordedAt },
        cancelledByActorType: "user", cancelledByUserId: "operator", nativeCancellation: {
          schema: "paperclip.native-cancellation.v1", runId: proof === "wrong_intent" ? randomUUID() : runId,
          companyId: company.id, issueId: issue.id, scope: "run", reasonCode: "cancellation_run_only",
          dispatchState: proof === "pending_ack" ? "pending" : "acknowledged", dispatched: true,
          effects: ["release_run_resources"], recordedAt, acknowledgedAt: new Date().toISOString(),
          intentAuditId: randomUUID(), acknowledgementAuditId: randomUUID(),
        } },
    }).returning();
    if (proof === "unexpected_lease") await db.insert(environmentLeases).values({ companyId: company.id, issueId: issue.id,
      heartbeatRunId: runId, provider: "local", status: "released", leasePolicy: "retain_on_failure",
      releasedAt: new Date(), cleanupStatus: "success" });
    if (proof !== "missing_terminal") {
      const preStop = proof.startsWith("pre_stop_");
      const terminalProof = proof === "pre_stop_later_turn" || proof === "pre_stop_unproven" ? "natural_completed"
        : preStop ? `natural_${proof.slice("pre_stop_".length)}` : proof;
      const terminalAt = preStop ? new Date(Date.parse(recordedAt) - 1_000) : new Date();
      const terminalType = terminalProof === "natural_cancelled" || terminalProof === "unproven_cancelled" ? "turn.cancelled"
        : ["natural_error", "natural_expired", "local_failure"].includes(terminalProof) ? "turn.failed"
        : terminalProof === "natural_completed" || terminalProof === "mismatched_terminal_status" ? "turn.completed" : "turn.interrupted";
      const terminalError = terminalProof === "natural_error" ? { code: "cursor_cloud_error", message: "Cursor Cloud run failed" }
        : terminalProof === "natural_expired" ? { code: "cursor_cloud_expired", message: "Cursor Cloud run expired" }
        : terminalProof === "local_failure" ? { code: "process_lost", message: "Synthetic local process loss" } : null;
      const event = { schema: "paperclip.prp.event.v1", schemaVersion: 1, eventType: terminalType,
        sourceKind: "runner", sourceInstanceId: runnerId, sourceEventId: `${runnerId}:${runId}:1`, sourceSeq: 1,
        runId, turnId: "api-stop-turn", normalizedSessionId: proof === "foreign_terminal" ? randomUUID() : sessionId,
        emittedAt: terminalAt.toISOString(), priority: 1,
        payload: { status: terminalProof === "mismatched_terminal_status" ? "interrupted" : terminalType.slice("turn.".length), error: terminalError,
          ...(terminalProof === "natural_cancelled" ? { providerTerminalState: "completed", reason: "cancelled_after_provider_completed" } : {}),
          ...(terminalProof === "unproven_cancelled" ? { providerTerminalState: "unknown", reason: "operator_cancel_requested" } : {}),
          ...(proof === "unproven_terminal" || proof === "pre_stop_unproven" ? { providerTerminalObserved: false } : {}) } };
      await appendHeartbeatRunEvent(db, { companyId: company.id, agentId: agent.id, runId,
        eventType: event.eventType, payload: { prpEvent: event }, nativeSource: {
          sourceInstanceId: runnerId, sourceEventId: event.sourceEventId, sourceSeq: 1,
          protocolSchemaVersion: 1, canonicalPayload: event,
        } });
      if (preStop) await db.update(heartbeatRunEvents).set({ createdAt: terminalAt }).where(eq(heartbeatRunEvents.runId, runId));
      if (proof === "pre_stop_later_turn") {
        const later = { ...event, eventType: "turn.started", sourceEventId: `${runnerId}:${runId}:2`, sourceSeq: 2,
          turnId: "later-api-turn", emittedAt: new Date().toISOString(), payload: { status: "running" } };
        await appendHeartbeatRunEvent(db, { companyId: company.id, agentId: agent.id, runId,
          eventType: later.eventType, payload: { prpEvent: later }, nativeSource: {
            sourceInstanceId: runnerId, sourceEventId: later.sourceEventId, sourceSeq: 2,
            protocolSchemaVersion: 1, canonicalPayload: later,
          } });
      }
      if (["missing_hash", "wrong_hash", "malformed_terminal"].includes(proof)) {
        const malformed = { ...event, priority: undefined };
        await db.update(heartbeatRunEvents).set({
          sourcePayloadSha256: proof === "missing_hash" ? null : proof === "wrong_hash" ? "0".repeat(64) : nativeSha256(malformed),
          ...(proof === "malformed_terminal" ? { payload: { prpEvent: malformed } } : {}),
        }).where(eq(heartbeatRunEvents.runId, runId));
      }
    }
    const control = createHeartbeatRunControl(db, callbacks(db));
    vi.mocked(publishLiveEvent).mockClear();
    if (proof === "confirmed") {
      await control.acknowledgeRemoteStop(run.id, company.id);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]
        .resultJson?.executionCancellation).toMatchObject({ state: "requested" });
      expect(publishLiveEvent).not.toHaveBeenCalled();
    }
    if (proof !== "missing_process_stop") await appendHeartbeatRunEvent(db, { companyId: company.id,
      agentId: agent.id, runId, eventType: "native.local_process_stopped", payload: { processPid: 424242, processGroupId: 424242 } });
    if (proof === "later_start") await appendHeartbeatRunEvent(db, { companyId: company.id,
      agentId: agent.id, runId, eventType: "native.process_start_requested", payload: { targetKind: "local" } });
    if (proof.startsWith("race_")) {
      const actual = await vi.importActual<typeof import("../acknowledged-native-stop.js")>("../acknowledged-native-stop.js");
      vi.mocked(acknowledgedNativeApiStopExecutionHasStopped).mockImplementationOnce(async (...args) => {
        const proven = await actual.acknowledgedNativeApiStopExecutionHasStopped(...args);
        expect(proven).toBe(true);
        if (proof === "race_event_start" || proof === "race_benign_event") {
          const [before] = await db.select({ cursor: heartbeatRuns.nextEventSeq }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
          await appendHeartbeatRunEvent(db, { companyId: company.id, agentId: agent.id, runId,
            eventType: proof === "race_event_start" ? "native.process_start_requested" : "lifecycle",
            payload: proof === "race_event_start" ? { targetKind: "local" } : { reason: "synthetic finalization log" } });
          const [after] = await db.select({ cursor: heartbeatRuns.nextEventSeq }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
          expect(after.cursor).toBe(before.cursor + 1);
        } else {
          await db.update(heartbeatRuns).set({ runnerProfileJson: {
            ...profile,
            nativeExecutionInput: { ...nativeExecutionInput, binding: { ...nativeExecutionInput.binding, issueId: randomUUID() } },
          } }).where(eq(heartbeatRuns.id, runId));
        }
        return proven;
      });
    }
    await control.acknowledgeRemoteStop(run.id, company.id);
    if (proof === "race_benign_event") expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]
      .resultJson?.executionCancellation).toMatchObject({ state: "acknowledged" });
    await control.acknowledgeRemoteStop(run.id, company.id);
    const [stopped] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    const acknowledged = ["confirmed", "race_benign_event", "natural_completed", "natural_cancelled", "natural_error", "natural_expired",
      "pre_stop_completed", "pre_stop_cancelled", "pre_stop_error", "pre_stop_expired", "pre_stop_interrupted"].includes(proof);
    expect(stopped.resultJson?.executionCancellation).toMatchObject({ state: acknowledged ? "acknowledged" : "requested" });
    if (acknowledged) expect(stopped.resultJson?.executionCancellation).toMatchObject({ proof: "provider_api_stop_receipt" });
    expect(vi.mocked(publishLiveEvent).mock.calls).toEqual(acknowledged ? [[{
      companyId: company.id,
      type: "heartbeat.run.status",
      payload: expect.objectContaining({ runId, agentId: agent.id, status: "cancelled" }),
    }]] : []);
    if (acknowledged) {
      const payload = vi.mocked(publishLiveEvent).mock.calls[0]![0].payload;
      expect(payload).not.toHaveProperty("resultJson");
      expect(payload).not.toHaveProperty("executionCancellation");
      expect(payload).not.toHaveProperty("runnerProfileJson");
    }
  });

  it("keeps pre-Stop input pending until a later user message authorizes one continuation", async () => {
    const { company, agent } = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Retain my direction after Stop",
      status: "in_progress", assigneeAgentId: agent.id }).returning();
    const runId = randomUUID(), stoppedAt = new Date();
    const [run] = await db.insert(heartbeatRuns).values({ id: runId, companyId: company.id, agentId: agent.id,
      nativeIssueId: issue.id, runtimeMode: "native", status: "cancelled", finishedAt: stoppedAt, processPid: 2_000_000_000,
      resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator", nativeCancellation: {
        schema: "paperclip.native-cancellation.v1", runId, companyId: company.id, issueId: issue.id,
        scope: "run", reasonCode: "cancellation_run_only", dispatchState: "acknowledged", dispatched: true,
        intentAuditId: randomUUID(), acknowledgementAuditId: randomUUID(),
      } },
    }).returning();
    await db.insert(nativeRunFinalizations).values({ runId, companyId: company.id, issueId: issue.id,
      phase: "terminal_failure", failureCode: "native_retry_cancelled" });
    const [earlier] = await db.insert(issueComments).values({ companyId: company.id, issueId: issue.id,
      authorType: "user", authorUserId: "operator", body: "Keep my changed label", createdAt: new Date(stoppedAt.getTime() - 1000) }).returning();
    const payload = (ids: string[]) => withQueuedCommentIdsInWakePayload({ issueId: issue.id, commentId: ids.at(-1),
      _paperclipWakeContext: { issueId: issue.id, wakeReason: "issue_commented", wakeCommentId: ids.at(-1), wakeCommentIds: ids } }, ids);
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: company.id, agentId: agent.id,
      source: "on_demand", reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: "operator", payload: payload([earlier.id]) }).returning();
    const deps = callbacks(db), control = createHeartbeatRunControl(db, deps);
    await control.resumeRemoteStopComments(run);
    expect(deps.enqueueWakeup).not.toHaveBeenCalled();
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id)))[0])
      .toMatchObject({ status: "deferred_issue_execution", runId: null });
    const [later] = await db.insert(issueComments).values({ companyId: company.id, issueId: issue.id,
      authorType: "user", authorUserId: "operator", body: "Resume the same task", createdAt: new Date(stoppedAt.getTime() + 1000) }).returning();
    await db.update(agentWakeupRequests).set({ payload: payload([earlier.id, later.id]) }).where(eq(agentWakeupRequests.id, wake.id));
    await control.resumeRemoteStopComments(run);
    expect(deps.enqueueWakeup).toHaveBeenCalledExactlyOnceWith(agent.id, expect.objectContaining({ requestedByActorType: "user",
      requestedByActorId: "operator", queuedCommentRequestId: wake.id,
      payload: expect.objectContaining({ _paperclipWakeContext: expect.objectContaining({ wakeCommentIds: [earlier.id, later.id] }) }),
    }), wake.id);
  });

  it.each(["ephemeral", "reuse_by_environment"] as const)("keeps %s cancellation eligible for retention when teardown loses the task lock", async leasePolicy => {
    const { company, agent } = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Retain cancelled work",
      status: "in_progress", assigneeAgentId: agent.id }).returning();
    const runId = randomUUID(), leaseId = randomUUID(), providerLeaseId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: company.id, agentId: agent.id,
      issueId: issue.id, nativeIssueId: issue.id, runtimeMode: "native", status: "cancelled", finishedAt: new Date(),
      runnerProfileJson: { nativeWorkspaceSync: { schema: "paperclip.native-workspace-sync/v3", state: "prepared",
        descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64), finalHostSha256: null,
        workspaceId: randomUUID(), leaseId, providerLeaseId, remoteCwd: "/work", resourceDisposition: "destroy" } },
      resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator", nativeCancellation: {
        schema: "paperclip.native-cancellation.v1", runId, companyId: company.id, issueId: issue.id,
        scope: "run", reasonCode: "cancellation_run_only", dispatchState: "acknowledged", dispatched: true,
        intentAuditId: randomUUID(), acknowledgementAuditId: randomUUID(),
      } },
    });
    await db.insert(nativeRunFinalizations).values({ runId, companyId: company.id, issueId: issue.id,
      phase: "terminal_failure", failureCode: "native_retry_cancelled" });
    await db.insert(environmentLeases).values({ id: leaseId, companyId: company.id, heartbeatRunId: runId,
      issueId: issue.id, provider: "daytona", providerLeaseId, status: "active", leasePolicy,
      metadata: { driver: "sandbox", pluginId: randomUUID(), sandboxProviderPlugin: true, remoteCwd: "/work" } });
    await db.insert(heartbeatRunEvents).values({ companyId: company.id, runId, agentId: agent.id, seq: 1,
      eventType: "native.process_start_requested", stream: "system", level: "info", message: "Runner launch requested" });
    const deps = callbacks(db), control = createHeartbeatRunControl(db, deps);
    let ready!: () => void, release!: () => void;
    const acquired = new Promise<void>(resolve => { ready = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const holding = db.transaction(async tx => {
      await tx.select().from(issues).where(eq(issues.id, issue.id)).for("update");
      ready(); await released;
    });
    await acquired;
    try {
      await control.releaseEnvironmentLeasesForRun({ runId, companyId: company.id, agentId: agent.id,
        status: "cancelled", providerResourceDisposition: "stop_and_retain" });
      expect(deps.envOrchestrator.releaseForRun).not.toHaveBeenCalled();
      expect((await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId)))[0])
        .toMatchObject({ status: "active", leasePolicy, metadata: expect.objectContaining({ releaseDeferral: expect.objectContaining({
          reason: "workspace_retention_busy", attempts: 1, providerResourceDisposition: "stop_and_retain" }) }) });
    } finally { release(); await holding; }
    await preserveCancelledNativeWorkspaces(db);
    expect((await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId)))[0])
      .toMatchObject({ status: "pending_cleanup", leasePolicy: "retain_on_failure" });
    await control.releaseEnvironmentLeasesForRun({ runId, companyId: company.id, agentId: agent.id,
      status: "cancelled", providerResourceDisposition: "destroy" });
    expect(deps.envOrchestrator.releaseForRun).toHaveBeenCalledWith(expect.objectContaining({
      heartbeatRunId: runId, providerResourceDisposition: "stop_and_retain",
    }));
    expect(deps.options.closeWarmNativeSessionsForRun).not.toHaveBeenCalled();
    expect((await deps.getRun(runId))?.status).toBe("cancelled");
    expect((await db.select().from(issues).where(eq(issues.id, issue.id)))[0].status).toBe("in_progress");
  }, 15_000);

  async function deferralFixture(runtimeMode: "legacy" | "native") {
    const { company, agent } = await fixture();
    const runId = randomUUID(), leaseId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: company.id, agentId: agent.id, runtimeMode,
      status: "cancelled", finishedAt: new Date() });
    await db.insert(environmentLeases).values({ id: leaseId, companyId: company.id, heartbeatRunId: runId,
      provider: "daytona", providerLeaseId: randomUUID(), status: "active", leasePolicy: "ephemeral",
      metadata: { driver: "sandbox", pluginId: randomUUID(), sandboxProviderPlugin: true } });
    if (runtimeMode === "native") await db.insert(heartbeatRunEvents).values({ companyId: company.id, runId, agentId: agent.id,
      seq: 1, eventType: "native.process_start_requested", stream: "system", level: "info", message: "Runner launch requested" });
    const deferral = async () => (await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId)))[0]!
      .metadata?.releaseDeferral as { reason: string; attempts: number; retryAt: string; providerResourceDisposition: string | null };
    return { company, agent, runId, deferral };
  }

  it("records a failed release with its disposition and a growing retry time", async () => {
    const { company, agent, runId, deferral } = await deferralFixture("legacy");
    const deps = callbacks(db);
    vi.mocked(deps.envOrchestrator.releaseForRun).mockResolvedValue({ released: [], errors: [{ leaseId: "*", error: new Error("provider down") }] });
    const control = createHeartbeatRunControl(db, deps);
    const before = Date.now();
    await control.releaseEnvironmentLeasesForRun({ runId, companyId: company.id, agentId: agent.id, status: "cancelled" });
    const first = await deferral();
    expect(first).toMatchObject({ reason: "release_failed", attempts: 1, providerResourceDisposition: null });
    expect(Date.parse(first.retryAt) - before).toBeGreaterThanOrEqual(30_000);
    expect(Date.parse(first.retryAt) - before).toBeLessThan(40_000);
    await control.releaseEnvironmentLeasesForRun({ runId, companyId: company.id, agentId: agent.id, status: "cancelled" });
    const second = await deferral();
    expect(second).toMatchObject({ reason: "release_failed", attempts: 2 });
    expect(Date.parse(second.retryAt) - before).toBeGreaterThanOrEqual(60_000);
  });

  it("never gives up on a failing release: hourly retries after the fast backoff, then release and wake the stopping agent", async () => {
    const { company, agent, runId, deferral } = await deferralFixture("legacy");
    const leaseId = (await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, runId)))[0]!.id;
    await db.update(agents).set({ lifecycleState: "terminating", lifecycleOperation: { id: randomUUID(), hostComplete: false,
      completedPluginIds: [], attempts: 3, retryAt: new Date(Date.now() + 60_000).toISOString() } }).where(eq(agents.id, agent.id));
    const deps = callbacks(db);
    let outageCalls = 0;
    vi.mocked(deps.envOrchestrator.releaseForRun).mockImplementation(async () => {
      outageCalls += 1;
      return { released: [], errors: [{ leaseId: "*", error: new Error("provider down") }] };
    });
    const control = createHeartbeatRunControl(db, deps);
    const fastSteps = LEASE_RELEASE_FAST_ATTEMPTS;
    const dueRetriesInThreeHours = fastSteps + 3;
    let firstFailure: string | undefined;
    for (let attempt = 1; attempt <= dueRetriesInThreeHours; attempt++) {
      const before = Date.now();
      await control.releaseEnvironmentLeasesForRun({ runId, companyId: company.id, agentId: agent.id, status: "cancelled" });
      const current = await deferral() as Record<string, unknown> & { retryAt: string };
      firstFailure ??= current.failingSince as string;
      expect(current).toMatchObject({ reason: "release_failed", attempts: attempt, failingSince: firstFailure });
      const delay = Date.parse(current.retryAt) - before;
      if (attempt > fastSteps) expect(delay).toBeGreaterThanOrEqual(LEASE_RELEASE_SLOW_RETRY_MS - 1_000);
      else expect(delay).toBeLessThanOrEqual(15 * 60_000 + 1_000);
    }
    expect(outageCalls).toBe(dueRetriesInThreeHours);
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("environment_lease_release_deferred:release_failed");
    vi.mocked(deps.envOrchestrator.releaseForRun).mockImplementation(async () => {
      await db.update(environmentLeases).set({ status: "expired", releasedAt: new Date(), cleanupStatus: "success" })
        .where(eq(environmentLeases.id, leaseId));
      return { released: [{} as never], errors: [] };
    });
    await control.releaseEnvironmentLeasesForRun({ runId, companyId: company.id, agentId: agent.id, status: "cancelled" });
    expect((await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId)))[0]!.status).toBe("expired");
    expect((await db.select().from(agents).where(eq(agents.id, agent.id)))[0]!.lifecycleOperation).not.toHaveProperty("retryAt");
  });

  it("records a destroy held back by a busy warm session", async () => {
    const { company, agent, runId, deferral } = await deferralFixture("native");
    const deps = callbacks(db);
    deps.options.closeWarmNativeSessionsForRun.mockResolvedValue({ closed: 0, busy: 1, failed: 0 });
    await createHeartbeatRunControl(db, deps).releaseEnvironmentLeasesForRun({ runId, companyId: company.id,
      agentId: agent.id, status: "cancelled", providerResourceDisposition: "destroy" });
    expect(deps.envOrchestrator.releaseForRun).not.toHaveBeenCalled();
    expect(await deferral()).toMatchObject({ reason: "warm_session_busy", attempts: 1, providerResourceDisposition: "destroy" });
  });

  it("scopes warm native session closing to the run's own providerLeaseId when destroying a lease", async () => {
    const { company, agent } = await fixture();
    const environmentId = randomUUID();
    const runId = randomUUID();
    const providerLeaseId = `task-${randomUUID()}`;
    await db.insert(environments).values({
      id: environmentId,
      name: `Shared Plugin Environment ${environmentId}`,
      driver: "plugin",
      config: { pluginKey: "paperclip-computer", driverKey: "computer", driverConfig: {} },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: company.id,
      agentId: agent.id,
      runtimeMode: "native",
      status: "succeeded",
      finishedAt: new Date(),
    });
    await db.insert(environmentLeases).values({
      id: randomUUID(),
      companyId: company.id,
      environmentId,
      heartbeatRunId: runId,
      provider: "plugin:paperclip-computer:computer",
      providerLeaseId,
      status: "active",
      leasePolicy: "ephemeral",
      metadata: { driver: "plugin" },
    });
    await db.insert(heartbeatRunEvents).values({
      companyId: company.id,
      runId,
      agentId: agent.id,
      seq: 1,
      eventType: "native.process_start_requested",
      stream: "system",
      level: "info",
      message: "Runner launch requested",
    });

    const closeSpy = vi.mocked(closeWarmNativeSessionsForEnvironment);
    closeSpy.mockClear();
    const deps = callbacks(db);
    const control = createHeartbeatRunControl(db, { ...deps, options: {} });
    await control.releaseEnvironmentLeasesForRun({
      runId,
      companyId: company.id,
      agentId: agent.id,
      status: "succeeded",
      providerResourceDisposition: "destroy",
    });

    expect(closeSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      providerLeaseId,
      runId,
      reason: "terminal heartbeat run destroyed its environment lease",
    });
    expect(deps.envOrchestrator.releaseForRun).toHaveBeenCalledWith(expect.objectContaining({
      heartbeatRunId: runId,
      providerResourceDisposition: "destroy",
    }));

    // An active lease without a providerLeaseId still passes runId so it cannot widen
    // to another agent's warm session in the same environment.
    const unleasedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: unleasedRunId,
      companyId: company.id,
      agentId: agent.id,
      runtimeMode: "native",
      status: "succeeded",
      finishedAt: new Date(),
    });
    await db.insert(environmentLeases).values({
      id: randomUUID(),
      companyId: company.id,
      environmentId,
      heartbeatRunId: unleasedRunId,
      provider: "local",
      providerLeaseId: null,
      status: "active",
      leasePolicy: "ephemeral",
      metadata: { driver: "local" },
    });
    await db.insert(heartbeatRunEvents).values({
      companyId: company.id,
      runId: unleasedRunId,
      agentId: agent.id,
      seq: 1,
      eventType: "native.process_start_requested",
      stream: "system",
      level: "info",
      message: "Runner launch requested",
    });
    closeSpy.mockClear();
    await control.releaseEnvironmentLeasesForRun({
      runId: unleasedRunId,
      companyId: company.id,
      agentId: agent.id,
      status: "succeeded",
      providerResourceDisposition: "destroy",
    });
    expect(closeSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      runId: unleasedRunId,
      reason: "terminal heartbeat run destroyed its environment lease",
    });
  });

  it("stops and retains a launched cancelled run's sandbox when no file retention is owed", async () => {
    const { company, agent } = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Stopped task",
      status: "in_progress", assigneeAgentId: agent.id }).returning();
    const runId = randomUUID(), leaseId = randomUUID(), providerLeaseId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: company.id, agentId: agent.id,
      issueId: issue.id, nativeIssueId: issue.id, runtimeMode: "native", status: "cancelled", finishedAt: new Date(),
      runnerProfileJson: { nativeWorkspaceSync: { schema: "paperclip.native-workspace-sync/v3", state: "prepared",
        descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64), finalHostSha256: null,
        workspaceId: randomUUID(), leaseId, providerLeaseId, remoteCwd: "/work", resourceDisposition: "destroy" } } });
    await db.insert(nativeRunFinalizations).values({ runId, companyId: company.id, issueId: issue.id,
      phase: "terminal_failure", failureCode: "native_retry_cancelled" });
    await db.insert(environmentLeases).values({ id: leaseId, companyId: company.id, heartbeatRunId: runId,
      issueId: null, provider: "daytona", providerLeaseId, status: "active", leasePolicy: "ephemeral",
      metadata: { driver: "sandbox", pluginId: randomUUID(), sandboxProviderPlugin: true, remoteCwd: "/work" } });
    await db.insert(heartbeatRunEvents).values({ companyId: company.id, runId, agentId: agent.id, seq: 1,
      eventType: "native.process_start_requested", stream: "system", level: "info", message: "Runner launch requested" });
    const deps = callbacks(db);
    await createHeartbeatRunControl(db, deps).releaseEnvironmentLeasesForRun({ runId, companyId: company.id,
      agentId: agent.id, status: "cancelled", providerResourceDisposition: "destroy" });
    expect(deps.envOrchestrator.releaseForRun).toHaveBeenCalledWith(expect.objectContaining({
      heartbeatRunId: runId, providerResourceDisposition: "stop_and_retain" }));
  });

  it("reports a missing run without entering cancellation", async () => {
    const deps = callbacks(db);
    await expect(createHeartbeatRunControl(db, deps).cancelRunInternal(randomUUID())).rejects.toThrow("Heartbeat run not found");
    expect(deps.getAgent).not.toHaveBeenCalled();
    expect(deps.setRunStatusFromLive).not.toHaveBeenCalled();
    expect(deps.appendRunEvent).not.toHaveBeenCalled();
  });

  it("joins concurrent Stop requests across factories through the shared process barrier", async () => {
    const { company, agent } = await fixture();
    const run = await liveRun(company.id, agent.id);
    const deps = callbacks(db);
    const cancellationLookup = vi.spyOn(deps.processRunCancellationSettlements, "get");
    let releaseTermination!: () => void;
    const terminating = new Promise<void>(resolve => { releaseTermination = resolve; });
    vi.mocked(terminateLocalService).mockReturnValue(terminating);
    const first = createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Stop", { terminationGraceMs: 1 });
    await vi.waitFor(() => expect(deps.processRunCancellationSettlements.has(run.id)).toBe(true));
    const second = createHeartbeatRunControl(db, deps).cancelRunInternal(run.id, "Stop again");
    await vi.waitFor(() => expect(cancellationLookup).toHaveBeenCalledTimes(2));
    expect(deps.setRunStatusFromLive).not.toHaveBeenCalled();
    expect(terminateLocalService).toHaveBeenCalledTimes(1);
    releaseTermination();
    const results = await Promise.all([first, second]);
    expect(results.map(result => result?.status)).toEqual(["cancelled", "cancelled"]);
    expect(deps.setRunStatusFromLive).toHaveBeenCalledTimes(1);
    expect(deps.appendRunEvent).toHaveBeenCalledTimes(1);
    expect(deps.finalizeAgentStatus).toHaveBeenCalledTimes(1);
    expect(deps.startNextQueuedRunForAgent).toHaveBeenCalledTimes(1);
    expect(deps.processRunCancellationSettlements.size).toBe(0);
    expect(runningProcesses.has(run.id)).toBe(false);
    expect(terminateLocalService).toHaveBeenCalledWith({ pid: 424242, processGroupId: 424242 }, { forceAfterMs: 100, signal: "SIGINT" });
  });

  it("settles every joined Stop caller with the same termination failure", async () => {
    const { company, agent } = await fixture();
    const run = await liveRun(company.id, agent.id);
    const deps = callbacks(db);
    const cancellationLookup = vi.spyOn(deps.processRunCancellationSettlements, "get");
    deps.activeRunExecutions.add(run.id);
    let rejectTermination!: (error: Error) => void;
    vi.mocked(terminateLocalService).mockReturnValue(new Promise<void>((_resolve, reject) => { rejectTermination = reject; }));
    const first = createHeartbeatRunControl(db, deps).cancelRunInternal(run.id);
    await vi.waitFor(() => expect(deps.processRunCancellationSettlements.has(run.id)).toBe(true));
    const second = createHeartbeatRunControl(db, deps).cancelRunInternal(run.id);
    const results = Promise.allSettled([first, second]);
    await vi.waitFor(() => expect(cancellationLookup).toHaveBeenCalledTimes(2));
    const failure = new Error("provider did not stop");
    rejectTermination(failure);
    expect(await results).toEqual([{ status: "rejected", reason: failure }, { status: "rejected", reason: failure }]);
    expect(terminateLocalService).toHaveBeenCalledTimes(1);
    expect(deps.processRunCancellationSettlements.size).toBe(0);
    expect(deps.failedProcessRunCancellations.get(run.id)?.error).toBe(failure);
    expect(deps.setRunStatusFromLive).not.toHaveBeenCalled();
    expect((await deps.getRun(run.id))?.status).toBe("running");
  });

  it("retains failed Stop evidence and the owned process until a later request succeeds", async () => {
    const { company, agent } = await fixture();
    const run = await liveRun(company.id, agent.id);
    const deps = callbacks(db);
    deps.activeRunExecutions.add(run.id);
    const failure = new Error("termination failed");
    vi.mocked(terminateLocalService).mockRejectedValueOnce(failure);
    await expect(createHeartbeatRunControl(db, deps).cancelRunInternal(run.id)).rejects.toBe(failure);
    expect(deps.failedProcessRunCancellations.get(run.id)).toMatchObject({ failed: true, error: failure });
    expect(deps.processRunCancellationSettlements.size).toBe(0);
    expect(runningProcesses.has(run.id)).toBe(true);
    expect((await deps.getRun(run.id))?.status).toBe("running");
    expect(deps.finalizeAgentStatus).not.toHaveBeenCalled();
    expect(await createHeartbeatRunControl(db, deps).cancelRunInternal(run.id)).toMatchObject({ status: "cancelled" });
    expect(terminateLocalService).toHaveBeenCalledTimes(2);
    // The executor still owns removal of this evidence after it observes Stop.
    expect(deps.failedProcessRunCancellations.get(run.id)?.error).toBe(failure);
  });

  async function ownedAdapterRun() {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "running", runtimeMode: "legacy", runtimeModeResolvedAt: new Date() }).returning();
    const control = createAdapterExecutionControl();
    adapterExecutionControls.set(run.id, control);
    return { run, control };
  }

  it("answers an owned adapter Stop that is still settling with a pending conflict", async () => {
    const { run, control } = await ownedAdapterRun();
    const deps = callbacks(db);
    deps.activeRunExecutions.add(run.id);
    try {
      let waitStartedAt = 0;
      vi.mocked(waitForAdapterStop).mockImplementationOnce(async () => {
        waitStartedAt = Date.now();
        throw new AdapterStopTimeoutError(60_000, { runId: run.id });
      });
      const requestedAt = Date.now();
      const error = await createHeartbeatRunControl(db, deps).cancelRunInternal(run.id).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(HttpError);
      expect(error).toMatchObject({
        status: 409,
        message: "Execution is still stopping; termination has not been verified.",
        details: { code: "adapter_stop_pending", runId: run.id },
      });
      expect(control.controller.signal.aborted).toBe(true);
      // Only a Stop that never settles is reported, from the same execution.
      expect(reportAdapterStopIfUnsettled).toHaveBeenCalledWith(control.settled, captureException,
        expect.objectContaining({ runId: run.id, adapterType: "codex_local", runtimeMode: "legacy", abortRequested: true }), control,
        { stopRequestedAt: expect.any(Number) });
      // Its report bound runs from the Stop request, before the response wait.
      const { stopRequestedAt } = vi.mocked(reportAdapterStopIfUnsettled).mock.calls.at(-1)![4]!;
      expect(stopRequestedAt).toBeGreaterThanOrEqual(requestedAt);
      expect(stopRequestedAt).toBeLessThanOrEqual(waitStartedAt);
      // A pending Stop is not a cancellation receipt.
      expect(deps.setRunStatusFromLive).not.toHaveBeenCalled();
      expect(deps.finalizeAgentStatus).not.toHaveBeenCalled();
      expect((await deps.getRun(run.id))?.status).toBe("running");
      expect(deps.failedProcessRunCancellations.has(run.id)).toBe(false);
    } finally {
      control.finish();
      adapterExecutionControls.delete(run.id);
    }
  });

  it("keeps other owned adapter Stop failures unchanged", async () => {
    const { run, control } = await ownedAdapterRun();
    const deps = callbacks(db);
    vi.mocked(reportAdapterStopIfUnsettled).mockClear();
    try {
      const failure = new Error("owner wait failed");
      vi.mocked(waitForAdapterStop).mockRejectedValueOnce(failure);
      await expect(createHeartbeatRunControl(db, deps).cancelRunInternal(run.id)).rejects.toBe(failure);
      expect(reportAdapterStopIfUnsettled).not.toHaveBeenCalled();
    } finally {
      control.finish();
      adapterExecutionControls.delete(run.id);
    }
  });

  it("deduplicates agent batches and cancels only unclaimed pending wakes", async () => {
    const { company, agent } = await fixture();
    const [otherAgent] = await db.insert(agents).values({ companyId: company.id, name: "Other agent" }).returning();
    const [finished] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "succeeded" }).returning();
    const wakes = await db.insert(agentWakeupRequests).values([
      { companyId: company.id, agentId: agent.id, source: "assignment", status: "queued" },
      { companyId: company.id, agentId: agent.id, source: "assignment", status: "deferred_issue_execution" },
      { companyId: company.id, agentId: agent.id, source: "assignment", status: "claimed" },
      { companyId: company.id, agentId: agent.id, source: "assignment", status: "queued", runId: finished.id },
      { companyId: company.id, agentId: otherAgent.id, source: "assignment", status: "queued" },
    ]).returning();
    const deps = callbacks(db);
    expect(await createHeartbeatRunControl(db, deps).cancelInvocationsForAgentsInternal([agent.id, "", agent.id], "pause")).toEqual({ agentIds: [agent.id], runsCancelled: 0, wakeupsCancelled: 2 });
    const persisted = await db.select().from(agentWakeupRequests);
    expect(wakes.map(wake => persisted.find(row => row.id === wake.id)?.status)).toEqual(["cancelled", "cancelled", "claimed", "queued", "queued"]);
  });

  it("aborts an in-flight preparation controller immediately when cancelling a preparing run", async () => {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: agent.id,
      status: "running",
      runtimeMode: "legacy",
      executionStage: "preparing",
    }).returning();
    const prepController = new AbortController();
    const unregister = registerPreparationAbortController(run.id, prepController);
    try {
      const deps = callbacks(db);
      const cancelled = await createHeartbeatRunControl(db, deps).cancelRunInternal(
        run.id,
        "Cancelled by a user",
        { resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" } },
      );
      expect(cancelled).toMatchObject({ id: run.id, status: "cancelled" });
      expect(prepController.signal.aborted).toBe(true);
      expect((prepController.signal.reason as Error).message).toBe("Cancelled by a user");
    } finally {
      unregister();
    }
  });

});
