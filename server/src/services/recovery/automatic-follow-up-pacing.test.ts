import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, chatActions, chatEndpoints, companies, createDb, heartbeatRuns, issueComments, issueRecoveryActions, issues,
  nativeRunFinalizations, toolApplications, toolConnections } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { deliverReconciledExecutions } from "../execution-recovery-resolution.js";
import { withQueuedCommentIdsInWakePayload } from "../../lib/queued-comment-context.js";
import { ensureFreshContinuation } from "../fresh-continuation-fallback.js";
import { createPostgresRunDispatchAdapter } from "../../modules/run-dispatch/adapters/postgres.js";
import type { heartbeatService } from "../heartbeat.js";
import { sameRunResumeClaimEntry } from "../native-runtime/scheduled-resume-continuation.js";
import { AUTOMATIC_FOLLOW_UPS_PER_MINUTE, automaticFollowUpPacing } from "./automatic-follow-up-pacing.js";
import { automaticRunBrake } from "./automatic-run-brake.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
const TICK_MS = 5_000;
const AGENTS = 10;

suite("pacing of the first follow-up after a failed same-run retry", () => {
  type Database = ReturnType<typeof createDb>;
  type Wakeup = ReturnType<typeof heartbeatService>["wakeup"];
  let db!: Database;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const agentIds = Array.from({ length: AGENTS }, () => randomUUID());
  const servers: Database[] = [];

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-follow-up-pacing-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "FUP", requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values(agentIds.map((id, index) => ({ id, companyId, name: `Coder ${index}`, role: "engineer" as const,
      status: "idle" as const, adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {} })));
  }, 60_000);

  afterEach(async () => {
    vi.useRealTimers();
    automaticRunBrake.reset();
    await Promise.all(servers.splice(0).map(server => server.$client.end()));
    await db.execute(sql`truncate table issue_recovery_actions, native_run_finalizations, activity_log, agent_wakeup_requests, heartbeat_runs, issues cascade`);
  });

  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  function startServer() {
    const server = createDb(temporary!.connectionString);
    servers.push(server);
    return server;
  }

  async function seed(count: number, afterRetry = true) {
    const finishedAt = new Date(Date.now() - 1_000);
    const tasks = Array.from({ length: count }, (_, index) => ({ issueId: randomUUID(), runId: randomUUID(), agentId: agentIds[index % AGENTS]! }));
    await db.insert(issues).values(tasks.map(task => ({ id: task.issueId, companyId, title: "Continue the work", status: "todo" as const, assigneeAgentId: task.agentId })));
    await db.insert(heartbeatRuns).values(tasks.map(task => ({ id: task.runId, companyId, agentId: task.agentId, issueId: task.issueId,
      nativeIssueId: task.issueId, runtimeMode: "native" as const, nativePhase: "terminal_failure" as const, status: "failed", errorCode: "setup_failed",
      startedAt: finishedAt, finishedAt, createdAt: finishedAt, contextSnapshot: { issueId: task.issueId } })));
    await db.insert(nativeRunFinalizations).values(tasks.map(task => ({ runId: task.runId, companyId, issueId: task.issueId,
      phase: "terminal_failure" as const, attempt: 1, recoveryHistory: afterRetry
        ? [sameRunResumeClaimEntry({ at: finishedAt, controllerBootId: randomUUID(), providerAttempt: 1, failureDetail: null })] : [] })));
    await db.insert(issueRecoveryActions).values(tasks.map(task => ({ companyId, sourceIssueId: task.issueId, kind: "active_run_watchdog" as const,
      status: "resolved" as const, outcome: "restored" as const, resolvedAt: finishedAt, ownerType: "system" as const, returnOwnerAgentId: task.agentId,
      cause: "native_continuation_requires_reconciliation", fingerprint: `native-continuation:${task.runId}`, nextAction: "Continue the task.",
      evidence: { runId: task.runId, continuationDelivery: "pending", executionReconciliation: { runId: task.runId, providerStopped: true,
        actionOutcome: "mixed" }, freshContinuation: { sourceRunId: task.runId, recordedAt: finishedAt.toISOString() } } })));
    return tasks;
  }

  const starts: Array<{ server: Database; at: number; issueId: string }> = [];
  function wakeOn(server: Database): Wakeup {
    return (async (agentId: string, options: { idempotencyKey: string; contextSnapshot: { issueId: string } & Record<string, unknown> }) =>
      server.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${options.idempotencyKey}))`);
        const [existing] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.contextSnapshot}->>'recoveryActionId' = ${String(options.contextSnapshot.recoveryActionId)}`));
        if (existing) return existing;
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId, issueId: options.contextSnapshot.issueId, status: "running",
          startedAt: new Date(), createdAt: new Date(), contextSnapshot: options.contextSnapshot }).returning();
        starts.push({ server, at: Date.now(), issueId: options.contextSnapshot.issueId });
        return run!;
      })) as unknown as Wakeup;
  }

  const pending = async () => db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
    .where(sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`);

  async function deliverUntilDone(active: Database[], maxMinutes: number, onTick?: (tick: number) => Database[] | null) {
    const startedAt = Date.now();
    for (let tick = 0; tick * TICK_MS < maxMinutes * 60_000; tick += 1) {
      active = onTick?.(tick) ?? active;
      await Promise.all(active.map(server => deliverReconciledExecutions(server, wakeOn(server))));
      if (!(await pending()).length) break;
      vi.setSystemTime(Date.now() + TICK_MS);
    }
    return Date.now() - startedAt;
  }

  function busiestMinute(list: Array<{ at: number }>) {
    return Math.max(0, ...list.map(first => list.filter(other => other.at >= first.at && other.at < first.at + 60_000).length));
  }

  it.each([[10, 1], [10, 2], [50, 1], [50, 2], [200, 1], [200, 2]])("starts %i follow-ups on %i server(s) within the limit, each once", async (count, serverCount) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    starts.length = 0;
    const tasks = await seed(count);
    const active = Array.from({ length: serverCount }, startServer);
    const elapsedMs = await deliverUntilDone(active, Math.ceil(count / AUTOMATIC_FOLLOW_UPS_PER_MINUTE) * 1.2 + 1);

    expect(await pending()).toHaveLength(0);
    expect(starts).toHaveLength(count);
    expect(new Set(starts.map(start => start.issueId))).toEqual(new Set(tasks.map(task => task.issueId)));
    for (const server of active) expect(busiestMinute(starts.filter(start => start.server === server))).toBeLessThanOrEqual(AUTOMATIC_FOLLOW_UPS_PER_MINUTE);
    if (count <= AUTOMATIC_FOLLOW_UPS_PER_MINUTE) expect(elapsedMs).toBeLessThan(60_000);
  }, 180_000);

  it("keeps waiting follow-ups when the server is replaced", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    starts.length = 0;
    await seed(50);
    const first = startServer();
    const second = startServer();
    await deliverUntilDone([first], 8, tick => tick === 18 ? [second] : null);

    expect(await pending()).toHaveLength(0);
    expect(starts).toHaveLength(50);
    expect(new Set(starts.map(start => start.issueId)).size).toBe(50);
    expect(starts.filter(start => start.server === second).length).toBeGreaterThan(0);
  }, 120_000);

  type Task = Awaited<ReturnType<typeof seed>>[number];
  const ago = (ms: number) => new Date(Date.now() - ms);

  async function holdTask(task: Task) {
    await db.update(issueRecoveryActions).set({ status: "active", outcome: null, resolvedAt: null, evidence: { runId: task.runId } })
      .where(eq(issueRecoveryActions.sourceIssueId, task.issueId));
    await db.update(heartbeatRuns).set({ errorCode: "native_restart_recovery_blocked", processPid: 4242, processHostHash: "replaced-server",
      processStartedAt: ago(600_000) })
      .where(eq(heartbeatRuns.id, task.runId));
  }

  async function wake(task: Task, values: Partial<typeof agentWakeupRequests.$inferInsert> = {}) {
    const [row] = await db.insert(agentWakeupRequests).values({ companyId, agentId: task.agentId, source: "on_demand", status: "deferred_issue_execution",
      reason: "issue_commented", requestedByActorType: "user", requestedByActorId: "operator", requestedAt: new Date(),
      ...values, payload: { issueId: task.issueId, ...values.payload } }).returning();
    return row!;
  }

  const retryPayload = (task: Task, automatic = false) => ({ taskRetry: { schema: "paperclip.task-retry.v1", generationId: randomUUID(),
    sourceRunId: task.runId, actorId: "operator", ...(automatic ? { initiatedBy: "restart_recovery" } : {}) } });
  const retry = (task: Task, values: Partial<typeof agentWakeupRequests.$inferInsert> = {}, automatic = false) =>
    wake(task, { reason: "task_retry", ...values, payload: { ...retryPayload(task, automatic), ...values.payload } });

  async function message(task: Task, author: "user" | "agent" | "system" = "user") {
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: task.issueId, body: "Please also check the totals.", authorType: author,
      ...(author === "user" ? { authorUserId: "operator" } : author === "agent" ? { authorAgentId: task.agentId } : {}) }).returning();
    return comment!.id;
  }

  async function refusedRun(task: Task, request?: { id: string }, wakeReason = "issue_continuation_needed") {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: task.agentId, invocationSource: "automation", issueId: task.issueId,
      runtimeMode: "legacy", status: "queued", createdAt: ago(200), wakeupRequestId: request?.id ?? null, contextSnapshot: { issueId: task.issueId, wakeReason } }).returning();
    if (request) await db.update(agentWakeupRequests).set({ status: "queued", runId: run!.id }).where(eq(agentWakeupRequests.id, request.id));
    expect(await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ companyId, runId: run!.id, expectedStatus: "queued", now: new Date() }))
      .toMatchObject({ outcome: "cancelled", errorCode: "execution_reconciliation_required" });
    return run!;
  }

  async function channelMessage(task: Task) {
    const [application] = await db.insert(toolApplications).values({ companyId, name: "Chat", type: "chat" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: application!.id, name: "Chat", uid: randomUUID(),
      transport: "chat_sdk", connectionPurpose: "channel" }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({ companyId, connectionId: connection!.id, assignedAgentId: task.agentId, provider: "slack",
      publicId: randomUUID(), status: "active" }).returning();
    const request = await wake(task, { requestedByActorType: "system", requestedByActorId: "chat",
      payload: { commentId: await message(task, "system") } });
    await db.insert(chatActions).values({ id: request.id, companyId, endpointId: endpoint!.id, kind: "inbound_wakeup",
      providerActionId: request.id, payload: { issueId: task.issueId, agentId: task.agentId }, status: "processed" });
  }

  const waitingInput: Array<[string, (task: Task) => Promise<unknown>]> = [
    ["a saved message", async task => wake(task, { payload: { commentId: await message(task) } })],
    ["a saved answer without a message", task => wake(task, { reason: "interaction_resolved" })],
    ["a message joined to an agent's saved message", async task => wake(task, { requestedByActorType: "agent", requestedByActorId: task.agentId,
      payload: withQueuedCommentIdsInWakePayload({}, [await message(task, "agent"), await message(task)]) })],
    ["a message from a connected channel", channelMessage],
    ["a message whose run was refused", async task => refusedRun(task, await wake(task, { payload: { commentId: await message(task) } }), "issue_commented")],
    ["a saved Retry", task => retry(task)],
    ["a saved Retry that took over a message", async task => {
      const request = await retry(task);
      await wake(task, { status: "coalesced", payload: { commentId: await message(task), coalescedIntoWakeupRequestId: request.id } });
    }],
    ["a Retry joined to the follow-up", async task => { await retry(task); await refusedRun(task); }],
    ["a Retry whose run was refused", async task => refusedRun(task, await retry(task), "task_retry")],
    ["a Retry whose run was refused before an automatic run was refused", async task => {
      const request = await retry(task);
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: task.agentId, issueId: task.issueId, runtimeMode: "legacy",
        status: "cancelled", errorCode: "execution_reconciliation_required", wakeupRequestId: request.id, createdAt: ago(400), finishedAt: ago(300),
        contextSnapshot: { issueId: task.issueId, wakeReason: "task_retry" } }).returning();
      await db.update(agentWakeupRequests).set({ status: "cancelled", runId: run!.id }).where(eq(agentWakeupRequests.id, request.id));
      await refusedRun(task);
    }],
    ["a Retry joined to a run that was refused", async task => {
      const run = await refusedRun(task);
      await retry(task, { status: "coalesced", runId: run.id, finishedAt: new Date() });
    }],
  ];
  const automaticInput: Array<[string, (task: Task) => Promise<unknown>]> = [
    ["a saved automatic Retry", task => retry(task, {}, true)],
    ["an automatic Retry joined to the follow-up", async task => { await retry(task, {}, true); await refusedRun(task); }],
    ["an automatic Retry whose run was refused", async task => refusedRun(task, await retry(task, {}, true), "task_retry")],
    ["an agent's saved message", async task => wake(task, { requestedByActorType: "agent", requestedByActorId: task.agentId,
      payload: { commentId: await message(task, "agent") } })],
    ["a Retry from before the last run", task => retry(task, { requestedAt: ago(60_000) })],
    ["a Retry that the last run answered", task => retry(task, { status: "coalesced", runId: task.runId, requestedAt: ago(60_000) })],
    ["a Retry joined to an earlier follow-up", task => retry(task, { status: "coalesced", requestedAt: ago(60_000),
      payload: { coalescedIntoFreshContinuationOf: randomUUID() } })],
    ["a message that the last run received", async task => {
      const commentId = await message(task);
      await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: task.issueId, wakeCommentId: commentId } }).where(eq(heartbeatRuns.id, task.runId));
      await wake(task, { payload: { commentId } });
    }],
  ];

  it.each([...waitingInput.map(([name, save]) => ({ name, save, atOnce: true })), ...automaticInput.map(([name, save]) => ({ name, save, atOnce: false }))])(
    "when the limit is used up, $name starts at once: $atOnce", async ({ save, atOnce }) => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
      starts.length = 0;
      const [task] = await seed(1);
      await holdTask(task!);
      await save(task!);
      expect(await ensureFreshContinuation(db, { companyId, runId: task!.runId, trigger: "recovery_refused" }))
        .toMatchObject({ kind: expect.stringMatching(/continued$/) });
      expect(await pending()).toHaveLength(1);
      const server = startServer();
      const pacing = automaticFollowUpPacing(server);
      const [place] = Array.from({ length: AUTOMATIC_FOLLOW_UPS_PER_MINUTE }, () => pacing.reserve(new Date()));
      await deliverReconciledExecutions(server, wakeOn(server));
      expect(starts.map(start => start.issueId)).toEqual(atOnce ? [task!.issueId] : []);
      expect(await pending()).toHaveLength(atOnce ? 0 : 1);
      if (!atOnce) return;
      if (place!.heldUntil) throw new Error("The first place was held.");
      place!.release();
      expect(pacing.reserve(new Date()).heldUntil).toBeNull();
      expect(pacing.reserve(new Date()).heldUntil).not.toBeNull();
    }, 60_000);

  it("does not slow a follow-up whose run had no failed same-run retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    starts.length = 0;
    await seed(30, false);
    await deliverUntilDone([startServer()], 1);
    expect(starts).toHaveLength(30);
    expect(busiestMinute(starts)).toBe(30);
  }, 60_000);
});
