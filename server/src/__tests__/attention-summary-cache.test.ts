import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttentionSummary, AttentionTaskIndex } from "@paperclipai/shared";
import {
  idleWorkSnapshot,
  startTaskDrain,
  stopTaskDrain,
} from "../services/task-admission.js";
import {
  buildAttentionSummaryCacheKey,
  DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS,
  DEFAULT_ATTENTION_SUMMARY_SWR_ERROR_BACKOFF_MS,
  DEFAULT_ATTENTION_SUMMARY_SWR_WINDOW_MS,
  invalidateAttentionSummaryCache,
  readAttentionSummaryWithSwr,
  readAttentionTaskIndexWithSwr,
  readSharedAttentionSummaryWithSwr,
} from "../services/attention-summary-cache.js";

function makeSummary(totalCount: number, nextSnoozeAt: string | null = null): AttentionSummary {
  return {
    companyId: "company-test",
    generatedAt: "2026-12-01T00:00:00.000Z",
    totalCount,
    deskBadgeCount: totalCount,
    countsBySourceKind: {
      approval: totalCount,
      decision: 0,
      issue_thread_interaction: 0,
      join_request: 0,
      recovery_action: 0,
      productivity_review: 0,
      blocker_attention: 0,
      review: 0,
      failed_run: 0,
      budget_alert: 0,
      agent_error_alert: 0,
    },
    viewCounts: {
      mine: totalCount,
      company: 0,
      unassigned: 0,
      all: totalCount,
      archived: 0,
    },
    nextSnoozeAt,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("attention summary actor cache key", () => {
  it("distinguishes MCP agent mutation receipts and admits their known actor keys", () => {
    const companyId = "company-test";
    const actor: Express.Request["actor"] = {
      type: "agent",
      source: "mcp_oauth",
      agentId: "agent-test",
      companyId,
      authorizingUserId: "user-test",
      mcpMutationReceiptId: "00000000-0000-4000-8000-000000000001",
    };
    const otherActor = { ...actor, mcpMutationReceiptId: "00000000-0000-4000-8000-000000000002" };
    const first = buildAttentionSummaryCacheKey(companyId, { actor });
    const second = buildAttentionSummaryCacheKey(companyId, { actor: otherActor });

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first).not.toBe(second);

    const unknownActor = { ...actor, unknownAuthority: "unknown" };
    expect(buildAttentionSummaryCacheKey(companyId, { actor: unknownActor })).toBeNull();
  });
});

describe("attention summary SWR cache", () => {
  afterEach(() => {
    stopTaskDrain();
  });

  it("returns cached summary immediately on same-generation stale hit and runs one trackIdleWork refresh", async () => {
    const fakeDb = {};
    const companyId = "company-swr-1";
    let nowMs = 1_000_000;
    let loadCount = 0;
    const bgGate = deferred<AttentionSummary>();

    const loadCold = vi.fn(async ({ background }: { background: boolean }) => {
      loadCount += 1;
      if (loadCount === 1) {
        expect(background).toBe(false);
        return makeSummary(2);
      }
      expect(background).toBe(true);
      return bgGate.promise;
    });

    const first = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(first.totalCount).toBe(2);
    expect(loadCount).toBe(1);

    nowMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 1;
    const beforeIdle = idleWorkSnapshot();

    const staleHit1 = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    const staleHit2 = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs + 100,
      loadColdSummary: loadCold,
    });

    expect(staleHit1.totalCount).toBe(2);
    expect(staleHit2.totalCount).toBe(2);
    expect(loadCount).toBe(2);
    expect(idleWorkSnapshot().active).toBe(beforeIdle.active + 1);

    bgGate.resolve(makeSummary(5));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(idleWorkSnapshot().active).toBe(beforeIdle.active);

    const refreshed = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs + 200,
      loadColdSummary: loadCold,
    });
    expect(refreshed.totalCount).toBe(5);
    expect(loadCount).toBe(2);
  });

  it("suppresses background refresh when isIdleTaskDrainActive is true", async () => {
    const fakeDb = {};
    const companyId = "company-swr-drain";
    let nowMs = 2_000_000;
    const loadCold = vi.fn(async () => makeSummary(3));

    await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(loadCold).toHaveBeenCalledTimes(1);

    startTaskDrain({ ttlMs: 60_000, purpose: "idle" });
    nowMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 500;

    const drainedHit = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(drainedHit.totalCount).toBe(3);
    expect(loadCold).toHaveBeenCalledTimes(1);
  });

  it("applies error backoff after a failed background refresh without unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const fakeDb = {};
      const companyId = "company-swr-backoff";
      let nowMs = 3_000_000;
      let calls = 0;

      const loadCold = vi.fn(async () => {
        calls += 1;
        if (calls === 1) return makeSummary(1);
        if (calls === 2) throw new Error("transient db timeout");
        return makeSummary(4);
      });

      await readAttentionSummaryWithSwr({
        db: fakeDb,
        companyId,
        options: { userId: "user-1" },
        now: () => nowMs,
        loadColdSummary: loadCold,
      });

      nowMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 1;
      const stale1 = await readAttentionSummaryWithSwr({
        db: fakeDb,
        companyId,
        options: { userId: "user-1" },
        now: () => nowMs,
        loadColdSummary: loadCold,
      });
      expect(stale1.totalCount).toBe(1);
      expect(calls).toBe(2);

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);

      nowMs += DEFAULT_ATTENTION_SUMMARY_SWR_ERROR_BACKOFF_MS - 1_000;
      const duringBackoff = await readAttentionSummaryWithSwr({
        db: fakeDb,
        companyId,
        options: { userId: "user-1" },
        now: () => nowMs,
        loadColdSummary: loadCold,
      });
      expect(duringBackoff.totalCount).toBe(1);
      expect(calls).toBe(2);

      nowMs += 1_500;
      const afterBackoff = await readAttentionSummaryWithSwr({
        db: fakeDb,
        companyId,
        options: { userId: "user-1" },
        now: () => nowMs,
        loadColdSummary: loadCold,
      });
      expect(afterBackoff.totalCount).toBe(1);
      expect(calls).toBe(3);

      await new Promise((resolve) => setTimeout(resolve, 10));
      const updated = await readAttentionSummaryWithSwr({
        db: fakeDb,
        companyId,
        options: { userId: "user-1" },
        now: () => nowMs + 100,
        loadColdSummary: loadCold,
      });
      expect(updated.totalCount).toBe(4);
      expect(calls).toBe(3);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("bypasses SWR immediately on invalidation and discards older-generation background writes", async () => {
    const fakeDb = {};
    const companyId = "company-swr-invalidation";
    let nowMs = 4_000_000;
    let calls = 0;
    const bgGate = deferred<AttentionSummary>();

    const loadCold = vi.fn(async ({ background }: { background: boolean }) => {
      calls += 1;
      if (calls === 1) return makeSummary(1);
      if (calls === 2) {
        expect(background).toBe(true);
        return bgGate.promise;
      }
      expect(background).toBe(false);
      return makeSummary(9);
    });

    await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });

    nowMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 1;
    const staleHit = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(staleHit.totalCount).toBe(1);
    expect(calls).toBe(2);

    invalidateAttentionSummaryCache(fakeDb, companyId);

    const postMutation = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(postMutation.totalCount).toBe(9);
    expect(calls).toBe(3);

    bgGate.resolve(makeSummary(1));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stillFresh = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs + 100,
      loadColdSummary: loadCold,
    });
    expect(stillFresh.totalCount).toBe(9);
    expect(calls).toBe(3);
  });

  it("keeps a cold read that took longer than the fresh window as a stale entry", async () => {
    let nowMs = 6_000_000;
    let calls = 0;
    const read = () => readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId: "company-swr-slow",
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: async () => {
        calls += 1;
        if (calls === 1) nowMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 1_000;
        return makeSummary(calls);
      },
    });
    const fakeDb = {};

    expect((await read()).totalCount).toBe(1);
    expect((await read()).totalCount).toBe(1);
    await vi.waitFor(async () => expect((await read()).totalCount).toBe(2));
    expect(calls).toBe(2);
  });

  it("bypasses SWR after staleUntilMs or nextSnoozeAt expires", async () => {
    const fakeDb = {};
    const companyId = "company-swr-expiry";
    let nowMs = 5_000_000;
    let calls = 0;

    const loadCold = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return makeSummary(1, new Date(nowMs + 10_000).toISOString());
      if (calls === 2) return makeSummary(2, null);
      return makeSummary(3, null);
    });

    const first = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(first.totalCount).toBe(1);

    nowMs += 10_001;
    const afterSnooze = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(afterSnooze.totalCount).toBe(2);
    expect(calls).toBe(2);

    nowMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + DEFAULT_ATTENTION_SUMMARY_SWR_WINDOW_MS + 1;
    const afterStaleWindow = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(afterStaleWindow.totalCount).toBe(3);
    expect(calls).toBe(3);
  });

  it("prevents an older background refresh crossing nextSnoozeAt from overwriting a newer foreground entry", async () => {
    const fakeDb = {};
    const companyId = "company-swr-snooze-race";
    let nowMs = 6_000_000;
    const snoozeAtIso = new Date(nowMs + 10_000).toISOString();
    const olderBgGate = deferred<AttentionSummary>();
    let calls = 0;

    const loadCold = vi.fn(async ({ background }: { background: boolean }) => {
      calls += 1;
      if (calls === 1) {
        expect(background).toBe(false);
        return makeSummary(1, snoozeAtIso);
      }
      if (calls === 2) {
        expect(background).toBe(true);
        return olderBgGate.promise;
      }
      expect(background).toBe(false);
      return makeSummary(7, null);
    });

    const initial = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(initial.totalCount).toBe(1);

    nowMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 1_000;
    const staleHit = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(staleHit.totalCount).toBe(1);
    expect(calls).toBe(2);

    nowMs += 5_000;
    const postSnoozeForeground = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: loadCold,
    });
    expect(postSnoozeForeground.totalCount).toBe(7);
    expect(calls).toBe(3);

    olderBgGate.resolve(makeSummary(1, snoozeAtIso));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const subsequent = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs + 100,
      loadColdSummary: loadCold,
    });
    expect(subsequent.totalCount).toBe(7);
    expect(calls).toBe(3);
  });

  it("prevents a superseded background refresh rejection from applying error backoff to a newer entry", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const fakeDb = {};
      const companyId = "company-swr-snooze-reject";
      let nowMs = 7_000_000;
      const snoozeAtIso = new Date(nowMs + 10_000).toISOString();
      const olderBgGate = deferred<AttentionSummary>();
      let calls = 0;

      const loadCold = vi.fn(async ({ background }: { background: boolean }) => {
        calls += 1;
        if (calls === 1) {
          expect(background).toBe(false);
          return makeSummary(1, snoozeAtIso);
        }
        if (calls === 2) {
          expect(background).toBe(true);
          return olderBgGate.promise;
        }
        if (calls === 3) {
          expect(background).toBe(false);
          return makeSummary(7, null);
        }
        expect(background).toBe(true);
        return makeSummary(8, null);
      });

      await readAttentionSummaryWithSwr({
        db: fakeDb,
        companyId,
        options: { userId: "user-1" },
        now: () => nowMs,
        loadColdSummary: loadCold,
      });

      nowMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 1_000;
      await readAttentionSummaryWithSwr({
        db: fakeDb,
        companyId,
        options: { userId: "user-1" },
        now: () => nowMs,
        loadColdSummary: loadCold,
      });
      expect(calls).toBe(2);

      nowMs += 5_000;
      const postSnooze = await readAttentionSummaryWithSwr({
        db: fakeDb,
        companyId,
        options: { userId: "user-1" },
        now: () => nowMs,
        loadColdSummary: loadCold,
      });
      expect(postSnooze.totalCount).toBe(7);
      expect(calls).toBe(3);

      olderBgGate.reject(new Error("superseded background failure"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);

      nowMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 1;
      const nextStale = await readAttentionSummaryWithSwr({
        db: fakeDb,
        companyId,
        options: { userId: "user-1" },
        now: () => nowMs,
        loadColdSummary: loadCold,
      });
      expect(nextStale.totalCount).toBe(7);
      expect(calls).toBe(4);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("upgrades summary-only cache entries on taskIndex demand and stores the upgraded taskIds", async () => {
    const fakeDb = {};
    const companyId = "company-swr-task-index-upgrade";
    let nowMs = 8_000_000;

    // 1. Populate cache via standalone summary-only reader (taskIds === null).
    const summaryOnlyLoader = vi.fn(async () => makeSummary(2));
    const plainSummary = await readAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdSummary: summaryOnlyLoader,
    });
    expect(plainSummary.totalCount).toBe(2);
    expect("taskIds" in plainSummary).toBe(false);

    // 2. readAttentionTaskIndexWithSwr bypasses the summary-only entry, runs taskIndexLoader once,
    // and writes the upgraded entry so a subsequent warm taskIndex read hits the cache with 0 extra loads.
    const taskIndexLoader = vi.fn(async () => ({
      ...makeSummary(2),
      taskIds: ["task-1", "task-2"],
    }));
    const upgradedIndex = await readAttentionTaskIndexWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs + 50,
      loadColdTaskIndex: taskIndexLoader,
    });
    expect(taskIndexLoader).toHaveBeenCalledTimes(1);
    expect(upgradedIndex.taskIds).toEqual(["task-1", "task-2"]);

    const warmUpgradedIndex = await readAttentionTaskIndexWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs + 100,
      loadColdTaskIndex: taskIndexLoader,
    });
    expect(taskIndexLoader).toHaveBeenCalledTimes(1);
    expect(warmUpgradedIndex.taskIds).toEqual(["task-1", "task-2"]);
  });

  it("coalesces concurrent taskIndex-first and shared summary reads in both directions without leaking taskIds", async () => {
    const fakeDb = {};
    const companyId = "company-swr-task-index-coalesce";
    const nowMs = 9_000_000;

    // Direction A: taskIndex starts first on an empty cache, shared summary joins in flight.
    const gateA = deferred<AttentionTaskIndex>();
    const loaderA = vi.fn(async () => gateA.promise);
    const pIndexFirst = readAttentionTaskIndexWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs,
      loadColdTaskIndex: loaderA,
    });
    const pSummaryJoins = readSharedAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs + 10,
      loadColdTaskIndex: loaderA,
    });
    expect(loaderA).toHaveBeenCalledTimes(1);
    gateA.resolve({ ...makeSummary(3), taskIds: ["task-a", "task-b", "task-c"] });
    const [resIndexA, resSummaryA] = await Promise.all([pIndexFirst, pSummaryJoins]);
    expect("taskIds" in resSummaryA).toBe(false);
    expect(resSummaryA.totalCount).toBe(3);
    expect(resIndexA.taskIds).toEqual(["task-a", "task-b", "task-c"]);

    // Direction B: shared summary starts first after invalidation, taskIndex joins in flight.
    invalidateAttentionSummaryCache(fakeDb, companyId);
    const gateB = deferred<AttentionTaskIndex>();
    const loaderB = vi.fn(async () => gateB.promise);
    const pSummaryFirst = readSharedAttentionSummaryWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs + 100,
      loadColdTaskIndex: loaderB,
    });
    const pIndexJoins = readAttentionTaskIndexWithSwr({
      db: fakeDb,
      companyId,
      options: { userId: "user-1" },
      now: () => nowMs + 110,
      loadColdTaskIndex: loaderB,
    });
    expect(loaderB).toHaveBeenCalledTimes(1);
    gateB.resolve({ ...makeSummary(2), taskIds: ["task-x", "task-y"] });
    const [resSummaryB, resIndexB] = await Promise.all([pSummaryFirst, pIndexJoins]);
    expect("taskIds" in resSummaryB).toBe(false);
    expect(resSummaryB.totalCount).toBe(2);
    expect(resIndexB.taskIds).toEqual(["task-x", "task-y"]);
  });
});
