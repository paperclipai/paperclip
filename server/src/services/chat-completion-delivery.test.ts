import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  applyPendingMigrations,
  chatCompletionDeliveries,
  chatTaskHandoffs,
  closeRegisteredClients,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  ChatCompletionSupersededError,
  chatCompletionDeliveryService,
  existingChatCompletionReply,
  hasPendingChatCompletionOutboxRetry,
} from "./chat-completion-delivery.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";

const testDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const embeddedPostgresSupport = testDatabaseUrl
  ? { supported: true }
  : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("chatCompletionDelivery superseded reply and run failure handling", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (testDatabaseUrl) {
      await applyPendingMigrations(testDatabaseUrl);
      db = createDb(testDatabaseUrl);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("chat-completion-superseded-");
      db = createDb(tempDb.connectionString);
    }
  }, 60_000);

  afterAll(async () => {
    if (testDatabaseUrl) await closeRegisteredClients(testDatabaseUrl);
    await db?.$client.end({ timeout: 0 }).catch(() => undefined);
    await tempDb?.cleanup();
  });

  async function seedFixture(input: {
    taskStatus?: string;
    deliveryStatus?: "pending" | "queued" | "delivered" | "superseded" | "exhausted";
    runStatus?: string;
    runErrorCode?: string | null;
    assignTargetRun?: boolean;
    extraMissingDeliveryId?: boolean;
  } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Chat Superseded Fixture",
      issuePrefix: `CS${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Chat Agent",
      status: "idle",
      adapterType: "paperclip_runner",
    });
    const [chat] = await db.insert(issues).values({
      companyId,
      title: "Conversation",
      status: "blocked",
      conversationAgentId: agentId,
      conversationUserId: "local-board",
      conversationState: "active",
      assigneeAgentId: agentId,
    }).returning();
    const [task] = await db.insert(issues).values({
      companyId,
      title: "Delegated task",
      status: input.taskStatus ?? "done",
      statusVersion: 2,
      assigneeAgentId: agentId,
    }).returning();
    await db.insert(chatTaskHandoffs).values({
      companyId,
      taskId: task!.id,
      conversationId: chat!.id,
      agentId,
      sessionGeneration: 0,
    });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: chat!.id,
      status: input.runStatus ?? "running",
      errorCode: input.runErrorCode ?? null,
      error: input.runErrorCode ?? null,
      contextSnapshot: {
        issueId: chat!.id,
        taskId: chat!.id,
        wakeReason: "chat_task_completed",
      },
    }).returning();
    const [delivery] = await db.insert(chatCompletionDeliveries).values({
      companyId,
      taskId: task!.id,
      statusVersion: task!.statusVersion,
      outcome: "done",
      status: input.deliveryStatus ?? "queued",
      attempts: 0,
      targetRunId: input.assignTargetRun === false ? null : run!.id,
      nextAttemptAt: new Date(Date.now() - 5_000),
    }).returning();
    const deliveryIds = [
      delivery!.id,
      ...(input.extraMissingDeliveryId ? [randomUUID()] : []),
    ];
    const contextSnapshot = {
      ...(run!.contextSnapshot ?? {}),
      chatCompletionDeliveryIds: deliveryIds,
    };
    await db.update(heartbeatRuns)
      .set({ contextSnapshot })
      .where(eq(heartbeatRuns.id, run!.id));
    return {
      companyId,
      agentId,
      chat: chat!,
      task: task!,
      run: { ...run!, contextSnapshot },
      delivery: delivery!,
    };
  }

  it("throws ChatCompletionSupersededError when the handed-off task outcome no longer holds", async () => {
    const f = await seedFixture({ taskStatus: "in_progress", deliveryStatus: "queued" });

    const rejected = await db
      .transaction((tx) => existingChatCompletionReply(tx, f.run.id, f.chat.id))
      .catch((err: unknown) => err);

    expect(rejected).toBeInstanceOf(ChatCompletionSupersededError);
    expect(rejected).toMatchObject({
      code: "chat_completion_superseded",
      message: "chat_completion_superseded",
    });
  });

  it("throws ChatCompletionSupersededError when the delivery is no longer queued for this run", async () => {
    const f = await seedFixture({ deliveryStatus: "pending", assignTargetRun: false });

    const rejected = await db
      .transaction((tx) => existingChatCompletionReply(tx, f.run.id, f.chat.id))
      .catch((err: unknown) => err);

    expect(rejected).toBeInstanceOf(ChatCompletionSupersededError);
    expect(rejected).toMatchObject({ code: "chat_completion_superseded" });
  });

  it("throws ChatCompletionSupersededError when a referenced delivery row is missing", async () => {
    const f = await seedFixture({ extraMissingDeliveryId: true });

    const rejected = await db
      .transaction((tx) => existingChatCompletionReply(tx, f.run.id, f.chat.id))
      .catch((err: unknown) => err);

    expect(rejected).toBeInstanceOf(ChatCompletionSupersededError);
    expect(rejected).toMatchObject({ code: "chat_completion_superseded" });
  });

  it("returns the existing reply comment when the delivery already recorded responseCommentId", async () => {
    const f = await seedFixture();
    const [comment] = await db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: f.chat.id,
      authorAgentId: f.agentId,
      body: "Completed the delegated work.",
    }).returning();
    await db.update(chatCompletionDeliveries)
      .set({ responseCommentId: comment!.id })
      .where(eq(chatCompletionDeliveries.id, f.delivery.id));

    const existing = await db.transaction((tx) =>
      existingChatCompletionReply(tx, f.run.id, f.chat.id),
    );
    expect(existing?.id).toBe(comment!.id);
  });

  it("does not treat a run that failed with chat_completion_superseded as retryable in the outbox", async () => {
    const f = await seedFixture({
      runStatus: "failed",
      runErrorCode: "chat_completion_superseded",
    });

    await expect(hasPendingChatCompletionOutboxRetry(db, f.run)).resolves.toBe(false);

    const wakeup = vi.fn(async () => ({ id: randomUUID() }));
    await chatCompletionDeliveryService(db, { wakeup }).deliver(f.delivery.id);
    expect(wakeup).not.toHaveBeenCalled();

    const [after] = await db
      .select()
      .from(chatCompletionDeliveries)
      .where(eq(chatCompletionDeliveries.id, f.delivery.id));
    expect(after).toMatchObject({
      status: "exhausted",
      attempts: 1,
      targetRunId: null,
    });
  });
});
