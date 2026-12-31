import { describe, expect, it, vi } from "vitest";
import type { DurablePrpControlPlane, DurableRecoveryIdentity } from "../../vendor/paperclip-runner/index.js";
import { createPluginRunnerTaskOwner } from "./plugin-runner-task.js";

const ingress = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../../realtime/runner-prp-outbound.js", () => ({ connectRunnerPrpIngress: ingress.connect }));

function makeIdentity(runId: string): DurableRecoveryIdentity {
  return {
    runnerInstanceId: "runner-1",
    environmentLeaseId: "lease-1",
    runId,
    normalizedSessionId: "session-1",
    turnId: `turn-${runId}`,
    itemId: `item-${runId}`,
  };
}

function makeOwner() {
  const adoptIdentity = makeIdentity("run-1");
  const nextIdentity = makeIdentity("run-2");
  const owner = createPluginRunnerTaskOwner({
    task: async (rawOperation) => {
      const operation = rawOperation as { kind?: string };
      if (operation.kind === "prepare") {
        return {
          kind: "prepared",
          taskId: "task-1",
          projectAuthChecked: true,
          launch: {
            configurationId: "cfg-1",
            requirementsDigest: `sha256:${"a".repeat(64)}`,
            provider: { kind: "codex" },
          },
        };
      }
      if (operation.kind === "connection") {
        return {
          kind: "connection",
          taskId: "task-1",
          endpoint: {
            kind: "authenticated_websocket",
            websocketUrl: "wss://runner.example.invalid/connect",
            secretHeaders: [],
            generation: "gen-1",
          },
        };
      }
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task-1", phase: "running", executionStopped: false, sessionStateAvailable: false };
      }
      if (operation.kind === "read_state") {
        return {
          kind: "state",
          taskId: "task-1",
          state: {
            schema: "paperclip.runner.durable.state.v1",
            ...adoptIdentity,
            lifecycle: "ready",
          },
        };
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    },
    taskId: "task-1",
    projectIds: ["00000000-0000-4000-8000-000000000001"],
    harness: "codex",
    adoptIdentity,
    warmTaskVersion: 1,
    projectAuthCheckVersion: 1,
    accountIdentity: "acct-1",
  });
  return { owner, adoptIdentity, nextIdentity };
}

describe("plugin runner task activation overlap and error precedence", () => {
  it("overlaps previousOutbound.close() with replacement connectRunnerPrpIngress and resolves only after both settle", async () => {
    ingress.connect.mockReset();
    let resolvePrevClose!: () => void;
    const prevClose = new Promise<void>((resolve) => {
      resolvePrevClose = resolve;
    });
    let resolveNextReady!: () => void;
    const nextReady = new Promise<void>((resolve) => {
      resolveNextReady = resolve;
    });
    const prevCloseSpy = vi.fn(() => prevClose);
    ingress.connect
      .mockReturnValueOnce({
        ready: Promise.resolve(),
        failure: new Promise<never>(() => undefined),
        quiesce: vi.fn(),
        close: prevCloseSpy,
      })
      .mockReturnValueOnce({
        ready: nextReady,
        failure: new Promise<never>(() => undefined),
        quiesce: vi.fn(),
        close: vi.fn(async () => undefined),
      });

    const { owner, adoptIdentity, nextIdentity } = makeOwner();
    const authority = {} as DurablePrpControlPlane;
    const reg1 = await owner.registration(authority, adoptIdentity.runId, undefined, adoptIdentity);
    reg1.activate();
    await reg1.ready();

    await owner.driver.prepareLaunch!({
      schema: "paperclip.runner.launch-requirements.v1",
      identity: nextIdentity,
      provider: "codex",
      model: "fixture",
      instructions: "Core policy",
      runtimeContext: null,
      settings: {},
      approvalPolicy: "never",
      readOnly: false,
      preparedConversation: false,
      includeCollaborationModeInstructions: false,
    });

    const reg2 = await owner.registration(authority, nextIdentity.runId, undefined, nextIdentity);
    reg2.activate();
    await vi.waitFor(() => expect(ingress.connect).toHaveBeenCalledTimes(2));
    expect(prevCloseSpy).toHaveBeenCalledOnce();

    let reg2Settled = false;
    const reg2Ready = reg2.ready().then(() => {
      reg2Settled = true;
    });
    resolveNextReady();
    await Promise.resolve();
    await Promise.resolve();
    expect(reg2Settled).toBe(false);

    resolvePrevClose();
    await reg2Ready;
    expect(reg2Settled).toBe(true);
  });

  it("rethrows outbound.ready error before previousClose error when both reject", async () => {
    ingress.connect.mockReset();
    const prevClose = Promise.reject(new Error("previous_close_failed"));
    const nextReady = Promise.reject(new Error("replacement_ready_failed"));
    void prevClose.catch(() => undefined);
    void nextReady.catch(() => undefined);
    ingress.connect
      .mockReturnValueOnce({
        ready: Promise.resolve(),
        failure: new Promise<never>(() => undefined),
        quiesce: vi.fn(),
        close: vi.fn(() => prevClose),
      })
      .mockReturnValueOnce({
        ready: nextReady,
        failure: new Promise<never>(() => undefined),
        quiesce: vi.fn(),
        close: vi.fn(async () => undefined),
      });

    const { owner, adoptIdentity, nextIdentity } = makeOwner();
    const authority = {} as DurablePrpControlPlane;
    const reg1 = await owner.registration(authority, adoptIdentity.runId, undefined, adoptIdentity);
    reg1.activate();
    await reg1.ready();
    await owner.driver.prepareLaunch!({
      schema: "paperclip.runner.launch-requirements.v1",
      identity: nextIdentity,
      provider: "codex",
      model: "fixture",
      instructions: "Core policy",
      runtimeContext: null,
      settings: {},
      approvalPolicy: "never",
      readOnly: false,
      preparedConversation: false,
      includeCollaborationModeInstructions: false,
    });

    const reg2 = await owner.registration(authority, nextIdentity.runId, undefined, nextIdentity);
    reg2.activate();
    await expect(reg2.ready()).rejects.toThrow("replacement_ready_failed");
  });

  it("rethrows previousClose error when replacement ready resolves and only close rejects", async () => {
    ingress.connect.mockReset();
    const prevClose = Promise.reject(new Error("previous_close_only_failed"));
    void prevClose.catch(() => undefined);
    ingress.connect
      .mockReturnValueOnce({
        ready: Promise.resolve(),
        failure: new Promise<never>(() => undefined),
        quiesce: vi.fn(),
        close: vi.fn(() => prevClose),
      })
      .mockReturnValueOnce({
        ready: Promise.resolve(),
        failure: new Promise<never>(() => undefined),
        quiesce: vi.fn(),
        close: vi.fn(async () => undefined),
      });

    const { owner, adoptIdentity, nextIdentity } = makeOwner();
    const authority = {} as DurablePrpControlPlane;
    const reg1 = await owner.registration(authority, adoptIdentity.runId, undefined, adoptIdentity);
    reg1.activate();
    await reg1.ready();
    await owner.driver.prepareLaunch!({
      schema: "paperclip.runner.launch-requirements.v1",
      identity: nextIdentity,
      provider: "codex",
      model: "fixture",
      instructions: "Core policy",
      runtimeContext: null,
      settings: {},
      approvalPolicy: "never",
      readOnly: false,
      preparedConversation: false,
      includeCollaborationModeInstructions: false,
    });

    const reg2 = await owner.registration(authority, nextIdentity.runId, undefined, nextIdentity);
    reg2.activate();
    await expect(reg2.ready()).rejects.toThrow("previous_close_only_failed");
  });

  it("transfers reconnect status probing to the successor registration on in-place warm socket handoff", async () => {
    ingress.connect.mockReset();
    let capturedOnStateChange: ((state: "connecting" | "authenticated" | "reconnecting") => void) | undefined;
    const closeSpy = vi.fn(async () => undefined);
    ingress.connect.mockImplementationOnce((opts: { onStateChange?: typeof capturedOnStateChange }) => {
      capturedOnStateChange = opts.onStateChange;
      return {
        ready: Promise.resolve(),
        failure: new Promise<never>(() => undefined),
        quiesce: vi.fn(),
        close: closeSpy,
      };
    });

    const run1Identity = makeIdentity("run-1");
    const run2Identity = makeIdentity("run-2");
    let statusCallsAfterHandoff = 0;
    let handoffComplete = false;
    const owner = createPluginRunnerTaskOwner({
      task: async (rawOperation) => {
        const operation = rawOperation as { kind?: string };
        if (operation.kind === "prepare") {
          return {
            kind: "prepared",
            taskId: "task-1",
            projectAuthChecked: true,
            launch: {
              configurationId: "cfg-1",
              requirementsDigest: `sha256:${"a".repeat(64)}`,
              provider: { kind: "codex" },
            },
          };
        }
        if (operation.kind === "submit") {
          return { kind: "accepted", taskId: "task-1" };
        }
        if (operation.kind === "connection") {
          return {
            kind: "connection",
            taskId: "task-1",
            endpoint: {
              kind: "authenticated_websocket",
              websocketUrl: "wss://runner.example.invalid/connect",
              secretHeaders: [],
              generation: "gen-1",
            },
          };
        }
        if (operation.kind === "status") {
          if (handoffComplete) {
            statusCallsAfterHandoff += 1;
            return {
              kind: "status",
              taskId: "task-1",
              phase: "failed",
              executionStopped: true,
              exitCode: 1,
              sessionStateAvailable: false,
            };
          }
          return {
            kind: "status",
            taskId: "task-1",
            phase: "running",
            executionStopped: false,
            sessionStateAvailable: false,
          };
        }
        if (operation.kind === "read_state") {
          return {
            kind: "state",
            taskId: "task-1",
            state: {
              schema: "paperclip.runner.durable.state.v1",
              ...run1Identity,
              lifecycle: "failed",
            },
          };
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      },
      taskId: "task-1",
      projectIds: ["00000000-0000-4000-8000-000000000001"],
      harness: "codex",
      warmTaskVersion: 1,
      projectAuthCheckVersion: 1,
      accountIdentity: "acct-1",
    });

    await owner.driver.prepareLaunch!({
      schema: "paperclip.runner.launch-requirements.v1",
      identity: run1Identity,
      provider: "codex",
      model: "fixture",
      instructions: "Core policy",
      runtimeContext: null,
      settings: {},
      approvalPolicy: "never",
      readOnly: false,
      preparedConversation: false,
      includeCollaborationModeInstructions: false,
    });
    const authority = {
      supportsInPlaceWarmRotation: () => true,
    } as unknown as DurablePrpControlPlane;
    const reg1 = await owner.registration(authority, run1Identity.runId, undefined, run1Identity);
    const launched = owner.driver.runnerProcessLauncher!({
      command: "paperclip-runner",
      args: [],
      cwd: "/tmp",
      environment: {},
      nativeRunner: {
        identity: run1Identity,
        ticket: "ticket-1",
        diagnosticsDirectory: "/tmp/diag",
        stateDirectory: "/tmp/state",
        runnerVersion: "0.3.0",
        runnerDigest: `sha256:${"a".repeat(64)}`,
        maxOutboxBytes: 262144,
        p0ReserveBytes: 65536,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      },
    } as never);
    reg1.activate();
    await reg1.ready();
    capturedOnStateChange?.("authenticated");

    const reg2 = await owner.registration(authority, run2Identity.runId, undefined, run2Identity);
    reg2.activate();
    await reg2.ready();
    await reg1.release();
    expect(ingress.connect).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();

    handoffComplete = true;
    capturedOnStateChange?.("reconnecting");
    await vi.waitFor(() => expect(statusCallsAfterHandoff).toBe(1));
    await expect(launched.completion).resolves.toMatchObject({ code: 1 });
  });
});
