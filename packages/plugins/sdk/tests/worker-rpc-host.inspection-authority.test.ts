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
        id: "test.inspection-authority",
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Test Inspection Authority",
        description: "Test inspection authority plugin",
        author: "Test",
        categories: ["connector"],
        capabilities: ["inspection.authority.provide"],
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

describe("worker-rpc-host inspection authority handlers", () => {
  it("advertises and dispatches all 3 inspection.authority.provide RPC handlers", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const plugin = definePlugin({
      async setup() {},
      async onAuthorizeInspectionRead(params) {
        calls.push({ method: "authorizeInspectionRead", params });
        return {
          allowed: true,
          scopedCompanyId: params.query.companyId ?? null,
          maxResponseBytes: 512 * 1024,
          audit: {
            grantId: "grant-1",
            requestId: "req-1",
            subjectId: "operator-1",
            runId: "run-1",
            keyId: "key-1",
          },
        };
      },
      async onAuthorizeInspectionLiveness(params) {
        calls.push({ method: "authorizeInspectionLiveness", params });
        return {
          allowed: true,
          audit: {
            requestId: "live-req-1",
            subjectId: "operator-1",
          },
        };
      },
      async onFormatInspectionResponse(params) {
        calls.push({ method: "formatInspectionResponse", params });
        return {
          contentType: "application/json",
          body: { formatted: true, data: params.result },
        };
      },
    });

    const harness = createRpcHarness(plugin);
    try {
      const init = await harness.initialize();
      expect(init.ok).toBe(true);
      expect(init.supportedMethods).toEqual(
        expect.arrayContaining([
          "authorizeInspectionRead",
          "authorizeInspectionLiveness",
          "formatInspectionResponse",
        ]),
      );

      const readRes = await harness.call("authorizeInspectionRead", {
        requestPath: "/read",
        query: { operation: "get", resource: "companies", companyId: "comp-1", resourceId: "comp-1" },
        canonicalQuery: '{"companyId":"comp-1","operation":"get","resource":"companies","resourceId":"comp-1"}',
        headers: { "x-inspection-permit": "signed.jwt.token" },
      });
      expect("result" in readRes && readRes.result).toEqual({
        allowed: true,
        scopedCompanyId: "comp-1",
        maxResponseBytes: 512 * 1024,
        audit: {
          grantId: "grant-1",
          requestId: "req-1",
          subjectId: "operator-1",
          runId: "run-1",
          keyId: "key-1",
        },
      });

      const liveRes = await harness.call("authorizeInspectionLiveness", {
        requestPath: "/run-liveness",
        target: {
          companyId: "11111111-1111-1111-1111-111111111111",
          agentId: "22222222-2222-2222-2222-222222222222",
          runId: "33333333-3333-3333-3333-333333333333",
        },
        canonicalTarget: '{"agentId":"22222222-2222-2222-2222-222222222222","companyId":"11111111-1111-1111-1111-111111111111","runId":"33333333-3333-3333-3333-333333333333"}',
        headers: { "x-inspection-permit": "signed.liveness.token" },
      });
      expect("result" in liveRes && liveRes.result).toEqual({
        allowed: true,
        audit: {
          requestId: "live-req-1",
          subjectId: "operator-1",
        },
      });

      const fmtRes = await harness.call("formatInspectionResponse", {
        requestPath: "/read",
        query: { operation: "get", resource: "companies", companyId: "comp-1", resourceId: "comp-1" },
        result: { id: "comp-1", name: "Acme" },
        maxResponseBytes: 1024 * 1024,
      });
      expect("result" in fmtRes && fmtRes.result).toEqual({
        contentType: "application/json",
        body: { formatted: true, data: { id: "comp-1", name: "Acme" } },
      });

      expect(calls.map((entry) => entry.method)).toEqual([
        "authorizeInspectionRead",
        "authorizeInspectionLiveness",
        "formatInspectionResponse",
      ]);
    } finally {
      harness.stop();
    }
  });

  it("strips raw error messages and data when inspection authority handlers throw", async () => {
    const plugin = definePlugin({
      async setup() {},
      async onAuthorizeInspectionRead() {
        throw Object.assign(
          new Error("verify failed for permit=secret-permit-jwt-xyz"),
          { data: { permit: "secret-permit-jwt-xyz" } },
        );
      },
      async onAuthorizeInspectionLiveness() {
        throw Object.assign(
          new Error("liveness verify failed for token=secret-liveness-jwt-abc"),
          { data: { token: "secret-liveness-jwt-abc" } },
        );
      },
      async onFormatInspectionResponse() {
        throw Object.assign(
          new Error("formatter failed on tenant-sensitive-payload"),
          { data: { leaked: "tenant-sensitive-payload" } },
        );
      },
    });

    const harness = createRpcHarness(plugin);
    try {
      await harness.initialize();

      const readRes = await harness.call("authorizeInspectionRead", {
        requestPath: "/read",
        query: { operation: "list", resource: "companies" },
        canonicalQuery: '{"operation":"list","resource":"companies"}',
        headers: {},
      });
      expect(isJsonRpcErrorResponse(readRes)).toBe(true);
      if (isJsonRpcErrorResponse(readRes)) {
        expect(readRes.error.code).toBe(PLUGIN_RPC_ERROR_CODES.WORKER_ERROR);
        expect(readRes.error.message).toBe("Inspection authorization failed");
        expect(readRes.error.message).not.toContain("secret-permit-jwt-xyz");
        expect(readRes.error.data).toBeUndefined();
      }

      const liveRes = await harness.call("authorizeInspectionLiveness", {
        requestPath: "/run-liveness",
        target: {
          companyId: "11111111-1111-1111-1111-111111111111",
          agentId: "22222222-2222-2222-2222-222222222222",
          runId: "33333333-3333-3333-3333-333333333333",
        },
        canonicalTarget: "{}",
        headers: {},
      });
      expect(isJsonRpcErrorResponse(liveRes)).toBe(true);
      if (isJsonRpcErrorResponse(liveRes)) {
        expect(liveRes.error.code).toBe(PLUGIN_RPC_ERROR_CODES.WORKER_ERROR);
        expect(liveRes.error.message).toBe("Inspection authorization failed");
        expect(liveRes.error.message).not.toContain("secret-liveness-jwt-abc");
        expect(liveRes.error.data).toBeUndefined();
      }

      const fmtRes = await harness.call("formatInspectionResponse", {
        requestPath: "/read",
        query: { operation: "list", resource: "companies" },
        result: { items: [] },
        maxResponseBytes: 4096,
      });
      expect(isJsonRpcErrorResponse(fmtRes)).toBe(true);
      if (isJsonRpcErrorResponse(fmtRes)) {
        expect(fmtRes.error.code).toBe(PLUGIN_RPC_ERROR_CODES.WORKER_ERROR);
        expect(fmtRes.error.message).toBe("Inspection response formatting failed");
        expect(fmtRes.error.message).not.toContain("tenant-sensitive-payload");
        expect(fmtRes.error.data).toBeUndefined();
      }
    } finally {
      harness.stop();
    }
  });

  it("returns METHOD_NOT_IMPLEMENTED when optional inspection authority handlers are omitted", async () => {
    const plugin = definePlugin({
      async setup() {},
    });

    const harness = createRpcHarness(plugin);
    try {
      const init = await harness.initialize();
      expect(init.supportedMethods).not.toContain("authorizeInspectionRead");
      expect(init.supportedMethods).not.toContain("authorizeInspectionLiveness");
      expect(init.supportedMethods).not.toContain("formatInspectionResponse");

      for (const method of [
        "authorizeInspectionRead",
        "authorizeInspectionLiveness",
        "formatInspectionResponse",
      ] as const) {
        const res = await harness.call(method, {});
        expect(isJsonRpcErrorResponse(res)).toBe(true);
        if (isJsonRpcErrorResponse(res)) {
          expect(res.error.code).toBe(PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED);
        }
      }
    } finally {
      harness.stop();
    }
  });
});
