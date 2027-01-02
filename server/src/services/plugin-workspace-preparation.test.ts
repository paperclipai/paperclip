import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { invokeWorkspaceProvider } from "./plugin-workspace-preparation.js";
import {
  findRetryableWorkspaceStorageSetupCode,
  findWorkspaceProviderFailure,
  workspaceProviderCallFailure,
} from "./workspace-provider-failure.js";

const pluginId = randomUUID();
const projectId = randomUUID();
const executionWorkspaceId = randomUUID();
const sourceId = randomUUID();

const request = {
  pluginId,
  companyId: randomUUID(),
  projectId,
  executionWorkspaceId,
  operationId: "a".repeat(64),
  generation: 0,
  runId: randomUUID(),
  agentId: randomUUID(),
  operation: {
    kind: "prepare" as const,
    source: { id: sourceId, revision: "rev-1", repoUrl: null, repoRef: null, defaultRef: null },
    mode: "isolated_workspace" as const,
    strategy: "git_worktree" as const,
    branchName: "task-branch",
    baseRef: null,
    existing: null,
  },
};

const prepared = {
  kind: "prepared",
  binding: { pluginId, projectId, executionWorkspaceId, projectWorkspaceId: sourceId, sourceRevision: "rev-1", workspaceRef: "provider:checkout" },
  branchName: "task-branch",
  baseSha: "b".repeat(40),
  created: false,
  branchCreatedByRuntime: true,
};

const rpcTimeout = () => new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: "timed out after 15000ms" });

function workers(answers: Array<() => unknown>) {
  const submits: Array<{ operationId: string; phase: string; deadline: string }> = [];
  return {
    submits,
    workers: {
      getWorker: () => ({ supportedMethods: ["workspaceOperation", "workspacePrepare"] }),
      call: async (_pluginId: string, method: string, params: { operationId: string; phase: string; deadline: string }) => {
        expect(method).toBe("workspacePrepare");
        submits.push({ operationId: params.operationId, phase: params.phase, deadline: params.deadline });
        const answer = answers.shift();
        if (!answer) throw new Error("unexpected extra workspace call");
        return answer();
      },
    } as never,
  };
}

describe("invokeWorkspaceProvider polled prepare submit", () => {
  it("resubmits the same operation after a submit that got no reply in time", async () => {
    const fake = workers([() => { throw rpcTimeout(); }, () => prepared]);

    await expect(invokeWorkspaceProvider(fake.workers, request)).resolves.toMatchObject({ kind: "prepared" });

    expect(fake.submits).toHaveLength(2);
    expect(fake.submits.map(call => call.phase)).toEqual(["submit", "submit"]);
    expect(new Set(fake.submits.map(call => call.operationId))).toEqual(new Set([request.operationId]));
  });

  it("stops resubmitting after a bounded number of timed-out submits", async () => {
    const fake = workers([() => { throw rpcTimeout(); }, () => { throw rpcTimeout(); }, () => { throw rpcTimeout(); }]);

    const failure = await invokeWorkspaceProvider(fake.workers, request).catch((error: unknown) => error);

    expect(workspaceProviderCallFailure(failure).kind).toBe("timeout");
    expect(fake.submits).toHaveLength(3);
  });

  it("does not resubmit a submit that failed for a reason other than a timeout", async () => {
    const fake = workers([() => { throw new Error("reply lost"); }]);

    const failure = await invokeWorkspaceProvider(fake.workers, request).catch((error: unknown) => error);

    expect(fake.submits).toHaveLength(1);
    expect(workspaceProviderCallFailure(failure).kind).toBe("transport");
  });
});

describe("invokeWorkspaceProvider polled prepare deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends a prepare still pending at its deadline to the bounded setup retry", async () => {
    vi.useFakeTimers();
    const deadline = new Date(Date.now() + 3_000).toISOString();
    const fake = workers(Array.from({ length: 10 }, () => () => ({ kind: "pending", deadline })));

    const outcome = invokeWorkspaceProvider(fake.workers, request).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const failure = await outcome;

    expect(findWorkspaceProviderFailure(failure)?.summary()).toEqual({ kind: "timeout", reason: "deadline_exceeded", retryable: true });
    expect((failure as Error).message).toBe("Workspace storage operation expired; retry the same workspace");
    expect(findRetryableWorkspaceStorageSetupCode(new Error("setup failed", { cause: failure }))).toBe("workspace_storage_incomplete");
    expect(fake.submits[0]?.phase).toBe("submit");
    expect(fake.submits.slice(1).every(call => call.phase === "poll" && call.deadline === deadline)).toBe(true);
  });
});

describe("invokeWorkspaceProvider poll pacing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("avoids adding a full 1000ms idle gap after slow submit/poll RPCs", async () => {
    vi.useFakeTimers();
    const callStarts: number[] = [];
    const deadline = new Date(Date.now() + 60_000).toISOString();
    let callIndex = 0;

    const fakeWorkers = {
      getWorker: () => ({ supportedMethods: ["workspaceOperation", "workspacePrepare"] }),
      call: async (_pluginId: string, _method: string, params: { phase: string }) => {
        callStarts.push(Date.now());
        const idx = callIndex++;
        if (idx === 0) {
          expect(params.phase).toBe("submit");
          await new Promise((resolve) => setTimeout(resolve, 1_200));
          return { kind: "pending", deadline };
        }
        if (idx === 1) {
          expect(params.phase).toBe("poll");
          await new Promise((resolve) => setTimeout(resolve, 1_200));
          return { kind: "pending", deadline };
        }
        expect(params.phase).toBe("poll");
        return prepared;
      },
    } as never;

    const pending = invokeWorkspaceProvider(fakeWorkers, request);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toMatchObject({ kind: "prepared" });
    expect(callStarts).toHaveLength(3);
    expect(callStarts[1]! - callStarts[0]!).toBeLessThan(1_500);
    expect(callStarts[2]! - callStarts[1]!).toBeLessThan(1_500);
  });

  it("preserves the 1000ms minimum poll interval when RPCs return quickly", async () => {
    vi.useFakeTimers();
    const callStarts: number[] = [];
    const deadline = new Date(Date.now() + 60_000).toISOString();
    let callIndex = 0;

    const fakeWorkers = {
      getWorker: () => ({ supportedMethods: ["workspaceOperation", "workspacePrepare"] }),
      call: async () => {
        callStarts.push(Date.now());
        const idx = callIndex++;
        if (idx < 2) return { kind: "pending", deadline };
        return prepared;
      },
    } as never;

    const pending = invokeWorkspaceProvider(fakeWorkers, request);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toMatchObject({ kind: "prepared" });
    expect(callStarts).toHaveLength(3);
    expect(callStarts[1]! - callStarts[0]!).toBeGreaterThanOrEqual(1_000);
    expect(callStarts[2]! - callStarts[1]!).toBeGreaterThanOrEqual(1_000);
  });

  it("keeps full 1000ms backoff after a retryable transport error during polling", async () => {
    vi.useFakeTimers();
    const callStarts: number[] = [];
    const deadline = new Date(Date.now() + 60_000).toISOString();
    let callIndex = 0;

    const fakeWorkers = {
      getWorker: () => ({ supportedMethods: ["workspaceOperation", "workspacePrepare"] }),
      call: async () => {
        callStarts.push(Date.now());
        const idx = callIndex++;
        if (idx === 0) return { kind: "pending", deadline };
        if (idx === 1) {
          await new Promise((resolve) => setTimeout(resolve, 1_200));
          throw new Error("worker temporarily unreachable");
        }
        return prepared;
      },
    } as never;

    const pending = invokeWorkspaceProvider(fakeWorkers, request);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toMatchObject({ kind: "prepared" });
    expect(callStarts).toHaveLength(3);
    expect(callStarts[2]! - callStarts[1]!).toBeGreaterThanOrEqual(2_200);
  });

  it("preserves the 1000ms first-poll gap after a timed-out submit followed by a fast pending submit", async () => {
    vi.useFakeTimers();
    const callStarts: number[] = [];
    const deadline = new Date(Date.now() + 60_000).toISOString();
    let callIndex = 0;

    const fakeWorkers = {
      getWorker: () => ({ supportedMethods: ["workspaceOperation", "workspacePrepare"] }),
      call: async (_pluginId: string, _method: string, params: { phase: string }) => {
        callStarts.push(Date.now());
        const idx = callIndex++;
        if (idx === 0) {
          expect(params.phase).toBe("submit");
          await new Promise((resolve) => setTimeout(resolve, 15_000));
          throw rpcTimeout();
        }
        if (idx === 1) {
          expect(params.phase).toBe("submit");
          return { kind: "pending", deadline };
        }
        expect(params.phase).toBe("poll");
        return prepared;
      },
    } as never;

    const pending = invokeWorkspaceProvider(fakeWorkers, request);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toMatchObject({ kind: "prepared" });
    expect(callStarts).toHaveLength(3);
    expect(callStarts[2]! - callStarts[1]!).toBeGreaterThanOrEqual(1_000);
  });
});
