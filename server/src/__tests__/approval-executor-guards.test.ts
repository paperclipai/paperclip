import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, approvals, companies, createDb, heartbeatRuns, issueApprovals, issueRelations, issueThreadInteractions, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { approvalService } from "../services/approvals.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";

// No adapter or model is invoked: exercise the real locked pre-dispatch gate.
describe("approval executor database guards", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("approval-executor-");
    db = createDb(temporary.connectionString);
  }, 90_000);
  afterEach(async () => { await db.transaction(async tx => { await tx.execute(sql`select set_config('client_min_messages','warning',true)`); await tx.execute(sql.raw('TRUNCATE TABLE "companies" RESTART IDENTITY CASCADE')); }); });
  afterAll(async () => { await temporary?.cleanup(); });

  it("applies an approval decision once under concurrent resolution and a fresh service replay", async () => {
    const [company] = await db.insert(companies).values({name:"Decision fixture",issuePrefix:randomUUID().slice(0,7)}).returning();
    const [approval] = await db.insert(approvals).values({companyId:company.id,type:"request_board_approval",status:"pending",payload:{}}).returning();
    const service = approvalService(db);
    const results = await Promise.all([service.approve(approval.id,"fixture-user"),service.approve(approval.id,"fixture-user")]);
    // The route emits both requester and executor signals only inside applied.
    expect(results.filter(result => result.applied)).toHaveLength(1);
    expect(await approvalService(db).approve(approval.id,"fixture-user")).toMatchObject({applied:false});
  });

  it.each(["ready", "blocker", "approval", "interaction", "reassigned", "paused", "stop"])("checks %s from current rows before dispatch", async gate => {
    const [company] = await db.insert(companies).values({name:"Approval fixture",issuePrefix:randomUUID().slice(0,7)}).returning();
    const [requester, executor] = await db.insert(agents).values(["Requester","Executor"].map(name => ({
      companyId: company.id, name, role:"engineer", status:"active" as const, adapterType:"process", adapterConfig:{command:"/bin/true"},
    }))).returning();
    const [task] = await db.insert(issues).values({companyId:company.id,title:"Approved work",status:"blocked",assigneeAgentId:executor.id}).returning();
    const [run] = await db.insert(heartbeatRuns).values({companyId:company.id,agentId:executor.id,status:"queued",runtimeMode:"legacy",
      contextSnapshot:{issueId:task.id,taskId:task.id,source:"approval.approved",wakeReason:"approval_approved",approvalExecutorContinuation:true},
    }).returning();
    if (gate === "blocker") {
      const [blocker] = await db.insert(issues).values({companyId:company.id,title:"Real unfinished dependency",status:"in_progress"}).returning();
      await db.insert(issueRelations).values({companyId:company.id,issueId:blocker.id,relatedIssueId:task.id,type:"blocks"});
    }
    if (gate === "approval") {
      const [approval] = await db.insert(approvals).values({companyId:company.id,type:"request_board_approval",status:"pending",payload:{}}).returning();
      await db.insert(issueApprovals).values({companyId:company.id,issueId:task.id,approvalId:approval.id});
    }
    if (gate === "interaction") await db.insert(issueThreadInteractions).values({companyId:company.id,issueId:task.id,
      kind:"ask_user_questions",status:"pending",payload:{},resolverPolicy:"human_only",continuationPolicy:"wake_assignee"});
    if (gate === "reassigned") await db.update(issues).set({assigneeAgentId:requester.id}).where(eq(issues.id,task.id));
    if (gate === "paused") {
      await db.update(agents).set({status:"paused"}).where(eq(agents.id,executor.id));
      expect(await createPostgresRunDispatchAdapter(db).evaluateScheduledRetryGate({companyId:company.id,runId:run.id,
        retryReasonOverride:"other",now:new Date()})).toMatchObject({allowed:false,errorCode:"agent_not_invokable"});
      return;
    }
    if (gate === "stop") await db.update(issues).set({status:"cancelled"}).where(eq(issues.id,task.id));
    const result = await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({companyId:company.id,runId:run.id,expectedStatus:"queued",now:new Date()});
    if (gate === "ready") expect(result).toMatchObject({outcome:"not_stale"});
    else expect(result).toMatchObject({outcome:"cancelled",errorCode:gate === "stop" ? "issue_terminal_status" : gate === "blocker" ? "issue_dependencies_blocked" : gate === "reassigned" ? "issue_assignee_changed" : "issue_waiting_for_response"});
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,run.id)))[0].startedAt).toBeNull();
  });
});
