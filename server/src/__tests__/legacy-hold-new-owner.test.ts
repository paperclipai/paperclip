import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRunEvents, heartbeatRuns, issueComments, issueRecoveryActions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { heartbeatService } from "../services/heartbeat.js";

// A legacy run of one agent failed after it started provider work, so
// recovery kept a no-replay hold. The task then moved to another agent. That
// owner's turn is a fresh assignment: the stopped run's unknown outcomes stay
// with its own agent, which keeps the hold.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("a settled legacy hold after the task changed owner", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("legacy-hold-new-owner-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  async function seed(holdStatus: "resolved" | "active" = "resolved") {
    const companyId = randomUUID(), failedAgentId = randomUUID(), nextAgentId = randomUUID();
    const issueId = randomUUID(), runId = randomUUID();
    const now = Date.now();
    await db.insert(companies).values({ id: companyId, name: "Owner change", defaultResponsibleUserId: "board",
      issuePrefix: "O" + companyId.replaceAll("-", "").slice(0, 8) });
    await db.insert(agents).values([failedAgentId, nextAgentId].map((id, index) => ({ id, companyId,
      name: index ? "TechLead" : "Developer", role: "engineer", adapterType: "paperclip_runner", status: "idle",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } })));
    await db.insert(issues).values({ id: issueId, companyId, title: "Ship the feature", status: "in_progress",
      assigneeAgentId: failedAgentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: failedAgentId, issueId, runtimeMode: "legacy",
      status: "failed", errorCode: "adapter_failed", startedAt: new Date(now - 120_000), finishedAt: new Date(now - 90_000),
      createdAt: new Date(now - 120_000), contextSnapshot: { issueId } });
    await db.insert(heartbeatRunEvents).values({ companyId, agentId: failedAgentId, runId, seq: 1000,
      eventType: "adapter.invoke", payload: { adapterType: "codex_local" } });
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${runId}`, status: holdStatus, ownerType: "board",
      ...(holdStatus === "resolved" ? { outcome: "blocked" } : {}), nextAction: "Automatic recovery stopped.",
      evidence: { runId, originalFailureCode: "adapter_failed", adapterRecovery: "unsupported_or_unknown",
        automaticRecovery: { policy: "preserve_without_replay_v1", runId, replay: "blocked", actionOutcome: "unknown" } },
    }).returning();
    return { companyId, failedAgentId, nextAgentId, issueId, runId, hold };
  }

  const reviewBy = (agentId: string) => ({ status: "in_review" as const, executionState: {
    status: "pending", currentStageId: randomUUID(), currentStageIndex: 0, currentStageType: "review",
    currentParticipant: { type: "agent", agentId }, returnAssignee: null, reviewRequest: null,
    completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null } });

  it("keeps the hold while the stopped run's agent owns the task", async () => {
    const f = await seed();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId))
      .toMatchObject({ recoveryActionId: f.hold.id, runId: f.runId, agentId: f.failedAgentId });
  });

  it("does not block a different assignee, and its wake is not deferred", async () => {
    const f = await seed();
    await db.update(issues).set({ assigneeAgentId: f.nextAgentId }).where(eq(issues.id, f.issueId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();

    // Keep the new owner busy so its run stays queued instead of launching.
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.nextAgentId, status: "running" });
    await heartbeatService(db).wakeup(f.nextAgentId, { source: "assignment", triggerDetail: "system",
      reason: "issue_assigned", payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_assigned" } });
    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.agentId, f.nextAgentId), sql`${agentWakeupRequests.payload}->>'issueId' = ${f.issueId}`));
    expect(wakes).toHaveLength(1);
    expect(wakes[0].status).not.toBe("deferred_issue_execution");
    expect(await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.nextAgentId),
      eq(heartbeatRuns.status, "queued")))).toHaveLength(1);
    // The recovery record is kept for the stopped run's agent.
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id)))[0])
      .toMatchObject({ status: "resolved", outcome: "blocked" });
  });

  it("keeps the hold for a comment wake of the stopped run's agent after the task changed owner", async () => {
    const f = await seed();
    await db.update(issues).set({ assigneeAgentId: f.nextAgentId }).where(eq(issues.id, f.issueId));
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorUserId: "board", body: "Developer, please look again" }).returning();

    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.failedAgentId, status: "running" });
    await heartbeatService(db).wakeup(f.failedAgentId, { source: "automation", triggerDetail: "system",
      reason: "issue_commented", payload: { issueId: f.issueId, commentId: comment.id },
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId: comment.id, wakeCommentId: comment.id,
        wakeReason: "issue_commented", source: "issue.comment" },
      requestedByActorType: "user", requestedByActorId: "board" });
    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.agentId, f.failedAgentId), sql`${agentWakeupRequests.payload}->>'issueId' = ${f.issueId}`));
    expect(wakes.map(wake => wake.status)).toEqual(["deferred_issue_execution"]);
    expect(await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.failedAgentId),
      eq(heartbeatRuns.status, "queued")))).toHaveLength(0);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId, { executingAgentId: f.failedAgentId }))
      .toMatchObject({ recoveryActionId: f.hold.id });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId, { executingAgentId: f.nextAgentId })).toBeNull();
  });

  it("does not block the next review participant", async () => {
    const f = await seed();
    await db.update(issues).set({ assigneeAgentId: f.nextAgentId, ...reviewBy(f.nextAgentId) })
      .where(eq(issues.id, f.issueId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("keeps the hold when the stopped run's agent is the pending review participant", async () => {
    const f = await seed();
    await db.update(issues).set({ assigneeAgentId: f.nextAgentId, ...reviewBy(f.failedAgentId) })
      .where(eq(issues.id, f.issueId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.hold.id });
  });

  it("keeps the hold again once the task returns to the stopped run's agent", async () => {
    const f = await seed();
    await db.update(issues).set({ assigneeAgentId: f.nextAgentId }).where(eq(issues.id, f.issueId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    await db.update(issues).set({ assigneeAgentId: f.failedAgentId }).where(eq(issues.id, f.issueId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.hold.id });
  });

  it("keeps an open hold for a different assignee", async () => {
    const f = await seed("active");
    await db.update(issues).set({ assigneeAgentId: f.nextAgentId }).where(eq(issues.id, f.issueId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.hold.id });
  });
});
