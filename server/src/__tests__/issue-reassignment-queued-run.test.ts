import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  environmentLeases,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping reassignment queued-run tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("reassigning a task whose previous assignee's run has not started", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companySequence = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reassign-queued-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  function app(companyId: string) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        source: "session",
        userId: "board-owner",
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "owner" }],
        isInstanceAdmin: false,
      };
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as any, {}));
    testApp.use(errorHandler);
    return testApp;
  }

  async function seed(options: {
    queuedRunHoldsLock?: boolean; legacy?: boolean; adapterType?: string; adapterConfig?: Record<string, unknown>;
  } = {}) {
    const companyId = randomUUID();
    const ceoId = randomUUID();
    const morganId = randomUUID();
    const issueId = randomUUID();
    const queuedRunId = randomUUID();
    const issuePrefix = `REA${++companySequence}`;
    await db.insert(companies).values({
      id: companyId, name: "Reassign Co", issuePrefix, requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([ceoId, morganId].map((id, index) => ({
      id, companyId, name: index === 0 ? "CEO" : "Morgan", role: index === 0 ? "ceo" : "engineer",
      status: "idle", adapterType: options.adapterType ?? (options.legacy ? "claude_local" : "paperclip_runner"),
      adapterConfig: options.adapterConfig ?? {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } }, permissions: {},
    })));
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "board-owner", status: "active", membershipRole: "owner",
    });
    await db.insert(heartbeatRuns).values([ceoId, morganId].map(agentId => ({
      companyId, agentId, status: "running", startedAt: new Date(), contextSnapshot: { issueId: randomUUID() },
    })));
    await db.insert(heartbeatRuns).values({
      id: queuedRunId, companyId, agentId: ceoId, invocationSource: "assignment", triggerDetail: "system",
      status: "queued", contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });
    await db.insert(issues).values({
      id: issueId, companyId, identifier: `${issuePrefix}-1`, title: "Write the announcement", status: "todo",
      priority: "medium", assigneeAgentId: ceoId, executionRunId: options.queuedRunHoldsLock === false ? null : queuedRunId,
    });
    return { companyId, ceoId, morganId, issueId, queuedRunId };
  }

  it("records no action for a queued legacy reassignment and clears a verified historical hold once", async () => {
    const f = await seed({ legacy: true });
    await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: f.morganId }).expect(200);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.queuedRunId));
    expect(run).toMatchObject({ status: "cancelled", startedAt: null,
      resultJson: { preDispatchReassignment: { actionOutcome: "not_performed" } } });

    const { preDispatchReassignment: _receipt, executionRecovery: _bootstrap,
      executionCancellation, ...historical } = run!.resultJson!;
    const { acknowledgedAt: _acknowledgedAt, proof: _proof, ...cancelRequest } =
      executionCancellation as Record<string, unknown>;
    await db.update(heartbeatRuns).set({
      resultJson: { ...historical, executionCancellation: { ...cancelRequest, state: "requested" } },
    }).where(eq(heartbeatRuns.id, run!.id));
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${run!.id}`,
      status: "resolved", outcome: "blocked", ownerType: "board",
      evidence: { runId: run!.id, automaticRecovery: { runId: run!.id, actionOutcome: "unknown",
        policy: "preserve_without_replay_v1", replay: "blocked" } },
      nextAction: "Inspect the prior run",
    }).returning();
    await db.update(heartbeatRuns).set({ processStartedAt: new Date() }).where(eq(heartbeatRuns.id, run!.id));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    await settleUnrecoverableExecutions(db);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id)))[0]?.outcome).toBe("blocked");
    await db.update(heartbeatRuns).set({ processStartedAt: null }).where(eq(heartbeatRuns.id, run!.id));

    const [lease] = await db.insert(environmentLeases).values({
      companyId: f.companyId, heartbeatRunId: run!.id, issueId: f.issueId, status: "pending_cleanup",
    }).returning();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    await settleUnrecoverableExecutions(db);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id)))[0]?.outcome).toBe("blocked");
    await db.delete(environmentLeases).where(eq(environmentLeases.id, lease!.id));

    await db.update(heartbeatRuns).set({ sessionIdBefore: "retained-session" }).where(eq(heartbeatRuns.id, run!.id));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    await settleUnrecoverableExecutions(db);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id)))[0]?.outcome).toBe("blocked");
    await db.update(heartbeatRuns).set({ sessionIdBefore: null }).where(eq(heartbeatRuns.id, run!.id));

    const [predecessor] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.ceoId, status: "failed", startedAt: new Date(), finishedAt: new Date(),
      contextSnapshot: { issueId: f.issueId },
    }).returning();
    const [earlierHold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${predecessor!.id}`,
      status: "resolved", outcome: "blocked", ownerType: "board", nextAction: "Inspect the prior run",
      evidence: { runId: predecessor!.id, automaticRecovery: { replay: "blocked" } },
    }).returning();
    await db.update(heartbeatRuns).set({ retryOfRunId: predecessor!.id }).where(eq(heartbeatRuns.id, run!.id));
    await settleUnrecoverableExecutions(db);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id)))[0]?.outcome).toBe("blocked");
    await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.id, earlierHold!.id));
    await db.update(heartbeatRuns).set({ retryOfRunId: null }).where(eq(heartbeatRuns.id, run!.id));

    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    await settleUnrecoverableExecutions(db);
    const [settled] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id));
    expect(settled).toMatchObject({ status: "resolved", outcome: "false_positive",
      evidence: { automaticRecovery: { actionOutcome: "not_performed", replay: "not_applicable_never_started" } } });
    await settleUnrecoverableExecutions(db);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id)))[0]).toEqual(settled);
  });

  it.each([
    { adapterType: "claude_local", adapterConfig: { timeoutSec: 600 } },
    { adapterType: "claude_local", adapterConfig: { timeoutSec: 0 } },
    { adapterType: "http", adapterConfig: { url: "https://hooks.example.invalid/run", timeoutMs: 30_000 } },
    { adapterType: "http", adapterConfig: { url: "https://hooks.example.invalid/run" } },
  ])("records no action and clears the hold when the outgoing $adapterType agent has timeout config $adapterConfig", async agent => {
    const f = await seed({ legacy: true, ...agent });
    await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: f.morganId }).expect(200);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.queuedRunId));
    expect(run).toMatchObject({ status: "cancelled", startedAt: null, resultJson: { timeoutFired: false } });
    expect(run!.resultJson).toMatchObject({ preDispatchReassignment: { actionOutcome: "not_performed" } });

    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${run!.id}`,
      status: "resolved", outcome: "blocked", ownerType: "board",
      evidence: { runId: run!.id, automaticRecovery: { runId: run!.id, actionOutcome: "unknown",
        policy: "preserve_without_replay_v1", replay: "blocked" } },
      nextAction: "Inspect the prior run",
    }).returning();
    await db.update(heartbeatRuns).set({ resultJson: { ...run!.resultJson, timeoutFired: true } })
      .where(eq(heartbeatRuns.id, run!.id));
    await settleUnrecoverableExecutions(db);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id)))[0]?.outcome).toBe("blocked");

    await db.update(heartbeatRuns).set({ resultJson: run!.resultJson }).where(eq(heartbeatRuns.id, run!.id));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    await settleUnrecoverableExecutions(db);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id)))[0])
      .toMatchObject({ outcome: "false_positive" });
  });

  it("does not certify a queued snapshot after a dispatcher claims the run", async () => {
    const prior = await seed({ legacy: true });
    await request(app(prior.companyId)).patch(`/api/issues/${prior.issueId}`)
      .send({ assigneeAgentId: prior.morganId }).expect(200);
    const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, prior.queuedRunId));
    const { preDispatchReassignment: _receipt, ...stopEvidence } = cancelled!.resultJson!;
    const f = await seed({ legacy: true });
    const [snapshot] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.queuedRunId));
    const dispatcher = createDb(tempDb!.connectionString);
    try {
      await dispatcher.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, f.queuedRunId));
    } finally {
      await dispatcher.$client.end();
    }
    const update = { db, run: snapshot!, status: "cancelled", patch: {
      error: cancelled!.error, errorCode: cancelled!.errorCode, resultJson: stopEvidence, finishedAt: new Date(),
    } };
    expect(await terminalizeLegacyExecution({ ...update, fromStatuses: ["queued"] })).toBeNull();
    const stopped = await terminalizeLegacyExecution({ ...update, fromStatuses: ["queued", "running"] });
    expect(stopped).toMatchObject({ status: "cancelled", startedAt: null });
    expect(stopped!.resultJson).not.toHaveProperty("preDispatchReassignment");
  });

  it.each([true, false])("cancels the old assignee's never-started run and wakes the new assignee at once (run holds the lock: %s)", async queuedRunHoldsLock => {
    const f = await seed({ queuedRunHoldsLock });
    await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: f.morganId }).expect(200);

    const [stale] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.queuedRunId));
    expect(stale).toMatchObject({ status: "cancelled", errorCode: "issue_reassigned" });

    await vi.waitFor(async () => {
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(issue.assigneeAgentId).toBe(f.morganId);
      expect(issue.executionRunId).not.toBe(f.queuedRunId);
      const newOwnerRuns = await db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, f.morganId),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${f.issueId}`));
      expect(newOwnerRuns).toHaveLength(1);
      const morganWakes = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.agentId, f.morganId)));
      expect(morganWakes).toHaveLength(1);
      expect(morganWakes[0]!.status).not.toBe("deferred_issue_execution");
      expect(morganWakes[0]!.runId).toBeTruthy();
      const [morganRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, morganWakes[0]!.runId!));
      expect(morganRun).toMatchObject({ agentId: f.morganId });
      expect(morganRun!.status).not.toBe("cancelled");
      expect(morganRun!.contextSnapshot).toMatchObject({ issueId: f.issueId });
    });
  });

  it("leaves a queued lock holder that is not the outgoing assignee's run alone", async () => {
    const f = await seed();
    const otherRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: otherRunId, companyId: f.companyId, agentId: f.morganId, status: "queued",
      contextSnapshot: { issueId: f.issueId },
    });
    await db.update(issues).set({ executionRunId: otherRunId }).where(eq(issues.id, f.issueId));
    await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: f.morganId }).expect(200);
    const [other] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, otherRunId));
    expect(other.status).toBe("queued");
  });
});
