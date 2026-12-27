import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { definePlugin } from "../src/define-plugin.js";
import {
  createRequest,
  isJsonRpcErrorResponse,
  isJsonRpcResponse,
  parseMessage,
  PLUGIN_RPC_ERROR_CODES,
  serializeMessage,
  type HostToWorkerMethodName,
  type JsonRpcResponse,
} from "../src/protocol.js";
import { startWorkerRpcHost } from "../src/worker-rpc-host.js";

function createRpcHarness(plugin: ReturnType<typeof definePlugin>) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const pending = new Map<string | number, (response: JsonRpcResponse) => void>();
  let nextId = 1;

  const rl = createInterface({ input: stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const message = parseMessage(trimmed);
    if (isJsonRpcResponse(message) && message.id !== null) {
      const resolve = pending.get(message.id);
      if (resolve) {
        pending.delete(message.id);
        resolve(message);
      }
    }
  });

  const host = startWorkerRpcHost({ plugin, stdin, stdout });

  async function call<M extends HostToWorkerMethodName>(
    method: M,
    params: unknown,
  ): Promise<JsonRpcResponse> {
    const id = nextId++;
    const responsePromise = new Promise<JsonRpcResponse>((resolve) => {
      pending.set(id, resolve);
    });
    stdin.write(serializeMessage(createRequest(method, params, id)));
    return responsePromise;
  }

  async function initialize() {
    const response = await call("initialize", {
      manifest: {
        id: "test.trial-inference",
        apiVersion: 1,
        version: "0.2.0",
        displayName: "Test Trial Inference Provider",
        description: "Test managed trial inference plugin",
        author: "Test",
        categories: ["connector"],
        capabilities: ["ai.trial.provide"],
        entrypoints: { worker: "./worker.js" },
      },
      config: {},
      instanceInfo: { instanceId: "inst-1", hostVersion: "1.0.0" },
      apiVersion: 1,
    });
    if ("error" in response && response.error) throw new Error(response.error.message);
    return response.result as { ok: boolean; supportedMethods?: string[] };
  }

  return {
    call,
    initialize,
    stop() {
      rl.close();
      host.stop();
      stdin.end();
      stdout.end();
    },
  };
}

describe("worker-rpc-host trial inference handlers", () => {
  it("advertises and dispatches all 4 ai.trial.provide RPC handlers", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const plugin = definePlugin({
      async setup() {},
      async onGetTrialInferenceStatus(params) {
        calls.push({ method: "getTrialInferenceStatus", params });
        return {
          enabled: true,
          exhausted: false,
          exhaustReason: null,
          model: "openrouter/openai/gpt-6-luna",
          fastResponseModel: "openai/gpt-5.4-nano",
          remainingBudgetUsd: 0.85,
          limitUsd: 1.0,
          usageUsd: 0.15,
          resetAt: null,
          requiresModelForWork: false,
          providerLabel: "Paperclip Starter",
        };
      },
      async onResolveTrialInferenceCredentials(params) {
        calls.push({ method: "resolveTrialInferenceCredentials", params });
        return {
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-or-v1-ephemeral-secret",
          model: "openrouter/openai/gpt-6-luna",
          expiresAt: "2099-01-01T00:00:00.000Z",
          headers: { "x-trial-provider": "managed" },
        };
      },
      async onMarkTrialInferenceExhausted(params) {
        calls.push({ method: "markTrialInferenceExhausted", params });
        return { acknowledged: true };
      },
      async onNotifyTrialAgentsMigrated(params) {
        calls.push({ method: "notifyTrialAgentsMigrated", params });
        return { acknowledged: true };
      },
    });

    const harness = createRpcHarness(plugin);
    try {
      const init = await harness.initialize();
      expect(init.ok).toBe(true);
      expect(init.supportedMethods).toEqual(
        expect.arrayContaining([
          "getTrialInferenceStatus",
          "resolveTrialInferenceCredentials",
          "markTrialInferenceExhausted",
          "notifyTrialAgentsMigrated",
        ]),
      );

      const statusRes = await harness.call("getTrialInferenceStatus", {
        companyId: "company-1",
        refreshUsage: true,
      });
      expect("result" in statusRes && statusRes.result).toMatchObject({
        enabled: true,
        exhausted: false,
        model: "openrouter/openai/gpt-6-luna",
        remainingBudgetUsd: 0.85,
        limitUsd: 1.0,
        usageUsd: 0.15,
      });

      const credRes = await harness.call("resolveTrialInferenceCredentials", {
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-1",
        purpose: "runtime",
      });
      expect("result" in credRes && credRes.result).toMatchObject({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-v1-ephemeral-secret",
        model: "openrouter/openai/gpt-6-luna",
      });

      const exhaustedRes = await harness.call("markTrialInferenceExhausted", {
        companyId: "company-1",
        reason: "openrouter_http_402",
        statusCode: 402,
      });
      expect("result" in exhaustedRes && exhaustedRes.result).toEqual({ acknowledged: true });

      const migratedRes = await harness.call("notifyTrialAgentsMigrated", {
        companyId: "company-1",
        agentIds: ["agent-1", "agent-2"],
      });
      expect("result" in migratedRes && migratedRes.result).toEqual({ acknowledged: true });

      expect(calls.map((entry) => entry.method)).toEqual([
        "getTrialInferenceStatus",
        "resolveTrialInferenceCredentials",
        "markTrialInferenceExhausted",
        "notifyTrialAgentsMigrated",
      ]);
    } finally {
      harness.stop();
    }
  });

  it("strips raw error messages and data when resolveTrialInferenceCredentials throws", async () => {
    const plugin = definePlugin({
      async setup() {},
      async onResolveTrialInferenceCredentials() {
        throw Object.assign(
          new Error("upstream failed with apiKey=sk-or-v1-super-secret-value"),
          { data: { apiKey: "sk-or-v1-super-secret-value" } },
        );
      },
    });

    const harness = createRpcHarness(plugin);
    try {
      await harness.initialize();
      const res = await harness.call("resolveTrialInferenceCredentials", {
        companyId: "company-1",
        purpose: "runtime",
      });
      expect(isJsonRpcErrorResponse(res)).toBe(true);
      if (!isJsonRpcErrorResponse(res)) {
        throw new Error("Expected JSON-RPC error response");
      }
      expect(res.error.code).toBe(PLUGIN_RPC_ERROR_CODES.WORKER_ERROR);
      expect(res.error.message).toBe("Trial inference credential resolution failed");
      expect(res.error.message).not.toContain("sk-or-v1-super-secret-value");
      expect(res.error.data).toBeUndefined();
    } finally {
      harness.stop();
    }
  });

  it("returns METHOD_NOT_IMPLEMENTED when optional trial inference handlers are omitted", async () => {
    const plugin = definePlugin({
      async setup() {},
    });

    const harness = createRpcHarness(plugin);
    try {
      const init = await harness.initialize();
      expect(init.supportedMethods).not.toContain("getTrialInferenceStatus");
      expect(init.supportedMethods).not.toContain("resolveTrialInferenceCredentials");
      expect(init.supportedMethods).not.toContain("markTrialInferenceExhausted");
      expect(init.supportedMethods).not.toContain("notifyTrialAgentsMigrated");

      const res = await harness.call("getTrialInferenceStatus", { companyId: "company-1" });
      expect(isJsonRpcErrorResponse(res)).toBe(true);
      if (!isJsonRpcErrorResponse(res)) {
        throw new Error("Expected JSON-RPC error response");
      }
      expect(res.error.code).toBe(PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED);
    } finally {
      harness.stop();
    }
  });
});
