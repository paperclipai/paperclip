import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb } from "@paperclipai/db";
import { promoteDeferredWorkIntents } from "../services/work-intent-outbox.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_WORK_INTENT_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("deferred promotion after a concurrent refusal commits", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("work-intent-snapshot-");
    db = createDb(external ?? temporary!.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it.each(["read committed", "repeatable read"] as const)(
    "does not abort the release transaction at %s",
    async isolationLevel => {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Snapshot promotion",
        issuePrefix: `I${companyId.slice(0, 6)}`,
      });
      await db.insert(agents).values({ id: agentId, companyId, name: "Intent agent" });
      try {
        const recent = new Date();
        const [changed, free] = await db.insert(agentWakeupRequests).values([0, 1].map(() => ({
          companyId,
          agentId,
          source: "automation",
          status: "deferred_issue_execution",
          updatedAt: recent,
          payload: { issueId, executionWait: { reason: "budget.blocked" } },
        }))).returning();

        const promotion = db.transaction(async tx => {
          await tx.execute(sql`set local lock_timeout = '2s'`);
          const snapshot = await tx.select({ updatedAt: agentWakeupRequests.updatedAt })
            .from(agentWakeupRequests)
            .where(eq(agentWakeupRequests.id, changed.id));
          expect(snapshot[0].updatedAt).toEqual(recent);

          await db.transaction(async writer => {
            await writer.update(agentWakeupRequests).set({
              updatedAt: new Date(recent.getTime() + 1_000),
              payload: { issueId, executionWait: { reason: "company.inactive" } },
            }).where(eq(agentWakeupRequests.id, changed.id));
          });

          await promoteDeferredWorkIntents(tx, { companyId, issueId, trigger: "lock_released" });
          const [usable] = await tx.execute<{ usable: number }>(sql`select 1 as usable`);
          expect(usable.usable).toBe(1);
        }, { isolationLevel });

        await expect(promotion).resolves.toBeUndefined();
        const [promoted] = await db.select({
          due: sql<boolean>`${agentWakeupRequests.updatedAt} <= now() - interval '30 seconds'`,
        }).from(agentWakeupRequests).where(eq(agentWakeupRequests.id, free.id));
        expect(promoted.due).toBe(true);

        await db.transaction(tx => promoteDeferredWorkIntents(tx, {
          companyId, issueId, trigger: "lock_released",
        }));
        const [retried] = await db.select({
          due: sql<boolean>`${agentWakeupRequests.updatedAt} <= now() - interval '30 seconds'`,
        }).from(agentWakeupRequests).where(eq(agentWakeupRequests.id, changed.id));
        expect(retried.due).toBe(true);
      } finally {
        await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
        await db.delete(agents).where(eq(agents.id, agentId));
        await db.delete(companies).where(eq(companies.id, companyId));
      }
    },
  );
});
