import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { getServerAdapter } from "../adapters/index.js";
import { setStartupRecoveryPhase } from "../startup-recovery-state.js";
import { getExecutionBlocker, getExecutionOwnershipBlocker } from "../services/execution-blocker.js";
import { executionProjectionForRun } from "../services/execution-projection.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import {
  legacyExecutionNeedsReconciliation,
  legacyExecutionNeedsReconciliationWithEvidence,
  terminalizeLegacyExecution,
} from "../services/legacy-execution-recovery.js";
import {
  legacyAdapterNotEnteredPredicate,
  undispatchedExecutionRecovery,
} from "../services/pre-dispatch-execution-evidence.js";
import { recoveryRunResultColumn } from "../services/recovery/run-result-read.js";
import { recoveryService } from "../services/recovery/service.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("pre-dispatch legacy cancellation recovery", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let recovery: ReturnType<typeof recoveryService>;
  const adapter = getServerAdapter("process");
  const originalExecute = adapter.execute;
  const invoked: string[] = [];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("pre-dispatch-cancel-");
    db = createDb(database.connectionString);
    adapter.execute = async ({ runId }) => {
      invoked.push(runId);
      return { exitCode: 0, signal: null, timedOut: false };
    };
    heartbeat = heartbeatService(db);
    recovery = recoveryService(db, { enqueueWakeup: heartbeat.wakeup });
    setStartupRecoveryPhase("ready");
    await db.insert(authUsers).values({
      id: "fixture-board",
      name: "Fixture board member",
      email: "fixture-pre-dispatch@example.invalid",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }, 90_000);

  afterAll(async () => {
    try {
      await heartbeat?.drainActiveRunExecutions();
    } finally {
      adapter.execute = originalExecute;
      await db?.$client.end();
      await database?.cleanup();
    }
  });

  async function findRun(id: string) {
    return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0];
  }

  async function findIssue(id: string) {
    return (await db.select().from(issues).where(eq(issues.id, id)))[0];
  }

  async function seedFixture(
    prefix: string,
    status: string,
    extra: Partial<typeof issues.$inferInsert> = {},
  ) {
    const [company] = await db
      .insert(companies)
      .values({ name: prefix, issuePrefix: prefix })
      .returning();
    const companyId = company!.id;
    await db.insert(companyMemberships).values({
      companyId,
      principalId: "fixture-board",
      principalType: "user",
      membershipRole: "owner",
      status: "active",
    });
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Fixture agent",
        adapterType: "process",
        status: "idle",
        runtimeConfig: { heartbeat: { wakeOnDemand: true } },
        adapterConfig: { command: "false" },
      })
      .returning();
    const agentId = agent!.id;
    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Fixture task",
        status,
        assigneeAgentId: agentId,
        ...extra,
      })
      .returning();
    return { companyId, agentId, issueId: issue!.id };
  }

  async function waitFinished(id: string) {
    for (let i = 0; i < 300; i++) {
      const run = await findRun(id);
      if (run?.finishedAt && ["cancelled", "failed", "succeeded", "interrupted"].includes(run.status)) {
        await heartbeat.drainActiveRunExecutions();
        return findRun(id);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const run = await findRun(id);
    throw new Error(`Run did not finish: ${run?.status} (${run?.errorCode ?? "no error code"})`);
  }

  it("records undispatched proof when disposition repair is suppressed before dispatch and allows the next wake", async () => {
    const f = await seedFixture("PRECANCEL", "in_review");
    const [source] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.companyId,
        agentId: f.agentId,
        runtimeMode: "legacy",
        status: "succeeded",
        finishedAt: new Date(Date.now() - 1000),
        contextSnapshot: { issueId: f.issueId },
      })
      .returning();
    const [repair] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.companyId,
        agentId: f.agentId,
        runtimeMode: "legacy",
        status: "queued",
        contextSnapshot: {
          issueId: f.issueId,
          dispositionRepairSourceRunId: source!.id,
          legacyDispositionEpisode: { id: source!.id, attempt: 1, maxAttempts: 2 },
        },
      })
      .returning();

    expect(await recovery.legacyRepairDispatchBlock(repair!.id)).toBe("recorded_disposition");
    await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
    const rejected = await waitFinished(repair!.id);

    expect(rejected?.errorCode).toBe("legacy_disposition_repair_suppressed");
    expect(rejected?.resultJson?.executionRecovery).toEqual(undispatchedExecutionRecovery);
    expect(invoked).not.toContain(repair!.id);
    expect((await findIssue(f.issueId))?.executionRunId).toBeNull();

    const leases = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.heartbeatRunId, repair!.id));
    expect(leases.every((lease) => lease.releasedAt && !["active", "pending_cleanup"].includes(lease.status))).toBe(true);

    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    const [projected] = await db
      .select({ resultJson: recoveryRunResultColumn })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, repair!.id));
    expect(projected?.resultJson?.executionRecovery).toEqual(undispatchedExecutionRecovery);
    expect((await executionProjectionForRun(db, f.companyId, repair!.id))?.label).toBe("Cancelled before dispatch");

    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    const next = await heartbeat.wakeup(f.agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_assigned",
      payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId },
    });
    expect(next).toBeTruthy();
    const completed = await waitFinished(next!.id);
    expect(completed?.status).toBe("succeeded");
    expect(invoked).toContain(next!.id);
  }, 30_000);

  it("holds execution and checkout locks while an undispatched cancellation is still releasing its workspace, then resumes after cleanup", async () => {
    const f = await seedFixture("SETTLING", "in_progress", { monitorNextCheckAt: new Date() });
    const [stopped] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.companyId,
        agentId: f.agentId,
        status: "cancelled",
        runtimeMode: "legacy",
        finishedAt: new Date(),
        resultJson: { executionRecovery: undispatchedExecutionRecovery },
        contextSnapshot: { issueId: f.issueId },
      })
      .returning();
    await db
      .update(issues)
      .set({ executionRunId: stopped!.id, checkoutRunId: stopped!.id })
      .where(eq(issues.id, f.issueId));
    const [lease] = await db
      .insert(environmentLeases)
      .values({
        companyId: f.companyId,
        issueId: f.issueId,
        heartbeatRunId: stopped!.id,
        provider: "local",
        status: "active",
      })
      .returning();

    expect((await recovery.sweepStaleIssueLocks({ companyId: f.companyId })).cleared).toBe(0);
    expect((await findIssue(f.issueId))?.executionRunId).toBe(stopped!.id);
    await expect(
      issueService(db).checkout(
        f.issueId,
        f.agentId,
        ["in_progress"],
        "00000000-0000-4000-8000-000000000001",
      ),
    ).rejects.toThrow(/checkout conflict/i);
    expect((await findIssue(f.issueId))?.checkoutRunId).toBe(stopped!.id);

    expect(await getExecutionOwnershipBlocker(db, f.companyId, f.issueId)).toMatchObject({
      runId: stopped!.id,
      cause: "execution_owner_active",
    });
    expect(await executionProjectionForRun(db, f.companyId, stopped!.id)).toMatchObject({
      phase: "finishing",
      label: "Releasing workspace",
    });
    expect(
      await heartbeat.triggerIssueMonitor(f.issueId, { actorType: "user", actorId: "fixture-board" }),
    ).toEqual({ outcome: "skipped", reason: "previous_run_settling" });
    expect(
      (await heartbeat.retryScheduledRetryNow({
        issueId: f.issueId,
        actor: { actorType: "user", actorId: "fixture-board" },
      })).outcome,
    ).toBe("waiting");

    await db
      .update(environmentLeases)
      .set({ status: "released", releasedAt: new Date() })
      .where(eq(environmentLeases.id, lease!.id));

    expect((await recovery.sweepStaleIssueLocks({ companyId: f.companyId })).cleared).toBe(1);
    expect((await findIssue(f.issueId))?.checkoutRunId).toBeNull();
    expect(
      await heartbeat.triggerIssueMonitor(f.issueId, { actorType: "user", actorId: "fixture-board" }),
    ).toEqual({ outcome: "triggered" });
    await heartbeat.drainActiveRunExecutions();
  }, 30_000);

  it("rejects undispatched proof and preserves reconciliation when a durable dispatch handoff already occurred", async () => {
    const f = await seedFixture("UNKNOWN", "in_progress", { monitorNextCheckAt: new Date() });
    const [dispatched] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.companyId,
        agentId: f.agentId,
        status: "running",
        runtimeMode: "legacy",
        startedAt: new Date(),
        usageJson: { budgetDispatch: { handedOffAt: new Date().toISOString() } },
        contextSnapshot: { issueId: f.issueId },
      })
      .returning();
    await db
      .update(issues)
      .set({ executionRunId: dispatched!.id, checkoutRunId: dispatched!.id })
      .where(eq(issues.id, f.issueId));

    const blocked = await terminalizeLegacyExecution({
      db,
      run: dispatched!,
      status: "cancelled",
      patch: { finishedAt: new Date(), resultJson: { executionRecovery: undispatchedExecutionRecovery } },
      writeConditions: [legacyAdapterNotEnteredPredicate()],
      reconcileIfNeeded: true,
    });
    expect(blocked).toBeNull();

    const unknown = await terminalizeLegacyExecution({
      db,
      run: dispatched!,
      status: "cancelled",
      patch: { finishedAt: new Date() },
      reconcileIfNeeded: true,
    });
    expect(unknown).toBeTruthy();
    expect(legacyExecutionNeedsReconciliation(unknown!)).toBe(true);
    expect((await recovery.sweepStaleIssueLocks({ companyId: f.companyId })).cleared).toBe(0);
    expect((await getExecutionBlocker(db, f.companyId, f.issueId))?.cause).toBe(
      "legacy_execution_requires_reconciliation",
    );
    expect((await executionProjectionForRun(db, f.companyId, dispatched!.id))?.phase).toBe(
      "recovery_needed",
    );
    expect(
      await heartbeat.triggerIssueMonitor(f.issueId, { actorType: "user", actorId: "fixture-board" }),
    ).toEqual({ outcome: "skipped", reason: "execution_reconciliation_required" });
    expect(
      (await heartbeat.retryScheduledRetryNow({
        issueId: f.issueId,
        actor: { actorType: "user", actorId: "fixture-board" },
      })).outcome,
    ).toBe("gate_suppressed");
    expect(
      await db
        .select()
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, f.companyId),
            eq(issueRecoveryActions.sourceIssueId, f.issueId),
          ),
        ),
    ).toHaveLength(1);

    // Conflicting execution evidence in DB must override any undispatched receipt.
    const [conflicting] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.companyId,
        agentId: f.agentId,
        status: "cancelled",
        runtimeMode: "legacy",
        finishedAt: new Date(),
        resultJson: { executionRecovery: undispatchedExecutionRecovery },
        contextSnapshot: { issueId: f.issueId },
      })
      .returning();
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, conflicting!)).toBe(false);
    await db.insert(heartbeatRunEvents).values({
      companyId: f.companyId,
      runId: conflicting!.id,
      agentId: f.agentId,
      seq: 1,
      eventType: "adapter.invoke",
    });
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, conflicting!)).toBe(true);
  }, 30_000);
});
