import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { requestInterruptedNativeTurnRetry } from "../services/heartbeat/restart-interrupted-turn.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const RESUME_EXPIRED = "native_remote_recovery_lease_mismatch: stage=environment_resume field=lease_expired";
const ACQUIRE_EXPIRED = "native_remote_recovery_lease_mismatch: stage=environment_acquire field=lease_expired";
const RESUME_SENTINEL = "native_remote_recovery_lease_mismatch: stage=environment_resume field=workspace_sentinel";

describeEmbeddedPostgres("restart interrupted turn retry proofs", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restart-interrupted-turn-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const prefix = `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(authUsers).values({
      id: "responsible-user",
      name: "Responsible User",
      email: "responsible-user@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(companies).values({
      id: companyId,
      name: "Restart Proof",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalId: "responsible-user",
      principalType: "user",
      status: "active",
      membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Native Agent",
      role: "engineer",
      status: "idle",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Assigned work",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });
    return { companyId, agentId, issueId };
  }

  async function insertFailedRun(fixture: { companyId: string; agentId: string; issueId: string }, input: {
    error: string;
    retryOfRunId?: string;
    taskRetryRequestId?: string;
  }) {
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      runId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_assigned",
      status: "failed",
      payload: { issueId: fixture.issueId },
      requestedByActorType: "system",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      issueId: fixture.issueId,
      invocationSource: "assignment",
      status: "failed",
      runtimeMode: "native",
      error: input.error,
      wakeupRequestId,
      responsibleUserId: "responsible-user",
      retryOfRunId: input.retryOfRunId ?? null,
      finishedAt: new Date(),
      contextSnapshot: {
        issueId: fixture.issueId,
        wakeReason: "issue_assigned",
        ...(input.taskRetryRequestId ? { taskRetryRequestId: input.taskRetryRequestId } : {}),
      },
    });
    return runId;
  }

  it("requests one Retry for a system wake whose provider confirmed the resumed sandbox gone", async () => {
    const fixture = await seedFixture();
    const runId = await insertFailedRun(fixture, { error: RESUME_EXPIRED });
    const outcome = await requestInterruptedNativeTurnRetry(db, runId);
    expect(outcome).toMatchObject({ requested: true });
    const retries = await db.select({ key: agentWakeupRequests.idempotencyKey, payload: agentWakeupRequests.payload })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, fixture.companyId), eq(agentWakeupRequests.reason, "task_retry")));
    expect(retries).toHaveLength(1);
    expect(retries[0]!.key).toBe(`task-retry:restart-interrupted-turn:${runId}`);
    expect(retries[0]!.payload?.issueId).toBe(fixture.issueId);
  });

  it("does not treat a stale acquire-stage lease row as Runner-exit proof", async () => {
    const fixture = await seedFixture();
    const runId = await insertFailedRun(fixture, { error: ACQUIRE_EXPIRED });
    expect(await requestInterruptedNativeTurnRetry(db, runId)).toMatchObject({ requested: false, reason: "not_user_request" });
  });

  it("does not treat a resume-stage workspace-sentinel mismatch as Runner-exit proof", async () => {
    const fixture = await seedFixture();
    const runId = await insertFailedRun(fixture, { error: RESUME_SENTINEL });
    expect(await requestInterruptedNativeTurnRetry(db, runId)).toMatchObject({ requested: false, reason: "not_user_request" });
  });

  it("bounds the automatic continuation to one per retry chain", async () => {
    const fixture = await seedFixture();
    const firstRunId = await insertFailedRun(fixture, { error: RESUME_EXPIRED });
    const consumedRequestId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: consumedRequestId,
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "task_retry",
      status: "queued",
      idempotencyKey: `task-retry:restart-interrupted-turn:${firstRunId}`,
    });
    const secondRunId = await insertFailedRun(fixture, {
      error: RESUME_EXPIRED,
      retryOfRunId: firstRunId,
      taskRetryRequestId: consumedRequestId,
    });
    expect(await requestInterruptedNativeTurnRetry(db, secondRunId))
      .toMatchObject({ requested: false, reason: "automatic_retry_used" });
  });
});
