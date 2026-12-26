import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { CENSUS_MISS_REPORT_AFTER_MS, readUpgradeReadiness } from "../services/heartbeat/upgrade-readiness.js";

const captureExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("../error-reporter.js", () => ({ reportServerError: captureExceptionMock }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => null }));

function createApp() {
  const timeout = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
  const failedQuery = Object.assign(new Error("Failed query: select ..."), { cause: timeout });
  let complete = false;
  const db = { transaction: async () => { if (complete) return []; throw failedQuery; } } as unknown as Db;
  const app = express();
  app.get("/readiness", async (_req, res) => {
    res.json(await readUpgradeReadiness(db, { activeRunIds: new Set(), counters: () => ({ activeRuns: 0, pendingWakes: 0, draining: false }) }));
  });
  app.use(errorHandler);
  return { app, complete: () => { complete = true; }, miss: () => { complete = false; } };
}

describe("upgrade readiness census budget misses", () => {
  beforeEach(() => {
    captureExceptionMock.mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => vi.useRealTimers());

  it("answers every miss with a 503 and reports only a streak that outlasts Cloud's short retries", async () => {
    const census = createApp();
    const start = Date.parse("2026-12-20T23:01:00.000Z");
    vi.setSystemTime(start);
    const first = await request(census.app).get("/readiness");
    expect(first.status).toBe(503);
    expect(first.body).toMatchObject({ code: "upgrade_readiness_census_unavailable" });
    // Cloud probes every five seconds: a stall that spans two probes is not a crash.
    vi.setSystemTime(start + 5_000);
    expect((await request(census.app).get("/readiness")).status).toBe(503);
    expect(captureExceptionMock).not.toHaveBeenCalled();

    for (let at = 10_000; at < CENSUS_MISS_REPORT_AFTER_MS; at += 5_000) {
      vi.setSystemTime(start + at);
      expect((await request(census.app).get("/readiness")).status).toBe(503);
    }
    expect(captureExceptionMock).not.toHaveBeenCalled();
    vi.setSystemTime(start + CENSUS_MISS_REPORT_AFTER_MS);
    expect((await request(census.app).get("/readiness")).status).toBe(503);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0]?.[0]).toMatchObject({ status: 503,
      details: { code: "upgrade_readiness_census_unavailable", consecutiveMisses: 13, missStreakMs: CENSUS_MISS_REPORT_AFTER_MS } });

    census.complete();
    expect((await request(census.app).get("/readiness")).status).toBe(200);
    census.miss();
    expect((await request(census.app).get("/readiness")).status).toBe(503);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });
});
