import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, approvals, heartbeatRunEvents, heartbeatRuns, type createDb } from "@paperclipai/db";
import { attentionNeutralRunUpdate } from "../services/attention-live-invalidation.js";
import { attentionService, invalidateAttentionSummaryCache } from "../services/attention.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";
import { idleWorkSnapshot, subscribeIdleWorkSettled } from "../services/task-admission.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";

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
    await svc.summary(companyId, { userId, timing: coldTiming });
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
});
