import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  companyDecisionModels,
  companyPromptInjectionPrevention,
  companySecrets,
  userSecretDefinitions,
  type Db,
} from "@paperclipai/db";
import type { AiManagedConnectionSummary } from "@paperclipai/shared";

const mocks = vi.hoisted(() => ({
  canManageAiConnections: vi.fn(),
  membership: vi.fn(),
  listConnections: vi.fn(),
}));

vi.mock("../routes/ai-connections.js", () => ({
  canManageAiConnections: (...args: unknown[]) => mocks.canManageAiConnections(...args),
}));

vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({
    membership: (...args: unknown[]) => mocks.membership(...args),
    list: (...args: unknown[]) => mocks.listConnections(...args),
  }),
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({
    cancelBudgetScopeWork: vi.fn(),
  }),
}));

vi.mock("../services/openrouter-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/openrouter-models.js")>();
  return {
    ...actual,
    warmOpenRouterModelsCache: vi.fn(),
  };
});

import { promptInjectionPreventionRoutes } from "../routes/prompt-injection-prevention.js";
import { decisionModelRoutes } from "../routes/decision-models.js";
import { secretService } from "../services/secrets.js";
import { errorHandler } from "../middleware/index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buildTestApp(db: Db) {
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
  app.use("/api", promptInjectionPreventionRoutes(db));
  app.use("/api", decisionModelRoutes(db));
  app.use(errorHandler);
  return app;
}

const sampleOpenRouterConnection = {
  id: "conn-openrouter",
  grantId: "grant-openrouter",
  companyId: "company-1",
  provider: "openrouter",
  method: "api_key",
  ownership: "shared",
  status: "connected",
  name: "Shared OpenRouter",
} as unknown as AiManagedConnectionSummary;

const sampleOpenAiConnection = {
  id: "conn-openai",
  grantId: "grant-openai",
  companyId: "company-1",
  provider: "openai",
  method: "api_key",
  ownership: "shared",
  status: "connected",
  name: "Shared OpenAI",
} as unknown as AiManagedConnectionSummary;

describe("Company settings endpoints parallel DB reads", () => {
  beforeEach(() => {
    mocks.canManageAiConnections.mockReset().mockResolvedValue(true);
    mocks.membership.mockReset().mockResolvedValue(true);
    mocks.listConnections.mockReset().mockResolvedValue([sampleOpenRouterConnection, sampleOpenAiConnection]);
  });

  it("GET /prompt-injection-prevention runs settings, membership, and connection list concurrently", async () => {
    const settingsGate = deferred<Array<Record<string, unknown>>>();
    const membershipGate = deferred<boolean>();
    const listGate = deferred<AiManagedConnectionSummary[]>();
    const started: string[] = [];

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === companyPromptInjectionPrevention) {
            return {
              where: () => {
                started.push("settings");
                return settingsGate.promise;
              },
            };
          }
          throw new Error(`Unexpected table: ${String(table)}`);
        },
      }),
    } as unknown as Db;

    mocks.membership.mockImplementation(() => {
      started.push("membership");
      return membershipGate.promise;
    });
    mocks.listConnections.mockImplementation(() => {
      started.push("list");
      return listGate.promise;
    });

    const app = buildTestApp(db);
    const pendingRequest = request(app)
      .get("/api/companies/company-1/prompt-injection-prevention")
      .then((res) => res);

    await vi.waitFor(() => {
      expect(started).toContain("settings");
      expect(started).toContain("membership");
      expect(started).toContain("list");
    });

    settingsGate.resolve([
      {
        companyId: "company-1",
        enabled: true,
        connectionId: "conn-openrouter",
        grantId: "grant-openrouter",
        model: "google/gemini-2.5-flash",
      },
    ]);
    membershipGate.resolve(true);
    listGate.resolve([sampleOpenRouterConnection, sampleOpenAiConnection]);

    const response = await pendingRequest;
    expect(response.status).toBe(200);
    expect(response.body.canManage).toBe(true);
    expect(response.body.settings).toEqual({
      companyId: "company-1",
      enabled: true,
      connectionId: "conn-openrouter",
      grantId: "grant-openrouter",
      model: "google/gemini-2.5-flash",
    });
    expect(response.body.choices).toHaveLength(1);
    expect(response.body.choices[0].id).toBe("conn-openrouter");
  });

  it("GET /prompt-injection-prevention rejects with 403 and leaks no data when membership is false", async () => {
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === companyPromptInjectionPrevention) {
            return {
              where: () =>
                Promise.resolve([
                  {
                    companyId: "company-1",
                    enabled: true,
                    connectionId: "conn-secret",
                    grantId: "grant-secret",
                    model: "secret-model",
                  },
                ]),
            };
          }
          throw new Error(`Unexpected table: ${String(table)}`);
        },
      }),
    } as unknown as Db;

    mocks.membership.mockResolvedValue(false);
    mocks.listConnections.mockResolvedValue([sampleOpenRouterConnection]);

    const app = buildTestApp(db);
    const response = await request(app).get("/api/companies/company-1/prompt-injection-prevention");

    expect(response.status).toBe(403);
    expect(response.body).not.toHaveProperty("settings");
    expect(response.body).not.toHaveProperty("choices");
  });

  it("GET /decision-model runs settings, membership, and connection list concurrently", async () => {
    const settingsGate = deferred<Array<Record<string, unknown>>>();
    const membershipGate = deferred<boolean>();
    const listGate = deferred<AiManagedConnectionSummary[]>();
    const started: string[] = [];

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === companyDecisionModels) {
            return {
              where: () => {
                started.push("settings");
                return settingsGate.promise;
              },
            };
          }
          throw new Error(`Unexpected table: ${String(table)}`);
        },
      }),
    } as unknown as Db;

    mocks.membership.mockImplementation(() => {
      started.push("membership");
      return membershipGate.promise;
    });
    mocks.listConnections.mockImplementation(() => {
      started.push("list");
      return listGate.promise;
    });

    const app = buildTestApp(db);
    const pendingRequest = request(app)
      .get("/api/companies/company-1/decision-model")
      .then((res) => res);

    await vi.waitFor(() => {
      expect(started).toContain("settings");
      expect(started).toContain("membership");
      expect(started).toContain("list");
    });

    settingsGate.resolve([
      {
        companyId: "company-1",
        enabled: true,
        allowBackground: true,
        connectionId: "conn-openai",
        grantId: "grant-openai",
        provider: "openai",
        model: "gpt-5-mini",
      },
    ]);
    membershipGate.resolve(true);
    listGate.resolve([sampleOpenRouterConnection, sampleOpenAiConnection]);

    const response = await pendingRequest;
    expect(response.status).toBe(200);
    expect(response.body.canManage).toBe(true);
    expect(response.body.settings).toEqual({
      companyId: "company-1",
      enabled: true,
      allowBackground: true,
      connectionId: "conn-openai",
      grantId: "grant-openai",
      provider: "openai",
      model: "gpt-5-mini",
    });
    expect(response.body.choices).toHaveLength(2);
  });

  it("GET /decision-model rejects with 403 and leaks no data when membership is false", async () => {
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === companyDecisionModels) {
            return {
              where: () =>
                Promise.resolve([
                  {
                    companyId: "company-1",
                    enabled: true,
                    allowBackground: true,
                    connectionId: "conn-secret",
                    grantId: "grant-secret",
                    provider: "openai",
                    model: "gpt-5-mini",
                  },
                ]),
            };
          }
          throw new Error(`Unexpected table: ${String(table)}`);
        },
      }),
    } as unknown as Db;

    mocks.membership.mockResolvedValue(false);
    mocks.listConnections.mockResolvedValue([sampleOpenAiConnection]);

    const app = buildTestApp(db);
    const response = await request(app).get("/api/companies/company-1/decision-model");

    expect(response.status).toBe(403);
    expect(response.body).not.toHaveProperty("settings");
    expect(response.body).not.toHaveProperty("choices");
  });

  it("GET /prompt-injection-prevention still returns 403 when membership is false even if list or settings rejects", async () => {
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === companyPromptInjectionPrevention) {
            return {
              where: () => Promise.reject(new Error("transient settings read failure")),
            };
          }
          throw new Error(`Unexpected table: ${String(table)}`);
        },
      }),
    } as unknown as Db;

    mocks.membership.mockResolvedValue(false);
    mocks.listConnections.mockRejectedValue(new Error("transient list read failure"));

    const app = buildTestApp(db);
    const response = await request(app).get("/api/companies/company-1/prompt-injection-prevention");

    expect(response.status).toBe(403);
    expect(response.body).not.toHaveProperty("settings");
    expect(response.body).not.toHaveProperty("choices");
  });

  it("GET /decision-model still returns 403 when membership is false even if list or settings rejects", async () => {
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === companyDecisionModels) {
            return {
              where: () => Promise.reject(new Error("transient settings read failure")),
            };
          }
          throw new Error(`Unexpected table: ${String(table)}`);
        },
      }),
    } as unknown as Db;

    mocks.membership.mockResolvedValue(false);
    mocks.listConnections.mockRejectedValue(new Error("transient list read failure"));

    const app = buildTestApp(db);
    const response = await request(app).get("/api/companies/company-1/decision-model");

    expect(response.status).toBe(403);
    expect(response.body).not.toHaveProperty("settings");
    expect(response.body).not.toHaveProperty("choices");
  });

  it("secretService.listCurrentUserSecretValues queries definitions and user secrets concurrently", async () => {
    const definitionsGate = deferred<Array<{ id: string; key: string }>>();
    const valuesGate = deferred<Array<{ id: string; userSecretDefinitionId: string }>>();
    const started: string[] = [];

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === userSecretDefinitions) {
            return {
              where: () => ({
                orderBy: () => {
                  started.push("definitions");
                  return definitionsGate.promise;
                },
              }),
            };
          }
          if (table === companySecrets) {
            return {
              where: () => {
                started.push("values");
                return valuesGate.promise;
              },
            };
          }
          throw new Error(`Unexpected table: ${String(table)}`);
        },
      }),
    } as unknown as Db;

    const pending = secretService(db).listCurrentUserSecretValues("company-1", "user-1");

    await vi.waitFor(() => {
      expect(started).toEqual(["definitions", "values"]);
    });

    definitionsGate.resolve([
      { id: "def-1", key: "GITHUB_TOKEN" },
      { id: "def-2", key: "NPM_TOKEN" },
    ]);
    valuesGate.resolve([{ id: "sec-1", userSecretDefinitionId: "def-1" }]);

    const result = await pending;
    expect(result).toEqual([
      {
        definition: { id: "def-1", key: "GITHUB_TOKEN" },
        secret: { id: "sec-1", userSecretDefinitionId: "def-1" },
      },
      {
        definition: { id: "def-2", key: "NPM_TOKEN" },
        secret: null,
      },
    ]);
  });
});
