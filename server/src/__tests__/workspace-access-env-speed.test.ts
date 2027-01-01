import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  applyPendingMigrations,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { sql } from "drizzle-orm";
import type { Environment, EnvironmentLease, ExecutionWorkspace } from "@paperclipai/shared";
import { createRunPreparationTiming, drainRunPreparationPhases, withRunExecutionTiming } from "../services/execution-preparation-timing.js";
import { assertExecutionWorkspaceRecordAccess, assertTaskWorkspaceExecutionAccess } from "../services/task-workspace-access.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const mockResolveEnvironmentExecutionTarget = vi.hoisted(() => vi.fn());
const mockResolveEnvironmentExecutionTransport = vi.hoisted(() => vi.fn());
const mockAdapterExecutionTargetToRemoteSpec = vi.hoisted(() => vi.fn());
const mockBuildWorkspaceRealizationRequest = vi.hoisted(() => vi.fn());
const mockUpdateLeaseMetadata = vi.hoisted(() => vi.fn());
const mockUpdateExecutionWorkspace = vi.hoisted(() => vi.fn());
const mockGetStoredWorkspace = vi.hoisted(() => vi.fn());
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockGetEnvironment = vi.hoisted(() => vi.fn());
const mockGetLease = vi.hoisted(() => vi.fn());

vi.mock("../services/environment-execution-target.js", () => ({
  resolveEnvironmentExecutionTarget: mockResolveEnvironmentExecutionTarget,
  resolveEnvironmentExecutionTransport: mockResolveEnvironmentExecutionTransport,
}));

vi.mock("@paperclipai/adapter-utils/execution-target", () => ({
  adapterExecutionTargetToRemoteSpec: mockAdapterExecutionTargetToRemoteSpec,
}));

vi.mock("../services/workspace-realization.js", () => ({
  buildWorkspaceRealizationRequest: mockBuildWorkspaceRealizationRequest,
}));

vi.mock("../services/environments.js", () => ({
  assertEnvironmentCompanyBinding: vi.fn(async () => {}),
  toEnvironmentLease: vi.fn((row: unknown) => row),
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

import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import type { EnvironmentRuntimeService } from "../services/environment-runtime.js";
import type { RealizedExecutionWorkspace } from "../services/workspace-runtime.js";

function makePluginEnvironment(companyId: string): Environment {
  const now = new Date();
  return {
    id: randomUUID(),
    companyId,
    name: "Plugin Sandbox",
    description: null,
    driver: "plugin",
    status: "active",
    visibility: "company",
    capabilities: { supportedAdapters: ["paperclip_runner"], supportsIsolation: true, supportsWarmReuse: true },
    config: { pluginKey: "unikraft", driverKey: "unikraft-tasks" },
    secretRefs: {},
    createdByUserId: null,
    createdAt: now,
    updatedAt: now,
  } as unknown as Environment;
}

function makeLease(companyId: string, environmentId: string, runId: string, issueId: string): EnvironmentLease {
  const now = new Date();
  return {
    id: randomUUID(),
    companyId,
    environmentId,
    heartbeatRunId: runId,
    issueId,
    executionWorkspaceId: null,
    status: "active",
    leasePolicy: "reuse_by_environment",
    provider: "plugin",
    providerLeaseId: `task-${randomUUID()}`,
    metadata: { pluginId: "plugin-1", remoteCwd: "/workspace" },
    acquiredAt: now,
    releasedAt: null,
    expiresAt: null,
    cleanupStatus: null,
    createdAt: now,
    updatedAt: now,
  } as unknown as EnvironmentLease;
}

describe("environmentRunOrchestrator deduplication, parallelism, and sub-spans", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapterExecutionTargetToRemoteSpec.mockReturnValue(null);
    mockBuildWorkspaceRealizationRequest.mockReturnValue({
      runtimeOverlay: { provisionCommand: "" },
    });
    mockResolveEnvironmentExecutionTransport.mockResolvedValue({ kind: "sandbox" });
  });

  it("deduplicates supportsTasks, coalesces pre-realize lease metadata, and emits plugin realize sub-spans", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const environment = makePluginEnvironment(companyId);
    const lease = makeLease(companyId, environment.id, runId, issueId);

    mockUpdateLeaseMetadata.mockImplementation(async (_leaseId: string, metadata: Record<string, unknown>) => ({
      ...lease,
      metadata,
    }));
    const actualTargetModule = await vi.importActual<typeof import("../services/environment-execution-target.js")>(
      "../services/environment-execution-target.js",
    );
    mockResolveEnvironmentExecutionTarget.mockImplementation((args) =>
      actualTargetModule.resolveEnvironmentExecutionTarget(args),
    );

    const supportsTasks = vi.fn().mockResolvedValue(true);
    const runtime = {
      supportsTasks,
      executeTaskOperation: vi.fn(),
      realizeWorkspace: vi.fn(),
      execute: vi.fn(),
    } as unknown as EnvironmentRuntimeService;

    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: runtime });
    const freshWorkspace = {
      attemptId: randomUUID(),
      sourceRunId: randomUUID(),
      previousWorkspaceId: null,
      recoverySnapshots: [],
    };
    const persistedExecutionWorkspace = {
      id: randomUUID(),
      companyId,
      mode: "isolated_workspace",
      metadata: {
        workspaceProviderFresh: freshWorkspace,
      },
      config: null,
    } as unknown as ExecutionWorkspace;

    const executionWorkspace = {
      cwd: "/tmp/local",
      providerBinding: {
        pluginId: "plugin-1",
        providerKey: "unikraft",
        workspaceId: "ws-1",
      },
    } as unknown as RealizedExecutionWorkspace;

    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      fakeNow += 100;
      return fakeNow;
    });
    try {
      const timePrep = createRunPreparationTiming(runId);
      await withRunExecutionTiming(runId, () =>
        timePrep("workspace_environment_realize", () =>
          orchestrator.realizeForRun({
            environment,
            lease,
            adapterType: "paperclip_runner",
            companyId,
            issueId,
            heartbeatRunId: runId,
            executionWorkspace,
            effectiveExecutionWorkspaceMode: "isolated_workspace",
            persistedExecutionWorkspace,
          }),
        ),
      );
    } finally {
      nowSpy.mockRestore();
    }
    const phases = drainRunPreparationPhases(runId).map((entry) => entry.name);

    // supportsTasks called once (not twice for providerBinding + pluginTaskWorkspace).
    expect(supportsTasks).toHaveBeenCalledTimes(1);
    // Pre-realize update coalesced workspaceProvider + freshWorkspace into 1 call (down from 2).
    expect(mockUpdateLeaseMetadata).toHaveBeenCalledTimes(1);
    expect(mockUpdateLeaseMetadata.mock.calls[0]?.[1]).toMatchObject({
      workspaceProvider: executionWorkspace.providerBinding,
      freshWorkspace,
    });

    expect(phases).toContain("environment.realize.supports_tasks");
    expect(phases).toContain("environment.realize.lease_metadata_pre");
    expect(phases).toContain("environment.realize.resolve_target");
  });

  it("parallelizes Step 3 lease and execution-workspace persistence on sandbox realize and emits driver/persist sub-spans", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const environment: Environment = {
      ...makePluginEnvironment(companyId),
      driver: "sandbox",
      config: { provider: "daytona" },
    } as unknown as Environment;
    const lease = makeLease(companyId, environment.id, runId, issueId);

    const events: string[] = [];
    let releaseLeaseWrite!: () => void;
    let releaseEwWrite!: () => void;
    const leaseWriteGate = new Promise<void>((resolve) => { releaseLeaseWrite = resolve; });
    const ewWriteGate = new Promise<void>((resolve) => { releaseEwWrite = resolve; });

    mockUpdateLeaseMetadata.mockImplementation(async (_leaseId: string, metadata: Record<string, unknown>) => {
      events.push("persist_lease:start");
      await leaseWriteGate;
      events.push("persist_lease:end");
      return { ...lease, metadata };
    });
    mockUpdateExecutionWorkspace.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      events.push("persist_ew:start");
      await ewWriteGate;
      events.push("persist_ew:end");
      return { id: _id, ...patch };
    });
    mockResolveEnvironmentExecutionTarget.mockResolvedValue({
      kind: "remote",
      transport: "sandbox",
      runner: {},
    });

    const runtime = {
      supportsTasks: vi.fn().mockResolvedValue(false),
      realizeWorkspace: vi.fn().mockResolvedValue({
        cwd: "/workspace",
        metadata: { workspaceRealization: { mode: "in_place", authoritativeRoot: "/workspace" } },
      }),
      execute: vi.fn(),
    } as unknown as EnvironmentRuntimeService;

    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: runtime });
    const persistedExecutionWorkspace = {
      id: randomUUID(),
      companyId,
      mode: "isolated_workspace",
      metadata: {},
      config: null,
    } as unknown as ExecutionWorkspace;

    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      fakeNow += 100;
      return fakeNow;
    });
    let result: Awaited<ReturnType<typeof orchestrator.realizeForRun>>;
    try {
      const timePrep = createRunPreparationTiming(runId);
      const pending = withRunExecutionTiming(runId, () =>
        timePrep("workspace_environment_realize", () =>
          orchestrator.realizeForRun({
            environment,
            lease,
            adapterType: "paperclip_runner",
            companyId,
            issueId,
            heartbeatRunId: runId,
            executionWorkspace: { cwd: "/tmp/local" } as unknown as RealizedExecutionWorkspace,
            effectiveExecutionWorkspaceMode: "isolated_workspace",
            persistedExecutionWorkspace,
          }),
        ),
      );

      await vi.waitFor(() => {
        expect(events).toContain("persist_lease:start");
        expect(events).toContain("persist_ew:start");
      });
      expect(events).toEqual(["persist_lease:start", "persist_ew:start"]);
      releaseLeaseWrite();
      releaseEwWrite();

      result = await pending;
    } finally {
      nowSpy.mockRestore();
    }
    const phases = drainRunPreparationPhases(runId).map((entry) => entry.name);
    expect(result.lease.metadata).toMatchObject({
      workspaceRealization: { mode: "in_place", authoritativeRoot: "/workspace" },
    });
    expect(phases).toContain("environment.realize.driver_realize");
    expect(phases).toContain("environment.realize.persist_metadata");
    expect(phases).toContain("environment.realize.resolve_target");
  });

  it("waits for in-flight updateLeaseMetadata to settle before propagating executionWorkspacesSvc.update failure", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const environment: Environment = {
      ...makePluginEnvironment(companyId),
      driver: "sandbox",
      config: { provider: "daytona" },
    } as unknown as Environment;
    const lease = makeLease(companyId, environment.id, runId, issueId);

    let leaseWriteFinished = false;
    let releaseLeaseWrite!: () => void;
    const leaseWriteGate = new Promise<void>((resolve) => { releaseLeaseWrite = resolve; });

    mockUpdateLeaseMetadata.mockImplementation(async (_leaseId: string, metadata: Record<string, unknown>) => {
      await leaseWriteGate;
      leaseWriteFinished = true;
      return { ...lease, metadata };
    });
    mockUpdateExecutionWorkspace.mockRejectedValue(new Error("ew_update_boom"));

    const runtime = {
      supportsTasks: vi.fn().mockResolvedValue(false),
      realizeWorkspace: vi.fn().mockResolvedValue({
        cwd: "/workspace",
        metadata: { workspaceRealization: { mode: "in_place", authoritativeRoot: "/workspace" } },
      }),
      execute: vi.fn(),
    } as unknown as EnvironmentRuntimeService;

    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: runtime });
    const persistedExecutionWorkspace = {
      id: randomUUID(),
      companyId,
      mode: "isolated_workspace",
      metadata: {},
      config: null,
    } as unknown as ExecutionWorkspace;

    let rejected = false;
    const pending = orchestrator.realizeForRun({
      environment,
      lease,
      adapterType: "paperclip_runner",
      companyId,
      issueId,
      heartbeatRunId: runId,
      executionWorkspace: { cwd: "/tmp/local" } as unknown as RealizedExecutionWorkspace,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
      persistedExecutionWorkspace,
    }).catch((err: unknown) => {
      rejected = true;
      return err;
    });

    // Give the immediate rejection from executionWorkspacesSvc.update time to settle.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(rejected).toBe(false);
    expect(leaseWriteFinished).toBe(false);

    releaseLeaseWrite();
    const error = await pending;
    expect(leaseWriteFinished).toBe(true);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("ew_update_boom");
  });

  it("parallelizes logActivity and resolveTransport in acquireForRun and emits acquire sub-spans", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const agentId = randomUUID();
    const environment: Environment = {
      ...makePluginEnvironment(companyId),
      driver: "sandbox",
      config: { provider: "daytona" },
    } as unknown as Environment;
    const lease = makeLease(companyId, environment.id, runId, issueId);

    mockGetEnvironment.mockResolvedValue(environment);
    const events: string[] = [];
    let releaseActivity!: () => void;
    let releaseTransport!: () => void;
    const activityGate = new Promise<void>((resolve) => { releaseActivity = resolve; });
    const transportGate = new Promise<void>((resolve) => { releaseTransport = resolve; });

    mockLogActivity.mockImplementation(async () => {
      events.push("activity:start");
      await activityGate;
      events.push("activity:end");
    });
    mockResolveEnvironmentExecutionTransport.mockImplementation(async () => {
      events.push("transport:start");
      await transportGate;
      events.push("transport:end");
      return { kind: "sandbox" };
    });

    const runtime = {
      acquireRunLease: vi.fn().mockResolvedValue({
        environment,
        lease,
        leaseContext: { executionWorkspaceId: null },
      }),
    } as unknown as EnvironmentRuntimeService;

    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: runtime });
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      fakeNow += 100;
      return fakeNow;
    });
    try {
      const timePrep = createRunPreparationTiming(runId);

      const pending = withRunExecutionTiming(runId, () =>
        timePrep("workspace_environment_acquire", () =>
          orchestrator.acquireForRun({
            companyId,
            selectedEnvironmentId: environment.id,
            localEnvironmentId: randomUUID(),
            adapterType: "paperclip_runner",
            issueId,
            heartbeatRunId: runId,
            agentId,
            persistedExecutionWorkspace: null,
            executionWorkspaceSettings: null,
          }),
        ),
      );

      await vi.waitFor(() => {
        expect(events).toContain("activity:start");
        expect(events).toContain("transport:start");
      });
      expect(events).toEqual(["activity:start", "transport:start"]);
      releaseActivity();
      releaseTransport();

      await pending;
    } finally {
      nowSpy.mockRestore();
    }
    const phases = drainRunPreparationPhases(runId).map((entry) => entry.name);
    expect(phases).toContain("environment.acquire.resolve_environment");
    expect(phases).toContain("environment.acquire.lease");
    expect(phases).toContain("environment.acquire.activity_log");
    expect(phases).toContain("environment.acquire.resolve_transport");
  });

  it("defers environment.acquire.activity_log when deferActivityLog is true so realizeForRun overlaps it durably", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const agentId = randomUUID();
    const environment = makePluginEnvironment(companyId);
    const lease = makeLease(companyId, environment.id, runId, issueId);

    mockGetEnvironment.mockResolvedValue(environment);
    let activityArrived = false;
    let realizeArrived = false;
    let releaseBoth!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    let activityCompleted = false;

    mockLogActivity.mockImplementation(async () => {
      activityArrived = true;
      if (activityArrived && realizeArrived) releaseBoth();
      await bothArrived;
      activityCompleted = true;
    });
    mockUpdateLeaseMetadata.mockImplementation(async (_leaseId: string, metadata: Record<string, unknown>) => {
      realizeArrived = true;
      if (activityArrived && realizeArrived) releaseBoth();
      await bothArrived;
      return { ...lease, metadata };
    });
    const actualTargetModule = await vi.importActual<typeof import("../services/environment-execution-target.js")>(
      "../services/environment-execution-target.js",
    );
    mockResolveEnvironmentExecutionTarget.mockImplementation((args) =>
      actualTargetModule.resolveEnvironmentExecutionTarget(args),
    );

    const runtime = {
      acquireRunLease: vi.fn().mockResolvedValue({
        environment,
        lease,
        leaseContext: { executionWorkspaceId: null },
      }),
      supportsTasks: vi.fn().mockResolvedValue(true),
      realizeWorkspace: vi.fn(),
      execute: vi.fn(),
    } as unknown as EnvironmentRuntimeService;

    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: runtime });
    const acquisition = await orchestrator.acquireForRun({
      companyId,
      selectedEnvironmentId: environment.id,
      localEnvironmentId: randomUUID(),
      adapterType: "paperclip_runner",
      issueId,
      heartbeatRunId: runId,
      agentId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
      deferActivityLog: true,
    });

    // acquireForRun returned while activity_log is still in flight.
    expect(acquisition.activityLogPromise).toBeDefined();
    expect(activityArrived).toBe(true);
    expect(activityCompleted).toBe(false);

    // Starting realizeForRun satisfies the barrier proving overlap.
    const freshWorkspace = {
      attemptId: randomUUID(),
      sourceRunId: randomUUID(),
      previousWorkspaceId: null,
      recoverySnapshots: [],
    };
    const realized = await orchestrator.realizeForRun({
      environment: acquisition.environment,
      lease: acquisition.lease,
      adapterType: "paperclip_runner",
      companyId,
      issueId,
      heartbeatRunId: runId,
      executionWorkspace: {
        cwd: "/tmp/workspace",
        source: "project_primary",
        projectId: randomUUID(),
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
        workspaceHints: [],
        mode: "shared_workspace",
        strategyType: "project_primary",
        created: false,
      } as unknown as RealizedExecutionWorkspace,
      effectiveExecutionWorkspaceMode: "shared_workspace",
      persistedExecutionWorkspace: {
        id: randomUUID(),
        mode: "shared_workspace",
        metadata: { workspaceProviderFresh: freshWorkspace },
      } as unknown as ExecutionWorkspace,
    });
    await acquisition.activityLogPromise;

    expect(activityCompleted).toBe(true);
    expect(realized.lease.metadata?.freshWorkspace).toEqual(freshWorkspace);

    // Failure safety: if resolveTransport fails while deferActivityLog is true,
    // acquireForRun still waits for the in-flight activity_log to settle before throwing.
    const sandboxEnv = { ...environment, driver: "sandbox", config: { provider: "daytona" } } as unknown as Environment;
    mockGetEnvironment.mockResolvedValue(sandboxEnv);
    let releaseFailingActivity!: () => void;
    let failingActivitySettled = false;
    mockLogActivity.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFailingActivity = () => {
            failingActivitySettled = true;
            resolve();
          };
        }),
    );
    mockResolveEnvironmentExecutionTransport.mockRejectedValueOnce(new Error("transport boom"));
    let acquireSettled = false;
    const failingAcquire = orchestrator
      .acquireForRun({
        companyId,
        selectedEnvironmentId: sandboxEnv.id,
        localEnvironmentId: randomUUID(),
        adapterType: "paperclip_runner",
        issueId,
        heartbeatRunId: runId,
        agentId,
        persistedExecutionWorkspace: null,
        executionWorkspaceSettings: null,
        deferActivityLog: true,
      })
      .then(
        () => ({ ok: true as const, error: null }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      .finally(() => {
        acquireSettled = true;
      });
    await vi.waitFor(() => expect(releaseFailingActivity).toBeTypeOf("function"));
    await Promise.resolve();
    expect(acquireSettled).toBe(false);
    releaseFailingActivity();
    const outcome = await failingAcquire;
    expect(failingActivitySettled).toBe(true);
    expect(outcome.ok).toBe(false);
  });

  it("skips redundant environment.realize.lease_metadata_pre when lease metadata already matches", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const environment = makePluginEnvironment(companyId);
    const providerBinding = {
      pluginId: "plugin-1",
      providerKey: "unikraft",
      workspaceId: "ws-1",
      handle: { region: "iad", volumeId: "vol-1" },
    };
    const freshWorkspace = {
      attemptId: randomUUID(),
      sourceRunId: randomUUID(),
      previousWorkspaceId: null,
      recoverySnapshots: [],
    };
    // Pre-populate lease metadata with identical values in a different key order.
    const lease = {
      ...makeLease(companyId, environment.id, runId, issueId),
      metadata: {
        pluginId: "plugin-1",
        remoteCwd: "/workspace",
        workspaceProvider: {
          handle: { volumeId: "vol-1", region: "iad" },
          workspaceId: "ws-1",
          providerKey: "unikraft",
          pluginId: "plugin-1",
        },
        freshWorkspace: {
          recoverySnapshots: [],
          previousWorkspaceId: null,
          sourceRunId: freshWorkspace.sourceRunId,
          attemptId: freshWorkspace.attemptId,
        },
      },
    } as unknown as EnvironmentLease;

    const actualTargetModule = await vi.importActual<typeof import("../services/environment-execution-target.js")>(
      "../services/environment-execution-target.js",
    );
    mockResolveEnvironmentExecutionTarget.mockImplementation((args) =>
      actualTargetModule.resolveEnvironmentExecutionTarget(args),
    );
    const runtime = {
      supportsTasks: vi.fn().mockResolvedValue(true),
      realizeWorkspace: vi.fn(),
      execute: vi.fn(),
    } as unknown as EnvironmentRuntimeService;
    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: runtime });

    const timePrep = createRunPreparationTiming(runId);
    const realized = await withRunExecutionTiming(runId, () =>
      timePrep("workspace_environment_realize", () =>
        orchestrator.realizeForRun({
          environment,
          lease,
          adapterType: "paperclip_runner",
          companyId,
          issueId,
          heartbeatRunId: runId,
          executionWorkspace: {
            cwd: "/tmp/workspace",
            source: "project_primary",
            projectId: randomUUID(),
            workspaceId: null,
            repoUrl: null,
            repoRef: null,
            workspaceHints: [],
            mode: "shared_workspace",
            strategyType: "project_primary",
            created: false,
            providerBinding,
          } as unknown as RealizedExecutionWorkspace,
          effectiveExecutionWorkspaceMode: "shared_workspace",
          persistedExecutionWorkspace: {
            id: randomUUID(),
            mode: "shared_workspace",
            metadata: { workspaceProviderFresh: freshWorkspace },
          } as unknown as ExecutionWorkspace,
        }),
      ),
    );

    expect(mockUpdateLeaseMetadata).not.toHaveBeenCalled();
    expect(realized.executionTarget?.kind).toBe("remote");
    const phases = drainRunPreparationPhases(runId).map((entry) => entry.name);
    expect(phases).not.toContain("environment.realize.lease_metadata_pre");
  });

  it("checks supportsTasks before writing freshWorkspace metadata on plugin runner leases", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const environment = makePluginEnvironment(companyId);
    const lease = makeLease(companyId, environment.id, runId, issueId);
    const runtime = {
      supportsTasks: vi.fn().mockResolvedValue(false),
      realizeWorkspace: vi.fn(),
      execute: vi.fn(),
    } as unknown as EnvironmentRuntimeService;
    const orchestrator = environmentRunOrchestrator({} as never, { environmentRuntime: runtime });

    await expect(
      orchestrator.realizeForRun({
        environment,
        lease,
        adapterType: "paperclip_runner",
        companyId,
        issueId,
        heartbeatRunId: runId,
        executionWorkspace: {
          cwd: "/tmp/workspace",
          source: "project_primary",
          projectId: randomUUID(),
          workspaceId: null,
          repoUrl: null,
          repoRef: null,
          workspaceHints: [],
          mode: "shared_workspace",
          strategyType: "project_primary",
          created: false,
        } as unknown as RealizedExecutionWorkspace,
        effectiveExecutionWorkspaceMode: "shared_workspace",
        persistedExecutionWorkspace: {
          id: randomUUID(),
          mode: "shared_workspace",
          metadata: {
            workspaceProviderFresh: {
              attemptId: randomUUID(),
              sourceRunId: randomUUID(),
              previousWorkspaceId: null,
              recoverySnapshots: [],
            },
          },
        } as unknown as ExecutionWorkspace,
      }),
    ).rejects.toThrow("Plugin environment does not provide native Runner task execution");
    expect(mockUpdateLeaseMetadata).not.toHaveBeenCalled();
  });
});

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_WORKSPACE_ACCESS_SPEED_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("task-workspace-access batching, query count, and auth invariants", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const createdCompanyIds: string[] = [];

  async function cleanupCompanyData(companyId: string) {
    await db.execute(sql`DELETE FROM heartbeat_runs WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM issues WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM execution_workspaces WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM project_workspaces WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM projects WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM company_memberships WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM agents WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM companies WHERE id = ${companyId}::uuid`);
  }

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("ws-access-speed-");
    db = createDb(database.connectionString, { maxConnections: 6 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    try {
      for (const companyId of createdCompanyIds) {
        await cleanupCompanyData(companyId).catch(() => {});
      }
    } finally {
      await db?.$client.end();
      await database?.cleanup();
    }
  });

  it("batches issue:read and project:read authorization without duplicating agent/run/membership lookups and preserves auth boundaries", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    createdCompanyIds.push(companyId, otherCompanyId);

    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Access Speed Co", issuePrefix: `AS${companyId.slice(0, 5).toUpperCase()}` },
      { id: otherCompanyId, name: "Other Co", issuePrefix: `OC${otherCompanyId.slice(0, 5).toUpperCase()}` },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Workspace Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    const boardUserId = randomUUID();
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "agent",
        principalId: agentId,
        membershipRole: "member",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: boardUserId,
        membershipRole: "member",
        status: "active",
      },
    ]);
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Shared Repo Project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary Repo",
      cwd: "/tmp/primary-repo",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared Execution WS",
      status: "active",
      cwd: "/tmp/primary-repo",
      providerType: "local_fs",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId,
      title: "Authorized Workspace Task",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "running",
      contextSnapshot: { issueId },
    });

    const actor = {
      type: "agent" as const,
      agentId,
      companyId,
      runId,
      source: "agent_jwt" as const,
    };

    const boardActor = {
      type: "board" as const,
      userId: boardUserId,
      source: "session" as const,
      isInstanceAdmin: false,
      companyIds: [companyId],
    };

    const { result, queries } = await captureClientQueries(db, () =>
      assertTaskWorkspaceExecutionAccess(db, boardActor, companyId, {
        issueId,
        workspaceId: executionWorkspaceId,
        projectWorkspaceId,
      }),
    );

    expect(result.task.id).toBe(issueId);
    expect(result.workspace?.id).toBe(executionWorkspaceId);
    expect(result.source?.id).toBe(projectWorkspaceId);

    // Batched decideReads shares the actor/membership memo across issue:read and project:read:
    // board user actor MUST query company_memberships once and reuse it across both resources.
    const membershipQueries = queries.filter((q) => q.query.includes('"company_memberships"'));
    expect(membershipQueries.length).toBe(1);

    // Also verify agent actor execution access and assertExecutionWorkspaceRecordAccess succeed.
    await expect(
      assertTaskWorkspaceExecutionAccess(db, actor, companyId, {
        issueId,
        workspaceId: executionWorkspaceId,
        projectWorkspaceId,
      }),
    ).resolves.toMatchObject({ task: { id: issueId }, workspace: { id: executionWorkspaceId } });

    await expect(
      assertExecutionWorkspaceRecordAccess(db, boardActor, companyId, executionWorkspaceId),
    ).resolves.toBeUndefined();

    // Auth & company-scoping boundaries remain strictly enforced:
    await expect(
      assertTaskWorkspaceExecutionAccess(
        db,
        { ...actor, companyId: otherCompanyId },
        companyId,
        { issueId, workspaceId: executionWorkspaceId },
      ),
    ).rejects.toThrow("Task workspace belongs to another company");

    await expect(
      assertTaskWorkspaceExecutionAccess(
        db,
        { ...actor, runId: randomUUID() },
        companyId,
        { issueId, workspaceId: executionWorkspaceId },
      ),
    ).rejects.toThrow("Task workspace run identity is unavailable");

    // Non-UUID workspaceId / projectWorkspaceId must still reject with 403 binding errors (not PG 22P02).
    await expect(
      assertTaskWorkspaceExecutionAccess(
        db,
        actor,
        companyId,
        { issueId, workspaceId: "not-a-uuid" },
      ),
    ).rejects.toThrow("Task workspace binding is unavailable");

    await expect(
      assertTaskWorkspaceExecutionAccess(
        db,
        actor,
        companyId,
        { issueId, projectWorkspaceId: "not-a-uuid" },
      ),
    ).rejects.toThrow("Task workspace source binding is unavailable");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
