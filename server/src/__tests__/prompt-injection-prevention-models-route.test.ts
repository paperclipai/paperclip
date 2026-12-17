import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const mocks = vi.hoisted(() => ({
  canManageAiConnections: vi.fn(),
  choices: vi.fn(),
  selectPromptInjectionPrevention: vi.fn(),
  listOpenRouterModels: vi.fn(),
}));

vi.mock("../routes/ai-connections.js", () => ({
  canManageAiConnections: (...args: unknown[]) => mocks.canManageAiConnections(...args),
}));

vi.mock("../services/prompt-injection-prevention.js", () => ({
  promptInjectionPreventionService: () => ({
    choices: (...args: unknown[]) => mocks.choices(...args),
  }),
}));

vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({
    selectPromptInjectionPrevention: (...args: unknown[]) => mocks.selectPromptInjectionPrevention(...args),
  }),
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({
    cancelBudgetScopeWork: vi.fn(),
  }),
}));

vi.mock("../services/openrouter-models.js", () => ({
  listOpenRouterModels: (...args: unknown[]) => mocks.listOpenRouterModels(...args),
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
    mocks.choices.mockReset().mockResolvedValue([{ id: "conn-1", grantId: "grant-1" }]);
    mocks.selectPromptInjectionPrevention.mockReset();
    mocks.listOpenRouterModels.mockReset();
  });

  it("runs selectPromptInjectionPrevention and listOpenRouterModels concurrently", async () => {
    const selectGate = deferred<void>();
    const modelsGate = deferred<Array<{ id: string; label: string }>>();
    const started: string[] = [];

    mocks.selectPromptInjectionPrevention.mockImplementation(() => {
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
      .get("/api/companies/company-1/prompt-injection-prevention/models?connectionId=conn-1")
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
});
