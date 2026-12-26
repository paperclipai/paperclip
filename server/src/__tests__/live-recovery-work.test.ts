import { currentProcessSpaceHash } from "../services/controller-process-identity.js";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setImmediate as immediate, setTimeout as realDelay } from "node:timers/promises";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, closeLivenessDb, closeCheckpointDb, livenessDb,
  heartbeatRuns, heartbeatRunEvents, nativeRunFinalizations, environmentLeases, issueThreadInteractions, applyPendingMigrations,
  issueRecoveryActions, issues, activityLog, agentWakeupRequests, reconcileDatabaseWork } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { heartbeatService } from "../services/heartbeat.js";
import { notifyLiveRunRecovery, notifyLiveResourceRecovery, notifyStrandedAgentStatus } from "../services/live-run-recovery-notifications.js";
import { notifyExecutionRunWork } from "../services/execution-control-notifications.js";
import { appendHeartbeatRunEvent } from "../services/heartbeat-run-events.js";
import { writeEnvironmentCleanup } from "../services/environment-cleanup-notifications.js";
import { prepareSandboxStopAndRetain, settleStopOnlyCleanup, hasConfirmedSandboxStopAndRetain } from "../services/sandbox-stop-and-retain.js";
import { beginLegacyShutdownWorkspaceSettlement } from "../services/legacy-shutdown-workspace-settlement.js";
import { renewLegacyControllerLease, legacyControllerBootId } from "../services/legacy-controller-lease.js";
import { idleWorkSnapshot } from "../services/task-admission.js";
import { createHeartbeatRunOutput } from "../services/heartbeat/run-output.js";
import { recoveryService } from "../services/recovery/service.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { persistActivity } from "../services/activity-log.js";
import { accountRunCost } from "../services/run-cost-accounting.js";
import { persistHeartbeatRunProcessMetadata, createHeartbeatLifecycle } from "../services/heartbeat/run-lifecycle.js";
import { createAgentLifecycle, configureAgentLifecycle } from "../services/agent-lifecycle.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";
import { issueService } from "../services/issues.js";
import { nativeRetryCancellationEligible, pendingFailedNativeRetryCancellationCondition } from "../services/native-runtime/native-cancellation-request.js";
import { requestNativeQuestionRunCancellation } from "../services/native-runtime/native-question-bridge.js";
import { readNativeLocalProcessStop, releaseSettledNativeRunProcess, settleNativeRunProcess } from "../services/native-local-process-stop.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { renewNativeSessionExecutionLease } from "../services/native-runtime/native-execution-lease.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import * as nativeStopEvidence from "../services/acknowledged-native-stop.js";
import { remoteTerminationReceipt } from "../services/remote-execution-termination.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import type { LiveEvent } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";

vi.setConfig({ testTimeout: 90_000 });
import {
  advance,
  coordinator,
  db,
  deadlines,
  errors,
  extraStops,
  fixture,
  getLease,
  getRun,
  heartbeat,
  passes,
  quiet,
  setDraining,
  setHeartbeat,
  setStandby,
  start,
  timeline,
  useLiveRecoveryWorkHarness,
} from "./helpers/live-recovery-work-harness.js";

describe("residual recovery production matrix", () => {
  useLiveRecoveryWorkHarness();
  it("leaves configured idle and completed native history without a timer or SQL", async () => {
    const f = await fixture();
    const runs = await db.insert(heartbeatRuns).values(Array.from({ length: 150 }, () => ({ companyId: f.companyId,
      agentId: f.agent.id, status: "failed", runtimeMode: "native", nativeIssueId: f.issue.id, finishedAt: new Date() }))).returning();
    await db.insert(nativeRunFinalizations).values(runs.map(run => ({ companyId: f.companyId, issueId: f.issue.id, runId: run.id, phase: "committed" })));
    await start(); await quiet();
  });
  it("catches up native resultless retry debt through its real claim owner without replaying missing state", async () => {
    const f = await fixture(); await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issue.id));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agent.id,
      status: "failed", runtimeMode: "native", nativeIssueId: f.issue.id, contextSnapshot: { issueId: f.issue.id },
      finishedAt: new Date(), errorCode: "original_native_failure" }).returning();
    await db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: f.issue.id, runId: run.id,
      phase: "retryable_failure", nextAttemptAt: new Date(Date.now() - 1_000) });
    await start();
    await vi.waitFor(async () => {
      expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id)))[0])
        .toMatchObject({ phase: "terminal_failure", nextAttemptAt: null, leaseOwner: null });
    });
    expect((await getRun(run.id)).errorCode).toBe("original_native_failure");
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issue.id)))
      .toEqual([expect.objectContaining({ ownerType: "board", status: "active" })]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(1);
    await quiet();
  });
  it.each(["scoped remote retry", "startup"] as const)("reconstructs only the retry deadlines owed by %s", async mode => {
    const selected = await fixture(), other = await fixture();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const now = Date.now(), otherAt = now + 30_000, selectedAt = now + 60_000;
    const seed = async (f: Awaited<ReturnType<typeof fixture>>, nextAttemptAt: number, remote = false) => {
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issue.id));
      const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agent.id,
        status: "failed", runtimeMode: "native", nativeIssueId: f.issue.id, contextSnapshot: { issueId: f.issue.id },
        finishedAt: new Date(), errorCode: "saved_native_failure",
        runnerProfileJson: remote ? { nativeWorkspaceSync: { schema: "paperclip.native-workspace-sync/v1",
          state: "prepared", descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64),
          workspaceId: randomUUID(), leaseId: randomUUID(), providerLeaseId: "remote-retry-fixture", remoteCwd: "/workspace" } } : null,
      }).returning();
      await db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: f.issue.id, runId: run.id,
        phase: "retryable_failure", nextAttemptAt: new Date(nextAttemptAt) });
      return run;
    };
    const selectedRun = await seed(selected, selectedAt, true), otherRun = await seed(other, otherAt);
    await heartbeat.recoverNativeRunsAfterRestart(new Date(now), mode === "startup" ? undefined : [selectedRun.id]);
    const queries: string[] = [], prior = db.$client.options.debug;
    if (mode === "scoped remote retry") {
      db.$client.options.debug = (_connection, query) => { queries.push(query); };
      try { await advance(30_001); await immediate(); expect(queries).toEqual([]); }
      finally { db.$client.options.debug = prior; }
      expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, otherRun.id)))[0])
        .toMatchObject({ phase: "retryable_failure", nextAttemptAt: new Date(otherAt) });
    } else {
      await advance(30_001);
      await vi.waitFor(async () => expect((await db.select().from(nativeRunFinalizations)
        .where(eq(nativeRunFinalizations.runId, otherRun.id)))[0].phase).toBe("terminal_failure"));
    }
    await advance(selectedAt - Date.now() + 1);
    await vi.waitFor(async () => expect((await db.select().from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, selectedRun.id)))[0].phase).toBe("terminal_failure"));
    expect((await getRun(selectedRun.id)).errorCode).toBe("saved_native_failure");
    expect(await db.select().from(heartbeatRuns)).toHaveLength(2);
    await heartbeat.drainActiveRunExecutions();
    expect(coordinator.nextWakeAt()).toBeNull();
  });
  it("consumes the durable native question cancellation from ordinary task completion", async () => {
    const f = await fixture(); await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issue.id));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agent.id, status: "running",
      runtimeMode: "native", nativeIssueId: f.issue.id, contextSnapshot: { issueId: f.issue.id }, nativePhase: "awaiting_input" }).returning();
    await db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: f.issue.id, runId: run.id,
      phase: "observed", recoveryState: "awaiting_evidence", leaseExpiresAt: new Date(Date.now() + 60_000) });
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issue.id, kind: "ask_user_questions",
      sourceRunId: run.id, status: "pending", continuationPolicy: "none",
      idempotencyKey: `paperclip-runner-question:${run.id}:question-1`, payload: {
        version: 1, questions: [{ id: "continue", prompt: "Continue?", selectionMode: "single", required: true, allowOther: false, options: [{ id: "yes", label: "Yes" }] }],
        questionSet: { schema: "paperclip.question_set.v1", questions: [{ id: "continue", prompt: "Continue?", required: true, answerMode: "single_select", options: [{ id: "yes", label: "Yes" }] }] }, runtimeRequestId: "question-1",
      } });
    await start(); await issueService(db).update(f.issue.id, { status: "done" });
    await vi.waitFor(async () => expect((await getRun(run.id)).status).toBe("cancelled"), { timeout: 15_000 });
    expect((await getRun(run.id)).resultJson).toMatchObject({ cancelledByIssueStatus: "done", cancelledIssueId: f.issue.id });
    await quiet();
  });
  it.each([false, true])("finishes a question cancellation whose run fails into a pending native retry before consumption (partial Stop fault: %s)", async partialStopFault => {
    const f = await fixture();
    let stopReceipt: Record<string, unknown> | undefined;
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agent.id,
      status: "running", runtimeMode: "native", nativeIssueId: f.issue.id, nativePhase: "awaiting_input",
      contextSnapshot: { issueId: f.issue.id } }).returning();
    await db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: f.issue.id,
      runId: run.id, phase: "observed", recoveryState: "awaiting_evidence" });
    if (partialStopFault) {
      await db.execute(sql`create sequence question_cancel_failure_once`);
      await db.execute(sql.raw(`create function question_cancel_failure_once() returns trigger language plpgsql as $$
        begin if new.id = '${run.id}'::uuid and new.status = 'cancelled' and nextval('question_cancel_failure_once') = 1
          then raise exception 'fixture question cancellation commit unavailable'; end if; return new; end $$`));
      await db.execute(sql`create trigger question_cancel_failure_once before update on heartbeat_runs for each row execute function question_cancel_failure_once()`);
      extraStops.push(async () => {
        await db.execute(sql`drop trigger if exists question_cancel_failure_once on heartbeat_runs`);
        await db.execute(sql`drop function if exists question_cancel_failure_once()`);
        await db.execute(sql`drop sequence if exists question_cancel_failure_once`);
      });
    }
    const marker = { version: 1, issueId: f.issue.id, kind: "issue_terminal", issueStatus: "done" };
    const history = await db.insert(heartbeatRuns).values(Array.from({ length: 25 }, () => ({
      companyId: f.companyId, agentId: f.agent.id, runtimeMode: "native", nativeIssueId: f.issue.id,
      status: "failed", finishedAt: new Date(), nativePhase: "terminal_failure",
      contextSnapshot: { nativeQuestionCancellation: marker }, resultJson: { nativeCancellation: {
        schema: "paperclip.native-cancellation.v1", runId: randomUUID(), companyId: f.companyId, issueId: f.issue.id,
        scope: "run", intentId: randomUUID(), intentAuditId: randomUUID(), dispatched: false, dispatchState: "pending",
      } },
    }))).returning();
    await db.insert(nativeRunFinalizations).values(history.map(row => ({ companyId: f.companyId, issueId: f.issue.id,
      runId: row.id, phase: "terminal_failure", failureCode: "native_retry_cancelled", recoveryState: "blocked" })));
    setDraining(true); await start();
    expect(await db.transaction(tx => requestNativeQuestionRunCancellation(tx, { companyId: f.companyId,
      issueId: f.issue.id, sourceRunId: run.id, idempotencyKey: `paperclip-runner-question:${run.id}:raced-question`,
      payload: { questionSet: {}, runtimeRequestId: "raced-question" },
    }, { kind: "issue_terminal", issueStatus: "done" }))).toBe(run.id);
    expect((await getRun(run.id)).contextSnapshot?.nativeQuestionCancellation).toMatchObject(marker);
    await db.transaction(async tx => {
      await notifyExecutionRunWork(tx, { companyId: f.companyId, runId: run.id, agentId: f.agent.id });
      await tx.update(heartbeatRuns).set({ status: "failed", nativePhase: "retryable_failure", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, run.id));
      await tx.update(nativeRunFinalizations).set({ phase: "retryable_failure", recoveryState: "resuming_session",
        nextAttemptAt: new Date(), leaseOwner: null, leaseExpiresAt: null }).where(eq(nativeRunFinalizations.runId, run.id));
    });
    setDraining(false); await advance(1_000);
    if (partialStopFault) {
      await vi.waitFor(() => expect(errors).toHaveLength(1));
      expect(errors.shift()).toBeInstanceOf(AggregateError);
      expect((await getRun(run.id)).status).toBe("failed");
      const saved = await getRun(run.id);
      stopReceipt = saved.resultJson?.nativeCancellation as Record<string, unknown>;
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id));
      expect(coordinator).toMatchObject({ phase: "terminal_failure", failureCode: "native_retry_cancelled", resultId: null });
      expect(nativeRetryCancellationEligible({ runId: run.id, companyId: f.companyId, issueId: f.issue.id,
        resultJson: saved.resultJson }, coordinator)).toBe(true);
      const [debt] = await db.select({ pending: pendingFailedNativeRetryCancellationCondition() }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run.id));
      expect(debt.pending).toBe(true);
    }
    await advance(30_000);
    await vi.waitFor(async () => expect((await getRun(run.id)).status).toBe("cancelled"));
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id)))[0])
      .toMatchObject({ phase: "terminal_failure", failureCode: "native_retry_cancelled", nextAttemptAt: null });
    if (stopReceipt) expect((await getRun(run.id)).resultJson?.nativeCancellation).toMatchObject({
      intentId: stopReceipt.intentId, intentAuditId: stopReceipt.intentAuditId,
      acknowledgementAuditId: stopReceipt.acknowledgementAuditId,
    });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(26);
    expect(await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.eventType, "native.process_start_requested"))).toEqual([]);
    expect((await db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.id} <> ${run.id}`)).every(row => row.status === "failed")).toBe(true);
    await quiet();
  });
  it("preserves a fresh foreign controller until exact expiry and admits one process retry across two owners", async () => {
    const f = await fixture(), expiry = new Date(Date.now() + 3_000);
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agent.id, status: "running",
      runtimeMode: "legacy", responsibleUserId: f.actorId, controllerBootId: randomUUID(), controllerLeaseExpiresAt: expiry,
      executionStage: "preparing", updatedAt: new Date(Date.now() - 6 * 60_000), startedAt: new Date(Date.now() - 6 * 60_000) }).returning();
    await start(true);
    const other = heartbeatService(db), competing = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    await other.registerResidualRecoveryWork(competing, () => true).ready; extraStops.push(() => competing.stop());
    expect((await getRun(run.id)).status).toBe("running"); expect(coordinator.nextWakeAt()).toBeLessThanOrEqual(expiry.getTime());
    await vi.waitFor(async () => expect((await getRun(run.id)).status).toBe("failed"), { timeout: 10_000 });
    let retryId: string;
    await vi.waitFor(async () => {
      const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
      expect(retries).toHaveLength(1); retryId = retries[0].id;
      await heartbeat.drainActiveRunExecutions(); await other.drainActiveRunExecutions();
      expect((await getRun(retryId)).status).toBe("succeeded");
      expect((await getRun(retryId)).stdoutExcerpt).toContain("live-recovery-proof");
    }, { timeout: 45_000 });
    await competing.stop(); extraStops.pop(); await quiet();
  });
});
