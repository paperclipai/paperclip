import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issues,
} from "@paperclipai/db";
import {
  executePostCheckoutPreparationWave,
  loadPostCheckoutWorkspaceReads,
  runTaskWorkspaceSelectionAtAdmission,
  selectReusablePostCheckoutPrefetch,
  startReadOnlyPostCheckoutPrefetch,
} from "./claimed-run-prefetch.js";
import { prepareAndSelectHeartbeatRuntime, type HeartbeatRuntimeSelectionInput } from "./runtime-selection.js";
import {
  clearPrefetchedLiveAppsForRun,
  clearPrefetchedPluginTaskDescriptionForRun,
  prefetchLiveAppsForRun,
  prefetchPluginTaskDescriptionForRun,
} from "../native-runtime/native-session-executor.js";
import { LIVE_APP_CONTRACT } from "../native-runtime/app-tool-contract.js";
import type { PluginTaskDescription } from "../environment-task-runtime.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { meterDatabaseStatements } from "../../__tests__/helpers/database-statement-meter.js";

function buildBaseRuntimeSelectionInput(
  overrides?: Partial<HeartbeatRuntimeSelectionInput>,
): HeartbeatRuntimeSelectionInput {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const runId = randomUUID();
  return {
    run: {
      id: runId,
      companyId,
      agentId,
      runtimeMode: "legacy",
      createdAt: new Date(),
      nativeSessionId: null,
      retryOfRunId: null,
      completionContractId: null,
    },
    agent: {
      id: agentId,
      companyId,
      adapterType: "process",
      adapterConfig: {},
    },
    nativeRuntimeResolution: { kind: "legacy", reason: "adapter_not_native", resolverVersion: "v1" },
    task: {
      issueRef: null,
      issueContext: null,
      context: {},
      executionContinuation: null,
      safeWakeComments: [],
      safeWakeCommentContext: null,
      paperclipWakePayload: null,
      acceptedPlanContinuationWake: false,
    },
    session: {
      persistedNativeExecutionInput: null,
      persistedRunnerProfile: {},
      taskResumeSessionId: null,
      isFailedChatRunRetry: false,
      getFreshSessionHandoff: undefined,
    },
    workspace: {
      persistedExecutionWorkspace: null,
      executionWorkspace: { cwd: "/tmp/ws" },
      executionTarget: null,
      activeEnvironmentLease: null,
      isDotRun: false,
      projectRepositoryPaths: [],
    },
    config: {
      runtimeConfig: {},
      runtimeSkillEntries: [],
      runScopedMentionedSkillKeys: [],
      instructionCopy: null,
      agentIdentity: undefined,
      issueAssigneeOverrides: null,
      resolvedConfig: {},
      managedAiRuntime: undefined,
    },
    recovery: {},
    trace: { providerTraceRequested: false, providerTraceCapture: null },
    issuesSvc: { addComment: vi.fn() },
    runtimeEnv: {},
    onAdapterEvent: vi.fn(async () => {}),
    onNativeLifecycleSelected: vi.fn(),
    onProviderResourceDisposition: vi.fn(),
    onNativeOwnershipHeld: vi.fn(),
    stopControllerLease: vi.fn(),
    ...overrides,
  } as unknown as HeartbeatRuntimeSelectionInput;
}

describe("pre-runner floor overlap contracts", () => {
  it("awaits beforeRuntimeSelectionCommit before writing heartbeat_runs and fails closed if the barrier rejects", async () => {
    const events: string[] = [];
    let dbWriteCalled = false;
    const fakeDb = {
      update: () => ({
        set: () => ({
          where: async () => {
            dbWriteCalled = true;
            events.push("db_write");
            return [];
          },
        }),
      }),
    };

    const failingInput = buildBaseRuntimeSelectionInput({
      beforeRuntimeSelectionCommit: async () => {
        events.push("barrier_reject");
        throw new Error("run_output_begin_failed");
      },
    });
    await expect(
      prepareAndSelectHeartbeatRuntime(fakeDb as never, failingInput, {
        measure: async (_phase, work) => work(),
        prepareInstructions: async () => ({ runtimeConfig: {}, instructionCopy: null }),
      }),
    ).rejects.toThrow("run_output_begin_failed");
    expect(dbWriteCalled).toBe(false);
    expect(events).toEqual(["barrier_reject"]);

    events.length = 0;
    const succeedingInput = buildBaseRuntimeSelectionInput({
      beforeRuntimeSelectionCommit: async () => {
        events.push("barrier_ok");
      },
    });
    const result = await prepareAndSelectHeartbeatRuntime(fakeDb as never, succeedingInput, {
      measure: async (_phase, work) => work(),
      prepareInstructions: async () => ({ runtimeConfig: {}, instructionCopy: null }),
    });
    expect(result.selected).toBe(true);
    expect(dbWriteCalled).toBe(true);
    expect(events).toEqual(["barrier_ok", "db_write"]);
  });

  it("closes active live-apps tools exactly once when cleared while discovery is in flight or when discovery fails", async () => {
    const runId = randomUUID();
    const rejectedDescribe = Promise.reject(new Error("transient describe failure"));
    prefetchPluginTaskDescriptionForRun(runId, "task-123", rejectedDescribe as Promise<PluginTaskDescription | undefined>);
    clearPrefetchedPluginTaskDescriptionForRun(runId);

    const liveAppsExecution = {
      schema: "paperclip.native-execution-input.v5",
      binding: {
        companyId: randomUUID(),
        agentId: randomUUID(),
        issueId: randomUUID(),
        runId,
        executionWorkspaceId: randomUUID(),
      },
      provider: { kind: "codex" },
      task: { workMode: "standard" },
      runtimeContext: {
        aggregateDigest: "digest-live-1",
        mcp: { assignmentSetId: LIVE_APP_CONTRACT, digest: "mcp-digest-1" },
      },
    } as never;

    let releaseDiscovery!: () => void;
    const discoveryGate = new Promise<void>((resolve) => {
      releaseDiscovery = resolve;
    });
    const closeActive = vi.fn();
    const discoverDirectTools = vi.fn(async () => {
      await discoveryGate;
    });
    prefetchLiveAppsForRun(runId, {} as never, liveAppsExecution, {
      createTools: async () => ({
        discoverDirectTools,
        close: closeActive,
      }) as never,
    });

    await vi.waitFor(() => {
      expect(discoverDirectTools).toHaveBeenCalledTimes(1);
    });
    // Clear while discovery is still in flight; once discovery completes, tools must close exactly once.
    clearPrefetchedLiveAppsForRun(runId);
    expect(closeActive).not.toHaveBeenCalled();
    releaseDiscovery();
    await vi.waitFor(() => {
      expect(closeActive).toHaveBeenCalledTimes(1);
    });

    // If discovery rejects, tools must also close exactly once without leaking an unhandled rejection.
    const closeOnError = vi.fn();
    prefetchLiveAppsForRun(runId, {} as never, liveAppsExecution, {
      createTools: async () => ({
        discoverDirectTools: async () => {
          throw new Error("catalog_unavailable");
        },
        close: closeOnError,
      }) as never,
    });
    await vi.waitFor(() => {
      expect(closeOnError).toHaveBeenCalledTimes(1);
    });
    clearPrefetchedLiveAppsForRun(runId);
    expect(closeOnError).toHaveBeenCalledTimes(1);
  });
});

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const pgSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!pgSupport.supported)("pre-runner floor database statement & wait metering", () => {
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let cleanupDb: (() => Promise<void>) | undefined;
  const createdCompanyIds: string[] = [];

  beforeAll(async () => {
    const connectionString = externalDatabaseUrl
      ? (await applyPendingMigrations(externalDatabaseUrl), externalDatabaseUrl)
      : await (async () => {
          const started = await startEmbeddedPostgresTestDatabase("paperclip-preruner-floor-");
          cleanupDb = started.cleanup;
          return started.connectionString;
        })();
    db = createDb(connectionString);
    meter = meterDatabaseStatements(db, connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    for (const companyId of createdCompanyIds) {
      await db.delete(companies).where(eq(companies.id, companyId)).catch(() => {});
    }
    meter?.uninstall();
    await db?.$client.end();
    await cleanupDb?.();
  });

  it("collapses no-op workspace_selection admission into 1 database wait and 0 transactions", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    createdCompanyIds.push(companyId);
    await db.insert(companies).values({
      id: companyId,
      name: "Preruner Floor Co",
      issuePrefix: `PF${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Brand new task",
      status: "todo",
      priority: "medium",
    });

    const applyPendingSelection = vi.fn(async () => false);
    const releaseAncestorBinding = vi.fn(async () => false);
    const reconcileStaleProjectWorkspace = vi.fn(async () => false);

    const before = meter.read();
    const result = await runTaskWorkspaceSelectionAtAdmission({
      db,
      companyId,
      issueId,
      processLossRetryCount: 0,
      canApplyWorkspaceSelection: true,
      readReadiness: async () => null,
      applyPendingSelection,
      releaseAncestorBinding,
      reconcileStaleProjectWorkspace,
    });
    const after = meter.read();

    expect(result).toEqual({ readiness: null, selectionChanged: false });
    expect(applyPendingSelection).not.toHaveBeenCalled();
    expect(releaseAncestorBinding).not.toHaveBeenCalled();
    expect(reconcileStaleProjectWorkspace).not.toHaveBeenCalled();
    expect(after.transactions - before.transactions).toBe(0);
    expect(after.statements - before.statements).toBe(1);
    expect(after.waits - before.waits).toBe(1);
  });

  it("overlaps read-only post-checkout workspace reads with issue checkout in 1 database wait", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    createdCompanyIds.push(companyId);
    await db.insert(companies).values({
      id: companyId,
      name: "Preruner Overlap Co",
      issuePrefix: `PO${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Checkout overlap task",
      status: "todo",
      priority: "medium",
    });

    const scope = {
      taskProjectId: null,
      executionWorkspaceId: null,
      projectWorkspaceId: null,
      taskEnvironmentId: null,
    };

    const before = meter.read();
    const prefetch = startReadOnlyPostCheckoutPrefetch({
      scope,
      loadRoutineEnv: async () => ({ routineId: null, env: null }),
      loadWorkspaceReads: () =>
        loadPostCheckoutWorkspaceReads({
          db,
          companyId,
          issueId,
          externalProvider: null,
          scope,
          timeWorkspaceContext: (work) => work(),
          getStoredExecutionWorkspace: async () => null,
          loadProjectContext: async () => null,
        }),
    });
    // Checkout runs concurrently with the read-only workspace probe above.
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
    const reusable = await selectReusablePostCheckoutPrefetch(prefetch, scope);
    expect(reusable).toBe(prefetch);

    const wave = await executePostCheckoutPreparationWave({
      loadRoutineEnv: () => reusable!.routineEnvPromise,
      loadPlanWake: async () => null,
      applyPlanWakeBeforeIdentity: () => {},
      waitForPlanWakeBeforeIdentity: false,
      loadIdentity: async () => ({ id: "ctx-1", responsibleUserId: null }),
      loadWorkspaceAndTrust: async () => await reusable!.workspaceReadsPromise,
    });
    const after = meter.read();

    expect(wave.workspaceAndTrust[0]).toHaveLength(1);
    expect(after.statements - before.statements).toBe(2);
    expect(after.waits - before.waits).toBe(1);
  });
});
