import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  costEvents,
  activityLog,
  agents,
  agentRuntimeState,
  agentWakeupRequests,
  companies,
  authUsers,
  companyMemberships,
  companySkills,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  routines,
  routineRuns,
} from "@paperclipai/db";
import { createRoutineSchema } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { initializeRunIdentity } from "../services/run-identity.ts";
import { runningProcesses } from "../adapters/index.ts";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { issueService } from "../services/issues.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { routineService } from "../services/routines.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Responsible-user invariant test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function waitForRun(db: ReturnType<typeof createDb>, runId: string) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0] ?? null);
    if (run && run.status !== "queued" && run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0] ?? null);
}

async function deleteHeartbeatRunsAfterEvents(db: ReturnType<typeof createDb>) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await db.delete(heartbeatRunEvents);
    try {
      await db.delete(costEvents);
      await db.delete(heartbeatRuns);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        attempt < 4 &&
        message.includes("heartbeat_run_events_run_id_heartbeat_runs_id_fk")
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      throw error;
    }
  }
}

describeEmbeddedPostgres("heartbeat responsible-user invariant", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-responsible-user-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    const baseExecute = mockAdapterExecute.getMockImplementation()!;
    mockAdapterExecute.mockImplementation(async (...args: unknown[]) => {
      const context = (args[0] as { context?: Record<string, unknown> } | undefined)?.context;
      if (context?.wakeReason === "issue_disposition_repair" && typeof context.issueId === "string") {
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, context.issueId));
      }
      return baseExecute();
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    // Await every in-flight background heartbeat run to quiescence before the
    // deletes below. A wakeup claims a run and dispatches its execution
    // fire-and-forget, and that run can dispatch a follow-up wakeup, so a run or
    // wakeup can still write heartbeat_runs and issues rows when teardown starts
    // and would race the deletes. The shared drain also awaits an in-flight
    // wakeup that is still before run registration, which a plain run table
    // status poll cannot see.
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(routines);
    await deleteHeartbeatRunsAfterEvents(db);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  async function seedCompany() {
    const companyId = randomUUID();
    const ownerUserId = `owner-${randomUUID()}`;
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: ownerUserId,
    });
    await db.insert(authUsers).values({
      id: ownerUserId, name: "Company owner", email: `${ownerUserId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: ownerUserId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    return { companyId, ownerUserId, agentId };
  }

  it("dispatches saved work on readiness with company scoping and normal admission checks", async () => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    await db.update(agents).set({ status: "paused", lifecycleState: "verifying" }).where(eq(agents.id, agentId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "queued",
      invocationSource: "on_demand", contextSnapshot: { responsibleUserId: ownerUserId } }).returning();
    const driver = createLifecycleDriver(db, {} as never);
    const currentAgent = async () => (await db.select().from(agents).where(eq(agents.id, agentId)))[0];
    await driver.onReady!(await currentAgent());
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0].status).toBe("queued");

    await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(eq(agents.id, agentId));
    await heartbeat.resumeQueuedRunsForAgent(randomUUID(), agentId);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0].status).toBe("queued");

    await driver.onReady!(await currentAgent());
    expect(await waitForRun(db, run.id)).toMatchObject({ status: "succeeded", responsibleUserId: ownerUserId });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
  });

  it.each(["todo", "done"] as const)("dispatches an interrupted queue on a %s task under the clicking operator through the real startup path", async (status) => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const operatorId = `operator-${randomUUID()}`, issueId = randomUUID(), commentId = randomUUID(), queueId = randomUUID();
    await db.insert(authUsers).values({
      id: operatorId, name: "Clicking operator", email: `${operatorId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: operatorId,
      membershipRole: "operator", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Interrupted queue", status,
      assigneeAgentId: agentId, responsibleUserId: ownerUserId });
    await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorUserId: ownerUserId, body: "Continue the task" });
    await db.insert(agentWakeupRequests).values({ id: queueId, companyId, agentId,
      source: "automation", status: "deferred_issue_execution", requestedByActorType: "system",
      payload: { issueId, commentId, queuedCommentInterrupt: { actorId: operatorId, requestedAt: new Date().toISOString() },
        _paperclipWakeContext: { wakeCommentIds: [commentId], responsibleUserId: ownerUserId,
          retryOfRunId: randomUUID(), originIdentityContextId: randomUUID() } },
    });
    await heartbeat.resumeQueuedCommentInterrupt(companyId, queueId);
    const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, queueId));
    expect(receipt.status).toBe("coalesced");
    const completed = await waitForRun(db, receipt.runId!);
    expect(completed?.error).toBeNull();
    expect(completed).toMatchObject({ status: "succeeded", responsibleUserId: operatorId });
    expect(completed?.activeIdentityContextId).toBeTruthy();
    expect(completed?.contextSnapshot?.originIdentityContextId).toBeUndefined();
    expect(completed?.contextSnapshot?.retryOfRunId).toBeUndefined();
    expect(completed?.contextSnapshot?.wakeCommentIds).toEqual([commentId]);
    await heartbeat.resumeQueuedCommentInterrupt(companyId, queueId);
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    expect(runs.every(run => run.responsibleUserId === operatorId && run.status === "succeeded")).toBe(true);
    expect((await db.select().from(issueComments).where(eq(issueComments.id, commentId)))[0].authorUserId).toBe(ownerUserId);
  });

  it.each([
    { status: "cancelled", explicitSend: true, paused: false },
    { status: "done", explicitSend: false, paused: false },
    { status: "done", explicitSend: true, paused: true },
  ] as const)("keeps saved input held on $status with explicit Send=$explicitSend", async ({ status, explicitSend, paused }) => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const issueId = randomUUID(), commentId = randomUUID(), queueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Saved follow-up", status,
      assigneeAgentId: agentId, responsibleUserId: ownerUserId });
    await db.insert(issueComments).values({ id: commentId, companyId, issueId,
      authorUserId: ownerUserId, body: "Show the unread count as a number" });
    await db.insert(agentWakeupRequests).values({ id: queueId, companyId, agentId,
      source: "automation", reason: "issue_commented", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: ownerUserId,
      payload: { issueId, commentId, _paperclipWakeContext: { wakeCommentIds: [commentId] },
        ...(explicitSend ? { queuedCommentInterrupt: { actorId: ownerUserId, requestedAt: new Date().toISOString() } } : {}) },
    });
    if (paused) {
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
      await expect(heartbeat.resumeQueuedCommentInterrupt(companyId, queueId)).rejects.toThrow();
    } else if (explicitSend) await heartbeat.resumeQueuedCommentInterrupt(companyId, queueId);
    else await heartbeat.resumeExecutionWaitComments({ companyId, requestId: queueId });
    const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, queueId));
    expect(receipt).toMatchObject({ status: "deferred_issue_execution", runId: null });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toEqual([]);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0].status).toBe(status);
  });

  it("keeps a board manual wake under its caller even when it adopts someone else's queue", async () => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const operatorId = `operator-${randomUUID()}`, issueId = randomUUID(), commentId = randomUUID(), queueId = randomUUID();
    await db.insert(authUsers).values({
      id: operatorId, name: "Clicking operator", email: `${operatorId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: operatorId,
      membershipRole: "operator", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Manual wake", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: ownerUserId });
    await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorUserId: ownerUserId, body: "Pending work" });
    await db.insert(agentWakeupRequests).values({ id: queueId, companyId, agentId,
      source: "automation", reason: "issue_commented", status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: ownerUserId,
      payload: { issueId, commentId, _paperclipWakeContext: { wakeCommentIds: [commentId] } },
    });
    const run = await heartbeat.wakeup(agentId, { manualUserWake: true, source: "on_demand", triggerDetail: "manual",
      payload: { issueId }, requestedByActorType: "user", requestedByActorId: operatorId,
      contextSnapshot: { responsibleUserId: operatorId } });
    expect(run?.responsibleUserId).toBe(operatorId);
    const completed = await waitForRun(db, run!.id);
    expect(completed).toMatchObject({ status: "succeeded", responsibleUserId: operatorId });
    expect(completed?.contextSnapshot?.wakeCommentIds).toEqual([commentId]);
    expect(completed?.contextSnapshot?.queuedCommentSourceWakeIds).toEqual([queueId]);
    expect(completed?.wakeupRequestId).not.toBe(queueId);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect((await db.select().from(heartbeatRuns)).every(row => row.responsibleUserId === operatorId)).toBe(true);
  });

  it("keeps the clicking user when a manual wake merges into an older deferred receipt", async () => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const operatorId = `operator-${randomUUID()}`, issueId = randomUUID(), commentId = randomUUID(), queueId = randomUUID();
    await db.insert(authUsers).values({
      id: operatorId, name: "Clicking operator", email: `${operatorId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: operatorId,
      membershipRole: "operator", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Deferred manual wake", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: ownerUserId });
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const execute = mockAdapterExecute.getMockImplementation()!;
    mockAdapterExecute.mockImplementationOnce(async () => { await blocked; return execute(); });
    const first = await heartbeat.wakeup(agentId, { payload: { issueId },
      requestedByActorType: "user", requestedByActorId: ownerUserId });
    try {
      await vi.waitFor(() => expect(mockAdapterExecute).toHaveBeenCalled(), { timeout: 5_000 });
      await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorUserId: ownerUserId, body: "Pending work" });
      await db.insert(agentWakeupRequests).values({ id: queueId, companyId, agentId,
        source: "automation", reason: "issue_commented", status: "deferred_issue_execution",
        requestedByActorType: "user", requestedByActorId: ownerUserId,
        payload: { issueId, commentId, _paperclipWakeContext: { wakeCommentIds: [commentId] } },
      });
      expect(await heartbeat.wakeup(agentId, { manualUserWake: true, source: "on_demand", triggerDetail: "manual",
        payload: { issueId }, requestedByActorType: "user", requestedByActorId: operatorId,
        contextSnapshot: { responsibleUserId: operatorId } })).toBeNull();
      const [pending] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, queueId));
      expect(pending).toMatchObject({ requestedByActorType: "user", requestedByActorId: operatorId,
        payload: { manualUserWake: true } });
    } finally {
      finish();
    }
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const successors = (await db.select().from(heartbeatRuns)).filter(run => run.id !== first!.id);
    expect(successors.length).toBeGreaterThan(0);
    expect(successors.every(run => run.responsibleUserId === operatorId && run.status === "succeeded")).toBe(true);
    expect((await db.select().from(issueComments).where(eq(issueComments.id, commentId)))[0].authorUserId).toBe(ownerUserId);
  });

  it("starts an unscoped manual wake with its own user instead of joining another user's run", async () => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const operatorId = `operator-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: operatorId, name: "Clicking operator", email: `${operatorId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: operatorId,
      membershipRole: "operator", status: "active" });
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const execute = mockAdapterExecute.getMockImplementation()!;
    mockAdapterExecute.mockImplementationOnce(async () => { await blocked; return execute(); });
    const first = await heartbeat.wakeup(agentId, { manualUserWake: true, source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "user", requestedByActorId: ownerUserId });
    let second: Awaited<ReturnType<typeof heartbeat.wakeup>>;
    try {
      await vi.waitFor(() => expect(mockAdapterExecute).toHaveBeenCalled(), { timeout: 5_000 });
      second = await heartbeat.wakeup(agentId, { manualUserWake: true, source: "on_demand", triggerDetail: "manual",
        requestedByActorType: "user", requestedByActorId: operatorId });
      expect(second?.id).not.toBe(first!.id);
      expect(second?.responsibleUserId).toBe(operatorId);
    } finally {
      finish();
    }
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect(await waitForRun(db, second!.id)).toMatchObject({ status: "succeeded", responsibleUserId: operatorId });
    expect(await waitForRun(db, first!.id)).toMatchObject({ status: "succeeded", responsibleUserId: ownerUserId });
  });

  it.each(["taskRetryRequestId", "wakeReason"] as const)(
    "keeps adopted comment authors on an explicit task retry instead of the source run's user (marker: %s)",
    async (marker) => {
    const retryMarker = marker === "taskRetryRequestId"
      ? { taskRetryRequestId: randomUUID() }
      : { wakeReason: "task_retry" };
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const operatorId = `operator-${randomUUID()}`, issueId = randomUUID(), commentId = randomUUID();
    await db.insert(authUsers).values({
      id: operatorId, name: "Retrying operator", email: `${operatorId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: operatorId,
      membershipRole: "operator", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Retried task", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: ownerUserId });
    const [source] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed",
      invocationSource: "on_demand", contextSnapshot: { issueId } }).returning();
    await initializeRunIdentity(db, { companyId, runId: source.id, issueId,
      responsibleUserId: ownerUserId, cause: "dispatch" });
    await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorUserId: operatorId,
      body: "While retrying, also check the sidebar" });
    const [retry] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "queued",
      invocationSource: "on_demand", retryOfRunId: source.id,
      contextSnapshot: { issueId, ...retryMarker, wakeCommentIds: [commentId],
        responsibleUserId: ownerUserId } }).returning();
    await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(eq(agents.id, agentId));
    const driver = createLifecycleDriver(db, {} as never);
    const currentAgent = async () => (await db.select().from(agents).where(eq(agents.id, agentId)))[0];
    await driver.onReady!(await currentAgent());
    const completed = await waitForRun(db, retry.id);
    expect(completed?.error).toBeNull();
    expect(completed).toMatchObject({ status: "succeeded", responsibleUserId: operatorId });
  });

  it("denies a manual wake of another user's private conversation", async () => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Private conversation", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: ownerUserId, conversationAgentId: agentId, conversationUserId: ownerUserId, conversationState: "active" });
    await expect(heartbeat.wakeup(agentId, { manualUserWake: true, source: "on_demand", triggerDetail: "manual",
      payload: { issueId }, requestedByActorType: "user", requestedByActorId: "another-user" })).rejects.toThrow("conversation owner");
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
  });

  it("does not accept a caller-supplied manual-wake authority marker", async () => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const run = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "agent", requestedByActorId: agentId, payload: { manualUserWake: true },
      contextSnapshot: { responsibleUserId: ownerUserId } });
    expect((await waitForRun(db, run!.id))?.status).toBe("succeeded");
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, run!.wakeupRequestId!));
    expect(wake.payload?.manualUserWake).toBeUndefined();
  });

  it("uses the issue responsible user for automated dependency wakes without a message context", async () => {
    const { companyId, agentId } = await seedCompany();
    const issueResponsibleUserId = `issue-owner-${randomUUID()}`;
    const commenterUserId = `commenter-${randomUUID()}`;
    await db.insert(authUsers).values([issueResponsibleUserId, commenterUserId].map(id => ({ id, name: "Fixture user", email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() })));
    await db.insert(companyMemberships).values([issueResponsibleUserId, commenterUserId].map(principalId => ({ companyId, principalType: "user" as const, principalId, status: "active", membershipRole: "member" })));
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Issue-owned work",
      status: "todo",
      assigneeAgentId: agentId,
      responsibleUserId: issueResponsibleUserId,
    });

    const sourceRunIds: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
      const wakeReason = "issue_blockers_resolved";
      const run = await heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: wakeReason,
        payload: { issueId },
        requestedByActorType: "user",
        requestedByActorId: commenterUserId,
        contextSnapshot: { issueId, taskId: issueId, wakeReason },
      });
      expect(run).not.toBeNull();
      sourceRunIds.push(run!.id);
      const completed = await waitForRun(db, run!.id);
      expect(completed?.responsibleUserId).toBe(issueResponsibleUserId);
      expect(completed?.status).toBe("succeeded");
      // A terminal row can precede the execution's final queue/lease cleanup.
      // This test starts independent wakes, not a burst that may be deferred.
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
    }
    // The deliberately disposition-free adapter response schedules one bounded
    // repair per source run; the fixture records done on repair. Each retains its identity.
    const runs = await db.select().from(heartbeatRuns);
    const handoffs = runs.filter((run) => !sourceRunIds.includes(run.id));
    expect(handoffs).toHaveLength(3);
    expect(
      handoffs.map((run) => run.contextSnapshot?.retryOfRunId).sort(),
    ).toEqual(sourceRunIds.sort());
    for (const handoff of handoffs) {
      expect(handoff.contextSnapshot?.wakeReason).toBe(
        "issue_disposition_repair",
      );
      expect(handoff.responsibleUserId).toBe(issueResponsibleUserId);
      expect(handoff.status).toBe("succeeded");
    }
    expect(mockAdapterExecute).toHaveBeenCalledTimes(runs.length);
  });

  it.each([false, true])("attributes a chat wake without a second queue connection (isolated workspaces %s)", async (isolated) => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    await db.update(agents).set({ status: "paused", lifecycleState: "verifying" }).where(eq(agents.id, agentId));
    const commenter = randomUUID();
    await db.insert(authUsers).values({
      id: commenter, name: "Chat author", email: commenter + "@example.test", createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: commenter, membershipRole: "member", status: "active",
    });
    const [issue] = await db.insert(issues).values({
      companyId, title: "Chat admission", status: "in_review", conversationState: "waiting",
      assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: commenter, responsibleUserId: ownerUserId,
    }).returning();
    const [message] = await db.insert(issueComments).values({
      companyId, issueId: issue!.id, authorUserId: commenter, body: "Check the queue",
    }).returning();
    const settings = instanceSettingsService(db);
    const previous = (await settings.getExperimental()).enableIsolatedWorkspaces;
    const single = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await settings.updateExperimental({ enableIsolatedWorkspaces: isolated });
      const run = await Promise.race([
        heartbeatService(single).wakeup(agentId, {
          source: "on_demand", triggerDetail: "manual", reason: "issue_commented",
          requestedByActorType: "user", requestedByActorId: commenter,
          payload: { issueId: issue!.id, commentId: message!.id },
          contextSnapshot: { issueId: issue!.id, wakeCommentIds: [message!.id] },
        }),
        new Promise<never>((_, reject) => {
          // test-budget:allow-sleep: Bound the stalled checkout so the test can close its own pool.
          timer = setTimeout(() => reject(new Error("Chat admission stalled with one connection")), 5_000);
        }),
      ]);
      expect(run).toMatchObject({ status: "queued", responsibleUserId: commenter });
      expect(mockAdapterExecute).not.toHaveBeenCalled();
    } finally {
      clearTimeout(timer);
      await single.$client.end({ timeout: 1 });
      await settings.updateExperimental({ enableIsolatedWorkspaces: previous });
    }
  }, 15_000);

  it.each(["issue_commented"])(
    "uses the persisted message author for %s without changing issue ownership",
    async (wakeReason) => {
      const { companyId, agentId } = await seedCompany();
      const issueResponsibleUserId = `issue-owner-${randomUUID()}`;
      const commenterUserId = `commenter-${randomUUID()}`;
      await db.insert(authUsers).values([issueResponsibleUserId, commenterUserId].map(id => ({ id, name: "Fixture user", email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() })));
      await db.insert(companyMemberships).values([issueResponsibleUserId, commenterUserId].map(principalId => ({ companyId, principalType: "user" as const, principalId, status: "active", membershipRole: "member" })));
      const issueId = randomUUID();
      const commentId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Message-authored work",
        status: "todo",
        assigneeAgentId: agentId,
        responsibleUserId: issueResponsibleUserId,
      });
      await db.insert(issueComments).values({
        id: commentId,
        companyId,
        issueId,
        authorUserId: commenterUserId,
        body: `Current request for ${wakeReason}`,
      });

      const run = await heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: wakeReason,
        payload: { issueId, commentId },
        // Request metadata is not authority to replace the stored author.
        requestedByActorType: "user",
        requestedByActorId: `different-requester-${randomUUID()}`,
        contextSnapshot: { issueId, taskId: issueId, wakeReason },
      });

      expect(run).not.toBeNull();
      const completed = await waitForRun(db, run!.id);
      expect(completed?.status).toBe("succeeded");
      expect(completed?.responsibleUserId).toBe(commenterUserId);
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue?.responsibleUserId).toBe(issueResponsibleUserId);
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
      expect(runs.every(row => row.responsibleUserId === commenterUserId)).toBe(true);
      expect(mockAdapterExecute).toHaveBeenCalledTimes(runs.length);
    },
  );

  it("runs an assignment wake under the user who assigned an unassigned task to an agent", async () => {
    const { companyId, agentId } = await seedCompany();
    const creatorUserId = `creator-${randomUUID()}`;
    const assignerUserId = `assigner-${randomUUID()}`;
    await db.insert(authUsers).values([creatorUserId, assignerUserId].map(id => ({
      id, name: "Fixture user", email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    })));
    await db.insert(companyMemberships).values([creatorUserId, assignerUserId].map(principalId => ({
      companyId, principalType: "user" as const, principalId, status: "active", membershipRole: "member",
    })));

    const issuesSvc = issueService(db);
    const created = await issuesSvc.create(companyId, {
      title: "Filed unassigned by teammate",
      status: "todo",
      createdByUserId: creatorUserId,
    });
    expect(created.responsibleUserId).toBe(creatorUserId);

    const assigned = await issuesSvc.update(created.id, {
      assigneeAgentId: agentId,
      actorUserId: assignerUserId,
    });
    expect(assigned?.responsibleUserId).toBe(assignerUserId);

    const run = await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: created.id, mutation: "update" },
      requestedByActorType: "user",
      requestedByActorId: assignerUserId,
      contextSnapshot: { issueId: created.id, source: "issue.update" },
    });
    expect(run).not.toBeNull();
    const completed = await waitForRun(db, run!.id);
    expect(completed).toMatchObject({ status: "succeeded", responsibleUserId: assignerUserId });
  });

  it("uses the triggering user for manual UI/API runs", async () => {
    const { agentId } = await seedCompany();
    const triggeringUserId = `manual-${randomUUID()}`;
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      requestedByActorType: "user",
      requestedByActorId: triggeringUserId,
    });

    expect(run).not.toBeNull();
    const completed = await waitForRun(db, run!.id);
    expect(completed?.responsibleUserId).toBe(triggeringUserId);
  });

  it("launches a manual routine run with the caller's identity and selected agent", async () => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const callerUserId = `caller-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: callerUserId, name: "Manual caller", email: `${callerUserId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: callerUserId,
      membershipRole: "member", status: "active",
    });
    const [callerAgent] = await db.insert(agents).values({
      companyId, name: "Caller's agent", adapterType: "codex_local", status: "idle",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    }).returning();
    const svc = routineService(db, { heartbeat });
    const routine = await svc.create(companyId, createRoutineSchema.parse({
      title: "Shared routine", assigneeAgentId: agentId,
    }), { userId: ownerUserId });

    const run = await svc.runRoutine(routine.id, {
      source: "manual", assigneeAgentId: callerAgent.id,
    }, { userId: callerUserId });

    const [task] = await db.select().from(issues).where(eq(issues.id, run.linkedIssueId!));
    const [execution] = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, callerAgent.id),
    ));
    expect(task).toMatchObject({ responsibleUserId: callerUserId, assigneeAgentId: callerAgent.id });
    expect(run.responsibleUserId).toBe(callerUserId);
    expect(execution.responsibleUserId).toBe(callerUserId);
    const completed = await waitForRun(db, execution.id);
    expect(completed).toMatchObject({ status: "succeeded", responsibleUserId: callerUserId });
    const [savedRoutine] = await db.select().from(routines).where(eq(routines.id, routine.id));
    expect(savedRoutine.responsibleUserId).toBe(ownerUserId);
    const [savedRun] = await db.select().from(routineRuns).where(eq(routineRuns.id, run.id));
    expect(savedRun.responsibleUserId).toBe(callerUserId);
  });

  it("falls back to the company default for system-originated runs without an issue", async () => {
    const { agentId, ownerUserId } = await seedCompany();
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "scheduled_maintenance",
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: { wakeReason: "scheduled_maintenance" },
    });

    expect(run).not.toBeNull();
    const completed = await waitForRun(db, run!.id);
    expect(completed?.responsibleUserId).toBe(ownerUserId);
  });

  it("does not use an issue creator as an implicit responsible user for automated issue runs", async () => {
    const { companyId, agentId, ownerUserId } = await seedCompany();
    const creatorUserId = `creator-${randomUUID()}`;
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Creator is not credential owner",
      status: "todo",
      assigneeAgentId: agentId,
      createdByUserId: creatorUserId,
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: { issueId },
      requestedByActorType: "user",
      requestedByActorId: `commenter-${randomUUID()}`,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_blockers_resolved" },
    });
    expect(run).not.toBeNull();
    const completed = await waitForRun(db, run!.id);
    expect(completed?.responsibleUserId).toBe(ownerUserId);
    expect(completed?.responsibleUserId).not.toBe(creatorUserId);
  });

  it("fails automated issue dispatch instead of falling back to the issue creator when no default exists", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Creator-only",
      issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Creator-only issue",
      status: "todo",
      assigneeAgentId: agentId,
      createdByUserId: `creator-${randomUUID()}`,
    });

    await expect(heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId, commentId: randomUUID() },
      requestedByActorType: "user",
      requestedByActorId: `commenter-${randomUUID()}`,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
    })).rejects.toMatchObject({
      status: 422,
      details: { code: "responsible_user_unresolved" },
    });

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
    expect(runs).toHaveLength(0);
  });

  it("fails dispatch before creating a run when no responsible user can be resolved", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Ownerless",
      issuePrefix: `O${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
      permissions: {},
    });

    await expect(heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      requestedByActorType: "system",
    })).rejects.toMatchObject({
      status: 422,
      details: { code: "responsible_user_unresolved" },
    });

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
    expect(runs).toHaveLength(0);
  });
});
