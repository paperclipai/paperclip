import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const CONNECTION_ID = "00000000-0000-4000-8000-000000000003";

const mocks = vi.hoisted(() => ({
  canManageAiConnections: vi.fn(),
  settings: vi.fn(),
  choices: vi.fn(),
  resolveModelsConnection: vi.fn(),
  listOpenRouterModels: vi.fn(),
  warmOpenRouterModelsCache: vi.fn(),
}));

vi.mock("../routes/ai-connections.js", () => ({
  canManageAiConnections: (...args: unknown[]) => mocks.canManageAiConnections(...args),
}));

vi.mock("../services/prompt-injection-prevention.js", () => ({
  promptInjectionPreventionService: () => ({
    settings: (...args: unknown[]) => mocks.settings(...args),
    choices: (...args: unknown[]) => mocks.choices(...args),
    resolveModelsConnection: (...args: unknown[]) => mocks.resolveModelsConnection(...args),
  }),
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({
    cancelBudgetScopeWork: vi.fn(),
  }),
}));

vi.mock("../services/openrouter-models.js", () => ({
  listOpenRouterModels: (...args: unknown[]) => mocks.listOpenRouterModels(...args),
  warmOpenRouterModelsCache: (...args: unknown[]) => mocks.warmOpenRouterModelsCache(...args),
}));

import { promptInjectionPreventionRoutes } from "../routes/prompt-injection-prevention.js";
import { errorHandler } from "../middleware/index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe("GET /companies/:companyId/prompt-injection-prevention/models", () => {
  beforeEach(() => {
    mocks.canManageAiConnections.mockReset().mockResolvedValue(true);
    mocks.settings.mockReset().mockResolvedValue({
      companyId: "company-1",
      enabled: false,
      connectionId: null,
      grantId: null,
      model: "openai/gpt-4.1-mini",
    });
    mocks.choices.mockReset().mockResolvedValue([]);
    mocks.resolveModelsConnection.mockReset();
    mocks.listOpenRouterModels.mockReset();
    mocks.warmOpenRouterModelsCache.mockReset();
  });

  it("runs resolveModelsConnection and listOpenRouterModels concurrently", async () => {
    const selectGate = deferred<void>();
    const modelsGate = deferred<Array<{ id: string; label: string }>>();
    const started: string[] = [];

    mocks.resolveModelsConnection.mockImplementation(() => {
      started.push("select");
      return selectGate.promise;
    });
    mocks.listOpenRouterModels.mockImplementation(() => {
      started.push("models");
      return modelsGate.promise;
    });

    const app = express();
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-1",
        companyIds: ["company-1"],
        source: "session",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", promptInjectionPreventionRoutes({} as Db));
    app.use(errorHandler);

    const pendingRequest = request(app)
      .get(`/api/companies/company-1/prompt-injection-prevention/models?connectionId=${CONNECTION_ID}`)
      .then((res) => res);

    await vi.waitFor(() => {
      expect(started).toEqual(["select", "models"]);
    });

    selectGate.resolve();
    modelsGate.resolve([{ id: "openrouter/anthropic/claude-sonnet-4.5", label: "Claude Sonnet" }]);

    const response = await pendingRequest;
    expect(response.status).toBe(200);
    expect(response.body).toEqual([{ id: "anthropic/claude-sonnet-4.5", label: "Claude Sonnet" }]);
  });

  it("warms the OpenRouter catalog immediately after canManage passes, overlapping with settings and choices queries", async () => {
    const settingsGate = deferred<{
      companyId: string;
      enabled: boolean;
      connectionId: string | null;
      grantId: string | null;
      model: string;
    }>();
    const choicesGate = deferred<Array<{ id: string; provider: string; method: string; ownership: string }>>();
    const order: string[] = [];

    mocks.warmOpenRouterModelsCache.mockImplementation(() => {
      order.push("warm");
    });
    mocks.settings.mockImplementation(() => {
      order.push("settings");
      return settingsGate.promise;
    });
    mocks.choices.mockImplementation(() => {
      order.push("choices");
      return choicesGate.promise;
    });

    const app = express();
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-1",
        companyIds: ["company-1"],
        source: "session",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", promptInjectionPreventionRoutes({} as Db));
    app.use(errorHandler);

    const pendingRequest = request(app)
      .get("/api/companies/company-1/prompt-injection-prevention")
      .then((res) => res);

    await vi.waitFor(() => {
      expect(mocks.warmOpenRouterModelsCache).toHaveBeenCalledTimes(1);
    });
    expect(order[0]).toBe("warm");

    settingsGate.resolve({
      companyId: "company-1",
      enabled: false,
      connectionId: null,
      grantId: null,
      model: "openai/gpt-4.1-mini",
    });
    choicesGate.resolve([
      { id: CONNECTION_ID, provider: "openrouter", method: "api_key", ownership: "shared" },
    ]);

    const response = await pendingRequest;
    expect(response.status).toBe(200);
    expect(mocks.warmOpenRouterModelsCache).toHaveBeenCalledTimes(1);
  });

  it("does not warm the OpenRouter catalog when actor cannot manage", async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-1",
        companyIds: ["company-1"],
        source: "session",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", promptInjectionPreventionRoutes({} as Db));
    app.use(errorHandler);

    mocks.canManageAiConnections.mockResolvedValue(false);
    mocks.choices.mockResolvedValue([
      { id: CONNECTION_ID, provider: "openrouter", method: "api_key", ownership: "shared" },
    ]);
    const unauthorized = await request(app).get("/api/companies/company-1/prompt-injection-prevention");
    expect(unauthorized.status).toBe(200);
    expect(unauthorized.body).toEqual({ canManage: false, settings: null, choices: [] });
    expect(mocks.warmOpenRouterModelsCache).not.toHaveBeenCalled();
  });
});
