import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { models as openCodeFallbackModels } from "@paperclipai/adapter-opencode-local";
import type { ServerAdapterModule } from "../adapters/index.js";

vi.mock("acpx/runtime", () => ({
  createAcpRuntime: vi.fn(),
  createAgentRegistry: vi.fn(),
  createRuntimeStore: vi.fn(),
  isAcpRuntimeError: vi.fn(() => false),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  hasPermission: vi.fn(),
  ensureMembership: vi.fn(),
  setPrincipalPermission: vi.fn(),
}));

const mockCompanySkillService = vi.hoisted(() => ({
  listRuntimeSkillEntries: vi.fn(),
  resolveRequestedSkillKeys: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeAdapterConfigForPersistence: vi.fn(async (_companyId: string, config: Record<string, unknown>) => config),
  resolveAdapterConfigForRuntime: vi.fn(async (_companyId: string, config: Record<string, unknown>) => ({ config })),
}));
const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));
const mockListOpenCodeModels = vi.hoisted(() => vi.fn());

const mockAgentInstructionsService = vi.hoisted(() => ({
  materializeManagedBundle: vi.fn(),
  getBundle: vi.fn(),
  readFile: vi.fn(),
  updateBundle: vi.fn(),
  writeFile: vi.fn(),
  deleteFile: vi.fn(),
  exportFiles: vi.fn(),
  ensureManagedBundle: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  cancelActiveForAgent: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  linkManyForApproval: vi.fn(),
}));

const mockApprovalService = vi.hoisted(() => ({
  create: vi.fn(),
  getById: vi.fn(),
}));

const mockInstanceSettingsService = vi.hoisted(() => ({
  getGeneral: vi.fn(async () => ({ censorUsernameInLogs: false })),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("@paperclipai/adapter-opencode-local/server", async () => {
    const actual = await vi.importActual<typeof import("@paperclipai/adapter-opencode-local/server")>("@paperclipai/adapter-opencode-local/server");
    return {
      ...actual,
      listOpenCodeModels: mockListOpenCodeModels,
    };
  });

  vi.doMock("../services/index.js", () => ({
    agentService: () => ({}),
    agentInstructionsService: () => mockAgentInstructionsService,
    accessService: () => mockAccessService,
    approvalService: () => mockApprovalService,
    builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
    companySkillService: () => mockCompanySkillService,
    budgetService: () => mockBudgetService,
    heartbeatService: () => mockHeartbeatService,
    issueApprovalService: () => mockIssueApprovalService,
    issueService: () => ({}),
    logActivity: mockLogActivity,
    secretService: () => mockSecretService,
    syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
    workspaceOperationService: () => ({}),
  }));

  vi.doMock("../services/instance-settings.js", () => ({
    instanceSettingsService: () => mockInstanceSettingsService,
  }));

  vi.doMock("../services/environments.js", () => ({
    environmentService: () => mockEnvironmentService,
  }));
}

registerModuleMocks();
const [{ agentRoutes }, { errorHandler }] = await Promise.all([
  vi.importActual<typeof import("../routes/agents.js")>("../routes/agents.js"),
  vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
]);

const refreshableAdapterType = "refreshable_adapter_route_test";

async function createApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", agentRoutes({} as any));
  app.use(errorHandler);
  return app;
}

async function requestApp(
  app: express.Express,
  buildRequest: (baseUrl: string) => request.Test,
) {
  const { createServer } = await vi.importActual<typeof import("node:http")>("node:http");
  const server = createServer(app);
  try {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected HTTP server to listen on a TCP port");
    }
    return await buildRequest(`http://127.0.0.1:${address.port}`);
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  }
}

async function unregisterTestAdapter(type: string) {
  const { unregisterServerAdapter } = await import("../adapters/index.js");
  unregisterServerAdapter(type);
}

describe("adapter model refresh route", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockCompanySkillService.resolveRequestedSkillKeys.mockResolvedValue([]);
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.hasPermission.mockResolvedValue(true);
    mockAccessService.ensureMembership.mockResolvedValue(undefined);
    mockAccessService.setPrincipalPermission.mockResolvedValue(undefined);
    mockLogActivity.mockResolvedValue(undefined);
    mockEnvironmentService.getById.mockReset();
    mockEnvironmentService.getById.mockResolvedValue(null);
    mockListOpenCodeModels.mockReset();
    mockListOpenCodeModels.mockResolvedValue([{ id: "dynamic-opencode-model", label: "dynamic-opencode-model" }]);
    await unregisterTestAdapter(refreshableAdapterType);
  });

  afterEach(async () => {
    await unregisterTestAdapter(refreshableAdapterType);
  });

  it.each([
    { qualification: "pending", qualified: false, status: 422 },
    { qualification: "released", qualified: true, status: 200 },
  ])("keeps $qualification Kimi model selection separate from other provider catalogs", async ({ qualified, status }) => {
    const { PAPERCLIP_RUNNER_ACPX_PROFILES } = await import("@paperclipai/adapter-utils");
    const kimi = PAPERCLIP_RUNNER_ACPX_PROFILES.find(profile => profile.value === "kimi")! as { qualified: boolean };
    const previousQualified = kimi.qualified;
    const previousAdmission = process.env.PAPERCLIP_ACPX_CANDIDATE_ADMISSION;
    try {
      kimi.qualified = qualified;
      delete process.env.PAPERCLIP_ACPX_CANDIDATE_ADMISSION;
      const app = await createApp();
      const res = await requestApp(app, baseUrl =>
        request(baseUrl).get("/api/companies/company-1/adapters/paperclip_runner/models?provider=acpx&acpxAgent=kimi&refresh=1"),
      );

      expect(res.status, JSON.stringify(res.body)).toBe(status);
      if (qualified) expect(res.body).toEqual([]);
      else expect(res.body).toMatchObject({ code: "paperclip_runner_acpx_agent_unavailable" });
      expect(mockListOpenCodeModels).not.toHaveBeenCalled();
    } finally {
      kimi.qualified = previousQualified;
      if (previousAdmission === undefined) delete process.env.PAPERCLIP_ACPX_CANDIDATE_ADMISSION;
      else process.env.PAPERCLIP_ACPX_CANDIDATE_ADMISSION = previousAdmission;
    }
  });

  it("uses refreshModels when refresh=1 is requested", async () => {
    const listModels = vi.fn(async () => [{ id: "stale-model", label: "stale-model" }]);
    const refreshModels = vi.fn(async () => [{ id: "fresh-model", label: "fresh-model" }]);
    const { registerServerAdapter } = await import("../adapters/index.js");
    const adapter: ServerAdapterModule = {
      type: refreshableAdapterType,
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
      testEnvironment: async () => ({
        adapterType: refreshableAdapterType,
        status: "pass",
        checks: [],
        testedAt: new Date(0).toISOString(),
      }),
      listModels,
      refreshModels,
    };
    registerServerAdapter(adapter);

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).get(`/api/companies/company-1/adapters/${refreshableAdapterType}/models?refresh=1`),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([{ id: "fresh-model", label: "fresh-model" }]);
    expect(refreshModels).toHaveBeenCalledTimes(1);
    expect(listModels).not.toHaveBeenCalled();
  });

  it("skips OpenCode model discovery for non-local environments", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: "env-1",
      companyId: "company-1",
      name: "Remote SSH",
      driver: "ssh",
      config: {},
    });

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).get("/api/companies/company-1/adapters/opencode_local/models?environmentId=env-1"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual(openCodeFallbackModels);
    expect(mockListOpenCodeModels).not.toHaveBeenCalled();
  });

  it("keeps OpenCode model discovery enabled for local environments", async () => {
    mockEnvironmentService.getById.mockResolvedValue({
      id: "env-1",
      companyId: "company-1",
      name: "Local",
      driver: "local",
      config: {},
    });

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).get("/api/companies/company-1/adapters/opencode_local/models?environmentId=env-1"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([{ id: "dynamic-opencode-model", label: "dynamic-opencode-model" }]);
    expect(mockListOpenCodeModels).toHaveBeenCalledTimes(1);
  });

  it("lists and refreshes routed boundless and openrouter catalogs for paperclip_runner and opencode_local", async () => {
    const boundless = await import("../services/boundless-models.js");
    const openrouter = await import("../services/openrouter-models.js");
    const boundlessCatalog = [
      { id: "deepseek/deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash 1017" },
      { id: "boundless/deepseek-v4.1-flash-1214-abliterated", label: "DeepSeek V4.1 Flash 1214 Abliterated", access: "apply" },
    ];
    const openrouterCatalog = [
      { id: "openrouter/anthropic/claude-sonnet-4", label: "Claude Sonnet 4" },
    ];
    const listBoundless = vi.spyOn(boundless, "listBoundlessModels").mockResolvedValue(boundlessCatalog);
    const listOpenRouter = vi.spyOn(openrouter, "listOpenRouterModels").mockResolvedValue(openrouterCatalog);
    try {
      const app = await createApp();
      for (const adapterType of ["paperclip_runner", "opencode_local"]) {
        const boundlessRes = await requestApp(app, (baseUrl) =>
          request(baseUrl).get(`/api/companies/company-1/adapters/${adapterType}/models?provider=boundless`),
        );
        expect(boundlessRes.status, JSON.stringify(boundlessRes.body)).toBe(200);
        expect(boundlessRes.body).toEqual(boundlessCatalog);
        expect(listBoundless).toHaveBeenLastCalledWith(false);

        const boundlessRefreshed = await requestApp(app, (baseUrl) =>
          request(baseUrl).get(`/api/companies/company-1/adapters/${adapterType}/models?provider=boundless&refresh=true`),
        );
        expect(boundlessRefreshed.status, JSON.stringify(boundlessRefreshed.body)).toBe(200);
        expect(boundlessRefreshed.body).toEqual(boundlessCatalog);
        expect(listBoundless).toHaveBeenLastCalledWith(true);

        const openrouterRes = await requestApp(app, (baseUrl) =>
          request(baseUrl).get(`/api/companies/company-1/adapters/${adapterType}/models?provider=openrouter`),
        );
        expect(openrouterRes.status, JSON.stringify(openrouterRes.body)).toBe(200);
        expect(openrouterRes.body).toEqual(openrouterCatalog);
        expect(listOpenRouter).toHaveBeenLastCalledWith(false);

        const openrouterRefreshed = await requestApp(app, (baseUrl) =>
          request(baseUrl).get(`/api/companies/company-1/adapters/${adapterType}/models?provider=openrouter&refresh=1`),
        );
        expect(openrouterRefreshed.status, JSON.stringify(openrouterRefreshed.body)).toBe(200);
        expect(openrouterRefreshed.body).toEqual(openrouterCatalog);
        expect(listOpenRouter).toHaveBeenLastCalledWith(true);
      }
      const invalid = await requestApp(app, (baseUrl) =>
        request(baseUrl).get("/api/companies/company-1/adapters/paperclip_runner/models?provider=acpx_codex"),
      );
      expect(invalid.status).toBe(422);
    } finally {
      listBoundless.mockRestore();
      listOpenRouter.mockRestore();
    }
  });
});
