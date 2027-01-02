import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  dotAgentBindings,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issueTreeHolds,
  issues,
} from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import {
  DATABASE_WORK_CHANNEL,
  enableDatabaseWorkNotifications,
} from "@paperclipai/db/work-signals";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  createRound2IntakeAdmitHarness,
  getRound2IntakeAdmitDatabaseSupport,
  type Round2IntakeAdmitHarness,
} from "./helpers/round2-intake-admit-fixture.js";

const { externalDatabaseUrl, supported } = await getRound2IntakeAdmitDatabaseSupport();

describe.skipIf(!supported)("Round 2 warm board-chat single-statement intake and admission guards", () => {
  let harness: Round2IntakeAdmitHarness;

  beforeAll(async () => {
    harness = await createRound2IntakeAdmitHarness(
      externalDatabaseUrl,
      "paperclip-warm-chat-intake-r2-",
    );
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await harness?.teardown();
  });

  async function seedWarmConversation(opts?: {
    targetDb?: ReturnType<typeof createDb>;
    maxConcurrentRuns?: number;
    adapterConfig?: Record<string, unknown>;
    withSeedDeliveredComment?: boolean;
  }) {
    const conn = opts?.targetDb ?? harness.db;
    const companyId = randomUUID();
    harness.createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const chatIssueId = randomUUID();
    const userId = `warm-chat-${randomUUID()}`;
    harness.createdUserIds.push(userId);

    await conn.insert(authUsers).values({
      id: userId,
      name: "Warm Chat User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const issuePrefix = `WCI${companyId.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
    await conn.insert(companies).values({
      id: companyId,
      name: "Warm Chat Co",
      issuePrefix,
    });
    await conn.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await conn.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm Chat Agent",
      role: "engineer",
      status: "idle",
      lifecycleState: "ready",
      adapterType: "paperclip_runner",
      adapterConfig: opts?.adapterConfig ?? { provider: "antigravity" },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: opts?.maxConcurrentRuns ?? 1 } },
    });
    const withSeed = opts?.withSeedDeliveredComment !== false;
    await conn.insert(issues).values({
      id: chatIssueId,
      companyId,
      identifier: `${issuePrefix}-1`,
      title: "Warm chat conversation",
      status: withSeed ? "in_review" : "todo",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: userId,
      conversationState: withSeed ? "waiting" : "active",
      visibility: "private",
      createdByUserId: userId,
      responsibleUserId: userId,
    });

    let seedCommentId: string | null = null;
    if (withSeed) {
      seedCommentId = randomUUID();
      await conn.insert(issueComments).values({
        id: seedCommentId,
        companyId,
        issueId: chatIssueId,
        authorUserId: userId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `seed-${seedCommentId}`,
        body: "prior turn",
      });
      await conn.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        status: "completed",
        idempotencyKey: `conversation-comment:${seedCommentId}`,
        requestedByActorType: "user",
        requestedByActorId: userId,
        payload: { issueId: chatIssueId, commentId: seedCommentId },
      });
    }

    return { companyId, agentId, chatIssueId, userId, seedCommentId };
  }

  function createBoardApp(
    conn: ReturnType<typeof createDb>,
    companyId: string,
    userId: string,
    hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]>,
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(conn, {} as never, { heartbeatOptions: hbOpts }));
    app.use(errorHandler);
    return app;
  }

  it("completes warm board-chat follow-up POST /api/issues/:id/comments -> direct-claim in <= 2 DB waits (0 BEGIN/COMMIT transactions) while preserving activity logging, idempotency, and pause holds", async () => {
    const { db, readCombinedMeter } = harness;
    const { companyId, agentId, chatIssueId, userId } = await seedWarmConversation({
      withSeedDeliveredComment: false,
    });

    let attemptSnapshot: {
      runId: string;
      meterAtAttempt: ReturnType<typeof readCombinedMeter>;
    } | null = null;
    let resolveAttempt!: (snap: {
      runId: string;
      meterAtAttempt: ReturnType<typeof readCombinedMeter>;
    }) => void;
    let attemptPromise = new Promise<{
      runId: string;
      meterAtAttempt: ReturnType<typeof readCombinedMeter>;
    }>((resolve) => {
      resolveAttempt = resolve;
    });

    const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
      runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
      onExecuteRunAttemptStart: async ({ runId }) => {
        const snap = { runId, meterAtAttempt: readCombinedMeter() };
        attemptSnapshot = snap;
        resolveAttempt(snap);
        return "stop_before_prepare" as const;
      },
    };
    const hb = heartbeatService(db, hbOpts);
    const app = createBoardApp(db, companyId, userId, hbOpts);

    try {
      await instanceSettingsService(db).getGeneral();
      await instanceSettingsService(db).getExperimental();
      const turn1Res = await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "First owner turn", clientRequestId: randomUUID() })
        .expect(201);
      expect(turn1Res.body.body).toBe("First owner turn");
      const turn1Attempt = await attemptPromise;
      await hb.drainActiveRunExecutions();
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, turn1Attempt.runId));
      await db
        .update(issues)
        .set({
          status: "in_review",
          conversationState: "waiting",
          executionRunId: null,
          checkoutRunId: null,
          executionLockedAt: null,
        })
        .where(eq(issues.id, chatIssueId));

      attemptSnapshot = null;
      attemptPromise = new Promise((resolve) => {
        resolveAttempt = resolve;
      });
      const warmClientRequestId = randomUUID();
      const beforeWarm = readCombinedMeter();
      const warmRes = await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Warm follow-up message", clientRequestId: warmClientRequestId })
        .expect(201);
      const warmAttempt = await attemptPromise;
      await hb.drainActiveRunExecutions();

      expect(attemptSnapshot).toBeTruthy();
      expect(warmAttempt.meterAtAttempt.waits - beforeWarm.waits).toBeLessThanOrEqual(2);
      expect(warmAttempt.meterAtAttempt.transactions - beforeWarm.transactions).toBe(0);

      const [commentActivity] = await db
        .select({ action: activityLog.action, details: activityLog.details })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, companyId),
            eq(activityLog.entityId, chatIssueId),
            eq(activityLog.action, "issue.comment_added"),
          ),
        )
        .then((rows) =>
          rows.filter(
            (r) => (r.details as Record<string, unknown> | null)?.commentId === warmRes.body.id,
          ),
        );
      expect(commentActivity?.action).toBe("issue.comment_added");

      const [lockedIssue] = await db
        .select({ executionRunId: issues.executionRunId, conversationState: issues.conversationState })
        .from(issues)
        .where(eq(issues.id, chatIssueId));
      expect(lockedIssue?.executionRunId).toBe(warmAttempt.runId);
      expect(lockedIssue?.conversationState).toBe("active");

      const runsBeforeRetry = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
      const retryRes = await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Warm follow-up message", clientRequestId: warmClientRequestId })
        .expect(201);
      expect(retryRes.body.id).toBe(warmRes.body.id);
      await hb.drainActiveRunExecutions();
      const runsAfterRetry = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
      expect(runsAfterRetry).toHaveLength(runsBeforeRetry.length);

      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, warmAttempt.runId));
      await db
        .update(issues)
        .set({
          status: "in_review",
          conversationState: "waiting",
          executionRunId: null,
          checkoutRunId: null,
          executionLockedAt: null,
        })
        .where(eq(issues.id, chatIssueId));
      await db.insert(issueTreeHolds).values({
        companyId,
        rootIssueId: chatIssueId,
        mode: "pause",
        status: "active",
        reason: "Paused for verification",
      });
      await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Blocked while paused", clientRequestId: randomUUID() })
        .expect(409);
    } finally {
      await hb.drainActiveRunExecutions();
    }
  });

  it("enforces maxConcurrentRuns across two independent DB connections when two warm chat comments race on different issues for the same agent", async () => {
    const { db, databaseUrl, createdCompanyIds, createdUserIds } = harness;
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const chatIssue1 = randomUUID();
    const chatIssue2 = randomUUID();
    const userId1 = `chat-race-1-${randomUUID()}`;
    const userId2 = `chat-race-2-${randomUUID()}`;
    createdUserIds.push(userId1, userId2);

    await db.insert(authUsers).values([
      {
        id: userId1,
        name: "Two Conn Race User 1",
        email: `${userId1}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: userId2,
        name: "Two Conn Race User 2",
        email: `${userId2}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await db.insert(companies).values({
      id: companyId,
      name: "Two Conn Race Co",
      issuePrefix: `TCR${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: userId1,
        status: "active",
        membershipRole: "owner",
      },
      {
        companyId,
        principalType: "user",
        principalId: userId2,
        status: "active",
        membershipRole: "owner",
      },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Single Slot Agent",
      role: "engineer",
      status: "idle",
      lifecycleState: "ready",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "antigravity" },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values([
      {
        id: chatIssue1,
        companyId,
        identifier: "TCR-1",
        title: "Warm chat 1",
        status: "in_review",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId1,
        conversationState: "waiting",
        visibility: "private",
        createdByUserId: userId1,
        responsibleUserId: userId1,
      },
      {
        id: chatIssue2,
        companyId,
        identifier: "TCR-2",
        title: "Warm chat 2",
        status: "in_review",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId2,
        conversationState: "waiting",
        visibility: "private",
        createdByUserId: userId2,
        responsibleUserId: userId2,
      },
    ]);
    for (const [issueId, ownerUserId] of [
      [chatIssue1, userId1],
      [chatIssue2, userId2],
    ] as const) {
      const seedCommentId = randomUUID();
      await db.insert(issueComments).values({
        id: seedCommentId,
        companyId,
        issueId,
        authorUserId: ownerUserId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `seed-${seedCommentId}`,
        body: "prior turn",
      });
      await db.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        status: "completed",
        idempotencyKey: `conversation-comment:${seedCommentId}`,
        requestedByActorType: "user",
        requestedByActorId: ownerUserId,
        payload: { issueId, commentId: seedCommentId },
      });
    }

    const db1 = createDb(databaseUrl, { maxConnections: 2 });
    const db2 = createDb(databaseUrl, { maxConnections: 2 });
    const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
      runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
      onExecuteRunAttemptStart: async () => "stop_before_prepare" as const,
    };
    const app1 = createBoardApp(db1, companyId, userId1, hbOpts);
    const app2 = createBoardApp(db2, companyId, userId2, hbOpts);
    try {
      await Promise.all([
        instanceSettingsService(db1).getGeneral(),
        instanceSettingsService(db1).getExperimental(),
        instanceSettingsService(db2).getGeneral(),
        instanceSettingsService(db2).getExperimental(),
      ]);

      const [res1, res2] = await Promise.all([
        request(app1)
          .post(`/api/issues/${chatIssue1}/comments`)
          .send({ body: "Concurrent warm turn A", clientRequestId: randomUUID() }),
        request(app2)
          .post(`/api/issues/${chatIssue2}/comments`)
          .send({ body: "Concurrent warm turn B", clientRequestId: randomUUID() }),
      ]);
      expect(res1.status).toBe(201);
      expect(res2.status).toBe(201);

      const agentRuns = await db
        .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
      expect(agentRuns).toHaveLength(2);
      expect(agentRuns.filter((r) => r.status === "running")).toHaveLength(1);
      expect(agentRuns.filter((r) => r.status === "queued")).toHaveLength(1);
    } finally {
      await heartbeatService(db1, hbOpts).drainActiveRunExecutions();
      await heartbeatService(db2, hbOpts).drainActiveRunExecutions();
      await db1.$client.end({ timeout: 1 });
      await db2.$client.end({ timeout: 1 });
    }
  });

  it("falls back cleanly across Drizzle error.cause 55P03 on held agent-row NOWAIT conflicts in warm board-chat intake", async () => {
    const { db, databaseUrl } = harness;
    const { companyId, agentId, chatIssueId, userId } = await seedWarmConversation();
    const holderDb = createDb(databaseUrl, { maxConnections: 1 });
    const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
      runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
      onExecuteRunAttemptStart: async () => "stop_before_prepare" as const,
    };
    const app = createBoardApp(db, companyId, userId, hbOpts);

    let releaseAgentHold!: () => void;
    const agentHoldGate = new Promise<void>((resolve) => {
      releaseAgentHold = resolve;
    });
    let resolveAgentHeld!: () => void;
    const agentHeldPromise = new Promise<void>((resolve) => {
      resolveAgentHeld = resolve;
    });

    try {
      const agentHoldPromise = holderDb.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)))
          .for("no key update");
        resolveAgentHeld();
        await agentHoldGate;
      });
      await agentHeldPromise;

      const prevChatTx = db.transaction;
      let chatFallbackEntered = 0;
      db.transaction = (async function (this: unknown, ...args: Parameters<typeof prevChatTx>) {
        chatFallbackEntered += 1;
        releaseAgentHold();
        return prevChatTx.apply(this, args);
      }) as typeof prevChatTx;

      try {
        const [, chatRes] = await Promise.all([
          agentHoldPromise,
          request(app)
            .post(`/api/issues/${chatIssueId}/comments`)
            .send({ body: "Warm turn during held agent row", clientRequestId: randomUUID() }),
        ]);
        expect(chatRes.status).toBe(201);
        expect(chatFallbackEntered).toBeGreaterThanOrEqual(1);
      } finally {
        releaseAgentHold();
        db.transaction = prevChatTx;
        await heartbeatService(db, hbOpts).drainActiveRunExecutions();
      }
    } finally {
      await holderDb.$client.end({ timeout: 1 });
    }
  });

  it("refreshes stale runStartHandover before warm board-chat admission and handles malformed rejected interaction commentId values safely", async () => {
    const { db, readCombinedMeter } = harness;
    const { companyId, agentId, chatIssueId, userId } = await seedWarmConversation();

    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: chatIssueId,
      kind: "ask_user_questions",
      status: "rejected",
      payload: {
        version: 1,
        questions: [
          {
            id: "q1",
            prompt: "Test?",
            selectionMode: "single",
            required: true,
            options: [{ id: "a", label: "A" }],
          },
        ],
      },
      result: { commentId: "not-a-valid-uuid" } as never,
    });

    let yielding = false;
    let refreshOnNextCheck = true;
    let refreshCalls = 0;
    let startedAttempts = 0;
    const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
      runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
      runStartHandover: {
        isYielding: () => yielding,
        refreshIfStale: () => {
          if (!refreshOnNextCheck) return null;
          refreshOnNextCheck = false;
          refreshCalls += 1;
          yielding = true;
          return Promise.resolve();
        },
      },
      onExecuteRunAttemptStart: async () => {
        startedAttempts += 1;
        return "stop_before_prepare" as const;
      },
    };
    const app = createBoardApp(db, companyId, userId, hbOpts);

    try {
      const res1 = await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Turn during handover yield", clientRequestId: randomUUID() })
        .expect(201);
      expect(res1.body.body).toBe("Turn during handover yield");
      expect(refreshCalls).toBeGreaterThanOrEqual(1);
      expect(startedAttempts).toBe(0);

      const runsAfterYield = await db
        .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
      expect(runsAfterYield).toHaveLength(1);
      expect(runsAfterYield[0]?.status).toBe("queued");

      await db
        .update(heartbeatRuns)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, runsAfterYield[0]!.id));
      await db
        .update(agentWakeupRequests)
        .set({ status: "completed", finishedAt: new Date() })
        .where(
          and(
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.runId, runsAfterYield[0]!.id),
          ),
        );

      yielding = false;
      const beforeWarm = readCombinedMeter();
      await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Warm turn with malformed rejected interaction", clientRequestId: randomUUID() })
        .expect(201);
      await heartbeatService(db, hbOpts).drainActiveRunExecutions();
      const afterWarm = readCombinedMeter();
      expect(startedAttempts).toBe(1);
      expect(afterWarm.transactions - beforeWarm.transactions).toBe(0);
    } finally {
      await heartbeatService(db, hbOpts).drainActiveRunExecutions();
    }
  });

  it("leaves bound agent chats to transactional admission and deduplicates a retry while pairing", async () => {
    const { db, readCombinedMeter } = harness;
    const bindingId = randomUUID();
    const { companyId, agentId, chatIssueId, userId } = await seedWarmConversation({
      adapterConfig: { provider: "grok_bot", externalBindingId: bindingId },
    });
    const start = vi.fn(async () => "stop_before_prepare" as const);
    const hbOpts = {
      runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
      onExecuteRunAttemptStart: start,
    };
    const hb = heartbeatService(db, hbOpts);
    const preflight = () => hb.readWarmBoardChatPreflight({
      issueId: chatIssueId,
      userId,
      checkInstanceAdmin: false,
    });
    expect(await preflight()).not.toBeNull();
    await db.insert(dotAgentBindings).values({
      id: bindingId,
      companyId,
      agentId,
      operatorId: userId,
      providerKind: "grok_bot",
      status: "pairing",
    });
    const before = readCombinedMeter();
    const candidate = await preflight();
    const after = readCombinedMeter();

    const app = createBoardApp(db, companyId, userId, hbOpts);
    const message = { body: "Follow-up while pairing", clientRequestId: randomUUID() };
    const send = () => request(app).post(`/api/issues/${chatIssueId}/comments`).send(message).expect(201);
    const first = await send();
    const retry = await send();
    await hb.drainActiveRunExecutions();
    expect(retry.body.id).toBe(first.body.id);
    expect(start).not.toHaveBeenCalled();
    const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, chatIssueId)));
    expect(runs).toEqual([{ status: "queued" }]);
    expect(after.waits - before.waits).toBe(1);
    expect(candidate).toBeNull();
  });

  it("rejects warm CTE direct-claim and falls back when a running external-agent run exists even if maxConcurrentRuns > 1", async () => {
    const { db } = harness;
    const { companyId, agentId, chatIssueId, userId } = await seedWarmConversation({
      maxConcurrentRuns: 2,
    });

    // Seed another issue and an active external-driver (`openai_dot_mcp`) running run for the same agent
    // without binding/hold/assignment rows so only `hasClaimed` detects the external overlap.
    const otherIssueId = randomUUID();
    const externalRunId = randomUUID();
    await db.insert(issues).values({
      id: otherIssueId,
      companyId,
      identifier: `WCIEXT-${otherIssueId.slice(0, 8).toUpperCase()}`,
      title: "Other active external task",
      status: "in_progress",
      assigneeAgentId: agentId,
      visibility: "private",
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    await db.insert(heartbeatRuns).values({
      id: externalRunId,
      companyId,
      agentId,
      issueId: otherIssueId,
      status: "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      responsibleUserId: userId,
      runtimeMode: "native",
      driverKind: "openai_dot_mcp",
      contextSnapshot: { issueId: otherIssueId },
    });

    let startedAttempts = 0;
    const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
      runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
      onExecuteRunAttemptStart: async () => {
        startedAttempts += 1;
        return "stop_before_prepare" as const;
      },
    };
    const app = createBoardApp(db, companyId, userId, hbOpts);

    let fallbackTransactions = 0;
    const prevTx = db.transaction;
    db.transaction = (async function (this: unknown, ...args: Parameters<typeof prevTx>) {
      fallbackTransactions += 1;
      return prevTx.apply(this, args);
    }) as typeof prevTx;

    try {
      await request(app)
        .post(`/api/issues/${chatIssueId}/comments`)
        .send({ body: "Blocked from concurrent claim by live external run", clientRequestId: randomUUID() })
        .expect(201);
      await heartbeatService(db, hbOpts).drainActiveRunExecutions();
    } finally {
      db.transaction = prevTx;
      await heartbeatService(db, hbOpts).drainActiveRunExecutions();
    }

    // Warm CTE rejected admission and fell back to the full transactional path,
    // which caught external_agent_overlap and queued the new run rather than starting a 2nd running run.
    expect(fallbackTransactions).toBeGreaterThanOrEqual(1);
    expect(startedAttempts).toBe(0);
    const chatRuns = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, chatIssueId)));
    expect(chatRuns).toHaveLength(1);
    expect(chatRuns[0]?.status).toBe("queued");
  });

  it("returns 1 CTE row when DB work notifications are enabled and safely handles non-UUID wakeup idempotency keys without casting uc.id", async () => {
    const { databaseUrl } = harness;
    const notifyDb = createDb(databaseUrl);
    const listener = createDb(databaseUrl, { maxConnections: 1 });
    enableDatabaseWorkNotifications(notifyDb);

    const receivedPayloads: Array<{ topic: string; hints?: string[] }> = [];
    const listenSub = await listener.$client.listen(DATABASE_WORK_CHANNEL, (payload) => {
      receivedPayloads.push(JSON.parse(payload) as { topic: string; hints?: string[] });
    });

    try {
      const { companyId, agentId, chatIssueId, userId, seedCommentId } = await seedWarmConversation({
        targetDb: notifyDb,
      });

      await notifyDb.insert(agentWakeupRequests).values([
        {
          id: randomUUID(),
          companyId,
          agentId,
          source: "on_demand",
          triggerDetail: "manual",
          reason: "issue_commented",
          status: "completed",
          idempotencyKey: "task-retry:not-a-uuid",
          requestedByActorType: "user",
          requestedByActorId: userId,
        },
        {
          id: randomUUID(),
          companyId,
          agentId,
          source: "on_demand",
          triggerDetail: "manual",
          reason: "issue_commented",
          status: "completed",
          idempotencyKey: "conversation-comment:not-a-valid-uuid",
          requestedByActorType: "user",
          requestedByActorId: userId,
        },
        {
          id: randomUUID(),
          companyId,
          agentId,
          source: "on_demand",
          triggerDetail: "manual",
          reason: "issue_commented",
          status: "completed",
          idempotencyKey: `conversation-comment:${seedCommentId}:extra`,
          requestedByActorType: "user",
          requestedByActorId: userId,
        },
      ]);

      const observedChatCteRowCounts: number[] = [];
      const origPrimaryExecute = notifyDb.execute.bind(notifyDb);
      const primarySpy = vi
        .spyOn(notifyDb, "execute")
        .mockImplementation((async (...args: Parameters<typeof origPrimaryExecute>) => {
          const res = await origPrimaryExecute(...args);
          const rows = Array.isArray(res)
            ? res
            : ((res as { rows?: unknown[] } | null | undefined)?.rows ?? []);
          if (
            rows.length > 0 &&
            typeof rows[0] === "object" &&
            rows[0] !== null &&
            "activity__id" in (rows[0] as Record<string, unknown>)
          ) {
            observedChatCteRowCounts.push(rows.length);
          }
          return res;
        }) as typeof notifyDb.execute);

      let claimedRunId: string | null = null;
      const hbOpts: NonNullable<Parameters<typeof heartbeatService>[1]> = {
        runtimeEnv: { PAPERCLIP_IN_WORKTREE: "false" },
        onExecuteRunAttemptStart: async ({ runId }) => {
          claimedRunId = runId;
          return "stop_before_prepare" as const;
        },
      };
      const app = createBoardApp(notifyDb, companyId, userId, hbOpts);

      try {
        await request(app)
          .post(`/api/issues/${chatIssueId}/comments`)
          .send({ body: "Warm turn with DB notifications enabled", clientRequestId: randomUUID() })
          .expect(201);
        await heartbeatService(notifyDb, hbOpts).drainActiveRunExecutions();
        await vi.waitFor(
          () =>
            expect(
              receivedPayloads
                .filter((p) => JSON.stringify(p.hints ?? []).includes(chatIssueId))
                .map((p) => p.topic),
            ).toEqual(
              expect.arrayContaining([
                DELIVERY_QUEUES.mcpEvents,
                DELIVERY_QUEUES.chatRunMilestones,
              ]),
            ),
          { timeout: 5_000 },
        );
      } finally {
        primarySpy.mockRestore();
      }

      expect(claimedRunId).toBeTruthy();
      expect(observedChatCteRowCounts).toEqual([1]);
      expect(
        receivedPayloads.filter((p) => {
          const serializedHints = JSON.stringify(p.hints ?? []);
          return serializedHints.includes(companyId) || serializedHints.includes(chatIssueId);
        }).length,
      ).toBeGreaterThan(5);

      await notifyDb
        .update(issues)
        .set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null })
        .where(eq(issues.id, chatIssueId));
      await notifyDb
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, claimedRunId!));

      const undeliveredCommentId = randomUUID();
      await notifyDb.insert(issueComments).values({
        id: undeliveredCommentId,
        companyId,
        issueId: chatIssueId,
        authorUserId: userId,
        authorType: "user",
        origin: "comment",
        clientRequestId: `undeliv-${undeliveredCommentId}`,
        body: "undelivered user comment with suffixed wake key",
      });
      await notifyDb.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        status: "completed",
        idempotencyKey: `conversation-comment:${undeliveredCommentId}:extra`,
        requestedByActorType: "user",
        requestedByActorId: userId,
      });

      let fallbackTransactions = 0;
      const prevTx = notifyDb.transaction;
      notifyDb.transaction = (async function (this: unknown, ...args: Parameters<typeof prevTx>) {
        fallbackTransactions += 1;
        return prevTx.apply(this, args);
      }) as typeof prevTx;
      try {
        await request(app)
          .post(`/api/issues/${chatIssueId}/comments`)
          .send({ body: "Follow-up blocked by undelivered comment", clientRequestId: randomUUID() })
          .expect(201);
        await heartbeatService(notifyDb, hbOpts).drainActiveRunExecutions();
      } finally {
        notifyDb.transaction = prevTx;
      }
      expect(fallbackTransactions).toBeGreaterThanOrEqual(1);
    } finally {
      await listenSub.unlisten();
      await notifyDb.$client.end({ timeout: 1 });
      await listener.$client.end({ timeout: 1 });
    }
  });
});
