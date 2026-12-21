import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { definePlugin } from "../src/define-plugin.js";
import {
  createRequest,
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
        id: "test.oauth-broker",
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Test OAuth Broker",
        description: "Test OAuth broker plugin",
        author: "Test",
        categories: ["connector"],
        capabilities: ["oauth.broker.provide"],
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

describe("worker-rpc-host OAuth broker handlers", () => {
  it("advertises and dispatches all 6 oauth.broker.provide RPC handlers", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const plugin = definePlugin({
      async setup() {},
      async onGetOAuthBrokerStatus(params) {
        calls.push({ method: "getOAuthBrokerStatus", params });
        return {
          configured: true,
          status: "active",
          confirmed: true,
          brokerBaseUrl: "https://broker.example.test",
          capabilities: ["gmail.draft", "slack.manager"],
          mcpOAuthRelay: {
            version: 1,
            callbackUrl: "https://broker.example.test/v1/connector/oauth/mcp/callback",
            clientMetadataUrl: "https://broker.example.test/v1/connector/oauth/mcp/client-metadata",
          },
          slackManagerAppId: "A12345678",
        };
      },
      async onStartBrokerAuthorization(params) {
        calls.push({ method: "startBrokerAuthorization", params });
        return {
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=abc",
          handoff: {
            kind: "paperclip_cloud",
            session: "handoff_session_token_1234567890",
            handoffPath: "/cloud/oauth/handoff",
            reauthPath: "/cloud/oauth/reauth",
          },
          expiresAt: "2099-01-01T00:10:00.000Z",
        };
      },
      async onStartMcpOAuthRelaySession(params) {
        calls.push({ method: "startMcpOAuthRelaySession", params });
        return {
          state: "relay_state_token_1234567890",
          callbackUrl: "https://broker.example.test/v1/connector/oauth/mcp/callback",
          expiresAt: "2099-01-01T00:10:00.000Z",
        };
      },
      async onClaimBrokerCredentials(params) {
        calls.push({ method: "claimBrokerCredentials", params });
        if (params.profile === "mcp.oauth_relay") {
          return {
            kind: "mcp_oauth_callback",
            v: 1,
            redirectUri: "https://broker.example.test/v1/connector/oauth/mcp/callback",
            code: "mcp-auth-code",
            subject: params.subject,
            companyId: params.companyId,
            instanceId: "inst-1",
            environment: "production",
            provider: "mcp",
            profile: "mcp.oauth_relay",
            scopes: [],
          };
        }
        return {
          kind: "credentials",
          v: 1,
          accessToken: "ya29.claimed-access",
          refreshToken: "1//claimed-refresh",
          tokenType: "Bearer",
          accessTokenExpiresAt: "2099-01-01T01:00:00.000Z",
          refreshTokenExpiresAt: null,
          scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          subject: params.subject,
          companyId: params.companyId,
          instanceId: "inst-1",
          environment: "production",
          provider: "google",
          profile: params.profile,
        };
      },
      async onRefreshBrokerCredentials(params) {
        calls.push({ method: "refreshBrokerCredentials", params });
        return {
          v: 1,
          accessToken: "ya29.refreshed-access",
          refreshToken: null,
          tokenType: "Bearer",
          accessTokenExpiresAt: "2099-01-01T02:00:00.000Z",
          refreshTokenExpiresAt: null,
          scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          subject: params.subject,
          companyId: params.companyId,
          instanceId: "inst-1",
          environment: "production",
          provider: "google",
          profile: params.profile,
        };
      },
      async onRevokeBrokerToken(params) {
        calls.push({ method: "revokeBrokerToken", params });
        return { outcome: "revoked" };
      },
    });

    const harness = createRpcHarness(plugin);
    try {
      const init = await harness.initialize();
      expect(init.ok).toBe(true);
      expect(init.supportedMethods).toEqual(
        expect.arrayContaining([
          "getOAuthBrokerStatus",
          "startBrokerAuthorization",
          "startMcpOAuthRelaySession",
          "claimBrokerCredentials",
          "refreshBrokerCredentials",
          "revokeBrokerToken",
        ]),
      );

      const statusRes = await harness.call("getOAuthBrokerStatus", { companyId: "co-1" });
      expect("result" in statusRes && statusRes.result).toMatchObject({
        configured: true,
        status: "active",
        slackManagerAppId: "A12345678",
      });

      const startRes = await harness.call("startBrokerAuthorization", {
        subject: "user-1",
        companyId: "co-1",
        profile: "gmail.draft",
        returnUri: "https://tenant.example/api/tools/oauth/cloud-connector/callback",
        returnState: "state-123",
      });
      expect("result" in startRes && startRes.result).toMatchObject({
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=abc",
      });

      const relayRes = await harness.call("startMcpOAuthRelaySession", {
        subject: "user-1",
        companyId: "co-1",
        returnUri: "https://tenant.example/api/tools/oauth/callback",
        returnState: "state-456",
      });
      expect("result" in relayRes && relayRes.result).toMatchObject({
        state: "relay_state_token_1234567890",
      });

      const claimRes = await harness.call("claimBrokerCredentials", {
        subject: "user-1",
        companyId: "co-1",
        profile: "gmail.draft",
        claimId: "claim-1",
        redemptionId: "state-123",
      });
      expect("result" in claimRes && claimRes.result).toMatchObject({
        accessToken: "ya29.claimed-access",
        refreshToken: "1//claimed-refresh",
      });

      const relayClaimRes = await harness.call("claimBrokerCredentials", {
        subject: "user-1",
        companyId: "co-1",
        profile: "mcp.oauth_relay",
        claimId: "claim-2",
        redemptionId: "state-456",
      });
      expect("result" in relayClaimRes && relayClaimRes.result).toMatchObject({
        kind: "mcp_oauth_callback",
        code: "mcp-auth-code",
      });

      const refreshRes = await harness.call("refreshBrokerCredentials", {
        subject: "user-1",
        companyId: "co-1",
        profile: "gmail.draft",
        refreshToken: "1//old-refresh",
      });
      expect("result" in refreshRes && refreshRes.result).toMatchObject({
        accessToken: "ya29.refreshed-access",
      });

      const revokeRes = await harness.call("revokeBrokerToken", {
        subject: "user-1",
        companyId: "co-1",
        profile: "gmail.draft",
        token: "1//old-refresh",
      });
      expect("result" in revokeRes && revokeRes.result).toEqual({ outcome: "revoked" });
      expect(calls).toHaveLength(7);
    } finally {
      harness.stop();
    }
  });

  it("returns METHOD_NOT_IMPLEMENTED when optional OAuth broker handlers are omitted", async () => {
    const plugin = definePlugin({ async setup() {} });
    const harness = createRpcHarness(plugin);
    try {
      const init = await harness.initialize();
      expect(init.supportedMethods).not.toContain("getOAuthBrokerStatus");
      for (const method of [
        "getOAuthBrokerStatus",
        "startBrokerAuthorization",
        "startMcpOAuthRelaySession",
        "claimBrokerCredentials",
        "refreshBrokerCredentials",
        "revokeBrokerToken",
      ] as const) {
        const res = await harness.call(method, {});
        expect("error" in res && res.error?.code).toBe(PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED);
      }
    } finally {
      harness.stop();
    }
  });

  it("strips raw error messages and secrets from OAuth broker failures while keeping fixed protocol metadata", async () => {
    const leakedToken = "ya29.super-secret-token-value-must-not-leak";
    const plugin = definePlugin({
      async setup() {},
      async onRefreshBrokerCredentials() {
        const err = Object.assign(new Error(`Upstream failed for token=${leakedToken}`), {
          brokerErrorCode: "REAUTHORIZATION_REQUIRED",
          status: 409,
          brokerReason: "PROVIDER_REAUTHORIZATION_REQUIRED",
          extraSecret: leakedToken,
        });
        throw err;
      },
      async onRevokeBrokerToken() {
        throw new Error(`Unexpected failure with ${leakedToken}`);
      },
    });
    const harness = createRpcHarness(plugin);
    try {
      await harness.initialize();
      const refreshRes = await harness.call("refreshBrokerCredentials", {
        subject: "user-1",
        companyId: "co-1",
        profile: "gmail.draft",
        refreshToken: leakedToken,
      });
      expect("error" in refreshRes).toBe(true);
      const serializedRefresh = JSON.stringify(refreshRes);
      expect(serializedRefresh).not.toContain(leakedToken);
      if ("error" in refreshRes && refreshRes.error) {
        expect(refreshRes.error.message).toBe("OAuth broker error (REAUTHORIZATION_REQUIRED)");
        expect(refreshRes.error.data).toEqual({
          oauthBrokerError: true,
          brokerErrorCode: "REAUTHORIZATION_REQUIRED",
          status: 409,
          brokerReason: "PROVIDER_REAUTHORIZATION_REQUIRED",
        });
      }

      const revokeRes = await harness.call("revokeBrokerToken", {
        subject: "user-1",
        companyId: "co-1",
        profile: "gmail.draft",
        token: leakedToken,
      });
      expect(JSON.stringify(revokeRes)).not.toContain(leakedToken);
      expect("error" in revokeRes && Boolean(revokeRes.error)).toBe(true);
      if ("error" in revokeRes && revokeRes.error) {
        expect(revokeRes.error.message).toBe("OAuth broker operation failed");
        expect(revokeRes.error.data).toBeUndefined();
      }
    } finally {
      harness.stop();
    }
  });
});
