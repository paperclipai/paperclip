import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockRoutineService = vi.hoisted(() => ({
  classifyTriggerFire: vi.fn(),
  enqueueAcceptedFireDispatch: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockTrackRoutineCreated = vi.hoisted(() => vi.fn());
const mockGetTelemetryClient = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("../routes/authz.js", async () => vi.importActual("../routes/authz.js"));
  vi.doMock("../routes/agent-person-authz.js", () => ({
    agentPersonInCompany: async () => null,
    resolveAgentRequestTrust: async () => ({ kind: "standard" as const }),
    isRoutineReadableByRequest: async () => true,
    assertAgentCanMutateRoutines: async () => undefined,
  }));

  vi.doMock("@paperclipai/shared/telemetry", () => ({
    trackRoutineCreated: mockTrackRoutineCreated,
    trackErrorHandlerCrash: vi.fn(),
  }));

  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: mockGetTelemetryClient,
  }));

  vi.doMock("../services/access.js", () => ({
    accessService: () => mockAccessService,
  }));

  vi.doMock("../services/routines.js", () => ({
    routineService: () => mockRoutineService,
  }));

  vi.doMock("../services/activity-log.js", () => ({
    logActivity: mockLogActivity,
  }));

  vi.doMock("../services/index.js", () => ({
    accessService: () => mockAccessService,
    documentAnnotationService: () => ({}),
    logActivity: mockLogActivity,
    routineService: () => mockRoutineService,
  }));
}

async function loadRouteModules() {
  const { errorHandler } = await import("../middleware/error-handler.js");
  const { routineRoutes } = await import("../routes/routines.js");
  return { errorHandler, routineRoutes };
}

async function createApp(actor: Record<string, unknown>) {
  const { errorHandler, routineRoutes } = await loadRouteModules();
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", routineRoutes({} as any));
  app.use(errorHandler);
  return app;
}

describe("public routine trigger fire routes", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.doUnmock("@paperclipai/shared/telemetry");
    vi.doUnmock("../telemetry.js");
    vi.doUnmock("../services/access.js");
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../services/activity-log.js");
    vi.doUnmock("../services/routines.js");
    vi.doUnmock("../routes/routines.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockGetTelemetryClient.mockReturnValue({ track: vi.fn() });
  });

  afterEach(() => {
    vi.doUnmock("@paperclipai/shared/telemetry");
    vi.doUnmock("../telemetry.js");
    vi.doUnmock("../services/access.js");
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../services/activity-log.js");
    vi.doUnmock("../services/routines.js");
    vi.doUnmock("../routes/routines.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
  });

  it("forwards the Fireflies signature and exact raw JSON, answering 202 before dispatch", async () => {
    const app = await createApp({ type: "none" });
    const raw = '{ "event": "meeting.summarized", "meeting_id": "meeting-1", "timestamp": 1780000000000 }';
    const classified = {
      routine: { id: "routine-1", companyId: "company-1" },
      trigger: { id: "trigger-1" },
      hmacReplayKey: null, deliveryKey: null, payload: JSON.parse(raw), createdByRunId: null,
      meetingMetadata: true, testReceived: false,
    };
    mockRoutineService.classifyTriggerFire.mockResolvedValue(classified);
    let releaseDispatch!: () => void;
    const dispatchGate = new Promise<void>((resolve) => { releaseDispatch = resolve; });
    mockRoutineService.enqueueAcceptedFireDispatch.mockImplementation(() => {
      void dispatchGate.then(() => undefined);
      return null;
    });
    const res = await request(app).post("/api/routine-triggers/public/fireflies-public/fire")
      .set("Content-Type", "application/json").set("X-Hub-Signature", "sha256=fixture").send(raw);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "accepted", queued: true, triggerId: "trigger-1", test: false });
    expect(mockRoutineService.classifyTriggerFire).toHaveBeenCalledWith("fireflies-public", expect.objectContaining({
      firefliesSignatureHeader: "sha256=fixture", rawBody: Buffer.from(raw), payload: JSON.parse(raw),
    }));
    expect(mockRoutineService.enqueueAcceptedFireDispatch).toHaveBeenCalledWith(classified, { idempotencyScope: undefined });
    releaseDispatch();
    await dispatchGate;
  });

  it("awaits inline dispatch on queue overflow and reports queued=false", async () => {
    const app = await createApp({ type: "none" });
    const classified = {
      routine: { id: "routine-1", companyId: "company-1" },
      trigger: { id: "trigger-2" },
      hmacReplayKey: null, deliveryKey: null, payload: {}, createdByRunId: null, testReceived: false,
    };
    mockRoutineService.classifyTriggerFire.mockResolvedValue(classified);
    let dispatchResolved = false;
    mockRoutineService.enqueueAcceptedFireDispatch.mockImplementation(() => new Promise<void>((resolve) => {
      setTimeout(() => { dispatchResolved = true; resolve(); }, 20);
    }));
    const res = await request(app).post("/api/routine-triggers/public/overflow-public/fire")
      .set("Content-Type", "application/json").send("{}");
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "accepted", queued: false, triggerId: "trigger-2", test: false });
    expect(dispatchResolved).toBe(true);
  });

  it("answers test receipts and ignored classifications without enqueueing dispatch", async () => {
    const app = await createApp({ type: "none" });
    mockRoutineService.classifyTriggerFire.mockResolvedValueOnce({ ignored: true });
    let res = await request(app).post("/api/routine-triggers/public/ignored-public/fire")
      .set("Content-Type", "application/json").send("{}");
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "ignored", routineStarted: false, linkedIssueId: null });
    mockRoutineService.classifyTriggerFire.mockResolvedValueOnce({
      routine: { id: "routine-1", companyId: "company-1" }, trigger: { id: "trigger-3" },
      hmacReplayKey: null, deliveryKey: null, payload: {}, testReceived: true,
    });
    res = await request(app).post("/api/routine-triggers/public/test-public/fire")
      .set("Content-Type", "application/json").send("{}");
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "test_received", test: true, routineStarted: false, linkedIssueId: null });
    expect(mockRoutineService.enqueueAcceptedFireDispatch).not.toHaveBeenCalled();
  });
});
