import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, approvals, assets, heartbeatRunEvents, heartbeatRuns, type createDb } from "@paperclipai/db";
import { logActivity } from "../services/activity-log.js";
import { attentionNeutralRunUpdate, attentionNeutralWakeupUpdate } from "../services/attention-live-invalidation.js";
import { attentionService, invalidateAttentionSummaryCache } from "../services/attention.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";
import { writeDeferredExecutionWait } from "../services/deferred-execution-wait.js";
import { publishLiveEvent } from "../services/live-events.js";
import { withQueuedCommentIdsInWakePayload } from "../services/issue-queued-comment-queue.js";
import { idleWorkSnapshot, subscribeIdleWorkSettled } from "../services/task-admission.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";
import { captureClientQueries } from "./helpers/query-plan.js";

function waitForIdleWorkSettled(): Promise<void> {
  if (idleWorkSnapshot().active === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = subscribeIdleWorkSettled(() => {
      unsubscribe();
      resolve();
    });
    if (idleWorkSnapshot().active === 0) {
      unsubscribe();
      resolve();
    }
  });
}

describeAttentionEmbeddedPostgres("attentionService summary SWR lifecycle", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => {
    db = h.db;
  });

  it("returns stale summary immediately without mutating caller Server-Timing, settles background refresh, and bypasses SWR on mutation", async () => {
    const { companyId } = await h.seedCompany("SWR");
    const userId = "owner-swr-service";
    await db.insert(approvals).values({
      companyId,
      type: "hire_agent",
      status: "pending",
      requestedByUserId: userId,
      payload: { name: "Agent One" },
    });

    let currentNow = Date.parse("2026-09-01T12:00:00.000Z");
    const svc = attentionService(db, { now: () => currentNow });

    const coldTiming = createAttentionReadTiming();
    const cold = await svc.summary(companyId, { userId, timing: coldTiming });
    expect(cold.countsBySourceKind.approval).toBe(1);
    expect(coldTiming.header()).toContain("attention_sources;");

    currentNow += 5_001;
    const staleTiming = createAttentionReadTiming();
    const stale = await svc.summary(companyId, { userId, timing: staleTiming });
    expect(stale.countsBySourceKind.approval).toBe(1);
    expect(stale.totalCount).toBe(cold.totalCount);
    expect(staleTiming.header()).not.toContain("attention_sources;");

    await waitForIdleWorkSettled();
    expect(staleTiming.header()).not.toContain("attention_sources;");

    const afterRefreshTiming = createAttentionReadTiming();
    const warmAfterRefresh = await svc.summary(companyId, { userId, timing: afterRefreshTiming });
    expect(warmAfterRefresh.countsBySourceKind.approval).toBe(1);
    expect(warmAfterRefresh.totalCount).toBe(cold.totalCount);
    expect(afterRefreshTiming.header()).not.toContain("attention_sources;");

    await db.insert(approvals).values({
      companyId,
      type: "hire_agent",
      status: "pending",
      requestedByUserId: userId,
      payload: { name: "Agent Two" },
    });
    invalidateAttentionSummaryCache(db, companyId);

    const postMutationTiming = createAttentionReadTiming();
    const postMutation = await svc.summary(companyId, { userId, timing: postMutationTiming });
    expect(postMutation.countsBySourceKind.approval).toBe(2);
    expect(postMutation.totalCount).toBe(cold.totalCount + 1);
    expect(postMutationTiming.header()).toContain("attention_sources;");
  });

  it("preserves warm summary cache across streaming heartbeatRunEvents inserts and invalidates on bounded retry exhaustion", async () => {
    const { companyId } = await h.seedCompany("HRE");
    const userId = "owner-hre-cache";
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Stream Worker",
        role: "engineer",
        status: "running",
      })
      .returning({ id: agents.id });
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent!.id,
        invocationSource: "on_demand",
        status: "running",
      })
      .returning({ id: heartbeatRuns.id });

    const [wakeup] = await db
      .insert(agentWakeupRequests)
      .values({ companyId, agentId: agent!.id, source: "on_demand", status: "deferred_issue_execution" })
      .returning({ id: agentWakeupRequests.id });

    let currentNow = Date.parse("2026-09-01T13:00:00.000Z");
    const svc = attentionService(db, { now: () => currentNow });

    const coldTiming = createAttentionReadTiming();
    const { queries: coldSummaryQueries } = await captureClientQueries(db, () =>
      svc.summary(companyId, { userId, timing: coldTiming }),
    );
    expect(coldSummaryQueries.length).toBeGreaterThan(0);
    expect(coldTiming.header()).toContain("attention_sources;");

    await db.insert(heartbeatRunEvents).values([
      {
        companyId,
        agentId: agent!.id,
        runId: run!.id,
        seq: 1,
        eventType: "item.completed",
        message: "stream chunk",
      },
      {
        companyId,
        agentId: agent!.id,
        runId: run!.id,
        seq: 2,
        eventType: "lifecycle",
        message: "turn started",
      },
    ]);

    await db.transaction((tx) => tx
      .update(heartbeatRuns)
      .set({ nextEventSeq: sql`${heartbeatRuns.nextEventSeq} + 1`, updatedAt: new Date(currentNow) })
      .where(eq(heartbeatRuns.id, run!.id)));
    await db
      .update(agents)
      .set({ lifecycleOperation: sql`${agents.lifecycleOperation}`, updatedAt: new Date(currentNow) })
      .where(eq(agents.id, agent!.id));
    await db
      .update(agentWakeupRequests)
      .set({ updatedAt: sql`${sql.placeholder("updatedAt")}` })
      .where(eq(agentWakeupRequests.id, sql.placeholder("id")))
      .prepare("attention_summary_wakeup_touch")
      .execute({ id: wakeup!.id, updatedAt: new Date(currentNow).toISOString() });
    await db.transaction((tx) => tx
      .update(heartbeatRuns)
      .set(attentionNeutralRunUpdate({ resultJson: { apiToolReceipts: {} } }))
      .where(eq(heartbeatRuns.id, run!.id)));
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, randomUUID()));
    await db
      .update(agents)
      .set({ status: "paused" })
      .where(eq(agents.id, sql.placeholder("id")))
      .prepare("attention_summary_empty_write")
      .execute({ id: randomUUID() });
    await db.transaction(async (tx) => {
      await tx.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, randomUUID())).returning();
    });

    currentNow += 500;
    const warmTiming = createAttentionReadTiming();
    await svc.summary(companyId, { userId, timing: warmTiming });
    expect(warmTiming.header()).not.toContain("attention_sources;");

    await db.insert(heartbeatRunEvents).values({
      companyId,
      agentId: agent!.id,
      runId: run!.id,
      seq: 3,
      eventType: "lifecycle",
      message: "Bounded retry exhausted after 3 scheduled attempts",
    });

    currentNow += 100;
    const invalidatedTiming = createAttentionReadTiming();
    await svc.summary(companyId, { userId, timing: invalidatedTiming });
    expect(invalidatedTiming.header()).toContain("attention_sources;");

    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, run!.id));
    currentNow += 100;
    const settledTiming = createAttentionReadTiming();
    await svc.summary(companyId, { userId, timing: settledTiming });
    expect(settledTiming.header()).toContain('attention_cleared;desc="');
    expect(settledTiming.header()).toContain("heartbeat_runs.update(status):all=1");
    expect(settledTiming.header()).toContain("attention_sources;");
  });

  it("preserves warm summary cache across asset.created uploads while invalidating on attention-affecting activity.logged events", async () => {
    const { companyId } = await h.seedCompany("AST");
    const userId = "owner-asset-cache";

    let currentNow = Date.parse("2026-09-01T14:00:00.000Z");
    const svc = attentionService(db, { now: () => currentNow });

    const coldTiming = createAttentionReadTiming();
    const { queries: coldSummaryQueries } = await captureClientQueries(db, () =>
      svc.summary(companyId, { userId, timing: coldTiming }),
    );
    expect(coldSummaryQueries.length).toBeGreaterThan(0);
    expect(coldTiming.header()).toContain("attention_sources;");

    const [asset] = await db
      .insert(assets)
      .values({
        companyId,
        provider: "local_disk",
        objectKey: `${companyId}/assets/general/${randomUUID()}-diagram.png`,
        contentType: "image/png",
        byteSize: 256,
        sha256: "a".repeat(64),
        originalFilename: "diagram.png",
        createdByUserId: userId,
      })
      .returning({ id: assets.id });

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: userId,
      action: "asset.created",
      entityType: "asset",
      entityId: asset!.id,
      details: {
        originalFilename: "diagram.png",
        contentType: "image/png",
        byteSize: 256,
      },
    });

    currentNow += 250;
    const warmAfterAssetTiming = createAttentionReadTiming();
    await svc.summary(companyId, { userId, timing: warmAfterAssetTiming });
    expect(warmAfterAssetTiming.header()).not.toContain("attention_sources;");

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: userId,
      action: "attention.transferred",
      entityType: "issue",
      entityId: randomUUID(),
      details: {
        sourceId: randomUUID(),
        transferredToUserId: "other-user",
      },
    });

    currentNow += 250;
    const controlInvalidationTiming = createAttentionReadTiming();
    await svc.summary(companyId, { userId, timing: controlInvalidationTiming });
    expect(controlInvalidationTiming.header()).toContain("attention_sources;");
    expect(controlInvalidationTiming.header()).toContain("event.activity.logged(attention.transferred)=1");
  });

  it("preserves warm summary cache across cost.reported, lease bookkeeping, session goal updates, run liveness writes, and wakeup comment coalescing", async () => {
    const { companyId } = await h.seedCompany("BK");
    const userId = "owner-bookkeeping-cache";
    const issueId = randomUUID();
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Bookkeeping Worker",
        role: "engineer",
        status: "running",
      })
      .returning({ id: agents.id });
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent!.id,
        invocationSource: "on_demand",
        status: "running",
      })
      .returning({ id: heartbeatRuns.id });
    const initialWakePayload = withQueuedCommentIdsInWakePayload({ issueId }, ["comment-1", "comment-2"]);
    const [wake] = await db
      .insert(agentWakeupRequests)
      .values({
        companyId,
        agentId: agent!.id,
        source: "automation",
        status: "deferred_issue_execution",
        payload: initialWakePayload,
      })
      .returning({ id: agentWakeupRequests.id });

    let currentNow = Date.parse("2026-09-01T15:00:00.000Z");
    const svc = attentionService(db, { now: () => currentNow });

    const coldTiming = createAttentionReadTiming();
    const { queries: coldSummaryQueries } = await captureClientQueries(db, () =>
      svc.summary(companyId, { userId, timing: coldTiming }),
    );
    expect(coldSummaryQueries.length).toBeGreaterThan(0);
    expect(coldTiming.header()).toContain("attention_sources;");

    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "cost_accounting",
      agentId: agent!.id,
      runId: run!.id,
      action: "cost.reported",
      entityType: "cost_event",
      entityId: randomUUID(),
      details: { costCents: 12 },
    });
    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "environment_orchestrator",
      agentId: agent!.id,
      runId: run!.id,
      action: "environment.lease_acquired",
      entityType: "environment_lease",
      entityId: randomUUID(),
      details: {},
    });
    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "environment_orchestrator",
      agentId: agent!.id,
      runId: run!.id,
      action: "environment.lease_released",
      entityType: "environment_lease",
      entityId: randomUUID(),
      details: {},
    });
    publishLiveEvent({
      companyId,
      type: "agent.session.goal.changed",
      payload: { issueId, agentId: agent!.id, goalStatusChanged: false },
    });
    await db
      .update(heartbeatRuns)
      .set({
        livenessState: "advanced",
        livenessReason: "completed",
        continuationAttempt: 0,
        lastUsefulActionAt: new Date(currentNow),
        nextAction: null,
        updatedAt: new Date(currentNow),
      })
      .where(eq(heartbeatRuns.id, run!.id));
    await db
      .update(agentWakeupRequests)
      .set({
        coalescedCount: sql`${agentWakeupRequests.coalescedCount} + 1`,
        claimedAt: new Date(currentNow),
        updatedAt: new Date(currentNow),
      })
      .where(eq(agentWakeupRequests.id, wake!.id));
    await db.transaction((tx) =>
      tx
        .update(agentWakeupRequests)
        .set(
          attentionNeutralWakeupUpdate({
            payload: withQueuedCommentIdsInWakePayload(initialWakePayload, ["comment-2"]),
            updatedAt: new Date(currentNow),
          }),
        )
        .where(eq(agentWakeupRequests.id, wake!.id)),
    );
    await writeDeferredExecutionWait(
      db,
      { companyId, requestId: wake!.id },
      { reason: "budget_paused", message: "Paused while waiting for budget" },
    );
    await writeDeferredExecutionWait(
      db,
      { companyId, requestId: wake!.id },
      { reason: "budget_paused", message: "Paused while waiting for budget", retryAt: "2026-09-01T15:05:00.000Z" },
    );
    await db.transaction((tx) =>
      tx
        .update(agentWakeupRequests)
        .set(
          attentionNeutralWakeupUpdate({
            payload: sql`coalesce(${agentWakeupRequests.payload}, '{}'::jsonb) - 'executionWait'`,
            updatedAt: new Date(currentNow),
          }),
        )
        .where(eq(agentWakeupRequests.id, wake!.id)),
    );
    for (const neutralMetadata of [
      { dotAssignmentFollowUp: { assignmentId: randomUUID(), commentIds: ["comment-2"] } },
      { museAssignmentFollowUp: { assignmentId: randomUUID(), commentIds: ["comment-2"] } },
      { githubSteering: { deliveryId: randomUUID(), commentIds: ["comment-2"] } },
      { queuedCommentInterrupt: { continuation: { runId: run!.id, commentIds: ["comment-2"] } } },
    ]) {
      await db.transaction((tx) =>
        tx
          .update(agentWakeupRequests)
          .set(
            attentionNeutralWakeupUpdate({
              payload: { ...initialWakePayload, ...neutralMetadata },
              updatedAt: new Date(currentNow),
            }),
          )
          .where(eq(agentWakeupRequests.id, wake!.id)),
      );
    }

    currentNow += 300;
    const warmTiming = createAttentionReadTiming();
    const { queries: warmSummaryQueries } = await captureClientQueries(db, () =>
      svc.summary(companyId, { userId, timing: warmTiming }),
    );
    expect(warmSummaryQueries).toHaveLength(0);
    expect(warmTiming.header()).not.toContain("attention_sources;");
    expect(warmTiming.header()).not.toContain("attention_cleared;");

    const warmTaskIndexTiming = createAttentionReadTiming();
    const { queries: warmTaskIndexQueries } = await captureClientQueries(db, () =>
      svc.taskIndex(companyId, { userId, timing: warmTaskIndexTiming }),
    );
    expect(warmTaskIndexQueries).toHaveLength(0);
    expect(warmTaskIndexTiming.header()).not.toContain("attention_sources;");
    expect(warmTaskIndexTiming.header()).not.toContain("attention_cleared;");

    // Negative control 1: budget threshold crossing activity still invalidates immediately.
    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "budget_service",
      action: "budget.soft_threshold_crossed",
      entityType: "budget_incident",
      entityId: randomUUID(),
      details: { amountObserved: 900, amountLimit: 1000 },
    });
    currentNow += 100;
    const afterBudgetTiming = createAttentionReadTiming();
    await svc.summary(companyId, { userId, timing: afterBudgetTiming });
    expect(afterBudgetTiming.header()).toContain("attention_sources;");
    expect(afterBudgetTiming.header()).toContain("event.activity.logged(budget.soft_threshold_crossed)=1");

    // Negative control 2: goal-status transitions still invalidate immediately.
    publishLiveEvent({
      companyId,
      type: "agent.session.goal.changed",
      payload: { issueId, agentId: agent!.id, goalStatusChanged: true },
    });
    currentNow += 100;
    const afterGoalStatusTiming = createAttentionReadTiming();
    await svc.summary(companyId, { userId, timing: afterGoalStatusTiming });
    expect(afterGoalStatusTiming.header()).toContain("attention_sources;");
    expect(afterGoalStatusTiming.header()).toContain("event.agent.session.goal.changed=1");

    // Negative control 3: unmarked wakeup payload writes still fail closed and invalidate.
    await db
      .update(agentWakeupRequests)
      .set({ payload: { issueId: randomUUID() }, updatedAt: new Date(currentNow) })
      .where(eq(agentWakeupRequests.id, wake!.id));
    currentNow += 100;
    const afterUnmarkedPayloadTiming = createAttentionReadTiming();
    await svc.summary(companyId, { userId, timing: afterUnmarkedPayloadTiming });
    expect(afterUnmarkedPayloadTiming.header()).toContain("attention_sources;");
    expect(afterUnmarkedPayloadTiming.header()).toContain("agent_wakeup_requests.update(payload)");
  });

  it("rejects invalid list pagination, sort, and activity boundaries upfront before running any SQL", async () => {
    const { companyId } = await h.seedCompany("VAL");
    const svc = attentionService(db);

    const { queries: validListQueries } = await captureClientQueries(db, () =>
      svc.list(companyId, { limit: 5 }),
    );
    expect(validListQueries.length).toBeGreaterThan(0);

    const invalidCases: Array<{
      options: Parameters<typeof svc.list>[1];
      message: RegExp;
    }> = [
      {
        options: { all: true, limit: 50 },
        message: /all requires a queue filter/,
      },
      {
        options: { all: true, allowUnscopedAll: true, limit: 50 },
        message: /all cannot be combined with cursor or limit/,
      },
      {
        options: { all: true, queue: "reviews", cursor: "abc" },
        message: /all cannot be combined with cursor or limit/,
      },
      {
        options: { limit: 0 },
        message: /limit must be an integer between 1 and/,
      },
      {
        options: { sort: "bogus" as never },
        message: /sort must be 'activity', 'decide', or 'priority'/,
      },
      {
        options: {
          activitySince: "2026-09-02T00:00:00.000Z",
          activityUntil: "2026-09-01T00:00:00.000Z",
        },
        message: /activitySince must be before or equal to activityUntil/,
      },
    ];

    for (const testCase of invalidCases) {
      const { queries } = await captureClientQueries(db, async () => {
        await expect(svc.list(companyId, testCase.options)).rejects.toThrow(testCase.message);
      });
      expect(queries).toHaveLength(0);
    }
  });
});
