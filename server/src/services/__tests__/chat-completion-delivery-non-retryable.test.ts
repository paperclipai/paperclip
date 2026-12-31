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
  issues,
} from "@paperclipai/db";
import {
  chatCompletionDeliveryService,
  hasPendingChatCompletionOutboxRetry,
} from "../chat-completion-delivery.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";

const testDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const embeddedPostgresSupport = testDatabaseUrl
  ? { supported: true }
  : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("chatCompletionDeliveryService non-retryable run failures", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (testDatabaseUrl) {
      await applyPendingMigrations(testDatabaseUrl);
      db = createDb(testDatabaseUrl);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("chat-completion-non-retryable-");
      db = createDb(tempDb.connectionString);
    }
  }, 60_000);

  afterAll(async () => {
    if (testDatabaseUrl) await closeRegisteredClients(testDatabaseUrl);
    await db?.$client.end({ timeout: 0 }).catch(() => undefined);
    await tempDb?.cleanup();
  });

  async function seedDeliveryForRun(input: {
    runStatus: string;
    errorCode: string | null;
    error: string | null;
    attempts?: number;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Chat Delivery",
      issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Lori",
      status: "idle",
      adapterType: "paperclip_runner",
    });
    const [chat] = await db.insert(issues).values({
      companyId,
      title: "Chat with Lori",
      status: "blocked",
      conversationAgentId: agentId,
      conversationUserId: "local-board",
      conversationState: "active",
      assigneeAgentId: agentId,
    }).returning();
    const [task] = await db.insert(issues).values({
      companyId,
      title: "Handed-off task",
      status: "done",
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
      status: input.runStatus,
      errorCode: input.errorCode,
      error: input.error,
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
      status: "queued",
      attempts: input.attempts ?? 0,
      targetRunId: run!.id,
      nextAttemptAt: new Date(Date.now() - 5_000),
    }).returning();
    const updatedRun = {
      ...run!,
      contextSnapshot: {
        ...(run!.contextSnapshot ?? {}),
        chatCompletionDeliveryIds: [delivery!.id],
      },
    };
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: updatedRun.contextSnapshot })
      .where(eq(heartbeatRuns.id, run!.id));
    return { companyId, agentId, chat: chat!, task: task!, run: updatedRun, delivery: delivery! };
  }

  it.each([
    [
      "configuration_incomplete",
      "This task's saved workspace is kept in remote workspace storage, which the environment \"Paperclip Computer\" cannot use.",
    ],
    [
      "plugin_workspace_owner_mismatch",
      "The retained workspace belongs to a different agent, environment, or storage provider.",
    ],
    [
      "project_access_denied",
      "The agent does not have access to this project.",
    ],
    [
      "workspace_validation_failed",
      "Workspace validation failed.",
    ],
    [
      "budget_blocked",
      "Company budget limit reached.",
    ],
  ])("exhausts immediately without waking another turn when the run fails with %s", async (errorCode, error) => {
    const f = await seedDeliveryForRun({ runStatus: "failed", errorCode, error, attempts: 0 });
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
      error,
    });
  });

  it("reports no pending outbox retry when the owning run failed with a non-retryable code", async () => {
    const nonRetryable = await seedDeliveryForRun({
      runStatus: "failed",
      errorCode: "configuration_incomplete",
      error: "Saved workspace needs a compatible environment.",
      attempts: 0,
    });
    const transient = await seedDeliveryForRun({
      runStatus: "failed",
      errorCode: "environment_provider_unavailable",
      error: "Sandbox provider timed out.",
      attempts: 0,
    });

    await expect(hasPendingChatCompletionOutboxRetry(db, nonRetryable.run)).resolves.toBe(false);
    await expect(hasPendingChatCompletionOutboxRetry(db, transient.run)).resolves.toBe(true);
  });

  it.each([
    ["failed", "environment_provider_unavailable", "Sandbox provider timed out."],
    ["succeeded", null, null],
  ])("keeps retrying up to MAX_ATTEMPTS when the previous run ended with status=%s errorCode=%s", async (runStatus, errorCode, error) => {
    const f = await seedDeliveryForRun({ runStatus, errorCode, error, attempts: 0 });
    const [nextRun] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.chat.id,
      status: "queued",
      contextSnapshot: { issueId: f.chat.id, wakeReason: "chat_task_completed" },
    }).returning();
    const wakeup = vi.fn(async () => ({ id: nextRun!.id }));

    await chatCompletionDeliveryService(db, { wakeup }).deliver(f.delivery.id);

    expect(wakeup).toHaveBeenCalledTimes(1);
    const [after] = await db
      .select()
      .from(chatCompletionDeliveries)
      .where(eq(chatCompletionDeliveries.id, f.delivery.id));
    expect(after).toMatchObject({
      status: "queued",
      attempts: 1,
      targetRunId: nextRun!.id,
    });
  });
});
