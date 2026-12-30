import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { forbidden, unprocessable } from "../errors.js";

const COMPANY_ID = "00000000-0000-4000-8000-000000000001";
const USER_ID = "00000000-0000-4000-8000-000000000002";
const CONNECTION_ID = "00000000-0000-4000-8000-000000000003";
const GRANT_ID = "00000000-0000-4000-8000-000000000004";

const mocks = vi.hoisted(() => ({
  canManageAiConnections: vi.fn(),
  listOpenRouterModels: vi.fn(),
  warmOpenRouterModelsCache: vi.fn(),
  aiMembership: vi.fn(),
  aiList: vi.fn(),
  aiSelectPromptInjectionPrevention: vi.fn(),
  cancelBudgetScopeWork: vi.fn(),
}));

vi.mock("../routes/ai-connections.js", () => ({
  canManageAiConnections: mocks.canManageAiConnections,
}));

vi.mock("../services/openrouter-models.js", () => ({
  listOpenRouterModels: mocks.listOpenRouterModels,
  warmOpenRouterModelsCache: mocks.warmOpenRouterModelsCache,
}));

vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({
    membership: mocks.aiMembership,
    list: mocks.aiList,
    selectPromptInjectionPrevention: mocks.aiSelectPromptInjectionPrevention,
  }),
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({
    cancelBudgetScopeWork: mocks.cancelBudgetScopeWork,
  }),
}));

import { promptInjectionPreventionRoutes } from "../routes/prompt-injection-prevention.js";

function createFakeDb(options: {
  connectionRows?: Array<{
    connection: { id: string; config: { ai: unknown } };
    grant: { id: string; kind: string; subjectUserId: string | null };
  }>;
  grantMemberRows?: Array<{ grantId: string; subjectType: string; subjectId: string }>;
  onConnectionQuery?: () => void;
} = {}) {
  let selectCall = 0;
  const makeChain = (rows: unknown[], onAwait?: () => void) => {
    const chain: Record<string, unknown> = {};
    const self = () => chain;
    chain.from = self;
    chain.innerJoin = self;
    chain.where = self;
    chain.orderBy = self;
    chain.limit = self;
    chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
      onAwait?.();
      return Promise.resolve(rows).then(resolve, reject);
    };
    return chain;
  };
  return {
    select: vi.fn(() => {
      selectCall += 1;
      if (selectCall === 1) {
        return makeChain(options.connectionRows ?? [], options.onConnectionQuery);
      }
      return makeChain(options.grantMemberRows ?? []);
    }),
  };
}

function createApp(db: unknown, actor: Record<string, unknown> = {
  type: "board",
  userId: USER_ID,
  source: "session",
  companyIds: [COMPANY_ID],
}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: unknown }).actor = actor;
    next();
  });
  app.use("/api", promptInjectionPreventionRoutes(db as never));
  app.use(errorHandler);
  return app;
}

describe("GET /api/companies/:companyId/prompt-injection-prevention/models performance & ACL", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canManageAiConnections.mockResolvedValue(true);
    mocks.aiMembership.mockResolvedValue(true);
    mocks.aiList.mockResolvedValue([]);
    mocks.aiSelectPromptInjectionPrevention.mockResolvedValue({
      connection: { id: CONNECTION_ID },
      grant: { id: GRANT_ID },
      provider: "openrouter",
    });
    mocks.listOpenRouterModels.mockResolvedValue([
      { id: "openrouter/openai/gpt-4.1-mini", label: "GPT-4.1 Mini" },
      { id: "openrouter/anthropic/claude-3.5-haiku", label: "Claude 3.5 Haiku" },
    ]);
  });

  it("fails closed with 403 and zero downstream reads or OpenRouter calls when canManageAiConnections is false", async () => {
    mocks.canManageAiConnections.mockResolvedValue(false);
    const db = createFakeDb();
    const app = createApp(db);

    const res = await request(app)
      .get(`/api/companies/${COMPANY_ID}/prompt-injection-prevention/models?connectionId=${CONNECTION_ID}`);

    expect(res.status).toBe(403);
    expect(res.headers["cache-control"]).toBeUndefined();
    expect(db.select).not.toHaveBeenCalled();
    expect(mocks.aiMembership).not.toHaveBeenCalled();
    expect(mocks.aiList).not.toHaveBeenCalled();
    expect(mocks.aiSelectPromptInjectionPrevention).not.toHaveBeenCalled();
    expect(mocks.listOpenRouterModels).not.toHaveBeenCalled();
  });

  it("fails closed with 403 and zero downstream calls for non-board actors", async () => {
    const db = createFakeDb();
    const app = createApp(db, {
      type: "agent",
      agentId: "agent-1",
      companyId: COMPANY_ID,
      source: "agent_key",
    });

    const res = await request(app)
      .get(`/api/companies/${COMPANY_ID}/prompt-injection-prevention/models?connectionId=${CONNECTION_ID}`);

    expect(res.status).toBe(403);
    expect(mocks.canManageAiConnections).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(mocks.listOpenRouterModels).not.toHaveBeenCalled();
  });

  it("fails closed with 403 and zero downstream calls when connectionId is missing or not a UUID", async () => {
    const db = createFakeDb();
    const app = createApp(db);

    const missingRes = await request(app)
      .get(`/api/companies/${COMPANY_ID}/prompt-injection-prevention/models`);
    const invalidRes = await request(app)
      .get(`/api/companies/${COMPANY_ID}/prompt-injection-prevention/models?connectionId=not-a-uuid`);

    expect(missingRes.status).toBe(403);
    expect(invalidRes.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
    expect(mocks.aiList).not.toHaveBeenCalled();
    expect(mocks.listOpenRouterModels).not.toHaveBeenCalled();
  });

  it("avoids full connections.list enumeration and overlaps connection validation with listOpenRouterModels in one concurrent wave", async () => {
    let releaseConnection!: () => void;
    let releaseModels!: () => void;
    const connectionEntered = new Promise<void>((resolve) => {
      mocks.aiSelectPromptInjectionPrevention.mockImplementation(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseConnection = done;
        });
        return {
          connection: { id: CONNECTION_ID },
          grant: { id: GRANT_ID },
          provider: "openrouter",
        };
      });
    });
    const modelsEntered = new Promise<void>((resolve) => {
      mocks.listOpenRouterModels.mockImplementation(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseModels = done;
        });
        return [
          { id: "openrouter/openai/gpt-4.1-mini", label: "GPT-4.1 Mini" },
        ];
      });
    });

    const db = createFakeDb({
      connectionRows: [
        {
          connection: {
            id: CONNECTION_ID,
            config: {
              ai: {
                provider: "openrouter",
                method: "api_key",
              },
            },
          },
          grant: {
            id: GRANT_ID,
            kind: "organization",
            subjectUserId: null,
          },
        },
      ],
      grantMemberRows: [],
    });
    const app = createApp(db);

    const responsePromise = request(app)
      .get(`/api/companies/${COMPANY_ID}/prompt-injection-prevention/models?connectionId=${CONNECTION_ID}`);

    // Both connection validation and OpenRouter catalog fetch MUST enter concurrently
    const barrierResult = await Promise.race([
      Promise.all([connectionEntered, modelsEntered]).then(() => "entered" as const),
      responsePromise.then((res) => `premature-${res.status}` as const),
    ]);
    expect(barrierResult).toBe("entered");
    releaseConnection();
    releaseModels();

    const res = await responsePromise;
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, max-age=300");
    expect(res.body).toEqual([
      { id: "openai/gpt-4.1-mini", label: "GPT-4.1 Mini" },
    ]);
    // Full-company enumeration must NOT be called
    expect(mocks.aiList).not.toHaveBeenCalled();
    expect(mocks.aiSelectPromptInjectionPrevention).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      userId: USER_ID,
      connectionId: CONNECTION_ID,
      grantId: GRANT_ID,
    });
  });

  it("preserves 403 when connection is not a shared OpenRouter choice and prefers connection error over catalog failure", async () => {
    mocks.listOpenRouterModels.mockRejectedValue(new Error("catalog temporarily down"));
    const db = createFakeDb({
      connectionRows: [],
    });
    const app = createApp(db);

    const res = await request(app)
      .get(`/api/companies/${COMPANY_ID}/prompt-injection-prevention/models?connectionId=${CONNECTION_ID}`);

    expect(res.status).toBe(403);
    expect(mocks.aiList).not.toHaveBeenCalled();
  });

  it("preserves 422 when selectPromptInjectionPrevention rejects an unavailable or policy-blocked connection", async () => {
    mocks.aiSelectPromptInjectionPrevention.mockRejectedValue(
      unprocessable("Reconnect or enable this connection", { code: "connection_unavailable" }),
    );
    const db = createFakeDb({
      connectionRows: [
        {
          connection: {
            id: CONNECTION_ID,
            config: {
              ai: {
                provider: "openrouter",
                method: "api_key",
              },
            },
          },
          grant: {
            id: GRANT_ID,
            kind: "organization",
            subjectUserId: null,
          },
        },
      ],
      grantMemberRows: [],
    });
    const app = createApp(db);

    const res = await request(app)
      .get(`/api/companies/${COMPANY_ID}/prompt-injection-prevention/models?connectionId=${CONNECTION_ID}`);

    expect(res.status).toBe(422);
    expect(res.headers["cache-control"]).toBeUndefined();
    expect(res.body.error).toContain("Reconnect or enable this connection");
  });

  it("preserves 403 when user is not in the organization grant's explicit audience", async () => {
    const db = createFakeDb({
      connectionRows: [
        {
          connection: {
            id: CONNECTION_ID,
            config: {
              ai: {
                provider: "openrouter",
                method: "api_key",
              },
            },
          },
          grant: {
            id: GRANT_ID,
            kind: "organization",
            subjectUserId: null,
          },
        },
      ],
      grantMemberRows: [
        {
          grantId: GRANT_ID,
          subjectType: "user",
          subjectId: "00000000-0000-4000-8000-000000000099",
        },
      ],
    });
    const app = createApp(db);

    const res = await request(app)
      .get(`/api/companies/${COMPANY_ID}/prompt-injection-prevention/models?connectionId=${CONNECTION_ID}`);

    expect(res.status).toBe(403);
    expect(mocks.aiSelectPromptInjectionPrevention).not.toHaveBeenCalled();
  });

  it("returns connection 403/422 immediately without waiting for a slow or stalled OpenRouter catalog fetch", async () => {
    let rejectModels!: (err: Error) => void;
    mocks.listOpenRouterModels.mockImplementation(
      () => new Promise((_resolve, reject) => {
        rejectModels = reject;
      }),
    );
    const db = createFakeDb({
      connectionRows: [],
    });
    const app = createApp(db);

    const res = await request(app)
      .get(`/api/companies/${COMPANY_ID}/prompt-injection-prevention/models?connectionId=${CONNECTION_ID}`);

    expect(res.status).toBe(403);
    // Reject the still-in-flight catalog request afterward to verify no unhandledRejection occurs
    rejectModels(new Error("late catalog timeout"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
