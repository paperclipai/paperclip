import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  authUsers,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { eq, inArray } from "drizzle-orm";
import { CHAT_COMPLETION_WAKE_REASON } from "../services/chat-completion-delivery.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";

const recordedPhases = vi.hoisted(() => new Map<string, string[]>());

vi.mock("../services/heartbeat/preparation-timing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat/preparation-timing.js")>();
  return {
    createHeartbeatPreparationTiming: (runId: string) => {
      const timing = actual.createHeartbeatPreparationTiming(runId);
      return (async (phase, work) => {
        const list = recordedPhases.get(runId) ?? [];
        list.push(String(phase));
        recordedPhases.set(runId, list);
        return timing(phase, work);
      }) as typeof timing;
    },
  };
});

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("heartbeat post-queue gap and claimed-run prefetch", () => {
  let db: ReturnType<typeof createDb>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      db = createDb(externalDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("paperclip-post-queue-gap-");
      cleanupDb = started.cleanup;
      db = createDb(started.connectionString);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (createdCompanyIds.length > 0 && db) {
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(heartbeatRunEvents).where(inArray(heartbeatRunEvents.companyId, createdCompanyIds));
      await db.delete(activityLog).where(inArray(activityLog.companyId, createdCompanyIds));
      await db.delete(issueComments).where(inArray(issueComments.companyId, createdCompanyIds));
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
      await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, createdCompanyIds));
      await db.delete(agentRuntimeState).where(inArray(agentRuntimeState.companyId, createdCompanyIds));
      await db.delete(completionContracts).where(inArray(completionContracts.companyId, createdCompanyIds));
      await db.delete(issues).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(agents).where(inArray(agents.companyId, createdCompanyIds));
      await db.delete(companyMemberships).where(inArray(companyMemberships.companyId, createdCompanyIds));
      await db.delete(companies).where(inArray(companies.id, createdCompanyIds));
    }
    if (createdUserIds.length > 0 && db) {
      await db.delete(authUsers).where(inArray(authUsers.id, createdUserIds));
    }
    if (cleanupDb) await cleanupDb();
  });

  async function seedFixture(opts: { conversation?: boolean; wakeReason?: string } = {}) {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const commentId = randomUUID();
    const userId = `user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Post Queue User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Post Queue Gap Co",
      issuePrefix: `PQG${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Post Queue Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" },
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      })
      .returning();
    const [issue] = await db
      .insert(issues)
      .values({
        id: issueId,
        companyId,
        title: opts.conversation ? "Conversation thread" : "Task issue",
        status: "todo",
        assigneeAgentId: agentId,
        conversationAgentId: opts.conversation ? agentId : null,
        conversationUserId: opts.conversation ? userId : null,
        conversationState: opts.conversation ? "active" : null,
        visibility: "private",
        createdByUserId: userId,
        responsibleUserId: userId,
      })
      .returning();
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: userId,
      authorType: "user",
      origin: "comment",
      clientRequestId: `req-${commentId}`,
      body: "ping",
    });
    return { companyId, agentId, agent, issueId, issue, commentId, userId, wakeReason: opts.wakeReason ?? "issue_commented" };
  }

  it("invokes onClaimedRunPrefetch before executeRun while preserving the single-argument executeRun contract", async () => {
    const fixture = await seedFixture({ conversation: true });
    const callOrder: string[] = [];
    const prefetched: Array<{ runId: string; agentId: string; status: string }> = [];
    const executeRun = vi.fn(async (_runId: string) => {
      callOrder.push("executeRun");
    });

    const baseDeps = createHeartbeatQueueTestDependencies(db);
    baseDeps.getAgent.mockImplementation(async (id) =>
      db
        .select()
        .from(agents)
        .where(eq(agents.id, id))
        .then((rows) => rows[0] ?? null),
    );
    baseDeps.executeRun.mockImplementation(executeRun);
    const queue = createHeartbeatQueue(db, {
      ...baseDeps,
      onClaimedRunPrefetch: (run, agent) => {
        callOrder.push("onClaimedRunPrefetch");
        prefetched.push({ runId: run.id, agentId: agent.id, status: run.status });
      },
    });

    const run = await queue.enqueueWakeup(fixture.agentId, {
      source: "on_demand",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: fixture.issueId, commentId: fixture.commentId },
      contextSnapshot: { issueId: fixture.issueId, wakeCommentId: fixture.commentId, wakeReason: "issue_commented" },
    });
    expect(run).toBeTruthy();

    await Promise.all([...baseDeps.activeWakeupPromises, ...baseDeps.activeRunExecutionPromises]);
    expect(callOrder).toEqual(["onClaimedRunPrefetch", "executeRun"]);
    expect(prefetched).toEqual([{ runId: run!.id, agentId: fixture.agentId, status: "running" }]);
    expect(executeRun).toHaveBeenCalledTimes(1);
    expect(executeRun.mock.calls[0]).toEqual([run!.id]);
  });

  it("reuses prefetched run/agent/runtime_state and skips chat_completion and conversation phases on non-conversation wakes", async () => {
    const fixture = await seedFixture({ conversation: false });
    const sentinel = new Error("stop-before-native-runtime-selection");
    let reachedRuntimeSelection = false;
    const heartbeat = heartbeatService(db, {
      beforeNativeRuntimeSelection: async () => {
        reachedRuntimeSelection = true;
        throw sentinel;
      },
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "on_demand",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: fixture.issueId, commentId: fixture.commentId },
      contextSnapshot: { issueId: fixture.issueId, wakeCommentId: fixture.commentId, wakeReason: "issue_commented" },
    });
    expect(run).toBeTruthy();
    await heartbeat.drainActiveRunExecutions();

    expect(reachedRuntimeSelection).toBe(true);
    const phases = recordedPhases.get(run!.id) ?? [];
    expect(phases.filter((phase) => phase === "agent_read")).toHaveLength(1);
    expect(phases).not.toContain("runtime_state");
    expect(phases).not.toContain("chat_completion");
    expect(phases).not.toContain("conversation");
  });

  it("skips chat_completion while running conversation on ordinary conversation turns", async () => {
    const fixture = await seedFixture({ conversation: true });
    const sentinel = new Error("stop-before-native-runtime-selection");
    let reachedRuntimeSelection = false;
    const heartbeat = heartbeatService(db, {
      beforeNativeRuntimeSelection: async () => {
        reachedRuntimeSelection = true;
        throw sentinel;
      },
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "on_demand",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: fixture.issueId, commentId: fixture.commentId },
      contextSnapshot: { issueId: fixture.issueId, wakeCommentId: fixture.commentId, wakeReason: "issue_commented" },
    });
    expect(run).toBeTruthy();
    await heartbeat.drainActiveRunExecutions();

    expect(reachedRuntimeSelection).toBe(true);
    const phases = recordedPhases.get(run!.id) ?? [];
    expect(phases.filter((phase) => phase === "agent_read")).toHaveLength(1);
    expect(phases).not.toContain("runtime_state");
    expect(phases).not.toContain("chat_completion");
    expect(phases).toContain("conversation");
  });

  it("still runs chat_completion when wakeReason is chat_task_completed", async () => {
    const fixture = await seedFixture({ conversation: true, wakeReason: CHAT_COMPLETION_WAKE_REASON });
    const sentinel = new Error("stop-before-native-runtime-selection");
    const heartbeat = heartbeatService(db, {
      beforeNativeRuntimeSelection: async () => {
        throw sentinel;
      },
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "on_demand",
      triggerDetail: "system",
      reason: CHAT_COMPLETION_WAKE_REASON,
      payload: { issueId: fixture.issueId },
      contextSnapshot: { issueId: fixture.issueId, wakeReason: CHAT_COMPLETION_WAKE_REASON },
    });
    expect(run).toBeTruthy();
    await heartbeat.drainActiveRunExecutions();

    const phases = recordedPhases.get(run!.id) ?? [];
    expect(phases).toContain("chat_completion");
  });

  it("releases a prefetched claimed run back to queued if scheduling suppression activates right before executeRunAttempt", async () => {
    const fixture = await seedFixture({ conversation: true });
    const runtimeEnv: Record<string, string | undefined> = {};
    let reachedRuntimeSelection = false;
    const heartbeat = heartbeatService(db, {
      runtimeEnv,
      runStartHandover: {
        isYielding: () => {
          runtimeEnv.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "1";
          return false;
        },
        refreshIfStale: () => null,
      },
      beforeNativeRuntimeSelection: async () => {
        reachedRuntimeSelection = true;
      },
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "on_demand",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: fixture.issueId, commentId: fixture.commentId },
      contextSnapshot: { issueId: fixture.issueId, wakeCommentId: fixture.commentId, wakeReason: "issue_commented" },
    });
    expect(run).toBeTruthy();
    await heartbeat.drainActiveRunExecutions();

    expect(reachedRuntimeSelection).toBe(false);
    const [persisted] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(persisted?.status).toBe("queued");
  });
});
