import { beforeAll, expect, it } from "vitest";
import { approvals, type createDb } from "@paperclipai/db";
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
});
