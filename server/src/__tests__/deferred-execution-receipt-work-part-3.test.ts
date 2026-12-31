import { createServer } from "node:http";
import { conflict, HttpError } from "../errors.js";
import { setImmediate as immediate } from "node:timers/promises";
import { setTimeout as realTimeout } from "node:timers";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { budgetService, flushBudgetEvaluationWork } from "../services/budgets.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { accessService } from "../services/access.js";
import { PersistedExecutionWaitRefusal, writeDeferredExecutionWait } from "../services/deferred-execution-wait.js";
import { createQueuedCommentIssueLockWriter } from "../modules/wake-queue/adapters/queued-comment-postgres.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, authUsers, chatActions, environmentLeases, nativeRunFinalizations, chatEndpoints, toolApplications, toolConnections, companies, companyMemberships, costEvents, createDb, projects, reconcileDatabaseWork, heartbeatRuns, issueComments, issueRelations, issues } from "@paperclipai/db";
import { notifyDeferredExecutionEligibility, notifyDeferredExecutionWork, notifyNativeStatusWakeWork, notifyTaskRetrySettlement } from "../services/deferred-execution-notifications.js";
import { registerDeferredReceiptWork } from "../services/heartbeat/deferred-receipt-work.js";
import { SHARED_WORKSPACE_BUSY_WAIT } from "../services/fresh-workspace-continuation.js";
import { heartbeatService, startTaskDrain, stopTaskDrain } from "../services/heartbeat.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { issueService } from "../services/issues.js";
import { environmentService } from "../services/environments.js";
import { idleWorkSnapshot } from "../services/task-admission.js";
import { setupDeferredReceiptSuite, waitForReal } from "./helpers/deferred-execution-receipt-harness.js";

vi.setConfig({ testTimeout: 90_000 });

describe("deferred receipt durable dispatch (part 3)", () => {
  const ctx = setupDeferredReceiptSuite();
  const { errors, errorTimes, statements, passes, extraStops, createCoordinator, fixture, quiet, finish, blockedRetry } = ctx;
  it("resumes saved conversation input only after its agent resume commits despite retired Chat off values", async () => {
    const settings = instanceSettingsService(ctx.db), original = await settings.getExperimental();
    await settings.updateExperimental({ enableAgentChat: true });
    try {
      const f = await fixture();
      await ctx.db.update(issues).set({ status: "in_review", conversationAgentId: f.agent.id,
        conversationUserId: f.actorId, conversationState: "waiting" }).where(eq(issues.id, f.issue.id));
      const comment = await issueService(ctx.db).addComment(f.issue.id, "Continue with this saved input", { userId: f.actorId });
      const [wake] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
        source: "on_demand", status: "deferred_issue_execution", reason: "issue_commented",
        requestedByActorType: "user", requestedByActorId: f.actorId, updatedAt: new Date(Date.now() - 31_000),
        payload: { issueId: f.issue.id, queuedCommentInterrupt: { actorId: f.actorId },
          _paperclipWakeContext: { issueId: f.issue.id, wakeCommentIds: [comment.id] } } }).returning();
      await ctx.db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(Date.now() - 31_000),
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          queuedCommentInterruptQueueId: wake.id } }).where(eq(heartbeatRuns.id, f.source.id));
      await settings.updateExperimental({ enableAgentChat: false });
      await ctx.db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
      await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
      await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
      await waitForReal(async () => {
        await Promise.allSettled([...passes]);
        expect(ctx.coordinator.nextWakeAt()).toBeNull(); expect(idleWorkSnapshot().active).toBe(0);
      }, { timeout: 40_000 });
      const idleStatements = statements.length;
      await new Promise(resolve => setTimeout(resolve, 31_000));
      expect(statements).toHaveLength(idleStatements);
      const read = async () => (await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id)))[0];
      expect(await read()).toMatchObject({ status: "deferred_issue_execution", runId: null });
      await expect(ctx.db.transaction(async tx => {
        await notifyDeferredExecutionEligibility(tx, { companyId: f.companyId });
        await tx.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agent.id));
        throw new Error("rolled back agent resume");
      })).rejects.toThrow("rolled back agent resume");
      await Promise.allSettled([...passes]);
      expect(await read()).toMatchObject({ status: "deferred_issue_execution", runId: null });
      expect((await settings.getExperimental()).enableAgentChat).toBe(true);
      expect((await ctx.db.select().from(agents).where(eq(agents.id, f.agent.id)))[0].status).toBe("paused");
      await ctx.db.transaction(async tx => {
        await notifyDeferredExecutionEligibility(tx, { companyId: f.companyId });
        await tx.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agent.id));
      });
      let runId: string | null = null;
      await waitForReal(async () => {
        const saved = await read(); expect(saved.runId).toBeTruthy(); runId = saved.runId;
      }, { timeout: 5_000 });
      await waitForReal(async () => {
        await ctx.heartbeat.drainActiveRunExecutions();
        const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
        expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode, stderr: run.stderrExcerpt })).toBe("succeeded"); expect(run.stdoutExcerpt).toContain("receipt-proof");
      }, { timeout: 15_000 });
      const runs = await ctx.db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.companyId),
        sql`${heartbeatRuns.id} <> ${f.source.id}`));
      expect(runs).toHaveLength(1);
      expect(runs[0].contextSnapshot?.wakeCommentIds).toEqual([comment.id]);
      await quiet();
    } finally { await settings.updateExperimental({ enableAgentChat: original.enableAgentChat }); }
  });
  // A check saves its next deadline as it ends. Let it end, in small clock
  // steps, before a test moves the clock past that deadline.
  const settled = () => waitForReal(async () => {
    await vi.advanceTimersByTimeAsync(100);
    expect(idleWorkSnapshot().active).toBe(0);
  }, { timeout: 5_000 });
  it("settles a processed chat receipt without restaging it until an actual eligibility commit", async () => {
    const f = await fixture();
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    const [application] = await ctx.db.insert(toolApplications).values({ companyId: f.companyId, name: "Receipt chat", type: "mcp_http" }).returning();
    const [connection] = await ctx.db.insert(toolConnections).values({ companyId: f.companyId, applicationId: application.id,
      uid: randomUUID(), name: "Receipt chat", transport: "rest_api" }).returning();
    const [endpoint] = await ctx.db.insert(chatEndpoints).values({ companyId: f.companyId, connectionId: connection.id,
      provider: "slack", publicId: randomUUID(), assignedAgentId: f.agent.id }).returning();
    const intentId = randomUUID(), actionId = randomUUID(), previous = new Date(Date.now() - 60_000);
    await ctx.db.insert(agentWakeupRequests).values([
      { id: intentId, companyId: f.companyId, agentId: f.agent.id, source: "on_demand", reason: "task_retry",
        status: "deferred_issue_execution", updatedAt: previous, payload: { issueId: f.issue.id,
          taskRetry: { schema: "paperclip.task-retry.v1", generationId: intentId, sourceRunId: f.source.id,
            actorId: f.actorId, strategy: "evaluate", chatActionId: actionId } } },
      { id: actionId, companyId: f.companyId, agentId: f.agent.id, source: "automation", status: "deferred_issue_execution",
        payload: { issueId: f.issue.id, taskRetryRequestId: intentId } },
    ]);
    await ctx.db.transaction(async tx => {
      await notifyTaskRetrySettlement(tx, { companyId: f.companyId, requestId: intentId });
      await tx.insert(chatActions).values({ id: actionId, companyId: f.companyId, endpointId: endpoint.id,
        providerActionId: randomUUID(), kind: "failed_run_retry", status: "processed", updatedAt: new Date(),
        payload: { issueId: f.issue.id, taskRetryIntentId: intentId, failedRunId: f.source.id } });
    });
    await waitForReal(async () => {
      const [intent] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, intentId));
      expect(intent.updatedAt.getTime()).toBeGreaterThan(previous.getTime());
    }, { timeout: 5_000 });
    expect((await ctx.db.select().from(chatActions).where(eq(chatActions.id, actionId)))[0].status).toBe("processed");
    await ctx.db.transaction(tx => notifyDeferredExecutionEligibility(tx, { companyId: f.companyId }));
    await waitForReal(async () => expect((await ctx.db.select().from(chatActions).where(eq(chatActions.id, actionId)))[0].status)
      .toBe("issued"), { timeout: 5_000 });
    await quiet();
  });
  it("retains a moved interrupt grace deadline after an ordinary saved queue reorder", async () => {
    const f = await fixture(), initialAt = new Date();
    const comments = await ctx.db.insert(issueComments).values(["first", "second"].map(body => ({
      companyId: f.companyId, issueId: f.issue.id, body, authorType: "user" as const, authorUserId: f.actorId,
    }))).returning();
    const payload = { issueId: f.issue.id, queuedCommentInterrupt: { actorId: f.actorId },
      _paperclipWakeContext: { wakeCommentIds: comments.map(row => row.id) } };
    const [wake] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "on_demand", status: "deferred_issue_execution", payload, updatedAt: initialAt }).returning();
    const deps = createHeartbeatQueueTestDependencies(ctx.db), queue = createHeartbeatQueue(ctx.db, deps);
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume: scope => queue.resumeDeferredExecutionReceipts(scope),
      settleTaskChat: async () => {}, createNativeBatch: () => async () => {}, schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    await vi.advanceTimersByTimeAsync(initialAt.getTime() + 10_000 - Date.now());
    const movedAt = new Date();
    const writer = createQueuedCommentIssueLockWriter(ctx.db, { syncCommentReferences: async () => {},
      deleteCommentReferenceSource: async () => {}, syncCommentExternalObjectsSafely: async () => {} });
    await writer.withLockedQueue({ issue: f.issue, queueId: wake.id,
      actor: { actorType: "user", actorId: f.actorId, agentId: null, runId: null, agentApiKeyId: null } },
      async (_locked, tx) => { await tx.updateWakeQueuedCommentIds({ wakeId: wake.id, payload,
        ids: comments.map(row => row.id).reverse(), updatedAt: movedAt }); });
    await vi.advanceTimersByTimeAsync(initialAt.getTime() + 30_000 - Date.now());
    await waitForReal(() => expect(idleWorkSnapshot().active).toBe(0));
    expect(deps.resumeQueuedCommentInterrupt).not.toHaveBeenCalled();
    expect(ctx.coordinator.nextWakeAt()).toBe(movedAt.getTime() + 30_000);
    await vi.advanceTimersByTimeAsync(movedAt.getTime() + 30_000 - Date.now());
    await waitForReal(() => expect(deps.resumeQueuedCommentInterrupt).toHaveBeenCalledExactlyOnceWith(f.companyId, wake.id));
    await quiet();
  });
  it("reactivates a held task Retry when the authorized subtree hold is released without wakeAgents", async () => {
    const f = await fixture(), tree = issueTreeControlService(ctx.db);
    const actor = { actorType: "user" as const, actorId: f.actorId, userId: f.actorId };
    const hold = await tree.createHold(f.companyId, f.issue.id, { mode: "pause", actor });
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerScheduledRetryCancellationWork(ctx.coordinator, () => !ctx.drain).ready;
    const request = await requestTaskRetry({ db: ctx.db, companyId: f.companyId, issueId: f.issue.id, actorId: f.actorId,
      observedRunId: f.source.id, idempotencyKey: randomUUID() });
    expect(request.requestId).toBeTruthy();
    await waitForReal(async () => {
      const [wake] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, request.requestId!));
      expect(wake.payload?.executionWait).toMatchObject({ reason: "issue_tree_hold_active" });
      expect(wake.runId).toBeNull();
    }, { timeout: 5_000 });
    await waitForReal(() => { expect(ctx.coordinator.nextWakeAt()).toBeNull(); expect(idleWorkSnapshot().active).toBe(0); }, { timeout: 40_000 });
    await tree.releaseHold(f.companyId, f.issue.id, hold.hold.id, { actor, reason: "Resume saved Retry" });
    let runId: string | null = null;
    await waitForReal(async () => {
      const [wake] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, request.requestId!));
      expect(wake.runId, JSON.stringify(wake)).toBeTruthy(); runId = wake.runId;
    }, { timeout: 40_000 });
    // Observe this Retry before closing the task and draining its follow-ups.
    await waitForReal(async () => {
      const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
      expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode })).toBe("succeeded");
      expect(run.stdoutExcerpt).toContain("receipt-proof");
    }, { timeout: 15_000 });
    expect(await ctx.db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId' = ${request.requestId}`)).toHaveLength(1);
    await finish(f.issue.id); await quiet();
  });
  it("keeps a moved native dispatch error deadline instead of retrying at its old time", async () => {
    const f = await fixture(), initialAt = new Date();
    const [wake] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "automation", status: "queued", error: "Transient dispatch failure", updatedAt: initialAt,
      requestedByActorType: "system", requestedByActorId: "native-status-committer" }).returning();
    const dispatchNative = vi.fn(async () => {});
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume: async () => {}, settleTaskChat: async () => {},
      createNativeBatch: () => dispatchNative, schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    await vi.advanceTimersByTimeAsync(initialAt.getTime() + 10_000 - Date.now());
    const movedAt = new Date();
    await ctx.db.update(agentWakeupRequests).set({ updatedAt: movedAt }).where(eq(agentWakeupRequests.id, wake.id));
    await vi.advanceTimersByTimeAsync(initialAt.getTime() + 30_000 - Date.now());
    await waitForReal(() => expect(idleWorkSnapshot().active).toBe(0));
    expect(dispatchNative).not.toHaveBeenCalled(); expect(ctx.coordinator.nextWakeAt()).toBe(movedAt.getTime() + 30_000);
    await vi.advanceTimersByTimeAsync(movedAt.getTime() + 30_000 - Date.now());
    await waitForReal(() => expect(dispatchNative).toHaveBeenCalledTimes(1)); await quiet();
  });
  it("arms one new wait reason grace and stays quiet when that same gate is still closed", async () => {
    const f = await fixture(); let reason = "operator_pause";
    const resume = vi.fn(async (scope: { companyId?: string; requestId?: string }) => {
      await writeDeferredExecutionWait(ctx.db, { companyId: scope.companyId!, requestId: scope.requestId! }, { reason });
    });
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: async () => {}, createNativeBatch: () => async () => {},
      schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    const [wake] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "on_demand", status: "deferred_issue_execution", reason: "task_retry" }).returning();
    for (const nextReason of ["operator_pause", "budget_pause"]) {
      reason = nextReason;
      await writeDeferredExecutionWait(ctx.db, { companyId: f.companyId, requestId: wake.id }, { reason });
      const [current] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
      const due = current.updatedAt.getTime() + 30_000;
      await vi.advanceTimersByTimeAsync(1_000);
      await waitForReal(() => expect(ctx.coordinator.nextWakeAt()).toBe(due));
      const checked = resume.mock.calls.length;
      await vi.advanceTimersByTimeAsync(due - Date.now());
      await waitForReal(() => expect(resume).toHaveBeenCalledTimes(checked + 1));
      await quiet();
    }
    expect(resume).toHaveBeenCalledTimes(2);
  });
  it("rechecks a Retry waiting for a busy shared project folder without a notification until it starts", async () => {
    const f = await fixture(); let busy = true;
    const resume = vi.fn(async (scope: { companyId?: string; requestId?: string }) => {
      if (busy) await writeDeferredExecutionWait(ctx.db, { companyId: scope.companyId!, requestId: scope.requestId! },
        { reason: SHARED_WORKSPACE_BUSY_WAIT }, { replace: true });
      else await ctx.db.update(agentWakeupRequests).set({ status: "cancelled", finishedAt: new Date() })
        .where(eq(agentWakeupRequests.id, scope.requestId!));
    });
    await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "on_demand", status: "deferred_issue_execution", reason: "task_retry" });
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: async () => {}, createNativeBatch: () => async () => {},
      schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    const checked = async (times: number) => {
      await waitForReal(() => expect(resume).toHaveBeenCalledTimes(times));
      await settled();
    };
    await checked(1);
    await vi.advanceTimersByTimeAsync(31_000);
    await checked(2);
    busy = false;
    await vi.advanceTimersByTimeAsync(31_000);
    await waitForReal(() => expect(resume).toHaveBeenCalledTimes(3));
    await quiet();
    expect(resume).toHaveBeenCalledTimes(3);
  });
  it("rechecks a connected-conversation Retry waiting for a busy shared project folder through its parent receipt", async () => {
    const f = await fixture();
    const [application] = await ctx.db.insert(toolApplications).values({ companyId: f.companyId, name: "Busy folder chat", type: "mcp_http" }).returning();
    const [connection] = await ctx.db.insert(toolConnections).values({ companyId: f.companyId, applicationId: application.id,
      uid: randomUUID(), name: "Busy folder chat", transport: "rest_api" }).returning();
    const [endpoint] = await ctx.db.insert(chatEndpoints).values({ companyId: f.companyId, connectionId: connection.id,
      provider: "slack", publicId: randomUUID(), assignedAgentId: f.agent.id }).returning();
    const intentId = randomUUID(), actionId = randomUUID();
    await ctx.db.insert(agentWakeupRequests).values([
      { id: intentId, companyId: f.companyId, agentId: f.agent.id, source: "on_demand", reason: "task_retry",
        status: "deferred_issue_execution", payload: { issueId: f.issue.id,
          taskRetry: { schema: "paperclip.task-retry.v1", generationId: intentId, sourceRunId: f.source.id,
            actorId: f.actorId, strategy: "evaluate", chatActionId: actionId } } },
      { id: actionId, companyId: f.companyId, agentId: f.agent.id, source: "automation", status: "deferred_issue_execution",
        payload: { issueId: f.issue.id, taskRetryRequestId: intentId, executionWait: { reason: SHARED_WORKSPACE_BUSY_WAIT } } },
    ]);
    await ctx.db.insert(chatActions).values({ id: actionId, companyId: f.companyId, endpointId: endpoint.id,
      providerActionId: randomUUID(), kind: "failed_run_retry", status: "processed", updatedAt: new Date(),
      payload: { issueId: f.issue.id, taskRetryIntentId: intentId, failedRunId: f.source.id } });
    const status = async () => (await ctx.db.select().from(chatActions).where(eq(chatActions.id, actionId)))[0].status;
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    // Startup checks the parent receipt once.
    await waitForReal(async () => expect(await status()).toBe("issued"), { timeout: 5_000 });
    for (let recheck = 0; recheck < 2; recheck++) {
      // The chat worker found the folder still busy: the action is processed
      // again and only the chat receipt records the wait.
      await settled();
      await ctx.db.update(chatActions).set({ status: "processed", updatedAt: new Date() }).where(eq(chatActions.id, actionId));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await status()).toBe("processed");
      await vi.advanceTimersByTimeAsync(21_000);
      await waitForReal(async () => expect(await status()).toBe("issued"), { timeout: 5_000 });
    }
    // Once the chat receipt has started, nothing polls any more.
    await ctx.db.update(agentWakeupRequests).set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(agentWakeupRequests.id, actionId));
    await vi.advanceTimersByTimeAsync(31_000);
    await quiet();
  });
  it.each([false, true])("reactivates a saved Retry through ordinary restore cancelled task (held unrelated Retry: %s)", async heldFollowup => {
    const f = await fixture(), actor = { actorType: "user" as const, actorId: f.actorId, userId: f.actorId };
    const request = await requestTaskRetry({ db: ctx.db, companyId: f.companyId, issueId: f.issue.id, actorId: f.actorId,
      observedRunId: f.source.id, idempotencyKey: randomUUID() });
    const tree = issueTreeControlService(ctx.db);
    const cancel = await tree.createHold(f.companyId, f.issue.id, { mode: "cancel", actor });
    await tree.cancelIssueStatusesForHold(f.companyId, f.issue.id, cancel.hold.id);
    const restore = await tree.createHold(f.companyId, f.issue.id, { mode: "restore", actor });
    const commitEligibility = () => tree.restoreIssueStatusesForHold(f.companyId, f.issue.id, restore.hold.id, { actor });
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerScheduledRetryCancellationWork(ctx.coordinator, () => !ctx.drain).ready;
    await waitForReal(() => { expect(ctx.coordinator.nextWakeAt()).toBeNull(); expect(idleWorkSnapshot().active).toBe(0); }, { timeout: 5_000 });
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, request.requestId!)))[0].runId).toBeNull();
    let releaseFollowup: (() => void) | undefined;
    let draining: Promise<void> | undefined;
    let drained = false;
    const providerErrors: unknown[] = [];
    try {
      if (heldFollowup) {
        const other = await fixture();
        const release = new Promise<void>(resolve => { releaseFollowup = resolve; });
        let admitted = false;
        const listener = createServer(async (incoming, response) => {
          try {
            let body = "";
            for await (const chunk of incoming) body += chunk;
            const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, body));
            expect(run).toMatchObject({ companyId: other.companyId, agentId: other.agent.id, status: "running" });
            admitted = true;
            await release;
            await issueService(ctx.db).update(other.issue.id, { status: "done" });
            response.end("ok");
          } catch (error) { providerErrors.push(error); response.statusCode = 500; response.end("failed"); }
        });
        extraStops.push(async () => {
          const closed = new Promise<void>(resolve => listener.close(() => resolve()));
          listener.closeAllConnections(); await closed;
        });
        await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
        const port = (listener.address() as { port: number }).port;
        const script = `fetch("http://127.0.0.1:${port}", {method:"POST",body:process.env.PAPERCLIP_RUN_ID}).then(async response=>{if(!response.ok)throw new Error(await response.text());console.log("held-retry-proof")}).catch(error=>{console.error(error);process.exitCode=1})`;
        await ctx.db.update(agents).set({ adapterConfig: { command: process.execPath, args: ["-e", script], cwd: process.cwd() } }).where(eq(agents.id, other.agent.id));
        await requestTaskRetry({ db: ctx.db, companyId: other.companyId, issueId: other.issue.id, actorId: other.actorId,
          observedRunId: other.source.id, idempotencyKey: randomUUID() });
        await waitForReal(() => expect(admitted).toBe(true), { timeout: 15_000 });
      }
      await commitEligibility();
      let runId: string | null = null;
      await waitForReal(async () => {
        const [wake] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, request.requestId!));
        expect(wake.runId, JSON.stringify(wake)).toBeTruthy(); runId = wake.runId;
      }, { timeout: 15_000 });
      if (heldFollowup) {
        await waitForReal(async () => {
          const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
          expect(run.status).toBe("succeeded"); expect(run.stdoutExcerpt).toContain("receipt-proof");
        }, { timeout: 15_000 });
        draining = ctx.heartbeat.drainActiveRunExecutions().then(() => { drained = true; });
        await immediate();
        expect(drained).toBe(false);
      }
      // Observe this Retry before closing the task and draining unrelated runs.
      await waitForReal(async () => {
        const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
        expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode })).toBe("succeeded");
        expect(run.stdoutExcerpt).toContain("receipt-proof");
      }, { timeout: 15_000 });
      expect(await ctx.db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId' = ${request.requestId}`)).toHaveLength(1);
      if (heldFollowup) expect(drained).toBe(false);
      releaseFollowup?.();
      await finish(f.issue.id);
      await draining;
      expect(providerErrors).toEqual([]);
      await quiet();
    } finally {
      releaseFollowup?.();
      await draining;
    }
  });
  it("member archive publishes committed eligibility while preserving a cancelled Retry tombstone", async () => {
    const f = await fixture(), departing = `departing-${randomUUID()}`;
    const request = await requestTaskRetry({ db: ctx.db, companyId: f.companyId, issueId: f.issue.id, actorId: f.actorId,
      observedRunId: f.source.id, idempotencyKey: randomUUID() });
    await ctx.db.insert(authUsers).values({ id: departing, name: "Departing member", email: `${departing}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
    const [member] = await ctx.db.insert(companyMemberships).values({ companyId: f.companyId, principalId: departing,
      principalType: "user", status: "active", membershipRole: "member" }).returning();
    await issueService(ctx.db).update(f.issue.id, { assigneeUserId: departing, assigneeAgentId: null });
    const readIntent = async () => (await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, request.requestId!)))[0];
    expect(await readIntent()).toMatchObject({ status: "cancelled", runId: null });
    const deferred = vi.fn(), native = vi.fn();
    const unsubscribes = [subscribeDeliveryWork(ctx.db, DELIVERY_QUEUES.deferredExecutionReceipts, deferred),
      subscribeDeliveryWork(ctx.db, DELIVERY_QUEUES.nativeStatusWakeIntents, native)];
    try {
      await expect(ctx.db.transaction(async tx => {
        await accessService(tx as unknown as typeof ctx.db).archiveMember(f.companyId, member.id,
          { reassignment: { assigneeAgentId: f.agent.id } });
        expect(deferred).not.toHaveBeenCalled(); expect(native).not.toHaveBeenCalled();
        throw new Error("roll back member archive");
      })).rejects.toThrow("roll back member archive");
      expect(deferred).toHaveBeenCalledTimes(1); expect(native).toHaveBeenCalledTimes(1);
      expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].assigneeUserId).toBe(departing);
      await reconcileDatabaseWork(ctx.db, DELIVERY_QUEUES.deferredExecutionReceipts);
      await reconcileDatabaseWork(ctx.db, DELIVERY_QUEUES.nativeStatusWakeIntents);
      deferred.mockClear(); native.mockClear();
      await ctx.db.transaction(async tx => {
        await accessService(tx as unknown as typeof ctx.db).archiveMember(f.companyId, member.id,
          { reassignment: { assigneeAgentId: f.agent.id } });
        expect(deferred).not.toHaveBeenCalled(); expect(native).not.toHaveBeenCalled();
      });
      expect(deferred).toHaveBeenCalledTimes(1); expect(native).toHaveBeenCalledTimes(1);
      expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0]).toMatchObject({
        assigneeUserId: null, assigneeAgentId: f.agent.id,
      });
      expect((await ctx.db.select().from(companyMemberships).where(eq(companyMemberships.id, member.id)))[0].status).toBe("archived");
      expect(await readIntent()).toMatchObject({ status: "cancelled", runId: null });
      expect(await ctx.db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId' = ${request.requestId}`)).toHaveLength(0);
    } finally { for (const unsubscribe of unsubscribes) unsubscribe(); }
    await quiet();
  });
  it("outer rollback and nested savepoint rollback do not dispatch receipt intent", async () => {
    const f = await fixture(); const dispatchNative = vi.fn(async () => {});
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume: vi.fn(), settleTaskChat: vi.fn(), createNativeBatch: () => dispatchNative,
      schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    await expect(ctx.db.transaction(async tx => {
      await notifyNativeStatusWakeWork(tx, { companyId: f.companyId });
      throw new Error("outer rollback");
    })).rejects.toThrow("outer rollback");
    await ctx.db.transaction(async tx => {
      await expect(tx.transaction(async nested => {
        await notifyNativeStatusWakeWork(nested, { companyId: f.companyId }); throw new Error("nested rollback");
      })).rejects.toThrow("nested rollback");
    });
    await quiet(); expect(dispatchNative).not.toHaveBeenCalled();
  });
  it("delivers messages saved behind a finishing native run once, when its environment cleanup settles", async () => {
    // Remote native finalization commits Done and projects the run terminal
    // without the in-process release. The provider environment then settles
    // (harness backup, warm retention). Messages the user sent after the final
    // turn took its input wait on that cleanup and must then run exactly once.
    const f = await fixture();
    await ctx.db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issue.id));
    await ctx.db.update(heartbeatRuns).set({ status: "succeeded", errorCode: null, resultJson: {}, runtimeMode: "native",
      nativeIssueId: f.issue.id, finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.source.id));
    await ctx.db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: f.issue.id, runId: f.source.id, phase: "committed" });
    const [lease] = await ctx.db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.source.id,
      issueId: f.issue.id, provider: "daytona", providerLeaseId: "sandbox-finalizing", status: "active",
      leasePolicy: "reuse_by_environment" }).returning();
    const comments = [];
    for (const body of ["Also mention saved searches.", "Also mention it works on mobile."]) {
      comments.push((await ctx.db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issue.id, authorType: "user",
        authorUserId: f.actorId, body }).returning())[0]);
    }
    const commentIds = comments.map(comment => comment.id);
    const [wake] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "automation", triggerDetail: "system", reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: f.actorId,
      payload: { issueId: f.issue.id, commentId: commentIds[1], mutation: "comment", _paperclipWakeContext: {
        issueId: f.issue.id, taskId: f.issue.id, commentId: commentIds[1], wakeCommentId: commentIds[1],
        wakeCommentIds: commentIds, wakeReason: "issue_commented", source: "issue.comment" } } }).returning();
    const readWake = async () => (await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id)))[0];
    const issueRuns = () => ctx.db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${f.issue.id}`);

    // The receipt is checked while the source environment is still active.
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await waitForReal(async () => {
      await Promise.allSettled([...passes]);
      expect(ctx.coordinator.nextWakeAt()).toBeNull(); expect(idleWorkSnapshot().active).toBe(0);
    }, { timeout: 10_000 });
    expect(await readWake()).toMatchObject({ status: "deferred_issue_execution", runId: null });
    expect(await issueRuns()).toHaveLength(1);

    await environmentService(ctx.db).releaseLease(lease.id, "retained", { cleanupStatus: "success" });
    await waitForReal(async () => {
      await Promise.allSettled([...passes]);
      expect((await readWake()).runId).toBeTruthy();
    }, { timeout: 10_000 });
    // Exactly one turn carries the saved messages, in order, under the
    // original user's authority, and the completed task is reopened for it.
    const commentRuns = async () => (await issueRuns()).filter(run => run.contextSnapshot?.wakeReason === "issue_commented");
    const [successor, ...duplicates] = await commentRuns();
    expect(duplicates).toEqual([]);
    expect(successor.contextSnapshot?.wakeCommentIds).toEqual(commentIds);
    expect((await readWake()).runId).toBe(successor.id);
    expect(await ctx.db.select().from(activityLog).where(and(eq(activityLog.entityId, f.issue.id),
      sql`${activityLog.details}->>'reopened' = 'true'`))).toHaveLength(1);
    await finish(f.issue.id);
    // A later settlement signal cannot deliver the same messages again.
    await environmentService(ctx.db).releaseLease(lease.id, "retained", { cleanupStatus: "success" });
    await quiet();
    expect(await commentRuns()).toHaveLength(1);
  });
});
