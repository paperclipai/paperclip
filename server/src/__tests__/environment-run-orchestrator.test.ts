import { RetainedSandboxAbsentError } from "../services/retained-sandbox-absent-error.js";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES, environmentResumeErrorData } from "@paperclipai/plugin-sdk";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { randomUUID } from "node:crypto";
import * as remoteWorkspaces from "../services/remote-workspaces.js";

// ---------------------------------------------------------------------------
// Hoisted mocks — must be declared before any imports that reference them
// ---------------------------------------------------------------------------

const mockResolveEnvironmentExecutionTarget = vi.hoisted(() => vi.fn());
const mockAdapterExecutionTargetToRemoteSpec = vi.hoisted(() => vi.fn());
const mockBuildWorkspaceRealizationRequest = vi.hoisted(() => vi.fn());
const mockUpdateLeaseMetadata = vi.hoisted(() => vi.fn());
const mockUpdateExecutionWorkspace = vi.hoisted(() => vi.fn());
const mockGetStoredWorkspace = vi.hoisted(() => vi.fn());
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockLoggerInfo = vi.hoisted(() => vi.fn());
const mockGetEnvironment = vi.hoisted(() => vi.fn());
const mockGetLease = vi.hoisted(() => vi.fn());

vi.mock("../services/environment-execution-target.js", () => ({
  resolveEnvironmentExecutionTarget: mockResolveEnvironmentExecutionTarget,
  resolveEnvironmentExecutionTransport: vi.fn().mockResolvedValue(null),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", () => ({
  adapterExecutionTargetToRemoteSpec: mockAdapterExecutionTargetToRemoteSpec,
}));

vi.mock("../services/workspace-realization.js", () => ({
  buildWorkspaceRealizationRequest: mockBuildWorkspaceRealizationRequest,
}));

vi.mock("../services/environments.js", () => ({
  assertEnvironmentCompanyBinding: vi.fn(async () => {}),
  environmentService: vi.fn(() => ({
    ensureLocalEnvironment: vi.fn(),
    getById: mockGetEnvironment,
    getLeaseById: mockGetLease,
    acquireLease: vi.fn(),
    releaseLease: vi.fn(),
    updateLeaseMetadata: mockUpdateLeaseMetadata,
    assertActorAccess: vi.fn(async () => {}),
  })),
}));

vi.mock("../services/execution-workspaces.js", () => ({
  executionWorkspaceService: vi.fn(() => ({
    update: mockUpdateExecutionWorkspace,
    getStoredById: mockGetStoredWorkspace,
  })),
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

vi.mock("../middleware/logger.js", () => ({
  logger: {
    info: mockLoggerInfo,
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Imports after mocks
// ---------------------------------------------------------------------------

import {
  environmentRunOrchestrator,
  EnvironmentRunError,
} from "../services/environment-run-orchestrator.ts";
import { EnvironmentProviderUnavailableError } from "../services/environment-provider-unavailable-error.js";
import { MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY } from "../services/managed-environment-archive.js";
import { REMOTE_RUNNER_RECONNECT_GRACE_MS } from "../services/native-runtime/native-runner-recovery-contract.js";
import type { Environment, EnvironmentLease, ExecutionWorkspace } from "@paperclipai/shared";
import type { RealizedExecutionWorkspace } from "../services/workspace-runtime.ts";
import type { EnvironmentRuntimeService } from "../services/environment-runtime.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeEnvironment(driver: string = "local"): Environment {
  return {
    id: "env-1",
    name: "Test Environment",
    description: null,
    driver: driver as Environment["driver"],
    status: "active",
    config: {},
    envVars: {},
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeLease(overrides: Partial<EnvironmentLease> = {}): EnvironmentLease {
  return {
    id: "lease-1",
    companyId: "company-1",
    environmentId: "env-1",
    executionWorkspaceId: null,
    issueId: null,
    heartbeatRunId: "run-1",
    status: "active",
    leasePolicy: "ephemeral",
    provider: "local",
    providerLeaseId: null,
    acquiredAt: new Date(),
    lastUsedAt: new Date(),
    expiresAt: null,
    releasedAt: null,
    failureReason: null,
    cleanupStatus: null,
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeExecutionWorkspace(cwd: string = "/workspace/project"): RealizedExecutionWorkspace {
  return {
    baseCwd: "/workspace",
    source: "project_primary",
    projectId: "project-1",
    workspaceId: "ws-1",
    repoUrl: null,
    repoRef: null,
    strategy: "project_primary",
    cwd,
    branchName: null,
    worktreePath: null,
    branchCreatedByRuntime: false,
    warnings: [],
    created: false,
  };
}

function makePersistedExecutionWorkspace(
  overrides: Partial<ExecutionWorkspace> = {},
): ExecutionWorkspace {
  return {
    id: "ew-1",
    companyId: "company-1",
    projectId: "project-1",
    projectWorkspaceId: null,
    sourceIssueId: null,
    mode: "shared_workspace",
    strategyType: "project_primary",
    name: "workspace",
    status: "active",
    cwd: "/workspace/project",
    repoUrl: null,
    baseRef: null,
    branchName: null,
    providerType: "local_fs",
    providerRef: null,
    derivedFromExecutionWorkspaceId: null,
    lastUsedAt: new Date(),
    openedAt: new Date(),
    closedAt: null,
    cleanupEligibleAt: null,
    cleanupReason: null,
    config: null,
    metadata: null,
    deliveryState: "unknown",
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeRealizeInput(overrides: {
  environment?: Environment;
  lease?: EnvironmentLease;
  persistedExecutionWorkspace?: ExecutionWorkspace | null;
} = {}): Parameters<ReturnType<typeof environmentRunOrchestrator>["realizeForRun"]>[0] {
  return {
    environment: overrides.environment ?? makeEnvironment("local"),
    lease: overrides.lease ?? makeLease(),
    adapterType: "claude_local",
    companyId: "company-1",
    issueId: null,
    heartbeatRunId: "run-1",
    executionWorkspace: makeExecutionWorkspace(),
    effectiveExecutionWorkspaceMode: null,
    persistedExecutionWorkspace: overrides.persistedExecutionWorkspace !== undefined
      ? overrides.persistedExecutionWorkspace
      : null,
  };
}

function makeMockRuntime(overrides: Partial<EnvironmentRuntimeService> = {}): EnvironmentRuntimeService {
  return {
    acquireRunLease: vi.fn(),
    resumeRunLease: vi.fn(async ({ lease, requestedCwd }: Parameters<EnvironmentRuntimeService["resumeRunLease"]>[0]) => ({
      providerLeaseId: lease.providerLeaseId,
      metadata: { ...lease.metadata, remoteCwd: requestedCwd ?? lease.metadata?.remoteCwd },
    })),
    releaseRunLeases: vi.fn(),
    execute: vi.fn().mockResolvedValue({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    }),
    realizeWorkspace: vi.fn().mockResolvedValue({
      cwd: "/workspace/project",
      metadata: {
        workspaceRealization: {
          version: 1,
          mode: "copy",
          authoritativeRoot: "/workspace/project",
          pathAliases: [],
          outboundRestorePaths: [],
          driver: "local",
          cwd: "/workspace/project",
        },
      },
    }),
    ...overrides,
  } as unknown as EnvironmentRuntimeService;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("environmentRunOrchestrator — realizeForRun", () => {
  const mockDb = {} as any;

  beforeEach(() => {
    vi.clearAllMocks();

    mockBuildWorkspaceRealizationRequest.mockReturnValue({
      version: 1,
      adapterType: "claude_local",
      companyId: "company-1",
      environmentId: "env-1",
      executionWorkspaceId: null,
      issueId: null,
      heartbeatRunId: "run-1",
      requestedMode: null,
      source: {
        kind: "project_primary",
        localPath: "/workspace/project",
        projectId: null,
        projectWorkspaceId: null,
        repoUrl: null,
        repoRef: null,
        strategy: "project_primary",
        branchName: null,
        worktreePath: null,
      },
      runtimeOverlay: {
        provisionCommand: null,
      },
    });

    mockAdapterExecutionTargetToRemoteSpec.mockReturnValue({
      kind: "local",
      environmentId: "env-1",
      leaseId: "lease-1",
    });

    mockUpdateLeaseMetadata.mockResolvedValue(null);
    mockUpdateExecutionWorkspace.mockResolvedValue(null);
    mockLogActivity.mockResolvedValue(undefined);
  });

  it.each([false, true])("only requests active-work cancellation for explicit Stop: %s", async (cancelActiveWork) => {
    const releaseRunLeases = vi.fn().mockResolvedValue([]);
    const runtime = makeMockRuntime({ releaseRunLeases });
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });
    await orchestrator.releaseForRun({
      heartbeatRunId: "run-1", companyId: "company-1", agentId: "agent-1",
      providerResourceDisposition: "stop_and_retain", cancelActiveWork,
    });
    expect(releaseRunLeases).toHaveBeenCalledWith(
      "run-1", "released", expect.any(Function), "stop_and_retain",
      ...(cancelActiveWork ? [true] : []),
    );
  });

  it("enforces company bindings when a caller acquires a lease directly", async () => {
    const runtime = makeMockRuntime();
    await environmentRunOrchestrator(mockDb, { environmentRuntime: runtime }).acquireLease({
      companyId: "company-1", environment: makeEnvironment(), issueId: null, agentId: "agent-1", heartbeatRunId: "run-1",
      persistedExecutionWorkspace: null, executionWorkspaceSettings: null, adapterType: null,
    });
    expect(runtime.acquireRunLease).toHaveBeenCalledWith(expect.objectContaining({ assertCompanyBinding: true }));
  });

  it.each(["sandbox", "ssh"] as const)("realizes an enrolled %s workspace in place and persists its authoritative remote root", async driver => {
    const environment = { ...makeEnvironment(driver), id: randomUUID() };
    const lease = makeLease({ id: randomUUID(), environmentId: environment.id, provider: "daytona", providerLeaseId: "sandbox-allocation" });
    const workspace = makePersistedExecutionWorkspace({ id: randomUUID(), providerType: "cloud_sandbox", metadata: {
      remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 1, source: { kind: "empty" },
        writerRunId: randomUUID(), dirty: false, snapshotId: null, location: null },
    } });
    const remoteRoot = `/sandbox/.paperclip-workspaces/${workspace.id}`;
    const savedLease = { ...lease, metadata: { remoteCwd: remoteRoot } };
    const target = driver === "ssh"
      ? { kind: "remote", transport: "ssh", remoteCwd: "/sandbox", spec: { remoteCwd: "/sandbox" } }
      : { kind: "remote", transport: "sandbox", remoteCwd: "/sandbox", runner: { execute: vi.fn() } };
    mockResolveEnvironmentExecutionTarget.mockResolvedValue(target);
    mockGetStoredWorkspace.mockResolvedValue({ ...workspace, cwd: remoteRoot });
    mockUpdateLeaseMetadata.mockResolvedValue(savedLease);
    const prepare = vi.spyOn(remoteWorkspaces, "prepareRemoteWorkspace").mockResolvedValue({
      workspace, lease: savedLease, remoteRoot, reference: {} as never,
    } as never);
    try {
      const runtime = makeMockRuntime();
      const input = { ...makeRealizeInput({ environment, lease, persistedExecutionWorkspace: workspace }), adapterType: driver === "ssh" ? "claude_local" : "paperclip_runner" };
      const result = await environmentRunOrchestrator(mockDb, { environmentRuntime: runtime }).realizeForRun(input);
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ workspace, target, source: { kind: "empty" } }));
      expect(mockBuildWorkspaceRealizationRequest).not.toHaveBeenCalled();
      expect(runtime.realizeWorkspace).not.toHaveBeenCalled();
      expect(result.executionTarget).toMatchObject({ remoteCwd: remoteRoot,
        workspaceRealization: { mode: "in_place", authoritativeRoot: remoteRoot, outboundRestorePaths: [] } });
      expect(input.executionWorkspace.cwd).toBe(remoteRoot);
      if (result.executionTarget?.kind === "remote" && result.executionTarget.transport === "ssh") {
        expect(result.executionTarget.spec.remoteCwd).toBe(remoteRoot);
      }
      expect(mockUpdateLeaseMetadata).toHaveBeenCalledWith(lease.id, expect.objectContaining({ remoteCwd: remoteRoot }));
      expect(result.lease.metadata?.remoteCwd).toBe(remoteRoot);
    } finally { prepare.mockRestore(); }
  });

  it("happy path: returns lease, executionTarget, and remoteExecution on successful realization", async () => {
    const executionTarget = { kind: "local", environmentId: "env-1", leaseId: "lease-1" };
    const remoteExecution = { kind: "local", environmentId: "env-1", leaseId: "lease-1" };

    mockResolveEnvironmentExecutionTarget.mockResolvedValue(executionTarget);
    mockAdapterExecutionTargetToRemoteSpec.mockReturnValue(remoteExecution);

    const runtime = makeMockRuntime();
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    const result = await orchestrator.realizeForRun(makeRealizeInput());

    expect(result.lease).toBeDefined();
    expect(result.executionTarget).toEqual({
      ...executionTarget,
      workspaceRealization: {
        mode: "copy",
        authoritativeRoot: "/workspace/project",
        pathAliases: [],
        outboundRestorePaths: [],
      },
    });
    expect(result.remoteExecution).toEqual(remoteExecution);
    expect(result.workspaceRealization).toEqual(
      expect.objectContaining({ version: 1, driver: "local" }),
    );

    expect(runtime.realizeWorkspace).toHaveBeenCalledOnce();
    expect(mockResolveEnvironmentExecutionTarget).toHaveBeenCalledOnce();
  });

  it("uses the provider-realized cwd when resolving a copy-mode sandbox target", async () => {
    const lease = makeLease({
      provider: "kubernetes",
      providerLeaseId: "pc-abc",
      metadata: { sandboxProviderPlugin: true },
    });
    const runtime = makeMockRuntime({
      realizeWorkspace: vi.fn().mockResolvedValue({
        cwd: "/workspace",
        metadata: {
          workspaceRealization: {
            version: 1,
            mode: "copy",
            authoritativeRoot: "/workspace",
            pathAliases: [],
            outboundRestorePaths: [],
          },
        },
      }),
    });
    mockUpdateLeaseMetadata.mockImplementation(async (_leaseId, metadata) => ({
      ...lease,
      metadata,
    }));
    mockResolveEnvironmentExecutionTarget.mockImplementation(async ({ leaseMetadata }) => ({
      kind: "remote",
      transport: "sandbox",
      remoteCwd: typeof leaseMetadata?.remoteCwd === "string" ? leaseMetadata.remoteCwd : "/tmp",
    }));

    const result = await environmentRunOrchestrator(mockDb, { environmentRuntime: runtime }).realizeForRun(
      makeRealizeInput({ environment: makeEnvironment("sandbox"), lease }),
    );

    expect(mockUpdateLeaseMetadata).toHaveBeenCalledWith(
      lease.id,
      expect.objectContaining({ remoteCwd: "/workspace" }),
    );
    expect(result.lease.metadata?.remoteCwd).toBe("/workspace");
    expect(result.executionTarget).toMatchObject({ remoteCwd: "/workspace" });
  });

  it("uses an in-place authoritative root on the adapter execution target", async () => {
    mockResolveEnvironmentExecutionTarget.mockResolvedValue({
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/copied/workspace",
    });
    const runtime = makeMockRuntime({
      realizeWorkspace: vi.fn().mockResolvedValue({
        cwd: "/app",
        metadata: {
          workspaceRealization: {
            version: 1,
            mode: "in_place",
            authoritativeRoot: "/app",
            pathAliases: [],
            outboundRestorePaths: [],
          },
        },
      }),
    });
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    const result = await orchestrator.realizeForRun(
      makeRealizeInput({ environment: makeEnvironment("sandbox") }),
    );

    expect(result.executionTarget).toEqual(expect.objectContaining({
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/app",
      workspaceRealization: {
        mode: "in_place",
        authoritativeRoot: "/app",
        pathAliases: [],
        outboundRestorePaths: [],
      },
    }));
  });

  it("realization failure: runtime.realizeWorkspace throws → EnvironmentRunError with code workspace_realization_failed", async () => {
    const runtime = makeMockRuntime({
      realizeWorkspace: vi.fn().mockRejectedValue(new Error("sandbox unreachable")),
    });
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    await expect(orchestrator.realizeForRun(makeRealizeInput())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof EnvironmentRunError &&
        err.code === "workspace_realization_failed" &&
        err.environmentId === "env-1" &&
        err.driver === "local",
    );

    expect(mockResolveEnvironmentExecutionTarget).not.toHaveBeenCalled();
  });

  it("target resolution failure: resolveEnvironmentExecutionTarget throws → EnvironmentRunError with code transport_resolution_failed", async () => {
    mockResolveEnvironmentExecutionTarget.mockRejectedValue(new Error("network error"));

    const runtime = makeMockRuntime();
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    await expect(orchestrator.realizeForRun(makeRealizeInput())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof EnvironmentRunError &&
        err.code === "transport_resolution_failed" &&
        err.environmentId === "env-1",
    );
  });

  it("non-sandbox driver skips workspace realization and goes straight to target resolution", async () => {
    const environment = makeEnvironment("plugin" as Environment["driver"]);
    const executionTarget = null;

    mockResolveEnvironmentExecutionTarget.mockResolvedValue(executionTarget);

    const runtime = makeMockRuntime();
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    const result = await orchestrator.realizeForRun(
      makeRealizeInput({ environment }),
    );

    expect(runtime.realizeWorkspace).not.toHaveBeenCalled();
    expect(result.workspaceRealization).toEqual({});
    expect(result.executionTarget).toBeNull();
  });

  it("forwards authorized project IDs to task-only providers without staging directories", async () => {
    const environment = makeEnvironment("plugin" as Environment["driver"]);
    mockResolveEnvironmentExecutionTarget.mockResolvedValue({ kind: "remote", transport: "sandbox",
      providerKey: "plugin", remoteCwd: "provider/project", runnerTask: vi.fn() });
    const runtime = makeMockRuntime({ supportsTasks: vi.fn().mockResolvedValue(true) });
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });
    const input = { ...makeRealizeInput({ environment }), adapterType: "paperclip_runner",
      runnerTaskProjectIds: ["anchor", "authorized-reference", "anchor"] };
    input.executionWorkspace.projectId = "anchor";
    const result = await orchestrator.realizeForRun(input);
    expect(result.executionTarget).toMatchObject({ runnerTaskProjectIds: ["anchor", "authorized-reference"] });
    expect(runtime.realizeWorkspace).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it("persisted metadata is updated on lease and execution workspace after realization", async () => {
    const persistedExecutionWorkspace = makePersistedExecutionWorkspace();
    const updatedLease = makeLease({
      metadata: { workspaceRealization: { version: 1, driver: "local", cwd: "/workspace/project" } },
    });
    const updatedEw = { ...persistedExecutionWorkspace, metadata: { workspaceRealizationRequest: {}, workspaceRealization: {} } };

    mockUpdateLeaseMetadata.mockResolvedValue(updatedLease);
    mockUpdateExecutionWorkspace.mockResolvedValue(updatedEw);
    mockResolveEnvironmentExecutionTarget.mockResolvedValue({ kind: "local", environmentId: "env-1", leaseId: "lease-1" });

    const runtime = makeMockRuntime();
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    const result = await orchestrator.realizeForRun(
      makeRealizeInput({ persistedExecutionWorkspace }),
    );

    // Lease metadata should have been updated with workspaceRealization
    expect(mockUpdateLeaseMetadata).toHaveBeenCalledOnce();
    expect(mockUpdateLeaseMetadata).toHaveBeenCalledWith(
      "lease-1",
      expect.objectContaining({ workspaceRealization: expect.any(Object) }),
    );

    // Execution workspace metadata should have been updated
    expect(mockUpdateExecutionWorkspace).toHaveBeenCalledOnce();
    expect(mockUpdateExecutionWorkspace).toHaveBeenCalledWith(
      "ew-1",
      expect.objectContaining({
        metadata: expect.objectContaining({
          workspaceRealizationRequest: expect.any(Object),
          workspaceRealization: expect.any(Object),
        }),
      }),
    );

    // The returned lease should reflect the updated value
    expect(result.lease).toEqual(updatedLease);
    expect(result.persistedExecutionWorkspace).toEqual(updatedEw);
  });

  it.each([false, true])("runs a remote provision command after workspace realization when configured (Cloud managed: %s)", async (cloudManaged) => {
    if (cloudManaged) vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", "{}");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    mockBuildWorkspaceRealizationRequest.mockReturnValue({
      version: 1,
      adapterType: "claude_local",
      companyId: "company-1",
      environmentId: "env-1",
      executionWorkspaceId: null,
      issueId: null,
      heartbeatRunId: "run-1",
      requestedMode: null,
      source: {
        kind: "project_primary",
        localPath: "/workspace/project",
        projectId: null,
        projectWorkspaceId: null,
        repoUrl: null,
        repoRef: null,
        strategy: "project_primary",
        branchName: null,
        worktreePath: null,
      },
      runtimeOverlay: {
        provisionCommand: "npm install -g @anthropic-ai/claude-code",
      },
    });
    mockResolveEnvironmentExecutionTarget.mockResolvedValue({
      kind: "remote",
      transport: "ssh",
      remoteCwd: "/remote/workspace",
      environmentId: "env-1",
      leaseId: "lease-1",
      spec: {
        host: "ssh.example.test",
        port: 22,
        username: "ssh-user",
        remoteCwd: "/remote/workspace",
        remoteWorkspacePath: "/remote/workspace",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: true,
      },
    });

    const runtime = makeMockRuntime({
      realizeWorkspace: vi.fn().mockResolvedValue({
        cwd: "/remote/workspace",
        metadata: {
          workspaceRealization: {
            version: 1,
            transport: "ssh",
            remote: { path: "/remote/workspace" },
          },
        },
      }),
    });
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    await orchestrator.realizeForRun(makeRealizeInput({
      environment: makeEnvironment("ssh"),
    }));

    // The `ssh` driver runs the command on the remote host that shares the
    // workspace path, so the configured provision command still runs there.
    expect(runtime.execute).toHaveBeenCalledOnce();
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({
      environment: expect.objectContaining({ driver: "ssh" }),
      lease: expect.objectContaining({ id: "lease-1" }),
      command: "bash",
      args: ["-lc", "npm install -g @anthropic-ai/claude-code"],
      cwd: "/remote/workspace",
      env: {
        SHELL: "/bin/bash",
      },
    }));
    // The sandbox skip log is specific to the sandbox driver; ssh stays quiet.
    expect(mockLoggerInfo).not.toHaveBeenCalled();
  });

  it("skips the host provision command for a sandbox environment and logs the skip", async () => {
    mockBuildWorkspaceRealizationRequest.mockReturnValue({
      version: 1,
      adapterType: "claude_local",
      companyId: "company-1",
      environmentId: "env-1",
      executionWorkspaceId: null,
      issueId: null,
      heartbeatRunId: "run-1",
      requestedMode: null,
      source: {
        kind: "project_primary",
        localPath: "/workspace/project",
        projectId: null,
        projectWorkspaceId: null,
        repoUrl: null,
        repoRef: null,
        strategy: "project_primary",
        branchName: null,
        worktreePath: null,
      },
      runtimeOverlay: {
        provisionCommand: "npm install -g @anthropic-ai/claude-code",
      },
    });
    mockResolveEnvironmentExecutionTarget.mockResolvedValue({
      kind: "remote",
      transport: "sandbox",
      providerKey: "e2b",
      remoteCwd: "/remote/workspace",
      environmentId: "env-1",
      leaseId: "lease-1",
    });

    const runtime = makeMockRuntime({
      realizeWorkspace: vi.fn().mockResolvedValue({
        cwd: "/remote/workspace",
        metadata: {
          workspaceRealization: {
            version: 1,
            transport: "sandbox",
            remote: { path: "/remote/workspace" },
          },
        },
      }),
    });
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    await orchestrator.realizeForRun(makeRealizeInput({
      environment: makeEnvironment("sandbox"),
    }));

    // The sandbox receives the provisioned tree through the adapter stage.sync
    // step, so the orchestrator must not run the host command in the sandbox.
    expect(runtime.execute).not.toHaveBeenCalled();
    // The skip is observable: exactly one log line records it with the driver.
    expect(mockLoggerInfo).toHaveBeenCalledOnce();
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.objectContaining({ driver: "sandbox", environmentId: "env-1" }),
      expect.stringContaining("Skip host provisionCommand"),
    );
  });

  it("does not rerun the provision command during local environment realization", async () => {
    mockBuildWorkspaceRealizationRequest.mockReturnValue({
      version: 1,
      adapterType: "claude_local",
      companyId: "company-1",
      environmentId: "env-1",
      executionWorkspaceId: null,
      issueId: null,
      heartbeatRunId: "run-1",
      requestedMode: null,
      source: {
        kind: "project_primary",
        localPath: "/workspace/project",
        projectId: null,
        projectWorkspaceId: null,
        repoUrl: null,
        repoRef: null,
        strategy: "project_primary",
        branchName: null,
        worktreePath: null,
      },
      runtimeOverlay: {
        provisionCommand: "npm install -g @anthropic-ai/claude-code",
      },
    });
    mockResolveEnvironmentExecutionTarget.mockResolvedValue({
      kind: "local",
      environmentId: "env-1",
      leaseId: "lease-1",
    });

    const runtime = makeMockRuntime();
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    await orchestrator.realizeForRun(makeRealizeInput({
      environment: makeEnvironment("local"),
    }));

    // Local workspace provisioning already ran the command before realizeForRun.
    expect(runtime.execute).not.toHaveBeenCalled();
    // The sandbox skip log is specific to the sandbox driver; local stays quiet.
    expect(mockLoggerInfo).not.toHaveBeenCalled();
  });

  it("runs project-level provision commands for ssh environments", async () => {
    mockBuildWorkspaceRealizationRequest.mockReturnValue({
      version: 1,
      adapterType: "gemini_local",
      companyId: "company-1",
      environmentId: "env-1",
      executionWorkspaceId: null,
      issueId: null,
      heartbeatRunId: "run-1",
      requestedMode: null,
      source: {
        kind: "project_primary",
        localPath: "/workspace/project",
        projectId: null,
        projectWorkspaceId: null,
        repoUrl: null,
        repoRef: null,
        strategy: "project_primary",
        branchName: null,
        worktreePath: null,
      },
      runtimeOverlay: {
        provisionCommand: "npm install -g @google/gemini-cli",
      },
    });
    mockResolveEnvironmentExecutionTarget.mockResolvedValue({
      kind: "remote",
      transport: "ssh",
      remoteCwd: "/remote/workspace",
      environmentId: "env-1",
      leaseId: "lease-1",
      spec: {
        host: "ssh.example.test",
        port: 22,
        username: "ssh-user",
        remoteCwd: "/remote/workspace",
        remoteWorkspacePath: "/remote/workspace",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: true,
      },
    });

    const runtime = makeMockRuntime({
      realizeWorkspace: vi.fn().mockResolvedValue({
        cwd: "/remote/workspace",
        metadata: {
          workspaceRealization: {
            version: 1,
            transport: "ssh",
            remote: { path: "/remote/workspace" },
          },
        },
      }),
    });
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    await orchestrator.realizeForRun(makeRealizeInput({
      environment: makeEnvironment("ssh"),
      lease: makeLease({
        provider: "ssh",
        metadata: {
          driver: "ssh",
          remoteCwd: "/remote/workspace",
          remoteWorkspacePath: "/remote/workspace",
          host: "ssh.example.test",
          port: 22,
          username: "ssh-user",
        },
      }),
    }));

    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: "bash",
      args: ["-lc", "npm install -g @google/gemini-cli"],
    }));
    expect(mockResolveEnvironmentExecutionTarget).toHaveBeenCalledOnce();
  });

  it("surfaces remote provision command failures before resolving the adapter target", async () => {
    mockBuildWorkspaceRealizationRequest.mockReturnValue({
      version: 1,
      adapterType: "claude_local",
      companyId: "company-1",
      environmentId: "env-1",
      executionWorkspaceId: null,
      issueId: null,
      heartbeatRunId: "run-1",
      requestedMode: null,
      source: {
        kind: "project_primary",
        localPath: "/workspace/project",
        projectId: null,
        projectWorkspaceId: null,
        repoUrl: null,
        repoRef: null,
        strategy: "project_primary",
        branchName: null,
        worktreePath: null,
      },
      runtimeOverlay: {
        provisionCommand: "install-tool",
      },
    });

    const runtime = makeMockRuntime({
      execute: vi.fn().mockResolvedValue({
        exitCode: 127,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "/bin/sh: install-tool: not found\n",
      }),
    });
    const orchestrator = environmentRunOrchestrator(mockDb, { environmentRuntime: runtime });

    await expect(orchestrator.realizeForRun(makeRealizeInput({
      environment: makeEnvironment("ssh"),
    }))).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof EnvironmentRunError &&
        err.code === "workspace_realization_failed" &&
        String(err.message).includes("install-tool: not found"),
    );

    expect(mockResolveEnvironmentExecutionTarget).not.toHaveBeenCalled();
  });
});


describe("archived environment resolution", () => {
  const acquireInput = {
    companyId: "company-1", selectedEnvironmentId: "env-1", localEnvironmentId: "local", adapterType: "paperclip_runner",
    issueId: "task-1", heartbeatRunId: "run-1", agentId: "agent-1", persistedExecutionWorkspace: null, executionWorkspaceSettings: null,
  };
  const archivedSandbox = (metadata: Record<string, unknown> | null): Environment => ({
    ...makeEnvironment("sandbox"), name: "Paperclip Sandbox (Legacy)", status: "archived",
    config: { provider: "daytona" }, metadata,
  });

  beforeEach(() => vi.clearAllMocks());

  it("retries a managed sandbox that Paperclip archived while its provider was unavailable", async () => {
    mockGetEnvironment.mockResolvedValue(archivedSandbox({
      managedByPaperclip: true, managedSandboxProvider: "daytona", [MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY]: randomUUID(),
    }));
    const runtime = makeMockRuntime();
    const failure = await environmentRunOrchestrator({} as never, { environmentRuntime: runtime })
      .acquireForRun(acquireInput).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(EnvironmentProviderUnavailableError);
    expect(failure).toMatchObject({
      code: "environment_provider_unavailable",
      environmentId: "env-1",
      environmentName: "Paperclip Sandbox (Legacy)",
      providerFailure: { provider: "sandbox", phase: "startup", retryability: "transient" },
    });
    expect((failure as EnvironmentProviderUnavailableError).cause).toMatchObject({ code: "environment_inactive" });
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
  });

  it.each([
    ["an operator-archived managed sandbox", { managedByPaperclip: true, managedSandboxProvider: "daytona" }],
    ["an archived user sandbox", null],
    ["a user sandbox carrying a stray archive marker", { [MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY]: randomUUID() }],
  ])("keeps %s a permanent environment_inactive failure", async (_label, metadata) => {
    mockGetEnvironment.mockResolvedValue(archivedSandbox(metadata));
    const runtime = makeMockRuntime();
    const failure = await environmentRunOrchestrator({} as never, { environmentRuntime: runtime })
      .acquireForRun(acquireInput).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(EnvironmentRunError);
    expect(failure).toMatchObject({ code: "environment_inactive" });
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
  });
});

describe("native runner lifecycle changes before lease acquisition", () => {
  it.each([undefined, "account:generation"])("uses a warm plugin lease only with a managed credential identity: %s", async managedAiCredentialIdentity => {
    const environment = { ...makeEnvironment("plugin"), config: { pluginKey: "fixture", driverKey: "tasks", driverConfig: {} } };
    mockGetEnvironment.mockResolvedValue(environment);
    const acquireRunLease = vi.fn(async input => ({ environment: input.environment,
      lease: makeLease({ leasePolicy: input.environment.config.runnerLifecycleMode === "warm" ? "reuse_by_environment" : "ephemeral" }), leaseContext: { executionWorkspaceId: null, executionWorkspaceMode: null } }));
    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: makeMockRuntime({ acquireRunLease }) });
    const result = await orchestrator.acquireForRun({ companyId: "company-1", selectedEnvironmentId: "env-1", localEnvironmentId: "local",
      adapterType: "paperclip_runner", adapterConfig: { lifecycleMode: "warm" }, managedAiCredentialIdentity,
      issueId: "task-1", heartbeatRunId: "run-1", agentId: "agent-1", persistedExecutionWorkspace: null, executionWorkspaceSettings: null });
    expect(result.environment.config.runnerLifecycleMode).toBe(managedAiCredentialIdentity ? "warm" : "per_turn");
    expect(result.lease.leasePolicy).toBe(managedAiCredentialIdentity ? "reuse_by_environment" : "ephemeral");
    expect(environment.config).not.toHaveProperty("runnerLifecycleMode");
  });

  it("requests a reusable lease when an existing task switches from per-turn to warm", async () => {
    const environment = { ...makeEnvironment("sandbox"), config: { provider: "daytona", reuseLease: false } };
    mockGetEnvironment.mockResolvedValue(environment);
    const acquireRunLease = vi.fn(async (input) => ({
      environment: input.environment,
      lease: makeLease({ leasePolicy: input.environment.config.reuseLease ? "reuse_by_environment" : "ephemeral" }),
      leaseContext: { executionWorkspaceId: "existing-workspace", executionWorkspaceMode: "shared_workspace" as const },
    }));
    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: makeMockRuntime({ acquireRunLease }) });
    const input = {
      companyId: "company-1", selectedEnvironmentId: "env-1", localEnvironmentId: "local",
      adapterType: "paperclip_runner", issueId: "existing-task", heartbeatRunId: "run-1", agentId: "agent-1",
      runnerTaskProjectIds:["anchor","authorized-reference"],
      persistedExecutionWorkspace: { id: "existing-workspace", mode: "shared_workspace" as const },
      executionWorkspaceSettings: null,
    };
    const cold = await orchestrator.acquireForRun({ ...input, adapterConfig: { lifecycleMode: "per_turn" } });
    expect(cold.lease.leasePolicy).toBe("ephemeral");
    const warm = await orchestrator.acquireForRun({ ...input, heartbeatRunId: "run-2", adapterConfig: { lifecycleMode: "warm", idleTimeoutMs: 60_000 } });
    expect(warm.lease.leasePolicy).toBe("reuse_by_environment");
    expect(warm.environment.config).toEqual({ provider: "daytona", reuseLease: true });
    expect(acquireRunLease.mock.calls[1][0].persistedExecutionWorkspace).toEqual(input.persistedExecutionWorkspace);
    expect(acquireRunLease.mock.calls[1][0].configuredEnvironment).toBe(environment);
    expect(acquireRunLease.mock.calls[1][0].runnerTaskProjectIds).toEqual(input.runnerTaskProjectIds);
    // Run-scoped adaptation must not change the shared environment or other agents.
    expect(environment.config).toEqual({ provider: "daytona", reuseLease: false });
    const coldAgain = await orchestrator.acquireForRun({ ...input, heartbeatRunId: "run-3", adapterConfig: { lifecycleMode: "per_turn" } });
    expect(coldAgain.lease.leasePolicy).toBe("ephemeral");
  });

  // The remote-sandbox warm default asks the provider before it requests a
  // reusable lease, and asks only for a run whose lifecycle nobody chose.
  it.each([
    ["a provider with reusable leases", {}, true, true, true],
    ["a provider without reusable leases (E2B, Modal, fake)", {}, false, true, false],
    ["an explicit per-turn agent", { lifecycleMode: "per_turn" }, true, false, false],
    ["a managed Claude account", { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6", managed: true }, true, false, false],
    ["an unmeasured managed Cursor account", { provider: "acpx", acpxAgent: "cursor", model: "cursor-default", managed: true }, true, false, false],
  ] as const)("defaults an inheriting sandbox run to warm only on %s", async (_name, agent, supported, probed, warm) => {
    const environment = { ...makeEnvironment("sandbox"), config: { provider: "daytona", reuseLease: false } };
    mockGetEnvironment.mockResolvedValue(environment);
    const acquireRunLease = vi.fn(async (input) => ({ environment: input.environment, lease: makeLease(), leaseContext: { executionWorkspaceId: null, executionWorkspaceMode: null } }));
    const providerSupportsReusableLeases = vi.fn(async () => supported);
    const orchestrator = environmentRunOrchestrator({} as never, {
      environmentRuntime: { ...makeMockRuntime({ acquireRunLease }), providerSupportsReusableLeases } as never,
    });
    const { managed, ...adapterConfig } = { managed: false, ...agent };
    await orchestrator.acquireForRun({
      companyId: "company-1", selectedEnvironmentId: "env-1", localEnvironmentId: "local", adapterType: "paperclip_runner",
      adapterConfig, managedAiCredentialIdentity: managed ? "account:generation" : undefined,
      issueId: "task-1", heartbeatRunId: "run-1", agentId: "agent-1",
      persistedExecutionWorkspace: null, executionWorkspaceSettings: null,
    });
    expect(providerSupportsReusableLeases).toHaveBeenCalledTimes(probed ? 1 : 0);
    expect(acquireRunLease.mock.calls[0][0].environment.config.reuseLease).toBe(warm);
    expect(acquireRunLease.mock.calls[0][0].warmRunnerIdleTimeoutMs).toBe(warm ? 1_800_000 : undefined);
    expect(environment.config.reuseLease).toBe(false);
  });

  it.each([
    ["paperclip_runner", undefined, undefined, false],
    ["paperclip_runner", "inherit", "per_turn", false],
    ["paperclip_runner", "per_turn", "warm", false],
    ["paperclip_runner", "warm", "per_turn", true],
    ["paperclip_runner", "inherit", "warm", true],
    ["codex_local", "inherit", "warm", false],
  ])("respects environment precedence and adapter scope (%s, %s, %s)", async (adapterType, runnerLifecycleMode, lifecycleMode, expectedReuse) => {
    const environment = { ...makeEnvironment("sandbox"), config: { provider: "daytona", reuseLease: false, runnerLifecycleMode } };
    mockGetEnvironment.mockResolvedValue(environment);
    const acquireRunLease = vi.fn(async (input) => ({ environment: input.environment, lease: makeLease(), leaseContext: { executionWorkspaceId: null, executionWorkspaceMode: null } }));
    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: makeMockRuntime({ acquireRunLease }) });
    await orchestrator.acquireForRun({
      companyId: "company-1", selectedEnvironmentId: "env-1", localEnvironmentId: "local", adapterType,
      adapterConfig: { lifecycleMode }, issueId: "task-1", heartbeatRunId: "run-1", agentId: "agent-1",
      persistedExecutionWorkspace: null, executionWorkspaceSettings: null,
    });
    expect(acquireRunLease.mock.calls[0][0].environment.config.reuseLease).toBe(expectedReuse);
  });

  // RC-54: a per-turn remote runner sandbox must outlive a controller outage
  // the host still recovers, so acquisition forwards the reconnect grace.
  it.each([
    ["paperclip_runner", "sandbox", REMOTE_RUNNER_RECONNECT_GRACE_MS],
    ["claude_local", "sandbox", undefined],
    ["paperclip_runner", "local", undefined],
  ] as const)("forwards the remote runner reconnect grace for %s on %s", async (adapterType, driver, expected) => {
    const environment = { ...makeEnvironment(driver), config: driver === "sandbox"
      ? { provider: "daytona", reuseLease: false, runnerLifecycleMode: "per_turn" } : {} };
    mockGetEnvironment.mockResolvedValue(environment);
    const acquireRunLease = vi.fn(async (input) => ({ environment: input.environment, lease: makeLease(), leaseContext: { executionWorkspaceId: null, executionWorkspaceMode: null } }));
    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: makeMockRuntime({ acquireRunLease }) });
    await orchestrator.acquireForRun({
      companyId: "company-1", selectedEnvironmentId: "env-1", localEnvironmentId: "local", adapterType,
      adapterConfig: {}, issueId: "task-1", heartbeatRunId: "run-1", agentId: "agent-1",
      persistedExecutionWorkspace: null, executionWorkspaceSettings: null,
    });
    expect(acquireRunLease.mock.calls[0][0].runnerReconnectGraceMs).toBe(expected);
  });
});


describe("admitted native lifecycle recovery", () => {
  it.each([
    ["warm", "per_turn", "per_turn", true],
    ["per_turn", "warm", "warm", false],
  ] as const)("preserves admitted %s over changed agent/environment settings", async (admittedLifecycleMode, lifecycleMode, runnerLifecycleMode, expectedReuse) => {
    const environment = { ...makeEnvironment("sandbox"), config: { provider: "daytona", reuseLease: false, runnerLifecycleMode } };
    mockGetEnvironment.mockResolvedValue(environment);
    const acquireRunLease = vi.fn(async (input) => ({ environment: input.environment, lease: makeLease(), leaseContext: { executionWorkspaceId: null, executionWorkspaceMode: null } }));
    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: makeMockRuntime({ acquireRunLease }) });
    await orchestrator.acquireForRun({
      companyId: "company-1", selectedEnvironmentId: "env-1", localEnvironmentId: "local",
      adapterType: "paperclip_runner", adapterConfig: { lifecycleMode }, admittedLifecycleMode,
      issueId: "task-1", heartbeatRunId: "run-1", agentId: "agent-1",
      persistedExecutionWorkspace: null, executionWorkspaceSettings: null,
    });
    expect(acquireRunLease.mock.calls[0][0].environment.config.reuseLease).toBe(expectedReuse);
    expect(environment.config.reuseLease).toBe(false);
  });
});

describe("live remote runner lease reattachment", () => {
  const input = {
    companyId: "company-1", selectedEnvironmentId: "env-1", localEnvironmentId: "local",
    adapterType: "paperclip_runner", admittedLifecycleMode: "per_turn" as const,
    issueId: "task-1", heartbeatRunId: "run-1", agentId: "agent-1",
    persistedExecutionWorkspace: { id: "ew-1", mode: "shared_workspace" as const },
    executionWorkspaceSettings: null,
    reattachRemoteLease: { leaseId: "lease-1", providerLeaseId: "original-sandbox", remoteCwd: "/remote/workspace" },
  };
  const originalLease = () => makeLease({
    provider: "daytona", providerLeaseId: "original-sandbox", issueId: "task-1", executionWorkspaceId: "ew-1",
    metadata: { agentId: "agent-1", remoteCwd: "/remote/workspace",
      sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "original-sandbox" } },
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEnvironment.mockResolvedValue({ ...makeEnvironment("sandbox"), config: { provider: "daytona", reuseLease: false } });
    mockGetLease.mockResolvedValue(originalLease());
  });
  const sshConfig = { host: "worker.example.test", port: 22, username: "worker", remoteWorkspacePath: "/remote" };
  const sshLease = () => makeLease({
    provider: "ssh", providerLeaseId: "ssh://worker@worker.example.test:22/remote",
    issueId: "task-1", executionWorkspaceId: "ew-1",
    metadata: { agentId: "agent-1", driver: "ssh", ...sshConfig, remoteCwd: "/remote/workspace" },
  });
  it("reattaches the original SSH lease without invoking sandbox lifecycle or allocating another host", async () => {
    const lease = sshLease();
    mockGetEnvironment.mockResolvedValue({ ...makeEnvironment("ssh"), config: sshConfig });
    mockGetLease.mockResolvedValue(lease);
    const runtime = makeMockRuntime();
    const result = await environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun({
      ...input, reattachRemoteLease: { ...input.reattachRemoteLease, providerLeaseId: lease.providerLeaseId! },
    });
    expect(result.lease).toEqual(lease);
    expect(result.sandboxLeaseAcquisition).toBeUndefined();
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
    expect(runtime.resumeRunLease).not.toHaveBeenCalled();
    expect(mockUpdateLeaseMetadata).not.toHaveBeenCalled();
  });
  it.each([
    { host: "replacement.example.test" }, { username: "another-user" }, { port: 2222 }, { remoteWorkspacePath: "/elsewhere" },
  ])("rejects an SSH target changed after the runner started (%j)", async change => {
    const lease = sshLease();
    mockGetEnvironment.mockResolvedValue({ ...makeEnvironment("ssh"), config: { ...sshConfig, ...change } });
    mockGetLease.mockResolvedValue(lease);
    const runtime = makeMockRuntime();
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun({
      ...input, reattachRemoteLease: { ...input.reattachRemoteLease, providerLeaseId: lease.providerLeaseId! },
    })).rejects.toThrow("native_remote_recovery_lease_mismatch: stage=environment_acquire field=target");
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
    expect(runtime.resumeRunLease).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });
  it("readies the original active ephemeral lease without acquiring a replacement", async () => {
    const savedLease = originalLease();
    mockGetLease.mockResolvedValue(savedLease);
    const runtime = makeMockRuntime();
    const result = await environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input);
    expect(mockGetLease).toHaveBeenCalledWith("lease-1");
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
    // RC-54: the reattach resume carries the host reconnect grace, so the
    // provider raises an older sandbox's shorter idle auto-stop.
    expect(runtime.resumeRunLease).toHaveBeenCalledWith({
      environment: result.environment, lease: savedLease, requestedCwd: "/remote/workspace",
      runnerReconnectGraceMs: REMOTE_RUNNER_RECONNECT_GRACE_MS,
    });
    expect(result.lease).toEqual(savedLease);
    expect(result.sandboxLeaseAcquisition).toEqual({ outcome: "resumed", providerLeaseId: "original-sandbox" });
    expect(result.leaseContext.executionWorkspaceId).toBe("ew-1");
    expect(result.environment.config.reuseLease).toBe(false);
  });
  it.each(["created", "replacement", "resumed"] as const)(
    "reports exact-lease reattachment as resumed after historical %s acquisition", async outcome => {
      const savedLease = originalLease();
      savedLease.metadata!.sandboxLeaseAcquisition = {
        outcome, providerLeaseId: "original-sandbox", previousProviderLeaseId: "older-sandbox", reason: "resume_failed",
      };
      const before = structuredClone(savedLease);
      mockGetLease.mockResolvedValue(savedLease);
      const runtime = makeMockRuntime();
      const result = await environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input);
      expect(result.sandboxLeaseAcquisition).toEqual({ outcome: "resumed", providerLeaseId: "original-sandbox" });
      expect(result.lease.id).toBe(savedLease.id);
      expect(result.lease.metadata?.remoteCwd).toBe("/remote/workspace");
      expect(savedLease).toEqual(before);
      expect(runtime.resumeRunLease).toHaveBeenCalledOnce();
      expect(runtime.acquireRunLease).not.toHaveBeenCalled();
      expect(mockUpdateLeaseMetadata).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])("preserves acquisition history when realization persists workspace metadata (remote authority: %s)", async remoteAuthority => {
    const savedLease = originalLease();
    savedLease.metadata!.sandboxLeaseAcquisition = {
      outcome: "replacement", providerLeaseId: "original-sandbox",
      previousProviderLeaseId: "older-sandbox", reason: "resume_failed",
    };
    const history = structuredClone(savedLease.metadata!.sandboxLeaseAcquisition);
    mockGetLease.mockResolvedValue(savedLease);
    mockUpdateLeaseMetadata.mockImplementation(async (_id, metadata) => ({ ...savedLease, metadata }));
    mockBuildWorkspaceRealizationRequest.mockReturnValue({ runtimeOverlay: {} });
    const { resolveEnvironmentExecutionTarget } = await vi.importActual<typeof import("../services/environment-execution-target.js")>("../services/environment-execution-target.js");
    mockResolveEnvironmentExecutionTarget.mockImplementation(resolveEnvironmentExecutionTarget);
    const config = await import("../services/environment-config.js");
    const resolveConfig = vi.spyOn(config, "resolveEnvironmentDriverConfigForRuntime").mockResolvedValue({
      driver: "sandbox", config: { provider: "daytona", reuseLease: false },
    } as never);
    const workspace = makePersistedExecutionWorkspace({ metadata: remoteAuthority ? {
      remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 1, source: { kind: "empty" },
        writerRunId: randomUUID(), dirty: false, snapshotId: null, location: null },
    } : null });
    const prepare = vi.spyOn(remoteWorkspaces, "prepareRemoteWorkspace").mockImplementation(async args => ({
      workspace, lease: args.lease, remoteRoot: "/remote/workspace", reference: {} as never,
    } as never));
    mockGetStoredWorkspace.mockResolvedValue(workspace);
    try {
      const runtime = makeMockRuntime({ supportsSync: () => false });
      const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: runtime });
      const acquisition = await orchestrator.acquireForRun(input);
      const result = await orchestrator.realizeForRun({
        ...makeRealizeInput(), ...acquisition, adapterType: input.adapterType, persistedExecutionWorkspace: workspace,
      });
      expect(mockUpdateLeaseMetadata).toHaveBeenCalled();
      for (const [, metadata] of mockUpdateLeaseMetadata.mock.calls) {
        expect(metadata.sandboxLeaseAcquisition).toEqual(history);
      }
      expect(result.lease.metadata!.sandboxLeaseAcquisition).toEqual(history);
      expect(result.executionTarget).toMatchObject({ kind: "remote", transport: "sandbox",
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "original-sandbox" } });
    } finally {
      prepare.mockRestore();
      resolveConfig.mockRestore();
      mockResolveEnvironmentExecutionTarget.mockReset();
    }
  });
  it("forwards the admitted warm idle window to the recovery resume", async () => {
    const savedLease = originalLease();
    mockGetLease.mockResolvedValue(savedLease);
    const runtime = makeMockRuntime();
    const result = await environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun({
      ...input, admittedLifecycleMode: "warm", adapterConfig: { lifecycleMode: "warm", idleTimeoutMs: 1_800_000 },
    });
    expect(runtime.resumeRunLease).toHaveBeenCalledWith({
      environment: result.environment, lease: savedLease, requestedCwd: "/remote/workspace",
      warmRunnerIdleTimeoutMs: 1_800_000, runnerReconnectGraceMs: REMOTE_RUNNER_RECONNECT_GRACE_MS,
    });
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
  });
  it("does not return the retained sandbox to preparation while its lifecycle resume is pending", async () => {
    let ready = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const savedLease = originalLease();
    const before = structuredClone(savedLease);
    mockGetLease.mockResolvedValue(savedLease);
    const runtime = makeMockRuntime({ resumeRunLease: vi.fn(async () => {
      await gate;
      ready = true;
      return { providerLeaseId: "original-sandbox", metadata: { remoteCwd: "/remote/workspace" } };
    }) });
    const pending = environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input);
    try {
      const state = await Promise.race([
        pending.then(() => "returned"),
        new Promise<string>(resolve => setImmediate(() => resolve("pending"))),
      ]);
      expect(state).toBe("pending");
      expect(ready).toBe(false);
    } finally { release(); }
    const result = await pending;
    expect(result.lease).toEqual(before);
    expect(result.sandboxLeaseAcquisition).toEqual({ outcome: "resumed", providerLeaseId: "original-sandbox" });
    expect(savedLease).toEqual(before);
    expect(ready).toBe(true);
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
    expect(mockUpdateLeaseMetadata).not.toHaveBeenCalled();
  });
  it.each([
    [null, "lease"],
    [{ providerLeaseId: "replacement", metadata: { remoteCwd: "/remote/workspace" } }, "provider_lease_id"],
    [{ providerLeaseId: "original-sandbox", metadata: { expired: true } }, "lease_expired"],
  ] as const)("holds recovery when the retained lease resume cannot confirm its original allocation (%j)", async (receipt, field) => {
    const runtime = makeMockRuntime({ resumeRunLease: vi.fn(async () => receipt) });
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input))
      .rejects.toThrow(new Error(`native_remote_recovery_lease_mismatch: stage=environment_resume field=${field}`));
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
    expect(mockUpdateLeaseMetadata).not.toHaveBeenCalled();
  });
  it.each([undefined, { remoteCwd: "/allocation/root" }])(
    "keeps the recorded workspace when resume returns allocation metadata (%j)", async metadata => {
      const savedLease = originalLease();
      mockGetLease.mockResolvedValue(savedLease);
      const runtime = makeMockRuntime({ resumeRunLease: vi.fn(async () => ({
        providerLeaseId: "original-sandbox", metadata,
      })) });
      const result = await environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input);
      expect(result.lease).toMatchObject({ id: savedLease.id, providerLeaseId: savedLease.providerLeaseId });
      expect(result.lease.metadata?.remoteCwd).toBe("/remote/workspace");
      expect(runtime.resumeRunLease).toHaveBeenCalledOnce();
      expect(runtime.acquireRunLease).not.toHaveBeenCalled();
      expect(mockUpdateLeaseMetadata).not.toHaveBeenCalled();
    },
  );
  it("names a provider-confirmed missing sandbox as a lease mismatch without acquiring a replacement", async () => {
    const runtime = makeMockRuntime({ resumeRunLease: vi.fn(async () => { throw new RetainedSandboxAbsentError(); }) });
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input))
      .rejects.toThrow(new Error("native_remote_recovery_lease_mismatch: stage=environment_resume field=lease_expired"));
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });
  it("preserves a retained sandbox startup failure without acquiring a replacement", async () => {
    const error = new Error("retained sandbox startup timed out");
    const runtime = makeMockRuntime({ resumeRunLease: vi.fn(async () => { throw error; }) });
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input))
      .rejects.toBe(error);
    expect(runtime.resumeRunLease).toHaveBeenCalledOnce();
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });
  it("retries a provider gateway refusal during reattachment and keeps the original allocation", async () => {
    const savedLease = originalLease();
    mockGetLease.mockResolvedValue(savedLease);
    const gateway = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "<html><head><title>502 Bad Gateway</title></head></html>",
      data: environmentResumeErrorData(Object.assign(new Error("gateway"), { statusCode: 502 })) });
    const resumeRunLease = vi.fn()
      .mockRejectedValueOnce(gateway)
      .mockResolvedValueOnce({ providerLeaseId: "original-sandbox", metadata: { remoteCwd: "/remote/workspace" } });
    const runtime = makeMockRuntime({ resumeRunLease });
    const result = await environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input);
    expect(resumeRunLease).toHaveBeenCalledTimes(2);
    expect(result.lease).toMatchObject({ id: savedLease.id, providerLeaseId: "original-sandbox" });
    expect(result.sandboxLeaseAcquisition).toEqual({ outcome: "resumed", providerLeaseId: "original-sandbox" });
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
  });
  it("gives the first reattach resume the provider deadline and bounds every retry by the budget", async () => {
    const gateway = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "web server returned an unknown error",
      data: environmentResumeErrorData(Object.assign(new Error("gateway"), { statusCode: 520 })) });
    const budgetMs = 1_500;
    const timeouts: Array<number | undefined> = [];
    const resumeRunLease = vi.fn(async ({ timeoutMs }: { timeoutMs?: number }) => {
      timeouts.push(timeoutMs);
      await new Promise(resolve => setTimeout(resolve, Math.min(timeoutMs ?? 300, 300)));
      throw gateway;
    });
    const runtime = makeMockRuntime({ resumeRunLease });
    const startedAt = Date.now();
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime, reattachResumeRetryBudgetMs: budgetMs })
      .acquireForRun(input)).rejects.toBe(gateway);
    expect(Date.now() - startedAt).toBeLessThan(300 + budgetMs + 250);
    expect(timeouts[0]).toBeUndefined();
    expect(timeouts.length).toBeGreaterThan(2);
    const retries = timeouts.slice(1) as number[];
    expect(retries.every(timeout => timeout <= budgetMs)).toBe(true);
    expect(retries.every((timeout, index) => index === 0 || timeout < retries[index - 1]!)).toBe(true);
  });
  it("does not repeat a reattach resume that used up the provider's start deadline", async () => {
    const deadline = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: "environmentResumeLease timed out" });
    const resumeRunLease = vi.fn(async () => { throw deadline; });
    const runtime = makeMockRuntime({ resumeRunLease });
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input)).rejects.toBe(deadline);
    expect(resumeRunLease).toHaveBeenCalledOnce();
  });
  it.each([500, 502, 520, 599])("treats a provider HTTP %i refusal during reattachment as transient", async statusCode => {
    const savedLease = originalLease();
    mockGetLease.mockResolvedValue(savedLease);
    const refusal = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "gateway",
      data: environmentResumeErrorData(Object.assign(new Error("gateway"), { statusCode })) });
    const resumeRunLease = vi.fn()
      .mockRejectedValueOnce(refusal)
      .mockResolvedValueOnce({ providerLeaseId: "original-sandbox", metadata: { remoteCwd: "/remote/workspace" } });
    const runtime = makeMockRuntime({ resumeRunLease });
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input))
      .resolves.toMatchObject({ lease: { id: savedLease.id } });
    expect(resumeRunLease).toHaveBeenCalledTimes(2);
  });
  it("retries a failed name lookup while reattaching to a host this run already reached", async () => {
    const savedLease = originalLease();
    mockGetLease.mockResolvedValue(savedLease);
    const lookup = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "getaddrinfo ENOTFOUND app.daytona.io",
      data: environmentResumeErrorData(Object.assign(new Error("dns"), { code: "ENOTFOUND" })) });
    const resumeRunLease = vi.fn()
      .mockRejectedValueOnce(lookup)
      .mockResolvedValueOnce({ providerLeaseId: "original-sandbox", metadata: { remoteCwd: "/remote/workspace" } });
    const runtime = makeMockRuntime({ resumeRunLease });
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input))
      .resolves.toMatchObject({ lease: { id: savedLease.id } });
    expect(resumeRunLease).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["a caller's cancellation", { code: "ABORT_ERR" }],
    ["HTTP 501", { statusCode: 501 }],
  ])("does not retry %s during reattachment", async (_label, fields) => {
    const refusal = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "refused",
      data: environmentResumeErrorData(Object.assign(new Error("refused"), fields)) });
    const resumeRunLease = vi.fn(async () => { throw refusal; });
    const runtime = makeMockRuntime({ resumeRunLease });
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input)).rejects.toBe(refusal);
    expect(resumeRunLease).toHaveBeenCalledOnce();
  });
  it("does not retry a definite provider refusal during reattachment", async () => {
    const refusal = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "conflict",
      data: environmentResumeErrorData(Object.assign(new Error("conflict"), { statusCode: 409 })) });
    const resumeRunLease = vi.fn(async () => { throw refusal; });
    const runtime = makeMockRuntime({ resumeRunLease });
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input)).rejects.toBe(refusal);
    expect(resumeRunLease).toHaveBeenCalledOnce();
  });
  it("stops retrying a gateway refusal once the reattachment budget is spent", async () => {
    const gateway = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "bad gateway",
      data: environmentResumeErrorData(Object.assign(new Error("gateway"), { statusCode: 503 })) });
    const resumeRunLease = vi.fn(async () => { throw gateway; });
    const runtime = makeMockRuntime({ resumeRunLease });
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime, reattachResumeRetryBudgetMs: 1_200 })
      .acquireForRun(input)).rejects.toBe(gateway);
    expect(resumeRunLease.mock.calls.length).toBeGreaterThan(1);
    expect(resumeRunLease.mock.calls.length).toBeLessThan(6);
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
  });
  it.each(["active", "foreign-company", "revoked", "undispatched", "stopped"])("inspects the original plugin task lease (%s)", async state => {
    mockGetEnvironment.mockResolvedValue(makeEnvironment("plugin"));
    const lease = originalLease();
    lease.metadata = { agentId: "agent-1", runnerTaskLease: true,
      runnerTaskDispatched: state !== "undispatched", runnerTaskExecutionStopped: state === "stopped" };
    if (state === "foreign-company") lease.companyId = "foreign";
    if (state === "revoked") lease.status = "released";
    mockGetLease.mockResolvedValue(lease);
    const runtime = makeMockRuntime();
    const acquired = environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun({
      ...input, reattachRemoteLease: { kind: "plugin_task", leaseId: lease.id },
    });
    if (state === "active") await expect(acquired).resolves.toMatchObject({ lease });
    else await expect(acquired).rejects.toThrow(new Error("native_remote_recovery_lease_mismatch: stage=environment_acquire field="
      + (state === "foreign-company" ? "lease_scope" : state === "revoked" ? "lease_status" : "plugin_task")));
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
    expect(runtime.resumeRunLease).not.toHaveBeenCalled();
  });
  it.each([
    [{ companyId: "foreign" }, "lease_scope"], [{ environmentId: "foreign" }, "lease_scope"],
    [{ heartbeatRunId: "another-run" }, "lease_scope"], [{ issueId: "another-task" }, "lease_scope"],
    [{ executionWorkspaceId: "another-workspace" }, "lease_scope"],
    [{ providerLeaseId: "replacement" }, "provider_lease_id"], [{ provider: "another-provider" }, "provider"],
    [{ status: "released" }, "lease_status"], [{ expiresAt: new Date(0) }, "lease_expired"],
    [{ releasedAt: new Date() }, "lease_status"], [{ cleanupStatus: "pending" }, "lease_status"],
    [{ metadata: { agentId: "another-agent", remoteCwd: "/remote/workspace" } }, "lease_scope"],
    [{ metadata: { agentId: "agent-1", remoteCwd: "/other/workspace" } }, "remote_cwd"],
  ] as [Partial<EnvironmentLease>, string][])("fails closed before provider acquisition for a mismatched lease %j", async (override, field) => {
    mockGetLease.mockResolvedValue({ ...originalLease(), ...override });
    const runtime = makeMockRuntime();
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input))
      .rejects.toThrow(new Error(`native_remote_recovery_lease_mismatch: stage=environment_acquire field=${field}`));
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
    expect(runtime.resumeRunLease).not.toHaveBeenCalled();
  });
  it("never replaces a missing original lease", async () => {
    mockGetLease.mockResolvedValue(null);
    const runtime = makeMockRuntime();
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun(input))
      .rejects.toThrow(new Error("native_remote_recovery_lease_mismatch: stage=environment_acquire field=lease"));
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
  });
  it("names a changed adapter type, not the environment driver, for a plugin task reattachment", async () => {
    mockGetEnvironment.mockResolvedValue(makeEnvironment("plugin"));
    const lease = originalLease();
    lease.metadata = { agentId: "agent-1", runnerTaskLease: true, runnerTaskDispatched: true };
    mockGetLease.mockResolvedValue(lease);
    const runtime = makeMockRuntime();
    await expect(environmentRunOrchestrator({} as never, { environmentRuntime: runtime }).acquireForRun({
      ...input, adapterType: "codex_local", reattachRemoteLease: { kind: "plugin_task", leaseId: lease.id },
    })).rejects.toThrow(new Error("native_remote_recovery_lease_mismatch: stage=environment_acquire field=adapter_type"));
    expect(runtime.acquireRunLease).not.toHaveBeenCalled();
  });
});
