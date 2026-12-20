import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockRegistry = vi.hoisted(() => ({ getById: vi.fn(), getByKey: vi.fn() }));
const logActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/plugin-registry.js", () => ({ pluginRegistryService: () => mockRegistry }));
vi.mock("../services/plugin-lifecycle.js", () => ({ pluginLifecycleManager: () => ({}) }));
vi.mock("../services/activity-log.js", () => ({ logActivity }));
vi.mock("../services/live-events.js", () => ({ publishGlobalLiveEvent: vi.fn() }));

const pluginId = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const companyId = "33333333-3333-4333-8333-333333333333";

const plugin = {
  id: pluginId,
  pluginKey: "acme.cron",
  status: "ready",
  manifestJson: { id: "acme.cron", jobs: [{ jobKey: "sync", displayName: "Sync", schedule: "0 * * * *" }] },
};

const jobRow = {
  id: jobId,
  pluginId,
  jobKey: "sync",
  schedule: "0 * * * *",
  scheduleOverride: null,
  pausedByOperator: false,
  status: "active",
};

const [{ pluginRoutes }, { errorHandler }] = await Promise.all([
  import("../routes/plugins.js"),
  import("../middleware/index.js"),
]);

async function createApp(actor: Record<string, unknown>) {  const jobStore = {
    getJobByIdForPlugin: vi.fn(async () => jobRow),
    applyOverride: vi.fn(async (_id: string, patch: Record<string, unknown>) => ({
      ...jobRow,
      scheduleOverride: patch.scheduleOverride ?? null,
      schedule: (patch.scheduleOverride as string | undefined) ?? jobRow.schedule,
      status: patch.paused ? "paused" : "active",
    })),
  };
  const db = { select: () => ({ from: () => Promise.resolve([{ id: companyId }]) }) };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as typeof req.actor;
    next();
  });
  app.use("/api", pluginRoutes(db as never, { installPlugin: vi.fn() } as never, { scheduler: {}, jobStore } as never));
  app.use(errorHandler);
  return { app, jobStore };
}

const admin = { type: "board", userId: "u1", source: "session", isInstanceAdmin: true, companyIds: [companyId] };
const member = { type: "board", userId: "u2", source: "session", isInstanceAdmin: false, companyIds: [companyId] };

describe("PATCH /plugins/:pluginId/jobs/:jobId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegistry.getById.mockResolvedValue(plugin);
    mockRegistry.getByKey.mockResolvedValue(null);
  });

  it("rejects non-admins", async () => {
    const { app, jobStore } = await createApp(member);
    const res = await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({ paused: true });
    expect(res.status).toBe(403);
    expect(jobStore.applyOverride).not.toHaveBeenCalled();
  });

  it("applies a valid schedule override and records activity", async () => {
    const { app, jobStore } = await createApp(admin);
    const res = await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({ schedule: "*/15 * * * *" });
    expect(res.status).toBe(200);
    expect(jobStore.applyOverride).toHaveBeenCalledWith(jobId, { scheduleOverride: "*/15 * * * *" }, "0 * * * *");
    expect(res.body).toMatchObject({ schedule: "*/15 * * * *", defaultSchedule: "0 * * * *" });
    expect(logActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "plugin.job_override_updated",
      details: expect.objectContaining({ jobKey: "sync", change: "schedule", previousSchedule: "0 * * * *" }),
    }));
  });

  it("rejects invalid and too-frequent cron expressions", async () => {
    const { app, jobStore } = await createApp(admin);
    const invalid = await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({ schedule: "nope" });
    const frequent = await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({ schedule: "* * * * *" });
    expect(invalid.status).toBe(422);
    expect(frequent.status).toBe(422);
    expect(jobStore.applyOverride).not.toHaveBeenCalled();
  });

  it("pauses, resumes and resets", async () => {
    const { app, jobStore } = await createApp(admin);
    await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({ paused: true }).expect(200);
    await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({ paused: false }).expect(200);
    await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({ reset: true }).expect(200);
    expect(jobStore.applyOverride.mock.calls.map((call) => call[1])).toEqual([
      { paused: true },
      { paused: false },
      { scheduleOverride: null, paused: false },
    ]);
  });

  it("rejects empty and mixed bodies and unknown jobs", async () => {
    const { app, jobStore } = await createApp(admin);
    await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({}).expect(400);
    await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({ reset: true, paused: true }).expect(400);
    jobStore.getJobByIdForPlugin.mockResolvedValueOnce(null as never);
    await request(app).patch(`/api/plugins/${pluginId}/jobs/${jobId}`).send({ paused: true }).expect(404);
  });
});
