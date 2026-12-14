import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { promoteDeferredWorkIntents } from "../services/work-intent-outbox.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping held comment wake tests: ${recoveryPostgresSupport.reason}`);

describePostgres("paused messages that share a receipt with a review stage", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  const dispatched: Array<{ runId: string; context: Record<string, unknown> }> = [];
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-held-comment-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-held-comment-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.push({ runId: input.runId, context: input.context as Record<string, unknown> });
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 240_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seedIssue() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `comment-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Commenter", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Held comment fixture", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Assignee", adapterType, status: "idle", adapterConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Task with a follow-up comment", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment",
      triggerDetail: "system", status: "succeeded", startedAt: new Date(Date.now() - 30_000), finishedAt: new Date(),
      contextSnapshot: { issueId, wakeReason: "issue_assigned" } });
    return { companyId, agentId, issueId, userId };
  }

  const readWake = async (id: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0];
  const deliveries = (commentId: string) => dispatched.filter(turn =>
    Array.isArray(turn.context.wakeCommentIds) && (turn.context.wakeCommentIds as string[]).includes(commentId));

  async function savePausedMessage(f: Awaited<ReturnType<typeof seedIssue>>) {
    await db.update(companies).set({ status: "paused", pauseReason: "manual", pausedAt: new Date() }).where(eq(companies.id, f.companyId));
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorUserId: f.userId, body: "Posted during the pause." }).returning();
    await expect(heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, commentId: comment.id, mutation: "comment" },
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId: comment.id, wakeCommentId: comment.id,
        source: "issue.comment", wakeReason: "issue_commented" },
      requestedByActorType: "user", requestedByActorId: f.userId })).rejects.toMatchObject({ status: 409 });
    const [saved] = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.companyId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"), sql`${agentWakeupRequests.payload}->>'commentId' = ${comment.id}`));
    return { comment, saved };
  }

  async function liftPause(f: { companyId: string; issueId: string }) {
    await db.update(companies).set({ status: "active", pauseReason: null, pausedAt: null }).where(eq(companies.id, f.companyId));
    await db.transaction(tx => promoteDeferredWorkIntents(tx, { companyId: f.companyId, trigger: "pause_lifted", issueId: f.issueId }));
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
  }

  const withStage = (payload: Record<string, unknown>, executionStage: Record<string, unknown>) => ({
    ...payload, executionStage,
    _paperclipWakeContext: { ...(payload._paperclipWakeContext as Record<string, unknown>), executionStage },
  });

  it.each([
    ["has moved on", null, false],
    ["is still current", "stage-1", true],
  ] as const)("delivers a paused message merged with a stage that %s, with the stage only if current", async (_label, currentStageId, keeps) => {
    const f = await seedIssue();
    const { comment, saved } = await savePausedMessage(f);
    const executionStage = { stageId: "stage-1", stageType: "review", wakeRole: "executor" };
    await db.update(agentWakeupRequests).set({ payload: withStage(saved.payload as Record<string, unknown>, executionStage) })
      .where(eq(agentWakeupRequests.id, saved.id));
    await db.update(issues).set({ executionState: currentStageId ? { status: "changes_requested", currentStageId,
      currentStageType: "review", returnAssignee: { type: "agent", agentId: f.agentId } } : null }).where(eq(issues.id, f.issueId));
    await liftPause(f);
    expect(deliveries(comment.id)).toHaveLength(1);
    const context = deliveries(comment.id)[0].context;
    if (keeps) expect(context).toMatchObject({ executionStage });
    else {
      expect(context).not.toHaveProperty("executionStage");
      expect(context).toMatchObject({ wakeReason: "issue_commented" });
    }
  }, 180_000);

  it("does not fold another saved wake's stage into a resumed paused message", async () => {
    const f = await seedIssue();
    const { comment } = await savePausedMessage(f);
    const [other] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorUserId: f.userId, body: "Merged into a stage wake." }).returning();
    const executionStage = { stageId: "stage-1", stageType: "review", wakeRole: "executor" };
    await db.update(issues).set({ executionState: { status: "changes_requested", currentStageId: "stage-1",
      currentStageType: "review", returnAssignee: { type: "agent", agentId: f.agentId } } }).where(eq(issues.id, f.issueId));
    const [mixed] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId,
      source: "assignment", triggerDetail: "system", reason: "issue_commented", status: "deferred_issue_execution",
      requestedByActorType: "system", requestedByActorId: "execution-policy",
      payload: { issueId: f.issueId, commentId: other.id, executionStage, _paperclipWakeContext: { issueId: f.issueId,
        wakeReason: "issue_commented", source: "issue.comment", commentId: other.id, wakeCommentIds: [other.id], executionStage } },
    }).returning();
    await liftPause(f);
    expect(deliveries(comment.id)).toHaveLength(1);
    const first = deliveries(comment.id)[0];
    expect(first.context.wakeCommentIds).not.toContain(other.id);
    expect(first.context).not.toHaveProperty("executionStage");

    // The first run completes the issue, so the second comment outlives its stage.
    const otherDeliveries = deliveries(other.id);
    expect(otherDeliveries).toHaveLength(1);
    const [second] = otherDeliveries;
    expect(second.runId).not.toBe(first.runId);
    expect(second.context).not.toHaveProperty("executionStage");
    expect(await readWake(mixed.id)).toMatchObject({ status: "completed", runId: second.runId });
  }, 180_000);

});
