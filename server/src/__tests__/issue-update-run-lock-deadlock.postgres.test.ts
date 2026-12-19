import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, companyMemberships, createDb, heartbeatRuns, issues, projects, projectWorkspaces } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.ts";
import type { ActivityPublication } from "../services/activity-log.js";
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

  // Raised by the server, so the error has the same shape as a real deadlock.
  const raiseDeadlock = sql`do $$ begin raise exception 'deadlock detected' using errcode = '40P01'; end $$`;

  it("starts a retried attempt from the request's own patch and queues", async () => {
    const { agentId, runId, issueId } = await seed();
    const svc = issueService(db);
    const publications: ActivityPublication[] = [];
    const postCommitActions: unknown[] = [];
    const failedSentinel = { failedAttempt: true };
    let attempts = 0;

    const updated = await svc.update(issueId, {
      title: "After",
      actorAgentId: agentId,
      actorRunId: runId,
      beforeLockedUpdate: async (tx, _lockedIssue, lockedPatch) => {
        attempts += 1;
        if (attempts > 1) return;
        // Work done by the attempt that PostgreSQL then aborts.
        lockedPatch.priority = "critical";
        publications.push(failedSentinel as unknown as ActivityPublication);
        postCommitActions.push(failedSentinel);
        await tx.execute(raiseDeadlock);
      },
    }, db, publications, postCommitActions as never);

    expect(attempts).toBe(2);
    expect(updated).toMatchObject({ id: issueId, title: "After", priority: "medium" });
    expect(publications).not.toContain(failedSentinel);
    expect(postCommitActions).not.toContain(failedSentinel);
    const [stored] = await db.select({ title: issues.title, priority: issues.priority })
      .from(issues).where(eq(issues.id, issueId));
    expect(stored).toEqual({ title: "After", priority: "medium" });
  }, 30_000);

  it("queues only the committed attempt's work when the deadlock aborts the commit", async () => {
    const baseline = await seed();
    const faulted = await seed();
    const svc = issueService(db);
    // A person completing the task queues an inbox-archive publication.
    const change = { title: "After", status: "done" as const, actorUserId: "completing-user" };

    const baselinePublications: ActivityPublication[] = [];
    const baselineActions: unknown[] = [];
    await svc.update(baseline.issueId, change,
      db, baselinePublications, baselineActions as never);
    expect(baselinePublications.length).toBeGreaterThan(0);

    // A deferred trigger aborts the first COMMIT, after the whole update body
    // has run and queued its publications and post-commit actions.
    const suffix = faulted.issueId.replace(/-/g, "");
    await db.execute(sql.raw(`
      create sequence deadlock_once_${suffix};
      create function deadlock_once_${suffix}() returns trigger language plpgsql as $f$
      begin
        if new.id = '${faulted.issueId}' and nextval('deadlock_once_${suffix}') = 1 then
          raise exception 'deadlock detected' using errcode = '40P01';
        end if;
        return null;
      end $f$;
      create constraint trigger deadlock_once_${suffix} after update on issues
        deferrable initially deferred for each row execute function deadlock_once_${suffix}();`));
    try {
      const publications: ActivityPublication[] = [];
      const postCommitActions: unknown[] = [];
      const updated = await svc.update(faulted.issueId, change,
        db, publications, postCommitActions as never);

      const [attempts] = await db.execute<{ value: string }>(sql.raw(`select last_value::text as value from deadlock_once_${suffix}`));
      expect(Number(attempts?.value)).toBe(2);
      expect(updated).toMatchObject({ id: faulted.issueId, title: "After", status: "done" });
      expect(publications.map((publication) => publication.payload.action))
        .toEqual(baselinePublications.map((publication) => publication.payload.action));
      expect(postCommitActions).toHaveLength(baselineActions.length);
    } finally {
      await db.execute(sql.raw(`
        drop trigger deadlock_once_${suffix} on issues;
        drop function deadlock_once_${suffix}();
        drop sequence deadlock_once_${suffix};`));
    }
  }, 30_000);

  it("does not self-deadlock a small DB pool when concurrent create and update calls run inside outer transactions", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Tight Pool Co",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Pool Worker",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Tight Pool Project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary Workspace",
      sourceType: "local_path",
      cwd: "/tmp/tight-pool-workspace",
      isPrimary: true,
    });

    // Pool of 2 connections with 6 concurrent outer transactions: any helper
    // inside create() or update() that queries the root `tightDb` instead of
    // threading `tx` (including workspace validation) exhausts the 2-connection
    // pool and self-deadlocks.
    const tightDb = createDb(temporary.connectionString, { maxConnections: 2 });
    const svc = issueService(tightDb);
    try {
      const created = await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          tightDb.transaction((tx) =>
            svc.create(
              companyId,
              {
                title: `Concurrent issue ${index}`,
                status: "backlog",
                priority: "medium",
                projectId,
                projectWorkspaceId,
                assigneeAgentId: index % 2 === 0 ? agentId : null,
                assigneeUserId: index % 2 === 1 ? userId : null,
              },
              tx,
            ),
          ),
        ),
      );
      expect(created).toHaveLength(6);

      const updated = await Promise.all(
        created.map((issue, index) =>
          tightDb.transaction((tx) =>
            svc.update(
              issue.id,
              {
                title: `Updated issue ${index}`,
                projectWorkspaceId,
                assigneeAgentId: index % 2 === 1 ? agentId : null,
                assigneeUserId: index % 2 === 0 ? userId : null,
              },
              tx,
            ),
          ),
        ),
      );
      expect(updated.every((row) => row !== null)).toBe(true);
    } finally {
      await tightDb.$client.end({ timeout: 1 }).catch(() => {});
    }
  }, 15_000);
});
