import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { definePlugin } from "../src/define-plugin.js";
import {
  createRequest,
  isJsonRpcResponse,
  JsonRpcCallError,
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
        id: "test.mcp-broker",
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Test MCP Broker",
        description: "Test MCP broker plugin",
        author: "Test",
        categories: ["connector"],
        capabilities: ["mcp.broker.provide"],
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

describe("worker-rpc-host MCP broker handlers", () => {
  it("advertises and dispatches all 4 mcp.broker.provide RPC handlers", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const plugin = definePlugin({
      async setup() {},
      async onGetMcpBrokerIdentity(params) {
        calls.push({ method: "getMcpBrokerIdentity", params });
        return {
          configured: true,
          instanceId: "inst-mcp-1",
          environment: "production",
          brokerBaseUrl: "https://broker.example.test",
          credentialGeneration: "gen-sha256-v1",
        };
      },
      async onSyncMcpClientMirror(params) {
        calls.push({ method: "syncMcpClientMirror", params });
        return {
          mcpClientMirror: {
            complete: false,
            nextSequence: 0,
            receivedRecords: 0,
          },
        };
      },
      async onSyncMcpRevocationIndex(params) {
        calls.push({ method: "syncMcpRevocationIndex", params });
        return {
          mcpRevocationIndex: {
            complete: false,
            baseRevision: -1,
          },
        };
      },
      async onVerifyMcpSubscriptionAuthority(params) {
        calls.push({ method: "verifyMcpSubscriptionAuthority", params });
        return {
          authority: {
            version: 1,
            stackId: "stack-1",
            instanceId: "inst-mcp-1",
          },
        };
      },
    });

    const harness = createRpcHarness(plugin);
    try {
      const init = await harness.initialize();
      expect(init.ok).toBe(true);
      expect(init.supportedMethods).toEqual(
        expect.arrayContaining([
          "getMcpBrokerIdentity",
          "syncMcpClientMirror",
          "syncMcpRevocationIndex",
          "verifyMcpSubscriptionAuthority",
        ]),
      );

      const identityRes = await harness.call("getMcpBrokerIdentity", {});
      expect("result" in identityRes && identityRes.result).toEqual({
        configured: true,
        instanceId: "inst-mcp-1",
        environment: "production",
        brokerBaseUrl: "https://broker.example.test",
        credentialGeneration: "gen-sha256-v1",
      });

      const mirrorRes = await harness.call("syncMcpClientMirror", {
        subject: "instance-client-metadata",
        companyId: "instance-client-metadata",
        serialized: JSON.stringify({ operation: "begin" }),
      });
      expect("result" in mirrorRes && mirrorRes.result).toEqual({
        mcpClientMirror: { complete: false, nextSequence: 0, receivedRecords: 0 },
      });

      const revocationRes = await harness.call("syncMcpRevocationIndex", {
        subject: "user-1",
        companyId: "company-1",
        serialized: JSON.stringify({ operation: "begin" }),
      });
      expect("result" in revocationRes && revocationRes.result).toEqual({
        mcpRevocationIndex: { complete: false, baseRevision: -1 },
      });

      const verifyRes = await harness.call("verifyMcpSubscriptionAuthority", {
        subject: "user-1",
        companyId: "company-1",
        serialized: JSON.stringify({ proof: "opaque-proof", resource: "https://tenant.example.test/mcp/runner" }),
      });
      expect("result" in verifyRes && verifyRes.result).toEqual({
        authority: { version: 1, stackId: "stack-1", instanceId: "inst-mcp-1" },
      });
      expect(calls).toHaveLength(4);
    } finally {
      harness.stop();
    }
  });

  it("returns METHOD_NOT_IMPLEMENTED when optional MCP broker handlers are omitted", async () => {
    const plugin = definePlugin({ async setup() {} });
    const harness = createRpcHarness(plugin);
    try {
      const init = await harness.initialize();
      for (const method of [
        "getMcpBrokerIdentity",
        "syncMcpClientMirror",
        "syncMcpRevocationIndex",
        "verifyMcpSubscriptionAuthority",
      ] as const) {
        expect(init.supportedMethods).not.toContain(method);
        const res = await harness.call(method, {});
        expect("error" in res && res.error?.code).toBe(PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED);
      }
    } finally {
      harness.stop();
    }
  });

  it("strips raw error messages and secrets from MCP broker failures while keeping fixed protocol metadata", async () => {
    const leakedDeviceKey = "device_key_secret_must_never_leak_1234567890";
    const leakedProof = "bearer_proof_secret_must_never_leak_0987654321";
    const retryAtIso = "2099-01-01T00:05:00.000Z";
    const plugin = definePlugin({
      async setup() {},
      async onSyncMcpClientMirror() {
        throw Object.assign(new Error(`Mirror failed with deviceKey=${leakedDeviceKey}`), {
          brokerErrorCode: "CONNECTOR_REQUEST_FAILED",
          status: 429,
          retryAt: retryAtIso,
          brokerReason: "RATE_LIMITED",
          extraSecret: leakedDeviceKey,
        });
      },
      async onSyncMcpRevocationIndex() {
        throw new JsonRpcCallError({
          code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
          message: `Revocation failed with key=${leakedDeviceKey}`,
          data: {
            code: "CONNECTOR_REQUEST_FAILED",
            status: 501,
            brokerReason: "INVALID_REQUEST",
            secretLeak: leakedDeviceKey,
          },
        });
      },
      async onVerifyMcpSubscriptionAuthority() {
        throw new Error(`Unexpected proof error: ${leakedProof}`);
      },
    });
    const harness = createRpcHarness(plugin);
    try {
      await harness.initialize();

      const mirrorRes = await harness.call("syncMcpClientMirror", {
        subject: "instance-client-metadata",
        companyId: "instance-client-metadata",
        serialized: JSON.stringify({ deviceKey: leakedDeviceKey }),
      });
      expect(JSON.stringify(mirrorRes)).not.toContain(leakedDeviceKey);
      expect("error" in mirrorRes && mirrorRes.error).toEqual({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "MCP broker error (CONNECTOR_REQUEST_FAILED)",
        data: {
          mcpBrokerError: true,
          brokerErrorCode: "CONNECTOR_REQUEST_FAILED",
          status: 429,
          retryAt: Date.parse(retryAtIso),
          brokerReason: "RATE_LIMITED",
        },
      });

      const revocationRes = await harness.call("syncMcpRevocationIndex", {
        subject: "user-1",
        companyId: "company-1",
        serialized: JSON.stringify({ key: leakedDeviceKey }),
      });
      expect(JSON.stringify(revocationRes)).not.toContain(leakedDeviceKey);
      expect("error" in revocationRes && revocationRes.error).toEqual({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "MCP broker error (CONNECTOR_REQUEST_FAILED)",
        data: {
          mcpBrokerError: true,
          brokerErrorCode: "CONNECTOR_REQUEST_FAILED",
          status: 501,
          brokerReason: "INVALID_REQUEST",
        },
      });

      const verifyRes = await harness.call("verifyMcpSubscriptionAuthority", {
        subject: "user-1",
        companyId: "company-1",
        serialized: JSON.stringify({ proof: leakedProof }),
      });
      expect(JSON.stringify(verifyRes)).not.toContain(leakedProof);
      expect("error" in verifyRes && verifyRes.error).toEqual({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "MCP broker operation failed",
      });
    } finally {
      harness.stop();
    }
  });
});
