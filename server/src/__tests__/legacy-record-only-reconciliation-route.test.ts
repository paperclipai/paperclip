import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issueRelations, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { deliverReconciledExecutions } from "../services/execution-recovery-resolution.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "../services/workspace-restore-recovery-state.js";

const external = process.env.PAPERCLIP_TEST_DATABASE_URL?.trim();
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("legacy record-only execution reconciliation route", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  beforeAll(async () => {
    if (external) db = createDb(external);
    else {
      temporary = await startEmbeddedPostgresTestDatabase("legacy-record-only-reconciliation-");
      db = createDb(temporary.connectionString);
    }
  }, 30_000);
  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  async function seed(options: { settledHold?: boolean } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), blockerId = randomUUID();
    const sourceRunId = randomUUID(), actionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Legacy record-only", issuePrefix: `L${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle",
      adapterType: "claude_local", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Unfinished dependency", status: "todo" },
      { id: issueId, companyId, title: "Blocked task", status: "blocked", assigneeAgentId: agentId },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, runtimeMode: "legacy", status: "cancelled",
      invocationSource: "on_demand", finishedAt: new Date(Date.now() - 60_000), contextSnapshot: { issueId } });
    await db.insert(issueRecoveryActions).values({ id: actionId, companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      returnOwnerAgentId: agentId, fingerprint: `legacy-execution:${sourceRunId}`, nextAction: "Reconcile the stopped run.",
      ...(options.settledHold
        ? { status: "resolved", outcome: "blocked", evidence: { runId: sourceRunId, automaticRecovery: { replay: "blocked" } } }
        : { status: "active", evidence: { runId: sourceRunId } }),
    });
    const [issueBefore] = await db.select().from(issues).where(eq(issues.id, issueId));
    const [actionBefore] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
    const body = { actionId, outcome: "restored", sourceIssueStatus: "blocked",
      executionReconciliation: { runId: sourceRunId, providerStopped: true, continuation: "none", actionOutcome: "completed",
        outcomeEvidence: "The agent finished its turn and posted the result before the lease was lost." } };
    return { companyId, agentId, issueId, blockerId, sourceRunId, actionId, issueBefore, actionBefore, body };
  }

  function appFor(actor: Record<string, unknown> = { type: "board", source: "local_implicit" }) {
    const wake = vi.fn(async () => null);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
    app.use("/api", issueRoutes(db, {} as Parameters<typeof issueRoutes>[1], { recoveryActionEnqueueWakeup: wake }));
    app.use(errorHandler);
    return { app, wake };
  }

  const resolve = (app: express.Express, issueId: string, body: unknown) =>
    request(app).post(`/api/issues/${issueId}/recovery-actions/resolve`).send(body);

  async function sweepWakes() {
    const sweepWake = vi.fn(async () => null);
    await deliverReconciledExecutions(db, sweepWake as never);
    return sweepWake;
  }

  async function assertTaskUnchanged(f: Awaited<ReturnType<typeof seed>>) {
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]).toEqual(f.issueBefore);
    expect(await db.select().from(issueRelations).where(eq(issueRelations.relatedIssueId, f.issueId)))
      .toEqual([expect.objectContaining({ issueId: f.blockerId, type: "blocks" })]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(1);
  }

  it.each([false, true])("records the stopped turn and keeps a blocked task blocked (settled hold: %s)", async settledHold => {
    const f = await seed({ settledHold });
    const [retry] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId,
      source: "on_demand", reason: "issue_retry", status: "queued",
      payload: { issueId: f.issueId, taskRetry: { schema: "paperclip.task-retry.v1", sourceRunId: f.sourceRunId } } }).returning();
    const [unrelated] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId,
      source: "on_demand", reason: "issue_retry", status: "queued",
      payload: { issueId: f.issueId, taskRetry: { schema: "paperclip.task-retry.v1", sourceRunId: randomUUID() } } }).returning();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    const { app, wake } = appFor();
    await resolve(app, f.issueId, f.body).expect(200);
    await assertTaskUnchanged(f);
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId));
    expect(action).toMatchObject({ status: "resolved", outcome: "restored" });
    expect(action.evidence).toMatchObject({ continuationDelivery: "not_requested",
      executionReconciliation: { runId: f.sourceRunId, continuation: "none", actionOutcome: "completed" } });
    expect(action.evidence).not.toHaveProperty("continuationDeliveryOwner");
    expect(action.evidence.automaticRecovery).toBeUndefined();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, retry.id)))[0].status).toBe("skipped");
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, unrelated.id)))[0].status).toBe("queued");

    await resolve(app, f.issueId, f.body).expect(200);
    await Promise.all([resolve(app, f.issueId, f.body), resolve(app, f.issueId, f.body)]);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0]).toEqual(action);
    expect(wake).not.toHaveBeenCalled();
    expect(await sweepWakes()).not.toHaveBeenCalled();
    await assertTaskUnchanged(f);
  });

  it("coalesces a duplicate hold for the same run without delivering it", async () => {
    const f = await seed();
    const [duplicate] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      returnOwnerAgentId: f.agentId, fingerprint: `legacy-execution:${f.sourceRunId}`, nextAction: "Reconcile the stopped run.",
      status: "resolved", outcome: "blocked", evidence: { runId: f.sourceRunId, automaticRecovery: { replay: "blocked" } } }).returning();
    const { app } = appFor();
    await resolve(app, f.issueId, f.body).expect(200);
    const [coalesced] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, duplicate.id));
    expect(coalesced).toMatchObject({ outcome: "cancelled", evidence: { continuationDelivery: "invalidated",
      coalescedIntoRecoveryActionId: f.actionId } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect(await sweepWakes()).not.toHaveBeenCalled();
    await assertTaskUnchanged(f);
  });

  const reconciliation = (patch: Record<string, unknown>) => (f: Awaited<ReturnType<typeof seed>>) =>
    ({ ...f.body, executionReconciliation: { ...f.body.executionReconciliation, ...patch } });
  it.each([
    ["not_performed outcome", reconciliation({ actionOutcome: "not_performed" })],
    ["mixed outcome", reconciliation({ actionOutcome: "mixed" })],
    ["omitted outcome", reconciliation({ actionOutcome: undefined })],
    ["unknown outcome", reconciliation({ actionOutcome: "finished" })],
    ["missing provider stop", reconciliation({ providerStopped: undefined })],
    ["false provider stop", reconciliation({ providerStopped: false })],
    ["missing outcome evidence", reconciliation({ outcomeEvidence: undefined })],
    ["short outcome evidence", reconciliation({ outcomeEvidence: "done" })],
    ["missing action", (f: Awaited<ReturnType<typeof seed>>) => ({ ...f.body, actionId: undefined })],
    ["non-restored outcome", (f: Awaited<ReturnType<typeof seed>>) => ({ ...f.body, outcome: "blocked" })],
    ["branch repair", (f: Awaited<ReturnType<typeof seed>>) => ({ ...f.body,
      workspaceBaseRef: { requestedRef: "main", branch: "repair" } })],
  ])("rejects %s with a bad request", async (_label, bodyFor) => {
    const f = await seed();
    const { app, wake } = appFor();
    await resolve(app, f.issueId, bodyFor(f)).expect(400);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0]).toEqual(f.actionBefore);
    expect(wake).not.toHaveBeenCalled();
    await assertTaskUnchanged(f);
  });

  it.each([
    "stale_action", "foreign_action", "status_change", "non_legacy", "nonterminal", "wrong_run", "foreign_company_run",
    "changed_assignee", "restore_failure", "retained_workspace", "retained_workspace_with_evidence",
  ])("rejects %s without resolving the hold", async scenario => {
    const f = await seed();
    const other = await seed();
    let body: Record<string, unknown> = f.body;
    if (scenario === "stale_action") body = { ...f.body, actionId: randomUUID() };
    if (scenario === "foreign_action") body = { ...f.body, actionId: other.actionId };
    if (scenario === "status_change") body = { ...f.body, sourceIssueStatus: "todo" };
    if (scenario === "non_legacy") await db.update(heartbeatRuns).set({ runtimeMode: "native" }).where(eq(heartbeatRuns.id, f.sourceRunId));
    if (scenario === "nonterminal") await db.update(heartbeatRuns).set({ status: "running", finishedAt: null }).where(eq(heartbeatRuns.id, f.sourceRunId));
    if (scenario === "wrong_run") body = reconciliation({ runId: other.sourceRunId })(f);
    if (scenario === "foreign_company_run") await db.update(heartbeatRuns).set({ companyId: other.companyId, agentId: other.agentId })
      .where(eq(heartbeatRuns.id, f.sourceRunId));
    if (scenario === "changed_assignee") {
      const reassignedAgentId = randomUUID();
      await db.insert(agents).values({ id: reassignedAgentId, companyId: f.companyId, name: "Other", role: "engineer", adapterType: "claude_local" });
      [f.issueBefore] = await db.update(issues).set({ assigneeAgentId: reassignedAgentId }).where(eq(issues.id, f.issueId)).returning();
    }
    if (scenario === "restore_failure") await db.update(heartbeatRuns).set({ resultJson: { workspaceRestoreFailure: "restore_failed" } })
      .where(eq(heartbeatRuns.id, f.sourceRunId));
    if (scenario.startsWith("retained_workspace")) {
      const workspaceRestoreRecovery = { schema: LEGACY_WORKSPACE_RECOVERY_SCHEMA, leaseIds: [randomUUID()] };
      await db.update(heartbeatRuns).set({ resultJson: { workspaceRestoreFailure: "restore_failed", workspaceRestoreRecovery } })
        .where(eq(heartbeatRuns.id, f.sourceRunId));
      [f.actionBefore] = await db.update(issueRecoveryActions).set({ evidence: { runId: f.sourceRunId,
        workspaceRestoreFailure: "restore_failed", workspaceRestoreRecovery } }).where(eq(issueRecoveryActions.id, f.actionId)).returning();
      if (scenario === "retained_workspace_with_evidence") body = reconciliation({
        workspaceRepairEvidence: "Recovered and verified the required files from the exact retained sandbox." })(f);
    }
    const { app, wake } = appFor();
    const response = await resolve(app, f.issueId, body);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0]).toEqual(f.actionBefore);
    expect(wake).not.toHaveBeenCalled();
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]).toEqual(f.issueBefore);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toEqual([]);
  });

  it("rejects a non-board actor", async () => {
    const f = await seed();
    const { app, wake } = appFor({ type: "agent", source: "agent_jwt", companyId: f.companyId, agentId: f.agentId });
    expect((await resolve(app, f.issueId, f.body)).status).toBeGreaterThanOrEqual(400);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0]).toEqual(f.actionBefore);
    expect(wake).not.toHaveBeenCalled();
    await assertTaskUnchanged(f);
  });
});
