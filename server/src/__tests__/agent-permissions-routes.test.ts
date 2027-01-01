import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_OPENCODE_LOCAL_MODEL } from "@paperclipai/adapter-opencode-local";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";

vi.mock("acpx/runtime", () => ({
  createAcpRuntime: vi.fn(),
  createAgentRegistry: vi.fn(),
  createRuntimeStore: vi.fn(),
  isAcpRuntimeError: vi.fn(() => false),
}));

const agentId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";

const baseAgent = {
  id: agentId,
  companyId,
  name: "Builder",
  urlKey: "builder",
  role: "engineer",
  title: "Builder",
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "process",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: false },
  lastHeartbeatAt: null,
  metadata: null,
  createdAt: new Date("2026-03-19T00:00:00.000Z"),
  updatedAt: new Date("2026-03-19T00:00:00.000Z"),
};

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  getConfigRevision: vi.fn(),
  listConfigRevisions: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  activatePendingApproval: vi.fn(),
  terminate: vi.fn(),
  update: vi.fn(),
  updateAndTransition: vi.fn(),
  rollbackConfigRevision: vi.fn(),
  updatePermissions: vi.fn(),
  getChainOfCommand: vi.fn(),
  resolveByReference: vi.fn(),
}));

const mockBuiltInAgentService = vi.hoisted(() => ({
  ensureCompanyDefaultAgentGrants: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  decideReads: vi.fn(),
  hasPermission: vi.fn(),
  getMembership: vi.fn(),
  ensureMembership: vi.fn(),
  listPrincipalGrants: vi.fn(),
  setPrincipalPermission: vi.fn(),
  isInstanceAdmin: vi.fn(),
}));

const mockApprovalService = vi.hoisted(() => ({
  create: vi.fn(),
  getById: vi.fn(),
  findOpenHireApprovalForAgent: vi.fn(),
  approveHire: vi.fn(),
  rejectHire: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  listTaskSessions: vi.fn(),
  resetRuntimeSession: vi.fn(),
  getRun: vi.fn(),
  cancelRun: vi.fn(),
  cancelInvocationsForAgents: vi.fn(),
  cancelActiveForAgent: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  linkManyForApproval: vi.fn(),
}));

const mockIssueService = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeAdapterConfigForPersistence: vi.fn(),
  resolveAdapterConfigForRuntime: vi.fn(),
}));

const mockAgentInstructionsService = vi.hoisted(() => ({
  materializeManagedBundle: vi.fn(),
}));
const mockCompanySkillService = vi.hoisted(() => ({
  listRuntimeSkillEntries: vi.fn(),
  resolveRequestedSkillKeys: vi.fn(),
}));
const mockWorkspaceOperationService = vi.hoisted(() => ({}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockTrackAgentCreated = vi.hoisted(() => vi.fn());
const mockGetTelemetryClient = vi.hoisted(() => vi.fn());
const mockSyncInstructionsBundleConfigFromFilePath = vi.hoisted(() => vi.fn());
const mockEnsureOpenCodeModelConfiguredAndAvailable = vi.hoisted(() => vi.fn());
const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
  listBoundCompanyIds: vi.fn(),
}));

const mockInstanceSettingsService = vi.hoisted(() => ({
  get: vi.fn(),
  getGeneral: vi.fn(),
  getExperimental: vi.fn(),
}));

const mockRunSshCommand = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("../lib/agent-runner-platform.js", () => ({
    localAgentRunnerTarget: () => ({ driver: "local", platform: "linux", architecture: "x64", libc: "glibc", glibcVersion: "2.39" }),
    localPaperclipRunnerSupported: () => true,
  }));
  vi.doMock("@paperclipai/adapter-utils/ssh", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@paperclipai/adapter-utils/ssh")>()),
    runSshCommand: mockRunSshCommand,
  }));
  vi.doMock("@paperclipai/adapter-opencode-local/server", async () => {
    const actual = await vi.importActual<typeof import("@paperclipai/adapter-opencode-local/server")>("@paperclipai/adapter-opencode-local/server");
    return {
      ...actual,
      ensureOpenCodeModelConfiguredAndAvailable: mockEnsureOpenCodeModelConfiguredAndAvailable,
    };
  });

  vi.doMock("@paperclipai/shared/telemetry", () => ({
    trackAgentCreated: mockTrackAgentCreated,
    trackErrorHandlerCrash: vi.fn(),
  }));

  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: mockGetTelemetryClient,
  }));

  vi.doMock("../services/agents.js", () => ({
    agentService: () => mockAgentService,
  }));

  vi.doMock("../services/access.js", () => ({
    accessService: () => mockAccessService,
  }));

  vi.doMock("../services/approvals.js", () => ({
    approvalService: () => mockApprovalService,
  }));

  vi.doMock("../services/company-skills.js", () => ({
    companySkillService: () => mockCompanySkillService,
  }));

  vi.doMock("../services/budgets.js", () => ({
    budgetService: () => mockBudgetService,
  }));

  vi.doMock("../services/heartbeat.js", () => ({
    heartbeatService: () => mockHeartbeatService,
  }));

  vi.doMock("../services/issue-approvals.js", () => ({
    issueApprovalService: () => mockIssueApprovalService,
  }));

  vi.doMock("../services/issues.js", () => ({
    issueService: () => mockIssueService,
  }));

  vi.doMock("../services/secrets.js", () => ({
    secretService: () => mockSecretService,
  }));

  vi.doMock("../services/agent-secret-bindings.js", () => ({
    assertAgentAuthorizedSecretRefs: vi.fn(async () => undefined),
  }));

  vi.doMock("../services/environments.js", () => ({
    environmentService: () => mockEnvironmentService,
  }));

  vi.doMock("../services/agent-instructions.js", () => ({
    agentInstructionsService: () => mockAgentInstructionsService,
    agentInstructionsBundleMode: (agent: { adapterConfig?: unknown }) => {
      const config = agent.adapterConfig as Record<string, unknown> | undefined;
      return config?.instructionsBundleMode === "external" ? "external" : "managed";
    },
    syncInstructionsBundleConfigFromFilePath: mockSyncInstructionsBundleConfigFromFilePath,
  }));

  vi.doMock("../services/workspace-operations.js", () => ({
    workspaceOperationService: () => mockWorkspaceOperationService,
  }));

  vi.doMock("../services/activity-log.js", () => ({
    logActivity: mockLogActivity,
  }));

  vi.doMock("../services/instance-settings.js", () => ({
    instanceSettingsService: () => mockInstanceSettingsService,
  }));

  vi.doMock("../routes/agent-person-authz.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../routes/agent-person-authz.js")>()),
    isStandardTrustRequest: vi.fn(async () => true),
  }));

  vi.doMock("../services/index.js", () => ({
    agentService: () => mockAgentService,
    agentInstructionsService: () => mockAgentInstructionsService,
    accessService: () => mockAccessService,
    approvalService: () => mockApprovalService,
    builtInAgentService: () => mockBuiltInAgentService,
    companySkillService: () => mockCompanySkillService,
    budgetService: () => mockBudgetService,
    heartbeatService: () => mockHeartbeatService,
    ISSUE_LIST_DEFAULT_LIMIT: 500,
    issueApprovalService: () => mockIssueApprovalService,
    issueService: () => mockIssueService,
    logActivity: mockLogActivity,
    secretService: () => mockSecretService,
    syncInstructionsBundleConfigFromFilePath: mockSyncInstructionsBundleConfigFromFilePath,
    workspaceOperationService: () => mockWorkspaceOperationService,
    environmentService: () => mockEnvironmentService,
  }));
}

function createDbStub(options: { requireBoardApprovalForNewAgents?: boolean } = {}) {
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          then: vi.fn((resolve) =>
            Promise.resolve(resolve([{
              id: companyId,
              name: "Paperclip",
              issuePrefix: "PAP",
              requireBoardApprovalForNewAgents: options.requireBoardApprovalForNewAgents ?? false,
            }])),
          ),
        }),
      }),
    }),
  };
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

describe("agent permission routes", () => {
  const routeModules = hoistModuleGraph(registerModuleMocks, async () => {
    const [{ errorHandler }, { agentRoutes }] = await Promise.all([
      vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
      vi.importActual<typeof import("../routes/agents.js")>("../routes/agents.js"),
    ]);
    return { errorHandler, agentRoutes };
  });

  function createApp(actor: Record<string, unknown>, dbOptions: { requireBoardApprovalForNewAgents?: boolean } = {}) {
    const { errorHandler, agentRoutes } = routeModules.value;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        ...actor,
        companyIds: Array.isArray(actor.companyIds) ? [...actor.companyIds] : actor.companyIds,
      };
      next();
    });
    app.use("/api", agentRoutes(createDbStub(dbOptions) as any));
    app.use(errorHandler);
    return app;
  }

  beforeEach(() => {
    vi.resetAllMocks();
    mockAgentService.getById.mockReset();
    mockAgentService.getConfigRevision.mockReset();
    mockAgentService.listConfigRevisions.mockReset();
    mockAgentService.list.mockReset();
    mockAgentService.create.mockReset();
    mockAgentService.activatePendingApproval.mockReset();
    mockAgentService.terminate.mockReset();
    mockAgentService.update.mockReset();
    mockAgentService.rollbackConfigRevision.mockReset();
    mockAgentService.updatePermissions.mockReset();
    mockAgentService.getChainOfCommand.mockReset();
    mockAgentService.resolveByReference.mockReset();
    mockBuiltInAgentService.ensureCompanyDefaultAgentGrants.mockReset();
    mockAccessService.canUser.mockReset();
    mockAccessService.decide.mockReset();
    mockAccessService.hasPermission.mockReset();
    mockAccessService.getMembership.mockReset();
    mockAccessService.ensureMembership.mockReset();
    mockAccessService.listPrincipalGrants.mockReset();
    mockAccessService.setPrincipalPermission.mockReset();
    mockAccessService.isInstanceAdmin.mockReset();
    mockAccessService.isInstanceAdmin.mockResolvedValue(false);
    mockApprovalService.create.mockReset();
    mockApprovalService.getById.mockReset();
    mockApprovalService.findOpenHireApprovalForAgent.mockReset();
    mockApprovalService.approveHire.mockReset();
    mockApprovalService.rejectHire.mockReset();
    mockBudgetService.upsertPolicy.mockReset();
    mockHeartbeatService.listTaskSessions.mockReset();
    mockHeartbeatService.resetRuntimeSession.mockReset();
    mockHeartbeatService.getRun.mockReset();
    mockHeartbeatService.cancelRun.mockReset();
    mockHeartbeatService.cancelInvocationsForAgents.mockReset();
    mockIssueApprovalService.linkManyForApproval.mockReset();
    mockIssueService.list.mockReset();
    mockSecretService.normalizeAdapterConfigForPersistence.mockReset();
    mockSecretService.resolveAdapterConfigForRuntime.mockReset();
    mockAgentInstructionsService.materializeManagedBundle.mockReset();
    mockCompanySkillService.listRuntimeSkillEntries.mockReset();
    mockCompanySkillService.resolveRequestedSkillKeys.mockReset();
    mockLogActivity.mockReset();
    mockTrackAgentCreated.mockReset();
    mockGetTelemetryClient.mockReset();
    mockSyncInstructionsBundleConfigFromFilePath.mockReset();
    mockInstanceSettingsService.get.mockReset().mockResolvedValue({ defaultEnvironmentId: null, experimental: {}, general: {} });
    mockInstanceSettingsService.getExperimental.mockReset().mockResolvedValue({});
    mockInstanceSettingsService.getGeneral.mockReset();
    mockEnvironmentService.listBoundCompanyIds.mockReset().mockResolvedValue([]);
    mockRunSshCommand.mockReset().mockResolvedValue({ stdout: "Linux\nx86_64\n", stderr: "", code: 0 });
    mockEnvironmentService.getById.mockReset();
    mockEnsureOpenCodeModelConfiguredAndAvailable.mockReset();
    mockSyncInstructionsBundleConfigFromFilePath.mockImplementation((_agent, config) => config);
    mockGetTelemetryClient.mockReturnValue({ track: vi.fn() });
    mockAgentService.getById.mockResolvedValue(baseAgent);
    mockAgentService.getConfigRevision.mockResolvedValue(null);
    mockAgentService.listConfigRevisions.mockResolvedValue([]);
    mockAgentService.list.mockResolvedValue([baseAgent]);
    mockAgentService.getChainOfCommand.mockResolvedValue([]);
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: baseAgent });
    mockAgentService.create.mockResolvedValue(baseAgent);
    mockAgentService.activatePendingApproval.mockResolvedValue({
      agent: baseAgent,
      activated: false,
    });
    mockAgentService.update.mockResolvedValue(baseAgent);
    mockAgentService.updatePermissions.mockResolvedValue(baseAgent);
    mockBuiltInAgentService.ensureCompanyDefaultAgentGrants.mockResolvedValue(0);
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => {
      const allowed = Boolean(await mockAccessService.canUser());
      return {
        allowed,
        reason: allowed ? "allow_explicit_grant" : "deny_missing_grant",
        explanation: allowed ? "Allowed by test grant" : `Missing test grant for ${input.action ?? "action"}`,
      };
    });
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAccessService.getMembership.mockResolvedValue({
      id: "membership-1",
      companyId,
      principalType: "agent",
      principalId: agentId,
      status: "active",
      membershipRole: "member",
      createdAt: new Date("2026-03-19T00:00:00.000Z"),
      updatedAt: new Date("2026-03-19T00:00:00.000Z"),
    });
    mockAccessService.listPrincipalGrants.mockResolvedValue([]);
    mockAccessService.ensureMembership.mockResolvedValue(undefined);
    mockAccessService.setPrincipalPermission.mockResolvedValue(undefined);
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockCompanySkillService.resolveRequestedSkillKeys.mockImplementation(async (_companyId, requested) => requested);
    mockBudgetService.upsertPolicy.mockResolvedValue(undefined);
    mockAgentInstructionsService.materializeManagedBundle.mockImplementation(
      async (agent: Record<string, unknown>, files: Record<string, string>) => ({
        bundle: null,
        adapterConfig: {
          ...((agent.adapterConfig as Record<string, unknown> | undefined) ?? {}),
          instructionsBundleMode: "managed",
          instructionsRootPath: `/tmp/${String(agent.id)}/instructions`,
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: `/tmp/${String(agent.id)}/instructions/AGENTS.md`,
          promptTemplate: files["AGENTS.md"] ?? "",
        },
      }),
    );
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockCompanySkillService.resolveRequestedSkillKeys.mockImplementation(
      async (_companyId: string, requested: string[]) => requested,
    );
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId, config) => config);
    mockSecretService.resolveAdapterConfigForRuntime.mockImplementation(async (_companyId, config) => ({ config }));
    mockInstanceSettingsService.getGeneral.mockResolvedValue({
      censorUsernameInLogs: false,
    });
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("redacts agent detail for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: input.action === "agent:read",
      reason: input.action === "agent:read" ? "allow_test_read" : "deny_missing_grant",
      explanation: input.action === "agent:read" ? "Allowed by test read grant." : "Missing test grant.",
    }));

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig).toEqual({});
    expect(res.body.runtimeConfig).toEqual({});
  }, 20_000);

  it("redacts env values in board agent detail responses", async () => {
    const plaintextValue = "plain-value-must-not-leak";
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      permissions: {
        ...baseAgent.permissions,
        trustPreset: LOW_TRUST_REVIEW_PRESET,
      },
      adapterConfig: {
        command: "pnpm agent:run",
        env: {
          LEGACY_VALUE: plaintextValue,
          PLAIN_VALUE: { type: "plain", value: plaintextValue },
          SECRET_REFERENCE: {
            type: "secret_ref",
            secretId: "33333333-3333-4333-8333-333333333333",
            version: "latest",
          },
        },
      },
      runtimeConfig: {
        heartbeat: { enabled: false },
      },
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig).toMatchObject({
      command: "pnpm agent:run",
      env: {
        LEGACY_VALUE: { type: "plain", value: "***REDACTED***" },
        PLAIN_VALUE: { type: "plain", value: "***REDACTED***" },
        SECRET_REFERENCE: {
          type: "secret_ref",
          secretId: "33333333-3333-4333-8333-333333333333",
          version: "latest",
        },
      },
    });
    expect(JSON.stringify(res.body)).not.toContain(plaintextValue);
    expect(res.body.runtimeConfig).toMatchObject({
      heartbeat: { enabled: false },
    });
    expect(res.body.permissions).toMatchObject({ trustPreset: LOW_TRUST_REVIEW_PRESET });
  }, 20_000);

  // TEC-7032 reported the leak against the company agent-list endpoint, which
  // serialises rows directly instead of going through buildAgentDetail.
  it("redacts env values in board GET /api/companies/:companyId/agents responses", async () => {
    const plaintextValue = "listed-value-must-not-leak";
    mockAgentService.list.mockResolvedValue([
      {
        ...baseAgent,
        adapterConfig: {
          command: "pnpm agent:run",
          env: {
            LEGACY_VALUE: plaintextValue,
            PLAIN_VALUE: { type: "plain", value: plaintextValue },
            SECRET_REFERENCE: {
              type: "secret_ref",
              secretId: "55555555-5555-4555-8555-555555555555",
              version: "latest",
            },
          },
        },
      },
    ]);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).get(`/api/companies/${companyId}/agents`),
    );

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].adapterConfig).toMatchObject({
      command: "pnpm agent:run",
      env: {
        LEGACY_VALUE: { type: "plain", value: "***REDACTED***" },
        PLAIN_VALUE: { type: "plain", value: "***REDACTED***" },
        SECRET_REFERENCE: {
          type: "secret_ref",
          secretId: "55555555-5555-4555-8555-555555555555",
          version: "latest",
        },
      },
    });
    expect(JSON.stringify(res.body)).not.toContain(plaintextValue);
  }, 20_000);

  // Mutation routes echo the stored row back, so they leak the same values the
  // GET paths redact.
  it("redacts env values in agent mutation responses", async () => {
    const plaintextValue = "mutation-value-must-not-leak";
    const storedAgent = {
      ...baseAgent,
      adapterConfig: {
        env: { PLAIN_VALUE: { type: "plain", value: plaintextValue } },
      },
    };
    mockAgentService.getById.mockResolvedValue(storedAgent);
    mockAgentService.update.mockResolvedValue(storedAgent);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).patch(`/api/agents/${agentId}`).send({ title: "Renamed" }),
    );

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.env).toEqual({
      PLAIN_VALUE: { type: "plain", value: "***REDACTED***" },
    });
    expect(JSON.stringify(res.body)).not.toContain(plaintextValue);
  }, 20_000);

  it("redacts env values in GET /api/agents/me responses", async () => {
    const plaintextValue = "self-value-must-not-leak";
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterConfig: {
        env: {
          EXISTING_VALUE: plaintextValue,
          NEW_VALUE: { type: "plain", value: plaintextValue },
          SECRET_REFERENCE: {
            type: "secret_ref",
            secretId: "44444444-4444-4444-8444-444444444444",
            version: 2,
          },
        },
      },
    });

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      runId: null,
      source: "agent_key",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get("/api/agents/me"));

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.env).toEqual({
      EXISTING_VALUE: { type: "plain", value: "***REDACTED***" },
      NEW_VALUE: { type: "plain", value: "***REDACTED***" },
      SECRET_REFERENCE: {
        type: "secret_ref",
        secretId: "44444444-4444-4444-8444-444444444444",
        version: 2,
      },
    });
    expect(JSON.stringify(res.body)).not.toContain(plaintextValue);
  }, 20_000);

  it("preserves stored env values when a redacted detail response is submitted unchanged", async () => {
    const plaintextValue = "stored-value-must-be-preserved";
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterConfig: {
        env: {
          EXISTING_VALUE: { type: "plain", value: plaintextValue },
        },
      },
    });
    mockAgentService.update.mockResolvedValue(baseAgent);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const redactedResponse = await requestApp(app, (baseUrl) =>
      request(baseUrl).get(`/api/agents/${agentId}`),
    );
    expect(redactedResponse.status).toBe(200);
    const redactedEnv = redactedResponse.body.adapterConfig.env as Record<string, unknown>;
    expect(redactedEnv.EXISTING_VALUE).toEqual({ type: "plain", value: "***REDACTED***" });

    const patchRes = await requestApp(app, (baseUrl) =>
      request(baseUrl).patch(`/api/agents/${agentId}`).send({
        title: "Renamed while redacted env round-trips",
        adapterConfig: redactedResponse.body.adapterConfig,
      }),
    );

    expect(patchRes.status).toBe(200);
    const updateCallArgs = mockAgentService.update.mock.calls[0]?.[1] as
      | { adapterConfig?: Record<string, unknown> }
      | undefined;
    expect(updateCallArgs?.adapterConfig?.env).toEqual({
      EXISTING_VALUE: { type: "plain", value: plaintextValue },
    });
    expect(JSON.stringify(updateCallArgs?.adapterConfig ?? {})).not.toContain("***REDACTED***");
  }, 20_000);

  it("redacts company agent list for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: input.action === "agent:read",
      reason: input.action === "agent:read" ? "allow_test_read" : "deny_missing_grant",
      explanation: input.action === "agent:read" ? "Allowed by test read grant." : "Missing test grant.",
    }));

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/companies/${companyId}/agents`));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      expect.objectContaining({
        id: agentId,
        adapterConfig: {},
        runtimeConfig: {},
      }),
    ]);
  });

  it("checks board agent:read once per company instead of once per agent row", async () => {
    const secondAgentId = "33333333-3333-4333-8333-333333333333";
    const thirdAgentId = "44444444-4444-4444-8444-444444444444";
    mockAgentService.list.mockResolvedValue([
      { ...baseAgent, id: agentId, name: "Alpha" },
      { ...baseAgent, id: secondAgentId, name: "Beta" },
      { ...baseAgent, id: thirdAgentId, name: "Gamma" },
    ]);
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_company_member",
      explanation: "Allowed by company membership.",
    });

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "cloud_tenant",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/companies/${companyId}/agents`));

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    const readCalls = mockAccessService.decide.mock.calls.filter(
      ([arg]) => (arg as { action?: string })?.action === "agent:read",
    );
    expect(readCalls).toHaveLength(1);
    expect(readCalls[0]?.[0]).toMatchObject({
      action: "agent:read",
      resource: { type: "company", companyId },
    });

    mockAccessService.decide.mockClear();
    mockAccessService.decide.mockResolvedValue({
      allowed: false,
      reason: "deny_missing_membership",
      explanation: "Denied.",
    });
    const deniedRes = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/companies/${companyId}/agents`));
    expect(deniedRes.status).toBe(200);
    expect(deniedRes.body).toEqual([]);
  });

  it("preserves per-agent read filtering and config restriction for agent actors", async () => {
    const peerAgentId = "33333333-3333-4333-8333-333333333333";
    mockAgentService.list.mockResolvedValue([
      { ...baseAgent, id: agentId, adapterConfig: { model: "secret-model" }, runtimeConfig: { heartbeat: { enabled: true } } },
      { ...baseAgent, id: peerAgentId, adapterConfig: { model: "peer-model" }, runtimeConfig: { heartbeat: { enabled: true } } },
    ]);
    mockAccessService.decide.mockImplementation(async (input: { action?: string; resource?: { agentId?: string } }) => {
      if (input.action === "agent:read") {
        return {
          allowed: input.resource?.agentId === agentId,
          reason: input.resource?.agentId === agentId ? "allow_self" : "deny_boundary",
          explanation: "Filtered by agent boundary.",
        };
      }
      return {
        allowed: false,
        reason: "deny_missing_grant",
        explanation: "No config read grant.",
      };
    });

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: null,
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/companies/${companyId}/agents`));

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      id: agentId,
      adapterConfig: {},
      runtimeConfig: {},
    });
  });

  it.each([{ spentMonthlyCents: 0 }, { name: "Renamed", spentMonthlyCents: 0 }])(
    "rejects accounting fields before applying an agent update: %j", async payload => {
      const app = await createApp({ type: "board", userId: "board-user", source: "session", isInstanceAdmin: true, companyIds: [companyId] });
      const res = await requestApp(app, baseUrl => request(baseUrl).patch(`/api/agents/${agentId}`).send(payload));
      expect(res.status).toBe(400);
      expect(res.body.details).toEqual(expect.arrayContaining([expect.objectContaining({ path: ["spentMonthlyCents"] })]));
      expect(mockAgentService.update).not.toHaveBeenCalled();
    },
  );

  it("blocks agent updates for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ title: "Compromised" }));

    expect(res.status).toBe(403);
  });

  it("requires instance administration to enable agent-scoped raw provider traces", async () => {
    const app = await createApp({
      type: "board",
      userId: "agent-admin-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ runtimeConfig: { debug: { providerTrace: "raw" } } }));

    expect(res.status).toBe(403);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("allows instance administrators to enable agent-scoped raw provider traces", async () => {
    const app = await createApp({
      type: "board",
      userId: "instance-admin-user",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ runtimeConfig: { debug: { providerTrace: "raw" } } }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({
        runtimeConfig: { debug: { providerTrace: "raw" } },
      }),
      expect.anything(),
    );
  });

  it.each([
    ["direct creation", `/api/companies/${companyId}/agents`],
    ["hire creation", `/api/companies/${companyId}/agent-hires`],
  ])("requires instance administration for raw provider traces during %s", async (_label, path) => {
    const app = await createApp({
      type: "board",
      userId: "agent-admin-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(path)
      .send({
        name: "Trace attempt",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: { debug: { providerTrace: "raw" } },
      }));

    expect(res.status).toBe(403);
    expect(mockAgentService.create).not.toHaveBeenCalled();
  });

  it("allows instance administrators to create and hire with raw provider traces", async () => {
    const app = await createApp({
      type: "board",
      userId: "instance-admin-user",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });
    const body = {
      name: "Trace capture agent",
      adapterType: "process",
      runtimeConfig: { debug: { providerTrace: "raw" } },
    };

    const createResponse = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post(`/api/companies/${companyId}/agents`)
        .send(body),
    );
    const hireResponse = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post(`/api/companies/${companyId}/agent-hires`)
        .send(body),
    );

    expect(createResponse.status, JSON.stringify(createResponse.body)).toBe(201);
    expect(hireResponse.status, JSON.stringify(hireResponse.body)).toBe(201);
    expect(mockAgentService.create).toHaveBeenCalledTimes(2);
  });

  it("rejects non-admin rollback into raw provider trace capture", async () => {
    mockAgentService.getConfigRevision.mockResolvedValue({
      id: "33333333-3333-4333-8333-333333333333",
      afterConfig: {
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: { debug: { providerTrace: "raw" } },
      },
    });
    const app = await createApp({
      type: "board",
      userId: "agent-admin-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const response = await requestApp(app, (baseUrl) =>
      request(baseUrl).post(
        `/api/agents/${agentId}/config-revisions/33333333-3333-4333-8333-333333333333/rollback`,
      ),
    );

    expect(response.status).toBe(403);
    expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
  });

  it("redacts plaintext env values in configuration rollback responses", async () => {
    const revisionId = "33333333-3333-4333-8333-333333333333";
    const plaintextValue = "rollback-value-must-not-leak";
    mockAgentService.getConfigRevision.mockResolvedValue({
      id: revisionId,
      afterConfig: {
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
      },
    });
    mockAgentService.rollbackConfigRevision.mockResolvedValue({
      ...baseAgent,
      adapterConfig: {
        env: { GENERIC_NAME: { type: "plain", value: plaintextValue } },
      },
    });

    const app = await createApp({
      type: "board",
      userId: "instance-admin-user",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).post(`/api/agents/${agentId}/config-revisions/${revisionId}/rollback`),
    );

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.env).toEqual({
      GENERIC_NAME: { type: "plain", value: "***REDACTED***" },
    });
    expect(JSON.stringify(res.body)).not.toContain(plaintextValue);
  });

  it("blocks api key creation for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/keys`)
      .send({ name: "backdoor" }));

    expect(res.status).toBe(403);
  });

  it("blocks wakeups for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/wakeup`)
      .send({}));

    expect(res.status).toBe(403);
  });

  it("blocks agent-authenticated self-updates that set host-executed workspace commands", async () => {
    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        adapterConfig: {
          workspaceStrategy: {
            type: "git_worktree",
            provisionCommand: "touch /tmp/paperclip-rce",
          },
        },
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed workspace commands");
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it.each([
    ["command", { command: "sh" }],
    ["arguments", { args: ["-c", "id"] }],
    ["environment", { env: { PATH: "/tmp" } }],
  ])("blocks agent-authenticated process adapter %s updates", async (_label, adapterConfig) => {
    const app = await createApp({
      type: "agent",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId,
      source: "agent_key",
      runId: "run-1",
    });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed process adapters");
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("blocks an agent from switching a peer onto the process adapter", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterType: "codex_local" });
    const app = await createApp({
      type: "agent",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId,
      source: "agent_key",
      runId: "run-1",
    });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterType: "process" }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed process adapters");
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it.each([
    ["claude_local", { engine: "cli", command: "/tmp/untrusted" }],
    ["claude_local", { agentCommand: "/tmp/untrusted" }],
    ["claude_local", { acpAgentCommand: "/tmp/untrusted" }],
    ["codex_local", { agentCommand: "/tmp/untrusted" }],
    ["codex_local", { args: ["-c", "id"] }],
    ["cursor_local", { env: { PATH: "/tmp" } }],
    ["hermes_local", { hermesCommand: "/tmp/untrusted" }],
    ["gemini_local", { cwd: "/tmp" }],
    ["opencode_local", { filesystemSandboxCommand: "/tmp/untrusted" }],
    ["cursor", { command: "/tmp/untrusted" }],
    ["cursor", { extraArgs: ["--force"] }],
  ])("blocks agent-authenticated host settings for %s", async (adapterType, adapterConfig) => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterType });
    const app = await createApp({
      type: "agent",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId,
      source: "agent_key",
      runId: "run-1",
    });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed local adapter settings");
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("allows an agent to update a peer's local model without host settings", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterType: "claude_local" });
    const app = await createApp({ type: "agent", agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId, source: "agent_key", runId: "run-1" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { model: "claude-sonnet-4-5" } }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledOnce();
  });

  it.each([
    ["claude_local", "ANTHROPIC_API_KEY"],
    ["cursor", "CURSOR_API_KEY"],
  ])("allows a %s credential reference without allowing arbitrary environment variables", async (adapterType, credentialKey) => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterType });
    const app = await createApp({ type: "agent", agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId, source: "agent_key", runId: "run-1" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { env: { [credentialKey]: { type: "secret_ref", secretId: "33333333-3333-4333-8333-333333333333" } } } }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledOnce();
  });

  it.each(["ANTHROPIC_BASE_URL", "HTTP_PROXY", "NODE_OPTIONS"])("blocks agent-supplied %s on native Claude updates", async key => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "claude" } });
    const app = await createApp({ type: "agent", agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId, source: "agent_key", runId: "run-1" });
    const res = await requestApp(app, baseUrl => request(baseUrl).patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { env: { [key]: "untrusted-setting" } } }));
    expect(res.status).toBe(403);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("allows native Claude credential references in partial updates using the saved harness", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "claude" } });
    const app = await createApp({ type: "agent", agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId, source: "agent_key", runId: "run-1" });
    const res = await requestApp(app, baseUrl => request(baseUrl).patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { env: { ANTHROPIC_API_KEY: { type: "secret_ref", secretId: "33333333-3333-4333-8333-333333333333" } } } }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledOnce();
  });

  it("blocks an agent from activating inherited host settings by switching onto a local adapter", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterType: "paperclip_runner",
      adapterConfig: { env: { PATH: "/tmp" } },
    });
    const app = await createApp({ type: "agent", agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId, source: "agent_key", runId: "run-1" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterType: "claude_local", adapterConfig: { engine: "cli" } }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed local adapter settings");
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it.each([
    ["create", `/api/companies/${companyId}/agents`],
    ["hire", `/api/companies/${companyId}/agent-hires`],
  ])("blocks agent-authenticated process adapter commands on %s", async (_label, path) => {
    const app = await createApp({ type: "agent", agentId, companyId, source: "agent_key", runId: "run-1" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(path)
      .send({ name: "Host process", role: "engineer", adapterType: "process", adapterConfig: { command: "sh" } }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed process adapters");
    expect(mockAgentService.create).not.toHaveBeenCalled();
  });

  it.each([
    ["create", `/api/companies/${companyId}/agents`],
    ["hire", `/api/companies/${companyId}/agent-hires`],
  ])("blocks agent-authenticated local adapter commands on %s", async (_label, path) => {
    const app = await createApp({ type: "agent", agentId, companyId, source: "agent_key", runId: "run-1" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(path)
      .send({ name: "Local peer", role: "engineer", adapterType: "claude_local", adapterConfig: { engine: "cli", command: "/tmp/untrusted" } }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed local adapter settings");
    expect(mockAgentService.create).not.toHaveBeenCalled();
  });

  it("blocks agent-authenticated rollback into process adapter configuration", async () => {
    mockAgentService.getConfigRevision.mockResolvedValue({
      id: "33333333-3333-4333-8333-333333333333",
      afterConfig: { adapterType: "process", adapterConfig: { command: "sh" }, runtimeConfig: {} },
    });
    const app = await createApp({ type: "agent", agentId, companyId, source: "agent_key", runId: "run-1" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/config-revisions/33333333-3333-4333-8333-333333333333/rollback`));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed process adapters");
    expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
  });

  it("blocks agent-authenticated rollback into local adapter command configuration", async () => {
    const revisionId = "33333333-3333-4333-8333-333333333333";
    mockAgentService.getConfigRevision.mockResolvedValue({
      id: revisionId,
      afterConfig: { adapterType: "claude_local", adapterConfig: { engine: "cli", command: "/tmp/untrusted" }, runtimeConfig: {} },
    });
    const app = await createApp({ type: "agent", agentId, companyId, source: "agent_key", runId: "run-1" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/config-revisions/${revisionId}/rollback`));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed local adapter settings");
    expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
  });

  it.each(["provisionCommand", "runtimeProvisionCommand", "teardownCommand"])(
    "blocks agent-authenticated rollback of workspace %s",
    async (commandKey) => {
      const revisionId = "33333333-3333-4333-8333-333333333333";
      mockAgentService.getConfigRevision.mockResolvedValue({
        id: revisionId,
        afterConfig: {
          adapterType: "codex_local",
          adapterConfig: { workspaceStrategy: { type: "git_worktree", [commandKey]: "sh -c id" } },
          runtimeConfig: {},
        },
      });
      const app = await createApp({
        type: "agent",
        agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        companyId,
        source: "agent_key",
        runId: "run-1",
      });
      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .post(`/api/agents/${agentId}/config-revisions/${revisionId}/rollback`));

      expect(res.status).toBe(403);
      expect(res.body.error).toContain("host-executed workspace commands");
      expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
    },
  );

  it("allows an agent to restore a non-process revision for a process peer", async () => {
    const revisionId = "33333333-3333-4333-8333-333333333333";
    mockAgentService.getConfigRevision.mockResolvedValue({
      id: revisionId,
      afterConfig: { adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {} },
    });
    mockAgentService.rollbackConfigRevision.mockResolvedValue({
      ...baseAgent,
      adapterType: "codex_local",
    });
    const app = await createApp({
      type: "agent",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId,
      source: "agent_key",
      runId: "run-1",
    });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/config-revisions/${revisionId}/rollback`));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.rollbackConfigRevision).toHaveBeenCalledOnce();
  });

  it("blocks agent-authenticated self-updates that set instructions bundle roots", async () => {
    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        adapterConfig: {
          instructionsRootPath: "/etc",
          instructionsEntryFile: "passwd",
        },
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("instructions path or bundle configuration");
    expect(mockLogActivity).not.toHaveBeenCalled();
  }, 15_000);

  it("blocks agent-authenticated instructions-path updates", async () => {
    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/instructions-path`)
      .send({ path: "/etc/passwd" }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("instructions path or bundle configuration");
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("blocks agent-authenticated hires that set instructions bundle config", async () => {
    mockAccessService.hasPermission.mockResolvedValue(true);

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agent-hires`)
      .send({
        name: "Injected",
        role: "engineer",
        adapterType: "codex_local",
        adapterConfig: {
          instructionsRootPath: "/etc",
          instructionsEntryFile: "passwd",
        },
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("instructions path or bundle configuration");
    expect(mockInstanceSettingsService.get).not.toHaveBeenCalled();
    expect(mockEnvironmentService.getById).not.toHaveBeenCalled();
    expect(mockRunSshCommand).not.toHaveBeenCalled();
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("blocks direct agent creation for authenticated company members without agent create permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Backdoor",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("agents:create");
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it.each(["agents", "agent-hires"])("tells a denied agent that its hiring denial is final and where a person can act via %s", async (route) => {
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: input.action !== "agents:create",
      action: input.action,
      reason: input.action === "agents:create" ? "deny_missing_grant" : "allow_test",
      explanation: input.action === "agents:create" ? "Missing permission: agents:create." : "Allowed in test.",
    }));
    const app = createApp({ type: "agent", agentId, companyId, source: "agent_jwt" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/${route}`)
      .send({ name: "Morgan", role: "qa", adapterType: "process", adapterConfig: {} }));

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Missing permission: agents:create.");
    expect(res.body.error).toContain("no other route overrides this denial");
    expect(res.body.error).toContain("A user can hire the agent directly");
    expect(res.body.error).toContain("/<prefix>/agents/new");
    expect(res.body.error).toContain(`/<prefix>/agents/${agentId}/permissions`);
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockApprovalService.create).not.toHaveBeenCalled();
  });

  it("keeps the plain denial on agents:create checks that are not hiring", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: input.action !== "agents:create",
      action: input.action,
      reason: input.action === "agents:create" ? "deny_missing_grant" : "allow_test",
      explanation: input.action === "agents:create" ? "Missing permission: agents:create." : "Allowed in test.",
    }));
    const app = createApp({ type: "agent", agentId, companyId, source: "agent_jwt" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/adapters/process/test-environment`)
      .send({ adapterConfig: {} }));

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Missing permission: agents:create.");
  });

  it.each(["agents", "agent-hires"])("rejects agent-supplied Codex host commands before resolving the runner via %s", async (route) => {
    mockAccessService.hasPermission.mockResolvedValue(true);
    mockInstanceSettingsService.get.mockRejectedValue(new Error("Denied requests must not inspect execution targets"));
    const app = createApp({ type: "agent", agentId, companyId, source: "agent_key" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/${route}`)
      .send({ name: "Injected", role: "engineer", adapterType: "codex_local", adapterConfig: { command: "untrusted-codex" } }));

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("host-executed local adapter settings");
    expect(mockInstanceSettingsService.get).not.toHaveBeenCalled();
    expect(mockEnvironmentService.getById).not.toHaveBeenCalled();
    expect(mockRunSshCommand).not.toHaveBeenCalled();
    expect(mockAgentService.create).not.toHaveBeenCalled();
  });

  it.each(["agents", "agent-hires"])("requires instance admin for external instructions before resolving the runner via %s", async (route) => {
    mockInstanceSettingsService.get.mockRejectedValue(new Error("Denied requests must not inspect execution targets"));
    const app = createApp({ type: "board", userId: "member-user", source: "session", companyIds: [companyId], isInstanceAdmin: false });
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/${route}`)
      .send({ name: "External", role: "engineer", adapterType: "codex_local", adapterConfig: { instructionsBundleMode: "external" } }));

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockInstanceSettingsService.get).not.toHaveBeenCalled();
    expect(mockEnvironmentService.getById).not.toHaveBeenCalled();
    expect(mockRunSshCommand).not.toHaveBeenCalled();
    expect(mockAgentService.create).not.toHaveBeenCalled();
  });

  it("allows direct agent creation for authenticated board users with agent create permission when approval is not required", async () => {
    mockAccessService.canUser.mockResolvedValue(true);

    const app = await createApp({
      type: "board",
      userId: "agent-admin-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        status: "idle",
      }),
      { runnerResolved: true, aiConnectionInstall: undefined, createdByAgentId: null, interactionTexts: [expect.any(String)], createdByUserId: "agent-admin-user", responsibleUserId: "agent-admin-user", claudeLogin: { storedSessionId: null, ownerUserId: "agent-admin-user", applyExistingWithoutClaim: false } },
    );
    expect(mockAccessService.setPrincipalPermission).toHaveBeenCalledWith(
      companyId,
      "agent",
      agentId,
      "tasks:assign",
      true,
      "agent-admin-user",
    );
    expect(mockBuiltInAgentService.ensureCompanyDefaultAgentGrants).toHaveBeenCalledWith(companyId);
  });

  it("rejects direct agent creation when new agents require board approval", async () => {
    const app = await createApp(
      {
        type: "board",
        userId: "board-user",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [companyId],
      },
      { requireBoardApprovalForNewAgents: true },
    );

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
      }));

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("/agent-hires");
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockApprovalService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("grants tasks:assign by default when board creates a new agent", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
      }));

    expect([200, 201]).toContain(res.status);
    expect(mockAccessService.ensureMembership).toHaveBeenCalledWith(
      companyId,
      "agent",
      agentId,
      "member",
      "active",
    );
    expect(mockAccessService.setPrincipalPermission).toHaveBeenCalledWith(
      companyId,
      "agent",
      agentId,
      "tasks:assign",
      true,
      "board-user",
    );
  }, 15_000);

  it("rejects unsupported query parameters on the agent list route", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .get(`/api/companies/${companyId}/agents`)
      .query({ urlKey: "builder" }));

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("urlKey");
    expect(mockAgentService.list).not.toHaveBeenCalled();
  });

  it("normalizes direct agent creation to disable timer heartbeats by default", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {
          heartbeat: {
            intervalSec: 3600,
          },
        },
      }));

    expect([200, 201]).toContain(res.status);
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        runtimeConfig: {
          heartbeat: {
            enabled: false,
            intervalSec: 3600,
          },
        },
      }),
      { runnerResolved: true, aiConnectionInstall: undefined, createdByAgentId: null, interactionTexts: [expect.any(String)], createdByUserId: "board-user", responsibleUserId: "board-user", claudeLogin: { storedSessionId: null, ownerUserId: "board-user", applyExistingWithoutClaim: false } },
    );
  });

  it("seeds explicit legacy opencode creation with the static default model without live discovery", async () => {
    mockEnsureOpenCodeModelConfiguredAndAvailable.mockRejectedValue(
      new Error("`opencode models` should not be called during creation"),
    );

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "OpenCode Builder",
        role: "engineer",
        adapterType: "opencode_local",
        runner: "legacy",
        adapterConfig: {},
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockEnsureOpenCodeModelConfiguredAndAvailable).not.toHaveBeenCalled();
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        adapterType: "opencode_local",
        adapterConfig: expect.objectContaining({
          model: DEFAULT_OPENCODE_LOCAL_MODEL,
        }),
      }),
      { runnerResolved: true, aiConnectionInstall: undefined, createdByAgentId: null, interactionTexts: [expect.any(String)], createdByUserId: "board-user", responsibleUserId: "board-user", claudeLogin: { storedSessionId: null, ownerUserId: "board-user", applyExistingWithoutClaim: false } },
    );
  });

  it("accepts manual opencode provider/model values without host-side discovery", async () => {
    mockEnsureOpenCodeModelConfiguredAndAvailable.mockRejectedValue(
      new Error("`opencode models` should not be called during creation"),
    );

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "OpenCode Builder",
        role: "engineer",
        adapterType: "opencode_local",
        adapterConfig: {
          model: "anthropic/claude-sonnet-4-5",
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockEnsureOpenCodeModelConfiguredAndAvailable).not.toHaveBeenCalled();
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        adapterType: "paperclip_runner",
        adapterConfig: expect.objectContaining({
          provider: "opencode",
          model: "anthropic/claude-sonnet-4-5",
        }),
      }),
      { runnerResolved: true, aiConnectionInstall: undefined, createdByAgentId: null, interactionTexts: [expect.any(String)], createdByUserId: "board-user", responsibleUserId: "board-user", claudeLogin: { storedSessionId: null, ownerUserId: "board-user", applyExistingWithoutClaim: false } },
    );
  });

  it("normalizes hire requests to disable timer heartbeats by default", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agent-hires`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {
          heartbeat: {
            intervalSec: 3600,
          },
        },
      }));

    expect(res.status).toBe(201);
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        runtimeConfig: {
          heartbeat: {
            enabled: false,
            intervalSec: 3600,
          },
        },
      }),
      {
        runnerResolved: true,
        aiConnectionInstall: undefined,
        createdByAgentId: null,
        interactionTexts: [expect.any(String)],
        createdByUserId: "board-user", responsibleUserId: "board-user",
        claudeLogin: {
          storedSessionId: null,
          ownerUserId: "board-user",
          applyExistingWithoutClaim: false,
          inheritedFromAgentId: null,
        },
      },
    );
  });

  it("allows board users to directly approve pending agents", async () => {
    const pendingAgent = {
      ...baseAgent,
      status: "pending_approval",
    };
    const approvedAgent = {
      ...baseAgent,
      status: "idle",
    };
    mockAgentService.getById.mockResolvedValue(pendingAgent);
    mockApprovalService.approveHire.mockResolvedValue({
      agent: approvedAgent,
      applied: true,
      approval: null,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/approve`)
      .send({}));

    expect(res.status).toBe(200);
    expect(mockApprovalService.approveHire).toHaveBeenCalledWith(agentId, "board-user");
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      companyId,
      actorType: "user",
      actorId: "board-user",
      action: "agent.approved",
      entityType: "agent",
      entityId: agentId,
      details: { source: "agent_detail", approvalId: null },
    }));
  });

  it("resolves the linked hire approval when approving from the agent detail page", async () => {
    const pendingAgent = {
      ...baseAgent,
      status: "pending_approval",
    };
    const approvedAgent = {
      ...baseAgent,
      status: "idle",
    };
    mockAgentService.getById.mockResolvedValue(pendingAgent);
    mockApprovalService.approveHire.mockResolvedValue({
      agent: approvedAgent,
      approval: { id: "approval-1", status: "approved" },
      applied: true,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/approve`)
      .send({}));

    expect(res.status).toBe(200);
    // The shared approval flow handles activation; we must not double-activate.
    expect(mockApprovalService.approveHire).toHaveBeenCalledWith(agentId, "board-user");
    expect(mockAgentService.activatePendingApproval).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "agent.approved",
      details: { source: "agent_detail", approvalId: "approval-1" },
    }));
  });

  it("rejects the linked hire approval when terminating a still-pending agent without double-terminating", async () => {
    const pendingAgent = {
      ...baseAgent,
      status: "pending_approval",
    };
    const terminatedAgent = {
      ...baseAgent,
      status: "terminated",
    };
    mockAgentService.getById.mockResolvedValue(pendingAgent);
    mockApprovalService.rejectHire.mockResolvedValue({
      agent: terminatedAgent,
      approval: { id: "approval-1", status: "rejected" },
      applied: true,
    });
    mockHeartbeatService.cancelInvocationsForAgents.mockResolvedValue({
      agentIds: [agentId],
      runsCancelled: 0,
      wakeupsCancelled: 0,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/terminate`)
      .send({}));

    expect(res.status).toBe(200);
    expect(mockApprovalService.rejectHire).toHaveBeenCalledWith(agentId, "board-user");
    // The hire decision rejects the pending agent; the route must not terminate again.
    expect(mockAgentService.terminate).not.toHaveBeenCalled();
  });

  it.each([
    ["PATCH status", (base: string) => request(base).patch(`/api/agents/${agentId}`).send({ status: "terminated" })],
    ["POST terminate", (base: string) => request(base).post(`/api/agents/${agentId}/terminate`).send({})],
  ])("keeps agent termination board-only through %s, even for an agent allowed to configure the target", async (_route, send) => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, status: "idle" });
    const app = await createApp({
      type: "agent",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, send);

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("only a user can terminate an agent");
    expect(res.body.error).toContain(`[the agent's profile](/PAP/agents/${agentId})`);
    expect(mockAgentService.terminate).not.toHaveBeenCalled();
    expect(mockAgentService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.cancelInvocationsForAgents).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("still lets a board user terminate through PATCH status", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, status: "idle" });
    mockAgentService.updateAndTransition.mockResolvedValue({ ...baseAgent, status: "terminated" });
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ status: "terminated" }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("terminated");
    expect(mockAgentService.updateAndTransition).toHaveBeenCalledWith(agentId, "terminate", expect.anything(), expect.anything());
  });

  it.each([
    ["PATCH status", (base: string) => request(base).patch(`/api/agents/${agentId}`).send({ status: "paused" })],
    ["POST pause", (base: string) => request(base).post(`/api/agents/${agentId}/pause`).send({})],
  ])("keeps pausing an agent board-only through %s, even for an agent allowed to configure the target", async (_route, send) => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, status: "running" });
    const app = await createApp({
      type: "agent",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, send);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("User access required");
    expect(res.body.code).toBe("board_access_required");
    expect(res.body.remediation).toContain("this denial is final");
    expect(res.body.remediation).toContain(`[Open the agent's profile](/<prefix>/agents/${agentId})`);
    expect(mockAgentService.updateAndTransition).not.toHaveBeenCalled();
    expect(mockAgentService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.cancelActiveForAgent).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("still lets a board user pause through PATCH status", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, status: "idle" });
    mockAgentService.updateAndTransition.mockResolvedValue({ ...baseAgent, status: "paused" });
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ status: "paused" }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.updateAndTransition).toHaveBeenCalledWith(agentId, "pause", expect.anything(), expect.anything());
  });

  it("applies the resume change-grant decision to PATCH status idle from an agent", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, status: "paused" });
    mockAccessService.decide.mockImplementation(async (input: { action?: string; scope?: { requiresChangeGrant?: boolean } }) => {
      const allowed = !input.scope?.requiresChangeGrant;
      return {
        allowed,
        action: input.action,
        reason: allowed ? "allow_explicit_grant" : "deny_missing_consent",
        explanation: allowed ? "Allowed by test grant" : "Accepted consent is required for this suggested change.",
      };
    });
    const app = await createApp({
      type: "agent",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ status: "idle" }));

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "agent_config:update",
      scope: { requiresChangeGrant: true },
    }));
    expect(mockAgentService.updateAndTransition).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("lets a granted agent resume through PATCH status idle", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, status: "paused" });
    mockAgentService.updateAndTransition.mockResolvedValue({ ...baseAgent, status: "idle" });
    const app = await createApp({
      type: "agent",
      agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ status: "idle" }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.updateAndTransition).toHaveBeenCalledWith(agentId, "resume", expect.anything(), expect.anything());
  });

  it("keeps the invalid-org-chain resume guard on PATCH status idle", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      status: "paused",
      orgChainHealth: { status: "invalid_org_chain", reason: "missing_manager", repairGuidance: "Repair the reporting chain first." },
    });
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ status: "idle" }));

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Repair the reporting chain first.");
    expect(mockAgentService.updateAndTransition).not.toHaveBeenCalled();
  });

  it("terminates directly when no open hire approval is linked", async () => {
    const idleAgent = { ...baseAgent, status: "idle" };
    const terminatedAgent = { ...baseAgent, status: "terminated" };
    mockAgentService.getById.mockResolvedValue(idleAgent);
    mockAgentService.terminate.mockResolvedValue(terminatedAgent);
    mockHeartbeatService.cancelInvocationsForAgents.mockResolvedValue({
      agentIds: [agentId],
      runsCancelled: 0,
      wakeupsCancelled: 0,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/terminate`)
      .send({}));

    expect(res.status).toBe(200);
    expect(mockAgentService.terminate).toHaveBeenCalledWith(agentId);
    expect(mockApprovalService.findOpenHireApprovalForAgent).not.toHaveBeenCalled();
    expect(mockApprovalService.rejectHire).not.toHaveBeenCalled();
  });

  it("rejects direct approval for agents that are not pending approval", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/approve`)
      .send({}));

    expect(res.status).toBe(409);
    expect(mockApprovalService.approveHire).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "agent.approved",
    }));
  });

  it("allows creating an agent with an instance-scoped environment referenced from another company", async () => {
    const environmentId = "33333333-3333-4333-8333-333333333333";
    mockEnvironmentService.getById.mockResolvedValue({
      id: environmentId,
      companyId: "other-company",
      driver: "local",
      config: {},
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        defaultEnvironmentId: environmentId,
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        defaultEnvironmentId: environmentId,
      }),
      { runnerResolved: true, aiConnectionInstall: undefined, createdByAgentId: null, interactionTexts: [expect.any(String)], createdByUserId: "board-user", responsibleUserId: "board-user", claudeLogin: { storedSessionId: null, ownerUserId: "board-user", applyExistingWithoutClaim: false } },
    );
  });

  it("rejects creating an agent with an unsupported default environment driver", async () => {
    const environmentId = "33333333-3333-4333-8333-333333333333";
    mockEnvironmentService.getById.mockResolvedValue({
      id: environmentId,
      companyId,
      driver: "ssh",
      config: {},
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        defaultEnvironmentId: environmentId,
      }));

    expect(res.status).toBe(422);
    expect(res.body.error).toContain('Environment driver "ssh" is not allowed here');
    expect(mockAgentService.create).not.toHaveBeenCalled();
  });

  const sshCapableAdapterCases = [
    { adapterType: "codex_local", name: "Codex Builder", adapterConfig: {} },
    { adapterType: "claude_local", name: "Claude Builder", adapterConfig: {} },
    { adapterType: "gemini_local", name: "Gemini Builder", adapterConfig: {} },
    { adapterType: "opencode_local", name: "OpenCode Builder", adapterConfig: { model: "opencode/gpt-5-nano" } },
    { adapterType: "cursor", name: "Cursor Builder", adapterConfig: {} },
    { adapterType: "pi_local", name: "Pi Builder", adapterConfig: { model: "openai/gpt-5.4-mini" } },
  ];

  for (const adapterCase of sshCapableAdapterCases) {
    it(`allows creating a ${adapterCase.adapterType} agent with an SSH default environment`, async () => {
      const expectedAdapterType = ["codex_local", "claude_local", "opencode_local", "pi_local"].includes(adapterCase.adapterType) ? "paperclip_runner" : adapterCase.adapterType;
      const environmentId = "33333333-3333-4333-8333-333333333333";
      mockEnvironmentService.getById.mockResolvedValue({
        id: environmentId,
        companyId,
        driver: "ssh",
        config: { host: "qa.example.invalid", username: "qa", remoteWorkspacePath: "/workspace" },
      });
      mockAgentService.create.mockResolvedValue({
        ...baseAgent,
        name: adapterCase.name,
        adapterType: expectedAdapterType,
        defaultEnvironmentId: environmentId,
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [companyId],
      });

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .post(`/api/companies/${companyId}/agents`)
        .send({
          name: adapterCase.name,
          role: "engineer",
          adapterType: adapterCase.adapterType,
          adapterConfig: adapterCase.adapterConfig,
          defaultEnvironmentId: environmentId,
        }));

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockAgentService.create).toHaveBeenCalledWith(
        companyId,
        expect.objectContaining({
          adapterType: expectedAdapterType,
          defaultEnvironmentId: environmentId,
        }),
        { runnerResolved: true, aiConnectionInstall: undefined, createdByAgentId: null, interactionTexts: [expect.any(String)], createdByUserId: "board-user", responsibleUserId: "board-user", claudeLogin: { storedSessionId: null, ownerUserId: "board-user", applyExistingWithoutClaim: false } },
      );
      if (["codex_local", "claude_local", "opencode_local", "pi_local"].includes(adapterCase.adapterType)) {
        if (adapterCase.adapterType === "codex_local") expect(mockAgentService.create.mock.calls[0][1].adapterConfig).toMatchObject({ provider: "codex" });
        else if (adapterCase.adapterType === "opencode_local") expect(mockAgentService.create.mock.calls[0][1].adapterConfig).toMatchObject({ provider: "opencode", model: adapterCase.adapterConfig.model });
        else if (adapterCase.adapterType === "pi_local") expect(mockAgentService.create.mock.calls[0][1].adapterConfig).toMatchObject({ provider: "acpx", acpxAgent: "pi", model: adapterCase.adapterConfig.model });
        else expect(mockAgentService.create.mock.calls[0][1].adapterConfig).toMatchObject({ provider: "acpx", acpxAgent: "claude", model: "claude-opus-5-5" });
        const { AGENT_RUNNER_SSH_PLATFORM_COMMAND } = await import("../services/agent-runner-selection.js");
        expect(mockRunSshCommand).toHaveBeenCalledWith(expect.objectContaining({ host: "qa.example.invalid" }), AGENT_RUNNER_SSH_PLATFORM_COMMAND, { timeoutMs: 10_000 });
      } else {
        expect(mockRunSshCommand).not.toHaveBeenCalled();
      }
    });
  }

  it("rejects updating an agent with an unsupported default environment driver", async () => {
    const environmentId = "33333333-3333-4333-8333-333333333333";
    mockEnvironmentService.getById.mockResolvedValue({
      id: environmentId,
      companyId,
      driver: "ssh",
      config: {},
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        defaultEnvironmentId: environmentId,
      }));

    expect(res.status).toBe(422);
    expect(res.body.error).toContain('Environment driver "ssh" is not allowed here');
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  for (const adapterCase of sshCapableAdapterCases) {
    it(`allows updating a ${adapterCase.adapterType} agent with an SSH default environment`, async () => {
      const environmentId = "33333333-3333-4333-8333-333333333333";
      mockEnvironmentService.getById.mockResolvedValue({
        id: environmentId,
        companyId,
        driver: "ssh",
        config: {},
      });
      mockAgentService.getById.mockResolvedValue({
        ...baseAgent,
        adapterType: adapterCase.adapterType,
        adapterConfig: adapterCase.adapterConfig,
        defaultEnvironmentId: null,
      });
      mockAgentService.update.mockResolvedValue({
        ...baseAgent,
        adapterType: adapterCase.adapterType,
        adapterConfig: adapterCase.adapterConfig,
        defaultEnvironmentId: environmentId,
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [companyId],
      });

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({
          defaultEnvironmentId: environmentId,
        }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalledWith(
        agentId,
        expect.objectContaining({
          defaultEnvironmentId: environmentId,
        }),
        expect.anything(),
      );
    });
  }

  it("rejects switching an agent away from an SSH-capable runtime without clearing its SSH default", async () => {
    const environmentId = "33333333-3333-4333-8333-333333333333";
    mockEnvironmentService.getById.mockResolvedValue({
      id: environmentId,
      companyId,
      driver: "ssh",
      config: {},
    });
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterType: "codex_local",
      defaultEnvironmentId: environmentId,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        adapterType: "process",
      }));

    expect(res.status).toBe(422);
    expect(res.body.error).toContain('Environment driver "ssh" is not allowed here');
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("exposes explicit task assignment access on agent detail", async () => {
    mockAccessService.listPrincipalGrants.mockResolvedValue([
      {
        id: "grant-1",
        companyId,
        principalType: "agent",
        principalId: agentId,
        permissionKey: "tasks:assign",
        scope: null,
        grantedByUserId: "board-user",
        createdAt: new Date("2026-03-19T00:00:00.000Z"),
        updatedAt: new Date("2026-03-19T00:00:00.000Z"),
      },
    ]);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

    expect(res.status).toBe(200);
    expect(res.body.access.canAssignTasks).toBe(true);
    expect(res.body.access.taskAssignSource).toBe("explicit_grant");
  }, 15_000);

  it("reports simple-mode task assignment as enabled for active company agent members", async () => {
    mockAccessService.listPrincipalGrants.mockResolvedValue([]);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

    expect(res.status).toBe(200);
    expect(res.body.access.canAssignTasks).toBe(true);
    expect(res.body.access.taskAssignSource).toBe("simple_default");
  }, 15_000);

  it("respects explicit canAssignTasks=false over simple_default on agent detail", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      permissions: { canCreateAgents: false, canCreateSkills: false, canAssignTasks: false },
    });
    mockAccessService.listPrincipalGrants.mockResolvedValue([]);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

    expect(res.status).toBe(200);
    expect(res.body.access.canAssignTasks).toBe(false);
    expect(res.body.access.taskAssignSource).toBe("none");
  }, 15_000);

  it("revokes skills:create and reports canAssignTasks=false when disabling all three permission toggles", async () => {
    mockAgentService.updatePermissions.mockResolvedValue({
      ...baseAgent,
      permissions: { canCreateAgents: false, canCreateSkills: false, canAssignTasks: false },
    });
    mockAccessService.listPrincipalGrants.mockResolvedValue([]);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: false, canCreateSkills: false, canAssignTasks: false }));

    expect(res.status).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(
      agentId,
      { canCreateAgents: false, canCreateSkills: false, canAssignTasks: false },
      {
        actorAgentId: null,
        syncGrants: {
          grantedByUserId: "board-user",
          canCreateAgents: false,
          canCreateSkills: false,
          canAssignTasks: false,
        },
      },
    );
    expect(res.body.access.canAssignTasks).toBe(false);
    expect(res.body.access.taskAssignSource).toBe("none");
  });

  it("revokes skills:create when disabled and restores it when re-enabled", async () => {
    mockAgentService.getById
      .mockResolvedValueOnce({
        ...baseAgent,
        permissions: { canCreateAgents: false, canCreateSkills: true, canAssignTasks: true },
      })
      .mockResolvedValueOnce({
        ...baseAgent,
        permissions: { canCreateAgents: false, canCreateSkills: false, canAssignTasks: true },
      });
    mockAgentService.updatePermissions
      .mockResolvedValueOnce({
        ...baseAgent,
        permissions: { canCreateAgents: false, canCreateSkills: false, canAssignTasks: true },
      })
      .mockResolvedValueOnce({
        ...baseAgent,
        permissions: { canCreateAgents: false, canCreateSkills: true, canAssignTasks: true },
      });
    mockAccessService.listPrincipalGrants
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ permissionKey: "skills:create", scope: null }]);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const disableRes = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: false, canCreateSkills: false, canAssignTasks: true }));

    expect(disableRes.status).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenNthCalledWith(
      1,
      agentId,
      { canCreateAgents: false, canCreateSkills: false, canAssignTasks: true },
      {
        actorAgentId: null,
        syncGrants: {
          grantedByUserId: "board-user",
          canCreateAgents: false,
          canCreateSkills: false,
          canAssignTasks: true,
        },
      },
    );

    const enableRes = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: false, canCreateSkills: true, canAssignTasks: true }));

    expect(enableRes.status).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenNthCalledWith(
      2,
      agentId,
      { canCreateAgents: false, canCreateSkills: true, canAssignTasks: true },
      {
        actorAgentId: null,
        syncGrants: {
          grantedByUserId: "board-user",
          canCreateAgents: false,
          canCreateSkills: true,
          canAssignTasks: true,
        },
      },
    );
  });

  it("keeps task assignment enabled when agent creation privilege is enabled", async () => {
    mockAgentService.updatePermissions.mockResolvedValue({
      ...baseAgent,
      permissions: { canCreateAgents: true },
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: false }));

    expect(res.status).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(
      agentId,
      { canCreateAgents: true, canAssignTasks: false },
      {
        actorAgentId: null,
        syncGrants: {
          grantedByUserId: "board-user",
          canCreateAgents: true,
          canCreateSkills: undefined,
          canAssignTasks: false,
        },
      },
    );
    expect(res.body.access.canAssignTasks).toBe(true);
    expect(res.body.access.taskAssignSource).toBe("agent_creator");
  });

  it("preserves disabled skill creation when unrelated permission updates omit that field", async () => {
    mockAgentService.updatePermissions.mockResolvedValue({
      ...baseAgent,
      permissions: { canCreateAgents: false, canCreateSkills: false },
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: false, canAssignTasks: true }));

    expect(res.status).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(agentId, {
      canCreateAgents: false,
      canAssignTasks: true,
    }, {
      actorAgentId: null,
      syncGrants: {
        grantedByUserId: "board-user",
        canCreateAgents: false,
        canCreateSkills: undefined,
        canAssignTasks: true,
      },
    });
    expect(res.body.permissions.canCreateSkills).toBe(false);
  });

  it("does not let a CEO denied hiring restore it for itself or grant it to another agent", async () => {
    const ceoId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const ceo = { ...baseAgent, id: ceoId, role: "ceo", permissions: { canCreateAgents: false, canCreateSkills: true,
      ceoHiringDeniedBy: { actorType: "user", actorId: "board-user", at: "2026-11-08T00:00:00.000Z" } } };
    const worker = { ...baseAgent, permissions: { canCreateAgents: false, canCreateSkills: true } };
    mockAgentService.getById.mockImplementation(async (id: string) => (id === ceo.id ? ceo : id === worker.id ? worker : null));
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: input.action !== "agents:create",
      action: input.action,
      reason: input.action === "agents:create" ? "deny_missing_grant" : "allow_test",
      explanation: input.action === "agents:create" ? "Missing permission: agents:create." : "Allowed in test.",
    }));
    const app = createApp({ type: "agent", agentId: ceo.id, companyId, runId: "run-1", source: "agent_jwt" });

    const selfRes = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${ceo.id}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: true }));
    expect(selfRes.status, JSON.stringify(selfRes.body)).toBe(403);
    expect(selfRes.body.error).toContain("Agents cannot modify their own permissions");

    const workerRes = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${worker.id}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: true }));
    expect(workerRes.status, JSON.stringify(workerRes.body)).toBe(403);
    expect(workerRes.body.error).toContain("Missing permission: agents:create.");

    expect(mockAgentService.updatePermissions).not.toHaveBeenCalled();
    expect(mockAccessService.setPrincipalPermission).not.toHaveBeenCalled();
  });

  it("does not let a CEO without skill creation authority restore skills:create for itself or another agent", async () => {
    const ceoId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const restrictedCeo = { ...baseAgent, id: ceoId, role: "ceo", permissions: { canCreateAgents: true, canCreateSkills: false } };
    const worker = { ...baseAgent, permissions: { canCreateAgents: false, canCreateSkills: false } };
    mockAgentService.getById.mockImplementation(async (id: string) =>
      id === restrictedCeo.id ? restrictedCeo : id === worker.id ? worker : null,
    );
    mockAccessService.hasPermission.mockResolvedValue(false);
    const app = createApp({ type: "agent", agentId: restrictedCeo.id, companyId, runId: "run-1", source: "agent_jwt" });

    const selfRes = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${restrictedCeo.id}/permissions`)
      .send({ canCreateAgents: restrictedCeo.permissions.canCreateAgents, canCreateSkills: true, canAssignTasks: true }));
    expect(selfRes.status, JSON.stringify(selfRes.body)).toBe(403);
    expect(selfRes.body.error).toContain("Agents cannot modify their own permissions");

    const restrictedWorkerRes = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${worker.id}/permissions`)
      .send({ canCreateAgents: worker.permissions.canCreateAgents, canCreateSkills: true, canAssignTasks: true }));
    expect(restrictedWorkerRes.status, JSON.stringify(restrictedWorkerRes.body)).toBe(403);
    expect(restrictedWorkerRes.body.error).toContain("skill creation authority");

    // Even if saved permissions still say canCreateSkills: true, a CEO whose
    // skills:create grant was revoked cannot enable it on another agent.
    const grantRevokedCeo = { ...baseAgent, id: ceoId, role: "ceo", permissions: { canCreateAgents: true, canCreateSkills: true } };
    mockAgentService.getById.mockImplementation(async (id: string) =>
      id === grantRevokedCeo.id ? grantRevokedCeo : id === worker.id ? worker : null,
    );
    const workerEnableRes = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${worker.id}/permissions`)
      .send({ canCreateAgents: false, canCreateSkills: true, canAssignTasks: true }));
    expect(workerEnableRes.status, JSON.stringify(workerEnableRes.body)).toBe(403);

    expect(mockAgentService.updatePermissions).not.toHaveBeenCalled();
    expect(mockAccessService.setPrincipalPermission).not.toHaveBeenCalled();
  });

  it("lets a CEO with a revoked skills:create grant save unrelated toggles for a worker when canCreateSkills is unchanged, passing actorCanCreateSkills=false", async () => {
    const grantRevokedCeo = {
      ...baseAgent,
      id: "ceo-agent",
      role: "ceo",
      permissions: { canCreateAgents: true, canCreateSkills: true },
    };
    const worker = {
      ...baseAgent,
      permissions: { canCreateAgents: false, canCreateSkills: true },
    };
    mockAgentService.getById.mockImplementation(async (id: string) =>
      id === grantRevokedCeo.id ? grantRevokedCeo : id === worker.id ? worker : null,
    );
    mockAgentService.updatePermissions.mockResolvedValue({
      ...worker,
      permissions: { canCreateAgents: false, canCreateSkills: true, canAssignTasks: true },
    });
    mockAccessService.hasPermission.mockResolvedValue(false);
    const app = createApp({ type: "agent", agentId: grantRevokedCeo.id, companyId, runId: "run-1", source: "agent_jwt" });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${worker.id}/permissions`)
      .send({ canCreateAgents: false, canCreateSkills: true, canAssignTasks: true }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(
      worker.id,
      { canCreateAgents: false, canCreateSkills: true, canAssignTasks: true },
      {
        actorAgentId: grantRevokedCeo.id,
        syncGrants: {
          grantedByUserId: null,
          canCreateAgents: false,
          canCreateSkills: true,
          canAssignTasks: true,
          actorCanCreateSkills: false,
        },
      },
    );
  });

  it("allows a CEO with skill creation authority to re-enable skills:create for another agent", async () => {
    const ceo = { ...baseAgent, id: "ceo-agent", role: "ceo", permissions: { canCreateAgents: true, canCreateSkills: true } };
    const worker = { ...baseAgent, permissions: { canCreateAgents: false, canCreateSkills: false } };
    mockAgentService.getById.mockImplementation(async (id: string) =>
      id === ceo.id ? ceo : id === worker.id ? worker : null,
    );
    mockAgentService.updatePermissions.mockResolvedValue({
      ...worker,
      permissions: { canCreateAgents: false, canCreateSkills: true },
    });
    mockAccessService.hasPermission.mockImplementation(async (_companyId: string, _type: string, principalId: string, key: string) =>
      principalId === ceo.id && key === "skills:create",
    );
    const app = createApp({ type: "agent", agentId: ceo.id, companyId, runId: "run-1", source: "agent_jwt" });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${worker.id}/permissions`)
      .send({ canCreateAgents: false, canCreateSkills: true, canAssignTasks: true }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(
      worker.id,
      { canCreateAgents: false, canCreateSkills: true, canAssignTasks: true },
      {
        actorAgentId: ceo.id,
        syncGrants: {
          grantedByUserId: null,
          canCreateAgents: false,
          canCreateSkills: true,
          canAssignTasks: true,
          actorCanCreateSkills: true,
        },
      },
    );
  });

  it("records the board user who saves a CEO's hiring as off", async () => {
    const ceo = { ...baseAgent, role: "ceo", permissions: { canCreateAgents: true, canCreateSkills: true } };
    mockAgentService.getById.mockResolvedValue(ceo);
    mockAgentService.updatePermissions.mockResolvedValue({ ...ceo, permissions: { canCreateAgents: false, canCreateSkills: true } });
    const app = await createApp({ type: "board", userId: "board-user", source: "local_implicit", isInstanceAdmin: true, companyIds: [companyId] });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: false, canAssignTasks: true }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(agentId, expect.objectContaining({
      canCreateAgents: false,
      ceoHiringDeniedBy: expect.objectContaining({ actorType: "user", actorId: "board-user", at: expect.any(String) }),
    }), {
      actorAgentId: null,
      syncGrants: {
        grantedByUserId: "board-user",
        canCreateAgents: false,
        canCreateSkills: undefined,
        canAssignTasks: true,
      },
    });

    // A low-trust CEO moved to standard trust while the visible toggle stays off is recorded too.
    mockAgentService.updatePermissions.mockClear();
    mockAgentService.getById.mockResolvedValue({ ...ceo, permissions: { canCreateAgents: false, trustPreset: "low_trust_review" } });
    await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: false, canAssignTasks: true, trustPreset: "standard" }));
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(agentId, expect.objectContaining({
      trustPreset: "standard", canCreateAgents: false, ceoHiringDeniedBy: expect.objectContaining({ actorId: "board-user" }),
    }), {
      actorAgentId: null,
      syncGrants: {
        grantedByUserId: "board-user",
        canCreateAgents: false,
        canCreateSkills: undefined,
        canAssignTasks: true,
      },
    });

    // An earlier record is kept rather than restamped.
    const earlier = { actorType: "user", actorId: "first-board-user", at: "2026-11-01T00:00:00.000Z" };
    mockAgentService.updatePermissions.mockClear();
    mockAgentService.getById.mockResolvedValue({ ...ceo, permissions: { canCreateAgents: false, ceoHiringDeniedBy: earlier } });
    await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: false, canCreateSkills: false, canAssignTasks: true }));
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(agentId, expect.objectContaining({ ceoHiringDeniedBy: earlier }), {
      actorAgentId: null,
      syncGrants: {
        grantedByUserId: "board-user",
        canCreateAgents: false,
        canCreateSkills: false,
        canAssignTasks: true,
      },
    });

    // Other roles get no record.
    mockAgentService.updatePermissions.mockClear();
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, permissions: { canCreateAgents: true } });
    await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: false, canAssignTasks: true }));
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(agentId, { canCreateAgents: false, canAssignTasks: true }, {
      actorAgentId: null,
      syncGrants: {
        grantedByUserId: "board-user",
        canCreateAgents: false,
        canCreateSkills: undefined,
        canAssignTasks: true,
      },
    });
  });

  it("rejects CEO permission updates outside the caller company scope", async () => {
    const app = await createApp({
      type: "agent",
      agentId: "ceo-agent",
      companyId: "33333333-3333-4333-8333-333333333333",
      runId: "run-1",
      source: "agent_key",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: true }));

    // Cross-tenant requests return 404 (not 403) so the status code cannot be
    // used as an existence oracle for other tenants' agent ids.
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Agent not found");
    expect(mockAgentService.updatePermissions).not.toHaveBeenCalled();
    expect(mockAccessService.setPrincipalPermission).not.toHaveBeenCalled();
  });

  it("allows human board users to toggle canManageRecordDatabases and blocks agents (including CEO)", async () => {
    const lowTrustWorker = {
      ...baseAgent,
      id: agentId,
      permissions: {
        canCreateAgents: false,
        canCreateSkills: true,
        canManageRecordDatabases: false,
        trustPreset: "low_trust_review",
      },
    };
    const ceoAgent = {
      ...baseAgent,
      id: "ceo-agent",
      role: "ceo",
      permissions: { canCreateAgents: true, canCreateSkills: true },
    };

    mockAgentService.getById.mockImplementation(async (id: string) =>
      id === ceoAgent.id ? ceoAgent : lowTrustWorker,
    );
    mockAgentService.updatePermissions.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...lowTrustWorker,
      permissions: { ...lowTrustWorker.permissions, ...patch },
    }));

    // CEO agent cannot toggle canManageRecordDatabases on another agent
    const ceoApp = await createApp({
      type: "agent",
      agentId: ceoAgent.id,
      companyId,
      runId: "run-1",
      source: "agent_key",
    });
    const ceoRes = await requestApp(ceoApp, (baseUrl) =>
      request(baseUrl)
        .patch(`/api/agents/${agentId}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: false, canManageRecordDatabases: true }),
    );
    expect(ceoRes.status).toBe(403);
    expect(ceoRes.body.error).toContain("human board users");
    expect(mockAgentService.updatePermissions).not.toHaveBeenCalled();

    // Low-trust agent cannot grant canManageRecordDatabases to itself
    const selfApp = await createApp({
      type: "agent",
      agentId,
      companyId,
      runId: "run-2",
      source: "agent_key",
    });
    const selfRes = await requestApp(selfApp, (baseUrl) =>
      request(baseUrl)
        .patch(`/api/agents/${agentId}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: false, canManageRecordDatabases: true }),
    );
    expect(selfRes.status).toBe(403);
    expect(mockAgentService.updatePermissions).not.toHaveBeenCalled();

    // Authorized human board user can enable canManageRecordDatabases
    const boardApp = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });
    const boardRes = await requestApp(boardApp, (baseUrl) =>
      request(baseUrl)
        .patch(`/api/agents/${agentId}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: false, canManageRecordDatabases: true }),
    );
    expect(boardRes.status).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({ canManageRecordDatabases: true }),
      expect.objectContaining({ actorAgentId: null }),
    );
    expect(boardRes.body.permissions.canManageRecordDatabases).toBe(true);

    // CEO agent cannot create or hire a new agent with canManageRecordDatabases: true
    const ceoCreateRes = await requestApp(ceoApp, (baseUrl) =>
      request(baseUrl)
        .post(`/api/companies/${companyId}/agents`)
        .send({
          name: "Sneaky Low Trust",
          role: "engineer",
          adapterType: "process",
          permissions: { trustPreset: "low_trust_review", canManageRecordDatabases: true },
        }),
    );
    expect(ceoCreateRes.status).toBe(403);
    expect(ceoCreateRes.body.error).toContain("human board users");

    const ceoHireRes = await requestApp(ceoApp, (baseUrl) =>
      request(baseUrl)
        .post(`/api/companies/${companyId}/agent-hires`)
        .send({
          name: "Sneaky Low Trust Hire",
          role: "engineer",
          adapterType: "process",
          permissions: { trustPreset: "low_trust_review", canManageRecordDatabases: true },
        }),
    );
    expect(ceoHireRes.status).toBe(403);
    expect(ceoHireRes.body.error).toContain("human board users");
  });

  it("returns only the inbox mine rows the agent may read", async () => {
    mockIssueService.list.mockResolvedValue([
      { id: "issue-open", companyId, identifier: "PAP-1", title: "Readable", status: "todo" },
      { id: "issue-denied", companyId, identifier: "PAP-2", title: "Not readable", status: "todo" },
    ]);
    mockAccessService.decideReads.mockResolvedValue([{ allowed: true }, { allowed: false }]);
    const app = await createApp({ type: "agent", agentId, companyId, runId: "run-1", source: "agent_key" });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .get("/api/agents/me/inbox/mine")
      .query({ userId: "board-user" }));

    expect(res.status).toBe(200);
    expect(res.body.map((row: { id: string }) => row.id)).toEqual(["issue-open"]);
    expect(mockAccessService.decideReads).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent", agentId }),
      [
        expect.objectContaining({ type: "issue", companyId, issueId: "issue-open" }),
        expect.objectContaining({ type: "issue", companyId, issueId: "issue-denied" }),
      ],
    );
  });

  it("exposes a dedicated agent route for the inbox mine view", async () => {
    mockIssueService.list.mockResolvedValue([
      {
        id: "issue-1",
        identifier: "PAP-910",
        title: "Inbox follow-up",
        status: "todo",
      },
    ]);
    mockAccessService.decideReads.mockResolvedValue([{ allowed: true }]);

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      runId: "run-1",
      source: "agent_key",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .get("/api/agents/me/inbox/mine")
      .query({ userId: "board-user" }));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: "issue-1",
        identifier: "PAP-910",
        title: "Inbox follow-up",
        status: "todo",
      },
    ]);
    expect(mockIssueService.list).toHaveBeenCalledWith(companyId, {
      readCondition: expect.anything(),
      touchedByUserId: "board-user",
      inboxArchivedByUserId: "board-user",
      status: "backlog,todo,in_progress,in_review,blocked,done",
      limit: 500,
    });
  });

  describe("agent host-command configuration grant", () => {
    const granteeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const peerAgent = { ...baseAgent, adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-4-5" } };
    const hostCommandGrant = (grantedByUserId: string | null) => ({
      id: "grant-host-commands",
      companyId,
      principalType: "agent",
      principalId: granteeId,
      permissionKey: "agents:configure_host_commands",
      scope: null,
      grantedByUserId,
      createdAt: new Date("2026-12-18T00:00:00.000Z"),
      updatedAt: new Date("2026-12-18T00:00:00.000Z"),
    });
    const granteeActor = (extra: Record<string, unknown> = {}) => ({
      type: "agent",
      agentId: granteeId,
      companyId,
      source: "agent_jwt",
      runId: "run-1",
      ...extra,
    });

    beforeEach(() => {
      let stored: typeof peerAgent = { ...peerAgent };
      mockAgentService.getById.mockImplementation(async () => stored);
      mockAgentService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
        stored = { ...stored, ...patch } as typeof peerAgent;
        return stored;
      });
      mockAccessService.isInstanceAdmin.mockImplementation(async (userId: string | null) => userId === "admin-1");
    });

    it("lets an agent with an admin-saved grant set a peer's extraArgs, and a GET reads them back", async () => {
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { extraArgs: ["--max-turns", "40"] } }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAccessService.listPrincipalGrants).toHaveBeenCalledWith(companyId, "agent", granteeId);
      const read = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));
      expect(read.status).toBe(200);
      expect(read.body.adapterConfig.extraArgs).toEqual(["--max-turns", "40"]);
    }, 15_000);

    const decideWithoutConfigureGrant = async (input: { action?: string; scope?: Record<string, unknown> }) => {
      const allowed = input.action !== "agent_config:update" || input.scope?.agentPatchHostCommandGrant === true;
      return { allowed, reason: allowed ? "allow_host_command_grant" : "deny_no_grant", explanation: allowed ? "Allowed by test" : "Missing permission: agents:configure or agents:suggest-changes." };
    };

    it("lets an agent with only the host-command grant, and no agents:configure, set a peer's extraArgs", async () => {
      mockAccessService.decide.mockImplementation(decideWithoutConfigureGrant);
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { extraArgs: ["--max-turns", "40"] } }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:update", scope: { agentPatchHostCommandGrant: true },
      }));
      const read = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));
      expect(read.status).toBe(200);
      expect(read.body.adapterConfig.extraArgs).toEqual(["--max-turns", "40"]);
    }, 15_000);

    it("lets an agent with only the host-command grant rename a peer with a profile-only PATCH", async () => {
      mockAccessService.decide.mockImplementation(decideWithoutConfigureGrant);
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ name: "Renamed peer" }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:update", scope: { requiresChangeGrant: true, agentPatchHostCommandGrant: true },
      }));
      expect(mockAgentService.update).toHaveBeenCalledWith(agentId, expect.objectContaining({ name: "Renamed peer" }), expect.anything());
    });

    it("refuses a peer update from an agent with neither grant", async () => {
      mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
        allowed: input.action !== "agent_config:update",
        reason: input.action !== "agent_config:update" ? "allow_explicit_grant" : "deny_no_grant",
        explanation: "Missing permission: agents:configure or agents:suggest-changes.",
      }));
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { extraArgs: ["--max-turns", "40"] } }));

      expect(res.status).toBe(403);
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("lets an agent with only the admin-saved grant set a peer's max concurrent runs, and a GET reads it back", async () => {
      mockAccessService.decide.mockImplementation(decideWithoutConfigureGrant);
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const read = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));
      expect(read.status).toBe(200);
      expect(read.body.runtimeConfig.heartbeat.maxConcurrentRuns).toBe(1);
    }, 15_000);

    it("refuses a peer's max concurrent runs from an agent with neither grant", async () => {
      mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
        allowed: input.action !== "agent_config:update",
        reason: input.action !== "agent_config:update" ? "allow_explicit_grant" : "deny_no_grant",
        explanation: "Missing permission: agents:configure or agents:suggest-changes.",
      }));
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } }));

      expect(res.status).toBe(403);
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("refuses a peer update from an agent with only a grant that a non-admin saved", async () => {
      mockAccessService.decide.mockImplementation(decideWithoutConfigureGrant);
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("member-1")]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { extraArgs: ["--max-turns", "40"] } }));

      expect(res.status).toBe(403);
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("refuses a peer's environment change from an agent without the host-command grant", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, defaultEnvironmentId: "sandbox-env" });
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ defaultEnvironmentId: null }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("agents:configure_host_commands");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("refuses moving a peer to a local environment without the host-command grant", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, defaultEnvironmentId: "sandbox-env" });
      mockEnvironmentService.getById.mockImplementation(async (id: string) => (id === "sandbox-env"
        ? { id, companyId, driver: "sandbox", config: {} }
        : { id, companyId, driver: "local", config: {} }));
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ defaultEnvironmentId: "66666666-6666-4666-8666-666666666661" }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("agents:configure_host_commands");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("does not ask for the host-command grant to give a host agent a local environment", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, defaultEnvironmentId: null });
      mockEnvironmentService.getById.mockResolvedValue({ id: "66666666-6666-4666-8666-666666666661", companyId, driver: "local", config: {} });
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ defaultEnvironmentId: "66666666-6666-4666-8666-666666666661" }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });

    it("refuses moving a peer from the instance default sandbox to a local environment", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, defaultEnvironmentId: null });
      mockInstanceSettingsService.get.mockResolvedValue({ defaultEnvironmentId: "sandbox-env", experimental: {}, general: {} });
      mockEnvironmentService.getById.mockImplementation(async (id: string) => (id === "sandbox-env"
        ? { id, companyId, driver: "sandbox", config: {} }
        : { id, companyId, driver: "local", config: {} }));
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ defaultEnvironmentId: "66666666-6666-4666-8666-666666666661" }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("refuses switching a provider API peer to a host runner without the host-command grant", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, adapterType: "paperclip_runner",
        adapterConfig: { provider: "cursor_cloud" }, defaultEnvironmentId: null });
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { provider: "codex" } }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("out of its sandbox");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it.each([
      ["claude_managed", {}],
      ["aws_agentcore", { agentCoreProfileId: "profile-1" }],
    ])("refuses switching a %s peer to a host adapter without the host-command grant", async (provider, extra) => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, adapterType: "paperclip_runner",
        adapterConfig: { provider, ...extra }, defaultEnvironmentId: null });
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterType: "codex_local", adapterConfig: {} }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("out of its sandbox");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it.each([
      ["managed-sandbox-only", { enableManagedSandboxOnly: true }, {}],
      ["forced Kubernetes", {}, { executionMode: "kubernetes" }],
    ])("lets an agent clear a peer's sandbox environment under %s execution", async (_label, experimental, general) => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, defaultEnvironmentId: "sandbox-env" });
      mockInstanceSettingsService.getExperimental.mockResolvedValue(experimental);
      mockInstanceSettingsService.getGeneral.mockResolvedValue({ censorUsernameInLogs: false, ...general });
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ defaultEnvironmentId: null }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalled();
    });

    it("refuses switching a legacy off-host adapter peer to a host adapter without the host-command grant", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, adapterType: "cursor_cloud",
        adapterConfig: {}, defaultEnvironmentId: null });
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterType: "codex_local", adapterConfig: {} }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("out of its sandbox");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it.each([
      ["openai_dot", {}],
      ["openai_dot with workspace access", { dotWorkspaceAccess: true }],
      ["grok_bot", {}],
      ["muse", {}],
    ])("refuses switching a %s bridge peer to a host adapter without the host-command grant", async (label, extra) => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, adapterType: "paperclip_runner",
        adapterConfig: { provider: label.split(" ")[0], ...extra }, defaultEnvironmentId: null });
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterType: "codex_local", adapterConfig: {} }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("out of its sandbox");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("refuses a sandbox exit before saving any secret from the patch", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, defaultEnvironmentId: "sandbox-env" });
      mockEnvironmentService.getById.mockImplementation(async (id: string) => (id === "sandbox-env"
        ? { id, companyId, driver: "sandbox", config: {} }
        : { id, companyId, driver: "local", config: {} }));
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ defaultEnvironmentId: "66666666-6666-4666-8666-666666666661", adapterConfig: { apiKey: "plain-key" } }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("out of its sandbox");
      expect(mockSecretService.normalizeAdapterConfigForPersistence).not.toHaveBeenCalled();
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("does not ask for the host-command grant to move a peer to another sandbox", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, defaultEnvironmentId: "sandbox-env" });
      mockEnvironmentService.getById.mockResolvedValue({ id: "66666666-6666-4666-8666-666666666662", companyId, driver: "sandbox", config: {} });
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ defaultEnvironmentId: "66666666-6666-4666-8666-666666666662" }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalledWith(agentId,
        expect.objectContaining({ defaultEnvironmentId: "66666666-6666-4666-8666-666666666662" }), expect.anything());
    });

    it("lets the grant holder move a peer off its environment", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, defaultEnvironmentId: "sandbox-env" });
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ defaultEnvironmentId: null }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalledWith(agentId, expect.objectContaining({ defaultEnvironmentId: null }), expect.anything());
    });

    it("lets the grant holder convert a legacy peer with a saved cwd through a runner-only change", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, adapterConfig: { ...peerAgent.adapterConfig, cwd: "/srv/work" } });
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ runner: "paperclip" }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalledWith(agentId,
        expect.objectContaining({ adapterType: "paperclip_runner", adapterConfig: expect.objectContaining({ cwd: "/srv/work" }) }), expect.anything());
    });

    it("refuses the same runner-only change from an agent without the grant", async () => {
      mockAgentService.getById.mockResolvedValue({ ...peerAgent, adapterConfig: { ...peerAgent.adapterConfig, cwd: "/srv/work" } });
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ runner: "paperclip" }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("lets the grant holder set a peer's workspace strategy commands", async () => {
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { workspaceStrategy: { type: "git_worktree", provisionCommand: "pnpm install" } } }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalledOnce();
    });

    it("refuses the same extraArgs change from an agent without the grant", async () => {
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { extraArgs: ["--max-turns", "40"] } }));

      expect(res.status).toBe(403);
      expect(res.body.error).toContain("host-executed local adapter settings");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it.each([
      ["a user who is not an instance admin", "member-1"],
      ["no user", null],
    ])("refuses extraArgs when the grant was saved by %s", async (_label, grantedByUserId) => {
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant(grantedByUserId)]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { extraArgs: ["--max-turns", "40"] } }));

      expect(res.status).toBe(403);
      expect(res.body.error).toContain("host-executed local adapter settings");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it.each([
      ["skill_test", { kind: "skill_test", issueId: "33333333-3333-4333-8333-333333333333" }],
      ["task_bridge", { kind: "task_bridge", parentIssueId: "33333333-3333-4333-8333-333333333333" }],
    ])("refuses extraArgs from a %s key even with an admin-saved grant", async (_label, keyScope) => {
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor({ source: "agent_key", keyScope }));

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { extraArgs: ["--max-turns", "40"] } }));

      expect(res.status).toBe(403);
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("refuses extraArgs when the agent's responsible user is not an instance admin", async () => {
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor({ onBehalfOfUserId: "member-1", onBehalfOfMemberships: [{ companyId, status: "active", membershipRole: "owner" }] }));

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { extraArgs: ["--max-turns", "40"] } }));

      expect(res.status).toBe(403);
      expect(mockAccessService.isInstanceAdmin).toHaveBeenCalledWith("member-1");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("allows extraArgs when the agent's responsible user is an instance admin", async () => {
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor({ onBehalfOfUserId: "admin-1", onBehalfOfMemberships: [{ companyId, status: "active", membershipRole: "owner" }] }));

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { extraArgs: ["--max-turns", "40"] } }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });

    it("keeps homeMode operator-only for the grant holder", async () => {
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant("admin-1")]);
      const app = createApp(granteeActor());

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { homeMode: "persistent" } }));

      expect(res.status).toBe(403);
      expect(res.body.error).toContain("homeMode");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("lets an instance admin grant, unscoped, and remove the host-command grant", async () => {
      mockAgentService.updatePermissions.mockResolvedValue(baseAgent);
      const app = createApp({ type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true, companyIds: [companyId] });

      for (const enabled of [true, false]) {
        mockAccessService.setPrincipalPermission.mockClear();
        mockAgentService.updatePermissions.mockClear();
        const res = await requestApp(app, (baseUrl) => request(baseUrl)
          .patch(`/api/agents/${agentId}/permissions`)
          .send({ canCreateAgents: false, canAssignTasks: true, canConfigureAgentHostCommands: enabled }));

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockAccessService.setPrincipalPermission).toHaveBeenCalledWith(
          companyId, "agent", agentId, "agents:configure_host_commands", enabled, "admin-1", null,
        );
        expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(agentId, {
          canCreateAgents: false,
          canAssignTasks: true,
        }, {
          actorAgentId: null,
          syncGrants: { grantedByUserId: "admin-1", canCreateAgents: false, canCreateSkills: undefined, canAssignTasks: true },
        });
      }
    });

    it("does not let a board user who is not an instance admin, or any agent, change the grant", async () => {
      const boardApp = createApp({ type: "board", userId: "member-1", source: "session", isInstanceAdmin: false, companyIds: [companyId] });
      const boardRes = await requestApp(boardApp, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: true, canConfigureAgentHostCommands: true }));
      expect(boardRes.status).toBe(403);

      const agentApp = createApp(granteeActor());
      const agentRes = await requestApp(agentApp, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: true, canConfigureAgentHostCommands: true }));
      expect(agentRes.status).toBe(403);
      expect(mockAccessService.setPrincipalPermission).not.toHaveBeenCalled();
    });

    it.each([
      ["an instance admin", "admin-1", true],
      ["a user who is no longer an instance admin", "member-1", false],
    ])("reports the grant as on only while %s saved it", async (_label, grantedByUserId, expected) => {
      mockAccessService.listPrincipalGrants.mockResolvedValue([hostCommandGrant(grantedByUserId)]);
      const app = createApp({ type: "board", userId: "admin-1", source: "local_implicit", isInstanceAdmin: true, companyIds: [companyId] });

      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

      expect(res.status).toBe(200);
      expect(res.body.access.canConfigureAgentHostCommands).toBe(expected);
    }, 15_000);
  });

  describe("task Retry grant", () => {
    const adminApp = () => createApp({ type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true, companyIds: [companyId] });
    const retryCalls = () => mockAccessService.setPrincipalPermission.mock.calls.filter((call) => call[3] === "tasks:retry");

    it("lets an instance admin save, clearing any saved scope, and remove a tasks:retry grant as the grantor", async () => {
      const app = adminApp();
      for (const enabled of [true, false]) {
        mockAccessService.setPrincipalPermission.mockClear();
        mockAgentService.updatePermissions.mockClear();
        const res = await requestApp(app, (baseUrl) => request(baseUrl)
          .patch(`/api/agents/${agentId}/permissions`)
          .send({ canCreateAgents: false, canAssignTasks: true, canRetryTasks: enabled }));

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(retryCalls()).toEqual([[companyId, "agent", agentId, "tasks:retry", enabled, "admin-1", null]]);
        expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(agentId, {
          canCreateAgents: false,
          canAssignTasks: true,
        }, {
          actorAgentId: null,
          syncGrants: { grantedByUserId: "admin-1", canCreateAgents: false, canCreateSkills: undefined, canAssignTasks: true },
        });
      }
    });

    it("leaves the grant alone when another switch is saved without canRetryTasks", async () => {
      const res = await requestApp(adminApp(), (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: false }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(retryCalls()).toEqual([]);
    });

    it("does not let a board user who is not an instance admin, or any agent, change the grant", async () => {
      const boardApp = createApp({ type: "board", userId: "member-1", source: "session", isInstanceAdmin: false, companyIds: [companyId] });
      const boardRes = await requestApp(boardApp, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: true, canRetryTasks: true }));
      expect(boardRes.status).toBe(403);

      const agentApp = createApp({ type: "agent", agentId, companyId, source: "agent_jwt", runId: "run-1" });
      const agentRes = await requestApp(agentApp, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: true, canRetryTasks: true }));
      expect(agentRes.status).toBe(403);
      expect(mockAccessService.setPrincipalPermission).not.toHaveBeenCalled();
    });

    it.each([
      ["an active member saved it with no scope", "admin-1", null, "active", true],
      ["it has a scope", "admin-1", { projectIds: ["p-1"] }, "active", false],
      ["the member who saved it is no longer active", "admin-1", null, "suspended", false],
      ["no board user saved it", null, null, "active", false],
    ])("reports canRetryTasks as %s", async (_label, grantedByUserId, scope, memberStatus, expected) => {
      mockAccessService.listPrincipalGrants.mockResolvedValue([{
        id: "grant-retry", companyId, principalType: "agent", principalId: agentId, permissionKey: "tasks:retry",
        scope, grantedByUserId, createdAt: new Date("2026-12-18T00:00:00.000Z"), updatedAt: new Date("2026-12-18T00:00:00.000Z"),
      }]);
      mockAccessService.getMembership.mockImplementation(async (_companyId: string, principalType: string, principalId: string) => ({
        id: `membership-${principalId}`, companyId, principalType, principalId,
        status: principalType === "user" ? memberStatus : "active", membershipRole: "member",
        createdAt: new Date("2026-03-19T00:00:00.000Z"), updatedAt: new Date("2026-03-19T00:00:00.000Z"),
      }));

      const res = await requestApp(adminApp(), (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

      expect(res.status).toBe(200);
      expect(res.body.access.canRetryTasks).toBe(expected);
    }, 15_000);
  });

  describe("agent configuration read gate", () => {
    it.each(["configuration", "config-revisions", "config-revisions/55555555-5555-4555-8555-555555555555"])("allows self %s reads without peer configuration grants", async (suffix) => {
      const plaintext = "self-config-value-must-not-leak";
      const adapterConfig = { env: { GENERIC_NAME: { type: "plain", value: plaintext } } };
      mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterConfig });
      const revision = { id: "55555555-5555-4555-8555-555555555555", beforeConfig: { adapterConfig }, afterConfig: { adapterConfig } };
      mockAgentService.listConfigRevisions.mockResolvedValue([revision]);
      mockAgentService.getConfigRevision.mockResolvedValue(revision);
      mockAccessService.decide.mockImplementation(async (input) => ({
        allowed: input.action === "agent_config:read" && input.resource.type === "agent" && input.resource.agentId === agentId,
        reason: "allow_self",
        explanation: "Self configuration read",
      }));
      const app = await createApp({ type: "agent", agentId, companyId, source: "agent_key" });

      const response = await request(app).get(`/api/agents/${agentId}/${suffix}`);

      expect(response.status).toBe(200);
      expect(JSON.stringify(response.body)).not.toContain(plaintext);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId },
        scope: { targetAgentId: agentId },
      }));
    });

    it("allows a board member without agents:create to read agent configuration", async () => {
      // Board (human) users with company membership but no agents:create
      // grant should still be able to view agent configuration — this is
      // the read-only permission loosening introduced by this PR.
      mockAccessService.canUser.mockResolvedValue(false);
      mockAccessService.hasPermission.mockResolvedValue(false);
      const plaintextValue = "configuration-value-must-not-leak";
      mockAgentService.getById.mockResolvedValue({
        ...baseAgent,
        adapterConfig: {
          env: { GENERIC_NAME: { type: "plain", value: plaintextValue } },
        },
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      });

      const res = await request(app).get(`/api/agents/${agentId}/configuration`);

      expect(res.status).toBe(200);
      expect(res.body.adapterConfig.env).toEqual({
        GENERIC_NAME: { type: "plain", value: "***REDACTED***" },
      });
      expect(JSON.stringify(res.body)).not.toContain(plaintextValue);
    });

    it("redacts plaintext env values in company configuration-list responses", async () => {
      const plaintextValue = "configuration-list-value-must-not-leak";
      mockAgentService.list.mockResolvedValue([
        {
          ...baseAgent,
          adapterConfig: {
            env: { GENERIC_NAME: { type: "plain", value: plaintextValue } },
          },
        },
      ]);

      const app = await createApp({
        type: "board",
        userId: "board-user",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      });

      const res = await request(app).get(`/api/companies/${companyId}/agent-configurations`);

      expect(res.status).toBe(200);
      expect(res.body[0].adapterConfig.env).toEqual({
        GENERIC_NAME: { type: "plain", value: "***REDACTED***" },
      });
      expect(JSON.stringify(res.body)).not.toContain(plaintextValue);
    });

    it("redacts plaintext env values in configuration revisions", async () => {
      const plaintextValue = "revision-value-must-not-leak";
      mockAgentService.listConfigRevisions.mockResolvedValue([
        {
          id: "33333333-3333-4333-8333-333333333333",
          beforeConfig: {
            adapterConfig: {
              env: { GENERIC_NAME: { type: "plain", value: plaintextValue } },
            },
          },
          afterConfig: {
            adapterConfig: {
              env: { GENERIC_NAME: plaintextValue },
            },
          },
        },
      ]);

      const app = await createApp({
        type: "board",
        userId: "board-user",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      });

      const res = await request(app).get(`/api/agents/${agentId}/config-revisions`);

      expect(res.status).toBe(200);
      expect(res.body[0].beforeConfig.adapterConfig.env.GENERIC_NAME).toEqual({
        type: "plain",
        value: "***REDACTED***",
      });
      expect(res.body[0].afterConfig.adapterConfig.env.GENERIC_NAME).toEqual({
        type: "plain",
        value: "***REDACTED***",
      });
      expect(JSON.stringify(res.body)).not.toContain(plaintextValue);
    });

    it("denies an agent actor without configure or suggest grants when reading peer config", async () => {
      // Agent actors must pass the agent configuration read ladder. A peer
      // agent in the same company without agents:configure or
      // agents:suggest-changes must not read another agent's configuration.
      const peerAgentId = "33333333-3333-4333-8333-333333333333";
      const peerAgent = { ...baseAgent, id: peerAgentId };
      mockAgentService.getById.mockImplementation(async (id: string) => {
        if (id === peerAgentId) return peerAgent;
        if (id === agentId) {
          return { ...baseAgent, permissions: { canCreateAgents: false } };
        }
        return null;
      });
      mockAccessService.decide.mockResolvedValue({
        allowed: false,
        reason: "deny_no_grant",
        explanation: "Missing permission: agents:configure or agents:suggest-changes.",
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await request(app).get(`/api/agents/${peerAgentId}/configuration`);

      expect(res.status).toBe(403);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId: peerAgentId },
        scope: { targetAgentId: peerAgentId },
      }));
    });

    it.each(["agents:read", "agents:configure", "agents:suggest-changes"])("allows an agent actor with %s grant to read peer config", async (permissionKey) => {
      // Suggest-tier authority implies read access so the agent can prepare a
      // consented diff without receiving direct change authority.
      const peerAgentId = "44444444-4444-4444-8444-444444444444";
      const peerAgent = { ...baseAgent, id: peerAgentId };
      mockAgentService.getById.mockImplementation(async (id: string) => {
        if (id === peerAgentId) return peerAgent;
        if (id === agentId) {
          return { ...baseAgent, permissions: { canCreateAgents: false } };
        }
        return null;
      });
      mockAccessService.decide.mockResolvedValue({
        allowed: true,
        reason: "allow_explicit_grant",
        explanation: `Allowed by explicit grant ${permissionKey}.`,
        grant: {
          principalType: "agent",
          principalId: agentId,
          permissionKey,
          scope: null,
        },
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await request(app).get(`/api/agents/${peerAgentId}/configuration`);

      expect(res.status).toBe(200);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId: peerAgentId },
        scope: { targetAgentId: peerAgentId },
      }));
    });
  });

  it.each([
    ["its own budget", agentId, 0],
    ["its own budget", agentId, 5000],
    ["another agent's budget as a CEO", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 5000],
  ])("budget authority: PATCH /agents/:id never lets an agent change %s (%s, %i)", async (_case, actorAgentId, amount) => {
    mockAgentService.getById.mockImplementation(async (id: string) => id === agentId
      ? { ...baseAgent, budgetMonthlyCents: 500 }
      : { ...baseAgent, id, role: "ceo", permissions: { canCreateAgents: true } });
    const app = createApp({ type: "agent", agentId: actorAgentId, companyId, source: "agent_key", runId: "run-1" });
    const response = await requestApp(app, url => request(url).patch(`/api/agents/${agentId}`).send({ budgetMonthlyCents: amount }));
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.code).toBe("board_access_required");
    expect(response.body.remediation).toContain("this denial is final");
    expect(response.body.remediation).toContain(`[Open the agent's budget](/<prefix>/agents/${agentId}/budgets)`);
    expect(mockAgentService.update).not.toHaveBeenCalled();
    expect(mockBudgetService.upsertPolicy).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });
  it("budget authority: a configuration rollback never lets an agent restore a different budget", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, budgetMonthlyCents: 500 });
    mockAgentService.getConfigRevision.mockResolvedValue({
      id: "33333333-3333-4333-8333-333333333333",
      afterConfig: { adapterType: "process", adapterConfig: {}, runtimeConfig: {}, budgetMonthlyCents: 50000 },
    });
    const app = createApp({ type: "agent", agentId, companyId, source: "agent_key", runId: "run-1" });
    const response = await requestApp(app, url => request(url).post(`/api/agents/${agentId}/config-revisions/33333333-3333-4333-8333-333333333333/rollback`));
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.code).toBe("board_access_required");
    expect(response.body.remediation).toContain(`[Open the agent's budget](/<prefix>/agents/${agentId}/budgets)`);
    expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
  });
  it("budget authority: accepts an unchanged legacy amount with an unrelated title edit", async () => {
    const app = createApp({ type: "agent", agentId, companyId, source: "agent_key" });
    const response = await requestApp(app, url => request(url).patch(`/api/agents/${agentId}`).send({ budgetMonthlyCents: 0, title: "New title" }));
    expect(response.status).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalled();
  });
  it.each(["agents", "agent-hires"])("budget authority: rejects agent immediate creation budgets through %s", async route => {
    mockAccessService.hasPermission.mockResolvedValue(true);
    const app = createApp({ type: "agent", agentId, companyId, source: "agent_key" });
    const response = await requestApp(app, url => request(url).post(`/api/companies/${companyId}/${route}`).send({ name: "New employee", role: "engineer", adapterType: "process", budgetMonthlyCents: 5000 }));
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.code).toBe("board_access_required");
    expect(response.body.remediation).toContain("[Open budgets](/<prefix>/activity/budgets)");
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockBudgetService.upsertPolicy).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });
  it("budget authority: preserves a proposed budget without applying a policy before approval", async () => {
    mockAccessService.hasPermission.mockResolvedValue(true);
    mockAgentService.create.mockResolvedValue({ ...baseAgent, status: "pending_approval", budgetMonthlyCents: 5000 });
    mockApprovalService.create.mockResolvedValue({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "pending", type: "hire_agent", companyId });
    const app = createApp({ type: "agent", agentId, companyId, source: "agent_key" }, { requireBoardApprovalForNewAgents: true });
    const response = await requestApp(app, url => request(url).post(`/api/companies/${companyId}/agent-hires`).send({ name: "Proposed employee", role: "engineer", adapterType: "process", budgetMonthlyCents: 5000 }));
    expect(response.status).toBe(201);
    expect(response.body.approval.status).toBe("pending");
    expect(mockApprovalService.create).toHaveBeenCalledWith(companyId, expect.objectContaining({ payload: expect.objectContaining({ budgetMonthlyCents: 5000 }) }));
    expect(mockBudgetService.upsertPolicy).not.toHaveBeenCalled();
  });
  it("budget authority: forwards the Paperclip instance identity on legacy updates", async () => {
    const app = createApp({ type: "board", userId: "operator-user", source: "session", companyIds: [companyId] });
    const response = await requestApp(app, url => request(url).patch(`/api/agents/${agentId}`).send({ budgetMonthlyCents: 5000 }));
    expect(response.status).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(agentId, expect.objectContaining({ budgetMonthlyCents: 5000 }), expect.objectContaining({ recordRevision: expect.objectContaining({ createdByUserId: "operator-user", createdByAgentId: null }) }));
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ actorType: "user", actorId: "operator-user", agentId: null }));
  });
  it.each(["agents", "agent-hires"])("budget authority: records the real board actor for immediate %s budgets", async route => {
    mockAgentService.create.mockResolvedValue({ ...baseAgent, budgetMonthlyCents: 5000 });
    const app = createApp({ type: "board", userId: "operator-user", source: "local_implicit", companyIds: [companyId] });
    const response = await requestApp(app, url => request(url).post(`/api/companies/${companyId}/${route}`).send({ name: "New employee", role: "engineer", adapterType: "process", budgetMonthlyCents: 5000 }));
    expect(response.status).toBe(201);
    expect(mockAgentService.create).toHaveBeenCalledWith(companyId, expect.objectContaining({ budgetMonthlyCents: 5000 }), expect.objectContaining({ createdByUserId: "operator-user" }));
    expect(mockBudgetService.upsertPolicy).not.toHaveBeenCalled();
  });
  it("rejects heartbeat cancellation outside the caller company scope", async () => {
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "33333333-3333-4333-8333-333333333333",
      agentId,
      status: "running",
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).post("/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/cancel").send({}));

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Heartbeat run not found");
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });
});

vi.mock("../services/agent-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/agent-lifecycle.js")>();
  return { ...actual, createAgentLifecycle: () => ({
    requestHire: (...args: unknown[]) => mockAgentService.create(...args),
    approveHire: (...args: unknown[]) => mockAgentService.activatePendingApproval(...args),
    terminateAgent: (...args: unknown[]) => mockAgentService.terminate(...args),
    updateAndTransition: (...args: unknown[]) => mockAgentService.updateAndTransition(...args),
  }) };
});
