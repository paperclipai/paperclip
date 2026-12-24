import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { DEFAULT_AGENT_OBSERVABILITY_CAPTURE } from "@paperclipai/shared";

const mockCanManageAiConnections = vi.fn();
const mockSettings = vi.fn();
const mockConfigure = vi.fn();
const mockRemove = vi.fn();
const mockResolve = vi.fn();
const mockRecordTest = vi.fn();
const mockTestAgentObservability = vi.fn();

vi.mock("../routes/ai-connections.js", () => ({
  canManageAiConnections: (...args: unknown[]) => mockCanManageAiConnections(...args),
}));

vi.mock("../services/agent-observability.js", () => ({
  agentObservabilityService: () => ({
    settings: (...args: unknown[]) => mockSettings(...args),
    configure: (...args: unknown[]) => mockConfigure(...args),
    remove: (...args: unknown[]) => mockRemove(...args),
    resolve: (...args: unknown[]) => mockResolve(...args),
    recordTest: (...args: unknown[]) => mockRecordTest(...args),
  }),
}));

vi.mock("../services/agent-observability-test.js", () => ({
  testAgentObservability: (...args: unknown[]) => mockTestAgentObservability(...args),
}));

import { errorHandler } from "../middleware/index.js";
import { agentObservabilityRoutes } from "../routes/agent-observability.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as typeof req.actor;
    next();
  });
  app.use("/api", agentObservabilityRoutes({} as Db));
  app.use(errorHandler);
  return app;
}

describe("agentObservabilityRoutes performance and RBAC deduplication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("overlaps canManageAiConnections and service.settings on GET /observability", async () => {
    const companyId = randomUUID();
    const manageGate = deferred<boolean>();
    const settingsGate = deferred<{ revision: string; enabled: boolean }>();
    mockCanManageAiConnections.mockReturnValue(manageGate.promise);
    mockSettings.mockReturnValue(settingsGate.promise);

    const app = createTestApp({
      type: "board",
      userId: "user-1",
      source: "session",
      companyIds: [companyId],
    });

    const responsePromise = request(app)
      .get(`/api/companies/${companyId}/observability`)
      .then((res) => res);

    await vi.waitFor(() => {
      expect(mockCanManageAiConnections).toHaveBeenCalledTimes(1);
      expect(mockSettings).toHaveBeenCalledTimes(1);
    });

    const expectedSettings = { revision: "rev-1", enabled: true };
    settingsGate.resolve(expectedSettings);
    manageGate.resolve(true);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ canManage: true, settings: expectedSettings });
  });

  it("returns null settings without leaking when canManage is false, including if settings rejects", async () => {
    const companyId = randomUUID();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      mockCanManageAiConnections.mockResolvedValueOnce(false);
      mockSettings.mockResolvedValueOnce({ revision: "secret-rev", enabled: true });

      const app = createTestApp({
        type: "board",
        userId: "viewer-1",
        source: "session",
        companyIds: [companyId],
      });

      const first = await request(app).get(`/api/companies/${companyId}/observability`);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ canManage: false, settings: null });

      mockCanManageAiConnections.mockResolvedValueOnce(false);
      mockSettings.mockRejectedValueOnce(new Error("db settings read failed"));

      const second = await request(app).get(`/api/companies/${companyId}/observability`);
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ canManage: false, settings: null });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects unauthorized non-members and agents with 403 before calling service.settings", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();

    const nonMemberApp = createTestApp({
      type: "board",
      userId: "outsider-1",
      source: "session",
      companyIds: [otherCompanyId],
    });
    const nonMemberRes = await request(nonMemberApp).get(`/api/companies/${companyId}/observability`);
    expect(nonMemberRes.status).toBe(403);
    expect(mockCanManageAiConnections).not.toHaveBeenCalled();
    expect(mockSettings).not.toHaveBeenCalled();

    const agentApp = createTestApp({
      type: "agent",
      agentId: randomUUID(),
      companyId,
      source: "agent_key",
    });
    const agentRes = await request(agentApp).get(`/api/companies/${companyId}/observability`);
    expect(agentRes.status).toBe(403);
    expect(mockCanManageAiConnections).not.toHaveBeenCalled();
    expect(mockSettings).not.toHaveBeenCalled();
  });

  it("checks write RBAC only once per PUT, DELETE, and POST /test request", async () => {
    const companyId = randomUUID();
    const revision = randomUUID();
    mockCanManageAiConnections.mockResolvedValue(true);
    mockConfigure.mockResolvedValue({ revision, enabled: true });
    mockRemove.mockResolvedValue(undefined);
    mockResolve.mockResolvedValue({ state: "enabled" });
    mockTestAgentObservability.mockResolvedValue({ status: "accepted" });
    mockRecordTest.mockResolvedValue({ revision, lastTest: { status: "accepted" } });

    const app = createTestApp({
      type: "board",
      userId: "owner-1",
      source: "session",
      companyIds: [companyId],
    });

    const putRes = await request(app)
      .put(`/api/companies/${companyId}/observability`)
      .send({
        expectedRevision: null,
        enabled: true,
        capture: { ...DEFAULT_AGENT_OBSERVABILITY_CAPTURE },
        destination: { provider: "braintrust", projectId: randomUUID() },
        credentials: { mode: "replace", apiKey: "test-key-1234567890" },
      });
    expect(putRes.status).toBe(200);
    expect(mockCanManageAiConnections).toHaveBeenCalledTimes(1);

    mockCanManageAiConnections.mockClear();
    const deleteRes = await request(app)
      .delete(`/api/companies/${companyId}/observability`)
      .send({ expectedRevision: revision });
    expect(deleteRes.status).toBe(200);
    expect(mockCanManageAiConnections).toHaveBeenCalledTimes(1);

    mockCanManageAiConnections.mockClear();
    const testRes = await request(app)
      .post(`/api/companies/${companyId}/observability/test`)
      .send({ expectedRevision: revision });
    expect(testRes.status).toBe(200);
    expect(mockCanManageAiConnections).toHaveBeenCalledTimes(1);

    mockCanManageAiConnections.mockClear();
    mockCanManageAiConnections.mockResolvedValueOnce(false);
    const forbiddenRes = await request(app)
      .put(`/api/companies/${companyId}/observability`)
      .send({});
    expect(forbiddenRes.status).toBe(403);
    expect(mockCanManageAiConnections).toHaveBeenCalledTimes(1);
    expect(mockConfigure).toHaveBeenCalledTimes(1);
  });
});
