import { describe, expect, it, vi } from "vitest";
import type { RunnerProviderLaunchRequirements } from "@paperclipai/paperclip-runner";
import type { RunnerProcessLaunchSpec } from "../../vendor/paperclip-runner/index.js";
import { createPluginRunnerTaskOwner } from "./plugin-runner-task.js";

const ingress = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../../realtime/runner-prp-outbound.js", () => ({ connectRunnerPrpIngress: ingress.connect }));

function launchSpec(): RunnerProcessLaunchSpec {
  return {
    command: "unused",
    args: [],
    cwd: "/unused",
    environment: {},
    nativeRunner: {
      identity: {
        runnerInstanceId: "runner",
        environmentLeaseId: "lease",
        runId: "run",
        normalizedSessionId: "session",
        turnId: "turn",
        itemId: "item",
      },
      ticket: "synthetic-ticket",
      diagnosticsDirectory: "/controller/private/diagnostics",
      stateDirectory: "/state",
      runnerVersion: "fixture",
      runnerDigest: `sha256:${"a".repeat(64)}`,
      maxOutboxBytes: 262144,
      p0ReserveBytes: 65536,
      lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
    },
  };
}

const requirements: RunnerProviderLaunchRequirements = {
  schema: "paperclip.runner.launch-requirements.v1",
  identity: launchSpec().nativeRunner!.identity,
  provider: "codex",
  model: "fixture",
  instructions: "Core policy",
  runtimeContext: null,
  settings: {},
  approvalPolicy: "never",
  readOnly: false,
  preparedConversation: false,
  includeCollaborationModeInstructions: false,
};

function connectionResult() {
  return {
    kind: "connection",
    taskId: "task",
    endpoint: {
      kind: "authenticated_websocket",
      websocketUrl: "wss://fixture.example.test/connect",
      generation: "fixture",
      secretHeaders: [],
    },
  };
}

function preparedResult() {
  return {
    kind: "prepared",
    taskId: "task",
    launch: {
      configurationId: "configuration",
      requirementsDigest: `sha256:${"a".repeat(64)}`,
      provider: { kind: "codex" },
    },
  };
}

describe("plugin native Runner startup overlap", () => {
  it("overlaps PRP ingress dial with status polling on fresh launch and stops polling once authenticated", async () => {
    let statusCalls = 0;
    let markFirstStatusObserved!: () => void;
    const firstStatusObserved = new Promise<void>(resolve => {
      markFirstStatusObserved = resolve;
    });
    let releaseFirstStatus!: () => void;
    const firstStatusGate = new Promise<void>(resolve => {
      releaseFirstStatus = resolve;
    });

    const task = vi.fn(async (rawOperation: unknown) => {
      const operation = rawOperation as { kind: string; provider?: string; configurationId?: string };
      if (operation.kind === "prepare") return preparedResult();
      if (operation.kind === "check_project_auth") {
        return { kind: "project_auth", taskId: "task", allowed: true, provider: operation.provider, configurationId: operation.configurationId };
      }
      if (operation.kind === "submit") return { kind: "accepted", taskId: "task" };
      if (operation.kind === "connection") return connectionResult();
      if (operation.kind === "status") {
        statusCalls += 1;
        markFirstStatusObserved();
        await firstStatusGate;
        return { kind: "status", taskId: "task", phase: "preparing", executionStopped: false, sessionStateAvailable: false };
      }
      return { kind: "accepted", taskId: "task" };
    });

    ingress.connect.mockReset();
    ingress.connect.mockImplementation((opts: { onStateChange?: (state: string) => void }) => {
      queueMicrotask(() => opts.onStateChange?.("authenticated"));
      return { ready: Promise.resolve(), close: vi.fn(async () => {}) };
    });

    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      task,
      projectIds: [],
      harness: "codex",
      projectAuthCheckVersion: 1,
      pollMs: 5,
    });
    await owner.driver.prepareLaunch!(requirements);
    const registration = await owner.registration({} as never, "run");
    owner.launcher(launchSpec());
    registration.prefetchEndpoint?.();
    registration.activate();

    // Ready resolves via PRP authentication even though status has never reported "running".
    await registration.ready();
    expect(ingress.connect).toHaveBeenCalledTimes(1);

    // Prove the counter observes the in-flight status poll, then verify no further polls occur after releasing it.
    await firstStatusObserved;
    expect(statusCalls).toBe(1);
    releaseFirstStatus();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(statusCalls).toBe(1);

    await registration.release("detach");
  });

  it("falls back to waiting for running when early prefetched connection lookup fails", async () => {
    let connectionAttempts = 0;
    let statusCalls = 0;
    const task = vi.fn(async (rawOperation: unknown) => {
      const operation = rawOperation as { kind: string; provider?: string; configurationId?: string };
      if (operation.kind === "prepare") return preparedResult();
      if (operation.kind === "check_project_auth") {
        return { kind: "project_auth", taskId: "task", allowed: true, provider: operation.provider, configurationId: operation.configurationId };
      }
      if (operation.kind === "submit") return { kind: "accepted", taskId: "task" };
      if (operation.kind === "connection") {
        connectionAttempts += 1;
        if (connectionAttempts === 1) throw new Error("endpoint not ready while starting");
        return connectionResult();
      }
      if (operation.kind === "status") {
        statusCalls += 1;
        return {
          kind: "status",
          taskId: "task",
          phase: statusCalls >= 2 ? "running" : "preparing",
          executionStopped: false,
          sessionStateAvailable: false,
        };
      }
      return { kind: "accepted", taskId: "task" };
    });

    ingress.connect.mockReset();
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: vi.fn(async () => {}) });

    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      task,
      projectIds: [],
      harness: "codex",
      projectAuthCheckVersion: 1,
      pollMs: 1,
    });
    await owner.driver.prepareLaunch!(requirements);
    const registration = await owner.registration({} as never, "run");
    owner.launcher(launchSpec());
    registration.prefetchEndpoint?.();
    registration.activate();

    await registration.ready();
    expect(connectionAttempts).toBe(2);
    expect(statusCalls).toBe(2);
    expect(ingress.connect).toHaveBeenCalledTimes(1);

    await registration.release("detach");
  });

  it("closes pending outbound ingress and rejects ready if the task stops before PRP authenticates", async () => {
    const closeOutbound = vi.fn(async () => {});
    ingress.connect.mockReset();
    ingress.connect.mockReturnValue({
      ready: new Promise<void>(() => {}),
      close: closeOutbound,
    });

    let statusCalls = 0;
    const task = vi.fn(async (rawOperation: unknown) => {
      const operation = rawOperation as { kind: string; provider?: string; configurationId?: string };
      if (operation.kind === "prepare") return preparedResult();
      if (operation.kind === "check_project_auth") {
        return { kind: "project_auth", taskId: "task", allowed: true, provider: operation.provider, configurationId: operation.configurationId };
      }
      if (operation.kind === "submit") return { kind: "accepted", taskId: "task" };
      if (operation.kind === "connection") return connectionResult();
      if (operation.kind === "status") {
        statusCalls += 1;
        if (statusCalls === 1) {
          return { kind: "status", taskId: "task", phase: "preparing", executionStopped: false, sessionStateAvailable: false };
        }
        return { kind: "status", taskId: "task", phase: "failed", executionStopped: true, exitCode: 1, sessionStateAvailable: false };
      }
      return { kind: "accepted", taskId: "task" };
    });

    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      task,
      projectIds: [],
      harness: "codex",
      projectAuthCheckVersion: 1,
      pollMs: 5,
    });
    await owner.driver.prepareLaunch!(requirements);
    const registration = await owner.registration({} as never, "run");
    owner.launcher(launchSpec());
    registration.prefetchEndpoint?.();
    registration.activate();

    await expect(registration.ready()).rejects.toThrow("Plugin Runner stopped before connection");
    expect(closeOutbound).toHaveBeenCalled();

    await registration.release("detach");
  });
});
