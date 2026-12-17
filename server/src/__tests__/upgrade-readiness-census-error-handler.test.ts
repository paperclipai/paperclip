import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { readUpgradeReadiness } from "../services/heartbeat/upgrade-readiness.js";

const captureExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("../sentry.js", () => ({ captureException: captureExceptionMock }));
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
  beforeEach(() => captureExceptionMock.mockReset());

  it("answers one miss with a 503 and reports only a repeated miss with no completed census between", async () => {
    const census = createApp();
    const first = await request(census.app).get("/readiness");
    expect(first.status).toBe(503);
    expect(first.body).toMatchObject({ code: "upgrade_readiness_census_unavailable" });
    expect(captureExceptionMock).not.toHaveBeenCalled();

    expect((await request(census.app).get("/readiness")).status).toBe(503);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0]?.[0]).toMatchObject({
      status: 503, details: { code: "upgrade_readiness_census_unavailable", consecutiveMisses: 2 } });

    census.complete();
    expect((await request(census.app).get("/readiness")).status).toBe(200);
    census.miss();
    expect((await request(census.app).get("/readiness")).status).toBe(503);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });
});
