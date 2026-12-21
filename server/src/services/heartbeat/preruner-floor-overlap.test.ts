import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { prepareAndSelectHeartbeatRuntime, type HeartbeatRuntimeSelectionInput } from "./runtime-selection.js";
import {
  clearPrefetchedLiveAppsForRun,
  clearPrefetchedPluginTaskDescriptionForRun,
  prefetchLiveAppsForRun,
  prefetchPluginTaskDescriptionForRun,
} from "../native-runtime/native-session-executor.js";
import { LIVE_APP_CONTRACT } from "../native-runtime/app-tool-contract.js";
import type { PluginTaskDescription } from "../environment-task-runtime.js";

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
