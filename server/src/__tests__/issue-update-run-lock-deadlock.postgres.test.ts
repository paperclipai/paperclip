import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.ts";
import { postgresErrorCode } from "../services/transient-lock-contention.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("issueService.update run-lock deadlock", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("issue-update-run-lock-deadlock-");
    db = createDb(temporary.connectionString);
  }, 90_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Deadlock Co",
      issuePrefix: `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      startedAt: new Date(),
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Before",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionLockedAt: new Date(),
      executionAgentNameKey: "worker",
    });
    return { agentId, runId, issueId };
  }

  async function waitForRunShareLockWait() {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const rows = await db.execute<{ waiting: number }>(sql`
        select count(*)::int as waiting from pg_stat_activity
        where wait_event_type = 'Lock' and query like '%from "heartbeat_runs"%for share%'`);
      if (Number(rows[0]?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("the issue update never waited on the run row");
  }

  it("retries an agent update that PostgreSQL chose as the deadlock victim against a run-side writer", async () => {
    const { agentId, runId, issueId } = await seed();
    const svc = issueService(db);

    let signalRunLocked!: () => void;
    const runLocked = new Promise<void>((resolve) => { signalRunLocked = resolve; });
    let releaseRunSide!: () => void;
    const runSideMayLockIssue = new Promise<void>((resolve) => { releaseRunSide = resolve; });

    // A run-side writer (for example a run event or usage receipt) holds the
    // run row and then needs the task row. The long deadlock timeout makes the
    // issue update detect the cycle first, as the staging event did.
    const runSide = db.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '10s'`);
      await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId)).for("no key update");
      signalRunLocked();
      await runSideMayLockIssue;
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
    });

    await runLocked;
    const update = svc.update(issueId, { title: "After", actorAgentId: agentId, actorRunId: runId })
      .then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
    await waitForRunShareLockWait();
    releaseRunSide();

    await runSide;
    const outcome = await update;
    if (!outcome.ok) {
      throw new Error(`issue update failed with ${postgresErrorCode(outcome.error) ?? "no SQLSTATE"}: ${String(outcome.error)}`);
    }
    expect(outcome.value).toMatchObject({ id: issueId, title: "After" });
    const [stored] = await db.select({ title: issues.title }).from(issues).where(eq(issues.id, issueId));
    expect(stored?.title).toBe("After");
  }, 30_000);
});
