import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UserSecretCoverageSummary } from "@paperclipai/shared";

const mockSecretService = vi.hoisted(() => ({
  list: vi.fn(),
  listUserSecretDefinitions: vi.fn(),
  getUserSecretDefinitionCoverage: vi.fn(),
  listProviders: vi.fn(),
  listProviderConfigs: vi.fn(),
}));

const mockEnvironmentService = vi.hoisted(() => ({
  list: vi.fn(),
  getById: vi.fn(),
  filterAccessibleEnvironments: vi.fn(async (_companyId: string, rows: unknown[]) => rows),
}));

const mockInstanceSettingsService = vi.hoisted(() => ({
  getExperimental: vi.fn(),
  listCompanyIds: vi.fn(),
}));

const mockListReadyPluginEnvironmentDrivers = vi.hoisted(() => vi.fn());
const mockListPluginLoginTargets = vi.hoisted(() => vi.fn());
const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  secretService: () => mockSecretService,
  logActivity: vi.fn(),
  environmentCustomImageService: () => ({}),
  issueService: () => ({}),
  instanceSettingsService: () => mockInstanceSettingsService,
  projectService: () => ({}),
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => mockSecretService,
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => mockEnvironmentService,
}));

vi.mock("../services/plugin-environment-driver.js", () => ({
  listReadyPluginEnvironmentDrivers: mockListReadyPluginEnvironmentDrivers,
  assertAgentsReadyForEnvironmentChange: vi.fn(),
}));

vi.mock("../services/login-environment.js", () => ({
  listPluginLoginTargets: mockListPluginLoginTargets,
}));

vi.mock("../services/access.js", () => ({
  accessService: () => mockAccessService,
}));

vi.mock("../services/secret-proposals.js", () => ({
  createSecretProposalsService: () => ({}),
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({}),
}));

vi.mock("../services/issues.js", () => ({
  issueService: () => ({}),
}));

vi.mock("../services/run-secret-redaction.js", () => ({
  createRunSecretRedactionRegistry: () => ({}),
}));

vi.mock("../services/environment-runtime.js", () => ({
  environmentRuntimeService: () => ({}),
}));

vi.mock("../services/execution-workspaces.js", () => ({
  executionWorkspaceService: () => ({}),
}));

import { errorHandler } from "../middleware/index.js";
import { secretRoutes } from "../routes/secrets.js";
import { environmentRoutes } from "../routes/environments.js";
import {
  buildUserSecretCoverageMap,
  listUserSecretDefinitionsWithCoverage,
} from "../services/user-secret-coverage.js";

function createSecretsApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", secretRoutes({} as any));
  app.use(errorHandler);
  return app;
}

function createEnvironmentsApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", environmentRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const adminActor = {
  type: "board",
  userId: "user-admin",
  companyIds: ["company-1"],
  source: "session",
  isInstanceAdmin: false,
  memberships: [{ companyId: "company-1", membershipRole: "admin", status: "active" }],
};

const memberActor = {
  type: "board",
  userId: "user-member",
  companyIds: ["company-1"],
  source: "session",
  isInstanceAdmin: false,
  memberships: [{ companyId: "company-1", membershipRole: "member", status: "active" }],
};

describe("secrets & environments batch/parallel routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInstanceSettingsService.getExperimental.mockResolvedValue({ enableManagedSandboxOnly: false });
    mockEnvironmentService.list.mockResolvedValue([]);
    mockListReadyPluginEnvironmentDrivers.mockResolvedValue([]);
    mockListPluginLoginTargets.mockResolvedValue({});
  });

  it("passes includeCoverage: true to listUserSecretDefinitions for authorized admins", async () => {
    const coverage: UserSecretCoverageSummary = {
      definitionId: "def-1",
      configuredCount: 2,
      inactiveCount: 1,
      missingCount: 0,
    };
    mockSecretService.listUserSecretDefinitions.mockResolvedValue([
      {
        id: "def-1",
        companyId: "company-1",
        key: "github_token",
        name: "GitHub Token",
        status: "active",
        coverage,
      },
    ]);

    const res = await request(createSecretsApp(adminActor))
      .get("/api/companies/company-1/user-secret-definitions?includeCoverage=true");

    expect(res.status).toBe(200);
    expect(mockSecretService.listUserSecretDefinitions).toHaveBeenCalledWith("company-1", { includeCoverage: true });
    expect(res.body).toHaveLength(1);
    expect(res.body[0].coverage).toEqual(coverage);
  });

  it("preserves plain listUserSecretDefinitions call when includeCoverage is not requested", async () => {
    mockSecretService.listUserSecretDefinitions.mockResolvedValue([
      {
        id: "def-1",
        companyId: "company-1",
        key: "github_token",
        name: "GitHub Token",
        status: "active",
      },
    ]);

    const res = await request(createSecretsApp(adminActor))
      .get("/api/companies/company-1/user-secret-definitions");

    expect(res.status).toBe(200);
    expect(mockSecretService.listUserSecretDefinitions).toHaveBeenCalledWith("company-1");
    expect(res.body[0].coverage).toBeUndefined();
  });

  it("denies non-admin members requesting includeCoverage=true without calling service", async () => {
    const res = await request(createSecretsApp(memberActor))
      .get("/api/companies/company-1/user-secret-definitions?includeCoverage=true");

    expect(res.status).toBe(403);
    expect(mockSecretService.listUserSecretDefinitions).not.toHaveBeenCalled();
  });

  it("overlaps list and experimental settings reads on GET /companies/:companyId/environments", async () => {
    let releaseList!: () => void;
    let experimentalCalledWhileListPending = false;
    let listResolved = false;

    mockEnvironmentService.list.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseList = () => {
            listResolved = true;
            resolve([]);
          };
        }),
    );
    mockInstanceSettingsService.getExperimental.mockImplementation(async () => {
      experimentalCalledWhileListPending = !listResolved;
      return { enableManagedSandboxOnly: false };
    });

    const reqPromise = Promise.resolve(
      request(createEnvironmentsApp(adminActor)).get("/api/companies/company-1/environments"),
    );

    await vi.waitFor(() => {
      expect(typeof releaseList).toBe("function");
    });
    releaseList();
    const res = await reqPromise;

    expect(res.status).toBe(200);
    expect(experimentalCalledWhileListPending).toBe(true);
  });

  it("loads sandbox providers and login drivers in one recovered snapshot call on GET /companies/:companyId/environments/capabilities", async () => {
    mockListReadyPluginEnvironmentDrivers.mockResolvedValue([
      {
        kind: "sandbox_provider",
        pluginId: "plugin-1",
        pluginKey: "acme.dual",
        driverKey: "cloud-sandbox",
        displayName: "Cloud Sandbox",
        reusableLeaseMethodsVerified: false,
        loginAdapters: [],
        configSchema: { type: "object", properties: {} },
      },
      {
        kind: "environment_driver",
        pluginId: "plugin-1",
        pluginKey: "acme.dual",
        driverKey: "agent-computer",
        displayName: "Agent Computer",
        reusableLeaseMethodsVerified: false,
        supportsLoginPty: true,
        loginAdapters: ["claude_local"],
        configSchema: { type: "object", properties: {} },
      },
    ]);

    const res = await request(createEnvironmentsApp(adminActor))
      .get("/api/companies/company-1/environments/capabilities");

    expect(res.status).toBe(200);
    expect(mockListReadyPluginEnvironmentDrivers).toHaveBeenCalledTimes(1);
    expect(mockListReadyPluginEnvironmentDrivers).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "all" }),
    );
    expect(res.body.sandboxProviders["cloud-sandbox"]).toBeDefined();
    expect(res.body.sandboxProviders["agent-computer"]).toBeUndefined();
    expect(res.body.loginPtyDrivers["acme.dual:agent-computer"]).toEqual({
      supportsLoginPty: true,
      loginAdapters: ["claude_local"],
    });
  });

  it("computes batched coverage in one DB wave with exact member/value parity", async () => {
    const queryResults = [
      [
        { id: "def-1", companyId: "company-1", key: "github", name: "GitHub", status: "active" },
        { id: "def-2", companyId: "company-1", key: "linear", name: "Linear", status: "active" },
      ],
      [{ principalId: "user-1" }, { principalId: "user-2" }, { principalId: "user-3" }],
      [
        { userSecretDefinitionId: "def-1", status: "active", ownerUserId: "user-1" },
        { userSecretDefinitionId: "def-1", status: "disabled", ownerUserId: "user-2" },
        { userSecretDefinitionId: "def-1", status: "active", ownerUserId: "former-member" },
        { userSecretDefinitionId: "def-2", status: "active", ownerUserId: "user-1" },
      ],
    ];
    let selectCalls = 0;
    const mockDb = {
      select: () => {
        const result = queryResults[selectCalls++] ?? [];
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => chain,
          orderBy: () => Promise.resolve(result),
          then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
            Promise.resolve(result).then(resolve, reject),
        };
        return chain;
      },
    };

    const rows = await listUserSecretDefinitionsWithCoverage(mockDb as any, "company-1");

    expect(selectCalls).toBe(3);
    expect(rows).toEqual([
      expect.objectContaining({
        id: "def-1",
        coverage: {
          definitionId: "def-1",
          configuredCount: 1,
          inactiveCount: 1,
          missingCount: 1,
        },
      }),
      expect.objectContaining({
        id: "def-2",
        coverage: {
          definitionId: "def-2",
          configuredCount: 1,
          inactiveCount: 0,
          missingCount: 2,
        },
      }),
    ]);

    const emptyMap = buildUserSecretCoverageMap([], [], []);
    expect(emptyMap.size).toBe(0);
  });
});
