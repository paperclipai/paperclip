import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { activityLog, agents, authUsers, companyMemberships, createDb, heartbeatRuns, issueComments,
  issueRecoveryActions, issues, nativeRunFinalizations } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { heartbeatService, type HeartbeatServiceOptions } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { cancelNativeSession, closeIdleWarmNativeSessionsForRestart, NativeCancellationPendingRecoveryError,
  nativeStopStartupWait } from "../services/native-runtime/native-session-executor.js";
import { nativeCancellationAcknowledgementWait } from "../services/native-runtime/native-cancellation-delivery.js";
import { currentNativeControllerIdentity } from "../services/native-runtime/native-restart-recovery.js";
import { nativeRestartFixture, waitForCondition } from "./helpers/native-restart-fixture.js";
import { getRecoveryPostgresSupport } from "./helpers/recovery-postgres-fixture.js";

const admission = vi.hoisted(() => ({ beforeReserve: undefined as ((runId: string) => Promise<void>) | undefined }));
vi.mock("../services/budget-reservations.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/budget-reservations.js")>();
  return {
    ...actual,
    reserveRunBudget: async (...args: Parameters<typeof actual.reserveRunBudget>) => {
      await admission.beforeReserve?.(args[2]);
      return actual.reserveRunBudget(...args);
    },
  };
});

/** Runs inside native startup, after admission and before any provider session opens. */
const startup = { during: undefined as ((runId: string) => Promise<void>) | undefined };

const support = await getRecoveryPostgresSupport({});
const operatorStopReason = "Cancelled by a user";

function nativeBackend(db: ReturnType<typeof createDb>, opened: string[]):
  NonNullable<HeartbeatServiceOptions["nativeSessionBackendFactory"]> {
  const capabilities = { resume: true, typedEvents: true, steering: false, interruption: true, structuredResult: true };
  return execution => ({
    descriptor: async () => {
      const [run] = await db.select({ runnerInstanceId: heartbeatRuns.runnerInstanceId }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, execution.binding.runId));
      if (!run?.runnerInstanceId) throw new Error("Normal native admission did not persist a runner identity");
      await startup.during?.(execution.binding.runId);
      return { kind: "mock", name: "native-stop-before-admission", version: "1", capabilities,
        runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" } };
    },
    openSession: async () => {
      opened.push(execution.binding.runId);
      throw new Error("A stopped run opened a provider session");
    },
    recoverSession: async () => {
      opened.push(execution.binding.runId);
      throw new Error("A stopped run recovered a provider session");
    },
  });
}

describe.skipIf(!support.supported)("heartbeat native Stop before budget admission", () => {
  const fixture = nativeRestartFixture({});

  async function startTask(db: ReturnType<typeof createDb>, heartbeat: ReturnType<typeof heartbeatService>) {
    const { companyId, agentId } = fixture.current;
    const userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Task owner", email: `${userId}@example.invalid`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner" });
    await db.update(agents).set({ status: "idle", adapterConfig: { provider: "codex" } }).where(eq(agents.id, agentId));
    await instanceSettingsService(db).updateExperimental({ enableAgentChat: true, enableNativeRunner: true });
    const [issue] = await db.insert(issues).values({ companyId, title: "Stop while preparing", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: userId, conversationAgentId: agentId, conversationUserId: userId,
      conversationState: "active" }).returning();
    const [message] = await db.insert(issueComments).values({ companyId, issueId: issue!.id,
      authorType: "user", authorUserId: userId, body: "Start." }).returning();
    const run = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", reason: "issue_commented",
      requestedByActorType: "user", requestedByActorId: userId, manualUserWake: true,
      payload: { issueId: issue!.id, commentId: message!.id },
      contextSnapshot: { issueId: issue!.id, taskKey: issue!.id, wakeCommentId: message!.id } });
    expect(run).not.toBeNull();
    await waitForCondition("the run to settle", () => heartbeat.getTaskDrainStatus().quiescent);
    return { issueId: issue!.id, runId: run!.id };
  }

  async function expectSettledAsStop(db: ReturnType<typeof createDb>, runId: string, issueId: string, opened: string[]) {
    const { companyId } = fixture.current;
    await waitForCondition("the stopped run to settle", async () => {
      const [current] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      return current?.status !== "running" && current?.status !== "queued";
    });
    const [stopped] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(stopped).toMatchObject({ status: "cancelled", errorCode: "cancelled", error: operatorStopReason });
    expect(stopped?.resultJson ?? {}).not.toHaveProperty("nativePreDispatchFailure");
    expect(stopped?.resultJson?.cancellation).toMatchObject({
      reason: operatorStopReason, source: "operator", initiator: { type: "user", id: "operator" },
    });
    expect(opened).toEqual([]);
    expect(await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.retryOfRunId, runId)))).toHaveLength(0);
    for (const action of await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId)))
      expect(action.evidence).toMatchObject({ runId, originalFailureCode: "cancelled" });
    return stopped!;
  }

  /** Record the durable Stop another web server accepted while this run prepared. */
  async function recordOperatorStop(db: ReturnType<typeof createDb>, runId: string) {
    const recordedAt = new Date().toISOString();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const intentId = `native-cancellation:${randomUUID()}`;
    const [audit] = await db.insert(activityLog).values({ companyId: run!.companyId, actorType: "system",
      actorId: "native-session-cancellation", action: "native.cancellation_intent_recorded", entityType: "heartbeat_run",
      entityId: runId, agentId: run!.agentId, runId, details: { intentId, scope: "run",
        reasonCode: "cancellation_run_only", effects: ["release_run_resources"] } }).returning();
    await db.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
      nativeCancellation: { schema: "paperclip.native-cancellation.v1", intentId, intentAuditId: audit!.id,
        companyId: run!.companyId, runId, issueId: run!.nativeIssueId, scope: "run", reasonCode: "cancellation_run_only",
        effects: ["release_run_resources"], dispatchState: "pending", dispatched: false, decisionId: null,
        priorCoordinatorDecisionId: null, recordedAt },
      cancelledByActorType: "user", cancelledByUserId: "operator",
      executionCancellation: { state: "requested", requestedAt: recordedAt },
      cancellation: { reason: operatorStopReason, source: "operator", expected: true,
        initiator: { id: "operator", type: "user" }, recordedAt },
      startupCancellation: { errorCode: "cancelled", requestedAt: recordedAt, beforeNativeSelection: false },
    })}::jsonb` }).where(eq(heartbeatRuns.id, runId));
  }

  it("settles an operator Stop recorded before budget admission as that cancellation, not a run failure", async () => {
    const db = createDb(fixture.current.temporary.connectionString, { maxConnections: 4 });
    const opened: string[] = [];
    const heartbeat = heartbeatService(db, { nativeSessionBackendFactory: nativeBackend(db, opened) });
    try {
      admission.beforeReserve = async runId => {
        admission.beforeReserve = undefined;
        await recordOperatorStop(db, runId);
      };
      const { issueId, runId } = await startTask(db, heartbeat);
      const stopped = await expectSettledAsStop(db, runId, issueId, opened);
      expect(stopped.resultJson?.nativeCancellation).toMatchObject({ dispatchState: "acknowledged", dispatched: false });
    } finally {
      admission.beforeReserve = undefined;
      await heartbeat.drainActiveRunExecutions();
      await closeIdleWarmNativeSessionsForRestart();
      await db.$client.end();
    }
  }, 90_000);

  // Staging (ephemeral web servers): the executor found the Stop at admission
  // and settled it itself, but waited 20 s for a remote owner to acknowledge
  // it. That owner was this executor, which had already exited, so the wait
  // timed out and the run ended `failed` with "Stop is recorded; the native
  // session is still starting and will stop when it opens."
  it("settles that Stop on an ephemeral server without waiting for its own exited executor", async () => {
    const db = createDb(fixture.current.temporary.connectionString, { maxConnections: 4 });
    const opened: string[] = [];
    const heartbeat = heartbeatService(db, { nativeSessionBackendFactory: nativeBackend(db, opened) });
    try {
      admission.beforeReserve = async runId => {
        admission.beforeReserve = undefined;
        // Volume-free mode from admission on: workspace preparation for a
        // remote sandbox is outside this regression.
        vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
        await recordOperatorStop(db, runId);
      };
      const startedAt = Date.now();
      const { issueId, runId } = await startTask(db, heartbeat);
      const stopped = await expectSettledAsStop(db, runId, issueId, opened);
      expect(stopped.resultJson?.nativeCancellation).toMatchObject({ dispatchState: "acknowledged", dispatched: false });
      // The 20 s remote-owner acknowledgement wait never starts.
      expect(Date.now() - startedAt).toBeLessThan(15_000);
    } finally {
      admission.beforeReserve = undefined;
      await heartbeat.drainActiveRunExecutions();
      await closeIdleWarmNativeSessionsForRestart();
      await db.$client.end();
      vi.unstubAllEnvs();
    }
  }, 90_000);

  it("leaves an operator Stop that settles during admission cancelled", async () => {
    const db = createDb(fixture.current.temporary.connectionString, { maxConnections: 4 });
    const opened: string[] = [];
    const heartbeat = heartbeatService(db, { nativeSessionBackendFactory: nativeBackend(db, opened) });
    let stop: Promise<unknown> | undefined;
    try {
      admission.beforeReserve = async runId => {
        admission.beforeReserve = undefined;
        stop = heartbeat.cancelRun(runId, operatorStopReason, {
          resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
        });
        await waitForCondition("the Stop to be recorded", async () => {
          const [current] = await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, runId));
          return Boolean(current?.resultJson?.cancellation || current?.resultJson?.startupCancellation);
        });
      };
      const { issueId, runId } = await startTask(db, heartbeat);
      await expect(stop).resolves.toMatchObject({ id: runId, status: "cancelled" });
      await expectSettledAsStop(db, runId, issueId, opened);
    } finally {
      admission.beforeReserve = undefined;
      await stop?.catch(() => undefined);
      await heartbeat.drainActiveRunExecutions();
      await closeIdleWarmNativeSessionsForRestart();
      await db.$client.end();
    }
  }, 90_000);
  // Staging (PAPERCLIP-BACKEND-7J): an operator stopped a run while this
  // server's native startup was still selecting its provider. The Stop's
  // startup wait expired first, so its intent stayed pending. When startup
  // then exited, heartbeat settled the Stop but waited 20 s for another
  // controller that does not exist, and the run later failed with
  // execution_finalization_deadline_exceeded instead of ending cancelled.
  it("ends a Stop that aborted this server's own startup as cancelled without waiting for another controller", async () => {
    const db = createDb(fixture.current.temporary.connectionString, { maxConnections: 4 });
    const opened: string[] = [];
    const heartbeat = heartbeatService(db, { nativeSessionBackendFactory: nativeBackend(db, opened) });
    const startupWait = nativeStopStartupWait.timeoutMs;
    let stop: Promise<unknown> | undefined;
    let settledAt = 0;
    try {
      nativeStopStartupWait.timeoutMs = 100;
      admission.beforeReserve = async () => {
        admission.beforeReserve = undefined;
        vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
      };
      startup.during = async runId => {
        startup.during = undefined;
        stop = heartbeat.cancelRun(runId, operatorStopReason, {
          resultJson: { cancelledByActorType: "user", cancelledByUserId: "operator" },
        }).catch(error => error);
        await stop;
        const [current] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
        expect(current).toMatchObject({ status: "running" });
        expect(current?.resultJson?.nativeCancellation).toMatchObject({ dispatchState: "pending", dispatched: false });
        settledAt = Date.now();
        // Provider selection ends with the Stop's startup abort reason.
        throw new NativeCancellationPendingRecoveryError();
      };
      const { issueId, runId } = await startTask(db, heartbeat);
      const stopped = await expectSettledAsStop(db, runId, issueId, opened);
      expect(stopped.resultJson?.nativeCancellation).toMatchObject({ dispatchState: "acknowledged", dispatched: false,
        beforeProviderTurn: true });
      // The 20 s wait for another controller's acknowledgement never starts.
      expect(settledAt).toBeGreaterThan(0);
      expect(stopped.finishedAt!.getTime() - settledAt).toBeLessThan(10_000);
    } finally {
      nativeStopStartupWait.timeoutMs = startupWait;
      admission.beforeReserve = undefined;
      startup.during = undefined;
      await stop;
      await heartbeat.drainActiveRunExecutions();
      await closeIdleWarmNativeSessionsForRestart();
      await db.$client.end();
      vi.unstubAllEnvs();
    }
  }, 90_000);

  it("keeps waiting for the owner when another controller coordinates the run", async () => {
    const db = createDb(fixture.current.temporary.connectionString, { maxConnections: 4 });
    const acknowledgementWait = nativeCancellationAcknowledgementWait.timeoutMs;
    try {
      vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
      nativeCancellationAcknowledgementWait.timeoutMs = 300;
      const { companyId, agentId } = fixture.current;
      const [issue] = await db.insert(issues).values({ companyId, title: "Stop on another controller", status: "in_progress",
        assigneeAgentId: agentId }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "on_demand", status: "running",
        runtimeMode: "native", nativeIssueId: issue!.id, resultJson: {
          cancelledByActorType: "user", cancelledByUserId: "operator",
          executionCancellation: { state: "requested", requestedAt: new Date().toISOString() },
        } }).returning();
      const identity = await currentNativeControllerIdentity();
      await db.insert(nativeRunFinalizations).values({ runId: run!.id, companyId, issueId: issue!.id, phase: "observed",
        controllerBootId: `another-${identity.bootId}`, controllerPid: process.pid, leaseOwner: "other-controller-owner",
        leaseExpiresAt: new Date(Date.now() + 60_000) });
      await expect(cancelNativeSession(run!.id, "Recovered durable native run cancellation",
        { db, scope: "run", localExecutorExitedBeforeProviderTurn: true })).rejects.toThrow("native_cancellation_pending_recovery");
      const [pending] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
      expect(pending?.resultJson?.nativeCancellation).toMatchObject({ dispatchState: "pending" });
    } finally {
      nativeCancellationAcknowledgementWait.timeoutMs = acknowledgementWait;
      await db.$client.end();
      vi.unstubAllEnvs();
    }
  }, 30_000);
});
