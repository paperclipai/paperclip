import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "../services/issue-execution-policy.js";
import { issueService } from "../services/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const REVIEW_WAKE_STATUSES = ["todo", "backlog", "blocked", "in_review"];

const checkoutRace = vi.hoisted(() => ({ beforeWrite: null as null | (() => Promise<void>) }));
vi.mock("../services/agent-interaction-policy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/agent-interaction-policy.js")>();
  return {
    ...actual,
    // Checkout calls this first in its write transaction, after its first pending-stage read.
    // A test sets beforeWrite to make a concurrent write land in that gap.
    assertAgentInteraction: async (...args: Parameters<typeof actual.assertAgentInteraction>) => {
      const concurrentWrite = checkoutRace.beforeWrite;
      if (concurrentWrite && args[1].operation === "assign") {
        checkoutRace.beforeWrite = null;
        await concurrentWrite();
      }
      return actual.assertAgentInteraction(...args);
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("issue checkout with a pending execution stage", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-checkout-pending-stage-");
    db = createDb(temporary.connectionString);
  }, 30_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function seedReviewedIssue(input: { status: string; pending: boolean; blockedTransitionAt?: Date; assignExecutor?: boolean }) {
    const companyId = randomUUID();
    const [executorId, firstReviewerId, secondReviewerId] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(companies).values({ id: companyId, name: "Checkout fixture", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(agents).values([executorId, firstReviewerId, secondReviewerId].map((id, index) => ({
      id, companyId, name: `Agent ${index}`, role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    })));
    const [firstStageId, secondStageId] = [randomUUID(), randomUUID()];
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        { id: firstStageId, type: "review", participants: [{ type: "agent", agentId: firstReviewerId }] },
        { id: secondStageId, type: "review", participants: [{ type: "agent", agentId: secondReviewerId }] },
      ],
    });
    const pendingState = {
      status: "pending",
      currentStageId: firstStageId,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: firstReviewerId, userId: null },
      returnAssignee: { type: "agent", agentId: executorId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };
    const executionState = input.pending ? pendingState : null;
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Reviewed work", status: input.status, priority: "medium",
      assigneeAgentId: input.assignExecutor ? executorId : firstReviewerId,
      executionPolicy: policy as Record<string, unknown> | null,
      executionState,
      blockedTransitionAt: input.blockedTransitionAt ?? null,
    });
    return { companyId, issueId, executorId, firstReviewerId, secondReviewerId, secondStageId, policy, executionState, pendingState };
  }

  it.each(["in_review", "blocked"])("keeps a %s issue in its status while its review stage is pending", async (status) => {
    const blockedTransitionAt = status === "blocked" ? new Date("2026-01-02T03:04:05.000Z") : undefined;
    const seeded = await seedReviewedIssue({ status, pending: true, blockedTransitionAt });

    const [before] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));

    const checkedOut = await issueService(db).checkout(seeded.issueId, seeded.firstReviewerId, REVIEW_WAKE_STATUSES, randomUUID());

    const unchanged = {
      status,
      assigneeAgentId: seeded.firstReviewerId,
      executionState: seeded.executionState,
      blockedTransitionAt: blockedTransitionAt ?? null,
      checkoutRunId: null,
      executionRunId: null,
      startedAt: null,
      updatedAt: before.updatedAt,
    };
    expect(checkedOut).toMatchObject(unchanged);
    const [after] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(after).toMatchObject(unchanged);
  });

  it("lets the reviewer approve after checkout and hands the next stage over with the same return assignee", async () => {
    const seeded = await seedReviewedIssue({ status: "in_review", pending: true });
    const checkedOut = await issueService(db).checkout(seeded.issueId, seeded.firstReviewerId, REVIEW_WAKE_STATUSES, null);

    const transition = applyIssueExecutionPolicyTransition({
      issue: checkedOut,
      policy: seeded.policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: seeded.firstReviewerId },
      commentBody: "Approved after review",
    });

    expect(transition.decision).toMatchObject({ outcome: "approved" });
    expect(transition.patch).toMatchObject({ status: "in_review", assigneeAgentId: seeded.secondReviewerId });
    expect(parseIssueExecutionState(transition.patch.executionState)).toMatchObject({
      status: "pending",
      currentStageId: seeded.secondStageId,
      currentParticipant: { type: "agent", agentId: seeded.secondReviewerId },
      returnAssignee: { type: "agent", agentId: seeded.executorId },
    });
  });

  it.each(["in_review", "blocked"])("still starts work on a %s issue without a pending stage", async (status) => {
    const blockedTransitionAt = status === "blocked" ? new Date() : undefined;
    const seeded = await seedReviewedIssue({ status, pending: false, blockedTransitionAt });

    const checkedOut = await issueService(db).checkout(seeded.issueId, seeded.firstReviewerId, REVIEW_WAKE_STATUSES, null);

    expect(checkedOut).toMatchObject({ status: "in_progress", blockedTransitionAt: null });
  });
  it("leaves the issue unchanged when a review handoff starts a pending stage during checkout", async () => {
    const seeded = await seedReviewedIssue({ status: "todo", pending: false });
    checkoutRace.beforeWrite = async () => {
      await db.update(issues)
        .set({ status: "in_review", executionState: seeded.pendingState })
        .where(eq(issues.id, seeded.issueId));
    };

    const checkedOut = await issueService(db).checkout(seeded.issueId, seeded.firstReviewerId, REVIEW_WAKE_STATUSES, null);

    expect(checkoutRace.beforeWrite).toBeNull();
    const handedOver = {
      status: "in_review",
      assigneeAgentId: seeded.firstReviewerId,
      executionState: seeded.pendingState,
      checkoutRunId: null,
      executionRunId: null,
      startedAt: null,
    };
    expect(checkedOut).toMatchObject(handedOver);
    const [after] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(after).toMatchObject(handedOver);
  });

  it("does not adopt a stale run lock when a review handoff starts a pending stage during checkout", async () => {
    const seeded = await seedReviewedIssue({ status: "in_progress", pending: false, assignExecutor: true });
    const [executorRunId, reviewerRunId] = [randomUUID(), randomUUID()];
    await db.insert(heartbeatRuns).values([
      { id: executorRunId, companyId: seeded.companyId, agentId: seeded.executorId, status: "running" },
      { id: reviewerRunId, companyId: seeded.companyId, agentId: seeded.firstReviewerId, status: "running" },
    ]);
    await db.update(issues).set({ executionRunId: executorRunId }).where(eq(issues.id, seeded.issueId));
    // The executor's run ends and hands the issue to review before its execution lock is released.
    checkoutRace.beforeWrite = async () => {
      await db.update(heartbeatRuns)
        .set({ status: "failed", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, executorRunId));
      await db.update(issues)
        .set({ status: "in_review", assigneeAgentId: seeded.firstReviewerId, executionState: seeded.pendingState })
        .where(eq(issues.id, seeded.issueId));
    };

    const checkedOut = await issueService(db).checkout(seeded.issueId, seeded.firstReviewerId, REVIEW_WAKE_STATUSES, reviewerRunId);

    expect(checkoutRace.beforeWrite).toBeNull();
    const handedOver = {
      status: "in_review",
      assigneeAgentId: seeded.firstReviewerId,
      executionState: seeded.pendingState,
      checkoutRunId: null,
      executionRunId: executorRunId,
    };
    expect(checkedOut).toMatchObject(handedOver);
    const [after] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(after).toMatchObject(handedOver);
  });
});
