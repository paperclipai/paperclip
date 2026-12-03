import { agents, companies, createDb, heartbeatRuns, issueThreadInteractions, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { createReleaseIssueExecution } from "../application/use-cases.js";
import { createPostgresWakeQueueAdapter } from "./postgres.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("review-participant release recovery with a pending wake interaction", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let fixtureCount = 0;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("wake-review-pending-interaction-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function seedReviewRun(input: { retryReason?: string; interactionStatus: "pending" | "accepted" | null }) {
    fixtureCount += 1;
    const [company] = await db.insert(companies).values({ name: "Review wait fixture", issuePrefix: `RWF${fixtureCount}`,
      defaultResponsibleUserId: "board-user" }).returning();
    const [executor] = await db.insert(agents).values({ companyId: company.id, name: "Executor", adapterType: "process",
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } }).returning();
    const [reviewer] = await db.insert(agents).values({ companyId: company.id, name: "Reviewer", adapterType: "process",
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Review wait fixture issue",
      status: "in_review", priority: "medium", assigneeAgentId: executor.id,
      executionState: { status: "pending", currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewer.id } } }).returning();
    const [finished] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: reviewer.id,
      invocationSource: "automation", status: "succeeded",
      contextSnapshot: { issueId: issue.id, wakeReason: "execution_review_requested",
        ...(input.retryReason ? { retryReason: input.retryReason } : {}) } }).returning();
    await db.update(issues).set({ executionRunId: finished.id }).where(eq(issues.id, issue.id));
    if (input.interactionStatus) {
      await db.insert(issueThreadInteractions).values({ companyId: company.id, issueId: issue.id,
        kind: "request_confirmation", status: input.interactionStatus, continuationPolicy: "wake_assignee",
        createdByAgentId: reviewer.id, addresseeUserId: "board-user", sourceRunId: finished.id,
        payload: { version: 1, prompt: "Approve this stage?" } });
    }
    const recovery = { escalateStrandedAssignedIssue: vi.fn(async () => undefined),
      escalateStrandedRecoveryIssueInPlace: vi.fn(async () => undefined) };
    const release = createReleaseIssueExecution({
      issueLock: createPostgresWakeQueueAdapter(db, {
        resolveResponsibleUserId: async () => "board-user",
        getRoutineEnv: async () => ({ routineId: null, env: null, responsibleUserId: null }),
        resolveSessionBeforeForWakeup: async () => null,
      }),
      recovery,
    });
    const result = await release({ companyId: company.id, runId: finished.id, now: new Date() });
    const reviewerRuns = await db.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, company.id), eq(heartbeatRuns.agentId, reviewer.id)));
    return { result, recovery, reviewerRuns };
  }

  it.each([undefined, "execution_review_participant_recovery"])(
    "leaves the review waiting on a pending wake_assignee confirmation (retryReason %s)", async (retryReason) => {
      const { result, recovery, reviewerRuns } = await seedReviewRun({ retryReason, interactionStatus: "pending" });

      expect(result.outcome.kind).toBe("released");
      expect(reviewerRuns).toHaveLength(1);
      expect(recovery.escalateStrandedAssignedIssue).not.toHaveBeenCalled();
    },
  );

  it.each(["accepted", null] as const)("still recovers the reviewer without a pending interaction (%s)", async (interactionStatus) => {
    const { result, reviewerRuns } = await seedReviewRun({ interactionStatus });

    expect(result.outcome.kind).toBe("queued_review_participant_recovery");
    expect(reviewerRuns).toHaveLength(2);
  });
});
