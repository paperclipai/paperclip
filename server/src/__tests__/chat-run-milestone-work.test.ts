import { createChatMilestoneFixtures } from "./helpers/chat-milestone-fixtures.js";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { companies, agents, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_MILESTONE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("company deletion and chat run claims", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let fixtures: ReturnType<typeof createChatMilestoneFixtures>;
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  let f: Fixture;

  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("chat-milestones-");
    db = createDb(external ?? temporary!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    fixtures = createChatMilestoneFixtures(db);
  }, 60_000);
  const fixture = (companyId?: string) => fixtures.create(companyId);
  beforeEach(async () => { f = await fixture(); });
  afterEach(async () => { await fixtures.cleanup(); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });
  async function queue() {
    const dependencies = createHeartbeatQueueTestDependencies(db);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    dependencies.getAgent.mockResolvedValue(agent);
    dependencies.instanceSettings.getExperimental.mockImplementation(() => instanceSettingsService(db).getExperimental());
    return { service: createHeartbeatQueue(db, dependencies), dependencies };
  }
  it("waits for the company before locking the issue during an automatic claim", async () => {
    const [before] = await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId: f.companyId, agentId: f.agentId, responsibleUserId: f.userId,
      status: "queued", runtimeMode: "legacy", invocationSource: "automation",
      contextSnapshot: { issueId: f.issueId, source: "chat:slack", endpointId: f.endpointId, wakeCommentId: f.commentId },
    }).returning();
    const { service } = await queue();
    let release!: () => void;
    let locked!: (pid: number) => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<number>(resolve => { locked = resolve; });
    const holder = db.transaction(async tx => {
      await tx.select().from(companies).where(eq(companies.id, f.companyId)).for("no key update");
      const [row] = await tx.execute(sql`select pg_backend_pid() as pid`);
      locked(Number(row.pid));
      await gate;
      await tx.select().from(issues).where(eq(issues.id, f.issueId)).for("update", { noWait: true });
    });
    const pid = await ready;
    const claim = service.withChatControlRecoveryGate(before, "claim", async () => null);
    try {
      await vi.waitFor(async () => {
        const [row] = await db.execute(sql`select count(*)::int as count from pg_stat_activity
          where ${pid} = any(pg_blocking_pids(pid))`);
        expect(Number(row.count)).toBeGreaterThan(0);
      }, { timeout: 5_000, interval: 10 });
      release();
      await expect(holder).resolves.toBeUndefined();
      await expect(claim).resolves.toBeNull();
    } finally {
      release();
      await Promise.allSettled([holder, claim]);
    }
  });
});
