import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";

describe("tool mutations beside writes that reference the same run", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("tool-mutation-locks-");
    db = createDb(temporary.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Locks", issuePrefix: `L${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", status: "running", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Provisional", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", runtimeMode: "native",
      nativeIssueId: issueId, issueId, contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    return { companyId, agentId, issueId, runId, authority: new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId }) };
  }

  it("sets the title without a deadlock against a transaction that references the agent and then the run", async () => {
    const f = await fixture();
    let referenced!: () => void;
    const agentReferenced = new Promise<void>(resolve => { referenced = resolve; });
    let titled!: () => void;
    const titleSettled = new Promise<void>(resolve => { titled = resolve; });
    const writer = db.transaction(async tx => {
      await tx.insert(activityLog).values({ companyId: f.companyId, actorType: "system", actorId: "test", action: "test.agent",
        entityType: "agent", entityId: f.agentId, agentId: f.agentId });
      referenced();
      await Promise.race([titleSettled, (async () => {
        for (;;) {
          const [blocked] = await db.execute<{ blocked: boolean }>(sql`select exists (select 1 from pg_stat_activity
            where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0) as blocked`);
          if (blocked?.blocked) return;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      })()]);
      await tx.insert(activityLog).values({ companyId: f.companyId, actorType: "system", actorId: "test", action: "test.run",
        entityType: "heartbeat_run", entityId: f.runId, agentId: f.agentId, runId: f.runId });
    });
    await Promise.race([agentReferenced, writer]);
    const title = f.authority.execute({ tool: "set_task_title", callId: "title",
      arguments: { title: "Settled title", idempotencyKey: "title" } }).finally(titled);
    const [written, saved] = await Promise.allSettled([writer, title]);
    expect(written).toMatchObject({ status: "fulfilled" });
    expect(saved).toMatchObject({ status: "fulfilled" });
    expect(await db.select({ title: issues.title }).from(issues).where(eq(issues.id, f.issueId))).toEqual([{ title: "Settled title" }]);
  }, 60_000);

  it("still refuses the title when the run ends before the locks are taken", async () => {
    const f = await fixture();
    let ended!: () => void;
    const runEnded = new Promise<void>(resolve => { ended = resolve; });
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const finisher = db.transaction(async tx => {
      await tx.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.runId));
      ended();
      await released;
    });
    await runEnded;
    const title = f.authority.execute({ tool: "set_task_title", callId: "late", arguments: { title: "Too late", idempotencyKey: "late" } })
      .then(() => "saved", () => "refused");
    await new Promise(resolve => setTimeout(resolve, 200));
    release();
    await finisher;
    expect(await title).toBe("refused");
    expect(await db.select({ title: issues.title }).from(issues).where(eq(issues.id, f.issueId))).toEqual([{ title: "Provisional" }]);
  }, 60_000);
});
