import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createHeartbeatQueueTestDependencies } from "../../__tests__/helpers/heartbeat-queue.js";
import { createHeartbeatQueue } from "./queue.js";

const CODE = "native_review_assignment_no_longer_available";
const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("queued native review run claim", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("native-review-claim-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  it("settles a run whose review assignment is gone instead of declining it on every pass", async () => {
    const [company] = await db.insert(companies).values({ name: "Review", issuePrefix: `R${randomUUID().slice(0, 5)}` }).returning();
    const [reviewer] = await db.insert(agents).values({ companyId: company!.id, name: "Reviewer", adapterType: "process" }).returning();
    const [worker] = await db.insert(agents).values({ companyId: company!.id, name: "Worker", adapterType: "process" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company!.id, title: "Work", status: "in_review",
      assigneeAgentId: worker!.id,
      executionState: { status: "pending", currentStageId: randomUUID(), currentStageIndex: 0, currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewer!.id, userId: null },
        returnAssignee: { type: "agent", agentId: worker!.id, userId: null },
        reviewRequest: null, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null },
    }).returning();
    const context = { issueId: issue!.id, wakeReason: "native_completion_review",
      nativeReviewInteractionId: randomUUID(), nativeReviewDecisionId: randomUUID() };
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: company!.id, agentId: reviewer!.id,
      source: "automation", reason: "native_completion_review", payload: context }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company!.id, agentId: reviewer!.id, status: "queued",
      runtimeMode: "native", responsibleUserId: "board-user", nativeIssueId: issue!.id, wakeupRequestId: wake!.id, contextSnapshot: context }).returning();
    const callbacks = createHeartbeatQueueTestDependencies(db);
    callbacks.getAgent.mockImplementation(async id => (await db.select().from(agents).where(eq(agents.id, id)))[0] ?? null);
    callbacks.setWakeupStatus.mockImplementation(async (id, status, values) => {
      if (id) await db.update(agentWakeupRequests).set({ ...values, status }).where(eq(agentWakeupRequests.id, id));
    });
    const queue = createHeartbeatQueue(db, callbacks);
    expect(await queue.claimQueuedRun(run!)).toBeNull();
    const [settled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(settled).toMatchObject({ status: "cancelled", errorCode: CODE });
    const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake!.id));
    expect(receipt).toMatchObject({ status: "skipped", error: CODE });
    expect(callbacks.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(expect.objectContaining({ id: run!.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }));
  });
});
