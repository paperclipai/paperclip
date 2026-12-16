import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { invokeWorkspaceProvider } from "./plugin-workspace-preparation.js";
import { workspaceProviderCallFailure } from "./workspace-provider-failure.js";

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
