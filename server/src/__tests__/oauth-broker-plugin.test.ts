import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  type HostToWorkerMethodName,
} from "@paperclipai/plugin-sdk";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import {
  LEGACY_OAUTH_BROKER_ID,
  pluginOAuthBrokerId,
  resolveOAuthBrokerCapabilities,
  resolveOAuthBrokerConnector,
  resolveOAuthBrokerMcpRelayConfig,
} from "../services/oauth-broker-plugin.js";
import {
  decodeCloudConnectorBrokerId,
  decodeOAuthStateCodeVerifier,
  encodeCloudConnectorCodeVerifier,
  encodeRelayedOAuthCodeVerifier,
} from "../services/tool-access/oauth/relay-state.js";
import {
  GMAIL_CONNECTOR_SCOPES,
  PaperclipCloudConnectorError,
  type PaperclipCloudConnector,
} from "../services/paperclip-cloud-connector.js";
import {
  isSensitivePluginRpcMethod,
  sanitizeSensitiveRpcError,
  type PluginWorkerManager,
} from "../services/plugin-worker-manager.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const PLUGIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLUGIN_KEY = "paperclip-cloud.plugin-cloud-connectors";
const BROKER_BASE_URL = "https://my.paperclip.app";

type FakeDbState = {
  plugins: Array<{
    id: string;
    pluginKey: string;
    status: string;
    installOrder: number | null;
    installedAt: Date;
    manifestJson: { capabilities: string[] };
  }>;
  companySettings: Array<{
    pluginId: string;
    companyId: string;
    enabled: boolean;
  }>;
  configs: Array<{
    id: string;
    pluginId: string;
    companyId: string;
  }>;
};

function collectSqlParamStrings(node: unknown, out: Set<string>, seen = new WeakSet<object>()): void {
  if (!node || typeof node !== "object") return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectSqlParamStrings(item, out, seen);
    return;
  }
  const rec = node as Record<string, unknown>;
  if ("value" in rec && typeof rec.value === "string") {
    out.add(rec.value);
  }
  if ("queryChunks" in rec && Array.isArray(rec.queryChunks)) {
    collectSqlParamStrings(rec.queryChunks, out, seen);
  }
}

function createFakeDb(state: FakeDbState): Db {
  const select = () => ({
    from(table: unknown) {
      let rows: unknown[] = [];
      if (table === plugins) {
        rows = state.plugins.filter((row) => row.status === "ready");
      } else if (table === pluginCompanySettings) {
        rows = state.companySettings;
      } else if (table === pluginConfig) {
        rows = state.configs;
      }
      const chain = {
        where(cond: unknown) {
          const params = new Set<string>();
          collectSqlParamStrings(cond, params);
          if (table === pluginCompanySettings) {
            rows = state.companySettings.filter(
              (r) => params.has(r.pluginId) && params.has(r.companyId),
            );
          } else if (table === pluginConfig) {
            rows = state.configs.filter(
              (r) => params.has(r.pluginId) && params.has(r.companyId),
            );
          }
          return chain;
        },
        orderBy() {
          return chain;
        },
        limit(n: number) {
          rows = rows.slice(0, n);
          return chain;
        },
        then<TResult1 = unknown, TResult2 = never>(
          onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) {
          return Promise.resolve(rows).then(onfulfilled, onrejected);
        },
      };
      return chain;
    },
  });
  return { select } as unknown as Db;
}

function createFakeWorkerManager(
  pluginId: string,
  handler: (method: HostToWorkerMethodName, params: unknown, timeoutMs?: number) => Promise<unknown>,
  options: { running?: boolean; supportedMethods?: string[] } = {},
): { manager: PluginWorkerManager; calls: Array<{ method: string; params: unknown }> } {
  const calls: Array<{ method: string; params: unknown }> = [];
  const running = options.running ?? true;
  const supportedMethods = options.supportedMethods ?? [
    "getOAuthBrokerStatus",
    "startBrokerAuthorization",
    "startMcpOAuthRelaySession",
    "claimBrokerCredentials",
    "refreshBrokerCredentials",
    "revokeBrokerToken",
  ];
  const manager = {
    isRunning: (id: string) => running && id === pluginId,
    getWorker: (id: string) => (id === pluginId ? { supportedMethods } : undefined),
    call: async (id: string, method: HostToWorkerMethodName, params: unknown, timeoutMs?: number) => {
      if (id !== pluginId) throw new Error(`unexpected plugin id ${id}`);
      calls.push({ method, params });
      return handler(method, params, timeoutMs);
    },
  } as unknown as PluginWorkerManager;
  return { manager, calls };
}

function createLegacySpyConnector(): {
  connector: PaperclipCloudConnector;
  called: string[];
} {
  const called: string[] = [];
  const connector = {
    getCapabilities: async () => {
      called.push("getCapabilities");
      return ["gmail.draft"];
    },
    getSlackManagerAppId: async () => {
      called.push("getSlackManagerAppId");
      return "ALEGACY01";
    },
    getInstanceStatus: async () => {
      called.push("getInstanceStatus");
      return "active";
    },
    getConfirmedInstanceStatus: async () => {
      called.push("getConfirmedInstanceStatus");
      return "active";
    },
    startAuthorization: async () => {
      called.push("startAuthorization");
      return {
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?legacy=1",
        expiresAt: "2099-01-01T00:10:00.000Z",
      };
    },
    claim: async () => {
      called.push("claim");
      return {
        v: 1 as const,
        accessToken: "legacy-access",
        refreshToken: "legacy-refresh",
        tokenType: "Bearer",
        accessTokenExpiresAt: "2099-01-01T01:00:00.000Z",
        refreshTokenExpiresAt: null,
        scopes: [...GMAIL_CONNECTOR_SCOPES],
        subject: "user-1",
        companyId: COMPANY_A,
        instanceId: "inst-legacy",
        environment: "production" as const,
        provider: "google" as const,
        profile: "gmail.draft",
      };
    },
    refresh: async () => {
      called.push("refresh");
      return {
        v: 1 as const,
        accessToken: "legacy-refreshed",
        refreshToken: null,
        tokenType: "Bearer",
        accessTokenExpiresAt: "2099-01-01T02:00:00.000Z",
        refreshTokenExpiresAt: null,
        scopes: [...GMAIL_CONNECTOR_SCOPES],
        subject: "user-1",
        companyId: COMPANY_A,
        instanceId: "inst-legacy",
        environment: "production" as const,
        provider: "google" as const,
        profile: "gmail.draft",
      };
    },
    revoke: async () => {
      called.push("revoke");
      return { outcome: "revoked" as const };
    },
    mcpOAuthRelay: {
      getConfig: async () => {
        called.push("mcpOAuthRelay.getConfig");
        return {
          version: 1 as const,
          callbackUrl: "https://my.paperclip.app/v1/connector/oauth/mcp/callback",
          clientMetadataUrl: null,
        };
      },
      startSession: async () => {
        called.push("mcpOAuthRelay.startSession");
        return {
          state: "legacy_relay_state_12345678",
          callbackUrl: "https://my.paperclip.app/v1/connector/oauth/mcp/callback",
          expiresAt: "2099-01-01T00:10:00.000Z",
        };
      },
      claim: async () => {
        called.push("mcpOAuthRelay.claim");
        return {
          v: 1 as const,
          kind: "mcp_oauth_callback" as const,
          redirectUri: "https://my.paperclip.app/v1/connector/oauth/mcp/callback",
          code: "legacy-code",
          subject: "user-1",
          companyId: COMPANY_A,
          instanceId: "inst-legacy",
          environment: "production",
          provider: "mcp" as const,
          profile: "mcp.oauth_relay" as const,
          scopes: [],
        };
      },
    },
  } as unknown as PaperclipCloudConnector;
  return { connector, called };
}

function defaultBrokerHandler(method: HostToWorkerMethodName, params: unknown) {
  switch (method) {
    case "getOAuthBrokerStatus":
      return Promise.resolve({
        configured: true,
        status: "active",
        confirmed: true,
        brokerBaseUrl: BROKER_BASE_URL,
        capabilities: ["gmail.draft", "slack.manager"],
        mcpOAuthRelay: {
          version: 1,
          callbackUrl: `${BROKER_BASE_URL}/v1/connector/oauth/mcp/callback`,
          clientMetadataUrl: `${BROKER_BASE_URL}/v1/connector/oauth/mcp/client-metadata`,
        },
        slackManagerAppId: "APLUGIN01",
        instanceIdentity: { instanceId: "inst-plugin", environment: "production" },
      });
    case "startBrokerAuthorization":
      return Promise.resolve({
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?plugin=1",
        handoff: {
          kind: "tenant_background",
          session: "plugin_handoff_session_1234567890",
          handoffPath: "/cloud/handoff",
        },
        expiresAt: "2099-01-01T00:10:00.000Z",
      });
    case "startMcpOAuthRelaySession":
      return Promise.resolve({
        state: "plugin_relay_state_1234567890",
        callbackUrl: `${BROKER_BASE_URL}/v1/connector/oauth/mcp/callback`,
        expiresAt: "2099-01-01T00:10:00.000Z",
      });
    case "claimBrokerCredentials": {
      const input = params as { subject: string; companyId: string; profile: string };
      if (input.profile === "mcp.oauth_relay") {
        return Promise.resolve({
          kind: "mcp_oauth_callback",
          v: 1,
          redirectUri: `${BROKER_BASE_URL}/v1/connector/oauth/mcp/callback`,
          code: "plugin-mcp-code",
          subject: input.subject,
          companyId: input.companyId,
          instanceId: "inst-plugin",
          environment: "production",
          provider: "mcp",
          profile: "mcp.oauth_relay",
          scopes: [],
        });
      }
      return Promise.resolve({
        kind: "credentials",
        v: 1,
        accessToken: "plugin-access-token",
        refreshToken: "plugin-refresh-token",
        tokenType: "Bearer",
        accessTokenExpiresAt: "2099-01-01T01:00:00.000Z",
        refreshTokenExpiresAt: null,
        scopes: [...GMAIL_CONNECTOR_SCOPES],
        subject: input.subject,
        companyId: input.companyId,
        instanceId: "inst-plugin",
        environment: "production",
        provider: "google",
        profile: input.profile,
      });
    }
    case "refreshBrokerCredentials": {
      const input = params as { subject: string; companyId: string; profile: string };
      return Promise.resolve({
        v: 1,
        accessToken: "plugin-refreshed-token",
        refreshToken: null,
        tokenType: "Bearer",
        accessTokenExpiresAt: "2099-01-01T02:00:00.000Z",
        refreshTokenExpiresAt: null,
        scopes: [...GMAIL_CONNECTOR_SCOPES],
        subject: input.subject,
        companyId: input.companyId,
        instanceId: "inst-plugin",
        environment: "production",
        provider: "google",
        profile: input.profile,
      });
    }
    case "revokeBrokerToken":
      return Promise.resolve({ outcome: "revoked" });
    default:
      throw new Error(`Unexpected RPC ${method}`);
  }
}

describe("oauth-broker-plugin resolution and adapter", () => {
  it("routes all OAuth and MCP relay operations through an active configured plugin and skips legacy", async () => {
    const db = createFakeDb({
      plugins: [{
        id: PLUGIN_ID,
        pluginKey: PLUGIN_KEY,
        status: "ready",
        installOrder: 1,
        installedAt: new Date("2026-01-01T00:00:00.000Z"),
        manifestJson: { capabilities: ["oauth.broker.provide"] },
      }],
      companySettings: [{ pluginId: PLUGIN_ID, companyId: COMPANY_A, enabled: true }],
      configs: [{ id: "cfg-1", pluginId: PLUGIN_ID, companyId: COMPANY_A }],
    });
    const { manager, calls } = createFakeWorkerManager(PLUGIN_ID, defaultBrokerHandler);
    const legacy = createLegacySpyConnector();

    const connector = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: manager,
      legacyConnector: legacy.connector,
      env: {},
    });
    expect(connector).not.toBeNull();

    expect(await connector!.getCapabilities()).toEqual(["gmail.draft", "slack.manager"]);
    expect(await connector!.getSlackManagerAppId()).toBe("APLUGIN01");
    expect(await connector!.mcpOAuthRelay!.getConfig()).toEqual({
      version: 1,
      callbackUrl: `${BROKER_BASE_URL}/v1/connector/oauth/mcp/callback`,
      clientMetadataUrl: `${BROKER_BASE_URL}/v1/connector/oauth/mcp/client-metadata`,
    });

    const start = await connector!.startAuthorization({
      subject: "user-1",
      companyId: COMPANY_A,
      profile: "gmail.draft",
      returnUri: "https://tenant.example/api/tools/oauth/cloud-connector/callback",
      returnState: "state-abc",
    });
    expect(start).toEqual({
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?plugin=1",
      expiresAt: "2099-01-01T00:10:00.000Z",
      handoff: {
        kind: "tenant_background",
        session: "plugin_handoff_session_1234567890",
        handoffPath: "/cloud/handoff",
      },
    });
    expect(connector!.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));

    const relaySession = await connector!.mcpOAuthRelay!.startSession({
      subject: "user-1",
      companyId: COMPANY_A,
      returnUri: "https://tenant.example/api/tools/oauth/callback",
      returnState: "state-def",
    });
    expect(relaySession.state).toBe("plugin_relay_state_1234567890");

    const claimed = await connector!.claim({
      subject: "user-1",
      companyId: COMPANY_A,
      profile: "gmail.draft",
      claimId: "claim-1",
      redemptionId: "state-abc",
    });
    expect(claimed.accessToken).toBe("plugin-access-token");

    const relayClaim = await connector!.mcpOAuthRelay!.claim({
      subject: "user-1",
      companyId: COMPANY_A,
      claimId: "claim-2",
      redemptionId: "state-def",
    });
    expect(relayClaim.code).toBe("plugin-mcp-code");

    const refreshed = await connector!.refresh({
      subject: "user-1",
      companyId: COMPANY_A,
      profile: "gmail.draft",
      refreshToken: "plugin-refresh-token",
    });
    expect(refreshed.accessToken).toBe("plugin-refreshed-token");

    const revoked = await connector!.revoke({
      subject: "user-1",
      companyId: COMPANY_A,
      profile: "gmail.draft",
      token: "plugin-refresh-token",
    });
    expect(revoked).toEqual({ outcome: "revoked" });

    expect(legacy.called).toEqual([]);
    expect(calls.map((c) => c.method)).toContain("startBrokerAuthorization");
    expect(calls.map((c) => c.method)).toContain("claimBrokerCredentials");
    expect(calls.map((c) => c.method)).toContain("refreshBrokerCredentials");
    expect(calls.map((c) => c.method)).toContain("revokeBrokerToken");
  });

  it("fails closed to legacy when pluginCompanySettings.enabled is false or third-party plugin has no company config", async () => {
    const dbDisabled = createFakeDb({
      plugins: [{
        id: PLUGIN_ID,
        pluginKey: PLUGIN_KEY,
        status: "ready",
        installOrder: 1,
        installedAt: new Date("2026-01-01T00:00:00.000Z"),
        manifestJson: { capabilities: ["oauth.broker.provide"] },
      }],
      companySettings: [{ pluginId: PLUGIN_ID, companyId: COMPANY_A, enabled: false }],
      configs: [{ id: "cfg-1", pluginId: PLUGIN_ID, companyId: COMPANY_A }],
    });
    const { manager, calls } = createFakeWorkerManager(PLUGIN_ID, defaultBrokerHandler);
    const legacy = createLegacySpyConnector();

    const disabledConnector = await resolveOAuthBrokerConnector(dbDisabled, {
      companyId: COMPANY_A,
      pluginWorkerManager: manager,
      legacyConnector: legacy.connector,
      env: {},
    });
    expect(disabledConnector).toBe(legacy.connector);
    expect(calls).toEqual([]);

    // Unconfigured third-party plugin (no pluginConfig for COMPANY_A, no PAPERCLIP_MANAGED_CONFIG)
    const dbUnconfiguredThirdParty = createFakeDb({
      plugins: [{
        id: PLUGIN_ID,
        pluginKey: "third-party.untrusted-oauth-broker",
        status: "ready",
        installOrder: 1,
        installedAt: new Date("2026-01-01T00:00:00.000Z"),
        manifestJson: { capabilities: ["oauth.broker.provide"] },
      }],
      companySettings: [],
      configs: [],
    });
    const fallbackConnector = await resolveOAuthBrokerConnector(dbUnconfiguredThirdParty, {
      companyId: COMPANY_A,
      pluginWorkerManager: manager,
      legacyConnector: legacy.connector,
      env: {},
    });
    expect(fallbackConnector).toBe(legacy.connector);
    expect(calls).toEqual([]);
  });

  it("honors PAPERCLIP_MANAGED_CONFIG enabledCompanies via verified distribution catalog and falls back when unconfigured", async () => {
    const db = createFakeDb({
      plugins: [{
        id: PLUGIN_ID, pluginKey: PLUGIN_KEY, status: "ready", installOrder: 1,
        installedAt: new Date("2026-01-01T00:00:00.000Z"), manifestJson: { capabilities: ["oauth.broker.provide"] },
      }],
      companySettings: [],
      configs: [],
    });
    const root = await mkdtemp(path.join(tmpdir(), "oauth-broker-catalog-"));
    try {
      const dir = path.join(root, "distribution", "cloud-connectors");
      await mkdir(path.join(dir, "dist"), { recursive: true });
      await writeFile(path.join(dir, "package.json"), JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }));
      await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
      await writeFile(path.join(dir, "dist/worker.js"), "export {};");
      await writeFile(path.join(root, "distribution/catalog.json"), JSON.stringify({
        schemaVersion: 1,
        plugins: [{ key: "cloud-connectors", pluginKey: PLUGIN_KEY, version: "1.0.0", directory: "cloud-connectors", digest: distributionBundleDigest(dir) }],
      }));
      const managedEnv = {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
        PAPERCLIP_MANAGED_CONFIG: JSON.stringify({
          v: 1, mode: "cloud", catalogVersion: "2026.720.0", features: {},
          plugins: { autoInstall: ["cloud-connectors"], enabledCompanies: { "cloud-connectors": [COMPANY_A] } },
        }),
      };
      const { manager } = createFakeWorkerManager(PLUGIN_ID, defaultBrokerHandler);
      const legacy = createLegacySpyConnector();

      // Allowed company uses plugin
      const capsA = await resolveOAuthBrokerCapabilities(db, { companyId: COMPANY_A, pluginWorkerManager: manager, env: managedEnv });
      expect(capsA).toEqual(["gmail.draft", "slack.manager"]);
      const relayA = await resolveOAuthBrokerMcpRelayConfig(db, { companyId: COMPANY_A, pluginWorkerManager: manager, env: managedEnv });
      expect(relayA?.callbackUrl).toBe(`${BROKER_BASE_URL}/v1/connector/oauth/mcp/callback`);

      // Disallowed company fails closed to legacy
      const connB = await resolveOAuthBrokerConnector(db, { companyId: COMPANY_B, pluginWorkerManager: manager, legacyConnector: legacy.connector, env: managedEnv });
      expect(connB).toBe(legacy.connector);

      // Plugin returning configured=false falls back to legacy for rolling upgrades
      const unconfiguredWorker = createFakeWorkerManager(PLUGIN_ID, async () => ({ configured: false, status: "unconfigured", capabilities: [] }));
      const rollingFallback = await resolveOAuthBrokerConnector(db, { companyId: COMPANY_A, pluginWorkerManager: unconfiguredWorker.manager, legacyConnector: legacy.connector, env: managedEnv });
      expect(rollingFallback).toBe(legacy.connector);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malicious URLs, unsafe handoff paths, mismatched bindings, and prototype pollution from worker", async () => {
    const db = createFakeDb({
      plugins: [{
        id: PLUGIN_ID,
        pluginKey: PLUGIN_KEY,
        status: "ready",
        installOrder: 1,
        installedAt: new Date("2026-01-01T00:00:00.000Z"),
        manifestJson: { capabilities: ["oauth.broker.provide"] },
      }],
      companySettings: [],
      configs: [{ id: "cfg-1", pluginId: PLUGIN_ID, companyId: COMPANY_A }],
    });

    const badUrlWorker = createFakeWorkerManager(PLUGIN_ID, async (method) => {
      if (method === "getOAuthBrokerStatus") {
        return { configured: true, status: "active", brokerBaseUrl: BROKER_BASE_URL, capabilities: ["gmail.draft"] };
      }
      if (method === "startBrokerAuthorization") {
        return {
          authorizationUrl: "https://evil.example/phish",
          expiresAt: "2099-01-01T00:10:00.000Z",
        };
      }
      if (method === "claimBrokerCredentials") {
        return {
          v: 1,
          accessToken: "tok",
          refreshToken: "ref",
          tokenType: "Bearer",
          accessTokenExpiresAt: null,
          refreshTokenExpiresAt: null,
          scopes: [...GMAIL_CONNECTOR_SCOPES],
          subject: "wrong-user",
          companyId: COMPANY_A,
          instanceId: "inst-1",
          environment: "production",
          provider: "google",
          profile: "gmail.draft",
        };
      }
      if (method === "refreshBrokerCredentials") {
        return JSON.parse(
          '{"__proto__":{"polluted":true},"v":1,"accessToken":"tok","refreshToken":null,"tokenType":"Bearer","accessTokenExpiresAt":null,"refreshTokenExpiresAt":null,"scopes":[],"subject":"user-1","companyId":"' + COMPANY_A + '","instanceId":"inst-1","environment":"production","provider":"google","profile":"gmail.draft"}',
        );
      }
      throw new Error("unexpected");
    });

    const connector = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: badUrlWorker.manager,
      legacyConnector: null,
      env: {},
    });
    expect(connector).not.toBeNull();

    await expect(
      connector!.startAuthorization({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        returnUri: "https://tenant.example/callback",
        returnState: "state-1",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_BAD_RESPONSE" });

    await expect(
      connector!.claim({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        claimId: "claim-1",
        redemptionId: "state-1",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_BINDING_MISMATCH" });

    await expect(
      connector!.refresh({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        refreshToken: "ref",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_BAD_RESPONSE" });
  });

  it("maps structured worker errors into PaperclipCloudConnectorError and redacts sensitive RPC errors", async () => {
    const db = createFakeDb({
      plugins: [{
        id: PLUGIN_ID,
        pluginKey: PLUGIN_KEY,
        status: "ready",
        installOrder: 1,
        installedAt: new Date("2026-01-01T00:00:00.000Z"),
        manifestJson: { capabilities: ["oauth.broker.provide"] },
      }],
      companySettings: [],
      configs: [{ id: "cfg-1", pluginId: PLUGIN_ID, companyId: COMPANY_A }],
    });
    const secret = "1//very-secret-refresh-token";
    const errorWorker = createFakeWorkerManager(PLUGIN_ID, async (method) => {
      if (method === "getOAuthBrokerStatus") {
        return { configured: true, status: "active", brokerBaseUrl: BROKER_BASE_URL, capabilities: ["gmail.draft"] };
      }
      throw new JsonRpcCallError({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: `OAuth broker error (REAUTHORIZATION_REQUIRED) ${secret}`,
        data: {
          oauthBrokerError: true,
          brokerErrorCode: "REAUTHORIZATION_REQUIRED",
          status: 409,
          brokerReason: "PROVIDER_REAUTHORIZATION_REQUIRED",
        },
      });
    });

    const connector = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: errorWorker.manager,
      legacyConnector: null,
      env: {},
    });
    let caught: unknown;
    try {
      await connector!.refresh({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        refreshToken: secret,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PaperclipCloudConnectorError);
    expect(caught).toMatchObject({
      code: "REAUTHORIZATION_REQUIRED",
      status: 409,
      brokerReason: "PROVIDER_REAUTHORIZATION_REQUIRED",
    });
    expect(String((caught as Error).message)).not.toContain(secret);

    // Direct redaction check on PluginWorkerManager helpers
    expect(isSensitivePluginRpcMethod("claimBrokerCredentials")).toBe(true);
    expect(isSensitivePluginRpcMethod("refreshBrokerCredentials")).toBe(true);
    expect(isSensitivePluginRpcMethod("revokeBrokerToken")).toBe(true);
    expect(isSensitivePluginRpcMethod("startBrokerAuthorization")).toBe(true);
    expect(isSensitivePluginRpcMethod("startMcpOAuthRelaySession")).toBe(true);
    expect(isSensitivePluginRpcMethod("health")).toBe(false);

    const sanitized = sanitizeSensitiveRpcError("refreshBrokerCredentials", {
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: `refresh failed for ${secret}`,
      data: {
        oauthBrokerError: true,
        brokerErrorCode: "REAUTHORIZATION_REQUIRED",
        status: 409,
        brokerReason: "PROVIDER_REAUTHORIZATION_REQUIRED",
        leakedToken: secret,
      },
    });
    expect(JSON.stringify(sanitized)).not.toContain(secret);
    expect(sanitized.data).toEqual({
      oauthBrokerError: true,
      brokerErrorCode: "REAUTHORIZATION_REQUIRED",
      status: 409,
      brokerReason: "PROVIDER_REAUTHORIZATION_REQUIRED",
    });

    vi.restoreAllMocks();
  });

  it("preserves custom same-origin handoffPath/reauthPath and custom MCP relay URLs alongside brokerBaseUrl", async () => {
    const customBrokerBase = "https://broker.example";
    const customCallbackUrl = `${customBrokerBase}/oauth/callback`;
    const customMetadataUrl = `${customBrokerBase}/oauth/client-metadata`;
    const db = createFakeDb({
      plugins: [{
        id: PLUGIN_ID,
        pluginKey: PLUGIN_KEY,
        status: "ready",
        installOrder: 1,
        installedAt: new Date("2026-01-01T00:00:00.000Z"),
        manifestJson: { capabilities: ["oauth.broker.provide"] },
      }],
      companySettings: [],
      configs: [{ id: "cfg-1", pluginId: PLUGIN_ID, companyId: COMPANY_A }],
    });

    const customWorker = createFakeWorkerManager(PLUGIN_ID, async (method, params) => {
      if (method === "getOAuthBrokerStatus") {
        return {
          configured: true,
          status: "active",
          confirmed: true,
          brokerBaseUrl: customBrokerBase,
          capabilities: ["gmail.draft"],
          mcpOAuthRelay: {
            version: 1,
            callbackUrl: customCallbackUrl,
            clientMetadataUrl: customMetadataUrl,
          },
        };
      }
      if (method === "startBrokerAuthorization") {
        return {
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?custom=1",
          expiresAt: "2099-01-01T00:10:00.000Z",
          handoff: {
            kind: "tenant_background",
            session: "custom_handoff_session_1234567890",
            handoffPath: "/plugin/oauth/handoff",
            reauthPath: "/plugin/oauth/reauth",
          },
        };
      }
      if (method === "startMcpOAuthRelaySession") {
        return {
          state: "custom_relay_state_1234567890",
          callbackUrl: customCallbackUrl,
          expiresAt: "2099-01-01T00:10:00.000Z",
        };
      }
      if (method === "claimBrokerCredentials") {
        const input = params as { subject: string; companyId: string };
        return {
          kind: "mcp_oauth_callback",
          v: 1,
          redirectUri: customCallbackUrl,
          code: "custom-relay-code",
          subject: input.subject,
          companyId: input.companyId,
          instanceId: "inst-custom",
          environment: "production",
          provider: "mcp",
          profile: "mcp.oauth_relay",
          scopes: [],
        };
      }
      throw new Error(`Unexpected RPC ${method}`);
    });

    const connector = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: customWorker.manager,
      legacyConnector: null,
      env: {},
    });
    expect(connector).not.toBeNull();

    const started = await connector!.startAuthorization({
      subject: "user-1",
      companyId: COMPANY_A,
      profile: "gmail.draft",
      returnUri: "https://tenant.example/api/tools/oauth/cloud-connector/callback",
      returnState: "state-custom",
    });
    expect(started.handoff).toEqual({
      kind: "tenant_background",
      session: "custom_handoff_session_1234567890",
      handoffPath: "/plugin/oauth/handoff",
      reauthPath: "/plugin/oauth/reauth",
    });

    expect(await connector!.mcpOAuthRelay!.getConfig()).toEqual({
      version: 1,
      callbackUrl: customCallbackUrl,
      clientMetadataUrl: customMetadataUrl,
    });
    const relaySession = await connector!.mcpOAuthRelay!.startSession({
      subject: "user-1",
      companyId: COMPANY_A,
      returnUri: "https://tenant.example/api/tools/oauth/callback",
      returnState: "state-relay",
    });
    expect(relaySession.callbackUrl).toBe(customCallbackUrl);

    const relayClaim = await connector!.mcpOAuthRelay!.claim({
      subject: "user-1",
      companyId: COMPANY_A,
      claimId: "claim-custom",
      redemptionId: "state-relay",
    });
    expect(relayClaim.redirectUri).toBe(customCallbackUrl);
    expect(relayClaim.code).toBe("custom-relay-code");
  });

  it("pins saved OAuth callbacks, refreshes, and revocations to the originating broker and fails closed when its worker is down", async () => {
    const secondPluginId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const secondPluginKey = "other.oauth-broker";
    const db = createFakeDb({
      plugins: [
        {
          id: PLUGIN_ID,
          pluginKey: PLUGIN_KEY,
          status: "ready",
          installOrder: 1,
          installedAt: new Date("2026-01-01T00:00:00.000Z"),
          manifestJson: { capabilities: ["oauth.broker.provide"] },
        },
        {
          id: secondPluginId,
          pluginKey: secondPluginKey,
          status: "ready",
          installOrder: 2,
          installedAt: new Date("2026-01-02T00:00:00.000Z"),
          manifestJson: { capabilities: ["oauth.broker.provide"] },
        },
      ],
      companySettings: [],
      configs: [
        { id: "cfg-1", pluginId: PLUGIN_ID, companyId: COMPANY_A },
        { id: "cfg-2", pluginId: secondPluginId, companyId: COMPANY_A },
      ],
    });

    let primaryRunning = true;
    const secondaryCalls: string[] = [];
    const manager = {
      isRunning: (id: string) => (id === PLUGIN_ID ? primaryRunning : id === secondPluginId),
      getWorker: () => ({
        supportedMethods: [
          "getOAuthBrokerStatus",
          "startBrokerAuthorization",
          "startMcpOAuthRelaySession",
          "claimBrokerCredentials",
          "refreshBrokerCredentials",
          "revokeBrokerToken",
        ],
      }),
      call: async (id: string, method: HostToWorkerMethodName, params: unknown) => {
        if (id === secondPluginId) {
          secondaryCalls.push(method);
          return defaultBrokerHandler(method, params);
        }
        return defaultBrokerHandler(method, params);
      },
    } as unknown as PluginWorkerManager;
    const legacy = createLegacySpyConnector();

    // 1. Primary plugin starts OAuth and pins its brokerId into saved state
    const initial = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: manager,
      legacyConnector: legacy.connector,
      env: {},
    });
    expect(initial?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
    const encodedState = encodeCloudConnectorCodeVerifier(initial?.brokerId);
    const pinnedBrokerId = decodeCloudConnectorBrokerId(encodedState);
    expect(pinnedBrokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
    expect(decodeOAuthStateCodeVerifier(encodedState)).toEqual({ mode: "non_direct" });

    const encodedRelay = encodeRelayedOAuthCodeVerifier({
      codeVerifier: "pkce-verifier",
      redirectUri: `${BROKER_BASE_URL}/v1/connector/oauth/mcp/callback`,
      brokerId: initial?.brokerId,
    });
    expect(decodeOAuthStateCodeVerifier(encodedRelay)).toEqual({
      mode: "cloud_relay",
      codeVerifier: "pkce-verifier",
      redirectUri: `${BROKER_BASE_URL}/v1/connector/oauth/mcp/callback`,
      brokerId: pluginOAuthBrokerId(PLUGIN_KEY),
    });

    // 2. Primary plugin worker stops/restarts before callback, refresh, and revoke
    primaryRunning = false;

    for (const op of ["callback", "refresh", "revoke"] as const) {
      await expect(
        resolveOAuthBrokerConnector(db, {
          companyId: COMPANY_A,
          pinnedBrokerId,
          pluginWorkerManager: manager,
          legacyConnector: legacy.connector,
          env: {},
        }),
        `pinned ${op} must fail closed when originating worker is stopped`,
      ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });
    }

    // Unpinned resolution must also refuse to silently switch to secondary plugin or legacy
    const unpinnedWhileDown = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: manager,
      legacyConnector: legacy.connector,
      env: {},
    });
    expect(unpinnedWhileDown?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
    await expect(
      unpinnedWhileDown!.claim({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        claimId: "claim-1",
        redemptionId: "state-1",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });
    await expect(
      unpinnedWhileDown!.refresh({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        refreshToken: "ref",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });
    await expect(
      unpinnedWhileDown!.revoke({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        token: "ref",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });

    expect(secondaryCalls).toEqual([]);
    expect(legacy.called).toEqual([]);

    // 3. A grant pinned to "legacy" continues routing to legacy even when primary plugin recovers
    primaryRunning = true;
    const pinnedLegacy = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pinnedBrokerId: LEGACY_OAUTH_BROKER_ID,
      pluginWorkerManager: manager,
      legacyConnector: legacy.connector,
      env: {},
    });
    expect(pinnedLegacy).toBe(legacy.connector);
    expect(secondaryCalls).toEqual([]);
  });
});
