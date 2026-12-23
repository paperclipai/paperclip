import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { connectionGrants, toolConnections } from "@paperclipai/db";

const resolveConnectionGrantSecret = vi.hoisted(() =>
  vi.fn(async () => ({ value: "legacy-secret-refresh-token", latestVersion: 1 })),
);
vi.mock("../services/connection-credentials.js", () => ({
  resolveConnectionGrantSecret,
  connectionSecretsUsedByOtherConsumers: async () => new Set<string>(),
}));

import { APP_DEFINITIONS } from "@paperclipai/shared";
import {
  LEGACY_OAUTH_BROKER_ID,
  pluginOAuthBrokerId,
  resolveOAuthBrokerAvailability,
  resolveOAuthBrokerConnector,
} from "../services/oauth-broker-plugin.js";
import { credentialDestinations } from "../services/connection-credential-destination.js";
import { isCloudManagedInstance } from "../services/cloud-instance.js";
import { getCloudRuntimeIdentity } from "../services/cloud-runtime-identity.js";
import { paperclipGoogleSignInAvailable } from "../services/google-sign-in-availability.js";
import { appWithPaperclipCloudConnectorAvailability } from "../services/paperclip-cloud-connector.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createOAuthAuthorizationStart } from "../services/tool-access/oauth/authorization-start.js";
import { createOAuthGrantRefresh } from "../services/tool-access/oauth/grant-refresh.js";
import { createManagedGoogleAccessRemoval } from "../services/tool-access/connections/google-access-removal.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const PLUGIN_ID = "22222222-2222-4222-8222-222222222222";
const PLUGIN_KEY = "acme.independent-oauth-broker";
const BROKER_BASE_URL = "https://broker.acme.example";

function readyPluginDb(): Db {
  const pluginRows = [
    {
      id: PLUGIN_ID,
      pluginKey: PLUGIN_KEY,
      status: "ready",
      installOrder: 0,
      installedAt: new Date("2026-01-01T00:00:00.000Z"),
      manifestJson: { capabilities: ["oauth.broker.provide"] },
    },
  ];
  const companySettingsRows = [
    { pluginId: PLUGIN_ID, companyId: COMPANY_A, enabled: true },
  ];
  const configRows = [
    { id: "cfg-1", pluginId: PLUGIN_ID, companyId: COMPANY_A },
  ];
  let queryIndex = 0;
  const select = vi.fn(() => ({
    from: () => ({
      where: () => {
        const idx = queryIndex % 3;
        queryIndex += 1;
        if (idx === 0) {
          return {
            orderBy: async () => pluginRows,
            limit: async () => companySettingsRows,
          };
        }
        if (idx === 1) {
          return {
            limit: async () => companySettingsRows,
          };
        }
        return {
          limit: async () => configRows,
        };
      },
    }),
  }));
  return { select } as unknown as Db;
}

function createWorkerManager(handler: (method: string, params: unknown) => Promise<unknown>) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const manager = {
    isRunning: vi.fn((pluginId: string) => pluginId === PLUGIN_ID),
    getWorker: vi.fn((pluginId: string) =>
      pluginId === PLUGIN_ID
        ? {
            supportedMethods: [
              "getOAuthBrokerStatus",
              "startBrokerAuthorization",
              "claimBrokerCredentials",
              "refreshBrokerCredentials",
              "revokeBrokerToken",
            ],
          }
        : undefined,
    ),
    call: vi.fn(async (_pluginId: string, method: string, params: unknown) => {
      calls.push({ method, params });
      return handler(method, params);
    }),
  } as unknown as PluginWorkerManager;
  return { manager, calls };
}

describe("independent OAuth broker Google profiles and legacy grant pinning", () => {
  it("allows an independent broker plugin advertising people.read and chat.read to start authorization without hitting built-in Google app policy", async () => {
    const db = readyPluginDb();
    const { manager, calls } = createWorkerManager(async (method, params) => {
      if (method === "getOAuthBrokerStatus") {
        return {
          configured: true,
          status: "active",
          confirmed: true,
          brokerBaseUrl: BROKER_BASE_URL,
          capabilities: ["people.read", "chat.read"],
        };
      }
      if (method === "startBrokerAuthorization") {
        const record = params as { profile: string };
        return {
          authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?client_id=acme-app&profile=${encodeURIComponent(record.profile)}`,
          expiresAt: "2099-01-01T00:10:00.000Z",
        };
      }
      throw new Error(`Unexpected RPC ${method}`);
    });

    const connector = await resolveOAuthBrokerConnector(db, {
      companyId: COMPANY_A,
      pluginWorkerManager: manager,
      skipEnvLegacyFallback: true,
      env: {},
    });
    expect(connector?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));

    const peopleStart = await connector!.startAuthorization({
      subject: "user-1",
      companyId: COMPANY_A,
      profile: "people.read",
      returnUri: "https://tenant.example/api/tools/oauth/cloud-connector/callback",
      returnState: "state-people",
    });
    expect(peopleStart.authorizationUrl).toContain("profile=people.read");

    const chatStart = await connector!.startAuthorization({
      subject: "user-1",
      companyId: COMPANY_A,
      profile: "chat.read",
      returnUri: "https://tenant.example/api/tools/oauth/cloud-connector/callback",
      returnState: "state-chat",
    });
    expect(chatStart.authorizationUrl).toContain("profile=chat.read");

    // Still enforces the plugin's own advertised capabilities/status.
    await expect(
      connector!.startAuthorization({
        subject: "user-1",
        companyId: COMPANY_A,
        profile: "gmail.draft",
        returnUri: "https://tenant.example/api/tools/oauth/cloud-connector/callback",
        returnState: "state-unadvertised",
      }),
    ).rejects.toMatchObject({
      code: "CONNECTOR_REQUEST_FAILED",
      brokerReason: "PROFILE_NOT_AVAILABLE",
    });

    const startProfiles = calls
      .filter((entry) => entry.method === "startBrokerAuthorization")
      .map((entry) => (entry.params as { profile: string }).profile);
    expect(startProfiles).toEqual(["people.read", "chat.read"]);
  });

  it("pins pre-existing legacy grants without oauth.brokerId to legacy end-to-end through resolveOAuthBrokerConnector on refresh and revoke", async () => {
    const pluginDb = readyPluginDb();
    const { manager, calls } = createWorkerManager(async (method) => {
      if (method === "getOAuthBrokerStatus") {
        return {
          configured: true,
          status: "active",
          confirmed: true,
          brokerBaseUrl: BROKER_BASE_URL,
          capabilities: ["gmail.draft", "workspace.all"],
        };
      }
      throw new Error(`Plugin broker must never receive legacy tokens (called ${method})`);
    });

    // Active broker plugin exists for COMPANY_A, while legacy connector is unavailable (null).
    const currentCloudConnector = (companyId?: string, pinnedBrokerId?: string) =>
      resolveOAuthBrokerConnector(pluginDb, {
        companyId,
        pinnedBrokerId,
        pluginWorkerManager: manager,
        legacyConnector: null,
        skipEnvLegacyFallback: true,
        env: {},
      });

    // Confirm unpinned resolution DOES select the active plugin.
    const unpinned = await currentCloudConnector(COMPANY_A);
    expect(unpinned?.brokerId).toBe(pluginOAuthBrokerId(PLUGIN_KEY));

    // 1. Refresh on a pre-existing legacy grant (no oauth.brokerId) pins to "legacy" and fails closed.
    const fixedNow = new Date("2026-12-04T12:00:00.000Z");
    const legacyConnection = {
      id: "conn-google-1",
      companyId: COMPANY_A,
      authKind: "oauth",
      credentialSource: "paperclip_vault",
      config: {
        oauth: {
          strategy: "paperclip_cloud_connector",
          provider: "google",
          connectorProfile: "gmail.draft",
          connectorSubjectUserId: "user-1",
        },
      },
    } as unknown as typeof toolConnections.$inferSelect;
    const legacyGrant = {
      id: "grant-legacy-1",
      companyId: COMPANY_A,
      connectionId: "conn-google-1",
      kind: "user",
      status: "active",
      subjectUserId: "user-1",
      subjectAgentId: null,
      credentialSecretRefs: [
        { configPath: "oauth.access_token", secretId: "sec-access" },
        { configPath: "oauth.refresh_token", secretId: "sec-refresh" },
      ],
      providerTenant: {
        externalId: "user-1",
        oauth: {
          strategy: "paperclip_cloud_connector",
          accessTokenExpiresAt: new Date(fixedNow.getTime() + 5 * 60_000).toISOString(),
        },
      },
    } as unknown as typeof connectionGrants.$inferSelect;

    const refresh = createOAuthGrantRefresh({} as Db, {
      now: () => fixedNow,
      getConnectionRow: vi.fn(async () => legacyConnection),
      currentCloudConnector,
      exchangeOAuthToken: vi.fn(),
      store: {
        getOAuthGrantRow: vi.fn(async () => legacyGrant),
        resolveOAuthGrantSecret: vi.fn(async () => ({ value: "legacy-secret-refresh-token", latestVersion: 1 })),
        createOrRotateOAuthSecret: vi.fn(),
        oauthClientForConnection: vi.fn(),
        syncCredentialBindings: vi.fn(),
      },
      leases: {
        acquireOAuthGrantRefreshLease: vi.fn(async () => ({ leaseId: "lease-1", grant: legacyGrant })),
        clearOAuthGrantRefreshLease: vi.fn(async () => legacyGrant),
      },
    });

    await expect(
      refresh({
        companyId: COMPANY_A,
        connectionId: "conn-google-1",
        grantId: "grant-legacy-1",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });

    // 2. Revoke on a pre-existing legacy grant also pins to "legacy" and fails closed end-to-end.
    const removalDb: Record<string, unknown> = {
      insert: vi.fn(() => ({ values: vi.fn(async () => undefined) })),
      update: vi.fn(() => ({ set: () => ({ where: async () => undefined }) })),
      execute: vi.fn(async () => []),
      select: vi.fn((columns?: Record<string, unknown>) => ({
        from: () => ({
          where: () => {
            const rows = columns && "providerTenant" in columns
              ? [{ providerTenant: legacyGrant.providerTenant, credentialSecretRefs: legacyGrant.credentialSecretRefs }]
              : [];
            return Object.assign(Promise.resolve(rows), { for: () => Promise.resolve(rows) });
          },
        }),
      })),
    };
    removalDb.transaction = vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(removalDb));
    const currentCloudConnectorSpy = vi.fn(currentCloudConnector);
    const removal = createManagedGoogleAccessRemoval(removalDb as unknown as Db, {
      currentCloudConnector: currentCloudConnectorSpy,
    });
    const prepared = await removal.prepare(
      legacyConnection,
      [legacyGrant],
      undefined,
      { removingConnection: true, removeSecret: vi.fn(async () => true) },
    );
    expect(prepared).not.toBeNull();
    await expect(prepared!.send()).resolves.toEqual({
      provider: "google",
      result: "not_ended",
      outcomes: ["broker_unavailable"],
    });
    expect(currentCloudConnectorSpy).toHaveBeenCalledWith(COMPANY_A, LEGACY_OAUTH_BROKER_ID);
    expect(
      calls.filter(
        (entry) => entry.method === "refreshBrokerCredentials" || entry.method === "revokeBrokerToken",
      ),
    ).toEqual([]);
  });

  it("allows self-hosted companies with an authorized oauth.broker.provide plugin to expose and start Google OAuth while keeping self-hosted companies without a plugin Cloud-only", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "");
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_STACK_TOKEN", "");
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", undefined);
    try {
      expect(isCloudManagedInstance()).toBe(false);
      expect(getCloudRuntimeIdentity()).toBeNull();
      expect(paperclipGoogleSignInAvailable()).toBe(false);

      const pluginDb = readyPluginDb();
      const { manager, calls } = createWorkerManager(async (method, params) => {
        if (method === "getOAuthBrokerStatus") {
          return {
            configured: true,
            status: "active",
            confirmed: true,
            brokerBaseUrl: BROKER_BASE_URL,
            capabilities: ["workspace.all", "gmail.draft", "people.read"],
          };
        }
        if (method === "startBrokerAuthorization") {
          const record = params as { profile: string; returnState: string };
          return {
            authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?client_id=self-hosted-plugin&profile=${encodeURIComponent(record.profile)}&state=${encodeURIComponent(record.returnState)}`,
            expiresAt: "2099-01-01T00:10:00.000Z",
          };
        }
        throw new Error(`Unexpected RPC ${method}`);
      });

      // 1. Authorized plugin broker availability on self-hosted exposes advertised Google methods.
      const availability = await resolveOAuthBrokerAvailability(pluginDb, {
        companyId: COMPANY_A,
        pluginWorkerManager: manager,
        env: {},
      });
      expect(availability).toEqual({
        source: "plugin",
        profiles: ["workspace.all", "gmail.draft", "people.read"],
      });

      const googleWorkspaceApp = APP_DEFINITIONS.find((app) => app.slug === "google-workspace")!;
      const gmailApp = APP_DEFINITIONS.find((app) => app.slug === "gmail")!;
      const contactsApp = APP_DEFINITIONS.find((app) => app.slug === "google-people")!;
      const chatApp = APP_DEFINITIONS.find((app) => app.slug === "google-chat")!;
      const isPluginBroker = availability.source === "plugin";

      const workspaceForPlugin = appWithPaperclipCloudConnectorAvailability(
        googleWorkspaceApp,
        availability.profiles,
        isPluginBroker || paperclipGoogleSignInAvailable(),
        { brokerManagedProfiles: isPluginBroker },
      );
      expect(workspaceForPlugin.methods.map((method) => method.key)).toContain("paperclip-workspace");
      expect(workspaceForPlugin.ownershipAvailability?.platform_shared).toBe(true);

      const gmailForPlugin = appWithPaperclipCloudConnectorAvailability(
        gmailApp,
        availability.profiles,
        isPluginBroker || paperclipGoogleSignInAvailable(),
        { brokerManagedProfiles: isPluginBroker },
      );
      expect(gmailForPlugin.methods.map((method) => method.key)).toContain("paperclip-draft");
      expect(gmailForPlugin.ownershipAvailability?.platform_shared).toBe(true);

      const contactsForPlugin = appWithPaperclipCloudConnectorAvailability(
        contactsApp,
        availability.profiles,
        isPluginBroker || paperclipGoogleSignInAvailable(),
        { brokerManagedProfiles: isPluginBroker },
      );
      expect(contactsForPlugin.methods.some((method) => method.connectorProfile === "people.read")).toBe(true);
      expect(contactsForPlugin.ownershipAvailability?.platform_shared).toBe(true);

      // Unadvertised Google profiles stay hidden even with a plugin broker.
      const chatForPlugin = appWithPaperclipCloudConnectorAvailability(
        chatApp,
        availability.profiles,
        isPluginBroker || paperclipGoogleSignInAvailable(),
        { brokerManagedProfiles: isPluginBroker },
      );
      expect(chatForPlugin.ownershipAvailability?.platform_shared).toBe(false);

      // 2. Starting Google authorization on self-hosted with the authorized plugin succeeds without hitting google_sign_in_cloud_only.
      const oauthStateInsertValues = vi.fn(async () => undefined);
      const startDb = {
        delete: vi.fn(() => ({ where: vi.fn(async () => undefined) })),
        insert: vi.fn(() => ({ values: oauthStateInsertValues })),
        select: vi.fn(() => ({
          from: () => ({
            where: () => ({
              limit: async () => [],
            }),
          }),
        })),
      } as unknown as Db;
      const gmailConfig = {
        sourceTemplateKey: "gmail",
        connectionMethodKey: "paperclip-draft",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        oauth: {
          strategy: "paperclip_cloud_connector",
          provider: "google",
          connectorProfile: "gmail.draft",
        },
      };
      const gmailConnection = {
        id: "conn-self-hosted-gmail",
        companyId: COMPANY_A,
        name: "Self-Hosted Gmail",
        status: "active",
        authKind: "oauth",
        credentialSource: "paperclip_vault",
        credentialPolicy: "per_user",
        transport: "mcp_remote",
        config: gmailConfig,
        transportConfig: {
          sourceTemplateKey: "gmail",
          connectionMethodKey: "paperclip-draft",
        },
        credentialDestinations: credentialDestinations(gmailConfig),
      } as unknown as typeof toolConnections.$inferSelect;

      const startWithPlugin = createOAuthAuthorizationStart(startDb, {
        now: () => new Date("2026-12-04T12:00:00.000Z"),
        getConnectionRow: vi.fn(async () => gmailConnection),
        setupPolicy: {
          assertConnectorConnectionSetupEnabled: vi.fn(async () => undefined),
          assertExperimentalConnectorSetupEnabled: vi.fn(async () => undefined),
        } as never,
        fixedPersonalIdentityForReconnect: vi.fn(async () => null) as never,
        currentCloudConnector: (companyId?: string, pinnedBrokerId?: string) =>
          resolveOAuthBrokerConnector(pluginDb, {
            companyId,
            pinnedBrokerId,
            pluginWorkerManager: manager,
            skipEnvLegacyFallback: true,
            env: {},
          }),
        vercelConnect: null,
        ensureOAuthClient: vi.fn() as never,
        oauthEndpointsForConnection: vi.fn() as never,
        assertOAuthEndpointUrl: vi.fn((_kind, url) => url),
      });

      const started = await startWithPlugin(COMPANY_A, gmailConnection.id, {
        redirectUri: "https://selfhosted.example/api/tools/oauth/callback",
        actor: { actorType: "user", actorId: "user-1" },
      });
      expect(started.provider).toBe("google");
      expect(started.authorizationUrl).toContain("client_id=self-hosted-plugin");
      expect(started.authorizationUrl).toContain("profile=gmail.draft");
      expect(calls.some((entry) => entry.method === "startBrokerAuthorization")).toBe(true);
      expect(oauthStateInsertValues).toHaveBeenCalledTimes(1);

      // 3. A self-hosted company WITHOUT an authorized plugin keeps Google Cloud-only.
      const noPluginDb = {
        select: vi.fn(() => ({
          from: () => ({
            where: () => ({
              orderBy: async () => [],
              limit: async () => [],
            }),
          }),
        })),
      } as unknown as Db;
      const noPluginAvailability = await resolveOAuthBrokerAvailability(noPluginDb, {
        companyId: "99999999-9999-4999-8999-999999999999",
        pluginWorkerManager: manager,
        env: {},
      });
      expect(noPluginAvailability).toEqual({ source: "none", profiles: [] });

      const workspaceWithoutPlugin = appWithPaperclipCloudConnectorAvailability(
        googleWorkspaceApp,
        ["workspace.all", "gmail.draft"],
        paperclipGoogleSignInAvailable(),
        { brokerManagedProfiles: false },
      );
      expect(workspaceWithoutPlugin.methods.map((method) => method.key)).toEqual(["customer-workspace-oauth"]);
      expect(workspaceWithoutPlugin.ownershipAvailability?.platform_shared).toBe(false);

      const startWithoutPlugin = createOAuthAuthorizationStart(startDb, {
        now: () => new Date("2026-12-04T12:00:00.000Z"),
        getConnectionRow: vi.fn(async () => gmailConnection),
        setupPolicy: {
          assertConnectorConnectionSetupEnabled: vi.fn(async () => undefined),
          assertExperimentalConnectorSetupEnabled: vi.fn(async () => undefined),
        } as never,
        fixedPersonalIdentityForReconnect: vi.fn(async () => null) as never,
        currentCloudConnector: (companyId?: string, pinnedBrokerId?: string) =>
          resolveOAuthBrokerConnector(noPluginDb, {
            companyId,
            pinnedBrokerId,
            pluginWorkerManager: manager,
            skipEnvLegacyFallback: true,
            env: {},
          }),
        vercelConnect: null,
        ensureOAuthClient: vi.fn() as never,
        oauthEndpointsForConnection: vi.fn() as never,
        assertOAuthEndpointUrl: vi.fn((_kind, url) => url),
      });

      await expect(
        startWithoutPlugin("99999999-9999-4999-8999-999999999999", gmailConnection.id, {
          redirectUri: "https://selfhosted.example/api/tools/oauth/callback",
          actor: { actorType: "user", actorId: "user-1" },
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: "google_sign_in_cloud_only" },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
