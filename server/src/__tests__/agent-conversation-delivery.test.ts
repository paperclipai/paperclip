import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, chatCompletionDeliveries, chatTaskHandoffs, companies, createDb, heartbeatRuns, issueComments, issueRecoveryActions, issueRelations, issues, issueThreadInteractions, userPresence } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { saveChatSettings } from "../services/chat-settings.js";
import { deliverConversationComments, heldConversationComments, undeliveredConversationComments } from "../services/agent-conversations.js";
import { conversationDecisionReceiptsService } from "../services/conversation-decision-receipts.js";
import { chatCompletionDeliveryService, chatCompletionInstruction, followTaskFromChat, prepareChatCompletionTurn, recordChatCompletion } from "../services/chat-completion-delivery.js";
import { agentReplyTarget } from "../services/comment-replies.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService } from "../services/issues.js";
import { loadTaskGroups } from "../services/task-groups.js";
import { recordUserPresence } from "../services/user-presence.js";
import { recoveryService } from "../services/recovery/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("conversation outbox eligibility", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("conversation-delivery-");
    db = createDb(temporary.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableAgentChat: true });
  }, 90_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });

  async function fixture(status = "paused") {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Delivery", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Coordinator", status, adapterType: "process" });
    const [chat] = await db.insert(issues).values({ companyId, title: "Standing chat", status: "in_review",
      conversationAgentId: agentId, conversationUserId: "local-board", conversationState: "waiting", assigneeAgentId: agentId }).returning();
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: chat.id, authorUserId: "local-board",
      body: "Keep this request until the agent resumes.", clientRequestId: randomUUID() }).returning();
    const pending = () => undeliveredConversationComments(db, companyId, chat.id);
    return { companyId, agentId, chat, comment, pending };
  }

  // Queue persistence only: these tests never start an agent or provider.
  const enqueue = (queueDb = db) => vi.fn<Parameters<typeof recoveryService>[1]["enqueueWakeup"]>(async (agentId, options) => {
    const [agent] = await queueDb.select().from(agents).where(eq(agents.id, agentId));
    await queueDb.insert(agentWakeupRequests).values({ companyId: agent.companyId, agentId,
      source: options?.source ?? "on_demand", status: "queued", idempotencyKey: options?.idempotencyKey,
      payload: options?.payload, requestedByActorType: options?.requestedByActorType,
      requestedByActorId: options?.requestedByActorId });
    return null;
  });

  it("delivers competing chats while wake admission shares a one-connection primary pool", async () => {
    const first = await fixture("idle"), second = await fixture("idle");
    const [followUp] = await db.insert(issueComments).values({
      companyId: first.companyId, issueId: first.chat.id, authorUserId: "local-board",
      body: "Send this after the first message.", clientRequestId: randomUUID(),
      createdAt: new Date(first.comment.createdAt.getTime() + 1),
    }).returning();
    const constrainedDb = createDb(temporary.connectionString, { maxConnections: 1, dedicatedConnectionMax: 2 });
    const admit = enqueue(constrainedDb);
    const wake: Parameters<typeof deliverConversationComments>[2] = async (agentId, options) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          constrainedDb.execute(sql`select 1`),
          new Promise<never>((_, reject) => {
            // test-budget:allow-sleep: Deadline for a stalled real pool checkout, cleared immediately on success.
            timer = setTimeout(() => reject(new Error("Wake admission could not borrow the primary connection")), 3_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      return admit(agentId, options);
    };

    try {
      const deliveries = await Promise.allSettled([first, second, first].map(({ chat }) =>
        deliverConversationComments(constrainedDb, chat, wake),
      ));
      expect(deliveries).toEqual(Array(3).fill({ status: "fulfilled", value: "delivered" }));
      expect(admit.mock.calls.filter(([agentId]) => agentId === first.agentId).map(([, options]) => options?.idempotencyKey))
        .toEqual([`conversation-comment:${first.comment.id}`, `conversation-comment:${followUp.id}`]);
      expect(admit.mock.calls.filter(([agentId]) => agentId === second.agentId).map(([, options]) => options?.idempotencyKey))
        .toEqual([`conversation-comment:${second.comment.id}`]);
      expect(await first.pending()).toEqual([]);
      expect(await second.pending()).toEqual([]);
    } finally {
      await constrainedDb.$client.end({ timeout: 0 });
    }
  }, 15_000);

  it.each(["paused", "terminated", "pending_approval"])("defers %s agents without consuming their comment", async (status) => {
    const f = await fixture(status);
    const wake = enqueue();
    expect(await deliverConversationComments(db, f.chat, wake)).toBe("deferred");
    expect(wake).not.toHaveBeenCalled();
    expect((await f.pending()).map(row => row.id)).toEqual([f.comment.id]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agentId))).toEqual([]);
  });

  it("reconciles other chats while paused comments remain pending, then delivers once after unpause", async () => {
    const paused = await fixture(), ready = await fixture("idle");
    const wake = enqueue();
    const recovery = recoveryService(db, { enqueueWakeup: wake });
    await expect(recovery.reconcileStrandedAssignedIssues()).resolves.toBeDefined();
    expect(wake.mock.calls.map(([agentId]) => agentId)).toEqual([ready.agentId]);
    expect(await paused.pending()).toHaveLength(1);
    expect(await ready.pending()).toHaveLength(0);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, paused.agentId));
    await recovery.reconcileStrandedAssignedIssues();
    await recovery.reconcileStrandedAssignedIssues();
    expect(wake.mock.calls.map(([agentId]) => agentId)).toEqual([ready.agentId, paused.agentId]);
    expect(await paused.pending()).toHaveLength(0);
  });

  it("defers a pause racing queue admission without losing the pending comment", async () => {
    const f = await fixture("idle");
    const wake = vi.fn(async () => {
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
      throw conflict("Agent is not invokable in its current state", { reason: "paused" });
    });
    expect(await deliverConversationComments(db, f.chat, wake)).toBe("deferred");
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await f.pending()).toHaveLength(1);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    expect(await deliverConversationComments(db, f.chat, enqueue())).toBe("delivered");
    expect(await f.pending()).toHaveLength(0);
  });

  // recovery.browser-reconnect: the fourth chat message after a failed-model
  // phase hit the agent's daily run limit; admission wrote a skipped receipt
  // under the outbox key, so the message counted as delivered and never ran.
  async function capReached(f: Awaited<ReturnType<typeof fixture>>, startedAt = new Date()) {
    await db.update(agents).set({ runtimeConfig: { heartbeat: { maxDailyRuns: 1 } } }).where(eq(agents.id, f.agentId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "succeeded", startedAt, finishedAt: startedAt }).returning();
    return run;
  }
  const nextUtcDay = () => { const now = new Date(); return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1); };

  it("holds a message at the agent's daily limit, shows why, and sends it once the limit resets", async () => {
    const f = await fixture("idle");
    const run = await capReached(f);
    const wake = enqueue(), deadlines: number[] = [];
    expect(await deliverConversationComments(db, f.chat, wake, { onDeferredDeadline: at => deadlines.push(at) })).toBe("deferred");
    expect(wake).not.toHaveBeenCalled();
    expect(deadlines).toEqual([nextUtcDay()]);
    expect((await f.pending()).map(row => row.id)).toEqual([f.comment.id]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agentId))).toEqual([]);
    const held = await heldConversationComments(db, f.chat);
    expect(held?.hold).toMatchObject({ reason: "heartbeat.daily_run_limit", retryAt: nextUtcDay() });
    expect(held?.hold.message).toContain("Your message is saved");
    expect(held?.comments.map(row => row.id)).toEqual([f.comment.id]);

    // The limit counts the current UTC day; yesterday's run no longer holds it.
    await db.update(heartbeatRuns).set({ startedAt: new Date(Date.now() - 86_400_000) }).where(eq(heartbeatRuns.id, run.id));
    expect(await heldConversationComments(db, f.chat)).toBeNull();
    expect(await deliverConversationComments(db, f.chat, wake)).toBe("delivered");
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await f.pending()).toHaveLength(0);
  });

  it("schedules stranded-work recovery for the limit reset instead of consuming the message", async () => {
    const f = await fixture("idle");
    await capReached(f);
    const wake = enqueue(), deadlines: number[] = [];
    await recoveryService(db, { enqueueWakeup: wake }).reconcileStrandedAssignedIssues({
      companyId: f.companyId, issueId: f.chat.id, onDeferredDeadline: at => deadlines.push(at) });
    expect(wake).not.toHaveBeenCalled();
    expect(deadlines).toContain(nextUtcDay());
    expect(await f.pending()).toHaveLength(1);
  });

  it("keeps the message owed when the limit is reached while real queue admission runs", async () => {
    const f = await fixture("idle");
    const heartbeat = heartbeatService(db);
    const wake = vi.fn<Parameters<typeof deliverConversationComments>[2]>(async (agentId, options) => {
      await capReached(f);
      return heartbeat.wakeup(agentId, options);
    });
    expect(await deliverConversationComments(db, f.chat, wake)).toBe("deferred");
    expect(wake).toHaveBeenCalledTimes(1);
    expect((await f.pending()).map(row => row.id)).toEqual([f.comment.id]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agentId))).toEqual([]);
  });

  it("makes a message owed again when dispatch cancels its accepted run at the daily limit", async () => {
    const f = await fixture("idle");
    await db.update(agents).set({ runtimeConfig: { heartbeat: { maxDailyRuns: 1 } } }).where(eq(agents.id, f.agentId));
    const [receipt] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId,
      source: "on_demand", triggerDetail: "manual", reason: "issue_commented", status: "queued",
      idempotencyKey: `conversation-comment:${f.comment.id}`, requestedByActorType: "user", requestedByActorId: "local-board",
      payload: { issueId: f.chat.id, commentId: f.comment.id } }).returning();
    const [queued] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "queued",
      wakeupRequestId: receipt.id, invocationSource: "on_demand",
      contextSnapshot: { issueId: f.chat.id, wakeCommentId: f.comment.id, wakeCommentIds: [f.comment.id] } }).returning();
    await db.update(agentWakeupRequests).set({ runId: queued.id }).where(eq(agentWakeupRequests.id, receipt.id));
    expect(await f.pending()).toHaveLength(0);
    // Another turn reaches the limit after the message was accepted.
    await capReached(f);
    await heartbeatService(db).resumeQueuedRunsForAgent(f.companyId, f.agentId);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued.id)))[0])
      .toMatchObject({ status: "cancelled", errorCode: "heartbeat.daily_run_limit" });
    expect((await f.pending()).map(row => row.id)).toEqual([f.comment.id]);
    const wake = enqueue();
    expect(await deliverConversationComments(db, f.chat, wake)).toBe("deferred");
    expect(wake).not.toHaveBeenCalled();
  });

  it.each(["reset", "reopen"])("cancels a completion turn that a %s superseded before it started", async (kind) => {
    const { companyId, agentId, chat } = await fixture("idle");
    await db.update(issues).set({ status: "in_progress", responsibleUserId: chat.conversationUserId })
      .where(eq(issues.id, chat.id));
    const [task] = await db.insert(issues).values({ companyId, title: "Completed handoff", status: "done", statusVersion: 2 }).returning();
    await db.insert(chatTaskHandoffs).values({ companyId, taskId: task.id, conversationId: chat.id, agentId, sessionGeneration: 0 });
    const deliveryId = randomUUID();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation",
      triggerDetail: "system", reason: "chat_task_completed", status: "queued", requestedByActorType: "system",
      requestedByActorId: "chat_completion_delivery", idempotencyKey: `chat-completion:${deliveryId}:0` }).returning();
    const [queued] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "queued",
      invocationSource: "automation", triggerDetail: "system", wakeupRequestId: wake.id,
      contextSnapshot: { issueId: chat.id, taskId: chat.id, wakeReason: "chat_task_completed",
        chatCompletionDeliveryIds: [deliveryId], conversationSessionGeneration: 0 } }).returning();
    await db.update(agentWakeupRequests).set({ runId: queued.id }).where(eq(agentWakeupRequests.id, wake.id));
    await db.insert(chatCompletionDeliveries).values({ id: deliveryId, companyId, taskId: task.id,
      statusVersion: task.statusVersion, status: "queued", targetRunId: queued.id, nextAttemptAt: new Date(0) });

    if (kind === "reset") {
      await db.update(issues).set({ conversationSessionGeneration: 1 }).where(eq(issues.id, chat.id));
    } else {
      await issueService(db).update(task.id, { status: "todo" });
    }
    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRunsForAgent(companyId, agentId);
    await heartbeat.drainActiveRunExecutions();

    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued.id))).toMatchObject([{ status: "cancelled",
      errorCode: "chat_completion_superseded", resultJson: { cancellation: { source: "control_plane", expected: true } } }]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id))).toMatchObject([{ status: "cancelled" }]);
    expect(await db.select().from(agents).where(eq(agents.id, agentId))).toMatchObject([{ status: "idle", errorReason: null }]);
    expect(await db.select().from(issues).where(eq(issues.id, chat.id))).toMatchObject([{ status: "in_progress", executionRunId: null }]);
    const wakeup = vi.fn(async () => null);
    await chatCompletionDeliveryService(db, { wakeup }).deliver(deliveryId);
    if (kind === "reset") {
      expect(wakeup).toHaveBeenCalledExactlyOnceWith(agentId, expect.objectContaining({
        contextSnapshot: expect.objectContaining({ issueId: chat.id, conversationSessionGeneration: 1 }) }));
      return;
    }
    expect(wakeup).not.toHaveBeenCalled();
    expect(await db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.id, deliveryId)))
      .toMatchObject([{ status: "superseded" }]);
  });

  it("lists every reply that reported a task and the turn that is reporting it now", async () => {
    const { companyId, agentId, chat } = await fixture("idle");
    const [task] = await db.insert(issues).values({ companyId, title: "Hero", status: "done", assigneeAgentId: agentId }).returning();
    await db.insert(chatTaskHandoffs).values({ companyId, taskId: task!.id, conversationId: chat.id, agentId, sessionGeneration: 0 });
    const replies = await db.insert(issueComments).values(["Ready to review.", "Finished."].map(body =>
      ({ companyId, issueId: chat.id, authorAgentId: agentId, body }))).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", invocationSource: "automation" }).returning();
    await db.insert(chatCompletionDeliveries).values([
      ...replies.map((reply, index) => ({ companyId, taskId: task!.id, statusVersion: index + 1, status: "delivered" as const, responseCommentId: reply.id,
        outcome: index ? "done" as const : "still_running" as const })),
      { companyId, taskId: task!.id, statusVersion: 3, status: "queued" as const, targetRunId: run!.id },
    ]);
    const page = await conversationDecisionReceiptsService(db).listCreatedTasks(companyId, chat.id, {
      actor: { type: "board", source: "local_implicit", userId: chat.conversationUserId! }, userId: chat.conversationUserId! });
    expect(page.items).toMatchObject([{ issueId: task!.id, reportingRunId: run!.id, checkInCommentIds: [replies[0]!.id] }]);
    expect(page.items[0]!.reportCommentIds!.toSorted()).toEqual(replies.map(reply => reply.id).toSorted());
  });

  it("follows a task from elsewhere once the chat sends it a message, and lists that message", async () => {
    const { companyId, agentId, chat, comment } = await fixture("idle");
    const [task] = await db.insert(issues).values({ companyId, title: "Museum visitor information", status: "todo", assigneeAgentId: agentId }).returning();
    const [turn, work] = await db.insert(heartbeatRuns).values([chat.id, task!.id].map(issueId => ({ companyId, agentId, status: "running",
      invocationSource: "automation" as const, contextSnapshot: { issueId, conversationSessionGeneration: 0, wakeCommentId: comment.id } }))).returning();
    const follow = (runId: string) => db.transaction(tx => followTaskFromChat(tx, task!, { agentId, runId }));
    expect(await follow(work!.id)).toBe(false);
    expect(await follow(turn!.id)).toBe(true);
    expect(await follow(turn!.id)).toBe(false);
    const [note] = await db.insert(issueComments).values([turn!, work!].map(run => ({ companyId, issueId: task!.id, authorAgentId: agentId,
      createdByRunId: run.id, body: "Open on Sundays too." }))).returning();
    const page = await conversationDecisionReceiptsService(db).listCreatedTasks(companyId, chat.id, {
      actor: { type: "board", source: "local_implicit", userId: chat.conversationUserId! }, userId: chat.conversationUserId! });
    expect(page.items).toMatchObject([{ issueId: task!.id, origin: "followed", sourceCommentId: comment.id,
      sentMessages: [{ commentId: note!.id, runId: turn!.id }] }]);
    await issueService(db).update(task!.id, { status: "done" });
    expect(await db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.taskId, task!.id)))
      .toMatchObject([{ outcome: "done", status: "pending" }]);
  });

  it("lists a task in each chat that sent it a message, and reports it in the chat that last sent it work", async () => {
    const { companyId, agentId, chat } = await fixture("idle");
    const [second] = await db.insert(issues).values({ companyId, title: "Second chat", status: "in_review", conversationState: "waiting", assigneeAgentId: agentId,
      conversationAgentId: agentId, conversationUserId: "second-user" }).returning();
    const [task] = await db.insert(issues).values({ companyId, title: "Press kit", status: "todo", assigneeAgentId: agentId }).returning();
    await db.insert(chatTaskHandoffs).values({ taskId: task!.id, companyId, conversationId: chat.id, agentId, sessionGeneration: 0 });
    const turns = await db.insert(heartbeatRuns).values([chat.id, second!.id].map(nativeIssueId => ({ companyId, agentId, status: "running",
      invocationSource: "automation" as const, nativeIssueId, contextSnapshot: { issueId: nativeIssueId, conversationSessionGeneration: 0 } }))).returning();
    const follow = (turn: (typeof turns)[number]) => db.transaction(tx => followTaskFromChat(tx, task!, { agentId, runId: turn.id }));
    for (const turn of [...turns, ...turns]) await follow(turn);
    const notes = await db.insert(issueComments).values(turns.map(turn => ({ companyId, issueId: task!.id, authorAgentId: agentId,
      createdByRunId: turn.id, body: "Use the new name." }))).returning();
    const list = (conversation: typeof chat) => conversationDecisionReceiptsService(db).listCreatedTasks(companyId, conversation.id, {
      actor: { type: "board", source: "local_implicit", userId: conversation.conversationUserId! }, userId: conversation.conversationUserId! });
    const sent = (turn: (typeof turns)[number]) => [{ commentId: notes.find(note => note.createdByRunId === turn.id)!.id, runId: turn.id }];
    expect((await list(chat)).items).toMatchObject([{ issueId: task!.id, origin: "created", sentMessages: sent(turns[0]!) }]);
    expect((await list(second!)).items).toMatchObject([{ issueId: task!.id, origin: "followed", sentMessages: sent(turns[1]!) }]);
    const questionsIn = (conversation: typeof chat) => conversationDecisionReceiptsService(db).listPendingQuestions(companyId, conversation.id, {
      actor: { type: "board", source: "local_implicit", userId: conversation.conversationUserId! }, userId: conversation.conversationUserId! });
    await db.insert(issueThreadInteractions).values({ companyId, issueId: task!.id, kind: "ask_user_questions", status: "pending", title: "Which logo?",
      payload: { version: 1, questions: [{ id: "logo", prompt: "Which logo?", selectionMode: "single", required: true, options: [{ id: "new", label: "New" }] }] },
      createdByAgentId: agentId });
    expect([(await questionsIn(chat)).length, (await questionsIn(second!)).length]).toEqual([1, 1]);
    const wakeup = vi.fn(async () => null);
    await issueService(db).update(task!.id, { status: "done" });
    const [report] = await db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.taskId, task!.id));
    await chatCompletionDeliveryService(db, { wakeup }).deliver(report!.id);
    expect(wakeup).toHaveBeenCalledExactlyOnceWith(agentId, expect.objectContaining({
      payload: { issueId: second!.id, chatCompletionDeliveryIds: [report!.id] } }));
    await db.update(chatCompletionDeliveries).set({ status: "delivered" }).where(eq(chatCompletionDeliveries.id, report!.id));
    await follow(turns[0]!);
    expect(await db.select().from(chatTaskHandoffs).where(eq(chatTaskHandoffs.taskId, task!.id)))
      .toMatchObject([{ conversationId: chat.id, origin: "created" }]);
    expect((await list(chat)).items).toMatchObject([{ issueId: task!.id, origin: "created" }]);
    expect((await list(second!)).items).toMatchObject([{ issueId: task!.id, origin: "followed" }]);
  });

  async function handedOffWithSubtask(parentStatus: string) {
    const f = await fixture("idle");
    const [task] = await db.insert(issues).values({ companyId: f.companyId, title: "Open day plan", identifier: `${f.companyId.slice(0, 8)}-1`,
      status: parentStatus, assigneeAgentId: f.agentId }).returning();
    await db.insert(chatTaskHandoffs).values({ companyId: f.companyId, taskId: task!.id, conversationId: f.chat.id, agentId: f.agentId,
      sessionGeneration: 0, sourceCommentId: f.comment.id });
    const [subtask] = await db.insert(issues).values({ companyId: f.companyId, title: "Snack menu", identifier: `${f.companyId.slice(0, 8)}-2`,
      parentId: task!.id, status: "todo", assigneeAgentId: f.agentId }).returning();
    const reports = () => db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.taskId, subtask!.id));
    const links = () => db.select().from(chatTaskHandoffs).where(eq(chatTaskHandoffs.taskId, subtask!.id));
    return { ...f, task: task!, subtask: subtask!, reports, links };
  }

  it("reports a subtask that finishes after its parent in the chat that started the parent", async () => {
    const f = await handedOffWithSubtask("done");
    await issueService(db).update(f.subtask.id, { status: "done" });
    expect(await f.links()).toMatchObject([{ conversationId: f.chat.id, agentId: f.agentId, sourceCommentId: f.comment.id, origin: "followed" }]);
    const [report] = await f.reports();
    expect(report).toMatchObject({ outcome: "done", status: "pending" });
    const wakeup = vi.fn(async () => null);
    await chatCompletionDeliveryService(db, { wakeup }).deliver(report!.id);
    expect(wakeup).toHaveBeenCalledExactlyOnceWith(f.agentId, expect.objectContaining({
      payload: { issueId: f.chat.id, chatCompletionDeliveryIds: [report!.id] } }));
  });

  it("leaves a subtask to its parent's report while the parent is open or was cancelled", async () => {
    for (const status of ["in_progress", "cancelled"]) {
      const f = await handedOffWithSubtask(status);
      await issueService(db).update(f.subtask.id, { status: "done" });
      expect(await f.links()).toEqual([]);
      expect(await f.reports()).toEqual([]);
    }
  });

  it("keeps a private subtask out of the chat's reports", async () => {
    const f = await handedOffWithSubtask("in_progress");
    const [owner] = await db.insert(agents).values({ companyId: f.companyId, name: "Private worker", adapterType: "process" }).returning();
    await db.update(issues).set({ visibility: "private", assigneeAgentId: owner!.id, responsibleUserId: "someone-else" }).where(eq(issues.id, f.subtask.id));
    await issueService(db).update(f.task.id, { status: "done" });
    const [report] = await db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.taskId, f.task.id));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "queued", contextSnapshot: { issueId: f.chat.id,
      wakeReason: "chat_task_completed", chatCompletionDeliveryIds: [report!.id], conversationSessionGeneration: 0 } }).returning();
    const { contextSnapshot } = await prepareChatCompletionTurn(db, run!);
    expect(JSON.stringify(contextSnapshot)).toContain(f.task.identifier!);
    expect(JSON.stringify(contextSnapshot)).not.toContain(f.subtask.identifier!);
    await issueService(db).update(f.subtask.id, { status: "done" });
    expect(await f.links()).toEqual([]);
    expect(await f.reports()).toEqual([]);
  });

  it("lists an open subtask in the onboarding report only when the person can read it", async () => {
    const f = await handedOffWithSubtask("done");
    const [source] = await db.insert(issues).values({ companyId: f.companyId, title: "First task", status: "in_progress", originKind: "onboarding_first_task",
      assigneeAgentId: f.agentId, responsibleUserId: "local-board" }).returning();
    await db.update(issues).set({ parentId: source!.id }).where(eq(issues.id, f.task.id));
    const report = async () => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "queued",
        contextSnapshot: { issueId: source!.id, wakeReason: "issue_children_completed" } }).returning();
      return JSON.stringify((await prepareChatCompletionTurn(db, run!)).contextSnapshot);
    };
    expect(await report()).toContain(f.subtask.identifier!);
    await db.update(issues).set({ visibility: "private", responsibleUserId: "someone-else" }).where(eq(issues.id, f.subtask.id));
    expect(await report()).toContain(f.task.identifier!);
    expect(await report()).not.toContain(f.subtask.identifier!);
  });

  it("reports a subtask that finishes while its parent's completion is being saved", async () => {
    const f = await handedOffWithSubtask("in_progress");
    let subtaskDone: Promise<unknown> = Promise.resolve();
    await db.transaction(async tx => {
      const [done] = await tx.update(issues).set({ status: "done" }).where(eq(issues.id, f.task.id)).returning();
      await recordChatCompletion(tx, f.task, done!);
      subtaskDone = issueService(db).update(f.subtask.id, { status: "done" });
      await vi.waitFor(async () => expect(Array.from(await db.execute(
        sql`select 1 from pg_locks where locktype = 'advisory' and not granted`))).toHaveLength(1), { timeout: 5_000 });
    });
    await subtaskDone;
    expect(await f.reports()).toMatchObject([{ outcome: "done", status: "pending" }]);
  });

  it("reports a subtask that stops after its parent finished", async () => {
    const f = await handedOffWithSubtask("done"), other = await handedOffWithSubtask("done"), hidden = await handedOffWithSubtask("done");
    const [owner] = await db.insert(agents).values({ companyId: hidden.companyId, name: "Private worker", adapterType: "process" }).returning();
    await db.update(issues).set({ visibility: "private", assigneeAgentId: owner!.id, responsibleUserId: "someone-else" }).where(eq(issues.id, hidden.subtask.id));
    await db.insert(issueRecoveryActions).values([f, other, hidden].map(({ companyId, subtask }) => ({ companyId, sourceIssueId: subtask.id,
      kind: "stranded_assigned_issue", status: "active", ownerType: "board", cause: "stranded_assigned_issue", fingerprint: subtask.id, evidence: {},
      nextAction: "Look at it" })));
    const service = chatCompletionDeliveryService(db, { wakeup: vi.fn(async () => null) });
    await service.sweepPending();
    await service.sweepPending();
    expect(await f.reports()).toMatchObject([{ outcome: "stopped" }]);
    expect(await other.links()).toMatchObject([{ conversationId: other.chat.id }]);
    expect(await other.reports()).toMatchObject([{ outcome: "stopped" }]);
    expect(await hidden.links()).toEqual([]);
  });

  it("tells the report on a finished task what its open subtask waits for at that moment", async () => {
    const f = await handedOffWithSubtask("in_progress");
    await issueService(db).update(f.task.id, { status: "done" });
    const [report] = await db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.taskId, f.task.id));
    const [question] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.subtask.id, createdByAgentId: f.agentId,
      kind: "ask_user_questions", status: "pending", payload: { version: 1, questions: [{ id: "q", prompt: "Which snacks?", selectionMode: "single",
        options: [{ id: "a", label: "Vegetarian" }] }] } }).returning();
    const subtaskFacts = async () => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "queued", contextSnapshot: { issueId: f.chat.id,
        wakeReason: "chat_task_completed", chatCompletionDeliveryIds: [report!.id], conversationSessionGeneration: 0 } }).returning();
      const { contextSnapshot } = await prepareChatCompletionTurn(db, run!);
      expect(chatCompletionInstruction(contextSnapshot!)).toContain("openSubtasks: parts of a finished task that are still open.");
      await db.update(chatCompletionDeliveries).set({ status: "pending", targetRunId: null }).where(eq(chatCompletionDeliveries.id, report!.id));
      return (contextSnapshot!.chatCompletionUpdates as { openSubtasks: unknown }[])[0]!.openSubtasks;
    };
    const open = { identifier: f.subtask.identifier, status: "todo", url: expect.stringContaining(`/issues/${f.subtask.identifier}`) };
    expect(await subtaskFacts()).toEqual([{ ...open, waitingRequest: "question" }]);
    await db.update(issueThreadInteractions).set({ status: "answered", resolvedByUserId: "local-board", resolvedAt: new Date() })
      .where(eq(issueThreadInteractions.id, question!.id));
    expect(await subtaskFacts()).toEqual([{ ...open, waitingRequest: null }]);
  });

  it("records every stopped task once, however long ago it stopped", async () => {
    const { companyId, agentId, chat } = await fixture("idle");
    const tasks = await db.insert(issues).values(Array.from({ length: 60 }, (_, index) => ({ companyId, title: `Task ${index}`, status: "in_progress", assigneeAgentId: agentId }))).returning();
    await db.insert(chatTaskHandoffs).values(tasks.map(task => ({ companyId, taskId: task.id, conversationId: chat.id, agentId, sessionGeneration: 0 })));
    const stoppedAt = new Date("2025-01-01T00:00:00.000Z");
    const actions = await db.insert(issueRecoveryActions).values(tasks.map(task => ({ companyId, sourceIssueId: task.id, kind: "stranded_assigned_issue", status: "active",
      ownerType: "board", cause: "stranded_assigned_issue", fingerprint: task.id, evidence: {}, nextAction: "Look at it", createdAt: stoppedAt, updatedAt: stoppedAt }))).returning();
    const service = chatCompletionDeliveryService(db, { wakeup: vi.fn(async () => null) });
    const recorded = () => db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.companyId, companyId));
    await service.sweepPending();
    expect(await recorded()).toHaveLength(50);
    for (let sweep = 0; sweep < 2; sweep += 1) await service.sweepPending();
    const rows = await recorded();
    expect(rows.map(row => row.eventKey).sort()).toEqual(actions.map(action => action.id).sort());
    expect(new Set(rows.map(row => row.outcome))).toEqual(new Set(["stopped"]));
    await db.update(chatCompletionDeliveries).set({ status: "delivered" }).where(eq(chatCompletionDeliveries.companyId, companyId));
    const [again] = await db.update(issueRecoveryActions).set({ status: "resolved" }).where(eq(issueRecoveryActions.id, actions[0]!.id)).returning();
    const [next] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: again.sourceIssueId, kind: again.kind, status: "active",
      ownerType: "board", cause: again.cause, fingerprint: again.fingerprint, evidence: {}, nextAction: "Look again" }).returning();
    await service.sweepPending();
    expect((await recorded()).filter(row => row.status === "pending")).toMatchObject([{ taskId: again.sourceIssueId, eventKey: next.id }]);
  });
  describe("when the chat speaks", () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

    async function handedOffWork(options: { askedMinutesAgo?: number; startedMinutesAgo?: number; activeMinutesAgo?: number } = {}) {
      const { companyId, agentId, chat, comment } = await fixture("idle");
      await db.update(issueComments).set({ createdAt: minutesAgo(options.askedMinutesAgo ?? 5) }).where(eq(issueComments.id, comment.id));
      if (options.activeMinutesAgo !== undefined) {
        await db.insert(userPresence).values({ companyId, userId: "local-board", lastActiveAt: minutesAgo(options.activeMinutesAgo) });
      }
      const [finished, running] = await db.insert(issues).values(["First", "Second"].map(title => ({
        companyId, title, status: "in_progress", assigneeAgentId: agentId, createdByAgentId: agentId }))).returning();
      await db.insert(chatTaskHandoffs).values([finished, running].map(task => ({ companyId, taskId: task.id, conversationId: chat.id, agentId,
        sessionGeneration: 0, sourceCommentId: comment.id, createdAt: minutesAgo(options.askedMinutesAgo ?? 5) })));
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", issueId: running.id,
        contextSnapshot: { issueId: running.id }, createdAt: minutesAgo(options.startedMinutesAgo ?? options.askedMinutesAgo ?? 5) }).returning();
      const wakeup = vi.fn(async (_agentId: string, _options: unknown): Promise<{ id: string } | null> => null);
      const service = chatCompletionDeliveryService(db, { wakeup });
      const rows = () => db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.companyId, companyId));
      const finish = (id: string) => issueService(db).update(id, { status: "done" });
      return { companyId, agentId, chat, finished, running, run, wakeup, service, rows, finish };
    }

    it("holds a result while other work runs, then sends one update for both", async () => {
      const work = await handedOffWork();
      await work.finish(work.finished.id);
      await work.service.sweepPending();
      expect(work.wakeup).not.toHaveBeenCalled();
      const [held] = await work.rows();
      expect(held).toMatchObject({ status: "pending", heldFor: "other_work" });
      expect(held!.nextAttemptAt.getTime()).toBe(held!.createdAt.getTime() + 10 * 60_000);
      await work.service.hasPending();
      expect(work.service.nextRunAt()).toBeLessThanOrEqual(held!.nextAttemptAt.getTime());

      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, work.run.id));
      await work.finish(work.running.id);
      await work.service.sweepPending({ companyId: work.companyId, taskId: work.running.id });
      expect(work.wakeup).toHaveBeenCalledExactlyOnceWith(work.agentId, expect.objectContaining({
        payload: { issueId: work.chat.id, chatCompletionDeliveryIds: [held!.id] } }));
    });

    async function followUp(work: Awaited<ReturnType<typeof handedOffWork>>, tasks: string[]) {
      const { companyId, agentId, chat } = work;
      const [message] = await db.insert(issueComments).values({ companyId, issueId: chat.id, authorUserId: "local-board", body: "Add a short intro." }).returning();
      const [turn] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", invocationSource: "automation",
        contextSnapshot: { issueId: chat.id, conversationSessionGeneration: 0, wakeCommentId: message!.id } }).returning();
      for (const id of tasks) {
        const [task] = await db.select().from(issues).where(eq(issues.id, id));
        await db.transaction(tx => followTaskFromChat(tx, task!, { agentId, runId: turn!.id }));
      }
      return message!;
    }

    it("sends the result of a follow-up at once, as a reply to the follow-up", async () => {
      const work = await handedOffWork();
      const message = await followUp(work, [work.finished.id]);
      await work.finish(work.finished.id);
      await work.service.sweepPending();
      expect(work.wakeup).toHaveBeenCalledOnce();
      expect(await db.select().from(chatTaskHandoffs).where(eq(chatTaskHandoffs.taskId, work.finished.id)))
        .toMatchObject([{ sourceCommentId: expect.not.stringMatching(message.id), latestSourceCommentId: message.id }]);
      const [delivery] = await work.rows();
      const [report] = await db.insert(heartbeatRuns).values({ companyId: work.companyId, agentId: work.agentId, status: "running",
        invocationSource: "automation", contextSnapshot: { issueId: work.chat.id, chatCompletionDeliveryIds: [delivery!.id] } }).returning();
      expect(await agentReplyTarget(db, { companyId: work.companyId, issueId: work.chat.id }, report!.id)).toBe(message.id);
    });

    it.each(["running", "still waiting for its run"])("waits for both tasks when one follow-up went to both and the other is %s", async other => {
      const work = await handedOffWork();
      await followUp(work, [work.finished.id, work.running.id]);
      if (other !== "running") {
        await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, work.run.id));
        await db.insert(agentWakeupRequests).values({ companyId: work.companyId, agentId: work.agentId, source: "automation",
          status: "deferred_issue_execution", payload: { issueId: work.running.id } });
      }
      await work.finish(work.finished.id);
      await work.service.sweepPending();
      expect(work.wakeup).not.toHaveBeenCalled();
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, work.run.id));
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, work.companyId));
      await work.finish(work.running.id);
      await db.update(chatCompletionDeliveries).set({ nextAttemptAt: minutesAgo(1) }).where(eq(chatCompletionDeliveries.companyId, work.companyId));
      await work.service.sweepPending({ companyId: work.companyId, taskId: work.running.id });
      expect(work.wakeup).toHaveBeenCalledOnce();
    });

    it("takes the later message when a follow-up reaches the turn that started the task", async () => {
      const { companyId, agentId, chat, comment } = await fixture("idle");
      await db.update(issueComments).set({ body: "Write a guide for the pottery museum with opening hours.", authorType: "user", createdAt: minutesAgo(3) }).where(eq(issueComments.id, comment.id));
      const [intro, prices] = await db.insert(issueComments).values(["Add a short intro.", "And the pottery museum ticket prices."].map((body, index) => ({
        companyId, issueId: chat.id, authorUserId: "local-board", authorType: "user" as const, body, createdAt: minutesAgo(2 - index) }))).returning();
      const [task] = await db.insert(issues).values({ companyId, title: "Write the pottery museum guide", description: "With opening hours.", status: "todo", assigneeAgentId: agentId }).returning();
      await db.insert(chatTaskHandoffs).values({ taskId: task!.id, companyId, conversationId: chat.id, agentId, sessionGeneration: 0, sourceCommentId: comment.id });
      const [turn] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", invocationSource: "automation",
        contextSnapshot: { issueId: chat.id, conversationSessionGeneration: 0, wakeCommentId: comment.id } }).returning();
      for (const [steered, latest] of [[[], comment.id], [[intro!.id], intro!.id], [[intro!.id], intro!.id], [[intro!.id, prices!.id], prices!.id]] as const) {
        await db.update(heartbeatRuns).set({ resultJson: { queuedSteeringAcknowledgements: Object.fromEntries(steered.map(id => [id, { status: "acknowledged" }])) } })
          .where(eq(heartbeatRuns.id, turn!.id));
        await db.transaction(tx => followTaskFromChat(tx, task!, { agentId, runId: turn!.id }));
        expect(await db.select().from(chatTaskHandoffs).where(eq(chatTaskHandoffs.taskId, task!.id)))
          .toMatchObject([{ sourceCommentId: comment.id, latestSourceCommentId: latest }]);
      }
    });

    it("holds a result while the follow-up still waits for its run", async () => {
      const work = await handedOffWork();
      await followUp(work, [work.finished.id]);
      await db.insert(agentWakeupRequests).values({ companyId: work.companyId, agentId: work.agentId, source: "automation",
        status: "deferred_issue_execution", payload: { issueId: work.finished.id } });
      await work.finish(work.finished.id);
      await work.service.sweepPending();
      expect(work.wakeup).not.toHaveBeenCalled();
      expect(await work.rows()).toMatchObject([{ status: "pending", heldFor: "conversation" }]);
    });

    it("releases a held result when the person cancels the last running task", async () => {
      const work = await handedOffWork();
      await work.finish(work.finished.id);
      await work.service.sweepPending();
      expect(await work.rows()).toMatchObject([{ heldFor: "other_work" }]);
      await issueService(db).update(work.running.id, { status: "cancelled", actorUserId: "local-board" });
      await work.service.sweepPending({ companyId: work.companyId, taskId: work.running.id });
      expect(work.wakeup).toHaveBeenCalledOnce();
    });

    it("starts one turn for all results that a settled task releases", async () => {
      const work = await handedOffWork();
      const [third] = await db.insert(issues).values({ companyId: work.companyId, title: "Third", status: "in_progress",
        assigneeAgentId: work.agentId, createdByAgentId: work.agentId }).returning();
      const [handoff] = await db.select().from(chatTaskHandoffs).where(eq(chatTaskHandoffs.taskId, work.finished.id));
      await db.insert(chatTaskHandoffs).values({ ...handoff!, taskId: third!.id });
      await work.finish(work.finished.id);
      await work.finish(third!.id);
      await work.service.sweepPending();
      const held = await work.rows();
      expect(held.map(row => row.heldFor)).toEqual(["other_work", "other_work"]);
      const [first] = held.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
      await issueService(db).update(work.running.id, { status: "cancelled", actorUserId: "local-board" });
      await work.service.sweepPending({ companyId: work.companyId, taskId: work.running.id });
      expect(work.wakeup).toHaveBeenCalledExactlyOnceWith(work.agentId, expect.objectContaining({
        payload: { issueId: work.chat.id, chatCompletionDeliveryIds: [first!.id] } }));
    });

    it("sends a failure at once although other work runs", async () => {
      const work = await handedOffWork();
      await issueService(db).update(work.finished.id, { status: "blocked" });
      await db.update(chatCompletionDeliveries).set({ nextAttemptAt: minutesAgo(1) }).where(eq(chatCompletionDeliveries.companyId, work.companyId));
      await work.service.sweepPending();
      expect(work.wakeup).toHaveBeenCalledOnce();
    });

    it("saves news while the person is away and releases it when they return", async () => {
      const work = await handedOffWork({ askedMinutesAgo: 90, activeMinutesAgo: 60 });
      await work.finish(work.finished.id);
      await work.service.sweepPending();
      expect(work.wakeup).not.toHaveBeenCalled();
      expect(await work.rows()).toMatchObject([{ status: "pending", heldFor: "away" }]);

      await recordUserPresence(db, { companyId: work.companyId, userId: "local-board" });
      await work.service.sweepPending();
      expect(work.wakeup).toHaveBeenCalledOnce();

      const [turn] = await db.insert(heartbeatRuns).values({ companyId: work.companyId, agentId: work.agentId, status: "running",
        contextSnapshot: { issueId: work.chat.id, wakeReason: "chat_task_completed", conversationSessionGeneration: 0 } }).returning();
      const prepared = await prepareChatCompletionTurn(db, turn!);
      expect(prepared.contextSnapshot).toMatchObject({ chatCompletionUpdates: [{ id: work.finished.id, outcome: "done" }],
        chatStillRunning: [{ id: work.running.id, outcome: "still_running" }] });
    });

    it("releases saved news a quiet minute after the person writes", async () => {
      const work = await handedOffWork({ askedMinutesAgo: 90, activeMinutesAgo: 60 });
      await work.finish(work.finished.id);
      await work.service.sweepPending();
      const chat = { companyId: work.companyId, taskId: work.chat.id };
      const [comment] = await db.insert(issueComments).values({ companyId: work.companyId, issueId: work.chat.id, authorUserId: "local-board",
        body: "I am back" }).returning();
      await work.service.notePersonWrote(chat);
      await work.service.sweepPending();
      expect(work.wakeup).not.toHaveBeenCalled();
      const [saved] = await work.rows();
      expect(saved).toMatchObject({ heldFor: "away" });
      expect(saved!.nextAttemptAt.getTime()).toBeLessThanOrEqual(comment!.createdAt.getTime() + 60_000);
      await db.update(issueComments).set({ createdAt: minutesAgo(2) }).where(eq(issueComments.id, comment!.id));
      await work.service.notePersonWrote(chat);
      await work.service.sweepPending();
      expect(work.wakeup).toHaveBeenCalledOnce();
    });

    it("checks in once on long work, and again only when the work has moved on", async () => {
      const work = await handedOffWork({ askedMinutesAgo: 40, activeMinutesAgo: 1 });
      await work.service.sweepPending();
      expect(work.wakeup).toHaveBeenCalledOnce();
      expect(await work.rows()).toMatchObject([{ taskId: work.running.id, outcome: "still_running" }]);

      await db.update(chatCompletionDeliveries).set({ status: "delivered" }).where(eq(chatCompletionDeliveries.companyId, work.companyId));
      await work.service.sweepPending();
      expect(work.wakeup).toHaveBeenCalledOnce();

      await db.insert(issueComments).values({ companyId: work.companyId, issueId: work.running.id, authorAgentId: work.agentId, body: "Half done" });
      await work.service.sweepPending();
      expect(work.wakeup).toHaveBeenCalledTimes(2);
    });

    it("wakes the queue when unchanged work gets a subtask", async () => {
      const work = await handedOffWork({ askedMinutesAgo: 40, activeMinutesAgo: 1 });
      await work.service.sweepPending();
      await db.update(chatCompletionDeliveries).set({ status: "delivered" }).where(eq(chatCompletionDeliveries.companyId, work.companyId));
      await work.service.sweepPending();
      const woken = vi.fn();
      const stop = subscribeDeliveryWork(db, DELIVERY_QUEUES.chatCompletion, woken);
      const [part] = await db.insert(issues).values({ companyId: work.companyId, title: "Part", status: "todo", parentId: work.running.id }).returning();
      await work.service.noteProgress(work.finished.id);
      expect(woken).not.toHaveBeenCalled();
      await work.service.noteProgress(part!.id);
      expect(woken).toHaveBeenCalledOnce();
      stop();
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, work.run.id));
    });

    it("counts a task as running while only its subtask runs", async () => {
      const work = await handedOffWork({ askedMinutesAgo: 90, activeMinutesAgo: 60 });
      const moveToSubtask = async (from: typeof work) => {
        const [part] = await db.insert(issues).values({ companyId: from.companyId, title: "Part", status: "in_progress", parentId: from.running.id }).returning();
        await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, from.run.id));
        const [run] = await db.insert(heartbeatRuns).values({ companyId: from.companyId, agentId: from.agentId, status: "running", issueId: part!.id,
          contextSnapshot: { issueId: part!.id } }).returning();
        return run!.id;
      };
      const firstRun = await moveToSubtask(work);
      await work.finish(work.finished.id);
      await work.service.sweepPending();
      expect(await work.rows()).toMatchObject([{ status: "pending", heldFor: "away" }]);
      const [turn] = await db.insert(heartbeatRuns).values({ companyId: work.companyId, agentId: work.agentId, status: "running",
        contextSnapshot: { issueId: work.chat.id, wakeReason: "chat_task_completed", conversationSessionGeneration: 0 } }).returning();
      expect((await prepareChatCompletionTurn(db, turn!)).contextSnapshot).toMatchObject({ chatStillRunning: [{ id: work.running.id }] });

      const long = await handedOffWork({ askedMinutesAgo: 40, activeMinutesAgo: 1 });
      const secondRun = await moveToSubtask(long);
      await long.service.sweepPending();
      expect(await long.rows()).toMatchObject([{ taskId: long.running.id, outcome: "still_running" }]);
      expect(long.wakeup).toHaveBeenCalledOnce();
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(inArray(heartbeatRuns.id, [firstRun, secondRun, turn!.id]));
    });

    it("plans a check-in when work starts long after the hand-off", async () => {
      const work = await handedOffWork({ askedMinutesAgo: 90, startedMinutesAgo: 1, activeMinutesAgo: 1 });
      const woken = vi.fn();
      const stop = subscribeDeliveryWork(db, DELIVERY_QUEUES.chatCompletion, woken);
      await work.service.noteRunStarted(randomUUID());
      expect(woken).not.toHaveBeenCalled();
      await work.service.noteRunStarted(work.run.id);
      expect(woken).toHaveBeenCalledOnce();
      stop();
      await work.service.sweepPending();
      expect(await work.rows()).toEqual([]);
      await work.service.hasPending();
      expect(work.service.nextRunAt()).toBeLessThanOrEqual(Date.now() + 29 * 60_000);
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, work.run.id));
    });

    it("wakes the queue when the person asks for more updates", async () => {
      const work = await handedOffWork();
      const woken = vi.fn();
      const stop = subscribeDeliveryWork(db, DELIVERY_QUEUES.chatCompletion, woken);
      await saveChatSettings(db, work.chat, { updateLevel: "results" }, "user");
      expect(woken).toHaveBeenCalledOnce();
      stop();
    });

    it("tries a check-in again when its turn ends without a reply", async () => {
      const work = await handedOffWork({ askedMinutesAgo: 40, activeMinutesAgo: 1 });
      const [failed] = await db.insert(heartbeatRuns).values({ companyId: work.companyId, agentId: work.agentId, status: "failed",
        contextSnapshot: { issueId: work.chat.id } }).returning();
      work.wakeup.mockResolvedValueOnce({ id: failed.id });
      await work.service.sweepPending();
      expect(await work.rows()).toMatchObject([{ outcome: "still_running", status: "queued", targetRunId: failed.id }]);
      await db.update(chatCompletionDeliveries).set({ nextAttemptAt: minutesAgo(1) }).where(eq(chatCompletionDeliveries.companyId, work.companyId));
      await work.service.sweepPending();
      expect(work.wakeup).toHaveBeenCalledTimes(2);
      expect(await work.rows()).toMatchObject([{ status: "pending", targetRunId: null }]);
    });

    it("leaves progress out of a catch-up when the person only wants what needs them", async () => {
      const work = await handedOffWork({ askedMinutesAgo: 90, activeMinutesAgo: 60 });
      await saveChatSettings(db, work.chat, { updateLevel: "needs_me" }, "user");
      await issueService(db).update(work.finished.id, { status: "blocked" });
      await db.update(chatCompletionDeliveries).set({ heldFor: "away" }).where(eq(chatCompletionDeliveries.companyId, work.companyId));
      const [turn] = await db.insert(heartbeatRuns).values({ companyId: work.companyId, agentId: work.agentId, status: "running",
        contextSnapshot: { issueId: work.chat.id, wakeReason: "chat_task_completed", conversationSessionGeneration: 0 } }).returning();
      const prepared = await prepareChatCompletionTurn(db, turn!);
      expect(prepared.contextSnapshot).toMatchObject({ chatCompletionUpdates: [{ outcome: "blocked" }], chatStillRunning: [] });
    });

    it("does not check in early, while the person is away, or when they only want what needs them", async () => {
      const early = await handedOffWork({ askedMinutesAgo: 20, activeMinutesAgo: 1 });
      const away = await handedOffWork({ askedMinutesAgo: 90, activeMinutesAgo: 60 });
      const quiet = await handedOffWork({ askedMinutesAgo: 90, activeMinutesAgo: 1 });
      await saveChatSettings(db, quiet.chat, { updateLevel: "needs_me" }, "user");
      const service = chatCompletionDeliveryService(db, { wakeup: vi.fn(async () => null) });
      await service.sweepPending();
      for (const work of [early, away, quiet]) expect(await work.rows()).toEqual([]);

      await service.hasPending();
      expect(service.nextRunAt()).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
      await recordUserPresence(db, { companyId: away.companyId, userId: "local-board" });
      await service.sweepPending();
      expect(await away.rows()).toMatchObject([{ outcome: "still_running" }]);

      await issueService(db).update(quiet.finished.id, { status: "done" });
      await service.sweepPending();
      expect(await quiet.rows()).toMatchObject([{ outcome: "done", status: "superseded" }]);
    });
  });
  it("reports a finished task while an earlier blocked task still runs", async () => {
    const { companyId, agentId, chat } = await fixture("idle");
    await db.update(issues).set({ status: "in_progress", responsibleUserId: chat.conversationUserId }).where(eq(issues.id, chat.id));
    const [busy, finished] = await db.insert(issues).values([
      { companyId, title: "Busy", status: "blocked", statusVersion: 2 }, { companyId, title: "Finished", status: "done", statusVersion: 2 },
    ]).returning();
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", issueId: busy.id, contextSnapshot: { issueId: busy.id } });
    await db.insert(chatTaskHandoffs).values([busy, finished].map(task => ({ companyId, taskId: task.id, conversationId: chat.id, agentId, sessionGeneration: 0 })));
    const [held, ready] = await db.insert(chatCompletionDeliveries).values([
      { companyId, taskId: busy.id, statusVersion: 2, outcome: "blocked" as const, nextAttemptAt: new Date(0), createdAt: new Date(1_000) },
      { companyId, taskId: finished.id, statusVersion: 2, nextAttemptAt: new Date(0), createdAt: new Date(2_000) },
    ]).returning();
    const wakeup = vi.fn(async () => null), service = chatCompletionDeliveryService(db, { wakeup });
    await service.deliver(held.id);
    expect(wakeup).not.toHaveBeenCalled();
    await service.deliver(ready.id);
    expect(wakeup).toHaveBeenCalledExactlyOnceWith(agentId, expect.objectContaining({
      payload: expect.objectContaining({ chatCompletionDeliveryIds: [ready.id] }) }));
  });
  it("tells a turn the result it was woken for when many earlier tasks still run", async () => {
    const { companyId, agentId, chat } = await fixture("idle");
    const handedOff = async (rows: { title: string; status: string }[]) => {
      const tasks = await db.insert(issues).values(rows.map(row => ({ companyId, statusVersion: 2, ...row }))).returning();
      await db.insert(chatTaskHandoffs).values(tasks.map(task => ({ companyId, taskId: task.id, conversationId: chat.id, agentId, sessionGeneration: 0 })));
      return tasks;
    };
    const busy = await handedOff(Array.from({ length: 25 }, (_, index) => ({ title: `Busy ${index}`, status: "blocked" })));
    const done = await handedOff(Array.from({ length: 23 }, (_, index) => ({ title: `Done ${index}`, status: "done" })));
    await db.insert(heartbeatRuns).values(busy.map(task => ({ companyId, agentId, status: "running", issueId: task.id, contextSnapshot: { issueId: task.id } })));
    await db.insert(chatCompletionDeliveries).values(busy.map((task, index) => ({ companyId, taskId: task.id, statusVersion: 2, outcome: "blocked" as const, createdAt: new Date(1_000 + index) })));
    const ready = await db.insert(chatCompletionDeliveries).values(done.map((task, index) => ({ companyId, taskId: task.id, statusVersion: 2, createdAt: new Date(2_000 + index) }))).returning();
    const wokenFor = ready.at(-1)!;
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "queued", contextSnapshot: { issueId: chat.id, wakeReason: "chat_task_completed",
      chatCompletionDeliveryIds: [wokenFor.id], conversationSessionGeneration: 0 } }).returning();
    const prepared = await prepareChatCompletionTurn(db, run!);
    expect(prepared.contextSnapshot?.chatCompletionDeliveryIds).toEqual([wokenFor.id, ...ready.slice(0, 19).map(row => row.id)]);
    const left = await db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.companyId, companyId));
    expect(left.filter(row => row.status === "pending")).toHaveLength(28);
  });

  it("names a blocking task only to a person who can read it", async () => {
    const { companyId } = await fixture();
    const [task, blocker, child] = await db.insert(issues).values([
      { companyId, title: "Launch", identifier: "GRP-1", status: "todo" },
      { companyId, title: "Private review", identifier: "GRP-2", status: "todo" },
      { companyId, title: "Private part", identifier: "GRP-3", status: "in_review" },
    ]).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: task.id, type: "blocks" });
    const group = async (readable: ReturnType<typeof sql>) =>
      (await loadTaskGroups(db, { companyId, taskIds: [task.id], viewerUserId: "viewer", readable })).get(task.id);
    expect(await group(sql`true`)).toEqual({ group: "working", reason: "Waits for GRP-2" });
    expect(await group(sql`${issues.id} <> ${blocker.id}`)).toEqual({ group: "working", reason: "Waits for another task" });
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, blocker.id));
    expect(await group(sql`true`)).toEqual({ group: "waiting_on_you", reason: "Waits for GRP-2, which was cancelled" });
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, blocker.id));
    await db.update(issues).set({ parentId: task.id }).where(eq(issues.id, child.id));
    expect(await group(sql`true`)).toEqual({ group: "waiting_on_you", reason: "A subtask needs you" });
    expect(await group(sql`${issues.id} <> ${child.id}`)).toEqual({ group: "working", reason: "Waits for GRP-2" });
  });
  it("keeps unrelated admission errors visible and comments pending", async () => {
    const f = await fixture("idle");
    await expect(deliverConversationComments(db, f.chat, async () => {
      throw conflict("Budget exhausted", { scopeType: "company" });
    })).rejects.toThrow("Budget exhausted");
    expect(await f.pending()).toHaveLength(1);
  });

  it("preserves the queue's setup exception for retaining accepted work", async () => {
    const f = await fixture();
    await db.update(agents).set({ lifecycleState: "preparing", lifecycleHolds: [] }).where(eq(agents.id, f.agentId));
    const wake = enqueue();
    expect(await deliverConversationComments(db, f.chat, wake)).toBe("delivered");
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await f.pending()).toHaveLength(0);
  });
});
