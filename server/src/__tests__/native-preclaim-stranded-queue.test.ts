import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueComments, issueRecoveryActions, issues, nativeRunFinalizations } from "@paperclipai/db";
import { heartbeatService } from "../services/heartbeat.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.setConfig({ testTimeout: 90_000 });
describe("native pre-claim stranded queue resume", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    const external = resolveExternalTestDatabaseUrl("PAPERCLIP_DEFERRED_RECEIPT_TEST_DATABASE_URL");
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("preclaim-receipts-");
    db = createDb(external ?? temporary!.connectionString);
  });
  beforeEach(async () => {
    await db.execute(sql`truncate companies cascade`);
    heartbeat = heartbeatService(db, { runStartHandover: { isYielding: () => true, refreshIfStale: () => null } });
  });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });
  async function fixture() {
    const companyId = randomUUID(), actorId = "deferred-receipt-user";
    await db.insert(authUsers).values({ id: actorId, name: "Receipt operator", email: `${actorId}@example.test`,
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companies).values({ id: companyId, name: "Deferred dispatch", issuePrefix: `DE${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: actorId, requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalId: actorId, principalType: "user", status: "active", membershipRole: "owner" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Receipt process", adapterType: "process", status: "idle",
      adapterConfig: { command: process.execPath, args: ["-e", "console.log('receipt-proof')"], cwd: process.cwd() },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } } }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Resume saved task", status: "todo", assigneeAgentId: agent.id }).returning();
    const [source] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, issueId: issue.id,
      status: "failed", startedAt: new Date(), finishedAt: new Date(), responsibleUserId: actorId, errorCode: "process_failed",
      contextSnapshot: { issueId: issue.id }, resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } }).returning();
    return { companyId, agent, issue, source, actorId };
  }
  it.each(["resolved", "active", "started", "process", "provider", "claim", "lease", "provider_work", "missing_finalization"] as const)("checks %s before resuming saved input after a native pre-claim failure", async gate => {
    const status = gate === "active" ? "active" : "resolved";
    const eligible = gate === "resolved";
    const f = await fixture();
    const code = "native_continuation_requires_reconciliation";
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: f.issue.id, errorCode: code })
      .where(eq(heartbeatRuns.id, f.source.id));
    if (gate !== "missing_finalization") await db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: f.issue.id,
      runId: f.source.id, phase: "terminal_failure", failureCode: code });
    if (gate === "started") await db.update(heartbeatRuns).set({ processStartedAt: new Date() }).where(eq(heartbeatRuns.id, f.source.id));
    if (gate === "process") await db.update(heartbeatRuns).set({ processPid: 123 }).where(eq(heartbeatRuns.id, f.source.id));
    if (gate === "provider_work") await db.update(heartbeatRuns).set({ resultJson: { executionRecovery: { providerWorkStarted: true } } }).where(eq(heartbeatRuns.id, f.source.id));
    if (gate === "claim") await db.update(nativeRunFinalizations).set({ attempt: 1, controllerGeneration: 1 }).where(eq(nativeRunFinalizations.runId, f.source.id));
    if (gate === "provider") await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: f.source.id,
      agentId: f.agent.id, seq: 1, eventType: "provider.event" });
    if (gate === "lease") await db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.source.id,
      issueId: f.issue.id, provider: "daytona", providerLeaseId: "unreleased", status: "active", leasePolicy: "reuse_by_environment" });
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issue.id,
      kind: "active_run_watchdog", status, ownerType: "board", cause: code, fingerprint: randomUUID(),
      evidence: { runId: f.source.id }, nextAction: "Reconcile execution",
      resolvedAt: status === "resolved" ? new Date() : null });
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issue.id,
      authorType: "user", authorUserId: f.actorId, body: "Continue with this input" }).returning();
    const wakes = await db.insert(agentWakeupRequests).values(["issue_commented", "task_retry"].map(reason => ({
      companyId: f.companyId, agentId: f.agent.id, source: "on_demand", reason,
      status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: f.actorId,
      payload: { issueId: f.issue.id, executionWait: { reason: "execution_recovery" },
        _paperclipWakeContext: { issueId: f.issue.id, wakeReason: reason,
          ...(reason === "issue_commented" ? { commentId: comment.id, wakeCommentId: comment.id, wakeCommentIds: [comment.id] } : {}) } },
    }))).returning();
    await heartbeat.resumeDeferredExecutionReceipts({ companyId: f.companyId, requestId: wakes[0].id });
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    expect(await runs()).toHaveLength(eligible ? 2 : 1);
    const saved = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
    expect(saved.filter(wake => wake.runId)).toHaveLength(eligible ? 1 : 0);
    if (eligible) {
      const [successor] = (await runs()).filter(run => run.id !== f.source.id);
      expect(saved.find(wake => wake.runId)?.runId).toBe(successor.id);
      expect(successor.contextSnapshot?.wakeCommentIds).toEqual([comment.id]);
      expect((await runs()).find(run => run.id === f.source.id)?.status).toBe("failed");
    }
    await heartbeat.resumeDeferredExecutionReceipts({ companyId: f.companyId, requestId: wakes[0].id });
    await heartbeat.resumeDeferredExecutionReceipts();
    expect(await runs()).toHaveLength(eligible ? 2 : 1);
  });
});
