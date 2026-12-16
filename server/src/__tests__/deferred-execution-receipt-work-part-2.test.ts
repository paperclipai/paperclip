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
import { heartbeatService, startTaskDrain, stopTaskDrain } from "../services/heartbeat.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { issueService } from "../services/issues.js";
import { environmentService } from "../services/environments.js";
import { idleWorkSnapshot } from "../services/task-admission.js";
import { setupDeferredReceiptSuite, waitForReal } from "./helpers/deferred-execution-receipt-harness.js";

vi.setConfig({ testTimeout: 90_000 });

describe("deferred receipt durable dispatch (part 2)", () => {
  const ctx = setupDeferredReceiptSuite();
  const { errors, errorTimes, statements, passes, extraStops, createCoordinator, fixture, quiet, finish, blockedRetry } = ctx;
  it.each(["budget", "project budget", "paused agent"] as const)("parks real task Retry behind unchanged %s without recurring SQL", async gate => {
    const { request, read } = await blockedRetry(gate);
    // The clock was installed before worker registration and every timer.
    // No execution exists while we observe actual driver SQL across25min.
    for (let n = 0; n < 3; n++) {
      await vi.advanceTimersByTimeAsync(31_000); await Promise.allSettled([...passes]); await immediate();
    }
    expect(errors).toEqual([]);
    await quiet();
    expect(await read()).toMatchObject({ status: "deferred_issue_execution", runId: null });
    expect(await ctx.db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId' = ${request.requestId}`)).toHaveLength(0);
  });

  it.each(["budget", "project budget", "paused agent"] as const)("releases real %s Retry into exactly one saved process execution", async gate => {
    const { f, lifecycle, budgets, policy, lifecycleWorker, request, read } = await blockedRetry(gate);
    // Keep the clock advancing with wall time through gate release and actual
    // child-process exit. Accelerate only after that execution has settled.
    if (gate !== "paused agent") {
      await budgets.upsertPolicy(f.companyId, { ...policy, amount: 1000 }, f.actorId);
      await flushBudgetEvaluationWork(ctx.db, { companyId: f.companyId });
    } else await lifecycle.resumeAgent(f.agent.id);
    await lifecycleWorker.process(f.agent.id);
    let runId: string | null = null;
    await waitForReal(async () => {
      const wake = await read(); expect(wake.runId).toBeTruthy(); runId = wake.runId;
    }, { timeout: 40_000 });
    await waitForReal(async () => {
      await ctx.heartbeat.drainActiveRunExecutions();
      const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
      expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode })).toBe("succeeded");
      expect(run.stdoutExcerpt).toContain("receipt-proof");
    }, { timeout: 15_000 });
    expect(await ctx.db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId' = ${request.requestId}`)).toHaveLength(1);
    await finish(f.issue.id); await quiet();
  });

  it.each(["missing", "cancelled"] as const)("preserves ordinary409 when a %s receipt cannot save the gate", async status => {
    const f = await fixture(), requestId = randomUUID();
    if (status === "cancelled") await ctx.db.insert(agentWakeupRequests).values({ id: requestId, companyId: f.companyId,
      agentId: f.agent.id, source: "on_demand", status, payload: { issueId: f.issue.id } });
    const deps = createHeartbeatQueueTestDependencies(ctx.db), queue = createHeartbeatQueue(ctx.db, deps);
    deps.getAgent.mockResolvedValue(f.agent);
    deps.instanceSettings.getExperimental.mockImplementation(() => instanceSettingsService(ctx.db).getExperimental());
    for (const gate of ["budget", "agent"] as const) {
      deps.budgets.getInvocationBlock.mockResolvedValue(gate === "budget"
        ? { scopeType: "agent", scopeId: f.agent.id, scopeName: f.agent.name, cause: "budget_exhausted", reason: "Budget blocked" } : null);
      deps.getAgentInvokability.mockResolvedValue({ invokable: false, message: "Paused", reason: "paused", details: {}, invalidOrgChain: false });
      const error = await queue.enqueueWakeup(f.agent.id, { source: "on_demand", reason: "task_retry",
        requestedByActorType: "user", requestedByActorId: f.actorId, payload: { issueId: f.issue.id },
        contextSnapshot: { issueId: f.issue.id, responsibleUserId: f.actorId } }, requestId).catch(cause => cause);
      expect(error).toBeInstanceOf(HttpError);
      expect(error).not.toBeInstanceOf(PersistedExecutionWaitRefusal);
      expect(error).toMatchObject({ status: 409, message: gate === "budget" ? "Budget blocked" : "Paused" });
    }
    const rows = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, requestId));
    expect(rows).toHaveLength(status === "missing" ? 0 : 1);
    if (status === "cancelled") expect(rows[0]).toMatchObject({ status: "cancelled", runId: null, payload: { issueId: f.issue.id } });
  });

  it("retains failure backoff for a real wait-persistence database error", async () => {
    // This case observes the millisecond before retry. Freeze before any
    // fixture or worker can arm a timer; it never starts a child process.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: false });
    const f = await fixture();
    await createAgentLifecycle(ctx.db).pauseAgent(f.agent.id);
    const request = await requestTaskRetry({ db: ctx.db, companyId: f.companyId, issueId: f.issue.id, actorId: f.actorId,
      observedRunId: f.source.id, idempotencyKey: randomUUID() });
    await ctx.db.execute(sql`create function c1_refusal_fault() returns trigger language plpgsql as $$
      begin if new.reason = 'task_retry' and new.payload ? 'executionWait' then
        raise exception 'C1 injected wait persistence failure'; end if; return new; end $$`);
    await ctx.db.execute(sql`create trigger c1_refusal_fault before update on agent_wakeup_requests
      for each row execute function c1_refusal_fault()`);
    try {
      await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
      await waitForReal(() => expect(errors).toHaveLength(1));
      const failure = errors[0] as AggregateError;
      expect(failure).toBeInstanceOf(AggregateError);
      expect(String(failure.errors[0]?.errors[0]?.cause?.message)).toContain("C1 injected wait persistence failure");
      const due = errorTimes[0] + 30_000;
      // Other owners may publish a coalesced deadline after their real SQL
      // settles. Run those saved deadlines without reaching the failed retry.
      await waitForReal(async () => {
        await Promise.allSettled([...passes]); await immediate();
        const next = ctx.coordinator.nextWakeAt();
        if (next !== null && next < due) {
          await vi.advanceTimersByTimeAsync(Math.max(1, next - Date.now() + 1));
          await Promise.allSettled([...passes]); await immediate();
        }
        expect(errors).toHaveLength(1);
        expect(ctx.coordinator.nextWakeAt()).toBe(due);
      });
      expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, request.requestId!)))[0].payload?.executionWait).toBeUndefined();
      await vi.advanceTimersByTimeAsync(due - Date.now() - 1);
      expect(errors).toHaveLength(1);
      await ctx.db.execute(sql`drop trigger c1_refusal_fault on agent_wakeup_requests`);
      await ctx.db.execute(sql`drop function c1_refusal_fault()`);
      errors.length = 0;
      for (let n = 0; n < 3; n++) {
        await vi.advanceTimersByTimeAsync(31_000); await Promise.allSettled([...passes]); await immediate();
      }
      expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, request.requestId!)))[0].payload?.executionWait)
        .toMatchObject({ reason: "agent.not_invokable" });
      await quiet();
    } finally {
      await ctx.db.execute(sql`drop trigger if exists c1_refusal_fault on agent_wakeup_requests`);
      await ctx.db.execute(sql`drop function if exists c1_refusal_fault()`);
    }
  });

  it("does not park an unrelated HTTP409 as a persisted refusal", async () => {
    const f = await fixture();
    const [wake] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "on_demand", reason: "task_retry", status: "deferred_issue_execution" }).returning();
    const failure = conflict("Unexpected admission conflict");
    let fail = true, failedAt = 0;
    const resume = vi.fn(async (scope: { onError?: (error: unknown) => void }) => {
      if (fail) { failedAt = Date.now(); scope.onError?.(failure); }
    });
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: async () => {}, createNativeBatch: () => async () => {},
      schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    expect(errors).toHaveLength(1);
    expect((errors[0] as AggregateError).errors[0].errors).toEqual([failure]);
    expect(ctx.coordinator.nextWakeAt()).toBe(failedAt + 30_000);
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id)))[0].status).toBe("deferred_issue_execution");
    errors.length = 0; fail = false;
    await vi.advanceTimersByTimeAsync(30_000);
    await waitForReal(() => expect(resume).toHaveBeenCalledTimes(2));
    await quiet();
  });

  async function nativeCohort(f: Awaited<ReturnType<typeof fixture>>, count = 2, completeAfter = 1) {
    const failures: unknown[] = [];
    let delivered = 0;
    const listener = createServer(async (request, response) => {
      try {
        let body = "";
        for await (const chunk of request) body += chunk;
        const { runId } = JSON.parse(body) as { runId: string };
        const [run] = await ctx.db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId),
          eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, f.agent.id)));
        const issueId = run?.contextSnapshot?.issueId;
        const [target] = typeof issueId === "string" ? await ctx.db.select().from(issues).where(and(eq(issues.id, issueId),
          eq(issues.companyId, f.companyId), eq(issues.assigneeAgentId, f.agent.id))) : [];
        if (!run || !target) throw new Error("Unknown native cohort run");
        delivered++;
        if (delivered >= completeAfter) await issueService(ctx.db).update(target.id, { status: "done" });
        else await issueService(ctx.db).addComment(target.id, "This native batch was handled.", { agentId: f.agent.id, runId: run.id });
        response.end("ok");
      } catch (error) { failures.push(error); response.statusCode = 500; response.end("completion failed"); }
    });
    await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
    extraStops.push(async () => { listener.closeAllConnections(); await new Promise<void>(resolve => listener.close(() => resolve())); });
    const port = (listener.address() as { port: number }).port;
    const script = `fetch("http://127.0.0.1:${port}/complete", {method:"POST",body:JSON.stringify({runId:process.env.PAPERCLIP_RUN_ID})}).then(async response=>{if(!response.ok)throw new Error(await response.text());console.log("receipt-proof")}).catch(error=>{console.error(error);process.exitCode=1})`;
    await ctx.db.update(agents).set({ adapterConfig: { command: process.execPath, args: ["-e", script], cwd: process.cwd() } })
      .where(eq(agents.id, f.agent.id));
    const at = Date.now();
    const intents = await ctx.db.insert(agentWakeupRequests).values(Array.from({ length: count }, (_, index) => ({
      reason: index % 2 ? "issue_blockers_resolved" : "issue_children_completed",
      companyId: f.companyId, agentId: f.agent.id, source: "automation", triggerDetail: "system",
      status: "queued", requestedByActorType: "system", requestedByActorId: "native-status-committer",
      requestedAt: new Date(at - (count - index) * 1000), idempotencyKey: `native-cohort:${index}:${f.issue.id}`,
      payload: { issueId: f.issue.id, taskId: f.issue.id,
        _paperclipWakeContext: { issueId: f.issue.id, taskId: f.issue.id, source: "native_status_decision" } },
    }))).returning();
    return { intents, failures };
  }
  async function nativeCohortResult(f: Awaited<ReturnType<typeof fixture>>, cohort: Awaited<ReturnType<typeof nativeCohort>>,
    owners = [ctx.heartbeat]) {
    await waitForReal(async () => {
      const rows = await ctx.db.select().from(agentWakeupRequests).where(sql`${agentWakeupRequests.id} in ${cohort.intents.map(row => row.id)}`);
      expect(rows.map(row => row.status)).toEqual(cohort.intents.map(() => "coalesced"));
    }, { timeout: 15_000 });
    const dispatched = await ctx.db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
      sql`${agentWakeupRequests.requestedByActorId} like 'native-status-wake-dispatch:%'`,
      sql`${agentWakeupRequests.payload}->>'issueId' = ${f.issue.id}`));
    expect(dispatched.map(row => ({ id: row.id, runId: row.runId, status: row.status }))).toHaveLength(1);
    const [first, second] = await ctx.db.select().from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.id} in ${cohort.intents.map(row => row.id)}`);
    expect(first.runId).toBeTruthy(); expect(second.runId).toBe(first.runId);
    expect((await ctx.db.select().from(agentWakeupRequests).where(sql`${agentWakeupRequests.id} in ${cohort.intents.map(row => row.id)}`))
      .every(row => row.runId === first.runId)).toBe(true);
    await waitForReal(async () => {
      await Promise.all(owners.map(owner => owner.drainActiveRunExecutions()));
      const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, first.runId!));
      expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode })).toBe("succeeded");
      expect(run.stdoutExcerpt).toContain("receipt-proof");
    }, { timeout: 15_000 });
    expect(cohort.failures).toEqual([]);
    return first.runId!;
  }
  it("coalesces two due native status intents through the registered receipt worker", async () => {
    const f = await fixture(), cohort = await nativeCohort(f);
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await nativeCohortResult(f, cohort); await quiet();
  });
  it("preserves one dispatch for the canonical hundred-intent native batch", async () => {
    const f = await fixture(), cohort = await nativeCohort(f, 100);
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await nativeCohortResult(f, cohort); await quiet();
  });
  it("keeps other issues and companies separate within one native worker batch", async () => {
    const f = await fixture(), cohort = await nativeCohort(f), foreign = await fixture(), foreignCohort = await nativeCohort(foreign);
    const [otherIssue] = await ctx.db.insert(issues).values({ companyId: f.companyId, assigneeAgentId: f.agent.id,
      status: "todo", title: "Separate native issue" }).returning();
    const otherIntents = await ctx.db.insert(agentWakeupRequests).values(cohort.intents.map((_, index) => ({
      companyId: f.companyId, agentId: f.agent.id, source: "automation", triggerDetail: "system",
      reason: index ? "issue_blockers_resolved" : "issue_children_completed", status: "queued",
      requestedByActorType: "system", requestedByActorId: "native-status-committer",
      idempotencyKey: `other-native-issue:${index}:${otherIssue.id}`,
      payload: { issueId: otherIssue.id, taskId: otherIssue.id,
        _paperclipWakeContext: { issueId: otherIssue.id, taskId: otherIssue.id, source: "native_status_decision" } },
    }))).returning();
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    const first = await nativeCohortResult(f, cohort);
    const other = await nativeCohortResult({ ...f, issue: otherIssue }, { intents: otherIntents, failures: cohort.failures });
    const third = await nativeCohortResult(foreign, foreignCohort);
    expect(new Set([first, other, third]).size).toBe(3); await quiet();
  });
  it("dispatches a notice committed during held admission in a fresh native pass even with old requestedAt", async () => {
    const f = await fixture(), cohort = await nativeCohort(f, 2, 2);
    let allowLate!: () => void, began!: () => void, releaseIssue!: () => void, locked!: () => void;
    const lateGate = new Promise<void>(resolve => { allowLate = resolve; });
    const lateBegan = new Promise<void>(resolve => { began = resolve; });
    const issueGate = new Promise<void>(resolve => { releaseIssue = resolve; });
    const issueLocked = new Promise<void>(resolve => { locked = resolve; });
    let late: typeof agentWakeupRequests.$inferSelect | undefined;
    const lateRequestedAt = new Date(Date.now() - 60_000);
    const lateTransaction = ctx.db.transaction(async tx => {
      await tx.execute(sql`select 1`); began(); await lateGate;
      const id = randomUUID();
      await notifyNativeStatusWakeWork(tx, { companyId: f.companyId, requestId: id });
      [late] = await tx.insert(agentWakeupRequests).values({ id, companyId: f.companyId, agentId: f.agent.id,
        source: "automation", triggerDetail: "system", reason: "issue_children_completed", status: "queued",
        requestedByActorType: "system", requestedByActorId: "native-status-committer", requestedAt: lateRequestedAt,
        idempotencyKey: `late-native:${id}`,
        payload: { issueId: f.issue.id, taskId: f.issue.id,
          _paperclipWakeContext: { issueId: f.issue.id, taskId: f.issue.id, source: "native_status_decision" } },
      }).returning();
    });
    await lateBegan;
    const issueLock = ctx.db.transaction(async tx => {
      await tx.select().from(issues).where(eq(issues.id, f.issue.id)).for("update"); locked(); await issueGate;
    });
    await issueLocked;
    const registration = ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain);
    try {
      await waitForReal(async () => expect((await ctx.db.select().from(agentWakeupRequests)
        .where(sql`${agentWakeupRequests.id} in ${cohort.intents.map(row => row.id)}`)).some(row => row.status === "claimed")).toBe(true), { timeout: 5000 });
      const [claimed] = await ctx.db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
        eq(agentWakeupRequests.status, "claimed")));
      allowLate(); await lateTransaction;
      expect(late!.requestedAt.getTime()).toBeLessThanOrEqual(claimed.claimedAt!.getTime());
    } finally { allowLate(); releaseIssue(); await Promise.all([lateTransaction, issueLock]); }
    await registration.ready;
    let lateRunId: string | null = null;
    await waitForReal(async () => {
      const [saved] = await ctx.db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
        eq(agentWakeupRequests.requestedByActorType, "system"),
        eq(agentWakeupRequests.requestedByActorId, `native-status-wake-dispatch:${late!.id}`)));
      expect(saved?.runId, JSON.stringify(saved)).toBeTruthy(); lateRunId = saved.runId;
    }, { timeout: 45_000 });
    const originals = await ctx.db.select().from(agentWakeupRequests).where(sql`${agentWakeupRequests.id} in ${cohort.intents.map(row => row.id)}`);
    expect(originals.every(row => row.runId === originals[0].runId)).toBe(true);
    expect(lateRunId).not.toBe(originals[0].runId);
    await waitForReal(async () => {
      await ctx.heartbeat.drainActiveRunExecutions();
      const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, lateRunId!));
      expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode })).toBe("succeeded");
      expect(run.stdoutExcerpt).toContain("receipt-proof");
      expect(run.contextSnapshot?.nativeStatusWakeIntentId).toBe(late!.id);
    }, { timeout: 15_000 });
    expect(cohort.failures).toEqual([]);
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, late!.id)))[0].status).toBe("coalesced");
    expect(await ctx.db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
      sql`${agentWakeupRequests.requestedByActorId} like 'native-status-wake-dispatch:%'`))).toHaveLength(2);
    await quiet();
  });
  it.each(["native claim", "execution wait"])("reconstructs an exact fresh %s deadline without probing early", async kind => {
    const f = await fixture(), updatedAt = new Date(), native = kind === "native claim";
    const [wake] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "automation", status: native ? "claimed" : "deferred_issue_execution", claimedAt: updatedAt, updatedAt,
      payload: native ? {} : { executionWait: { reason: "recovery" } },
      requestedByActorType: "system", requestedByActorId: native ? "native-status-committer" : null }).returning();
    const check = vi.fn(async (scope: { companyId?: string; requestId?: string }) => {
      await ctx.db.update(agentWakeupRequests).set({ status: "skipped" }).where(eq(agentWakeupRequests.id, scope.requestId!));
    });
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume: check, settleTaskChat: vi.fn(), createNativeBatch: () => check,
      schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    const due = updatedAt.getTime() + (native ? 60_000 : 30_000);
    expect(ctx.coordinator.nextWakeAt()).toBe(due); expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(due - Date.now() - 1); expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waitForReal(() => expect(check).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ companyId: f.companyId, requestId: wake.id })));
    await quiet();
  });
  it("reconciles the first drained producer and waits for resume without domain SQL", async () => {
    const f = await fixture(); ctx.drain = true;
    const resume = vi.fn(async () => {}), dispatchNative = vi.fn(async () => {});
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: vi.fn(), createNativeBatch: () => dispatchNative,
      schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    await ctx.db.transaction(async tx => {
      await notifyDeferredExecutionWork(tx, { companyId: f.companyId });
      await tx.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id, source: "on_demand",
        status: "deferred_issue_execution", reason: "task_retry" });
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(resume).not.toHaveBeenCalled(); expect(dispatchNative).not.toHaveBeenCalled();
    await waitForReal(() => expect(idleWorkSnapshot().active).toBe(0));
    ctx.drain = false; await vi.advanceTimersByTimeAsync(30_000);
    await waitForReal(() => expect(resume).toHaveBeenCalledTimes(1)); await quiet();
  });
  it.each([
    { name: "saved comment", payload: { _paperclipWakeContext: { wakeCommentIds: ["saved-comment"] } } },
    { name: "interaction", payload: { mutation: "interaction" } },
    { name: "execution wait", payload: { executionWait: { reason: "recovery" } } },
    { name: "interrupt", payload: { queuedCommentInterrupt: { actorId: "operator" } } },
  ])("activates only the committed company's $name receipt after an empty start", async ({ payload }) => {
    const f = await fixture(), foreign = await fixture();
    const resume = vi.fn(async () => {});
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: vi.fn(), createNativeBatch: () => vi.fn(),
      schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    const [other] = await ctx.db.insert(agentWakeupRequests).values({ companyId: foreign.companyId, agentId: foreign.agent.id,
      source: "on_demand", status: "deferred_issue_execution", payload }).returning();
    let requestId: string;
    await ctx.db.transaction(async tx => {
      await tx.transaction(async nested => {
        await notifyDeferredExecutionWork(nested, { companyId: f.companyId });
        const [row] = await nested.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
          source: "on_demand", status: "deferred_issue_execution", payload, updatedAt: new Date(Date.now() - 31_000) }).returning();
        requestId = row.id;
      });
      expect(resume).not.toHaveBeenCalled();
    });
    await waitForReal(() => expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ companyId: f.companyId, requestId })), { timeout: 5_000 });
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, other.id)))[0].status).toBe("deferred_issue_execution");
    await quiet();
  });
  it("reconstructs a cancelled legacy run's exact deferred queue even without comment payload", async () => {
    const f = await fixture();
    const [wake] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "on_demand", status: "deferred_issue_execution" }).returning();
    await ctx.db.update(heartbeatRuns).set({ status: "cancelled", resultJson: { queuedCommentInterruptQueueId: wake.id } })
      .where(eq(heartbeatRuns.id, f.source.id));
    const resume = vi.fn(async () => {});
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: vi.fn(), createNativeBatch: () => vi.fn(),
      schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ companyId: f.companyId, requestId: wake.id }));
    await quiet();
  });
  it("keeps a conversation Retry behind agent pause while ignoring retired Chat off values", async () => {
    await instanceSettingsService(ctx.db).updateExperimental({ enableAgentChat: false });
    const { f, lifecycle, lifecycleWorker, request, read } = await blockedRetry("paused agent", true);
    expect((await instanceSettingsService(ctx.db).getExperimental()).enableAgentChat).toBe(true);
    expect(await read()).toMatchObject({ status: "deferred_issue_execution", runId: null });
    await lifecycle.resumeAgent(f.agent.id);
    await lifecycleWorker.process(f.agent.id);
    let runId: string | null = null;
    await waitForReal(async () => {
      const saved = await read(); expect(saved.runId).toBeTruthy(); runId = saved.runId;
    }, { timeout: 40_000 });
    await waitForReal(async () => {
      await ctx.heartbeat.drainActiveRunExecutions();
      const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
      expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode, stderr: run.stderrExcerpt })).toBe("succeeded"); expect(run.stdoutExcerpt).toContain("receipt-proof");
    }, { timeout: 15_000 });
    expect(await ctx.db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId' = ${request.requestId}`)).toHaveLength(1);
    await quiet();
  });
});
