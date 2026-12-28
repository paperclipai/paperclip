import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { automaticRunBrake } from "./automatic-run-brake.js";
import { automaticRetryWakeSource, reserveAutomaticRunCreation, reserveAutomaticRunStart } from "./automatic-retry-admission.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("fork durable retry admission", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("fork-outage-admission-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  it("shares the two-failure brake across creation and start, and resumes only after the current bound probe succeeds", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Outage fixture", issuePrefix: `O${companyId.slice(0, 7)}` });
    await db.insert(agents).values([agentId, otherAgentId].map(id => ({
      id, companyId, name: id, role: "engineer", adapterType: "codex_local", status: "idle",
    })));
    vi.spyOn(automaticRunBrake, "isPersonWork").mockResolvedValue(false);
    vi.spyOn(automaticRunBrake, "isPersonOrigin").mockResolvedValue(false);
    vi.spyOn(automaticRunBrake, "reserveCreation").mockResolvedValue({ heldUntil: null, release: async () => {} });
    vi.spyOn(automaticRunBrake, "reserveStart").mockResolvedValue({ held: false, release: async () => {} });
    const parent = randomUUID(), first = randomUUID(), second = randomUUID();
    await db.insert(heartbeatRuns).values({ id: parent, companyId, agentId, status: "failed" });
    await db.insert(heartbeatRuns).values({ id: first, companyId, agentId, status: "failed",
      errorCode: "workspace_discovery_unreachable", finishedAt: new Date(Date.now() - 20_000),
      contextSnapshot: { wakeReason: "transient_failure_retry" }, retryOfRunId: parent });
    const beforeTwo = await reserveAutomaticRunCreation(db, companyId,
      { issueId: randomUUID(), sourceRunId: first }, agentId, randomUUID());
    expect(beforeTwo.heldUntil).toBeNull();
    expect(beforeTwo.requiresBinding).toBe(false);
    await beforeTwo.release();
    await db.insert(heartbeatRuns).values({ id: second, companyId, agentId, status: "failed",
      errorCode: "workspace_discovery_unreachable", finishedAt: new Date(Date.now() - 10_000),
      contextSnapshot: { wakeReason: "issue_recovery_action_restored" }, retryOfRunId: first });
    const probe = { id: randomUUID(), companyId, agentId, retryOfRunId: second,
      contextSnapshot: { wakeReason: "issue_recovery_action_restored" } };
    await db.insert(heartbeatRuns).values({ ...probe, status: "queued" });
    const creation = await reserveAutomaticRunCreation(db, companyId,
      { issueId: randomUUID(), sourceRunId: second }, agentId, randomUUID());
    expect(creation.requiresBinding).toBe(true);
    await db.transaction(tx => creation.bindRun!(probe.id, tx as unknown as typeof db));
    const held = await reserveAutomaticRunCreation(db, companyId,
      { issueId: randomUUID(), sourceRunId: second }, agentId, randomUUID());
    expect(held.heldUntil).toBeInstanceOf(Date);
    expect((await reserveAutomaticRunStart(db, probe)).held).toBe(false);
    const another = { ...probe, id: randomUUID() };
    expect((await reserveAutomaticRunStart(db, another)).held).toBe(true);
    expect((await reserveAutomaticRunStart(db, { ...another, agentId: otherAgentId })).held).toBe(false);
    await db.insert(heartbeatRuns).values({ companyId, agentId: otherAgentId, status: "succeeded", finishedAt: new Date() });
    expect((await reserveAutomaticRunStart(db, another)).held).toBe(true);
    // A different run of the same agent must not settle the outstanding probe.
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", finishedAt: new Date() });
    expect((await reserveAutomaticRunStart(db, another)).held).toBe(true);
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, probe.id));
    expect((await reserveAutomaticRunStart(db, another)).held).toBe(true);
    // Replace the expired cancelled probe, then deliver its stale success.
    await db.execute(sql`update scoped_outage_brakes set lease_until=clock_timestamp()-interval '1 second'
      where company_id=${companyId} and agent_id=${agentId}`);
    const replacement = { ...probe, id: randomUUID() };
    await db.insert(heartbeatRuns).values({ ...replacement, status: "queued" });
    expect((await reserveAutomaticRunStart(db, replacement)).held).toBe(false);
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, probe.id));
    expect((await reserveAutomaticRunStart(db, another)).held).toBe(true);
    const [owned] = [...await db.execute<{ bound_run_id: string; opened: boolean }>(sql`
      select bound_run_id, opened from scoped_outage_brakes where company_id=${companyId} and agent_id=${agentId}`)];
    expect(owned).toEqual({ bound_run_id: replacement.id, opened: true });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, replacement.id));
    expect((await reserveAutomaticRunStart(db, another)).held).toBe(false);
    expect(await automaticRetryWakeSource(db).due({ companyId })).toHaveLength(1);
    const due = await automaticRetryWakeSource(db).due({ companyId });
    await automaticRetryWakeSource(db).acknowledge(due);
    expect(await automaticRetryWakeSource(db).next({ companyId })).toBeNull();
    expect((await reserveAutomaticRunStart(db, another)).held).toBe(false);
    expect(await automaticRetryWakeSource(db).next({ companyId })).toBeNull();
  });

  it("leaves the wake pending if its microsecond deadline changes before acknowledgement", async () => {
    const companyId = randomUUID();
    await db.execute(sql`insert into scoped_outage_brakes(company_id, agent_id, opened, wake_at)
      values (${companyId}, 'fixture', false, '2026-01-01T00:00:00.123456Z')`);
    const source = automaticRetryWakeSource(db);
    const rows = await source.due({ companyId });
    expect(rows).toHaveLength(1);
    await db.execute(sql`update scoped_outage_brakes set wake_at='2026-01-01T00:00:00.123789Z'
      where company_id=${companyId}`);
    await source.acknowledge(rows);
    expect(await source.due({ companyId })).toHaveLength(1);
    await source.acknowledge(await source.due({ companyId }));
    expect(await source.next({ companyId })).toBeNull();
  });
});
