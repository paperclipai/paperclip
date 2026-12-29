import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";

const external = process.env.PAPERCLIP_TEST_DATABASE_URL?.trim();
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("legacy hold reconciliation route", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  beforeAll(async () => {
    if (external) db = createDb(external);
    else {
      temporary = await startEmbeddedPostgresTestDatabase("legacy-hold-recovery-route-");
      db = createDb(temporary.connectionString);
    }
  }, 30_000);
  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  async function seed(options: {
    actionStatus?: string;
    actionOutcome?: string | null;
    actionCause?: string;
    actionEvidence?: Record<string, unknown>;
    actionFingerprint?: string;
    sameOwner?: boolean;
  } = {}) {
    const companyId = randomUUID(), previousAgentId = randomUUID(), currentAgentId = randomUUID();
    const issueId = randomUUID(), sourceRunId = randomUUID(), actionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Legacy hold API", issuePrefix: `L${companyId.slice(0, 7)}` });
    await db.insert(agents).values([
      { id: previousAgentId, companyId, name: "Previous worker", role: "engineer", adapterType: "codex_local" },
      { id: currentAgentId, companyId, name: "Current worker", role: "engineer", adapterType: "codex_local" },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Reassigned task", status: "in_progress",
      assigneeAgentId: options.sameOwner ? previousAgentId : currentAgentId });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId: previousAgentId, runtimeMode: "legacy",
      status: "failed", finishedAt: new Date("2000-01-01T00:00:00Z"), contextSnapshot: { issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } } });
    await db.insert(issueRecoveryActions).values({ id: actionId, companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: options.actionCause ?? "legacy_execution_requires_reconciliation",
      ownerType: "board", returnOwnerAgentId: previousAgentId,
      fingerprint: options.actionFingerprint ?? `legacy-execution:${sourceRunId}`,
      status: options.actionStatus ?? "active",
      outcome: options.actionOutcome ?? null,
      nextAction: "Review the stopped execution before continuing.",
      evidence: options.actionEvidence ?? { runId: sourceRunId },
    });
    const [issueBefore] = await db.select().from(issues).where(eq(issues.id, issueId));
    const body = { actionId, outcome: "restored", sourceIssueStatus: issueBefore.status, legacyHoldOnly: true,
      executionReconciliation: { runId: sourceRunId, providerStopped: true, actionOutcome: "mixed",
        outcomeEvidence: "Reviewed the provider receipts and confirmed no further actions are needed." } };
    return { companyId, issueId, sourceRunId, actionId, previousAgentId, currentAgentId, issueBefore, body };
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

  async function assertUnchanged(f: Awaited<ReturnType<typeof seed>>) {
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]).toEqual(f.issueBefore);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toEqual([]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.sourceRunId))).toHaveLength(1);
  }

  it.each([
    { label: "active hold", actionStatus: "active", actionOutcome: null, evidence: {} },
    { label: "settled no-replay hold", actionStatus: "resolved", actionOutcome: "blocked",
      evidence: { automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } } },
    { label: "settled reassigned hold", actionStatus: "resolved", actionOutcome: "cancelled",
      evidence: { automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } } },
  ])("clears a $label for a previous task owner without changing the task or requesting a retry", async (variant) => {
    const f = await seed({ actionStatus: variant.actionStatus, actionOutcome: variant.actionOutcome });
    await db.update(issueRecoveryActions).set({ evidence: { ...variant.evidence, runId: f.sourceRunId } })
      .where(eq(issueRecoveryActions.id, f.actionId));
    const { app, wake } = appFor();
    await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(f.body).expect(200);
    await assertUnchanged(f);
    expect(wake).not.toHaveBeenCalled();
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId));
    expect(action.status).toBe("resolved");
    expect(action.outcome).toBe("restored");
    expect(action.evidence).toMatchObject({
      executionReconciliation: { runId: f.sourceRunId, providerStopped: true, actionOutcome: "mixed" },
      continuationDelivery: "not_requested",
    });
    expect(action.evidence.automaticRecovery).toBeUndefined();
    const audit = await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId));
    expect(audit.some((entry) => entry.action === "issue.recovery_action_resolved")).toBe(true);
    await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(f.body).expect(200);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0]).toEqual(action);
    expect(await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId))).toEqual(audit);
    await assertUnchanged(f);
  });

  it("surfaces a newer active recovery action when clearing an older legacy hold", async () => {
    const f = await seed({ actionStatus: "resolved", actionOutcome: "blocked" });
    await db.update(issueRecoveryActions)
      .set({ evidence: { runId: f.sourceRunId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } } })
      .where(eq(issueRecoveryActions.id, f.actionId));
    const newerActionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: newerActionId, companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "runtime_stalled", ownerType: "board",
      returnOwnerAgentId: f.currentAgentId,
      fingerprint: `newer-active:${newerActionId}`,
      status: "active", outcome: null,
      nextAction: "Address the newer active recovery action before continuing.",
      evidence: { runId: randomUUID() },
      updatedAt: new Date(Date.now() + 60_000),
    });
    const { app } = appFor();
    const response = await request(app)
      .post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(f.body).expect(200);
    expect(response.body.issue.activeRecoveryAction).toMatchObject({ id: newerActionId, status: "active" });
    const [cleared] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId));
    expect(cleared.status).toBe("resolved");
    expect(cleared.outcome).toBe("restored");
    await assertUnchanged(f);
  });

  it("rejects a non-legacy recovery action without changing its pending continuation", async () => {
    const f = await seed({ actionCause: "configuration_incomplete",
      actionStatus: "resolved", actionOutcome: "restored" });
    await db.update(issueRecoveryActions).set({ evidence: { runId: f.sourceRunId, continuationDelivery: "pending" } })
      .where(eq(issueRecoveryActions.id, f.actionId));
    const [actionBefore] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId));
    const { app, wake } = appFor();
    await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(f.body).expect(409);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0]).toEqual(actionBefore);
    await assertUnchanged(f);
    expect(wake).not.toHaveBeenCalled();
  });

  it("preserves an already reconciled legacy hold with a pending continuation", async () => {
    const f = await seed({ actionStatus: "resolved", actionOutcome: "restored" });
    await db.update(issueRecoveryActions).set({ evidence: { runId: f.sourceRunId,
      executionReconciliation: { runId: f.sourceRunId, providerStopped: true,
        actionOutcome: "mixed", outcomeEvidence: "Previously recorded evidence for this reconciliation." },
      continuationDelivery: "pending" } }).where(eq(issueRecoveryActions.id, f.actionId));
    const [actionBefore] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId));
    const { app, wake } = appFor();
    await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(f.body).expect(200);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0]).toEqual(actionBefore);
    expect(actionBefore.evidence.continuationDelivery).toBe("pending");
    await assertUnchanged(f);
    expect(wake).not.toHaveBeenCalled();
  });

  it("rejects a legacy hold that still belongs to the current task owner", async () => {
    const f = await seed({ sameOwner: true });
    const [actionBefore] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId));
    const { app, wake } = appFor();
    await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(f.body).expect(409);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0]).toEqual(actionBefore);
    await assertUnchanged(f);
    expect(wake).not.toHaveBeenCalled();
  });

  it("rejects an inactive legacy hold without a recorded reconciliation", async () => {
    const f = await seed({ actionStatus: "resolved", actionOutcome: "cancelled" });
    const [actionBefore] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId));
    const { app, wake } = appFor();
    await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(f.body).expect(409);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0]).toEqual(actionBefore);
    await assertUnchanged(f);
    expect(wake).not.toHaveBeenCalled();
  });

  it("rejects a task status change and missing evidence", async () => {
    const f = await seed();
    const { app, wake } = appFor();
    await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`)
      .send({ ...f.body, sourceIssueStatus: "todo" }).expect(409);
    await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`)
      .send({ ...f.body, executionReconciliation: undefined }).expect(400);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0].evidence)
      .not.toHaveProperty("executionReconciliation");
    await assertUnchanged(f);
    expect(wake).not.toHaveBeenCalled();
  });

  it("rejects an agent actor", async () => {
    const f = await seed();
    const { app, wake } = appFor({ type: "agent", source: "agent_jwt", companyId: f.companyId,
      agentId: f.currentAgentId });
    await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send(f.body).expect(403);
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId));
    expect(action.evidence).not.toHaveProperty("executionReconciliation");
    await assertUnchanged(f);
    expect(wake).not.toHaveBeenCalled();
  });
});
