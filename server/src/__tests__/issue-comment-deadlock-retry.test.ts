import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueComments, issues, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("issue comment deadlock retry", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("issue-comment-deadlock-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  it("retries a run-authored comment whose transaction loses a deadlock instead of failing the write", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Deadlock", issuePrefix: `D${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", adapterType: "process", status: "running", permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Target", status: "in_progress" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running",
      invocationSource: "assignment", triggerDetail: "system", contextSnapshot: {} });

    // The competitor locks the referenced run row first, then asks for the
    // issue row that addComment already holds. addComment's comment insert
    // needs a foreign-key share lock on the run row, so Postgres aborts one
    // side with 40P01. The competitor's longer deadlock_timeout makes
    // addComment the deterministic loser, as in PAPERCLIP-BACKEND-AV.
    let runLocked!: () => void, commentBlocked!: () => void;
    const runLock = new Promise<void>(resolve => { runLocked = resolve; });
    const blocked = new Promise<void>(resolve => { commentBlocked = resolve; });
    const competitor = db.transaction(async tx => {
      await tx.execute(sql`set local deadlock_timeout = '30s'`);
      await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).for("update");
      runLocked();
      await blocked;
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
    });
    await runLock;

    const comment = issueService(db).addComment(issueId, "Run result", { agentId, runId });
    const settled = comment.then(() => null, (error: unknown) => error);
    await vi.waitFor(async () => {
      const [waiting] = await db.execute<{ count: number }>(sql`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
          and query ilike 'insert into "issue_comments"%'`);
      expect(waiting?.count).toBe(1);
    }, { timeout: 10_000, interval: 25 });
    commentBlocked();
    await competitor;

    expect(await settled).toBeNull();
    const saved = await comment;
    expect(saved).toMatchObject({ issueId, authorAgentId: agentId, createdByRunId: runId, body: "Run result" });
    const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(rows.map(row => row.id)).toEqual([saved.id]);
  }, 30_000);
});
