import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb } from "@paperclipai/db";
import { promoteDeferredWorkIntents, WORK_INTENT_HOLD_TRIGGERS } from "../services/work-intent-outbox.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_WORK_INTENT_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("deferred work-intent promotion", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("work-intents-");
    db = createDb(external ?? temporary!.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it.each(WORK_INTENT_HOLD_TRIGGERS)("skips held intents and later promotes them for %s", async trigger => {
    const companyId = randomUUID(), otherCompanyId = randomUUID(), issueId = randomUUID();
    const agentId = randomUUID(), otherAgentId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Intent promotion", issuePrefix: `I${companyId.slice(0, 6)}` },
      { id: otherCompanyId, name: "Other promotion", issuePrefix: `I${otherCompanyId.slice(0, 6)}` },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Intent agent" },
      { id: otherAgentId, companyId: otherCompanyId, name: "Other agent" },
    ]);
    const recent = new Date(), old = new Date(recent.getTime() - 60_000);
    const base = { companyId, agentId, source: "automation", status: "deferred_issue_execution",
      updatedAt: recent, payload: { issueId, executionWait: { reason: "budget.blocked" } } };
    const [held, free, noWait, queued, alreadyDue, otherIssue, otherCompany] = await db.insert(agentWakeupRequests).values([
      base, base, { ...base, payload: { issueId } }, { ...base, status: "queued" },
      { ...base, updatedAt: old }, { ...base, payload: { ...base.payload, issueId: randomUUID() } },
      { ...base, companyId: otherCompanyId, agentId: otherAgentId },
    ]).returning();
    const input = { companyId, trigger, runId: randomUUID(), ...(trigger === "lock_released" ? { issueId } : {}) };
    const read = async (id: string) => (await db.select({ updatedAt: agentWakeupRequests.updatedAt,
      status: agentWakeupRequests.status,
      due: sql<boolean>`${agentWakeupRequests.updatedAt} <= now() - interval '30 seconds'`,
    }).from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, id)))[0]!;
    let releaseHolder!: () => void;
    const release = new Promise<void>(resolve => { releaseHolder = resolve; });
    let holderLocked!: () => void;
    const locked = new Promise<void>(resolve => { holderLocked = resolve; });
    const holder = db.transaction(async tx => {
      await tx.update(agentWakeupRequests).set({ updatedAt: recent }).where(eq(agentWakeupRequests.id, held.id));
      holderLocked();
      await release;
    });
    void holder.catch(() => undefined);
    try {
      await locked;
      await db.transaction(async tx => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await promoteDeferredWorkIntents(tx, input);
      });
      expect((await read(free.id)).due).toBe(true);
      expect((await read(held.id)).updatedAt).toEqual(recent);
      expect((await read(noWait.id)).updatedAt).toEqual(recent);
      expect((await read(queued.id)).updatedAt).toEqual(recent);
      expect((await read(alreadyDue.id)).updatedAt).toEqual(old);
      expect((await read(otherCompany.id)).updatedAt).toEqual(recent);
      if (trigger === "lock_released") expect((await read(otherIssue.id)).updatedAt).toEqual(recent);
      else expect((await read(otherIssue.id)).due).toBe(true);
      releaseHolder();
      await holder;
      await db.transaction(tx => promoteDeferredWorkIntents(tx, input));
      expect((await read(held.id)).due).toBe(true);
      expect((await read(held.id)).status).toBe("deferred_issue_execution");
    } finally {
      releaseHolder();
      await holder;
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, otherCompanyId));
      await db.delete(agents).where(eq(agents.id, agentId));
      await db.delete(agents).where(eq(agents.id, otherAgentId));
      await db.delete(companies).where(eq(companies.id, companyId));
      await db.delete(companies).where(eq(companies.id, otherCompanyId));
    }
  });
});
