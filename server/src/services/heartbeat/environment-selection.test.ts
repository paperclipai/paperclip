import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { Environment, ExecutionWorkspace, InstanceSettings } from "@paperclipai/shared";
import { ManagedSandboxUnavailableError } from "../execution-workspace-policy.js";
import { buildNativeExecutionInput } from "../native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../native-runtime/runtime-context.test-fixture.js";
import { ConfigurationIncompleteFailure } from "./run-preparation.js";
import { assertTaskWorkspaceExecutionAccess } from "../task-workspace-access.js";
import {
  selectHeartbeatEnvironment,
  type HeartbeatEnvironmentSelectionInput,
} from "./environment-selection.js";

vi.mock("../task-workspace-access.js", () => ({
  assertTaskWorkspaceExecutionAccess: vi.fn(async () => {}),
  assertTaskWorkspaceSourceProjectAccess: vi.fn(async () => {}),
}));

function makeEnvironment(overrides: Partial<Environment> & { id: string; driver: Environment["driver"] }): Environment {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    name: overrides.id,
    description: null,
    status: "active",
    config: {},
    envVars: {},
    metadata: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Environment;
}

function makeInstanceSettings(overrides?: {
  defaultEnvironmentId?: string | null;
  executionMode?: InstanceSettings["general"]["executionMode"];
  enableManagedSandboxOnly?: boolean;
}): InstanceSettings {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "settings-1",
    defaultEnvironmentId: overrides?.defaultEnvironmentId ?? null,
    general: {
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
      backupRetention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 3 },
      executionMode: overrides?.executionMode ?? "any",
    },
    experimental: {
      enableIsolatedWorkspaces: true,
      enableManagedSandboxOnly: overrides?.enableManagedSandboxOnly ?? false,
    },
    createdAt: now,
    updatedAt: now,
  } as InstanceSettings;
}

function makeExecutionWorkspace(id: string, companyId: string): ExecutionWorkspace {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id,
    companyId,
    projectId: null,
    projectWorkspaceId: null,
    sourceIssueId: null,
    mode: "isolated_workspace",
    strategyType: "project_primary",
    name: "Workspace",
    status: "active",
    cwd: `/workspaces/${id}`,
    repoUrl: null,
    baseRef: null,
    branchName: null,
    providerType: "adapter_managed",
    providerRef: null,
    derivedFromExecutionWorkspaceId: null,
    lastUsedAt: now,
    openedAt: now,
    closedAt: null,
    cleanupEligibleAt: null,
    cleanupReason: null,
    config: null,
    metadata: null,
    createdAt: now,
    updatedAt: now,
  } as ExecutionWorkspace;
}

function makeFakeDb(): Db {
  const selectChain = {
    from: () => ({
      where: () => ({
        limit: async () => [],
        then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
      }),
    }),
  };
  return {
    select: () => selectChain,
  } as unknown as Db;
}

function makeBaseInput(overrides?: {
  run?: Partial<HeartbeatEnvironmentSelectionInput["run"]>;
  agent?: Partial<HeartbeatEnvironmentSelectionInput["agent"]>;
  task?: Partial<HeartbeatEnvironmentSelectionInput["task"]>;
  policy?: Partial<HeartbeatEnvironmentSelectionInput["policy"]>;
  services?: Partial<HeartbeatEnvironmentSelectionInput["services"]>;
}): HeartbeatEnvironmentSelectionInput {
  const companyId = "company-1";
  const agentId = "agent-1";
  const issueId = "issue-1";
  const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
  const sandboxEnv = makeEnvironment({ id: "env-sandbox", driver: "sandbox" });
  const settings = makeInstanceSettings({ enableManagedSandboxOnly: true });

  return {
    run: {
      id: "run-1",
      runtimeMode: "native",
      runnerProfileJson: null,
      scheduledRetryReason: null,
      scheduledRetryAttempt: 0,
      contextSnapshot: {},
      ...overrides?.run,
    },
    agent: {
      id: agentId,
      companyId,
      adapterType: "paperclip_runner",
      adapterConfig: {},
      defaultEnvironmentId: sandboxEnv.id,
      ...overrides?.agent,
    },
    task: {
      freshWorkspace: null,
      issueRef: {
        id: issueId,
        projectWorkspaceId: null,
        executionWorkspaceId: "ws-1",
        executionWorkspacePreference: "reuse_existing",
      },
      issueContext: {
        assigneeAgentId: agentId,
        executionWorkspaceSettings: null,
      },
      issueId,
      context: {},
      executionProjectId: null,
      workspaceProjectContext: null,
      boundSourceWorkspace: null,
      hasSelectedWorkspaceSource: false,
      taskWorkspaceIntent: null,
      responsibleUserId: "user-1",
      ...overrides?.task,
    },
    policy: {
      trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
      requestedExecutionWorkspaceMode: "isolated_workspace",
      isolatedWorkspacesEnabled: true,
      projectExecutionWorkspacePolicy: null,
      issueExecutionWorkspaceSettings: null,
      ...overrides?.policy,
    },
    config: {
      config: {},
      sourceWorkspaceConfig: {},
      issueAssigneeOverrides: null,
    },
    services: {
      executionWorkspacesSvc: {
        getStoredById: vi.fn(async (_companyId: string, id: string) => makeExecutionWorkspace(id, companyId)),
        validateStoredSelectionForRun: vi.fn(async () => ({}) as never),
        reopenClosedIsolatedExecutionWorkspaceForIssue: vi.fn(async () => ({ ok: true, reopened: false, generation: 1 }) as never),
        clearReopenPendingConsumptionForUnconsumedReopen: vi.fn(async () => undefined as never),
      },
      environmentsSvc: {
        ensureLocalEnvironment: vi.fn(async () => localEnv),
        findManagedSandboxEnvironment: vi.fn(async () => sandboxEnv),
        findKubernetesEnvironment: vi.fn(async () => null),
        ensureKubernetesEnvironment: vi.fn(async () => sandboxEnv),
        getById: vi.fn(async (id: string) => (id === sandboxEnv.id ? sandboxEnv : id === localEnv.id ? localEnv : null)),
        getLeaseById: vi.fn(async () => null),
      },
      instanceSettings: {
        get: vi.fn(async () => settings),
        getExperimental: vi.fn(async () => settings.experimental as never),
      },
      findSharedWorkspaceHolder: vi.fn(async () => null),
      findExecutionWorkspaceHolder: vi.fn(async () => null),
      ...overrides?.services,
    },
  };
}

function createBarrier(expectedCount: number) {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    wait: async <T>(fn: () => T): Promise<T> => {
      arrived += 1;
      if (arrived === expectedCount) release();
      await gate;
      return fn();
    },
    arrived: () => arrived,
  };
}

describe("selectHeartbeatEnvironment", () => {
  it("overlaps Wave 1 reads concurrently and skips redundant settings, managed-sandbox, and getById queries", async () => {
    const db = makeFakeDb();
    const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
    const sandboxEnv = makeEnvironment({ id: "env-sandbox", driver: "sandbox" });
    const settings = makeInstanceSettings({ enableManagedSandboxOnly: true });

    const barrier = createBarrier(4);
    const getStoredById = vi.fn((_companyId: string, id: string) =>
      barrier.wait(() => makeExecutionWorkspace(id, "company-1")),
    );
    const ensureLocalEnvironment = vi.fn(() => barrier.wait(() => localEnv));
    const getSettings = vi.fn(() => barrier.wait(() => settings));
    const getExperimental = vi.fn(async () => settings.experimental as never);
    const findManagedSandboxEnvironment = vi.fn(async () => sandboxEnv);
    const getById = vi.fn((id: string) => barrier.wait(() => (id === sandboxEnv.id ? sandboxEnv : null)));

    const input = makeBaseInput({
      services: {
        executionWorkspacesSvc: {
          getStoredById,
          validateStoredSelectionForRun: vi.fn(async () => ({}) as never),
          reopenClosedIsolatedExecutionWorkspaceForIssue: vi.fn(async () => ({ ok: true, reopened: false, generation: 1 }) as never),
          clearReopenPendingConsumptionForUnconsumedReopen: vi.fn(async () => undefined as never),
        },
        environmentsSvc: {
          ensureLocalEnvironment,
          findManagedSandboxEnvironment,
          findKubernetesEnvironment: vi.fn(async () => null),
          ensureKubernetesEnvironment: vi.fn(async () => sandboxEnv),
          getById,
          getLeaseById: vi.fn(async () => null),
        },
        instanceSettings: {
          get: getSettings,
          getExperimental,
        },
      },
    });

    const result = await selectHeartbeatEnvironment(db, input);

    expect(barrier.arrived()).toBe(4);
    expect(getStoredById).toHaveBeenCalledTimes(1);
    expect(ensureLocalEnvironment).toHaveBeenCalledTimes(1);
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(getExperimental).toHaveBeenCalledTimes(0);
    expect(findManagedSandboxEnvironment).toHaveBeenCalledTimes(0);
    expect(getById).toHaveBeenCalledTimes(1);
    expect(result.selectedEnvironmentId).toBe(sandboxEnv.id);
    expect(result.selectedEnvironmentForConfig).toBe(sandboxEnv);
    expect(result.executionPolicy.managedSandboxOnly).toBe(true);
  });

  it("redirects local selection to managed sandbox without duplicate getById and fails closed when unavailable", async () => {
    const db = makeFakeDb();
    const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
    const managedSandbox = makeEnvironment({ id: "env-managed-sandbox", driver: "sandbox" });
    const settings = makeInstanceSettings({ enableManagedSandboxOnly: true, defaultEnvironmentId: null });

    const getById = vi.fn(async () => null);
    const getExperimental = vi.fn(async () => settings.experimental as never);
    const findManagedSandboxEnvironment = vi.fn(async () => managedSandbox);

    const redirected = await selectHeartbeatEnvironment(
      db,
      makeBaseInput({
        agent: { defaultEnvironmentId: null },
        task: { issueRef: { id: "issue-1", projectWorkspaceId: null, executionWorkspaceId: null, executionWorkspacePreference: null } },
        services: {
          environmentsSvc: {
            ensureLocalEnvironment: vi.fn(async () => localEnv),
            findManagedSandboxEnvironment,
            findKubernetesEnvironment: vi.fn(async () => null),
            ensureKubernetesEnvironment: vi.fn(async () => managedSandbox),
            getById,
            getLeaseById: vi.fn(async () => null),
          },
          instanceSettings: {
            get: vi.fn(async () => settings),
            getExperimental,
          },
        },
      }),
    );

    expect(findManagedSandboxEnvironment).toHaveBeenCalledTimes(1);
    expect(getExperimental).toHaveBeenCalledTimes(0);
    expect(getById).toHaveBeenCalledTimes(0);
    expect(redirected.selectedEnvironmentId).toBe(managedSandbox.id);
    expect(redirected.selectedEnvironmentForConfig).toBe(managedSandbox);
    expect(redirected.environmentResolution).toEqual({ environmentId: managedSandbox.id, source: "managed" });

    await expect(
      selectHeartbeatEnvironment(
        db,
        makeBaseInput({
          agent: { defaultEnvironmentId: null },
          task: { issueRef: { id: "issue-1", projectWorkspaceId: null, executionWorkspaceId: null, executionWorkspacePreference: null } },
          services: {
            environmentsSvc: {
              ensureLocalEnvironment: vi.fn(async () => localEnv),
              findManagedSandboxEnvironment: vi.fn(async () => null),
              findKubernetesEnvironment: vi.fn(async () => null),
              ensureKubernetesEnvironment: vi.fn(async () => managedSandbox),
              getById: vi.fn(async () => null),
              getLeaseById: vi.fn(async () => null),
            },
            instanceSettings: {
              get: vi.fn(async () => settings),
              getExperimental,
            },
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ManagedSandboxUnavailableError);
  });

  it("falls back to managed sandbox when instance default environment is archived under managed-sandbox-only", async () => {
    const db = makeFakeDb();
    const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
    const managedSandbox = makeEnvironment({ id: "env-managed-sandbox", driver: "sandbox" });
    const archivedDefault = makeEnvironment({ id: "env-archived-ssh", driver: "ssh", status: "archived" });
    const settings = makeInstanceSettings({ enableManagedSandboxOnly: true, defaultEnvironmentId: archivedDefault.id });

    const getById = vi.fn(async (id: string) => (id === archivedDefault.id ? archivedDefault : null));
    const findManagedSandboxEnvironment = vi.fn(async () => managedSandbox);

    const result = await selectHeartbeatEnvironment(
      db,
      makeBaseInput({
        agent: { defaultEnvironmentId: null },
        task: { issueRef: { id: "issue-1", projectWorkspaceId: null, executionWorkspaceId: null, executionWorkspacePreference: null } },
        services: {
          environmentsSvc: {
            ensureLocalEnvironment: vi.fn(async () => localEnv),
            findManagedSandboxEnvironment,
            findKubernetesEnvironment: vi.fn(async () => null),
            ensureKubernetesEnvironment: vi.fn(async () => managedSandbox),
            getById,
            getLeaseById: vi.fn(async () => null),
          },
          instanceSettings: {
            get: vi.fn(async () => settings),
            getExperimental: vi.fn(async () => settings.experimental as never),
          },
        },
      }),
    );

    expect(result.selectedEnvironmentId).toBe(managedSandbox.id);
    expect(result.selectedEnvironmentForConfig).toBe(managedSandbox);
    expect(findManagedSandboxEnvironment).toHaveBeenCalledTimes(1);

    await expect(
      selectHeartbeatEnvironment(
        db,
        makeBaseInput({
          agent: { defaultEnvironmentId: null },
          task: { issueRef: { id: "issue-1", projectWorkspaceId: null, executionWorkspaceId: null, executionWorkspacePreference: null } },
          services: {
            environmentsSvc: {
              ensureLocalEnvironment: vi.fn(async () => localEnv),
              findManagedSandboxEnvironment: vi.fn(async () => null),
              findKubernetesEnvironment: vi.fn(async () => null),
              ensureKubernetesEnvironment: vi.fn(async () => managedSandbox),
              getById,
              getLeaseById: vi.fn(async () => null),
            },
            instanceSettings: {
              get: vi.fn(async () => settings),
              getExperimental: vi.fn(async () => settings.experimental as never),
            },
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ManagedSandboxUnavailableError);
  });

  it("keeps outbound-only adapters on local under managed-sandbox-only with no sandbox available, while a process adapter is refused", async () => {
    const db = makeFakeDb();
    const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
    const settings = makeInstanceSettings({ enableManagedSandboxOnly: true, defaultEnvironmentId: null });

    const outboundOnlyTypes = ["http", "openclaw_gateway", "hermes_gateway", "cursor_cloud", "headless"];
    for (const adapterType of outboundOnlyTypes) {
      const findManagedSandboxEnvironment = vi.fn(async () => null);
      const result = await selectHeartbeatEnvironment(
        db,
        makeBaseInput({
          agent: { adapterType, defaultEnvironmentId: null },
          task: { issueRef: { id: "issue-1", projectWorkspaceId: null, executionWorkspaceId: null, executionWorkspacePreference: null } },
          services: {
            environmentsSvc: {
              ensureLocalEnvironment: vi.fn(async () => localEnv),
              findManagedSandboxEnvironment,
              findKubernetesEnvironment: vi.fn(async () => null),
              ensureKubernetesEnvironment: vi.fn(async () => localEnv),
              getById: vi.fn(async (id: string) => (id === localEnv.id ? localEnv : null)),
              getLeaseById: vi.fn(async () => null),
            },
            instanceSettings: {
              get: vi.fn(async () => settings),
              getExperimental: vi.fn(async () => settings.experimental as never),
            },
          },
        }),
      );
      expect(result.selectedEnvironmentId, `${adapterType} must stay on local`).toBe(localEnv.id);
      expect(findManagedSandboxEnvironment, `${adapterType} must not require a managed sandbox`).toHaveBeenCalledTimes(0);
    }

    await expect(
      selectHeartbeatEnvironment(
        db,
        makeBaseInput({
          agent: { adapterType: "process", defaultEnvironmentId: null },
          task: { issueRef: { id: "issue-1", projectWorkspaceId: null, executionWorkspaceId: null, executionWorkspacePreference: null } },
          services: {
            environmentsSvc: {
              ensureLocalEnvironment: vi.fn(async () => localEnv),
              findManagedSandboxEnvironment: vi.fn(async () => null),
              findKubernetesEnvironment: vi.fn(async () => null),
              ensureKubernetesEnvironment: vi.fn(async () => localEnv),
              getById: vi.fn(async () => null),
              getLeaseById: vi.fn(async () => null),
            },
            instanceSettings: {
              get: vi.fn(async () => settings),
              getExperimental: vi.fn(async () => settings.experimental as never),
            },
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ManagedSandboxUnavailableError);
  });

  it("reuses forced kubernetes environment directly without a duplicate getById and ignores speculative candidate failure", async () => {
    const db = makeFakeDb();
    const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
    const k8sEnv = makeEnvironment({ id: "env-k8s", driver: "sandbox" });
    const settings = makeInstanceSettings({ executionMode: "kubernetes", enableManagedSandboxOnly: true });

    const getById = vi.fn(async () => {
      throw new Error("transient lookup error on overridden candidate");
    });
    const findKubernetesEnvironment = vi.fn(async () => k8sEnv);

    const result = await selectHeartbeatEnvironment(
      db,
      makeBaseInput({
        agent: { defaultEnvironmentId: "env-other" },
        task: { issueRef: { id: "issue-1", projectWorkspaceId: null, executionWorkspaceId: null, executionWorkspacePreference: null } },
        services: {
          environmentsSvc: {
            ensureLocalEnvironment: vi.fn(async () => localEnv),
            findManagedSandboxEnvironment: vi.fn(async () => null),
            findKubernetesEnvironment,
            ensureKubernetesEnvironment: vi.fn(async () => k8sEnv),
            getById,
            getLeaseById: vi.fn(async () => null),
          },
          instanceSettings: {
            get: vi.fn(async () => settings),
            getExperimental: vi.fn(async () => settings.experimental as never),
          },
        },
      }),
    );

    expect(findKubernetesEnvironment).toHaveBeenCalledTimes(1);
    expect(getById).toHaveBeenCalledTimes(1);
    expect(result.selectedEnvironmentId).toBe(k8sEnv.id);
    expect(result.selectedEnvironmentForConfig).toBe(k8sEnv);
  });

  it("overlaps admitted recovery lease lookup in Wave 1 and fails closed on binding mismatch", async () => {
    const db = makeFakeDb();
    const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
    const settings = makeInstanceSettings({ enableManagedSandboxOnly: false });
    const nativeExecutionInput = buildNativeExecutionInput({
      companyId: "company-1",
      runId: "run-1",
      issue: { id: "issue-1", identifier: "TEST-1", title: "Recovery", description: null, workMode: "standard" },
      taskPrompt: "Resume turn",
      agentId: "agent-1",
      workspace: { id: "ws-1", cwd: "/tmp/ws", repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: "session-1",
      provider: "codex",
      completionContract: {
        id: "70000000-0000-4000-8000-000000000007",
        sha256: `sha256:${"a".repeat(64)}`,
        schemaVersion: "paperclip.run-result.v1",
        contract: {
          revision: "v1",
          objective: "Resume",
          criteria: [{ id: "done", requirement: "Done" }],
        },
      },
      runtimeContext: nativeRuntimeContextFixture(),
    });

    const barrier = createBarrier(4);
    const findManagedSandboxEnvironment = vi.fn(async () => null);
    await expect(
      selectHeartbeatEnvironment(
        db,
        makeBaseInput({
          run: {
            runnerProfileJson: { nativeExecutionInput },
            contextSnapshot: {
              paperclipEnvironment: { id: "env-sandbox", leaseId: "lease-1" },
            },
          },
          services: {
            executionWorkspacesSvc: {
              getStoredById: vi.fn(() => barrier.wait(() => makeExecutionWorkspace("ws-1", "company-1"))),
              validateStoredSelectionForRun: vi.fn(async () => ({}) as never),
              reopenClosedIsolatedExecutionWorkspaceForIssue: vi.fn(async () => ({ ok: true, reopened: false, generation: 1 }) as never),
              clearReopenPendingConsumptionForUnconsumedReopen: vi.fn(async () => undefined as never),
            },
            environmentsSvc: {
              ensureLocalEnvironment: vi.fn(() => barrier.wait(() => localEnv)),
              findManagedSandboxEnvironment,
              findKubernetesEnvironment: vi.fn(async () => null),
              ensureKubernetesEnvironment: vi.fn(async () => localEnv),
              getById: vi.fn(async () => null),
              getLeaseById: vi.fn(() =>
                barrier.wait(() => ({
                  id: "lease-1",
                  environmentId: "env-wrong",
                  companyId: "company-1",
                  heartbeatRunId: "run-1",
                  issueId: "issue-1",
                  metadata: { agentId: "agent-1" },
                }) as never),
              ),
            },
            instanceSettings: {
              get: vi.fn(() => barrier.wait(() => settings)),
              getExperimental: vi.fn(async () => settings.experimental as never),
            },
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ConfigurationIncompleteFailure);
    expect(barrier.arrived()).toBe(4);
    expect(findManagedSandboxEnvironment).toHaveBeenCalledTimes(0);
  });
  it.each([
    ["detaches", true],
    ["restores", false],
  ] as const)("authorizes only a bound workspace that remains bound after reopen %s it", async (_label, detach) => {
    const issueRow = { id: "issue-1", companyId: "company-1", projectId: "project-1" };
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [issueRow],
            then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([issueRow]).then(resolve),
          }),
        }),
      }),
    } as unknown as Db;
    const archived = {
      ...makeExecutionWorkspace("ws-1", "company-1"),
      projectId: "project-1",
      projectWorkspaceId: "source-1",
      sourceIssueId: "issue-1",
      providerType: "plugin",
      status: "archived",
      cleanupReason: "issue_terminal",
    } as ExecutionWorkspace;
    const detachedIds = new Set<string>();
    const reopen = vi.fn(async (input: { workspaceId: string }) => {
      if (!detach) return { ok: true, reopened: true, workspace: { ...archived, status: "active" }, generation: 2 } as never;
      detachedIds.add(input.workspaceId);
      return { ok: true, reopened: false, detached: true, workspace: archived, generation: 1 } as never;
    });
    const access = vi.mocked(assertTaskWorkspaceExecutionAccess);
    access.mockClear();
    access.mockImplementation(async (_db, _actor, _companyId, request) => {
      if (request.workspaceId && detachedIds.has(request.workspaceId)) {
        throw new Error("Task workspace binding is unavailable");
      }
      return undefined as never;
    });
    const validateStoredSelectionForRun = vi.fn(async () => ({}) as never);
    try {
      const result = await selectHeartbeatEnvironment(db, makeBaseInput({
        run: { runtimeMode: "legacy" },
        task: {
          executionProjectId: "project-1",
          boundSourceWorkspace: archived,
          taskWorkspaceIntent: {
            source: "project",
            version: 1,
            selection: { kind: "configured_source", mode: "managed_isolated", projectWorkspaceId: "source-1" },
          } as never,
        },
        services: {
          executionWorkspacesSvc: {
            getStoredById: vi.fn(async () => detach || reopen.mock.calls.length === 0
              ? archived : { ...archived, status: "active", cleanupReason: null } as ExecutionWorkspace),
            validateStoredSelectionForRun,
            reopenClosedIsolatedExecutionWorkspaceForIssue: reopen,
            clearReopenPendingConsumptionForUnconsumedReopen: vi.fn(async () => undefined as never),
          },
        },
      }));

      expect(reopen).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws-1" }));
      if (detach) {
        expect(access).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), "company-1",
          expect.objectContaining({ workspaceId: "ws-1" }));
        expect(result.existingExecutionWorkspace).toBeNull();
        expect(result.reusableExistingExecutionWorkspace).toBeNull();
        expect(validateStoredSelectionForRun).toHaveBeenCalledTimes(1);
      } else {
        expect(access).toHaveBeenCalledWith(expect.anything(), expect.anything(), "company-1",
          { issueId: "issue-1", workspaceId: "ws-1" });
        expect(result.reusableExistingExecutionWorkspace?.id).toBe("ws-1");
        expect(validateStoredSelectionForRun).not.toHaveBeenCalled();
      }
    } finally {
      access.mockReset();
      access.mockImplementation(async () => undefined as never);
    }
  });

  it.each([
    { label: "restores", detach: false, status: "archived" },
    { label: "detaches", detach: true, status: "archived" },
    { label: "restores", detach: false, status: "cleanup_failed" },
  ] as const)("reopens an own $status plugin isolated workspace with cleanupReason=null when reopen $label it", async ({ detach, status }) => {
    const issueRow = { id: "issue-1", companyId: "company-1", projectId: "project-1" };
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [issueRow],
            then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([issueRow]).then(resolve),
          }),
        }),
      }),
    } as unknown as Db;
    const archived = {
      ...makeExecutionWorkspace("ws-1", "company-1"),
      projectId: "project-1",
      projectWorkspaceId: "source-1",
      sourceIssueId: "issue-1",
      mode: "isolated_workspace",
      providerType: "plugin",
      status,
      closedAt: new Date("2026-12-07T00:00:00.000Z"),
      cleanupReason: null,
    } as ExecutionWorkspace;
    const reopen = vi.fn(async () =>
      detach
        ? ({ ok: true, reopened: false, detached: true, workspace: archived, generation: 1 } as never)
        : ({ ok: true, reopened: true, workspace: { ...archived, status: "active", closedAt: null }, generation: 2 } as never),
    );
    const clearReopenPending = vi.fn(async () => undefined as never);
    const validateStoredSelectionForRun = vi.fn(async () => ({}) as never);

    const result = await selectHeartbeatEnvironment(db, makeBaseInput({
      run: { runtimeMode: "legacy" },
      task: {
        executionProjectId: "project-1",
        boundSourceWorkspace: archived,
        taskWorkspaceIntent: {
          source: "project",
          version: 1,
          selection: { kind: "configured_source", mode: "managed_isolated", projectWorkspaceId: "source-1" },
        } as never,
      },
      services: {
        executionWorkspacesSvc: {
          getStoredById: vi.fn(async () =>
            detach || reopen.mock.calls.length === 0
              ? archived
              : ({ ...archived, status: "active", closedAt: null, cleanupReason: null } as ExecutionWorkspace),
          ),
          validateStoredSelectionForRun,
          reopenClosedIsolatedExecutionWorkspaceForIssue: reopen,
          clearReopenPendingConsumptionForUnconsumedReopen: clearReopenPending,
        },
      },
    }));

    expect(reopen).toHaveBeenCalledTimes(1);
    expect(reopen).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws-1" }));
    if (detach) {
      expect(clearReopenPending).not.toHaveBeenCalled();
      expect(result.existingExecutionWorkspace).toBeNull();
      expect(result.reusableExistingExecutionWorkspace).toBeNull();
      expect(validateStoredSelectionForRun).toHaveBeenCalledTimes(1);
    } else {
      expect(clearReopenPending).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws-1", expectedGeneration: 2 }));
      expect(result.reusableExistingExecutionWorkspace).toMatchObject({ id: "ws-1", status: "active" });
      expect(validateStoredSelectionForRun).not.toHaveBeenCalled();
    }
  });

  it.each([
    {
      label: "retired plugin workspace",
      overrides: { providerType: "plugin", metadata: { workspaceProviderRetired: true } },
    },
    {
      label: "plugin workspace awaiting removal",
      overrides: { providerType: "plugin", metadata: { workspaceProviderRemoval: { generation: 1, operation: { kind: "remove" } } } },
    },
    {
      label: "plugin workspace with non-terminal cleanupReason",
      overrides: { providerType: "plugin", cleanupReason: "branch_name_collision" },
    },
    {
      label: "foreign plugin workspace owned by another issue",
      overrides: { providerType: "plugin", sourceIssueId: "issue-other" },
    },
    {
      label: "non-isolated plugin workspace",
      overrides: { providerType: "plugin", mode: "shared_workspace" },
    },
    {
      label: "non-plugin archived workspace with cleanupReason=null",
      overrides: { providerType: "cloud_sandbox" },
    },
  ] as const)("does not auto-reopen a $label", async ({ overrides }) => {
    const db = makeFakeDb();
    const archived = {
      ...makeExecutionWorkspace("ws-1", "company-1"),
      projectId: "project-1",
      projectWorkspaceId: "source-1",
      sourceIssueId: "issue-1",
      mode: "isolated_workspace",
      status: "archived",
      closedAt: new Date("2026-12-07T00:00:00.000Z"),
      cleanupReason: null,
      ...overrides,
    } as ExecutionWorkspace;
    const reopen = vi.fn(async () => ({ ok: true, reopened: true, workspace: { ...archived, status: "active" }, generation: 2 }) as never);

    const result = await selectHeartbeatEnvironment(db, makeBaseInput({
      run: { runtimeMode: "legacy" },
      task: { executionProjectId: "project-1" },
      services: {
        executionWorkspacesSvc: {
          getStoredById: vi.fn(async () => archived),
          validateStoredSelectionForRun: vi.fn(async () => ({}) as never),
          reopenClosedIsolatedExecutionWorkspaceForIssue: reopen,
          clearReopenPendingConsumptionForUnconsumedReopen: vi.fn(async () => undefined as never),
        },
      },
    }));

    expect(reopen).not.toHaveBeenCalled();
    expect(result.reusableExistingExecutionWorkspace).toBeNull();
  });

  it("fails closed when reopening an archived plugin workspace with cleanupReason=null reports not_reopenable", async () => {
    const issueRow = { id: "issue-1", companyId: "company-1", projectId: "project-1" };
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [issueRow],
            then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([issueRow]).then(resolve),
          }),
        }),
      }),
    } as unknown as Db;
    const archived = {
      ...makeExecutionWorkspace("ws-1", "company-1"),
      projectId: "project-1",
      projectWorkspaceId: "source-1",
      sourceIssueId: "issue-1",
      mode: "isolated_workspace",
      providerType: "plugin",
      status: "archived",
      closedAt: new Date("2026-12-07T00:00:00.000Z"),
      cleanupReason: null,
    } as ExecutionWorkspace;
    const reopen = vi.fn(async () => ({
      ok: false as const,
      code: "not_reopenable" as const,
      message: "Workspace source changed",
    }));

    await expect(
      selectHeartbeatEnvironment(db, makeBaseInput({
        run: { runtimeMode: "legacy" },
        task: { executionProjectId: "project-1" },
        services: {
          executionWorkspacesSvc: {
            getStoredById: vi.fn(async () => archived),
            validateStoredSelectionForRun: vi.fn(async () => ({}) as never),
            reopenClosedIsolatedExecutionWorkspaceForIssue: reopen,
            clearReopenPendingConsumptionForUnconsumedReopen: vi.fn(async () => undefined as never),
          },
        },
      })),
    ).rejects.toThrow("Workspace source changed");
    expect(reopen).toHaveBeenCalledTimes(1);
  });

  it.each(["review", "reassignment"] as const)(
    "uses an isolated task directory when %s detaches another agent's plugin workspace on a repository-free project",
    async (kind) => {
      const db = makeFakeDb();
      const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
      const pluginEnv = makeEnvironment({
        id: "env-plugin",
        driver: "plugin",
        config: { pluginKey: "test.computer", driverKey: "tasks" },
      });
      const settings = makeInstanceSettings({ enableManagedSandboxOnly: false });
      const retainedWorkspace: ExecutionWorkspace = {
        ...makeExecutionWorkspace("ws-worker", "company-1"),
        projectId: "project-1",
        projectWorkspaceId: null,
        sourceIssueId: "issue-1",
        cwd: "/workspaces/issue-1",
        providerType: "adapter_managed",
        strategyType: "project_primary",
        mode: "isolated_workspace",
        metadata: {
          runnerTaskWorkspaceOwner: {
            agentId: "agent-worker",
            environmentId: pluginEnv.id,
            pluginKey: "test.computer",
            driverKey: "tasks",
          },
        },
      };
      const basePolicy = {
        projectExecutionWorkspacePolicy: {
          enabled: true,
          storageProviderPluginId: "plugin-storage-1",
        },
        issueExecutionWorkspaceSettings: { mode: "isolated_workspace" as const },
      };
      const runInput = makeBaseInput({
        run: { runtimeMode: "native" },
        agent: {
          id: "agent-reviewer",
          adapterType: "paperclip_runner",
          defaultEnvironmentId: pluginEnv.id,
        },
        task: {
          executionProjectId: "project-1",
          workspaceProjectContext: { hasWorkspace: false },
          hasSelectedWorkspaceSource: false,
          issueRef: {
            id: "issue-1",
            projectWorkspaceId: null,
            executionWorkspaceId: retainedWorkspace.id,
            executionWorkspacePreference: "reuse_existing",
          },
          issueContext: {
            assigneeAgentId: kind === "reassignment" ? "agent-reviewer" : "agent-worker",
            executionWorkspaceSettings: { mode: "isolated_workspace" },
          },
          context: kind === "review"
            ? {
                nativeReviewAssignment: {
                  kind: "native_completion_review",
                  reviewerAgentId: "agent-reviewer",
                  sourceRunId: "run-worker",
                  requestedAt: "2026-01-01T00:00:00.000Z",
                },
              }
            : {},
        },
        policy: basePolicy,
        services: {
          executionWorkspacesSvc: {
            getStoredById: vi.fn(async () => retainedWorkspace),
            validateStoredSelectionForRun: vi.fn(async () => ({}) as never),
            reopenClosedIsolatedExecutionWorkspaceForIssue: vi.fn(async () => ({ ok: true, reopened: false, generation: 1 }) as never),
            clearReopenPendingConsumptionForUnconsumedReopen: vi.fn(async () => undefined as never),
          },
          environmentsSvc: {
            ensureLocalEnvironment: vi.fn(async () => localEnv),
            findManagedSandboxEnvironment: vi.fn(async () => null),
            findKubernetesEnvironment: vi.fn(async () => null),
            ensureKubernetesEnvironment: vi.fn(async () => localEnv),
            getById: vi.fn(async (id: string) => (id === pluginEnv.id ? pluginEnv : id === localEnv.id ? localEnv : null)),
            getLeaseById: vi.fn(async () => null),
          },
          instanceSettings: {
            get: vi.fn(async () => settings),
            getExperimental: vi.fn(async () => settings.experimental as never),
          },
        },
      });

      const result = await selectHeartbeatEnvironment(db, runInput);
      expect(result.detachedCrossStorageReview).toBe(false);
      expect(result.useIsolatedTaskDirectory).toBe(true);

      // Negative safety cases: explicit git_worktree or a repository-backed project still keeps useIsolatedTaskDirectory=false.
      const explicitGit = await selectHeartbeatEnvironment(db, {
        ...runInput,
        policy: {
          ...runInput.policy,
          issueExecutionWorkspaceSettings: {
            mode: "isolated_workspace",
            workspaceStrategy: { type: "git_worktree" },
          },
        },
      });
      expect(explicitGit.useIsolatedTaskDirectory).toBe(false);

      const repoBacked = await selectHeartbeatEnvironment(db, {
        ...runInput,
        task: {
          ...runInput.task,
          workspaceProjectContext: { hasWorkspace: true },
        },
      });
      expect(repoBacked.useIsolatedTaskDirectory).toBe(false);
    },
  );
});
