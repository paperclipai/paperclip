import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issues, type Db,
} from "@paperclipai/db";
import { wakeWaitersOfStalledIssues } from "../services/recovery/blocker-stall-wakeups.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// A stall wake is retried only while it can still make progress. Two terminal
// outcomes used to escape every budget, so one stall was re-dispatched forever:
// a run that ended `timed_out` (counted only as `failed` before), and a wake the
// queue `skipped` (which neither ended the stall nor spent anything).
(support.supported ? describe : describe.skip)("issue_blocker_stalled wake budgets", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  const companyIdOf = new Map<string, string>();

  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("blocker-stall-budget-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  // Records each wake the way the queue does, so the idempotency check sees it.
  function wakeRecorder() {
    const calls: Array<{ agentId: string; input: Record<string, any> }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, input: Record<string, any>) => {
      calls.push({ agentId, input });
      const [row] = await db.insert(agentWakeupRequests).values({
        companyId: input.payload.companyId ?? companyIdOf.get(agentId)!, agentId, source: input.source,
        triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
        idempotencyKey: input.idempotencyKey, status: "queued",
      }).returning();
      return { id: row.id };
    });
    return { calls, enqueueWakeup };
  }

  async function fixture() {
    const companyId = randomUUID(), parentAgent = randomUUID(), childAgent = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stall", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: parentAgent, companyId, name: "Parent owner", role: "engineer", status: "idle" },
      { id: childAgent, companyId, name: "Child owner", role: "engineer", status: "idle" },
    ]);
    companyIdOf.set(parentAgent, companyId); companyIdOf.set(childAgent, companyId);
    const [parent] = await db.insert(issues).values({ companyId, title: "Parent", status: "blocked", assigneeAgentId: parentAgent }).returning();
    const [child] = await db.insert(issues).values({ companyId, title: "Child", status: "blocked", parentId: parent.id,
      assigneeAgentId: childAgent }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: child.id,
      kind: "run_recovery", status: "escalated", ownerType: "board",
      cause: "execution_recovery_budget_exhausted", fingerprint: "fixture", nextAction: "Retry the run or reassign the task" }).returning();
    return { companyId, parentAgent, parent, child, action };
  }

  it("counts a timed-out stall run against the failed-run budget instead of re-waking forever", async () => {
    const f = await fixture();
    const { calls, enqueueWakeup } = wakeRecorder();
    const age = async (minutesAgo: number) => {
      const at = new Date(Date.now() - minutesAgo * 60_000);
      await db.update(agentWakeupRequests).set({ requestedAt: at }).where(eq(agentWakeupRequests.companyId, f.companyId));
      await db.update(heartbeatRuns).set({ finishedAt: at }).where(eq(heartbeatRuns.companyId, f.companyId));
    };
    // The latest wake's run stalls out - the outcome an ACP turn makes no progress
    // for its whole timeout. It is not `failed`, but it is just as dead an end.
    const timeOut = async (minutesAgo: number) => {
      await db.update(agentWakeupRequests).set({ status: "timed_out" }).where(eq(agentWakeupRequests.companyId, f.companyId));
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.parentAgent, invocationSource: "automation",
        status: "timed_out", contextSnapshot: calls.at(-1)!.input.contextSnapshot });
      await age(minutesAgo);
    };
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    // First timed-out run: retried after ten minutes.
    await timeOut(11);
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(2);
    // Second timed-out run: the wait doubles rather than staying flat.
    await timeOut(11);
    const backingOff = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(2);
    expect(backingOff.retryAt).toBeGreaterThan(Date.now() + 8 * 60_000);
    await age(21);
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(3);
    // Third timed-out run: the stall is spent, not retried again forever.
    await timeOut(24 * 60);
    const spent = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(3);
    expect(spent.retryAt).toBeNull();
  });

  it("stops re-dispatching a stall whose wake is repeatedly skipped as execution_reconciliation_required", async () => {
    const f = await fixture();
    const { calls, enqueueWakeup } = wakeRecorder();
    // The queue admits the wake, finds the issue still held by a recovery
    // action, and records a skipped execution-reconciliation receipt. That is
    // not a delivery: the waiter never ran and never acted on the stall. Only
    // the wake row that is still pending becomes the skipped receipt; rows from
    // earlier attempts already carry their final status.
    const skipAsReconciliationRequired = async (minutesAgo: number) => {
      const at = new Date(Date.now() - minutesAgo * 60_000);
      await db.update(agentWakeupRequests)
        .set({ status: "skipped", reason: "execution_reconciliation_required", requestedAt: at })
        .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "queued")));
      await db.update(agentWakeupRequests).set({ requestedAt: at })
        .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "skipped")));
    };
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    // First skipped receipt: retried once the refusal is old, as before.
    await skipAsReconciliationRequired(11);
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(2);
    // Second skipped receipt: still inside the budget, so it is retried again.
    await skipAsReconciliationRequired(11);
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(3);
    // Third skipped receipt spends the budget. The stall is not retried again,
    // and no timer is asked for.
    await skipAsReconciliationRequired(11);
    const spent = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(3);
    expect(spent.retryAt).toBeNull();
    // Still spent long afterwards: this is where the flat ten-minute retry used
    // to re-dispatch one stall for hours (76 skipped wakes over eight hours).
    await skipAsReconciliationRequired(24 * 60);
    const muchLater = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(3);
    expect(muchLater.retryAt).toBeNull();
  });

  it("still delivers a stall once a temporary pause or budget block clears", async () => {
    const f = await fixture();
    const { calls, enqueueWakeup } = wakeRecorder();
    // A pause and a budget block are gates that lift. Counting them against the
    // non-recoverable budget would silence the stall for good after a pause,
    // even though nothing is wrong with the stall itself.
    const skipAs = async (reason: string, minutesAgo: number) => {
      const at = new Date(Date.now() - minutesAgo * 60_000);
      await db.update(agentWakeupRequests)
        .set({ status: "skipped", reason, requestedAt: at })
        .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "queued")));
      await db.update(agentWakeupRequests).set({ requestedAt: at })
        .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "skipped")));
    };
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    // Three temporary refusals, which is as many as the non-recoverable budget
    // would allow before it stopped retrying.
    for (const [index, reason] of ["agent.not_invokable", "budget.blocked", "agent.not_invokable"].entries()) {
      await skipAs(reason, 11);
      await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
      expect(calls).toHaveLength(index + 2);
    }
    // The gate clears: the stall is still retryable, so it is delivered again.
    await skipAs("agent.not_invokable", 24 * 60);
    const resumed = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(5);
    expect(resumed.retryAt).toBeNull();
  });

  it("stops re-dispatching a stall whose wake is refused by a setting that cannot change", async () => {
    const f = await fixture();
    const { calls, enqueueWakeup } = wakeRecorder();
    // An isolated worktree without a project is a setting on the waiter. The
    // sweep cannot fix it and the next wake meets it again, so retrying forever
    // only repeats the refusal, and that path posts a comment each time.
    const skipAsMisconfigured = async (minutesAgo: number) => {
      const at = new Date(Date.now() - minutesAgo * 60_000);
      await db.update(agentWakeupRequests)
        .set({ status: "skipped", reason: "workspace_worktree_requires_project", requestedAt: at })
        .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "queued")));
      await db.update(agentWakeupRequests).set({ requestedAt: at })
        .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "skipped")));
    };
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    await skipAsMisconfigured(11);
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    await skipAsMisconfigured(11);
    await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(3);
    // Third refusal spends the budget, and it stays spent.
    await skipAsMisconfigured(11);
    const spent = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(3);
    expect(spent.retryAt).toBeNull();
    await skipAsMisconfigured(24 * 60);
    const muchLater = await wakeWaitersOfStalledIssues(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(3);
    expect(muchLater.retryAt).toBeNull();
  });
});
