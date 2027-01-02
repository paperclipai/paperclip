import type { Db } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED } from "../continuation-cause.js";
import * as controllerRecovery from "../native-runtime/native-controller-recovery.js";
import {
  deferResumedRunForPluginTaskCleanup,
  isRetryableNativePluginRecoveryCleanupPendingError,
  PLUGIN_TASK_CLEANUP_RESUME_MAX_DEFERRALS,
  PLUGIN_TASK_CLEANUP_RESUME_MAX_TOTAL_WAIT_MS,
  PLUGIN_TASK_CLEANUP_RESUME_RETRY_DELAYS_MS,
  PLUGIN_TASK_CLEANUP_RESUME_RETRY_MS,
  pluginTaskCleanupResumeRetryDelayMs,
} from "./plugin-task-cleanup-wait.js";

describe("plugin task cleanup wait backoff schedule", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function makeFakeDb(readDeferrals: () => number | undefined): Db {
    return {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              const count = readDeferrals();
              return count === undefined
                ? [{ contextSnapshot: {} }]
                : [{ contextSnapshot: { pluginTaskCleanupDeferrals: count } }];
            },
          }),
        }),
      }),
    } as unknown as Db;
  }

  it("recognizes only retryable native_plugin_recovery_termination_unconfirmed cleanup errors", () => {
    expect(isRetryableNativePluginRecoveryCleanupPendingError(null)).toBe(false);
    expect(isRetryableNativePluginRecoveryCleanupPendingError(new Error("other"))).toBe(false);
    expect(
      isRetryableNativePluginRecoveryCleanupPendingError({
        code: NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
        retryableCleanupPending: false,
      }),
    ).toBe(false);
    expect(
      isRetryableNativePluginRecoveryCleanupPendingError({
        code: NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
        retryableCleanupPending: true,
      }),
    ).toBe(true);
  });

  it("clamps out-of-range deferral indices to the bounded backoff schedule", () => {
    expect(PLUGIN_TASK_CLEANUP_RESUME_RETRY_DELAYS_MS).toEqual([30_000, 30_000, 45_000, 60_000, 60_000, 60_000]);
    expect(PLUGIN_TASK_CLEANUP_RESUME_MAX_DEFERRALS).toBe(6);
    expect(PLUGIN_TASK_CLEANUP_RESUME_RETRY_MS).toBe(30_000);
    expect(PLUGIN_TASK_CLEANUP_RESUME_MAX_TOTAL_WAIT_MS).toBe(285_000);
    expect(pluginTaskCleanupResumeRetryDelayMs(-1)).toBe(30_000);
    expect(pluginTaskCleanupResumeRetryDelayMs(Number.NaN)).toBe(30_000);
    expect(pluginTaskCleanupResumeRetryDelayMs(2)).toBe(45_000);
    expect(pluginTaskCleanupResumeRetryDelayMs(99)).toBe(60_000);
  });

  it("applies a bounded 6-step backoff schedule totaling 4m45s before refusing further deferrals", async () => {
    vi.useFakeTimers();
    const baseNow = new Date("2027-01-02T00:00:00.000Z");
    vi.setSystemTime(baseNow);

    const expectedScheduleMs = [30_000, 30_000, 45_000, 60_000, 60_000, 60_000];
    let deferrals = 0;
    const db = makeFakeDb(() => (deferrals === 0 ? undefined : deferrals));
    const deferSpy = vi
      .spyOn(controllerRecovery, "deferNativeRunForPluginTaskCleanup")
      .mockImplementation(async (_db, params) => {
        if (deferrals >= params.maxDeferrals) return "refused";
        deferrals += 1;
        return "deferred";
      });

    const retryableError = Object.assign(new Error(NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED), {
      code: NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
      retryableCleanupPending: true,
    });
    const scheduledDelays: number[] = [];
    const recordedDelays: number[] = [];
    const schedule = vi.fn((_runId: string, retryAt: Date) => {
      scheduledDelays.push(retryAt.getTime() - Date.now());
    });
    const record = vi.fn(async (retryAt: Date) => {
      recordedDelays.push(retryAt.getTime() - Date.now());
    });

    for (let step = 0; step < expectedScheduleMs.length; step++) {
      const outcome = await deferResumedRunForPluginTaskCleanup(db, {
        run: { id: "00000000-0000-4000-8000-000000000001", companyId: "00000000-0000-4000-8000-000000000002" },
        error: retryableError,
        restartRecovery: { leaseOwner: "controller-1" },
        schedule,
        record,
      });
      expect(outcome).toBe("deferred");
    }

    expect(scheduledDelays).toEqual(expectedScheduleMs);
    expect(recordedDelays).toEqual(expectedScheduleMs);
    expect(schedule).toHaveBeenLastCalledWith(
      "00000000-0000-4000-8000-000000000001",
      expect.any(Date),
      "restart",
    );

    const exhaustedOutcome = await deferResumedRunForPluginTaskCleanup(db, {
      run: { id: "00000000-0000-4000-8000-000000000001", companyId: "00000000-0000-4000-8000-000000000002" },
      error: retryableError,
      restartRecovery: { leaseOwner: "controller-1" },
      schedule,
      record,
    });
    expect(exhaustedOutcome).toBe("refused");
    expect(deferSpy).toHaveBeenCalledTimes(7);
    expect(schedule).toHaveBeenCalledTimes(6);
  });

  it("returns not_applicable without querying the database when leaseOwner is missing or error is not retryable", async () => {
    const select = vi.fn();
    const db = { select } as unknown as Db;
    const schedule = vi.fn();
    const record = vi.fn(async () => undefined);
    const retryableError = {
      code: NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
      retryableCleanupPending: true,
    };

    expect(
      await deferResumedRunForPluginTaskCleanup(db, {
        run: { id: "00000000-0000-4000-8000-000000000001", companyId: "00000000-0000-4000-8000-000000000002" },
        error: retryableError,
        schedule,
        record,
      }),
    ).toBe("not_applicable");
    expect(select).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });
});
