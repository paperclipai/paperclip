import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, chatActions, chatEndpoints, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issueRecoveryActions, issues,
  nativeRunFinalizations, toolApplications, toolConnections } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { deliverReconciledExecutions } from "../execution-recovery-resolution.js";
import { createDurableChatWakeupRequest } from "../durable-chat-wakeup.js";
import { buildExecutionContinuation } from "../execution-continuation.js";
import { queueIssueAssignmentWakeup } from "../issue-assignment-wakeup.js";
import { EXTERNAL_CHAT_MESSAGE_WAKE_MUTATION, EXTERNAL_CHAT_MESSAGE_WAKE_REASON } from "../queued-comment-delivery.js";
import { ensureFreshContinuation } from "../fresh-continuation-fallback.js";
import { createPostgresRunDispatchAdapter } from "../../modules/run-dispatch/adapters/postgres.js";
import { heartbeatService } from "../heartbeat.js";
import { sameRunResumeClaimEntry } from "../native-runtime/scheduled-resume-continuation.js";
import { AUTOMATIC_FOLLOW_UPS_PER_MINUTE, automaticFollowUpPacing, createAutomaticFollowUpPacing } from "./automatic-follow-up-pacing.js";
import { automaticRunBrake } from "./automatic-run-brake.js";
import { requestTaskRetry } from "../task-retry.js";
import { resetTables } from "../../__tests__/helpers/reset-tables.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
const TICK_MS = 5_000;
const AGENTS = 10;

describe("the follow-up limit", () => {
  it("gives a start back only once, also when other starts have the same time", () => {
    const pacing = createAutomaticFollowUpPacing();
    const at = new Date(1_000_000);
    const reservations = Array.from({ length: AUTOMATIC_FOLLOW_UPS_PER_MINUTE }, () => pacing.reserve(at));
    const first = reservations[0]!;
    if (first.heldUntil) throw new Error("The first start was held.");

    first.release();
    first.release();

    expect(pacing.reserve(at).heldUntil).toBeNull();
    expect(pacing.reserve(at).heldUntil).not.toBeNull();
  });
});

suite("pacing of the first follow-up after a failed same-run retry", () => {
  type Database = ReturnType<typeof createDb>;
  type Wakeup = ReturnType<typeof heartbeatService>["wakeup"];
  let db!: Database;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const agentIds = Array.from({ length: AGENTS }, () => randomUUID());
  const otherAgentId = randomUUID();
  const endpoints = new Map<string, string>();
  const servers: Database[] = [];

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-follow-up-pacing-");
    db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({ id: "operator", name: "Operator", email: "operator@example.test", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "FUP", requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalId: "operator", principalType: "user", status: "active", membershipRole: "owner" });
    await db.insert(agents).values(agentIds.map((id, index) => ({ id, companyId, name: `Coder ${index}`, role: "engineer" as const,
      status: "idle" as const, adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {} })));
    await db.insert(agents).values({ id: otherAgentId, companyId, name: "Reviewer", role: "engineer", adapterType: "paperclip_runner",
      adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const [application] = await db.insert(toolApplications).values({ companyId, name: "Chat", type: "chat" }).returning();
    for (const agentId of agentIds) {
      const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: application!.id, name: agentId, uid: randomUUID(),
        transport: "chat_sdk", connectionPurpose: "channel" }).returning();
      const [endpoint] = await db.insert(chatEndpoints).values({ companyId, connectionId: connection!.id, assignedAgentId: agentId, provider: "slack",
        publicId: randomUUID(), status: "active" }).returning();
      endpoints.set(agentId, endpoint!.id);
    }
  }, 60_000);

  afterEach(async () => {
    vi.useRealTimers();
    automaticRunBrake.reset();
    await Promise.all(servers.splice(0).map(server => server.$client.end()));
    await resetTables(db, "issue_recovery_actions", "native_run_finalizations", "activity_log", "agent_wakeup_requests", "heartbeat_runs", "issues");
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

  type Wake = typeof agentWakeupRequests.$inferSelect;
  type Author = "web" | "linked" | "channel" | "agent" | "answer";
  const wakeByKey = async (key: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key)))[0]!;

  async function retry(task: Task, options: { automatic?: "restart_recovery" | "provider_limit_reset"; observedRunId?: string } = {}): Promise<Wake> {
    const key = randomUUID();
    expect(await requestTaskRetry({ db, companyId, issueId: task.issueId, actorId: "operator", actorSource: "session", idempotencyKey: key,
      observedRunId: options.observedRunId ?? task.runId, ...(options.automatic ? { initiatedBy: options.automatic } : {}) })).toMatchObject({ accepted: true });
    return wakeByKey(`task-retry:${key}`);
  }

  async function send(task: Task, author: Author): Promise<Wake> {
    const heartbeat = heartbeatService(db);
    const actor = author === "agent" ? { requestedByActorType: "agent" as const, requestedByActorId: otherAgentId }
      : author === "channel" ? { requestedByActorType: "system" as const, requestedByActorId: "chat:sender" }
        : { requestedByActorType: "user" as const, requestedByActorId: "operator" };
    const key = randomUUID();
    if (author === "answer") {
      await heartbeat.wakeup(task.agentId, { source: "automation", triggerDetail: "system", reason: "interaction_resolved", idempotencyKey: key, ...actor,
        payload: { issueId: task.issueId }, contextSnapshot: { issueId: task.issueId, taskId: task.issueId, wakeReason: "interaction_resolved" } });
      return wakeByKey(key);
    }
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: task.issueId, body: "Please also check the totals.",
      ...(author === "agent" ? { authorType: "agent" as const, authorAgentId: otherAgentId }
        : author === "channel" ? { authorType: "system" as const } : { authorType: "user" as const, authorUserId: "operator" }) }).returning();
    if (author === "web" || author === "agent") {
      await heartbeat.wakeup(task.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented", idempotencyKey: key, ...actor,
        payload: { issueId: task.issueId, commentId: comment!.id }, contextSnapshot: { issueId: task.issueId, taskId: task.issueId,
          wakeReason: "issue_commented", wakeCommentId: comment!.id, wakeCommentIds: [comment!.id] } });
      return wakeByKey(key);
    }
    const [action] = await db.insert(chatActions).values({ companyId, endpointId: endpoints.get(task.agentId)!, kind: "inbound_wakeup",
      providerActionId: key, status: "processed", payload: { version: 1, issueId: task.issueId, agentId: task.agentId, commentId: comment!.id } }).returning();
    const durableChatRequest = createDurableChatWakeupRequest({ id: action!.id, companyId, agentId: task.agentId, issueId: task.issueId,
      commentId: comment!.id, ...actor, requestedByActorType: author === "channel" ? "system" : "user", requestedAt: new Date(), authorize: async () => {} });
    await queueIssueAssignmentWakeup({ heartbeat, issue: { id: task.issueId, assigneeAgentId: task.agentId, status: "todo" },
      reason: EXTERNAL_CHAT_MESSAGE_WAKE_REASON, mutation: EXTERNAL_CHAT_MESSAGE_WAKE_MUTATION, contextSource: "chat:slack", ...actor,
      wakeCommentId: comment!.id, durableChatRequest, rethrowOnError: true });
    return wakeByKey(durableChatRequest.idempotencyKey);
  }

  async function beforeHold<T>(task: Task, act: () => Promise<T>) {
    const [hold] = await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, task.issueId)).returning();
    await db.update(heartbeatRuns).set({ errorCode: "setup_failed", processPid: null, processHostHash: null, processStartedAt: null })
      .where(eq(heartbeatRuns.id, task.runId));
    const result = await act();
    await db.insert(issueRecoveryActions).values(hold!);
    await holdTask(task);
    return result;
  }

  const whileRunning = <T>(task: Task, act: () => Promise<T>) => beforeHold(task, async () => {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, task.runId));
    await db.update(heartbeatRuns).set({ status: "running", finishedAt: null }).where(eq(heartbeatRuns.id, task.runId));
    await db.update(issues).set({ executionRunId: task.runId }).where(eq(issues.id, task.issueId));
    const result = await act();
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, task.issueId));
    await db.update(heartbeatRuns).set({ status: run!.status, finishedAt: new Date() }).where(eq(heartbeatRuns.id, task.runId));
    return result;
  });

  const saved = (task: Task, ...authors: Author[]) => whileRunning(task, async () => {
    for (const author of authors) await send(task, author);
    const waiting = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.status, "deferred_issue_execution"));
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ runId: null });
  });

  async function heldBack(task: Task, author: Author, status: string) {
    expect(await send(task, author)).toMatchObject({ status, runId: null });
  }

  async function refuse(runId: string) {
    expect(await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ companyId, runId, expectedStatus: "queued", now: new Date() }))
      .toMatchObject({ outcome: "cancelled", errorCode: "execution_reconciliation_required" });
  }

  async function occupySlots(task: Task) {
    const [other] = await db.insert(issues).values({ companyId, title: "Other work", status: "in_progress", assigneeAgentId: task.agentId }).returning();
    await db.insert(heartbeatRuns).values(Array.from({ length: 50 }, () => ({ companyId, agentId: task.agentId, issueId: other!.id, status: "running",
      contextSnapshot: { issueId: other!.id } })));
  }

  async function refused(task: Task, request: () => Promise<Wake>, whileQueued?: (runId: string) => Promise<unknown>) {
    await occupySlots(task);
    const { runId } = await beforeHold(task, async () => {
      const row = await request();
      expect(row).toMatchObject({ runId: expect.any(String) });
      await whileQueued?.(row.runId!);
      return row;
    });
    await refuse(runId!);
  }

  async function admittedRetry(task: Task, automatic?: "restart_recovery" | "provider_limit_reset") {
    const { id } = await retry(task, { automatic });
    await heartbeatService(db).resumeTaskRetry(companyId, id);
    return (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0]!;
  }

  async function automaticRunRefused(task: Task) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: task.agentId, invocationSource: "automation", issueId: task.issueId,
      runtimeMode: "legacy", status: "queued", contextSnapshot: { issueId: task.issueId, wakeReason: "issue_continuation_needed" } }).returning();
    await refuse(run!.id);
  }

  async function received(task: Task, author: Author) {
    await saved(task, author);
    const [row] = await db.select().from(agentWakeupRequests);
    const commentId = (row!.payload as Record<string, unknown>).commentId ?? (row!.payload as Record<string, unknown>).wakeCommentId;
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: task.issueId, wakeCommentId: commentId, wakeCommentIds: [commentId] } })
      .where(eq(heartbeatRuns.id, task.runId));
  }

  async function answeredEarlier(task: Task, author: Author) {
    await saved(task, author, author);
    const comments = await db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, task.issueId));
    const [earlier] = await db.insert(heartbeatRuns).values({ companyId, agentId: task.agentId, issueId: task.issueId, status: "succeeded",
      createdAt: ago(60_000), startedAt: ago(60_000), finishedAt: ago(50_000),
      contextSnapshot: { issueId: task.issueId, wakeCommentIds: comments.map(comment => comment.id) } }).returning();
    await db.update(agentWakeupRequests).set({ status: "completed", runId: earlier!.id }).where(eq(agentWakeupRequests.status, "deferred_issue_execution"));
    const joined = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.status, "coalesced"));
    expect(joined.map(row => row.runId)).toContain(null);
  }

  const backdate = (values: Partial<typeof agentWakeupRequests.$inferInsert> = {}) => db.update(agentWakeupRequests).set({ requestedAt: ago(60_000), ...values });

  const waitingInput: Array<[string, (task: Task) => Promise<unknown>]> = [
    ["web message, waiting", task => saved(task, "web")],
    ["web message, joined to a saved message", task => saved(task, "web", "web")],
    ["web message, refused", task => refused(task, () => send(task, "web"))],
    ["answer without a message, held back", task => heldBack(task, "answer", "skipped")],
    ["answer without a message, refused", task => refused(task, () => send(task, "answer"))],
    ["linked channel message, waiting", task => saved(task, "linked")],
    ["linked channel message, refused", task => refused(task, () => send(task, "linked"))],
    ["unlinked channel message, waiting", task => saved(task, "channel")],
    ["unlinked channel message, joined to a saved message", task => saved(task, "channel", "channel")],
    ["unlinked channel message, held back", task => heldBack(task, "channel", "deferred_issue_execution")],
    ["unlinked channel message, refused", task => refused(task, () => send(task, "channel"))],
    ["web message in an agent's wake, waiting", task => saved(task, "agent", "web")],
    ["web message in an agent's wake, refused", task => refused(task, () => send(task, "agent"), () => send(task, "web"))],
    ["Retry, waiting", task => retry(task)],
    ["Retry, joined to the follow-up", async task => { await retry(task); await automaticRunRefused(task); }],
    ["Retry, joined to a saved automatic Retry", async task => { await retry(task, { automatic: "restart_recovery" }); await retry(task); }],
    ["Retry, joined to an automatic Retry that joined the follow-up", async task => {
      await retry(task, { automatic: "provider_limit_reset" });
      await retry(task);
      await automaticRunRefused(task);
    }],
    ["Retry, refused", task => refused(task, () => admittedRetry(task))],
    ["Retry, joined to a run that was refused", task => refused(task, () => send(task, "agent"), runId => retry(task, { observedRunId: runId }))],
    ["Retry, joined to an automatic Retry that was refused", task => refused(task, () => admittedRetry(task, "restart_recovery"), runId => retry(task, { observedRunId: runId }))],
  ];
  const automaticInput: Array<[string, (task: Task) => Promise<unknown>]> = [
    ["web message, received by the last run", task => received(task, "web")],
    ["linked channel message, received by the last run", task => received(task, "linked")],
    ["unlinked channel message, received by the last run", task => received(task, "channel")],
    ["web messages, answered by an earlier run", task => answeredEarlier(task, "web")],
    ["unlinked channel messages, answered by an earlier run", task => answeredEarlier(task, "channel")],
    ["Retry, answered by the last run", task => whileRunning(task, async () => {
      expect(await retry(task)).toMatchObject({ status: "coalesced", runId: task.runId });
      await backdate();
    })],
    ["Retry, from before the last run", async task => { await retry(task); await backdate(); }],
    ["Retry, joined to an earlier follow-up", async task => {
      const { payload } = await retry(task);
      await backdate({ status: "coalesced", payload: { ...payload, coalescedIntoFreshContinuationOf: randomUUID() } });
    }],
    ["Retry, joined to an earlier automatic Retry", async task => {
      await retry(task, { automatic: "restart_recovery" });
      await retry(task);
      await backdate();
    }],
    ["agent's message, waiting", task => saved(task, "agent")],
    ["agent's message, held back", task => heldBack(task, "agent", "deferred_issue_execution")],
    ["agent's message, refused", task => refused(task, () => send(task, "agent"))],
    ["automatic Retry after a restart, waiting", task => retry(task, { automatic: "restart_recovery" })],
    ["automatic Retry after a usage limit, waiting", task => retry(task, { automatic: "provider_limit_reset" })],
    ["automatic Retry, joined to the follow-up", async task => { await retry(task, { automatic: "restart_recovery" }); await automaticRunRefused(task); }],
    ["automatic Retry, refused", task => refused(task, () => admittedRetry(task, "restart_recovery"))],
    ["automatic Retry, joined to another automatic Retry", async task => {
      await retry(task, { automatic: "restart_recovery" });
      await retry(task, { automatic: "provider_limit_reset" });
    }],
  ];

  it.each([...waitingInput.map(([name, save]) => ({ name, save, atOnce: true })), ...automaticInput.map(([name, save]) => ({ name, save, atOnce: false }))])(
    "at a used-up limit, $name: at once $atOnce", async ({ save, atOnce }) => {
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
      const [followUp] = await db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'recoveryActionId' is not null`);
      const comments = await db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, task!.issueId));
      const { messages } = await buildExecutionContinuation({ db, companyId, issueId: task!.issueId, agentId: task!.agentId, runId: followUp!.id,
        context: followUp!.contextSnapshot!, summary: null, exposeLowTrustRaw: false });
      expect(messages.map(message => message.id).sort()).toEqual(comments.map(comment => comment.id).sort());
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
