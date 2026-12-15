import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { Environment, ExecutionWorkspace, InstanceSettings } from "@paperclipai/shared";
import { ManagedSandboxUnavailableError } from "../execution-workspace-policy.js";
import { buildNativeExecutionInput } from "../native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../native-runtime/runtime-context.test-fixture.js";
import { ConfigurationIncompleteFailure } from "./run-preparation.js";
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
  omitExperimental?: boolean;
}): InstanceSettings {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const base = {
    id: "settings-1",
    defaultEnvironmentId: overrides?.defaultEnvironmentId ?? null,
    general: {
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "unset",
      backupRetention: { daily: 7, weekly: 4, monthly: 3 },
      executionMode: overrides?.executionMode ?? "any",
    },
    ...(overrides?.omitExperimental
      ? {}
      : {
          experimental: {
            enableIsolatedWorkspaces: true,
            enableManagedSandboxOnly: overrides?.enableManagedSandboxOnly ?? false,
          },
        }),
    createdAt: now,
    updatedAt: now,
  };
  return base as unknown as InstanceSettings;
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

describe("selectHeartbeatEnvironment", () => {
  it("overlaps Wave 1 reads concurrently, skips redundant settings/managed-sandbox/getById queries, and cuts 20ms-per-query latency by >3x", async () => {
    const db = makeFakeDb();
    const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
    const sandboxEnv = makeEnvironment({ id: "env-sandbox", driver: "sandbox" });
    const settings = makeInstanceSettings({ enableManagedSandboxOnly: true });

    let inFlight = 0;
    let maxConcurrent = 0;
    const delayMs = 20;
    const timed = async <T>(fn: () => T): Promise<T> => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        return fn();
      } finally {
        inFlight -= 1;
      }
    };

    const getStoredById = vi.fn((_companyId: string, id: string) =>
      timed(() => makeExecutionWorkspace(id, "company-1")),
    );
    const ensureLocalEnvironment = vi.fn(() => timed(() => localEnv));
    const getSettings = vi.fn(() => timed(() => settings));
    const getExperimental = vi.fn(() => timed(() => settings.experimental as never));
    const findManagedSandboxEnvironment = vi.fn(() => timed(() => sandboxEnv));
    const getById = vi.fn((id: string) => timed(() => (id === sandboxEnv.id ? sandboxEnv : null)));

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

    const startedAt = performance.now();
    const result = await selectHeartbeatEnvironment(db, input);
    const elapsedMs = performance.now() - startedAt;

    expect(maxConcurrent).toBe(4);
    expect(elapsedMs).toBeLessThan(delayMs * 3);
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

  it("falls back to getExperimental() fail-closed when instanceSettings.get() omits experimental", async () => {
    const db = makeFakeDb();
    const localEnv = makeEnvironment({ id: "env-local", driver: "local" });
    const legacySettings = makeInstanceSettings({ omitExperimental: true });
    const getExperimental = vi.fn(async () => ({ enableManagedSandboxOnly: true }) as never);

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
              ensureKubernetesEnvironment: vi.fn(async () => localEnv),
              getById: vi.fn(async () => null),
              getLeaseById: vi.fn(async () => null),
            },
            instanceSettings: {
              get: vi.fn(async () => legacySettings),
              getExperimental,
            },
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ManagedSandboxUnavailableError);
    expect(getExperimental).toHaveBeenCalledTimes(1);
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

    let inFlight = 0;
    let maxConcurrent = 0;
    const delay = async <T>(value: T): Promise<T> => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      try {
        return value;
      } finally {
        inFlight -= 1;
      }
    };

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
              getStoredById: vi.fn(() => delay(makeExecutionWorkspace("ws-1", "company-1"))),
              validateStoredSelectionForRun: vi.fn(async () => ({}) as never),
              reopenClosedIsolatedExecutionWorkspaceForIssue: vi.fn(async () => ({ ok: true, reopened: false, generation: 1 }) as never),
              clearReopenPendingConsumptionForUnconsumedReopen: vi.fn(async () => undefined as never),
            },
            environmentsSvc: {
              ensureLocalEnvironment: vi.fn(() => delay(localEnv)),
              findManagedSandboxEnvironment,
              findKubernetesEnvironment: vi.fn(async () => null),
              ensureKubernetesEnvironment: vi.fn(async () => localEnv),
              getById: vi.fn(async () => null),
              getLeaseById: vi.fn(() =>
                delay({
                  id: "lease-1",
                  environmentId: "env-wrong",
                  companyId: "company-1",
                  heartbeatRunId: "run-1",
                  issueId: "issue-1",
                  metadata: { agentId: "agent-1" },
                } as never),
              ),
            },
            instanceSettings: {
              get: vi.fn(() => delay(settings)),
              getExperimental: vi.fn(async () => settings.experimental as never),
            },
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ConfigurationIncompleteFailure);
    expect(maxConcurrent).toBe(4);
    expect(findManagedSandboxEnvironment).toHaveBeenCalledTimes(0);
  });
});
