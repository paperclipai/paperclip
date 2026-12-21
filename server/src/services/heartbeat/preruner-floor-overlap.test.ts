import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { prepareAndSelectHeartbeatRuntime, type HeartbeatRuntimeSelectionInput } from "./runtime-selection.js";
import {
  clearPrefetchedLiveAppsForRun,
  clearPrefetchedPluginTaskDescriptionForRun,
  prefetchLiveAppsForRun,
  prefetchPluginTaskDescriptionForRun,
} from "../native-runtime/native-session-executor.js";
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

  it("handles pluginTask describe and live-apps prefetch registration and cleanup without leaking rejections", async () => {
    const runId = randomUUID();
    const rejectedDescribe = Promise.reject(new Error("transient describe failure"));
    prefetchPluginTaskDescriptionForRun(runId, "task-123", rejectedDescribe as Promise<PluginTaskDescription | undefined>);
    clearPrefetchedPluginTaskDescriptionForRun(runId);

    // Non-live-apps execution is a safe no-op for prefetchLiveAppsForRun and clearPrefetchedLiveAppsForRun.
    prefetchLiveAppsForRun(
      runId,
      {} as never,
      {
        schema: "paperclip.native-execution-input.v5",
        binding: { companyId: randomUUID(), agentId: randomUUID(), issueId: randomUUID(), runId, executionWorkspaceId: randomUUID() },
        provider: { kind: "codex" },
        task: { workMode: "standard" },
      } as never,
    );
    clearPrefetchedLiveAppsForRun(runId);
    // Allow microtasks to settle cleanly with no unhandledRejection.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
