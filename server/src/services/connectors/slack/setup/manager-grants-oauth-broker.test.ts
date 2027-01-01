import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  chatEndpoints,
  chatSlackManagerGrants,
  chatSlackRegistrations,
  companySecrets,
  instanceSettings,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  toolOauthStates,
  type Db,
} from "@paperclipai/db";
import { SLACK_MANAGER_SCOPES } from "@paperclipai/shared";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../../../bundled-plugins.js";
import { isCloudManagedInstance } from "../../../cloud-instance.js";
import { getCloudRuntimeIdentity } from "../../../cloud-runtime-identity.js";
import { distributionBundleDigest } from "../../../distribution-plugin-catalog.js";
import { LEGACY_OAUTH_BROKER_ID, pluginOAuthBrokerId } from "../../../oauth-broker-plugin.js";
import { registerDbPluginWorkerManager } from "../../../plugin-worker-registry.js";
import type { PluginWorkerManager } from "../../../plugin-worker-manager.js";
import type { SlackRegistrationStore, SlackSetupActor } from "./registration.js";

const secretStore = new Map<string, { companyId: string; ownerUserId: string; definitionId: string; value: string }>();

vi.mock("../../../connection-credentials.js", () => ({
  writeConnectionCredential: vi.fn(async (_db: unknown, input: {
    companyId: string;
    ownerUserId?: string | null;
    value: string;
    existingRef?: { secretId: string };
  }) => {
    const id = input.existingRef?.secretId ?? randomUUID();
    const existing = secretStore.get(id);
    const definitionId = existing?.definitionId ?? randomUUID();
    secretStore.set(id, {
      companyId: input.companyId,
      ownerUserId: input.ownerUserId ?? "user-1",
      definitionId,
      value: input.value,
    });
    return { secret: { id }, created: !existing, definitionId };
  }),
}));

vi.mock("../../../secrets.js", () => ({
  secretService: () => ({
    resolveUserSecretValue: vi.fn(async (_companyId: string, query: { definitionId: string }) => {
      for (const entry of secretStore.values()) {
        if (entry.definitionId === query.definitionId) return { value: entry.value };
      }
      return null;
    }),
    remove: vi.fn(async (id: string) => {
      secretStore.delete(id);
    }),
  }),
}));

import {
  createSlackManagerGrants,
  SLACK_MANAGER_BROKER_ID_METADATA_KEY,
} from "./manager-grants.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const ENDPOINT_ID = "22222222-2222-4222-8222-222222222222";
const CONNECTION_ID = "33333333-3333-4333-8333-333333333333";
const PLUGIN_A_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLUGIN_B_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PLUGIN_A_KEY = "acme.slack-broker-a";
const PLUGIN_B_KEY = "acme.slack-broker-b";
const ACTOR: SlackSetupActor = {
  userId: "user-1",
  sessionId: "sess-1",
  requester: null,
  bypassPermissionCheck: true,
};

const ENV_KEYS = [
  "PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN",
  "PAPERCLIP_MANAGED_CONFIG",
  BUNDLED_CATALOG_ROOT_ENV_VAR,
  "PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED",
  "PAPERCLIP_CLOUD_CONNECTOR_BASE_URL",
  "PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT",
  "PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID",
  "PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY",
  "PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY",
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>) {
  for (const key of ENV_KEYS) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    const next = values[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
}

function rawPrivateKey(type: "ed25519" | "x25519") {
  const { privateKey } = type === "ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("x25519");
  return Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url").toString("base64url");
}

async function createDistributionCatalog(entries: Array<{ catalogKey: string; pluginKey: string }>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "slack-manager-pin-catalog-"));
  const catalogPlugins = [];
  for (const entry of entries) {
    const dir = path.join(root, "distribution", entry.catalogKey);
    await mkdir(path.join(dir, "dist"), { recursive: true });
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
    );
    await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(dir, "dist/worker.js"), "export {};");
    catalogPlugins.push({
      key: entry.catalogKey,
      pluginKey: entry.pluginKey,
      version: "1.0.0",
      directory: entry.catalogKey,
      digest: distributionBundleDigest(dir),
    });
  }
  await writeFile(
    path.join(root, "distribution/catalog.json"),
    JSON.stringify({ schemaVersion: 1, plugins: catalogPlugins }),
  );
  return root;
}

interface GrantRow {
  id: string;
  companyId: string;
  userId: string;
  slackUserId: string;
  workspaceId: string;
  workspaceName: string;
  managerAppId: string;
  status: "active" | "revoked" | "reauthorize";
  accessSecretId: string | null;
  refreshSecretId: string | null;
  revision: number;
  rateLimits: Record<string, string>;
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StateRow {
  state: string;
  companyId: string;
  connectionId: string;
  codeVerifier: string;
  createdByActorType: string;
  createdByActorId: string;
  createdBySessionId: string | null;
  requestedScopes: string[];
  expiresAt: Date;
}

function collectSqlStrings(node: unknown, out = new Set<string>(), seen = new WeakSet<object>()): Set<string> {
  if (typeof node === "string") {
    out.add(node);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  if (seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectSqlStrings(item, out, seen);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if ("queryChunks" in rec) collectSqlStrings(rec.queryChunks, out, seen);
  if ("value" in rec) collectSqlStrings(rec.value, out, seen);
  return out;
}

function createHarness(
  initialPlugins: Array<{ id: string; pluginKey: string; installOrder: number }>,
  initialPluginConfigs: Array<{ id: string; pluginId: string; companyId: string }> = [],
) {
  const pluginRows = initialPlugins.map(p => ({
    ...p,
    status: "ready",
    installedAt: new Date("2026-01-01T00:00:00.000Z"),
    manifestJson: { capabilities: ["oauth.broker.provide"] },
  }));
  const grantRows: GrantRow[] = [];
  const stateRows: StateRow[] = [];
  const loggedActivities: Array<Record<string, unknown>> = [];

  function selectFrom(table: unknown) {
    let rows: unknown[] = [];
    if (table === plugins) {
      rows = [...pluginRows].sort((a, b) => a.installOrder - b.installOrder);
    } else if (table === pluginConfig) {
      rows = [...initialPluginConfigs];
    } else if (table === pluginCompanySettings || table === chatSlackRegistrations) {
      rows = [];
    } else if (table === instanceSettings) {
      rows = [{ id: "settings-1", singletonKey: "default", general: {}, experimental: { enableChatConnectors: true } }];
    } else if (table === chatSlackManagerGrants) {
      rows = [...grantRows];
    } else if (table === toolOauthStates) {
      rows = [...stateRows];
    } else if (table === companySecrets) {
      rows = [...secretStore.entries()].map(([id, s]) => ({
        id,
        companyId: s.companyId,
        scope: "user",
        ownerUserId: s.ownerUserId,
        userSecretDefinitionId: s.definitionId,
      }));
    }
    const chain = {
      where: (condition?: unknown) => {
        // Minimal filtering by secret id when querying companySecrets so access vs refresh resolve accurately
        if (table === companySecrets && condition && typeof condition === "object") {
          const strings = collectSqlStrings(condition);
          rows = rows.filter(r => strings.has((r as { id: string }).id));
        } else if (table === pluginConfig && condition && typeof condition === "object") {
          const strings = collectSqlStrings(condition);
          rows = rows.filter(r => {
            const cfg = r as { pluginId: string; companyId: string };
            return strings.has(cfg.pluginId) && strings.has(cfg.companyId);
          });
        }
        return chain;
      },
      orderBy: () => chain,
      limit: (n: number) => {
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
  }

  function makeDbOps() {
    return {
      select: () => ({ from: selectFrom }),
      execute: async () => [],
      insert: (table: unknown) => ({
        values: (val: Record<string, unknown>) => {
          if (table === toolOauthStates) {
            stateRows.push(val as unknown as StateRow);
            return Promise.resolve([val]);
          }
          if (table === activityLog) {
            loggedActivities.push(val);
            const p = Promise.resolve([{ id: "act-1" }]);
            return Object.assign(p, { returning: async () => [{ id: "act-1" }] });
          }
          if (table === chatSlackManagerGrants) {
            const createOrUpdate = () => {
              let existing = grantRows.find(
                g => g.companyId === val.companyId
                  && g.userId === val.userId
                  && g.managerAppId === val.managerAppId
                  && g.workspaceId === val.workspaceId,
              );
              if (!existing) {
                existing = {
                  id: randomUUID(),
                  companyId: String(val.companyId),
                  userId: String(val.userId),
                  slackUserId: String(val.slackUserId),
                  workspaceId: String(val.workspaceId),
                  workspaceName: String(val.workspaceName),
                  managerAppId: String(val.managerAppId),
                  status: "active",
                  accessSecretId: null,
                  refreshSecretId: null,
                  revision: 0,
                  rateLimits: {},
                  expiresAt: null,
                  createdAt: new Date(),
                  updatedAt: new Date(),
                };
                grantRows.push(existing);
              }
              return [existing];
            };
            return {
              onConflictDoUpdate: () => ({
                returning: async () => createOrUpdate(),
              }),
              returning: async () => createOrUpdate(),
            };
          }
          return Promise.resolve([val]);
        },
      }),
      update: (table: unknown) => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            if (table === chatSlackManagerGrants && grantRows.length > 0) {
              const row = grantRows[0]!;
              const mergedRateLimits = (() => {
                for (const raw of collectSqlStrings(patch.rateLimits)) {
                  try {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                      return parsed as Record<string, string>;
                    }
                  } catch {
                    // Not JSON
                  }
                }
                return null;
              })();
              Object.assign(row, {
                ...patch,
                ...(mergedRateLimits ? { rateLimits: { ...row.rateLimits, ...mergedRateLimits } } : {}),
              });
              const result = [row];
              return Object.assign(Promise.resolve(result), { returning: async () => result });
            }
            if (table === chatEndpoints) {
              return Object.assign(Promise.resolve([]), { returning: async () => [] });
            }
            return Object.assign(Promise.resolve([]), { returning: async () => [] });
          },
        }),
      }),
      delete: (table: unknown) => ({
        where: () => {
          let removed: unknown[] = [];
          if (table === toolOauthStates) {
            removed = stateRows.splice(0, stateRows.length);
          }
          return Object.assign(Promise.resolve(removed), { returning: async () => removed });
        },
      }),
    };
  }

  const ops = makeDbOps();
  const fakeDb = {
    ...ops,
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(makeDbOps()),
  } as unknown as Db;

  const store = {
    db: fakeDb,
    options: {
      publicOrigin: () => "https://paperclip.paperclip.app",
      webhookOrigin: () => "https://paperclip.paperclip.app",
      withLock: async <T>(_id: string, fn: (lease: { assertOwned: () => Promise<void> }) => Promise<T>) => fn({ assertOwned: async () => {} }),
    },
    endpoint: async () => ({
      endpoint: {
        id: ENDPOINT_ID,
        companyId: COMPANY_ID,
        status: "active",
        setup: { slackSetupMethod: "managed", runtimeGeneration: 0 },
      },
      connection: { id: CONNECTION_ID, status: "active" },
    }),
    registration: async () => null,
    origin: (value: string) => new URL(value).origin,
    api: async () => ({}),
  } as unknown as SlackRegistrationStore;

  return { fakeDb, store, pluginRows, grantRows, stateRows, loggedActivities };
}

beforeEach(() => {
  secretStore.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (key in savedEnv) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
      delete savedEnv[key];
    }
  }
});

describe("Slack manager OAuth broker pinning", () => {
  it("persists originating brokerId on complete() and fails closed on refresh and revoke when plugin A stops even if plugin B and legacy exist", async () => {
    const root = await createDistributionCatalog([
      { catalogKey: "broker-a", pluginKey: PLUGIN_A_KEY },
      { catalogKey: "broker-b", pluginKey: PLUGIN_B_KEY },
    ]);
    const legacyFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("legacy broker HTTP endpoint must never be called for a plugin-pinned grant");
    });

    try {
      setEnv({
        PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-fixture",
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
        PAPERCLIP_MANAGED_CONFIG: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "2026.720.0",
          features: {},
          plugins: {
            autoInstall: ["broker-a", "broker-b"],
            enabledCompanies: {
              "broker-a": [COMPANY_ID],
              "broker-b": [COMPANY_ID],
            },
          },
        }),
        PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "https://my.paperclip.app",
        PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "production",
        PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: "stack-paperclip",
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: rawPrivateKey("ed25519"),
        PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: rawPrivateKey("x25519"),
      });

      const { fakeDb, store, grantRows, loggedActivities } = createHarness([
        { id: PLUGIN_A_ID, pluginKey: PLUGIN_A_KEY, installOrder: 1 },
        { id: PLUGIN_B_ID, pluginKey: PLUGIN_B_KEY, installOrder: 2 },
      ]);

      let pluginARunning = true;
      const pluginACalls: string[] = [];
      const pluginBCalls: string[] = [];

      const workerManager = {
        isRunning: (id: string) => (id === PLUGIN_A_ID ? pluginARunning : id === PLUGIN_B_ID),
        getWorker: () => ({
          supportedMethods: [
            "getOAuthBrokerStatus",
            "startBrokerAuthorization",
            "claimBrokerCredentials",
            "refreshBrokerCredentials",
            "revokeBrokerToken",
          ],
        }),
        call: async (id: string, method: string, params: Record<string, unknown>) => {
          if (id === PLUGIN_B_ID) {
            pluginBCalls.push(method);
            throw new Error(`Plugin B must never receive ${method} for a plugin-A grant`);
          }
          pluginACalls.push(method);
          if (method === "getOAuthBrokerStatus") {
            return {
              configured: true,
              status: "active",
              confirmed: true,
              capabilities: ["slack.manager"],
              slackManagerAppId: "APLUGINA1",
              brokerOrigin: "https://broker-a.example.test",
            };
          }
          if (method === "startBrokerAuthorization") {
            return {
              authorizationUrl: `https://slack.com/oauth/v2/authorize?state=${encodeURIComponent(String(params.returnState))}`,
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          if (method === "claimBrokerCredentials") {
            return {
              v: 1,
              accessToken: "xoxe-plugin-a-access",
              refreshToken: "xoxe-plugin-a-refresh",
              tokenType: "user",
              accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshTokenExpiresAt: null,
              scopes: [...SLACK_MANAGER_SCOPES],
              subject: ACTOR.userId,
              companyId: COMPANY_ID,
              instanceId: "stack-paperclip",
              environment: "production",
              provider: "slack",
              profile: "slack.manager",
              slackManager: {
                appId: "APLUGINA1",
                workspaceId: "T12345",
                workspaceName: "Acme",
                userId: "U12345",
              },
            };
          }
          if (method === "refreshBrokerCredentials") {
            return {
              v: 1,
              accessToken: "xoxe-plugin-a-rotated",
              refreshToken: "xoxe-plugin-a-refresh-2",
              tokenType: "user",
              accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshTokenExpiresAt: null,
              scopes: [...SLACK_MANAGER_SCOPES],
              subject: ACTOR.userId,
              companyId: COMPANY_ID,
              instanceId: "stack-paperclip",
              environment: "production",
              provider: "slack",
              profile: "slack.manager",
            };
          }
          return { outcome: "revoked" };
        },
      } as unknown as PluginWorkerManager;

      registerDbPluginWorkerManager(fakeDb, workerManager);
      const grants = createSlackManagerGrants(store);

      // 1. Mint a Slack manager grant via plugin A
      const auth = await grants.authorize(ENDPOINT_ID, ACTOR);
      const state = new URL(auth.authorizationUrl).searchParams.get("state")!;
      // If plugin A stops before callback, complete() MUST fail closed and never call plugin B or legacy
      pluginARunning = false;
      await expect(grants.complete(state, "claim-a-1", null, ACTOR)).rejects.toMatchObject({
        status: 422,
        details: { code: "slack_managed_unavailable" },
      });
      expect(pluginBCalls).toEqual([]);
      expect(legacyFetchSpy).not.toHaveBeenCalled();

      // Restart plugin A -> complete() succeeds and persists plugin:acme.slack-broker-a on the grant
      pluginARunning = true;
      await grants.complete(state, "claim-a-1", null, ACTOR);

      expect(grantRows).toHaveLength(1);
      expect(grantRows[0]!.rateLimits[SLACK_MANAGER_BROKER_ID_METADATA_KEY]).toBe(pluginOAuthBrokerId(PLUGIN_A_KEY));

      // 2. Refresh while plugin A is running routes ONLY to plugin A
      grantRows[0]!.expiresAt = new Date(0);
      const refreshed = await grants.token(grantRows[0]!.id, COMPANY_ID, ACTOR);
      expect(refreshed.token).toBe("xoxe-plugin-a-rotated");
      expect(pluginACalls).toContain("refreshBrokerCredentials");
      expect(pluginBCalls).toEqual([]);
      expect(legacyFetchSpy).not.toHaveBeenCalled();

      // 3. Stop plugin A while plugin B is running and legacy env is configured
      pluginARunning = false;
      grantRows[0]!.expiresAt = new Date(0);

      // Refresh must fail closed and NEVER call plugin B or legacy
      await expect(grants.token(grantRows[0]!.id, COMPANY_ID, ACTOR)).rejects.toMatchObject({
        status: 422,
        details: { code: "slack_managed_unavailable" },
      });
      expect(pluginBCalls).toEqual([]);
      expect(legacyFetchSpy).not.toHaveBeenCalled();

      // Revoke must fail closed on remote revocation (providerRevoked: false) and NEVER send tokens to plugin B or legacy
      await grants.revoke(grantRows[0]!.id, COMPANY_ID, ACTOR);
      expect(grantRows[0]!.status).toBe("revoked");
      expect(secretStore.size).toBe(0);
      expect(pluginBCalls).toEqual([]);
      expect(legacyFetchSpy).not.toHaveBeenCalled();
      expect(loggedActivities.at(-1)).toMatchObject({
        action: "chat_slack.manager_revoked",
        details: { workspaceId: "T12345", providerRevoked: false },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("pins pre-existing legacy Slack manager grants (no saved brokerId) to legacy and never leaks tokens to a newly added plugin", async () => {
    const root = await createDistributionCatalog([
      { catalogKey: "broker-b", pluginKey: PLUGIN_B_KEY },
    ]);

    try {
      setEnv({
        PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-fixture",
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
        PAPERCLIP_MANAGED_CONFIG: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "2026.720.0",
          features: {},
          plugins: {
            autoInstall: ["broker-b"],
            enabledCompanies: { "broker-b": [COMPANY_ID] },
          },
        }),
        PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
        // Legacy connector env absent -> pinned "legacy" must fail closed rather than falling over to plugin B
        PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: undefined,
      });

      const { fakeDb, store, grantRows, loggedActivities } = createHarness([
        { id: PLUGIN_B_ID, pluginKey: PLUGIN_B_KEY, installOrder: 1 },
      ]);

      const accessSecretId = randomUUID();
      const refreshSecretId = randomUUID();
      secretStore.set(accessSecretId, {
        companyId: COMPANY_ID,
        ownerUserId: ACTOR.userId,
        definitionId: randomUUID(),
        value: "xoxe-legacy-access-secret",
      });
      secretStore.set(refreshSecretId, {
        companyId: COMPANY_ID,
        ownerUserId: ACTOR.userId,
        definitionId: randomUUID(),
        value: "xoxe-legacy-refresh-secret",
      });
      grantRows.push({
        id: randomUUID(),
        companyId: COMPANY_ID,
        userId: ACTOR.userId,
        slackUserId: "U99999",
        workspaceId: "T99999",
        workspaceName: "Legacy Workspace",
        managerAppId: "ALEGACY1",
        status: "active",
        accessSecretId,
        refreshSecretId,
        revision: 1,
        rateLimits: {}, // Pre-existing legacy grant with no brokerId metadata
        expiresAt: new Date(0),
        createdAt: new Date("2025-01-01T00:00:00.000Z"),
        updatedAt: new Date("2025-01-01T00:00:00.000Z"),
      });

      const pluginBCalls: string[] = [];
      const workerManager = {
        isRunning: (id: string) => id === PLUGIN_B_ID,
        getWorker: () => ({
          supportedMethods: [
            "getOAuthBrokerStatus",
            "refreshBrokerCredentials",
            "revokeBrokerToken",
          ],
        }),
        call: async (_id: string, method: string) => {
          pluginBCalls.push(method);
          if (method === "getOAuthBrokerStatus") {
            return {
              configured: true,
              status: "active",
              confirmed: true,
              capabilities: ["slack.manager"],
              slackManagerAppId: "ALEGACY1",
            };
          }
          throw new Error(`Plugin B must never receive ${method} for a legacy grant`);
        },
      } as unknown as PluginWorkerManager;

      registerDbPluginWorkerManager(fakeDb, workerManager);
      const grants = createSlackManagerGrants(store);

      // choices() under plugin B must not advertise an incompatible legacy grant even if managerAppId matches
      const choices = await grants.choices(COMPANY_ID, ACTOR);
      expect(choices.workspaces).toEqual([]);

      // token() refresh pins to LEGACY_OAUTH_BROKER_ID, fails closed because legacy is absent, never calls plugin B
      pluginBCalls.length = 0;
      await expect(grants.token(grantRows[0]!.id, COMPANY_ID, ACTOR)).rejects.toMatchObject({
        status: 422,
        details: { code: "slack_managed_unavailable" },
      });
      expect(pluginBCalls).toEqual([]);

      // revoke() pins to LEGACY_OAUTH_BROKER_ID, fails closed on remote revoke (providerRevoked: false), never sends legacy tokens to plugin B
      await grants.revoke(grantRows[0]!.id, COMPANY_ID, ACTOR);
      expect(grantRows[0]!.status).toBe("revoked");
      expect(pluginBCalls).toEqual([]);
      expect(loggedActivities.at(-1)).toMatchObject({
        action: "chat_slack.manager_revoked",
        details: { workspaceId: "T99999", providerRevoked: false },
      });

      // Explicit check that LEGACY_OAUTH_BROKER_ID constant matches expected value
      expect(LEGACY_OAUTH_BROKER_ID).toBe("legacy");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supports company-authorized oauth.broker.provide plugins offering slack.manager on self-hosted instances end-to-end", async () => {
    const OTHER_COMPANY_ID = "44444444-4444-4444-8444-444444444444";
    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: undefined,
      PAPERCLIP_MANAGED_CONFIG: undefined,
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: undefined,
      PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: undefined,
    });

    expect(isCloudManagedInstance()).toBe(false);
    expect(getCloudRuntimeIdentity()).toBeNull();

    const { fakeDb, store, grantRows, loggedActivities } = createHarness(
      [{ id: PLUGIN_A_ID, pluginKey: PLUGIN_A_KEY, installOrder: 1 }],
      [{ id: "cfg-self-hosted-1", pluginId: PLUGIN_A_ID, companyId: COMPANY_ID }],
    );

    const calls: string[] = [];
    const revokedTokens: string[] = [];
    const workerManager = {
      isRunning: (id: string) => id === PLUGIN_A_ID,
      getWorker: (id: string) =>
        id === PLUGIN_A_ID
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
      call: async (_id: string, method: string, params: Record<string, unknown>) => {
        calls.push(method);
        if (method === "getOAuthBrokerStatus") {
          return {
            configured: true,
            status: "active",
            confirmed: true,
            capabilities: ["slack.manager"],
            slackManagerAppId: "ASELFHOST1",
            brokerBaseUrl: "https://self-hosted-broker.example.test",
          };
        }
        if (method === "startBrokerAuthorization") {
          return {
            authorizationUrl: `https://slack.com/oauth/v2/authorize?state=${encodeURIComponent(String(params.returnState))}`,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        }
        if (method === "claimBrokerCredentials") {
          return {
            v: 1,
            accessToken: "xoxe-self-hosted-access",
            refreshToken: "xoxe-self-hosted-refresh",
            tokenType: "user",
            accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
            refreshTokenExpiresAt: null,
            scopes: [...SLACK_MANAGER_SCOPES],
            subject: ACTOR.userId,
            companyId: COMPANY_ID,
            instanceId: "self-hosted-instance-1",
            environment: "production",
            provider: "slack",
            profile: "slack.manager",
            slackManager: {
              appId: "ASELFHOST1",
              workspaceId: "TSELF123",
              workspaceName: "Self-Hosted Acme",
              userId: "USELF123",
            },
          };
        }
        if (method === "refreshBrokerCredentials") {
          return {
            v: 1,
            accessToken: "xoxe-self-hosted-rotated",
            refreshToken: "xoxe-self-hosted-refresh-2",
            tokenType: "user",
            accessTokenExpiresAt: "2099-01-01T01:00:00.000Z",
            refreshTokenExpiresAt: null,
            scopes: [...SLACK_MANAGER_SCOPES],
            subject: ACTOR.userId,
            companyId: COMPANY_ID,
            instanceId: "self-hosted-instance-1",
            environment: "production",
            provider: "slack",
            profile: "slack.manager",
          };
        }
        if (method === "revokeBrokerToken") {
          revokedTokens.push(String(params.token));
          return { outcome: "revoked" };
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    } as unknown as PluginWorkerManager;

    registerDbPluginWorkerManager(fakeDb, workerManager);
    const grants = createSlackManagerGrants(store);

    // Authorized company gets managed setup; unauthorized company stays automatic on self-hosted.
    expect(await grants.defaultMethod(COMPANY_ID)).toBe("managed");
    expect(await grants.defaultMethod(OTHER_COMPANY_ID)).toBe("automatic");
    expect(await grants.choices(COMPANY_ID, ACTOR)).toEqual({
      managedAvailable: true,
      defaultMethod: "managed",
      workspaces: [],
    });

    // Authorize (start) + complete
    const auth = await grants.authorize(ENDPOINT_ID, ACTOR);
    const state = new URL(auth.authorizationUrl).searchParams.get("state")!;
    expect(state).toMatch(/^slack-manager\./);

    await grants.complete(state, "claim-self-hosted-1", null, ACTOR);
    expect(grantRows).toHaveLength(1);
    expect(grantRows[0]!.rateLimits[SLACK_MANAGER_BROKER_ID_METADATA_KEY]).toBe(pluginOAuthBrokerId(PLUGIN_A_KEY));

    const choicesAfter = await grants.choices(COMPANY_ID, ACTOR);
    expect(choicesAfter).toEqual({
      managedAvailable: true,
      defaultMethod: "managed",
      workspaces: [{
        grantId: grantRows[0]!.id,
        workspaceId: "TSELF123",
        workspaceName: "Self-Hosted Acme",
        userId: "USELF123",
      }],
    });

    // Token refresh routes through the self-hosted plugin
    grantRows[0]!.expiresAt = new Date(0);
    const refreshed = await grants.token(grantRows[0]!.id, COMPANY_ID, ACTOR);
    expect(refreshed.token).toBe("xoxe-self-hosted-rotated");
    expect(calls).toContain("refreshBrokerCredentials");

    // Revoke routes through the self-hosted plugin and cleans up secrets
    await grants.revoke(grantRows[0]!.id, COMPANY_ID, ACTOR);
    expect(grantRows[0]!.status).toBe("revoked");
    expect(secretStore.size).toBe(0);
    expect(revokedTokens).toEqual(["xoxe-self-hosted-rotated", "xoxe-self-hosted-refresh-2"]);
    expect(loggedActivities.at(-1)).toMatchObject({
      action: "chat_slack.manager_revoked",
      details: { workspaceId: "TSELF123", providerRevoked: true },
    });

    // Explicit kill-switch still disables managed setup on self-hosted
    setEnv({ PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: "false" });
    expect(await grants.defaultMethod(COMPANY_ID)).toBe("automatic");
  });

  it("keeps Slack defaultMethod automatic on self-hosted when the company's OAuth broker only supports Gmail or MCP", async () => {
    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: undefined,
      PAPERCLIP_MANAGED_CONFIG: undefined,
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: undefined,
      PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: undefined,
    });

    expect(isCloudManagedInstance()).toBe(false);
    expect(getCloudRuntimeIdentity()).toBeNull();

    const { fakeDb, store } = createHarness(
      [{ id: PLUGIN_A_ID, pluginKey: PLUGIN_A_KEY, installOrder: 1 }],
      [{ id: "cfg-gmail-only-1", pluginId: PLUGIN_A_ID, companyId: COMPANY_ID }],
    );

    const workerManager = {
      isRunning: (id: string) => id === PLUGIN_A_ID,
      getWorker: (id: string) =>
        id === PLUGIN_A_ID ? { supportedMethods: ["getOAuthBrokerStatus"] } : undefined,
      call: async (_pluginId: string, method: string) => {
        if (method === "getOAuthBrokerStatus") {
          return {
            configured: true,
            status: "active",
            confirmed: true,
            brokerBaseUrl: "https://gmail-only-broker.example.test",
            capabilities: ["gmail.read"],
            slackManagerAppId: null,
            mcpOAuthRelay: {
              version: 1,
              callbackUrl: "https://gmail-only-broker.example.test/v1/connector/oauth/mcp/callback",
              clientMetadataUrl: null,
            },
            instanceIdentity: { instanceId: "self-hosted-gmail-only", environment: "production" },
          };
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    } as unknown as PluginWorkerManager;

    registerDbPluginWorkerManager(fakeDb, workerManager);
    const grants = createSlackManagerGrants(store);

    expect(await grants.defaultMethod(COMPANY_ID)).toBe("automatic");
    expect(await grants.choices(COMPANY_ID, ACTOR)).toEqual({
      managedAvailable: false,
      defaultMethod: "automatic",
      workspaces: [],
    });
  });

  it("keeps Slack defaultMethod managed during temporary broker status outages or worker restarts", async () => {
    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: undefined,
      PAPERCLIP_MANAGED_CONFIG: undefined,
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: undefined,
      PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: undefined,
    });

    const { fakeDb, store } = createHarness(
      [{ id: PLUGIN_A_ID, pluginKey: PLUGIN_A_KEY, installOrder: 1 }],
      [{ id: "cfg-outage-1", pluginId: PLUGIN_A_ID, companyId: COMPANY_ID }],
    );

    let running = true;
    const workerManager = {
      isRunning: (id: string) => running && id === PLUGIN_A_ID,
      getWorker: (id: string) =>
        id === PLUGIN_A_ID ? { supportedMethods: ["getOAuthBrokerStatus"] } : undefined,
      call: async (_pluginId: string, method: string) => {
        if (method === "getOAuthBrokerStatus") {
          throw new Error("temporary broker timeout");
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    } as unknown as PluginWorkerManager;

    registerDbPluginWorkerManager(fakeDb, workerManager);
    const grants = createSlackManagerGrants(store);

    // 1. Live status RPC failure: defaultMethod stays "managed", managedAvailable is false.
    expect(await grants.defaultMethod(COMPANY_ID)).toBe("managed");
    expect(await grants.choices(COMPANY_ID, ACTOR)).toEqual({
      managedAvailable: false,
      defaultMethod: "managed",
      workspaces: [],
    });

    // 2. Worker restarting/stopped: defaultMethod still stays "managed", managedAvailable is false.
    running = false;
    expect(await grants.defaultMethod(COMPANY_ID)).toBe("managed");
    expect(await grants.choices(COMPANY_ID, ACTOR)).toEqual({
      managedAvailable: false,
      defaultMethod: "managed",
      workspaces: [],
    });

    // 3. Cached/unconfirmed active status (confirmed: false) or non-active suspended status keeps defaultMethod "managed".
    running = true;
    const unconfirmedStatusResponses = [
      {
        configured: true,
        status: "active",
        confirmed: false,
        brokerBaseUrl: "https://slack-broker.example.test",
        capabilities: [],
        slackManagerAppId: null,
      },
      {
        configured: true,
        status: "suspended",
        confirmed: true,
        brokerBaseUrl: "https://slack-broker.example.test",
        capabilities: [],
        slackManagerAppId: null,
      },
    ];
    for (const statusResponse of unconfirmedStatusResponses) {
      const cachedWorkerManager = {
        isRunning: (id: string) => id === PLUGIN_A_ID,
        getWorker: (id: string) =>
          id === PLUGIN_A_ID ? { supportedMethods: ["getOAuthBrokerStatus"] } : undefined,
        call: async (_pluginId: string, method: string) => {
          if (method === "getOAuthBrokerStatus") return statusResponse;
          throw new Error(`Unexpected RPC ${method}`);
        },
      } as unknown as PluginWorkerManager;
      registerDbPluginWorkerManager(fakeDb, cachedWorkerManager);
      expect(await grants.defaultMethod(COMPANY_ID)).toBe("managed");
      expect(await grants.choices(COMPANY_ID, ACTOR)).toEqual({
        managedAvailable: false,
        defaultMethod: "managed",
        workspaces: [],
      });
    }
  });
});
