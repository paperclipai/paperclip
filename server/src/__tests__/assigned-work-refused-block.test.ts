import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, chatCompletionDeliveries, chatTaskHandoffs, companies, createDb, environments, heartbeatRuns,
  issueComments, issueRecoveryActions, issues,
} from "@paperclipai/db";
import { assignedWorkSweep, ASSIGNED_WORK_CONTINUED_ACTION } from "../services/recovery/assigned-work-sweep.js";
import { AUTOMATIC_FOLLOW_UPS_PER_MINUTE, createAutomaticFollowUpPacing } from "../services/recovery/automatic-follow-up-pacing.js";
import { chatCompletionDeliveryService } from "../services/chat-completion-delivery.js";
import { FRESH_CONTINUATION_SCHEMA, FRESH_CONTINUATION_CHECK_KEY, FRESH_CONTINUATION_LIMIT_REACHED_REASON, rearmLimitReachedFreshContinuationChecks } from "../services/fresh-continuation-fallback.js";
import { ordinarySweepFailureLimitReached } from "../services/recovery/continuation-ledger.js";
import { issueService } from "../services/issues.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { CONTINUATION_CAP, STALE_BLOCK_MS } from "../services/recovery/assigned-work-invariant.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping assigned-work refused-block tests: ${recoveryPostgresSupport.reason}`);

const HOUR = 60 * 60_000;

describePostgres("assigned-work sweep refused continuations and block reverts", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("assigned-work-refused-block-");
    db = createDb(temporary.connectionString);
  }, 240_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Refused block fixture", issuePrefix: `R${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Builder", adapterType: "codex_local", status: "idle", adapterConfig: {} });
    let number = 0;
    async function issue(values: Partial<typeof issues.$inferInsert> = {}) {
      const id = randomUUID();
      number += 1;
      await db.insert(issues).values({
        id, companyId, title: `Task ${number}`, status: "in_progress", assigneeAgentId: agentId,
        issueNumber: number, identifier: `R${companyId.slice(0, 7)}-${number}`, updatedAt: new Date(Date.now() - 3 * HOUR),
        createdAt: new Date(Date.now() - 5 * HOUR), ...values,
      });
      return id;
    }
    async function run(issueId: string, values: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
      const [row] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "on_demand", status: "interrupted",
        errorCode: "server_shutdown_interrupted", startedAt: new Date(Date.now() - 4 * HOUR), finishedAt: new Date(Date.now() - 3 * HOUR),
        livenessState: "needs_followup", contextSnapshot: { issueId, taskId: issueId }, createdAt: new Date(Date.now() - 4 * HOUR),
        ...values,
      }).returning();
      return row;
    }
    return { companyId, agentId, issue, run };
  }

  it("stops an ordinary sweep chain after identical spaced failures", async () => {
    const f = await seedCompany();
    let clock = new Date(Date.now() - 6 * HOUR);
    const issueId = await f.issue({ createdAt: new Date(clock.getTime() - HOUR), updatedAt: new Date(clock.getTime() - HOUR) });
    const fail = async (runId: string, previousRunId?: string) => f.run(issueId, {
      id: runId, issueId, status: "failed", errorCode: "workspace_provider_failed",
      error: "Synthetic workspace provider cannot access fixture", livenessState: "failed",
      createdAt: new Date(clock.getTime() - 4 * 60_000),
      startedAt: new Date(clock.getTime() - 4 * 60_000),
      finishedAt: new Date(clock.getTime() - 3 * 60_000),
      contextSnapshot: { issueId, taskId: issueId, ...(previousRunId ? {
        source: "issue.assigned_work_invariant", wakeReason: "issue_continuation_needed", previousRunId,
      } : {}) },
    });
    let last = randomUUID();
    await fail(last);
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    const sweep = assignedWorkSweep(db, { enqueueWakeup, now: () => clock });
    const competingSweep = assignedWorkSweep(db, { enqueueWakeup, now: () => clock });
    const outcomes: string[] = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const before = enqueueWakeup.mock.calls.length;
      const checks = attempt === 2 ? await Promise.all([
        sweep.checkIssue({ companyId: f.companyId, issueId }),
        competingSweep.checkIssue({ companyId: f.companyId, issueId }),
      ]) : [await sweep.checkIssue({ companyId: f.companyId, issueId })];
      outcomes.push(...checks.map(check => check.outcome));
      if (enqueueWakeup.mock.calls.length === before) break;
      const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
      const latest = rows.filter(r => r.action === ASSIGNED_WORK_CONTINUED_ACTION).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!;
      await db.update(activityLog).set({ createdAt: clock }).where(eq(activityLog.id, latest.id));
      const next = (await enqueueWakeup.mock.results[before]!.value as { id: string }).id;
      clock = new Date(clock.getTime() + 15 * 60_000);
      await fail(next, last);
      last = next;
    }
    expect(enqueueWakeup.mock.calls.length, JSON.stringify(outcomes)).toBeLessThanOrEqual(2);
    const [current] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(current.status).toBe("blocked");
    const holds = (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId)))
      .filter(row => row.status === "active" || row.status === "escalated");
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ cause: FRESH_CONTINUATION_LIMIT_REACHED_REASON, ownerType: "board" });
    clock = new Date(clock.getTime() + 60 * 60_000);
    await Promise.all([sweep.checkIssue({ companyId: f.companyId, issueId }), sweep.checkIssue({ companyId: f.companyId, issueId })]);
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    const retry = await requestTaskRetry({ db, companyId: f.companyId, issueId, actorId: "operator", actorSource: "session", idempotencyKey: randomUUID(), observedRunId: last });
    expect(retry).toMatchObject({ accepted: true, stale: false });
    expect(await ordinarySweepFailureLimitReached(db, { companyId: f.companyId, issueId, agentId: f.agentId, latestRunId: last })).toBe(false);
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
  }, 60_000);

  it.each(["identical", "changed_error", "human_comment", "human_retry", "succeeded", "provider_quota", "different_origin", "no_start", "different_chain"] as const)(
    "ordinary failure limit distinguishes %s evidence", async (scenario) => {
      const f = await seedCompany();
      const at = new Date(Date.now() - HOUR);
      const issueId = await f.issue();
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      for (let index = 0; index < ids.length; index += 1) {
        const time = new Date(at.getTime() + index * 15 * 60_000);
        await f.run(issueId, { id: ids[index], issueId, status: scenario === "succeeded" && index === 1 ? "succeeded" : "failed",
          errorCode: scenario === "provider_quota" ? "provider_quota" : "workspace_provider_failed",
          error: scenario === "changed_error" && index === 1 ? "Unrelated error text" : "Synthetic same failure",
          createdAt: time, startedAt: scenario === "no_start" && index === 1 ? null : time,
          finishedAt: new Date(time.getTime() + 1_000), livenessState: "failed",
          contextSnapshot: { issueId, taskId: issueId, ...(index > 0 ? { source: scenario === "different_origin" && index === 1 ? "person" : "issue.assigned_work_invariant",
            wakeReason: scenario === "human_retry" && index === 1 ? "task_retry" : "issue_continuation_needed",
            previousRunId: scenario === "different_chain" && index === 1 ? randomUUID() : ids[index - 1] } : {}) },
        });
      }
      if (scenario === "human_comment") {
        const time = new Date(at.getTime() + 20 * 60_000);
        await db.insert(issueComments).values({ companyId: f.companyId, issueId, authorType: "user", authorUserId: "synthetic",
          body: "Try again after correction", createdAt: time, updatedAt: time });
      }
      expect(await ordinarySweepFailureLimitReached(db, { companyId: f.companyId, issueId, agentId: f.agentId, latestRunId: ids[2]! }))
        .toBe(scenario === "identical");
    }, 60_000);

  it("does not reset the 7-day stale-block clock when a refused continuation reverts a block with null blockedTransitionAt", async () => {
    const f = await seedCompany();
    let clock = new Date();
    const originalUpdatedAt = new Date(clock.getTime() - STALE_BLOCK_MS + 12 * HOUR);
    const issueId = await f.issue({ status: "blocked", blockedTransitionAt: null, updatedAt: originalUpdatedAt });
    await f.run(issueId, { status: "failed", errorCode: "controller_lease_lost", livenessState: "failed", finishedAt: originalUpdatedAt });
    const enqueueWakeup = vi.fn(async () => null);
    const sweep = assignedWorkSweep(db, { enqueueWakeup, now: () => clock });

    expect(await sweep.checkIssue({ companyId: f.companyId, issueId })).toMatchObject({ outcome: "enqueue_refused" });
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.status).toBe("blocked");
    expect(after.blockedTransitionAt?.getTime()).toBe(originalUpdatedAt.getTime());
    expect(after.updatedAt.getTime()).toBe(originalUpdatedAt.getTime());

    // Advance past STALE_BLOCK_MS from the original block time: the sweep must
    // report stale and stop lifting/re-blocking the task.
    clock = new Date(originalUpdatedAt.getTime() + STALE_BLOCK_MS + HOUR);
    expect(await sweep.checkIssue({ companyId: f.companyId, issueId }))
      .toMatchObject({ outcome: "stale_reported", verdict: { kind: "violation", stale: true } });
    expect((await sweep.listSuspects({ companyId: f.companyId }, null, 100)).map(row => row.id)).not.toContain(issueId);
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
  }, 60_000);

  it.each([
    { blocked: false, person: true }, { blocked: false, person: false }, { blocked: true, person: true }, { blocked: true, person: false },
  ])("repairs a task behind a refused Retry while the start limit is used up only for a person (blocked=$blocked, person=$person)", async ({ blocked, person }) => {
    const f = await seedCompany();
    const at = new Date();
    const blockedAt = new Date(at.getTime() - 2 * HOUR);
    const issueId = await f.issue(blocked ? { status: "blocked", blockedTransitionAt: blockedAt, updatedAt: blockedAt } : {});
    const source = await f.run(issueId, { finishedAt: blockedAt, issueId });
    if (blocked) await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: issueId, kind: "active_run_watchdog", status: "active",
      ownerType: "system", cause: "execution_reconciliation_required", fingerprint: `legacy:${source!.id}`, nextAction: "Continue the task.",
      evidence: { runId: source!.id, previousStatus: "in_progress" }, updatedAt: blockedAt });
    const refusedAt = new Date(at.getTime() - 90 * 60_000);
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId, actorId: "operator", actorSource: "session", idempotencyKey: randomUUID(),
      observedRunId: source!.id, ...(person ? {} : { initiatedBy: "restart_recovery" as const }) });
    expect(receipt).toMatchObject({ accepted: true });
    const [retry] = await db.update(agentWakeupRequests).set({ status: "cancelled", requestedAt: refusedAt, finishedAt: refusedAt })
      .where(eq(agentWakeupRequests.id, receipt.requestId!)).returning();
    const refusedRun = await f.run(issueId, { status: "cancelled", errorCode: "execution_reconciliation_required", startedAt: null, createdAt: refusedAt, finishedAt: refusedAt,
      issueId, wakeupRequestId: retry!.id, contextSnapshot: { issueId, taskId: issueId, wakeReason: "task_retry" } });
    await db.update(agentWakeupRequests).set({ runId: refusedRun!.id }).where(eq(agentWakeupRequests.id, retry!.id));
    const pacing = createAutomaticFollowUpPacing();
    for (let place = 0; place < AUTOMATIC_FOLLOW_UPS_PER_MINUTE; place += 1) pacing.record(at);
    const sweep = assignedWorkSweep(db, { enqueueWakeup: vi.fn(async () => ({ id: randomUUID() }) as never), pacing, now: () => at });
    expect(await sweep.checkIssue({ companyId: f.companyId, issueId })).toMatchObject({ outcome: person ? "repaired" : "deferred_rate_limit" });
  }, 60_000);

  it("restores a continuedBySweep hold on refusal and keeps unchanged-refusal backoff across unrelated agent heartbeats", async () => {
    const f = await seedCompany();
    let clock = new Date();
    const blockedAt = new Date(clock.getTime() - 2 * HOUR);
    const issueId = await f.issue({ status: "blocked", blockedTransitionAt: blockedAt, updatedAt: blockedAt });
    const run = await f.run(issueId, {
      status: "failed", errorCode: "reusable_sandbox_resume_failed", livenessState: "failed",
      error: 'Failed to acquire lease: Reusable sandbox lease "x" could not be resumed (cause=transport_timeout); the lease was preserved and no replacement was created.',
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      startedAt: new Date(blockedAt.getTime() - 60_000), finishedAt: new Date(blockedAt.getTime() - 1_000),
      createdAt: new Date(blockedAt.getTime() - 60_000),
    });
    const originalNextAction = "Board operator: inspect the evidence, repair the runtime if appropriate.";
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue", status: "active",
      ownerType: "board", cause: "stranded_assigned_issue",
      fingerprint: `source_scoped_recovery:${f.companyId}:${issueId}:stranded_assigned_issue`,
      evidence: {
        previousStatus: "in_progress", latestRunId: run.id, latestRunErrorCode: "reusable_sandbox_resume_failed",
        routingPolicy: "board_escalation_no_takeover_v1",
      },
      nextAction: originalNextAction, attemptCount: 1, updatedAt: blockedAt,
    }).returning();
    await db.insert(activityLog).values({
      companyId: f.companyId, actorType: "system", actorId: "system", action: "issue.updated",
      entityType: "issue", entityId: issueId,
      details: { status: "blocked", previousStatus: "in_progress", source: "recovery.reconcile_stranded_assigned_issue" },
      createdAt: blockedAt,
    });

    let admit = false;
    const enqueueWakeup = vi.fn(async (agentId: string, opts?: { payload?: Record<string, unknown> | null; reason?: string | null }) => {
      if (!admit) return null;
      const [wake] = await db.insert(agentWakeupRequests).values({
        companyId: f.companyId, agentId, source: "automation",
        triggerDetail: "system", reason: opts?.reason ?? null, payload: opts?.payload ?? null, status: "queued",
      }).returning();
      return { id: wake.id } as never;
    });
    const sweep = assignedWorkSweep(db, { enqueueWakeup, now: () => clock });

    // Refusal 1: block and hold must both be put back intact.
    const first = await sweep.checkIssue({ companyId: f.companyId, issueId });
    expect(first).toMatchObject({ outcome: "enqueue_refused" });
    const [afterIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(afterIssue.status).toBe("blocked");
    expect(afterIssue.blockedTransitionAt?.getTime()).toBe(blockedAt.getTime());
    expect(afterIssue.updatedAt.getTime()).toBe(blockedAt.getTime());
    const [afterHold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.id));
    expect(afterHold).toMatchObject({
      status: "active", outcome: null, resolvedAt: null, ownerType: "board",
      resolutionNote: null, nextAction: originalNextAction,
    });

    // Unrelated agent heartbeat on another task flips status and bumps updatedAt/lastHeartbeatAt.
    clock = new Date(clock.getTime() + 60_000);
    await db.update(agents).set({ status: "running", lastHeartbeatAt: clock, updatedAt: clock }).where(eq(agents.id, f.agentId));
    expect(await sweep.checkIssue({ companyId: f.companyId, issueId })).toMatchObject({ outcome: "waiting_unchanged" });
    await db.update(agents).set({ status: "idle", lastHeartbeatAt: clock, updatedAt: clock }).where(eq(agents.id, f.agentId));
    expect(await sweep.checkIssue({ companyId: f.companyId, issueId })).toMatchObject({ outcome: "waiting_unchanged" });
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);

    // Refusal 2 after 2m backoff: next retryAt grows to 4m, hold stays active.
    clock = new Date(clock.getTime() + 2 * 60_000);
    const second = await sweep.checkIssue({ companyId: f.companyId, issueId });
    expect(second).toMatchObject({ outcome: "enqueue_refused" });
    expect(second!.retryAt!.getTime() - clock.getTime()).toBeGreaterThanOrEqual(4 * 60_000);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.id)))[0].status).toBe("active");

    // While still inside the 4m unchanged wait (at +2m after refusal 2), an environment-only
    // edit (defaultEnvironmentId) breaks the unchanged wait immediately and resolves the hold.
    clock = new Date(clock.getTime() + 2 * 60_000);
    expect(await sweep.checkIssue({ companyId: f.companyId, issueId })).toMatchObject({ outcome: "waiting_unchanged" });
    const [env] = await db.insert(environments).values({
      name: "Fallback Env", driver: "daytona", status: "ready",
    } as never).returning();
    admit = true;
    await db.update(agents).set({ defaultEnvironmentId: env.id, updatedAt: clock }).where(eq(agents.id, f.agentId));
    expect(await sweep.checkIssue({ companyId: f.companyId, issueId })).toMatchObject({ outcome: "repaired" });
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0].status).toBe("in_progress");
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.id)))[0])
      .toMatchObject({ status: "resolved", outcome: "restored" });
  }, 60_000);

  it("records the fresh continuation limit without replacing an existing recovery hold", async () => {
    const f = await seedCompany();
    let now = new Date();
    const issueId = await f.issue();
    const run = await f.run(issueId, { status: "failed", errorCode: "native_session_interrupted", livenessState: "failed",
      issueId, runtimeMode: "native", nativeIssueId: issueId, contextSnapshot: { issueId, wakeReason: "issue_recovery_action_restored" },
      createdAt: new Date(now.getTime() - 10 * 60_000), startedAt: new Date(now.getTime() - 10 * 60_000), finishedAt: new Date(now.getTime() - 9 * 60_000) });
    await db.insert(issueRecoveryActions).values(Array.from({ length: 8 }, (_, index) => ({
      companyId: f.companyId, sourceIssueId: issueId, kind: "active_run_watchdog" as const, status: "resolved" as const, outcome: "restored" as const,
      ownerType: "system" as const, cause: "fresh_continuation", fingerprint: `fresh-continuation:${randomUUID()}`, nextAction: "continued",
      evidence: { runId: randomUUID(), continuationDelivery: "delivered", freshContinuation: { schema: FRESH_CONTINUATION_SCHEMA,
        sourceRunId: randomUUID(), recordedAt: new Date(now.getTime() - (index + 1) * 15 * 60_000).toISOString() } } })));
    const nextAction = "Inspect the original recovery evidence.";
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue", status: "active",
      ownerType: "board", cause: "stranded_assigned_issue", fingerprint: `original:${randomUUID()}`, nextAction,
      evidence: { runId: run.id, latestRunId: run.id, previousStatus: "in_progress", sentinel: "preserve" },
    }).returning();
    const enqueueWakeup = vi.fn(async () => null);
    const sweep = assignedWorkSweep(db, { enqueueWakeup, now: () => now });
    const check = () => sweep.checkIssue({ companyId: f.companyId, issueId });
    expect(await check()).toMatchObject({ outcome: "left_to_hold_owner" });
    const [task] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(task.status).toBe("blocked");
    const [saved] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.id));
    expect(saved).toMatchObject({ status: "active", ownerType: "board", cause: "stranded_assigned_issue", nextAction,
      evidence: { sentinel: "preserve", runId: run.id, [FRESH_CONTINUATION_CHECK_KEY]: { reason: FRESH_CONTINUATION_LIMIT_REACHED_REASON, nextCheckAt: null } } });
    now = new Date(now.getTime() + 16 * 60_000);
    expect(await check()).toMatchObject({ outcome: "ok", verdict: { clause: "waiting", reason: "board_confirmation" } });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId))).filter(a => ["active","escalated"].includes(a.status))).toHaveLength(1);
    await db.transaction(tx => rearmLimitReachedFreshContinuationChecks(tx as unknown as typeof db, { companyId: f.companyId, issueId }, now));
    const [rearmed] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.id));
    expect(rearmed).toMatchObject({ status: "active", cause: "stranded_assigned_issue", evidence: { sentinel: "preserve",
      [FRESH_CONTINUATION_CHECK_KEY]: { nextCheckAt: now.getTime() } } });
  }, 60_000);

  describe("a chat that handed off the blocked task", () => {
    async function blockedHandoff(options: { limitReached: boolean }) {
      const f = await seedCompany();
      const now = new Date();
      const chatId = await f.issue({ status: "in_review", conversationAgentId: f.agentId, conversationUserId: "owner", conversationState: "active" });
      const issueId = await f.issue();
      await f.run(issueId, { status: "failed", errorCode: options.limitReached ? "native_session_interrupted" : "controller_lease_lost",
        livenessState: "failed", issueId, ...(options.limitReached ? { runtimeMode: "native" as const, nativeIssueId: issueId, contextSnapshot: { issueId, wakeReason: "issue_recovery_action_restored" },
          createdAt: new Date(now.getTime() - 10 * 60_000), startedAt: new Date(now.getTime() - 10 * 60_000), finishedAt: new Date(now.getTime() - 9 * 60_000) } : {}) });
      if (options.limitReached) await db.insert(issueRecoveryActions).values(Array.from({ length: 8 }, (_, index) => ({
        companyId: f.companyId, sourceIssueId: issueId, kind: "active_run_watchdog" as const, status: "resolved" as const, outcome: "restored" as const,
        ownerType: "system" as const, cause: "fresh_continuation", fingerprint: `fresh-continuation:${randomUUID()}`, nextAction: "continued",
        evidence: { runId: randomUUID(), continuationDelivery: "delivered", freshContinuation: { schema: FRESH_CONTINUATION_SCHEMA,
          sourceRunId: randomUUID(), recordedAt: new Date(now.getTime() - (index + 1) * 15 * 60_000).toISOString() } } })));
      await db.insert(chatTaskHandoffs).values({ taskId: issueId, companyId: f.companyId, conversationId: chatId, agentId: f.agentId, sessionGeneration: 0 });
      await issueService(db).update(issueId, { status: "blocked" });
      const deliveriesOf = () => db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.taskId, issueId));
      const [first] = await deliveriesOf();
      expect(first).toMatchObject({ outcome: "blocked", status: "pending" });
      const sweep = assignedWorkSweep(db, { enqueueWakeup: vi.fn(async () => null) });
      const wakeup = vi.fn(async () => null);
      const deliverAll = async () => {
        const chat = chatCompletionDeliveryService(db, { wakeup });
        await chat.sweepPending();
        await db.update(chatCompletionDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(chatCompletionDeliveries.taskId, issueId));
        await chat.sweepPending();
      };
      return { f, issueId, first: first!, deliveriesOf, wakeup, deliverAll,
        check: () => sweep.checkIssue({ companyId: f.companyId, issueId }) };
    }

    it.each([
      { limitReached: true, reportedAs: "blocked" as const }, { limitReached: true, reportedAs: "stopped" as const },
      { limitReached: false, reportedAs: "blocked" as const },
    ])("hears nothing new when a reported block is put back (limitReached=$limitReached, reportedAs=$reportedAs)", async ({ limitReached, reportedAs }) => {
      const task = await blockedHandoff({ limitReached });
      await db.update(chatCompletionDeliveries).set({ status: "delivered", outcome: reportedAs }).where(eq(chatCompletionDeliveries.id, task.first.id));
      expect(await task.check()).toMatchObject({ outcome: limitReached ? "left_to_hold_owner" : "enqueue_refused" });
      const [issue] = await db.select().from(issues).where(eq(issues.id, task.issueId));
      expect(issue).toMatchObject({ status: "blocked", statusVersion: task.first.statusVersion + 2 });
      await task.deliverAll();
      expect(await task.deliveriesOf()).toMatchObject([{ id: task.first.id, status: "delivered", statusVersion: issue!.statusVersion }]);
      expect(task.wakeup).not.toHaveBeenCalled();
    }, 60_000);

    it("still hears about a block that was put back before the chat reported it", async () => {
      const task = await blockedHandoff({ limitReached: true });
      expect(await task.check()).toMatchObject({ outcome: "left_to_hold_owner" });
      expect((await task.deliveriesOf()).map(row => row.status).sort()).toEqual(["pending", "superseded"]);
    }, 60_000);

    it("hears about a new block after the task really moved on", async () => {
      const task = await blockedHandoff({ limitReached: false });
      await db.update(chatCompletionDeliveries).set({ status: "delivered" }).where(eq(chatCompletionDeliveries.id, task.first.id));
      await task.check();
      await issueService(db).update(task.issueId, { status: "in_progress" });
      await issueService(db).update(task.issueId, { status: "blocked" });
      expect((await task.deliveriesOf()).map(row => row.status).sort()).toEqual(["delivered", "pending"]);
    }, 60_000);
  });

  it("caps repeated refused continuations per hour even when task facts change between refusals", async () => {
    const f = await seedCompany();
    const issueId = await f.issue({ status: "blocked", blockedTransitionAt: new Date(Date.now() - 2 * HOUR) });
    await f.run(issueId, { status: "failed", errorCode: "controller_lease_lost", livenessState: "failed" });
    const now = new Date();
    for (let index = 0; index < CONTINUATION_CAP; index++) {
      // Older than the 15m max spacing so only the hourly cap can stop the next claim.
      const at = new Date(now.getTime() - (16 + index * 5) * 60_000);
      await db.insert(activityLog).values({
        companyId: f.companyId, actorType: "system", actorId: "system",
        action: ASSIGNED_WORK_CONTINUED_ACTION, entityType: "issue", entityId: issueId,
        details: { outcome: "not_started", stateKey: `distinct-state-${index}`, refusedAt: at.toISOString() },
        createdAt: at,
      });
    }
    const enqueueWakeup = vi.fn(async () => null);
    const sweep = assignedWorkSweep(db, { enqueueWakeup, now: () => now });
    expect(await sweep.checkIssue({ companyId: f.companyId, issueId })).toMatchObject({ outcome: "deferred_cap" });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  }, 60_000);

  it("repairs a stranded in_progress chat_channel task behind Run A -> workspace_busy Run B -> execution_reconciliation_required Run C", async () => {
    const f = await seedCompany();
    const now = new Date();
    const runATime = new Date(now.getTime() - 20 * 60_000);
    const issueId = await f.issue({ status: "in_progress", originKind: "chat_channel", updatedAt: runATime });
    const runA = await f.run(issueId, {
      runtimeMode: "native",
      status: "failed",
      errorCode: "native_restart_recovery_blocked",
      error: "native_retry_source_superseded",
      createdAt: runATime,
      startedAt: new Date(runATime.getTime() + 1_000),
      finishedAt: new Date(runATime.getTime() + 60_000),
    });
    await db.insert(issueRecoveryActions).values({
      companyId: f.companyId,
      sourceIssueId: issueId,
      kind: "active_run_watchdog",
      status: "active",
      ownerType: "board",
      returnOwnerAgentId: f.agentId,
      cause: "native_restart_recovery_blocked",
      fingerprint: `native-restart:${runA.id}`,
      nextAction: "This run stopped before it finished. Your saved work is kept.",
      evidence: { runId: runA.id, reason: "native_retry_source_superseded", trigger: "same_run_retry" },
      updatedAt: runA.finishedAt!,
    });
    const runBTime = new Date(runATime.getTime() + 70_000);
    const runB = await f.run(issueId, {
      runtimeMode: "legacy",
      status: "cancelled",
      errorCode: "workspace_busy",
      error: "Workspace is busy",
      createdAt: runBTime,
      startedAt: new Date(runBTime.getTime() + 1_000),
      finishedAt: new Date(runBTime.getTime() + 2_000),
      resultJson: {
        executionRecovery: { kind: "workspace_wait", providerWorkStarted: false },
        cancellation: { source: "control_plane", expected: true, initiator: { type: "system" }, reason: "Waiting", recordedAt: runBTime.toISOString() },
      },
    });
    const runCTime = new Date(runBTime.getTime() + 5_000);
    await f.run(issueId, {
      runtimeMode: "legacy",
      status: "cancelled",
      errorCode: "execution_reconciliation_required",
      error: "Saved work recovered. Retry continues from it.",
      retryOfRunId: runB.id,
      scheduledRetryReason: "workspace_busy",
      createdAt: runCTime,
      startedAt: null,
      finishedAt: new Date(runCTime.getTime() + 1_000),
      resultJson: { stopReason: "execution_reconciliation_required", timeoutSource: "stale_queued_run_gate" },
    });

    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    const sweep = assignedWorkSweep(db, { enqueueWakeup, now: () => now });
    const suspects = (await sweep.listSuspects({ companyId: f.companyId }, null, 100)).map(row => row.id);
    expect(suspects).toContain(issueId);
    expect(await sweep.checkIssue({ companyId: f.companyId, issueId })).toMatchObject({ outcome: "repaired" });
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(actions[0]).toMatchObject({ status: "resolved", outcome: "restored" });
    expect(actions[0]?.evidence).toMatchObject({
      freshContinuation: { sourceRunId: runA.id, trigger: "assigned_work" },
      continuationDelivery: "pending",
    });
  }, 60_000);

  it.each(["user_stop", "person_owned_failure", "reassigned_agent"] as const)(
    "keeps a chat_channel task waiting on conversation when execution_reconciliation_required is behind %s",
    async mode => {
      const f = await seedCompany();
      const now = new Date();
      const runATime = new Date(now.getTime() - 20 * 60_000);
      const issueId = await f.issue({ status: "in_progress", originKind: "chat_channel", updatedAt: runATime });
      const runA = await f.run(issueId, {
        runtimeMode: "native",
        status: mode === "user_stop" ? "cancelled" : "failed",
        errorCode: mode === "user_stop" ? "cancelled"
          : mode === "person_owned_failure" ? "provider_auth_failed"
            : "native_restart_recovery_blocked",
        error: mode === "user_stop" ? "Stopped"
          : mode === "person_owned_failure" ? "Auth failed"
            : "native_retry_source_superseded",
        createdAt: runATime,
        startedAt: new Date(runATime.getTime() + 1_000),
        finishedAt: new Date(runATime.getTime() + 60_000),
        resultJson: mode === "user_stop" ? {
          cancellation: { source: "operator", expected: true, initiator: { type: "user", id: "owner" }, reason: "Stopped", recordedAt: runATime.toISOString() },
        } : null,
      });
      await db.insert(issueRecoveryActions).values({
        companyId: f.companyId,
        sourceIssueId: issueId,
        kind: "active_run_watchdog",
        status: "active",
        ownerType: mode === "reassigned_agent" ? "system" : "board",
        cause: "native_continuation_requires_reconciliation",
        fingerprint: `native:${runA.id}`,
        nextAction: "Send a message to continue.",
        evidence: { runId: runA.id },
        updatedAt: runA.finishedAt!,
      });
      const runBTime = new Date(runATime.getTime() + 70_000);
      await f.run(issueId, {
        runtimeMode: "legacy",
        status: "cancelled",
        errorCode: "execution_reconciliation_required",
        error: "Saved work recovered.",
        createdAt: runBTime,
        startedAt: null,
        finishedAt: new Date(runBTime.getTime() + 1_000),
        resultJson: { stopReason: "execution_reconciliation_required", timeoutSource: "stale_queued_run_gate" },
      });
      if (mode === "reassigned_agent") {
        const [newAgent] = await db.insert(agents).values({
          companyId: f.companyId,
          name: "New Engineer",
          role: "engineer",
          status: "idle",
          adapterType: "process",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        }).returning();
        await db.update(issues).set({ assigneeAgentId: newAgent!.id }).where(eq(issues.id, issueId));
      }

      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      const sweep = assignedWorkSweep(db, { enqueueWakeup, now: () => now });
      if (mode === "reassigned_agent") {
        expect((await sweep.listSuspects({ companyId: f.companyId }, null, 100)).map(row => row.id)).not.toContain(issueId);
      }
      expect(await sweep.checkIssue({ companyId: f.companyId, issueId })).toMatchObject({
        outcome: "ok",
        verdict: { clause: "waiting", reason: "conversation" },
      });
      expect(enqueueWakeup).not.toHaveBeenCalled();
    },
    60_000,
  );
});
