import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  companies,
  connectionGrants,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import type { HostToWorkerMethodName } from "@paperclipai/plugin-sdk";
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
  normalizeCredentialsPayload,
  normalizeMcpRelayCallbackPayload,
  normalizeStartAuthorizationResult,
  normalizeStatusResult,
} from "../services/oauth-broker-plugin-validation.js";
import {
  GMAIL_CONNECTOR_SCOPES,
  PaperclipCloudConnectorError,
  paperclipCloudConnectorConfigFromEnv,
  createPaperclipCloudConnector,
  type PaperclipCloudConnector,
} from "../services/paperclip-cloud-connector.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { toolAccessService } from "../services/tool-access.js";
import { createGitHubGrantContinuity } from "../services/tool-access/github-grant-continuity.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const PLUGIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLUGIN_KEY = "third-party.custom-oauth-broker";
const BROKER_BASE_URL = "https://broker.example";
const RELAY_CALLBACK_URL = `${BROKER_BASE_URL}/oauth/mcp/callback`;
const RELAY_METADATA_URL = `${BROKER_BASE_URL}/oauth/mcp/client-metadata`;
const INSTANCE_IDENTITY = Object.freeze({
  instanceId: "inst-acme-1",
  environment: "production" as const,
});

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

function createFakeDb(
  state: FakeDbState,
  options: {
    onConnectionInsert?: (values: Record<string, unknown>) => void;
  } = {},
): Db {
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
        for() {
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

  const insert = (table: unknown) => ({
    values(values: Record<string, unknown>) {
      if (table === toolConnections) {
        options.onConnectionInsert?.(values);
      }
      return {
        returning: async () => {
          if (table === toolApplications) {
            return [{
              id: "app-1",
              companyId: COMPANY_A,
              name: values.name ?? "Manual MCP",
              description: values.description ?? "",
              status: "draft",
              archivedAt: null,
              createdAt: new Date("2026-01-01T00:00:00.000Z"),
              updatedAt: new Date("2026-01-01T00:00:00.000Z"),
            }];
          }
          if (table === toolConnections) {
            throw new Error("STOP_AFTER_CONNECTION_INSERT_CAPTURED");
          }
          return [];
        },
      };
    },
  });

  const update = () => ({
    set: () => ({
      where: () => ({
        returning: async () => [],
      }),
    }),
  });

  const del = () => ({
    where: async () => [],
  });

  return { select, insert, update, delete: del } as unknown as Db;
}

function createFakeWorkerManager(
  pluginId: string,
  handler: (method: HostToWorkerMethodName, params: unknown, timeoutMs?: number) => Promise<unknown>,
): { manager: PluginWorkerManager; calls: Array<{ method: string; params: unknown }> } {
  const calls: Array<{ method: string; params: unknown }> = [];
  const supportedMethods = [
    "getOAuthBrokerStatus",
    "startBrokerAuthorization",
    "startMcpOAuthRelaySession",
    "claimBrokerCredentials",
    "refreshBrokerCredentials",
    "revokeBrokerToken",
  ];
  const manager = {
    isRunning: (id: string) => id === pluginId,
    getWorker: (id: string) => (id === pluginId ? { supportedMethods } : undefined),
    call: async (id: string, method: HostToWorkerMethodName, params: unknown, timeoutMs?: number) => {
      if (id !== pluginId) throw new Error(`unexpected plugin id ${id}`);
      calls.push({ method, params });
      return handler(method, params, timeoutMs);
    },
  } as unknown as PluginWorkerManager;
  return { manager, calls };
}

function readyPluginDb(configs: FakeDbState["configs"] = [{ id: "cfg-1", pluginId: PLUGIN_ID, companyId: COMPANY_A }]) {
  return createFakeDb({
    plugins: [{
      id: PLUGIN_ID,
      pluginKey: PLUGIN_KEY,
      status: "ready",
      installOrder: 1,
      installedAt: new Date("2026-01-01T00:00:00.000Z"),
      manifestJson: { capabilities: ["oauth.broker.provide"] },
    }],
    companySettings: [],
    configs,
  });
}

describe("oauth-broker-plugin hardening", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("passes companyId from connectGalleryApp manual OAuth setup so company-scoped plugin relay callback is recorded", async () => {
    let insertedConnection: Record<string, unknown> | null = null;
    const db = createFakeDb(
      {
        plugins: [{
          id: PLUGIN_ID,
          pluginKey: PLUGIN_KEY,
          status: "ready",
          installOrder: 1,
          installedAt: new Date("2026-01-01T00:00:00.000Z"),
          manifestJson: { capabilities: ["oauth.broker.provide"] },
        }],
        companySettings: [],
        configs: [{ id: "cfg-a", pluginId: PLUGIN_ID, companyId: COMPANY_A }],
      },
      {
        onConnectionInsert: (values) => {
          insertedConnection = values;
        },
      },
    );

    const statusCompanyIds: Array<string | undefined> = [];
    const { manager } = createFakeWorkerManager(PLUGIN_ID, async (method, params) => {
      if (method === "getOAuthBrokerStatus") {
        const companyId = (params as { companyId?: string }).companyId;
        statusCompanyIds.push(companyId);
        return {
          configured: true,
          status: "active",
          confirmed: true,
          brokerBaseUrl: BROKER_BASE_URL,
          capabilities: ["gmail.draft"],
          mcpOAuthRelay: {
            version: 1,
            callbackUrl: RELAY_CALLBACK_URL,
            clientMetadataUrl: RELAY_METADATA_URL,
          },
          instanceIdentity: INSTANCE_IDENTITY,
        };
      }
      throw new Error(`unexpected RPC ${method}`);
    });

    const svc = toolAccessService(db, { pluginWorkerManager: manager });

    await expect(
      svc.connectGalleryApp(COMPANY_A, {
        link: "https://93.184.216.34/mcp",
        name: "Manual MCP",
        oauthClient: { clientId: "manual-client-id" },
      }),
    ).rejects.toThrow("STOP_AFTER_CONNECTION_INSERT_CAPTURED");

    expect(statusCompanyIds).toEqual([COMPANY_A]);
    expect(insertedConnection).not.toBeNull();
    expect((insertedConnection!.config as Record<string, unknown>).oauth).toEqual({
      clientId: "manual-client-id",
      clientRegistrationSource: "manual",
      clientCompanyId: COMPANY_A,
      clientRedirectUri: RELAY_CALLBACK_URL,
    });

    // A company without the plugin authorized must not inherit Company A's relay callback.
    insertedConnection = null;
    await expect(
      svc.connectGalleryApp(COMPANY_B, {
        link: "https://93.184.216.34/mcp",
        name: "Manual MCP B",
        oauthClient: { clientId: "manual-client-id-b" },
      }),
    ).rejects.toThrow("STOP_AFTER_CONNECTION_INSERT_CAPTURED");

    expect(insertedConnection).not.toBeNull();
    expect((insertedConnection!.config as Record<string, unknown>).oauth).toEqual({
      clientId: "manual-client-id-b",
      clientRegistrationSource: "manual",
      clientCompanyId: COMPANY_B,
    });
  });

  it("does not let incomplete legacy connector env settings block a healthy OAuth broker plugin", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_BASE_URL", "https://legacy.paperclip.example");
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID", "inst-incomplete");
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_SIGNING_PRIVATE_KEY", "");
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_SEAL_KEY", "");

    // Prove the legacy env really is incomplete and throws if eagerly evaluated.
    expect(() => paperclipCloudConnectorConfigFromEnv()).toThrow(PaperclipCloudConnectorError);

    const db = readyPluginDb();
    const { manager } = createFakeWorkerManager(PLUGIN_ID, async (method, params) => {
      if (method === "getOAuthBrokerStatus") {
        return {
          configured: true,
          status: "active",
          confirmed: true,
          brokerBaseUrl: BROKER_BASE_URL,
          capabilities: ["gmail.draft"],
          instanceIdentity: INSTANCE_IDENTITY,
        };
      }
      if (method === "startBrokerAuthorization") {
        return {
          authorizationUrl: `${BROKER_BASE_URL}/oauth/confirm?session=abc`,
          expiresAt: "2099-01-01T00:10:00.000Z",
        };
      }
      if (method === "refreshBrokerCredentials") {
        const input = params as { subject: string; companyId: string; profile: string };
        return {
          v: 1,
          accessToken: "plugin-refreshed-token",
          refreshToken: null,
          tokenType: "Bearer",
          accessTokenExpiresAt: "2099-01-01T02:00:00.000Z",
          refreshTokenExpiresAt: null,
          scopes: [...GMAIL_CONNECTOR_SCOPES],
          subject: input.subject,
          companyId: input.companyId,
          instanceId: INSTANCE_IDENTITY.instanceId,
          environment: INSTANCE_IDENTITY.environment,
          provider: "google",
          profile: input.profile,
        };
      }
      throw new Error(`unexpected RPC ${method}`);
    });

    const getLegacyConnector = vi.fn(() => {
      const config = paperclipCloudConnectorConfigFromEnv();
      return config ? createPaperclipCloudConnector({ config }) : null;
    });

    // Unpinned plugin selection succeeds without evaluating legacy connector settings.
    const connector = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: manager,
      getLegacyConnector,
    });
    expect(connector?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
    expect(getLegacyConnector).not.toHaveBeenCalled();

    const started = await connector!.startAuthorization({
      subject: "user-1",
      companyId: COMPANY_A,
      profile: "gmail.draft",
      returnUri: "https://tenant.example/api/tools/oauth/cloud-connector/callback",
      returnState: "state-1",
    });
    expect(started.authorizationUrl).toBe(`${BROKER_BASE_URL}/oauth/confirm?session=abc`);

    const refreshed = await connector!.refresh({
      subject: "user-1",
      companyId: COMPANY_A,
      profile: "gmail.draft",
      refreshToken: "refresh-token-1",
    });
    expect(refreshed.accessToken).toBe("plugin-refreshed-token");
    expect(getLegacyConnector).not.toHaveBeenCalled();

    // Pinned plugin selection also never touches broken legacy settings.
    const pinnedPlugin = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pinnedBrokerId: pluginOAuthBrokerId(PLUGIN_KEY),
      pluginWorkerManager: manager,
      getLegacyConnector,
    });
    expect(pinnedPlugin?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
    expect(getLegacyConnector).not.toHaveBeenCalled();

    // Fallback (company without plugin) and pinned legacy still surface the incomplete legacy config error.
    await expect(
      resolveOAuthBrokerConnector(db, {
        companyId: COMPANY_B,
        pluginWorkerManager: manager,
        getLegacyConnector,
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CONFIG_INCOMPLETE" });

    await expect(
      resolveOAuthBrokerConnector(db, {
        companyId: COMPANY_A,
        pinnedBrokerId: LEGACY_OAUTH_BROKER_ID,
        pluginWorkerManager: manager,
        getLegacyConnector,
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CONFIG_INCOMPLETE" });
  });

  it("rejects wrong instanceId or environment against advertised instanceIdentity on claim, refresh, and MCP relay callbacks", async () => {
    const db = readyPluginDb();
    let mode: "ok" | "wrong-instance" | "wrong-env" | "missing-instance" = "ok";

    const { manager } = createFakeWorkerManager(PLUGIN_ID, async (method, params) => {
      if (method === "getOAuthBrokerStatus") {
        return {
          configured: true,
          status: "active",
          confirmed: true,
          brokerBaseUrl: BROKER_BASE_URL,
          capabilities: ["gmail.draft"],
          mcpOAuthRelay: {
            version: 1,
            callbackUrl: RELAY_CALLBACK_URL,
            clientMetadataUrl: RELAY_METADATA_URL,
          },
          instanceIdentity: INSTANCE_IDENTITY,
        };
      }
      const instanceId = mode === "wrong-instance"
        ? "inst-other-tenant"
        : mode === "missing-instance"
          ? ""
          : INSTANCE_IDENTITY.instanceId;
      const environment = mode === "wrong-env" ? "staging" : INSTANCE_IDENTITY.environment;

      if (method === "claimBrokerCredentials") {
        const input = params as { subject: string; companyId: string; profile: string };
        if (input.profile === "mcp.oauth_relay") {
          return {
            kind: "mcp_oauth_callback",
            v: 1,
            redirectUri: RELAY_CALLBACK_URL,
            code: "mcp-auth-code",
            subject: input.subject,
            companyId: input.companyId,
            instanceId,
            environment,
            provider: "mcp",
            profile: "mcp.oauth_relay",
            scopes: [],
          };
        }
        return {
          kind: "credentials",
          v: 1,
          accessToken: "claimed-access",
          refreshToken: "claimed-refresh",
          tokenType: "Bearer",
          accessTokenExpiresAt: "2099-01-01T01:00:00.000Z",
          refreshTokenExpiresAt: null,
          scopes: [...GMAIL_CONNECTOR_SCOPES],
          subject: input.subject,
          companyId: input.companyId,
          instanceId,
          environment,
          provider: "google",
          profile: input.profile,
        };
      }
      if (method === "refreshBrokerCredentials") {
        const input = params as { subject: string; companyId: string; profile: string };
        return {
          v: 1,
          accessToken: "refreshed-access",
          refreshToken: null,
          tokenType: "Bearer",
          accessTokenExpiresAt: "2099-01-01T02:00:00.000Z",
          refreshTokenExpiresAt: null,
          scopes: [...GMAIL_CONNECTOR_SCOPES],
          subject: input.subject,
          companyId: input.companyId,
          instanceId,
          environment,
          provider: "google",
          profile: input.profile,
        };
      }
      throw new Error(`unexpected RPC ${method}`);
    });

    const connector = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: manager,
      skipEnvLegacyFallback: true,
    });
    expect(connector).not.toBeNull();

    // Matching instanceId + environment succeeds across all three paths.
    mode = "ok";
    await expect(
      connector!.claim({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        claimId: "claim-1",
        redemptionId: "state-1",
      }),
    ).resolves.toMatchObject({ accessToken: "claimed-access", instanceId: INSTANCE_IDENTITY.instanceId });
    await expect(
      connector!.refresh({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        refreshToken: "ref-1",
      }),
    ).resolves.toMatchObject({ accessToken: "refreshed-access", instanceId: INSTANCE_IDENTITY.instanceId });
    await expect(
      connector!.mcpOAuthRelay!.claim({
        subject: "user-1",
        companyId: COMPANY_A,
        claimId: "relay-claim-1",
        redemptionId: "relay-state-1",
      }),
    ).resolves.toMatchObject({ code: "mcp-auth-code", instanceId: INSTANCE_IDENTITY.instanceId });

    for (const badMode of ["wrong-instance", "wrong-env", "missing-instance"] as const) {
      mode = badMode;
      await expect(
        connector!.claim({
          subject: "user-1",
          companyId: COMPANY_A,
          profile: "gmail.draft",
          claimId: "claim-bad",
          redemptionId: "state-bad",
        }),
        `claim must reject ${badMode}`,
      ).rejects.toMatchObject({ code: "CONNECTOR_BAD_RESPONSE" });

      await expect(
        connector!.refresh({
          subject: "user-1",
          companyId: COMPANY_A,
          profile: "gmail.draft",
          refreshToken: "ref-bad",
        }),
        `refresh must reject ${badMode}`,
      ).rejects.toMatchObject({ code: "CONNECTOR_BAD_RESPONSE" });

      await expect(
        connector!.mcpOAuthRelay!.claim({
          subject: "user-1",
          companyId: COMPANY_A,
          claimId: "relay-claim-bad",
          redemptionId: "relay-state-bad",
        }),
        `mcpOAuthRelay.claim must reject ${badMode}`,
      ).rejects.toMatchObject({ code: "CONNECTOR_BAD_RESPONSE" });
    }

    // Direct validator checks for malformed status instanceIdentity and mismatch errors.
    expect(() =>
      normalizeStatusResult({
        configured: true,
        status: "active",
        capabilities: ["gmail.draft"],
        instanceIdentity: { instanceId: "", environment: "production" },
      }),
    ).toThrow(PaperclipCloudConnectorError);

    expect(() =>
      normalizeCredentialsPayload(
        {
          v: 1,
          accessToken: "tok",
          refreshToken: null,
          tokenType: "Bearer",
          accessTokenExpiresAt: null,
          refreshTokenExpiresAt: null,
          scopes: [...GMAIL_CONNECTOR_SCOPES],
          subject: "user-1",
          companyId: COMPANY_A,
          instanceId: "other",
          environment: "production",
          provider: "google",
          profile: "gmail.draft",
        },
        {
          subject: "user-1",
          companyId: COMPANY_A,
          profile: "gmail.draft",
          instanceIdentity: INSTANCE_IDENTITY,
        },
      ),
    ).toThrow(expect.objectContaining({ code: "CONNECTOR_BAD_RESPONSE" }));

    expect(() =>
      normalizeMcpRelayCallbackPayload(
        {
          v: 1,
          kind: "mcp_oauth_callback",
          redirectUri: RELAY_CALLBACK_URL,
          code: "abc",
          subject: "user-1",
          companyId: COMPANY_A,
          instanceId: INSTANCE_IDENTITY.instanceId,
          environment: "development",
          provider: "mcp",
          profile: "mcp.oauth_relay",
          scopes: [],
        },
        {
          subject: "user-1",
          companyId: COMPANY_A,
          brokerOrigin: BROKER_BASE_URL,
          expectedCallbackUrl: RELAY_CALLBACK_URL,
          instanceIdentity: INSTANCE_IDENTITY,
        },
      ),
    ).toThrow(expect.objectContaining({ code: "CONNECTOR_BAD_RESPONSE" }));
  });

  it("accepts custom broker confirmation routes matching declared brokerBaseUrl/origin and rejects unsafe or cross-origin URLs", () => {
    const expiresAt = "2099-01-01T00:10:00.000Z";

    // Third-party custom confirmation route on broker origin.
    expect(
      normalizeStartAuthorizationResult(
        { authorizationUrl: "https://broker.example/oauth/confirm?session=123", expiresAt },
        "gmail.draft",
        { brokerOrigin: "https://broker.example", brokerBaseUrl: "https://broker.example" },
      ).authorizationUrl,
    ).toBe("https://broker.example/oauth/confirm?session=123");

    // Legacy /connections/confirm route remains valid.
    expect(
      normalizeStartAuthorizationResult(
        { authorizationUrl: "https://my.paperclip.app/connections/confirm?token=abc", expiresAt },
        "gmail.draft",
        { brokerOrigin: "https://my.paperclip.app", brokerBaseUrl: "https://my.paperclip.app" },
      ).authorizationUrl,
    ).toBe("https://my.paperclip.app/connections/confirm?token=abc");

    // Broker with a declared base path allows subpaths under that prefix and rejects sibling paths.
    expect(
      normalizeStartAuthorizationResult(
        { authorizationUrl: "https://broker.example/v2/oauth/confirm?s=1", expiresAt },
        "gmail.draft",
        { brokerOrigin: "https://broker.example", brokerBaseUrl: "https://broker.example/v2" },
      ).authorizationUrl,
    ).toBe("https://broker.example/v2/oauth/confirm?s=1");

    expect(() =>
      normalizeStartAuthorizationResult(
        { authorizationUrl: "https://broker.example/other/confirm?s=1", expiresAt },
        "gmail.draft",
        { brokerOrigin: "https://broker.example", brokerBaseUrl: "https://broker.example/v2" },
      ),
    ).toThrow(expect.objectContaining({ code: "CONNECTOR_BAD_RESPONSE" }));

    // Loopback HTTP allowed only when matching declared loopback broker origin.
    expect(
      normalizeStartAuthorizationResult(
        { authorizationUrl: "http://127.0.0.1:4100/oauth/confirm?s=1", expiresAt },
        "gmail.draft",
        { brokerOrigin: "http://127.0.0.1:4100", brokerBaseUrl: "http://127.0.0.1:4100" },
      ).authorizationUrl,
    ).toBe("http://127.0.0.1:4100/oauth/confirm?s=1");

    for (const badUrl of [
      "https://evil.example/oauth/confirm",
      "http://broker.example/oauth/confirm",
      "https://user:pass@broker.example/oauth/confirm",
      "https://broker.example/oauth/confirm#frag",
      "https://broker.example/",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
    ]) {
      expect(
        () =>
          normalizeStartAuthorizationResult(
            { authorizationUrl: badUrl, expiresAt },
            "gmail.draft",
            { brokerOrigin: "https://broker.example", brokerBaseUrl: "https://broker.example" },
          ),
        `must reject ${badUrl}`,
      ).toThrow(expect.objectContaining({ code: "CONNECTOR_BAD_RESPONSE" }));
    }
  });

  async function createDistributionCatalog(catalogKey: string, pluginKey: string): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "oauth-broker-hardening-"));
    const dir = path.join(root, "distribution", catalogKey);
    await mkdir(path.join(dir, "dist"), { recursive: true });
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
    );
    await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(dir, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [{
          key: catalogKey,
          pluginKey,
          version: "1.0.0",
          directory: catalogKey,
          digest: distributionBundleDigest(dir),
        }],
      }),
    );
    return root;
  }

  it("never grants company access from plugins.autoInstall alone without enabledCompanies or pluginConfig", async () => {
    const root = await createDistributionCatalog("cloud-connectors", PLUGIN_KEY);
    try {
      const { manager, calls } = createFakeWorkerManager(PLUGIN_ID, async (method) => {
        if (method === "getOAuthBrokerStatus") {
          return {
            configured: true,
            status: "active",
            confirmed: true,
            brokerBaseUrl: BROKER_BASE_URL,
            capabilities: ["gmail.draft"],
            mcpOAuthRelay: { version: 1, callbackUrl: RELAY_CALLBACK_URL, clientMetadataUrl: RELAY_METADATA_URL },
            instanceIdentity: INSTANCE_IDENTITY,
          };
        }
        throw new Error(`unexpected RPC ${method}`);
      });

      const autoInstallOnlyEnv = {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
        PAPERCLIP_MANAGED_CONFIG: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "2026.720.0",
          features: {},
          plugins: { autoInstall: ["cloud-connectors"] },
        }),
      };

      // 1. Listed only in plugins.autoInstall with no enabledCompanies and no pluginConfig -> denied.
      const dbNoConfig = readyPluginDb([]);
      expect(
        await resolveOAuthBrokerConnector(dbNoConfig, {
          companyId: COMPANY_A,
          pluginWorkerManager: manager,
          skipEnvLegacyFallback: true,
          env: autoInstallOnlyEnv,
        }),
      ).toBeNull();
      expect(
        await resolveOAuthBrokerCapabilities(dbNoConfig, {
          companyId: COMPANY_A,
          pluginWorkerManager: manager,
          env: autoInstallOnlyEnv,
        }),
      ).toEqual([]);
      expect(
        await resolveOAuthBrokerMcpRelayConfig(dbNoConfig, {
          companyId: COMPANY_A,
          pluginWorkerManager: manager,
          env: autoInstallOnlyEnv,
        }),
      ).toBeNull();
      expect(calls).toEqual([]);

      // 2. Saved pluginConfig row grants only that company even under autoInstall-only managed config.
      const dbWithConfigA = readyPluginDb([{ id: "cfg-a", pluginId: PLUGIN_ID, companyId: COMPANY_A }]);
      const connA = await resolveOAuthBrokerConnector(dbWithConfigA, {
        companyId: COMPANY_A,
        pluginWorkerManager: manager,
        skipEnvLegacyFallback: true,
        env: autoInstallOnlyEnv,
      });
      expect(connA?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
      expect(
        await resolveOAuthBrokerConnector(dbWithConfigA, {
          companyId: COMPANY_B,
          pluginWorkerManager: manager,
          skipEnvLegacyFallback: true,
          env: autoInstallOnlyEnv,
        }),
      ).toBeNull();

      // 3. Explicit enabledCompanies grants only listed companies, unless disabled in pluginCompanySettings.
      const enabledCompaniesEnv = {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
        PAPERCLIP_MANAGED_CONFIG: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "2026.720.0",
          features: {},
          plugins: {
            autoInstall: ["cloud-connectors"],
            enabledCompanies: { "cloud-connectors": [COMPANY_A] },
          },
        }),
      };
      const grantedA = await resolveOAuthBrokerConnector(dbNoConfig, {
        companyId: COMPANY_A,
        pluginWorkerManager: manager,
        skipEnvLegacyFallback: true,
        env: enabledCompaniesEnv,
      });
      expect(grantedA?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
      expect(
        await resolveOAuthBrokerConnector(dbNoConfig, {
          companyId: COMPANY_B,
          pluginWorkerManager: manager,
          skipEnvLegacyFallback: true,
          env: enabledCompaniesEnv,
        }),
      ).toBeNull();

      const dbDisabledA = createFakeDb({
        plugins: [{
          id: PLUGIN_ID,
          pluginKey: PLUGIN_KEY,
          status: "ready",
          installOrder: 1,
          installedAt: new Date("2026-01-01T00:00:00.000Z"),
          manifestJson: { capabilities: ["oauth.broker.provide"] },
        }],
        companySettings: [{ pluginId: PLUGIN_ID, companyId: COMPANY_A, enabled: false }],
        configs: [],
      });
      expect(
        await resolveOAuthBrokerConnector(dbDisabledA, {
          companyId: COMPANY_A,
          pluginWorkerManager: manager,
          skipEnvLegacyFallback: true,
          env: enabledCompaniesEnv,
        }),
      ).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reuses the verified distribution catalog mapping across repeated broker lookups without rehashing bundles", async () => {
    const rootA = await createDistributionCatalog("cloud-connectors", PLUGIN_KEY);
    const rootB = await createDistributionCatalog("cloud-connectors", PLUGIN_KEY);
    try {
      const db = readyPluginDb([]);
      const { manager } = createFakeWorkerManager(PLUGIN_ID, async (method) => {
        if (method === "getOAuthBrokerStatus") {
          return {
            configured: true,
            status: "active",
            confirmed: true,
            brokerBaseUrl: BROKER_BASE_URL,
            capabilities: ["gmail.draft"],
            mcpOAuthRelay: { version: 1, callbackUrl: RELAY_CALLBACK_URL, clientMetadataUrl: RELAY_METADATA_URL },
            instanceIdentity: INSTANCE_IDENTITY,
          };
        }
        throw new Error(`unexpected RPC ${method}`);
      });

      const managedConfigRaw = JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "2026.720.0",
        features: {},
        plugins: {
          autoInstall: ["cloud-connectors"],
          enabledCompanies: { "cloud-connectors": [COMPANY_A] },
        },
      });
      const envA = {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: rootA,
        PAPERCLIP_MANAGED_CONFIG: managedConfigRaw,
      };

      const readFileSpy = vi.spyOn(fs, "readFileSync");

      // First lookup verifies catalog + bundle digest once.
      const first = await resolveOAuthBrokerConnector(db, {
        companyId: COMPANY_A,
        pluginWorkerManager: manager,
        skipEnvLegacyFallback: true,
        env: envA,
      });
      expect(first?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
      expect(readFileSpy).toHaveBeenCalled();

      // Repeated lookups with the same catalog root and managed config must reuse the cached mapping.
      readFileSpy.mockClear();
      for (let i = 0; i < 3; i++) {
        const next = await resolveOAuthBrokerConnector(db, {
          companyId: COMPANY_A,
          pluginWorkerManager: manager,
          skipEnvLegacyFallback: true,
          env: { ...envA },
        });
        expect(next?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
        expect(
          await resolveOAuthBrokerCapabilities(db, {
            companyId: COMPANY_A,
            pluginWorkerManager: manager,
            env: { ...envA },
          }),
        ).toEqual(["gmail.draft"]);
        expect(
          await resolveOAuthBrokerMcpRelayConfig(db, {
            companyId: COMPANY_A,
            pluginWorkerManager: manager,
            env: { ...envA },
          }),
        ).toEqual({ version: 1, callbackUrl: RELAY_CALLBACK_URL, clientMetadataUrl: RELAY_METADATA_URL });
      }
      expect(readFileSpy).not.toHaveBeenCalled();

      // A different catalog root invalidates the cache and verifies the new directory cleanly.
      const switched = await resolveOAuthBrokerConnector(db, {
        companyId: COMPANY_A,
        pluginWorkerManager: manager,
        skipEnvLegacyFallback: true,
        env: { [BUNDLED_CATALOG_ROOT_ENV_VAR]: rootB, PAPERCLIP_MANAGED_CONFIG: managedConfigRaw },
      });
      expect(switched?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));
      expect(readFileSpy).toHaveBeenCalled();
    } finally {
      await rm(rootA, { recursive: true, force: true });
      await rm(rootB, { recursive: true, force: true });
    }
  });

  it("refuses to forward plugin-brokered GitHub access tokens to legacy setWebhookBinding", async () => {
    const legacySetWebhookBinding = vi.fn(async () => undefined);
    const legacyConnector = {
      brokerId: LEGACY_OAUTH_BROKER_ID,
      setWebhookBinding: legacySetWebhookBinding,
    } as unknown as PaperclipCloudConnector;

    const db = readyPluginDb();
    const { manager } = createFakeWorkerManager(PLUGIN_ID, async (method) => {
      if (method === "getOAuthBrokerStatus") {
        return {
          configured: true,
          status: "active",
          confirmed: true,
          brokerBaseUrl: BROKER_BASE_URL,
          capabilities: ["github.code"],
          instanceIdentity: INSTANCE_IDENTITY,
        };
      }
      throw new Error(`unexpected RPC ${method}`);
    });

    const pluginAdapter = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: manager,
      legacyConnector,
      env: {},
    });
    expect(pluginAdapter?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));

    // Direct call on plugin adapter must fail closed and never delegate to legacy.
    await expect(
      pluginAdapter!.setWebhookBinding({
        subject: "user-1",
        companyId: COMPANY_A,
        id: "grant-1_101",
        installationId: "101",
        connectionId: "conn-1",
        grantId: "grant-1",
        active: true,
        accessToken: "ghu_plugin_minted_secret",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });
    expect(legacySetWebhookBinding).not.toHaveBeenCalled();

    // Continuity helper with a fake transactional DB proving plugin-brokered GitHub
    // grants never forward tokens to legacy while legacy grants still resolve with
    // pinnedBrokerId === "legacy".
    const makeGrant = (brokerId: string | undefined, withBindingSync: boolean) => ({
      id: "grant-1",
      companyId: COMPANY_A,
      connectionId: "conn-1",
      kind: "user" as const,
      subjectUserId: "user-1",
      subjectAgentId: null,
      status: "active" as const,
      credentialSecretRefs: [
        { secretId: "sec-access", configPath: "oauth.access_token" },
      ],
      providerTenant: {
        oauth: {
          strategy: "paperclip_cloud_connector",
          ...(brokerId ? { brokerId } : {}),
        },
        github: {
          login: "octocat",
          installationIds: ["101"],
          installationCount: 1,
          repositoryCount: 1,
          repositorySelection: "selected" as const,
          repositories: [{ id: "201", fullName: "octocat/demo", private: true }],
          accessRevision: "rev-1",
          lastAccessRefreshAt: "2026-01-01T00:00:00.000Z",
          webhookHealth: "healthy" as const,
          ...(withBindingSync
            ? { bindingSync: { id: "sync-1", removeInstallationIds: [] } }
            : {}),
        },
      },
    }) as unknown as typeof connectionGrants.$inferSelect;

    const connection = {
      id: "conn-1",
      companyId: COMPANY_A,
      status: "active",
      enabled: true,
      config: {
        sourceTemplateKey: "github",
        oauth: {
          strategy: "paperclip_cloud_connector",
          connectorProfile: "github.code",
        },
      },
    } as unknown as typeof toolConnections.$inferSelect;

    function createContinuityDb(initialGrant: typeof connectionGrants.$inferSelect) {
      let currentGrant = initialGrant;
      let updatedCount = 0;
      const makeTx = () => ({
        execute: async () => [],
        select: () => ({
          from(table: unknown) {
            const chain = {
              where() { return chain; },
              for() { return chain; },
              limit() { return chain; },
              then<TResult1 = unknown, TResult2 = never>(
                onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
                onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
              ) {
                if (table === companies) return Promise.resolve([{ status: "active" }]).then(onfulfilled, onrejected);
                if (table === connectionGrants) return Promise.resolve([currentGrant]).then(onfulfilled, onrejected);
                if (table === toolConnections) return Promise.resolve([connection]).then(onfulfilled, onrejected);
                return Promise.resolve([]).then(onfulfilled, onrejected);
              },
            };
            return chain;
          },
        }),
        update: () => ({
          set(values: Record<string, unknown>) {
            return {
              where: () => ({
                returning: async () => {
                  updatedCount += 1;
                  if (values.providerTenant && typeof values.providerTenant === "object" && "github" in (values.providerTenant as Record<string, unknown>)) {
                    currentGrant = {
                      ...currentGrant,
                      providerTenant: values.providerTenant as typeof currentGrant.providerTenant,
                    };
                  } else {
                    const github = currentGrant.providerTenant?.github
                      ? { ...currentGrant.providerTenant.github }
                      : undefined;
                    if (github) {
                      delete (github as Record<string, unknown>).bindingSync;
                      delete (github as Record<string, unknown>).continuityRetry;
                    }
                    currentGrant = {
                      ...currentGrant,
                      providerTenant: {
                        ...(currentGrant.providerTenant ?? {}),
                        ...(github ? { github } : {}),
                      },
                    };
                  }
                  return [currentGrant];
                },
              }),
            };
          },
        }),
      });
      const tx = makeTx();
      const fakeDb = {
        ...tx,
        transaction: async <T>(fn: (inner: ReturnType<typeof makeTx>) => Promise<T>) => fn(tx),
      } as unknown as Db;
      return {
        db: fakeDb,
        getGrant: () => currentGrant,
        getUpdatedCount: () => updatedCount,
      };
    }

    // 1. syncGitHubGrantBindings skips legacy webhook binding and clears debt for plugin-brokered grant.
    const pluginGrantWithDebt = makeGrant(pluginOAuthBrokerId(PLUGIN_KEY), true);
    const pluginDb = createContinuityDb(pluginGrantWithDebt);
    const connectorSpy = vi.fn(async () => legacyConnector);
    const secretSpy = vi.fn(async () => ({ value: "ghu_plugin_minted_secret", secretId: "sec-access", version: 1 }));
    const pluginContinuity = createGitHubGrantContinuity(pluginDb.db, {
      now: () => new Date("2026-01-01T12:00:00.000Z"),
      currentCloudConnector: connectorSpy,
      refreshOAuthGrantCredentials: vi.fn(async () => pluginDb.getGrant()) as never,
      resolveOAuthGrantSecret: secretSpy as never,
    });

    const settledPlugin = await pluginContinuity.syncGitHubGrantBindings(
      connection,
      pluginGrantWithDebt,
      undefined,
      "ghu_plugin_minted_secret",
    );
    expect(settledPlugin.providerTenant?.github?.bindingSync).toBeUndefined();
    expect(pluginDb.getUpdatedCount()).toBe(1);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(secretSpy).not.toHaveBeenCalled();
    expect(legacySetWebhookBinding).not.toHaveBeenCalled();

    // 2. refreshManagedGitHubGrantAccess(..., "always") on plugin-brokered grant never schedules
    // bindingSync or forwards its token to legacy setWebhookBinding.
    const pluginGrantClean = makeGrant(pluginOAuthBrokerId(PLUGIN_KEY), false);
    const refreshDb = createContinuityDb(pluginGrantClean);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/user") return Response.json({ id: 42, login: "octocat" });
      if (pathname === "/user/installations") {
        return Response.json({
          installations: [{ id: 101, repository_selection: "selected", account: { login: "octocat" } }],
        });
      }
      if (pathname === "/user/installations/101/repositories") {
        return Response.json({ repositories: [{ id: 201, full_name: "octocat/demo", private: true }] });
      }
      throw new Error(`Unexpected fetch path: ${pathname}`);
    });
    const refreshContinuity = createGitHubGrantContinuity(refreshDb.db, {
      now: () => new Date("2026-01-01T12:05:00.000Z"),
      currentCloudConnector: connectorSpy,
      refreshOAuthGrantCredentials: vi.fn(async () => refreshDb.getGrant()) as never,
      resolveOAuthGrantSecret: secretSpy as never,
    });
    const refreshedPlugin = await refreshContinuity.refreshManagedGitHubGrantAccess(
      connection,
      pluginGrantClean,
      undefined,
      undefined,
      "always",
    );
    expect(refreshedPlugin.providerTenant?.github?.bindingSync).toBeUndefined();
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(legacySetWebhookBinding).not.toHaveBeenCalled();

    // 3. Legacy grant resolves currentCloudConnector with pinnedBrokerId="legacy" and syncs bindings.
    const legacyGrantWithDebt = makeGrant(undefined, true);
    const legacyDb = createContinuityDb(legacyGrantWithDebt);
    const legacyContinuity = createGitHubGrantContinuity(legacyDb.db, {
      now: () => new Date("2026-01-01T12:10:00.000Z"),
      currentCloudConnector: connectorSpy,
      refreshOAuthGrantCredentials: vi.fn(async () => legacyDb.getGrant()) as never,
      resolveOAuthGrantSecret: vi.fn(async () => ({ value: "ghu_legacy_token", secretId: "sec-access", version: 1 })) as never,
    });
    const settledLegacy = await legacyContinuity.syncGitHubGrantBindings(
      connection,
      legacyGrantWithDebt,
      undefined,
      "ghu_legacy_token",
    );
    expect(settledLegacy.providerTenant?.github?.bindingSync).toBeUndefined();
    expect(connectorSpy).toHaveBeenCalledWith(COMPANY_A, LEGACY_OAUTH_BROKER_ID);
    expect(legacySetWebhookBinding).toHaveBeenCalledTimes(1);
    expect(legacySetWebhookBinding).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: COMPANY_A,
        installationId: "101",
        active: true,
        accessToken: "ghu_legacy_token",
      }),
    );

    // 4. Defense-in-depth: if currentCloudConnector returns a plugin adapter for a legacy grant,
    // fail closed without calling setWebhookBinding.
    legacySetWebhookBinding.mockClear();
    const mismatchDb = createContinuityDb(makeGrant(undefined, true));
    const mismatchContinuity = createGitHubGrantContinuity(mismatchDb.db, {
      now: () => new Date("2026-01-01T12:15:00.000Z"),
      currentCloudConnector: async () => pluginAdapter,
      refreshOAuthGrantCredentials: vi.fn(async () => mismatchDb.getGrant()) as never,
      resolveOAuthGrantSecret: secretSpy as never,
    });
    await expect(
      mismatchContinuity.syncGitHubGrantBindings(
        connection,
        makeGrant(undefined, true),
        undefined,
        "ghu_should_not_leak",
      ),
    ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });
    expect(legacySetWebhookBinding).not.toHaveBeenCalled();
  });
});
