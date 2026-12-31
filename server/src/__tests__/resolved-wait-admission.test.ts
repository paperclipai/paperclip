import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRelations, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { hasResolvedWaitReceipt, readResolvedWait, verifyResolvedWaitRun } from "../services/resolved-wait-admission.js";

describe("resolved wait durable admission", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string, agentId: string, issueId: string, blockerId: string;
  beforeAll(async () => { temp = await startEmbeddedPostgresTestDatabase("resolved-wait-"); db = createDb(temp.connectionString); }, 30000);
  afterAll(async () => { await temp?.cleanup(); });
  beforeEach(async () => {
    await db.execute(sql`truncate table ${companies} cascade`);
    companyId = randomUUID(); agentId = randomUUID(); issueId = randomUUID(); blockerId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Isolated wait test", issuePrefix: `T${companyId.slice(0,8)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Test owner", role: "engineer", status: "active", adapterType: "codex_local" });
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Cancelled prerequisite", identifier: "TEST-1", status: "cancelled" },
      { id: issueId, companyId, title: "Wait", status: "blocked", assigneeAgentId: agentId,
        blockedTransitionAt: new Date(), description: "Blocked by: TEST-1" },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" });
  });
  it("admits cancelled native reassessment and leaves edges intact", async () => {
    expect(await readResolvedWait(db, companyId, issueId)).toMatchObject({ ownerId: agentId, blockerIssueIds: [blockerId] });
    expect(await db.select().from(issueRelations).where(eq(issueRelations.relatedIssueId, issueId))).toHaveLength(1);
  });
  it("does not duplicate stock all-done native recovery", async () => {
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, blockerId));
    expect(await readResolvedWait(db, companyId, issueId)).toBeNull();
  });
  it("rejects unfinished prerequisites, including elapsed waits", async () => {
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, blockerId));
    await db.update(issues).set({ description: "Blocked by: TEST-1\nWait until: 2020-01-01T00:00:00Z" }).where(eq(issues.id, issueId));
    expect(await readResolvedWait(db, companyId, issueId)).toBeNull();
  });
  it("rejects cross-company names and missing facts", async () => {
    expect(await readResolvedWait(db, randomUUID(), issueId)).toBeNull();
    await db.update(issues).set({ description: "Blocked by: OTHER-3" }).where(eq(issues.id, issueId));
    expect(await readResolvedWait(db, companyId, issueId)).toBeNull();
  });
  it("current assignment and blocked episode change eligibility", async () => {
    const old = await readResolvedWait(db, companyId, issueId);
    await db.update(issues).set({ blockedTransitionAt: new Date(Date.now() + 1000) }).where(eq(issues.id, issueId));
    expect((await readResolvedWait(db, companyId, issueId))?.key).not.toBe(old?.key);
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, issueId));
    expect(await readResolvedWait(db, companyId, issueId)).toBeNull();
  });
  it("serializes concurrent admissions and retains receipt across a new connection", async () => {
    async function admit() {
      return db.transaction(async tx => {
        await tx.execute(sql`select id from issues where id = ${issueId} and company_id = ${companyId} for update`);
        const wait = await readResolvedWait(tx as unknown as typeof db, companyId, issueId);
        if (!wait || await hasResolvedWaitReceipt(tx as unknown as typeof db, companyId, issueId, wait.key)) return false;
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "automation", status: "succeeded" }).returning();
        await tx.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", reason: "resolved_wait", status: "completed",
          idempotencyKey: wait.key, payload: { issueId }, runId: run.id });
        return true;
      });
    }
    expect((await Promise.all(Array.from({length: 8}, admit))).filter(Boolean)).toHaveLength(1);
    const other = createDb(temp.connectionString);
    const wait = await readResolvedWait(other, companyId, issueId);
    expect(wait).not.toBeNull();
    expect(await hasResolvedWaitReceipt(other, companyId, issueId, wait!.key)).toBe(true);
  });
  it("verifies the system receipt again at claim and refuses reopened prerequisites", async () => {
    const wait = await readResolvedWait(db, companyId, issueId);
    const [receipt] = await db.insert(agentWakeupRequests).values({companyId, agentId, source:"automation", reason:"resolved_wait",
      status:"queued", idempotencyKey:wait!.key, payload:{issueId}, requestedByActorType:"system",
      requestedByActorId:"issue_graph_liveness_backstop"}).returning();
    const [run] = await db.insert(heartbeatRuns).values({companyId,agentId,invocationSource:"automation",status:"queued",
      wakeupRequestId:receipt.id,contextSnapshot:{issueId,wakeReason:"resolved_wait"}}).returning();
    await db.update(agentWakeupRequests).set({runId:run.id}).where(eq(agentWakeupRequests.id,receipt.id));
    await db.update(issues).set({executionRunId:run.id}).where(eq(issues.id,issueId));
    expect(await verifyResolvedWaitRun(db,run,issueId)).toBe(true);
    await db.update(agentWakeupRequests).set({requestedByActorType:"agent"}).where(eq(agentWakeupRequests.id,receipt.id));
    expect(await verifyResolvedWaitRun(db,run,issueId)).toBe(false);
    await db.update(agentWakeupRequests).set({requestedByActorType:"system"}).where(eq(agentWakeupRequests.id,receipt.id));
    await db.update(issues).set({status:"in_progress"}).where(eq(issues.id,blockerId));
    expect(await verifyResolvedWaitRun(db,run,issueId)).toBe(false);
  });
  it("paused owners and active work remain protected", async () => {
    await db.update(agents).set({status:"paused"}).where(eq(agents.id,agentId));
    expect(await readResolvedWait(db,companyId,issueId)).toBeNull();
    await db.update(agents).set({status:"active"}).where(eq(agents.id,agentId));
    await db.insert(heartbeatRuns).values({companyId,agentId,invocationSource:"automation",status:"running",contextSnapshot:{issueId}});
    expect(await readResolvedWait(db,companyId,issueId)).toBeNull();
  });
  it("skipped attempts do not consume an eligible episode", async () => {
    const wait = await readResolvedWait(db, companyId, issueId);
    await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", reason: "resolved_wait", status: "skipped",
      idempotencyKey: wait!.key, payload: { issueId } });
    expect(await hasResolvedWaitReceipt(db, companyId, issueId, wait!.key)).toBe(false);
  });
});
