import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import {
  definePlugin,
  startWorkerRpcHost,
  createRequest,
  parseMessage,
  serializeMessage,
  isJsonRpcResponse,
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  type JsonRpcResponse,
} from "../src/index.js";

describe("worker-rpc-host webhook broker structured error forwarding", () => {
  it("preserves sanitized status, brokerReason, retryAt, code, and brokerErrorCode across all webhook broker RPC methods", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines = createInterface({ input: stdout });
    const retryAtIso = "2099-01-01T00:00:00.000Z";
    const retryAtMs = Date.parse(retryAtIso);

    const plugin = definePlugin({
      async setup() {},
      async onSetWebhookBinding() {
        throw new JsonRpcCallError({
          code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
          message: "binding denied",
          data: {
            status: 403,
            brokerReason: "SLACK_ENROLLMENT_FORBIDDEN",
            retryAt: retryAtIso,
            code: "CONNECTOR_REQUEST_FAILED",
            secretLeak: "ghu_must_be_stripped",
          },
        });
      },
      async onLeaseBrokerEvents() {
        throw new JsonRpcCallError({
          code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
          message: "rate limited",
          data: {
            status: 429,
            brokerReason: "RATE_LIMITED",
            retryAt: retryAtMs,
            brokerErrorCode: "CONNECTOR_REQUEST_FAILED",
            authorization: "Bearer must-not-leak",
          },
        });
      },
      async onAcknowledgeBrokerEvents() {
        throw new JsonRpcCallError({
          code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
          message: "ack conflict",
          data: {
            status: 409,
            brokerReason: "SLACK_FORM_CUSTODY_CHANGED",
            retryAt: retryAtIso,
          },
        });
      },
      async onRunChannelBrokerOperation() {
        throw new JsonRpcCallError({
          code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
          message: "enrollment rejected",
          data: {
            status: 403,
            brokerReason: "SLACK_ENROLLMENT_FORBIDDEN",
            retryAt: retryAtIso,
            signingSecret: "must_be_stripped",
          },
        });
      },
    });

    const worker = startWorkerRpcHost({ plugin, stdin, stdout });
    let nextId = 1;
    function call(method: string, params: unknown) {
      const id = `wb-err-${nextId++}`;
      const response = new Promise<JsonRpcResponse>((resolve) => {
        const handler = (line: string) => {
          const message = parseMessage(line);
          if (isJsonRpcResponse(message) && message.id === id) {
            lines.off("line", handler);
            resolve(message);
          }
        };
        lines.on("line", handler);
      });
      stdin.write(serializeMessage(createRequest(method, params, id)));
      return response;
    }

    try {
      await call("initialize", {
        manifest: {
          id: "test.webhook-broker-errors",
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Webhook Broker Errors",
          description: "Tests structured error data forwarding",
          author: "Tests",
          categories: ["connector"],
          capabilities: ["webhooks.broker.provide"],
          entrypoints: { worker: "worker.js" },
        },
        config: {},
        instanceInfo: { instanceId: "inst-err", hostVersion: "1.0.0" },
        apiVersion: 1,
        databaseNamespace: null,
      });

      const bindResp = await call("setWebhookBinding", {
        subject: "user-1",
        companyId: "company-1",
        id: "bind_1",
        installationId: "42",
        connectionId: "conn-1",
        grantId: "grant-1",
        active: true,
        accessToken: "tok_test",
      });
      expect(bindResp).toMatchObject({
        error: {
          code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
          message: "binding denied",
          data: {
            status: 403,
            brokerReason: "SLACK_ENROLLMENT_FORBIDDEN",
            retryAt: retryAtIso,
            code: "CONNECTOR_REQUEST_FAILED",
          },
        },
      });
      expect("secretLeak" in ((bindResp as { error?: { data?: Record<string, unknown> } }).error?.data ?? {})).toBe(false);

      const leaseResp = await call("leaseBrokerEvents", {
        subject: "user-1",
        companyId: "company-1",
        eventWakeVersion: 1,
      });
      expect(leaseResp).toMatchObject({
        error: {
          code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
          data: {
            status: 429,
            brokerReason: "RATE_LIMITED",
            retryAt: retryAtMs,
            brokerErrorCode: "CONNECTOR_REQUEST_FAILED",
          },
        },
      });
      expect("authorization" in ((leaseResp as { error?: { data?: Record<string, unknown> } }).error?.data ?? {})).toBe(false);

      const ackResp = await call("acknowledgeBrokerEvents", {
        subject: "user-1",
        companyId: "company-1",
        leaseId: "lease-1",
        deliveryIds: ["evt_1"],
        includeFormReceipts: false,
      });
      expect(ackResp).toMatchObject({
        error: {
          code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
          data: {
            status: 409,
            brokerReason: "SLACK_FORM_CUSTODY_CHANGED",
            retryAt: retryAtIso,
          },
        },
      });

      const channelResp = await call("runChannelBrokerOperation", {
        channel: "slack-events",
        subject: "user-1",
        companyId: "company-1",
        operation: { kind: "enrollment", enrollment: { active: true } },
      });
      expect(channelResp).toMatchObject({
        error: {
          code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
          data: {
            status: 403,
            brokerReason: "SLACK_ENROLLMENT_FORBIDDEN",
            retryAt: retryAtIso,
          },
        },
      });
      expect("signingSecret" in ((channelResp as { error?: { data?: Record<string, unknown> } }).error?.data ?? {})).toBe(false);
    } finally {
      worker.stop();
      lines.close();
      stdin.destroy();
      stdout.destroy();
    }
  });
});
