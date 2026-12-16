import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { prepareAndSelectHeartbeatRuntime, type HeartbeatRuntimeSelectionInput } from "./runtime-selection.js";
import {
  drainRunPreparationPhases,
  measureRunPhase,
  recordPreDispatchPhase,
  withRunExecutionTiming,
} from "../execution-preparation-timing.js";

describe("prepareAndSelectHeartbeatRuntime instruction overlap", () => {
  it("starts selectHeartbeatRuntime concurrently with prepareInstructions on native runs", async () => {
    const order: string[] = [];
    let releaseInstructions!: () => void;
    const instructionsGate = new Promise<void>((resolve) => {
      releaseInstructions = resolve;
    });

    const input = {
      run: { id: randomUUID(), companyId: randomUUID(), agentId: randomUUID(), runtimeMode: "legacy", createdAt: new Date() },
      agent: { id: randomUUID(), companyId: randomUUID(), adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } },
      nativeRuntimeResolution: { kind: "native", profile: { backend: "codex_app_server" } },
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
    } as unknown as HeartbeatRuntimeSelectionInput;

    const promise = prepareAndSelectHeartbeatRuntime({} as never, input, {
      measure: async (phase, work) => {
        order.push(`start:${phase}`);
        try {
          return await work();
        } finally {
          order.push(`end:${phase}`);
        }
      },
      prepareInstructions: async () => {
        await instructionsGate;
        return { runtimeConfig: { instructionsFilePath: "/tmp/AGENTS.md" }, instructionCopy: null };
      },
    });

    await vi.waitFor(() => {
      expect(order).toEqual(["start:instructions", "start:runtime_selection", "end:runtime_selection"]);
    });
    releaseInstructions();
    await expect(promise).rejects.toThrow("native_runtime_ineligible: issue is required");
    expect(order).toEqual([
      "start:instructions",
      "start:runtime_selection",
      "end:runtime_selection",
      "end:instructions",
    ]);
  });

  it("keeps instructions serial before runtime_selection on non-native runs", async () => {
    const order: string[] = [];
    const input = {
      run: { id: randomUUID(), companyId: randomUUID(), agentId: randomUUID(), runtimeMode: "legacy", createdAt: new Date() },
      agent: { id: randomUUID(), companyId: randomUUID(), adapterType: "process", adapterConfig: {} },
      nativeRuntimeResolution: { kind: "legacy", reason: "adapter_not_native" },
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
    } as unknown as HeartbeatRuntimeSelectionInput;

    const fakeDb = {
      update: () => ({ set: () => ({ where: async () => [] }) }),
    };
    const result = await prepareAndSelectHeartbeatRuntime(fakeDb as never, input, {
      measure: async (phase, work) => {
        order.push(`start:${phase}`);
        const value = await work();
        order.push(`end:${phase}`);
        return value;
      },
      prepareInstructions: async () => ({ runtimeConfig: {}, instructionCopy: null }),
    });

    expect(result.selected).toBe(true);
    expect(order).toEqual([
      "start:instructions",
      "end:instructions",
      "start:runtime_selection",
      "end:runtime_selection",
    ]);
  });
});

describe("execution preparation phase attribution", () => {
  it("records execution.secret_store, execution.budget_reservation, and execution.dispatch_gate inside withRunExecutionTiming before draining", async () => {
    vi.useFakeTimers();
    try {
      const runId = randomUUID();
      const sleep60 = () => new Promise<void>((resolve) => {
        setTimeout(resolve, 60);
      });
      const pending = withRunExecutionTiming(runId, async () => {
        await Promise.all([
          measureRunPhase("execution.mcp_handoff", sleep60),
          measureRunPhase("execution.secret_store", sleep60),
        ]);
        const admissionStartedAtMs = Date.now();
        let drainedInCallback: ReturnType<typeof drainRunPreparationPhases> = [];
        const providerDispatch = AsyncLocalStorage.bind(async () => {
          recordPreDispatchPhase(runId, {
            name: "execution.dispatch_admission",
            startedAtMs: admissionStartedAtMs,
            endedAtMs: Date.now(),
            outcome: "ok",
          });
          drainedInCallback = drainRunPreparationPhases(runId);
          return "dispatched";
        });
        await measureRunPhase("execution.dispatch_admission", async () => {
          await measureRunPhase("execution.budget_reservation", sleep60);
          await measureRunPhase("execution.dispatch_gate", sleep60);
          return providerDispatch();
        });
        return { drainedInCallback, leftoverAfterReturn: drainRunPreparationPhases(runId) };
      });
      await vi.advanceTimersByTimeAsync(250);
      const { drainedInCallback, leftoverAfterReturn } = await pending;

      expect(drainedInCallback.map((phase) => phase.name)).toEqual(
        expect.arrayContaining([
          "execution.mcp_handoff",
          "execution.secret_store",
          "execution.budget_reservation",
          "execution.dispatch_gate",
          "execution.dispatch_admission",
        ]),
      );
      expect(leftoverAfterReturn).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
