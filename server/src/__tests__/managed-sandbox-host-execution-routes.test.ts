import { sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { executionWorkspaceRoutes } from "../routes/execution-workspaces.js";
import { projectRoutes } from "../routes/projects.js";

/**
 * An instance that requires the managed sandbox runs workspace commands there.
 * These tests cover the execution-workspace and project-workspace command
 * routes and the execution-workspace write route through the real handlers.
 */

const HOST_COMMAND_MESSAGE =
  "This instance runs workspace commands only inside the platform-managed sandbox; host workspace commands are unavailable.";
const HOST_FOLDER_MESSAGE =
  "This instance runs agents only in the platform-managed environment; local folders are not configurable.";

vi.mock("../services/authorization.js", async () => ({
  ...(await vi.importActual<typeof import("../services/authorization.js")>("../services/authorization.js")),
  executionWorkspaceReadSqlCondition: async () => sql<boolean>`true`,
  canActorReadExecutionWorkspace: async () => true,
}));

const mockProjectService = vi.hoisted(() => ({
  getById: vi.fn(),
  listWorkspaces: vi.fn(),
  updateWorkspace: vi.fn(),
  resolveByReference: vi.fn(),
}));
const mockExecutionWorkspaceService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
}));
const mockWorkspaceOperationService = vi.hoisted(() => ({
  createRecorder: vi.fn(() => ({ recordOperation: vi.fn() })),
}));
const mockWorkspaceRuntimeLeaseService = vi.hoisted(() => ({
  claim: vi.fn(),
  release: vi.fn(),
  get: vi.fn(),
}));
const mockHeartbeatService = vi.hoisted(() => ({}));
const mockAccessService = vi.hoisted(() => ({ decide: vi.fn() }));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockGetTelemetryClient = vi.hoisted(() => vi.fn());
const mockSecretService = vi.hoisted(() => ({ normalizeEnvBindingsForPersistence: vi.fn() }));
const mockEnvironmentService = vi.hoisted(() => ({ getById: vi.fn() }));
const mockRunWorkspaceJobForControl = vi.hoisted(() => vi.fn());
const mockStartRuntimeServices = vi.hoisted(() => vi.fn());
const mockManagedSandboxOnly = vi.hoisted(() => ({ value: false }));

vi.mock("../telemetry.js", () => ({ getTelemetryClient: mockGetTelemetryClient }));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  environmentService: () => mockEnvironmentService,
  executionWorkspaceService: () => mockExecutionWorkspaceService,
  heartbeatService: () => mockHeartbeatService,
  logActivity: mockLogActivity,
  projectService: () => mockProjectService,
  secretService: () => mockSecretService,
  workspaceOperationService: () => mockWorkspaceOperationService,
  workspaceRuntimeLeaseService: () => mockWorkspaceRuntimeLeaseService,
  LEASED_WORKSPACE_RUNTIME_ACTIONS: ["start", "stop", "restart", "repair"],
}));

vi.mock("../services/environments.js", () => ({ environmentService: () => mockEnvironmentService }));
vi.mock("../services/secrets.js", () => ({ secretService: () => mockSecretService }));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimental: async () => ({ enableManagedSandboxOnly: mockManagedSandboxOnly.value }),
  }),
}));

vi.mock("../services/workspace-runtime.js", () => ({
  buildWorkspaceRuntimeDesiredStatePatch: vi.fn(() => ({ desiredState: "running", serviceStates: null })),
  cleanupExecutionWorkspaceArtifacts: vi.fn(),
  ensurePersistedExecutionWorkspaceAvailable: vi.fn(),
  listConfiguredRuntimeServiceEntries: vi.fn(() => []),
  runWorkspaceJobForControl: mockRunWorkspaceJobForControl,
  startRuntimeServicesForWorkspaceControl: mockStartRuntimeServices,
  stopRuntimeServicesForExecutionWorkspace: vi.fn(),
  stopRuntimeServicesForProjectWorkspace: vi.fn(),
}));

vi.mock("../routes/workspace-runtime-service-authz.js", () => ({
  assertCanManageProjectWorkspaceRuntimeServices: vi.fn(),
  assertCanManageExecutionWorkspaceRuntimeServices: vi.fn(async () => ({})),
}));

const projectId = "11111111-1111-4111-8111-111111111111";
const projectWorkspaceId = "22222222-2222-4222-8222-222222222222";
const executionWorkspaceId = "33333333-3333-4333-8333-333333333333";

function boardActor() {
  return { type: "board", userId: "board-user", companyIds: ["company-1"], source: "session", isInstanceAdmin: false };
}

function createExecutionApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).actor = boardActor(); next(); });
  app.use("/api", executionWorkspaceRoutes({} as any));
  app.use(errorHandler);
  return app;
}

function createProjectApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).actor = boardActor(); next(); });
  app.use("/api", projectRoutes({} as any));
  app.use(errorHandler);
  return app;
}

function buildExecutionWorkspace(overrides: Record<string, unknown> = {}) {
  return {
    id: executionWorkspaceId,
    companyId: "company-1",
    projectId: null,
    projectWorkspaceId: null,
    sourceIssueId: null,
    mode: "isolated_workspace",
    strategyType: "git_worktree",
    name: "Workspace",
    status: "active",
    cwd: "/tmp/workspace",
    repoUrl: null,
    baseRef: "main",
    branchName: "feature/test",
    providerType: "git_worktree",
    providerRef: null,
    config: null,
    metadata: null,
    runtimeServices: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function buildProject(overrides: Record<string, unknown> = {}) {
  return {
    id: projectId,
    companyId: "company-1",
    executionWorkspacePolicy: null,
    workspaces: [{
      id: projectWorkspaceId,
      companyId: "company-1",
      projectId,
      name: "Primary",
      cwd: "/srv/project",
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      sharedWorkspaceKey: null,
      runtimeConfig: null,
      runtimeServices: [],
    }],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe("managed-sandbox host-execution floor on workspace routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockManagedSandboxOnly.value = false;
    mockAccessService.decide.mockResolvedValue({ allowed: true, action: "runtime:manage", reason: "ok", explanation: "ok" });
    mockExecutionWorkspaceService.getById.mockResolvedValue(buildExecutionWorkspace());
    mockExecutionWorkspaceService.update.mockImplementation(async (_id, patch) => buildExecutionWorkspace(patch));
    mockProjectService.getById.mockResolvedValue(buildProject());
    mockProjectService.listWorkspaces.mockResolvedValue(buildProject().workspaces);
    mockSecretService.normalizeEnvBindingsForPersistence.mockImplementation(async (_c, env) => env);
    mockGetTelemetryClient.mockReturnValue({ track: vi.fn() });
  });

  it("refuses an execution-workspace job run on the host when the policy is on", async () => {
    mockManagedSandboxOnly.value = true;
    const res = await request(createExecutionApp())
      .post(`/api/execution-workspaces/${executionWorkspaceId}/runtime-commands/run`)
      .send({ workspaceCommandId: "job-1" });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe(HOST_COMMAND_MESSAGE);
    expect(mockRunWorkspaceJobForControl).not.toHaveBeenCalled();
  });

  it("lets the execution-workspace job run reach command resolution when the policy is off", async () => {
    const res = await request(createExecutionApp())
      .post(`/api/execution-workspaces/${executionWorkspaceId}/runtime-commands/run`)
      .send({});
    // The floor did not fire: resolution proceeds and rejects the missing job
    // selection with its own 422, never the 403 host-command refusal.
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toBe("Select a workspace job to run");
  });

  it("refuses an execution-workspace service start on the host when the policy is on", async () => {
    mockManagedSandboxOnly.value = true;
    const res = await request(createExecutionApp())
      .post(`/api/execution-workspaces/${executionWorkspaceId}/runtime-commands/start`)
      .send({});
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockStartRuntimeServices).not.toHaveBeenCalled();
  });

  it("still allows an execution-workspace stop when the policy is on", async () => {
    mockManagedSandboxOnly.value = true;
    const res = await request(createExecutionApp())
      .post(`/api/execution-workspaces/${executionWorkspaceId}/runtime-commands/stop`)
      .send({});
    // Stop only tears processes down; the floor must not refuse it.
    expect(res.status).not.toBe(403);
  });

  it("refuses an execution-workspace write that carries a host cwd when the policy is on", async () => {
    mockManagedSandboxOnly.value = true;
    const res = await request(createExecutionApp())
      .patch(`/api/execution-workspaces/${executionWorkspaceId}`)
      .send({ cwd: "/srv/other-folder" });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toBe(HOST_FOLDER_MESSAGE);
    expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
  });

  it("applies the same rules on a Cloud managed instance", async () => {
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", "{}");
    try {
      const job = await request(createExecutionApp())
        .post(`/api/execution-workspaces/${executionWorkspaceId}/runtime-commands/run`)
        .send({ workspaceCommandId: "job-1" });
      expect(job.status, JSON.stringify(job.body)).toBe(403);
      for (const key of ["cwd", "providerRef"]) {
        const write = await request(createExecutionApp())
          .patch(`/api/execution-workspaces/${executionWorkspaceId}`)
          .send({ [key]: "/srv/other-folder" });
        expect(write.status, JSON.stringify(write.body)).toBe(422);
      }
      expect(mockRunWorkspaceJobForControl).not.toHaveBeenCalled();
      expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("still allows clearing an execution-workspace cwd when the policy is on", async () => {
    mockManagedSandboxOnly.value = true;
    const res = await request(createExecutionApp())
      .patch(`/api/execution-workspaces/${executionWorkspaceId}`)
      .send({ cwd: null });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it("accepts an execution-workspace host cwd when the policy is off", async () => {
    const res = await request(createExecutionApp())
      .patch(`/api/execution-workspaces/${executionWorkspaceId}`)
      .send({ cwd: "/tmp/workspace" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it("refuses a project-workspace job run on the host when the policy is on", async () => {
    mockManagedSandboxOnly.value = true;
    const res = await request(createProjectApp())
      .post(`/api/projects/${projectId}/workspaces/${projectWorkspaceId}/runtime-commands/run`)
      .send({ workspaceCommandId: "job-1" });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe(HOST_COMMAND_MESSAGE);
    expect(mockRunWorkspaceJobForControl).not.toHaveBeenCalled();
  });

  it("lets a project-workspace job run reach command resolution when the policy is off", async () => {
    const res = await request(createProjectApp())
      .post(`/api/projects/${projectId}/workspaces/${projectWorkspaceId}/runtime-commands/run`)
      .send({});
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toBe("Select a workspace job to run");
  });
});
