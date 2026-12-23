import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_OPERATOR_MANAGED_ERROR_CODE } from "@paperclipai/shared";

const COMPANY_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_COMPANY_ID = "22222222-3333-4444-8555-666666666666";

const mockFastResponseService = vi.hoisted(() => ({
  settings: vi.fn(),
  choices: vi.fn(),
  configure: vi.fn(),
  availability: vi.fn(),
  test: vi.fn(),
  history: vi.fn(),
}));

const mockCanManageAiConnections = vi.hoisted(() => vi.fn());

vi.mock("../services/fast-responses.js", () => ({
  fastResponseService: () => mockFastResponseService,
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({ cancelBudgetScopeWork: vi.fn() }),
}));

vi.mock("../routes/ai-connections.js", () => ({
  canManageAiConnections: mockCanManageAiConnections,
}));

vi.mock("../routes/costs.js", () => ({
  parseCostDateRange: () => ({}),
  parseCostLimit: () => undefined,
}));

vi.mock("../services/openrouter-models.js", () => ({
  listOpenRouterModels: vi.fn().mockResolvedValue([]),
}));

vi.mock("../services/fast-response-models.js", () => ({
  fastResponseCatalogModels: vi.fn().mockReturnValue([]),
}));

import { errorHandler } from "../middleware/error-handler.js";
import { fastResponseRoutes } from "../routes/fast-responses.js";

function createApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", fastResponseRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const boardOwner = {
  type: "board",
  source: "session",
  userId: "user-1",
  companyIds: [COMPANY_ID],
  isInstanceAdmin: true,
};

const agentActor = {
  type: "agent",
  agentId: "agent-1",
  companyId: COMPANY_ID,
};

describe("fast-response routes hosted & operator-hidden lockdown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    delete process.env.PAPERCLIP_MANAGED_CONFIG;
    delete process.env.PAPERCLIP_HIDDEN_SETTINGS;
    mockCanManageAiConnections.mockResolvedValue(true);
    mockFastResponseService.settings.mockResolvedValue({
      companyId: COMPANY_ID,
      enabled: false,
      connectionId: null,
      grantId: null,
      provider: null,
      model: null,
      allowSponsored: true,
    });
    mockFastResponseService.choices.mockResolvedValue([]);
    mockFastResponseService.configure.mockResolvedValue({
      companyId: COMPANY_ID,
      enabled: false,
      connectionId: null,
      grantId: null,
      provider: null,
      model: null,
      allowSponsored: true,
    });
    mockFastResponseService.test.mockResolvedValue({
      status: "succeeded",
      text: "On it.",
      durationMs: 120,
      invocationId: "inv-1",
      usage: { inputTokens: 10, outputTokens: 3, costCents: "0", costStatus: "reported" },
    });
  });

  afterEach(() => {
    delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    delete process.env.PAPERCLIP_MANAGED_CONFIG;
    delete process.env.PAPERCLIP_HIDDEN_SETTINGS;
  });

  it("locks down GET, PUT, POST /test, and GET /models on cloud-managed instances", async () => {
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "tenant-secret";
    const app = createApp(boardOwner);

    const getRes = await request(app)
      .get(`/api/companies/${COMPANY_ID}/fast-response`)
      .expect(200);
    expect(getRes.body).toEqual({
      canManage: false,
      managedByCloud: true,
      settings: null,
      choices: [],
    });
    expect(mockFastResponseService.settings).not.toHaveBeenCalled();
    expect(mockFastResponseService.choices).not.toHaveBeenCalled();

    const putRes = await request(app)
      .put(`/api/companies/${COMPANY_ID}/fast-response`)
      .send({})
      .expect(403);
    expect(putRes.body).toMatchObject({ code: SETTINGS_OPERATOR_MANAGED_ERROR_CODE });
    expect(mockFastResponseService.configure).not.toHaveBeenCalled();

    const testRes = await request(app)
      .post(`/api/companies/${COMPANY_ID}/fast-response/test`)
      .send({})
      .expect(403);
    expect(testRes.body).toMatchObject({ code: SETTINGS_OPERATOR_MANAGED_ERROR_CODE });
    expect(mockFastResponseService.test).not.toHaveBeenCalled();

    const modelsRes = await request(app)
      .get(`/api/companies/${COMPANY_ID}/fast-response/models?connectionId=conn-1`)
      .expect(403);
    expect(modelsRes.body).toMatchObject({ code: SETTINGS_OPERATOR_MANAGED_ERROR_CODE });
  });

  it("locks down configuration routes when company.connections.fastResponses is hidden", async () => {
    process.env.PAPERCLIP_HIDDEN_SETTINGS = "company.connections.fastResponses";
    const app = createApp(boardOwner);

    const getRes = await request(app)
      .get(`/api/companies/${COMPANY_ID}/fast-response`)
      .expect(200);
    expect(getRes.body).toEqual({
      canManage: false,
      settings: null,
      choices: [],
    });

    const putRes = await request(app)
      .put(`/api/companies/${COMPANY_ID}/fast-response`)
      .send({
        enabled: false,
        connectionId: null,
        grantId: null,
        model: null,
        allowSponsored: true,
      })
      .expect(403);
    expect(putRes.body).toMatchObject({ code: SETTINGS_OPERATOR_MANAGED_ERROR_CODE });

    const testRes = await request(app)
      .post(`/api/companies/${COMPANY_ID}/fast-response/test`)
      .send({})
      .expect(403);
    expect(testRes.body).toMatchObject({ code: SETTINGS_OPERATOR_MANAGED_ERROR_CODE });
  });

  it("still enforces company access and board auth before operator lockdown", async () => {
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "tenant-secret";

    const agentApp = createApp(agentActor);
    const agentPut = await request(agentApp)
      .put(`/api/companies/${COMPANY_ID}/fast-response`)
      .send({})
      .expect(403);
    expect(agentPut.body.code).not.toBe(SETTINGS_OPERATOR_MANAGED_ERROR_CODE);

    const foreignBoardApp = createApp({
      type: "board",
      source: "session",
      userId: "outsider",
      companyIds: [OTHER_COMPANY_ID],
      isInstanceAdmin: false,
    });
    const foreignGet = await request(foreignBoardApp)
      .get(`/api/companies/${COMPANY_ID}/fast-response`)
      .expect(403);
    expect(foreignGet.body.code).not.toBe(SETTINGS_OPERATOR_MANAGED_ERROR_CODE);
  });

  it("preserves full self-hosted GET, PUT, and POST /test behavior", async () => {
    const app = createApp(boardOwner);

    const getRes = await request(app)
      .get(`/api/companies/${COMPANY_ID}/fast-response`)
      .expect(200);
    expect(getRes.body).toMatchObject({
      canManage: true,
      settings: { companyId: COMPANY_ID, enabled: false },
      choices: [],
    });
    expect(getRes.body.managedByCloud).toBeUndefined();

    await request(app)
      .put(`/api/companies/${COMPANY_ID}/fast-response`)
      .send({
        enabled: false,
        connectionId: null,
        grantId: null,
        model: null,
        allowSponsored: true,
      })
      .expect(200);
    expect(mockFastResponseService.configure).toHaveBeenCalledTimes(1);

    await request(app)
      .post(`/api/companies/${COMPANY_ID}/fast-response/test`)
      .send({})
      .expect(200);
    expect(mockFastResponseService.test).toHaveBeenCalledTimes(1);
  });
});
