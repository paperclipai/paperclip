import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, afterAll, describe, it, expect } from "vitest";
import { companies, agents, issues, heartbeatRuns, routines, routineRuns, routineTriggers, createDb } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { isInstallSuiteEvent, parseInstallSuitePolicy, supersedeUnstartedInstallSuites } from "../services/post-install-supersession.js";
const companyId = randomUUID(), routineId = randomUUID(), triggerId = randomUUID();
const policy = { companyId, routineId, triggerId };

describe("post-install supersession", () => {
  it("defaults to stock behavior when policy is absent or invalid", () => {
    for (const value of [undefined, "", "null", "[]", "{}", "broken", JSON.stringify({...policy, other: true})])
      expect(parseInstallSuitePolicy(value)).toBeNull();
    expect(parseInstallSuitePolicy(JSON.stringify(policy))).toEqual(policy);
    expect(isInstallSuiteEvent({companyId,routineId,triggerId,source:"webhook",payload:null},null)).toBe(false);
  });
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>, agentId: string;
  beforeAll(async () => {temp = await startEmbeddedPostgresTestDatabase("install-supersession-"); db = createDb(temp.connectionString);},30000);
  afterAll(async () => {await temp?.cleanup();});
  beforeEach(async () => {
    await db.execute(sql`truncate table ${companies} cascade`); agentId = randomUUID();
    await db.insert(companies).values({id: companyId, name: "Test company", issuePrefix:"TH"});
    await db.insert(agents).values({id:agentId,companyId,name:"Test runner",role:"engineer",status:"active",adapterType:"codex_local"});
    await db.insert(routines).values({id:routineId,companyId,title:"Suite",assigneeAgentId:agentId,concurrencyPolicy:"always_enqueue"});
    await db.insert(routineTriggers).values({id:triggerId,companyId,routineId,kind:"webhook"});
  });
  async function occurrence(n: number, started = false) {
    const [r] = await db.insert(routineRuns).values({companyId,routineId,triggerId,source:"webhook",status:"issue_created",
      createdAt: new Date(1000*n), idempotencyKey:`ci-${n}-1`,
      triggerPayload:{installId:`ci-${n}-1`,commit:"a".repeat(40),imageDigest:`sha256:${"b".repeat(64)}`}}).returning();
    const [i] = await db.insert(issues).values({companyId,title:`Suite ${n}`,assigneeAgentId:agentId,status:started?"in_progress":"todo",
      originKind:"routine_execution",originId:routineId,originRunId:r.id,originFingerprint:String(n)}).returning();
    const [run] = await db.insert(heartbeatRuns).values({companyId,agentId,invocationSource:"automation",status:started?"running":"queued",
      startedAt:started?new Date():null,contextSnapshot:{issueId:i.id},nativeIssueId:i.id}).returning();
    await db.update(issues).set({executionRunId:run.id}).where(eq(issues.id,i.id));
    const [linked] = await db.update(routineRuns).set({linkedIssueId:i.id}).where(eq(routineRuns.id,r.id)).returning();
    return {r:linked,i,run};
  }
  async function admit(latest: typeof routineRuns.$inferSelect) {
    return db.transaction(async tx => {
      await tx.execute(sql`select id from routines where id = ${routineId} and company_id = ${companyId} for update`);
      return supersedeUnstartedInstallSuites(tx as unknown as typeof db,latest,policy);
    });
  }
  it("retires older unstarted suites and preserves newest/replay", async () => {
    const old = await occurrence(1), latest = await occurrence(2);
    expect(await admit(latest.r)).toBe(1); expect(await admit(latest.r)).toBe(0);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,old.run.id)))[0].status).toBe("cancelled");
    expect((await db.select().from(issues).where(eq(issues.id,old.i.id)))[0].status).toBe("cancelled");
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,latest.run.id)))[0].status).toBe("queued");
  });
  it("keeps started execution and its findings", async () => {
    const old = await occurrence(1,true), latest = await occurrence(2);
    await db.update(heartbeatRuns).set({resultJson:{findings:["retain me"]}}).where(eq(heartbeatRuns.id,old.run.id));
    expect(await admit(latest.r)).toBe(0);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,old.run.id));
    expect(run.status).toBe("running");expect(run.resultJson).toEqual({findings:["retain me"]});
  });
  it("rejects other routines, actors' payload mistakes and install identities", async () => {
    const latest = await occurrence(2);
    const input={...latest.r,payload:latest.r.triggerPayload};
    expect(isInstallSuiteEvent(input,policy)).toBe(true);
    for (const wrong of [{companyId:randomUUID()},{routineId:randomUUID()},{triggerId:randomUUID()},{source:"manual"},{source:"api"},
      {triggerId:"11111111-1111-4111-8111-111111111111"},
      {idempotencyKey:"replayed"},{payload:{installId:"wrong"}}]) expect(isInstallSuiteEvent({...input,...wrong},policy)).toBe(false);
  });
});
