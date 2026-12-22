import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPluginRegistryList = vi.hoisted(() => vi.fn());
const mockListPluginLoginTargets = vi.hoisted(() => vi.fn());

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => ({
    list: mockPluginRegistryList,
  }),
}));

vi.mock("../services/login-environment.js", () => ({
  listPluginLoginTargets: mockListPluginLoginTargets,
}));

vi.mock("../services/index.js", () => ({
  environmentCustomImageService: () => ({}),
  issueService: () => ({}),
  instanceSettingsService: () => ({
    getExperimental: vi.fn().mockResolvedValue({ enableManagedSandboxOnly: false }),
    listCompanyIds: vi.fn().mockResolvedValue(["company-1"]),
  }),
  logActivity: vi.fn(),
  projectService: () => ({}),
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({}),
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => ({}),
}));

vi.mock("../services/environment-runtime.js", () => ({
  environmentRuntimeService: () => ({}),
}));

vi.mock("../services/execution-workspaces.js", () => ({
  executionWorkspaceService: () => ({}),
}));

import { errorHandler } from "../middleware/index.js";
import { environmentRoutes } from "../routes/environments.js";

const LOGIN_PTY_METHODS = [
  "environmentAcquireLease",
  "environmentInspectLease",
  "environmentReleaseLease",
  "loginPtyOpen",
  "loginPtyInput",
  "loginPtyStop",
  "loginPtyClose",
];

describe("GET /companies/:companyId/environments/capabilities worker recovery ordering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListPluginLoginTargets.mockResolvedValue({
      "acme.dual": [
        {
          environmentId: "env-1",
          driverKey: "dual-computer",
          loginAdapters: ["claude_local"],
        },
      ],
    });
  });

  it("recovers a missing dual-driver plugin worker before projecting sandbox providers, loginPtyDrivers, and pluginLoginTargets", async () => {
    let running = false;
    mockPluginRegistryList.mockResolvedValue([
      {
        id: "plugin-dual",
        pluginKey: "acme.dual",
        status: "ready",
        manifestJson: {
          loginDriverPreference: ["dual-computer"],
          environmentDrivers: [
            {
              kind: "sandbox_provider",
              driverKey: "dual-sandbox",
              displayName: "Dual Sandbox",
              configSchema: { type: "object", properties: {} },
            },
            {
              kind: "environment_driver",
              driverKey: "dual-computer",
              displayName: "Dual Computer",
              supportsLoginPty: true,
              creationOperationVersion: 1,
              configSchema: { type: "object", properties: {} },
            },
          ],
        },
      },
    ]);

    const workerManager = {
      isRunning: (pluginId: string) => pluginId === "plugin-dual" && running,
      getWorker: (pluginId: string) =>
        pluginId === "plugin-dual" && running ? { supportedMethods: LOGIN_PTY_METHODS } : undefined,
    };

    const startWorker = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      running = true;
      return true;
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId: "user-admin",
        companyIds: ["company-1"],
        source: "session",
        isInstanceAdmin: true,
      };
      next();
    });
    app.use(
      "/api",
      environmentRoutes({} as any, {
        pluginWorkerManager: workerManager as any,
        recoverMissingPluginWorker: {
          pluginKeys: ["acme.dual"],
          startWorker,
        },
      }),
    );
    app.use(errorHandler);

    const res = await request(app).get("/api/companies/company-1/environments/capabilities");

    expect(res.status).toBe(200);
    expect(startWorker).toHaveBeenCalledTimes(1);
    expect(mockPluginRegistryList).toHaveBeenCalledTimes(1);
    expect(res.body.sandboxProviders["dual-sandbox"]).toBeDefined();
    expect(res.body.loginPtyDrivers["acme.dual:dual-computer"]).toEqual({
      supportsLoginPty: true,
      loginAdapters: ["claude_local"],
    });
    expect(mockListPluginLoginTargets).toHaveBeenCalledTimes(1);
    expect(res.body.pluginLoginTargets).toEqual({
      "acme.dual": [
        {
          environmentId: "env-1",
          driverKey: "dual-computer",
          loginAdapters: ["claude_local"],
        },
      ],
    });
  });
});
