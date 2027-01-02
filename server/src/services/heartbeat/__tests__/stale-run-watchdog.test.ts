import { describe, it, expect, vi } from "vitest";
import { heartbeatRuns } from "@paperclipai/db";
import { createStaleRunWatchdog, STALE_RUN_MAX_AGE_MS } from "../stale-run-watchdog.js";

const fourHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
const recentRun = new Date();

function fakeRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    companyId: "company-1",
    agentId: "agent-1",
    status: "running",
    startedAt: fourHoursAgo,
    createdAt: fourHoursAgo,
    ...overrides,
  } as any;
}

function makeDb(rows: any[]) {
  const select = vi.fn(() => mockFrom(rows));
  return { select } as any;
}

function mockFrom(rows: any[]) {
  const from = vi.fn(() => mockWhere(rows));
  return { from } as any;
}

function mockWhere(rows: any[]) {
  const cutoff = Date.now() - STALE_RUN_MAX_AGE_MS;
  const where = vi.fn(() => Promise.resolve(rows.filter((r: any) => {
    if (r.status !== "running") return false;
    const started = r.startedAt ? new Date(r.startedAt).getTime() : null;
    const created = r.createdAt ? new Date(r.createdAt).getTime() : null;
    if (started != null && started < cutoff) return true;
    if (started == null && created != null && created < cutoff) return true;
    return false;
  })));
  return { where } as any;
}

describe("stale run watchdog", () => {
  it("cancels running runs older than 4h and requeues when retryable", async () => {
    const rows = [fakeRun({ startedAt: fourHoursAgo })];
    const db = makeDb(rows);
    const cancelRun = vi.fn(async () => ({}));
    const scheduleRetry = vi.fn(async () => ({ outcome: "scheduled" as const }));
    const postDiscord = vi.fn(async () => {});
    const watchdog = createStaleRunWatchdog({ db, cancelRun, scheduleRetry, postDiscord, now: () => new Date() });
    const result = await watchdog.sweep();
    expect(result.scanned).toBe(1);
    expect(result.cancelled).toBe(1);
    expect(result.requeued).toBe(1);
    expect(cancelRun).toHaveBeenCalledWith("run-1", "Stale run watchdog: run exceeded 4 hours", { errorCode: "stale_run", expectedStatus: "running" });
    expect(postDiscord).toHaveBeenCalled();
  });

  it("does not requeue when scheduleRetry is not scheduled", async () => {
    const rows = [fakeRun({ startedAt: fourHoursAgo })];
    const db = makeDb(rows);
    const cancelRun = vi.fn(async () => ({}));
    const scheduleRetry = vi.fn(async () => ({ outcome: "not_scheduled" as const, reason: "budget_spent" }));
    const postDiscord = vi.fn(async () => {});
    const watchdog = createStaleRunWatchdog({ db, cancelRun, scheduleRetry, postDiscord, now: () => new Date() });
    const result = await watchdog.sweep();
    expect(result.cancelled).toBe(1);
    expect(result.requeued).toBe(0);
  });

  it("ignores recently started runs", async () => {
    const rows = [fakeRun({ startedAt: recentRun })];
    const db = makeDb(rows);
    const cancelRun = vi.fn(async () => ({}));
    const scheduleRetry = vi.fn(async () => ({ outcome: "scheduled" as const }));
    const postDiscord = vi.fn(async () => {});
    const watchdog = createStaleRunWatchdog({ db, cancelRun, scheduleRetry, postDiscord, now: () => new Date() });
    const result = await watchdog.sweep();
    expect(result.scanned).toBe(0);
    expect(cancelRun).not.toHaveBeenCalled();
  });
});
