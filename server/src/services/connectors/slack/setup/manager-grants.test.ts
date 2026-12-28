import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatSlackManagerGrants, instanceSettings, pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../../../bundled-plugins.js";
import { distributionBundleDigest } from "../../../distribution-plugin-catalog.js";
import { pluginOAuthBrokerId } from "../../../oauth-broker-plugin.js";
import { registerDbPluginWorkerManager } from "../../../plugin-worker-registry.js";
import type { PluginWorkerManager } from "../../../plugin-worker-manager.js";
import { createSlackManagerGrants, SLACK_MANAGER_BROKER_ID_METADATA_KEY } from "./manager-grants.js";
import type { SlackRegistrationStore } from "./registration.js";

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
  "PAPERCLIP_ID_CONNECTOR_INSTANCE_ID",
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

function minimalStore(): SlackRegistrationStore {
  return {
    db: {} as SlackRegistrationStore["db"],
    options: {
      publicOrigin: () => "https://paperclip.paperclip.app",
      webhookOrigin: () => "https://paperclip.paperclip.app",
      withLock: async <T>(_id: string, fn: (lease: { assertOwned: () => Promise<void> }) => Promise<T>) => fn({ assertOwned: async () => {} }),
    },
    endpoint: async () => { throw new Error("unused"); },
    origin: (value: string) => new URL(value).origin,
    api: async () => { throw new Error("unused"); },
  } as unknown as SlackRegistrationStore;
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (key in savedEnv) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
      delete savedEnv[key];
    }
  }
});

describe("createSlackManagerGrants defaultMethod on Cloud vs self-hosted", () => {
  it("stays automatic on Cloud stacks when only legacy PAPERCLIP_CLOUD_CONNECTOR_* env vars are set without an OAuth broker plugin", async () => {
    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-fixture",
      PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "https://my.paperclip.app",
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "production",
      PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: "stack-paperclip",
      PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: rawPrivateKey("ed25519"),
      PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: rawPrivateKey("x25519"),
    });
    const grants = createSlackManagerGrants(minimalStore());
    expect(await grants.defaultMethod()).toBe("automatic");
  });

  it("stays automatic on self-hosted instances even when managed env flag is set", async () => {
    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: undefined,
      PAPERCLIP_MANAGED_CONFIG: undefined,
      PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: "true",
      PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "https://my.paperclip.app",
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "production",
      PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: "self-hosted-1",
      PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: rawPrivateKey("ed25519"),
      PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: rawPrivateKey("x25519"),
    });
    const grants = createSlackManagerGrants(minimalStore());
    expect(await grants.defaultMethod()).toBe("automatic");
  });

  it("stays automatic on Cloud stacks when PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED is set to a falsy kill-switch value", async () => {
    for (const value of ["false", " FALSE ", "0", "no", "off"]) {
      setEnv({
        PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-fixture",
        PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: value,
        PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "https://my.paperclip.app",
        PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "production",
        PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: "stack-paperclip",
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: rawPrivateKey("ed25519"),
        PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: rawPrivateKey("x25519"),
      });
      const grants = createSlackManagerGrants(minimalStore());
      expect(await grants.defaultMethod(), `value=${JSON.stringify(value)}`).toBe("automatic");
    }
  });

  it("stays automatic on Cloud stacks when Cloud connector env config is absent", async () => {
    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-fixture",
      PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: undefined,
      PAPERCLIP_ID_CONNECTOR_INSTANCE_ID: undefined,
    });
    const grants = createSlackManagerGrants(minimalStore());
    expect(await grants.defaultMethod()).toBe("automatic");
  });

  it("falls back to automatic on Cloud stacks when connector env config is partial, invalid, or legacy", async () => {
    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-fixture",
      PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: "stack-paperclip",
      PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "production",
    });
    expect(await createSlackManagerGrants(minimalStore()).defaultMethod()).toBe("automatic");

    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-fixture",
      PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
      PAPERCLIP_ID_CONNECTOR_INSTANCE_ID: "legacy-stack",
    });
    expect(await createSlackManagerGrants(minimalStore()).defaultMethod()).toBe("automatic");

    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-fixture",
      PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
      PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "https://my.paperclip.app",
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "production",
      PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: "stack-paperclip",
      PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: "not-a-valid-ed25519-key",
      PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: "not-a-valid-x25519-key",
    });
    expect(await createSlackManagerGrants(minimalStore()).defaultMethod()).toBe("automatic");
  });

  async function createDistributionCatalog(catalogKey: string, pluginKey: string): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "slack-manager-grants-catalog-"));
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

  it("accepts managed setup in both choices() and defaultMethod() on plugin-only Cloud stacks without legacy env vars", async () => {
    const companyA = "11111111-1111-4111-8111-111111111111";
    const companyB = "22222222-2222-4222-8222-222222222222";
    const pluginId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const pluginKey = "paperclip-cloud.plugin-cloud-connectors";
    const root = await createDistributionCatalog("cloud-connectors", pluginKey);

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
            autoInstall: ["cloud-connectors"],
            enabledCompanies: { "cloud-connectors": [companyA] },
          },
        }),
        PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: undefined,
        PAPERCLIP_ID_CONNECTOR_INSTANCE_ID: undefined,
      });

      const fakeDb = {
        select: () => ({
          from(table: unknown) {
            let rows: unknown[] = [];
            if (table === plugins) {
              rows = [{
                id: pluginId,
                pluginKey,
                status: "ready",
                installOrder: 1,
                installedAt: new Date("2026-01-01T00:00:00.000Z"),
                manifestJson: { capabilities: ["oauth.broker.provide"] },
              }];
            } else if (table === pluginCompanySettings || table === pluginConfig || table === chatSlackManagerGrants) {
              rows = [];
            } else if (table === instanceSettings) {
              rows = [{
                id: "settings-1",
                singletonKey: "default",
                general: {},
                experimental: { enableChatConnectors: true },
              }];
            }
            const chain = {
              where: () => chain,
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
          },
        }),
      } as unknown as Db;

      const fakeWorkerManager = {
        isRunning: (id: string) => id === pluginId,
        getWorker: (id: string) => (id === pluginId ? { supportedMethods: ["getOAuthBrokerStatus"] } : undefined),
        call: async () => ({
          configured: true,
          status: "active",
          confirmed: true,
          capabilities: ["slack.manager"],
          slackManagerAppId: "APLUGIN99",
        }),
      } as unknown as PluginWorkerManager;

      registerDbPluginWorkerManager(fakeDb, fakeWorkerManager);
      const store = { ...minimalStore(), db: fakeDb } as SlackRegistrationStore;
      const grants = createSlackManagerGrants(store);

      expect(await grants.defaultMethod(companyA)).toBe("managed");
      expect(await grants.choices(companyA, {
        userId: "user-1",
        sessionId: "sess-1",
        requester: null,
        bypassPermissionCheck: true,
      })).toEqual({
        managedAvailable: true,
        defaultMethod: "managed",
        workspaces: [],
      });
      // Company without plugin access stays automatic
      expect(await grants.defaultMethod(companyB)).toBe("automatic");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves the OAuth broker before opening the revoke transaction so a single-connection pool cannot deadlock", async () => {
    const companyA = "11111111-1111-4111-8111-111111111111";
    const grantId = "33333333-3333-4333-8333-333333333333";
    const pluginId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const pluginKey = "paperclip-cloud.plugin-cloud-connectors";
    const root = await createDistributionCatalog("cloud-connectors", pluginKey);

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
            autoInstall: ["cloud-connectors"],
            enabledCompanies: { "cloud-connectors": [companyA] },
          },
        }),
        PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: undefined,
        PAPERCLIP_ID_CONNECTOR_INSTANCE_ID: undefined,
      });

      const events: string[] = [];
      let inTransaction = false;

      const makeSelect = (isTx: boolean) => () => {
        if (!isTx && inTransaction) {
          throw new Error("DATABASE_POOL_MAX=1 deadlock: outer db.select called while db.transaction is open");
        }
        return {
          from(table: unknown) {
            let rows: unknown[] = [];
            if (table === plugins) {
              rows = [{
                id: pluginId,
                pluginKey,
                status: "ready",
                installOrder: 1,
                installedAt: new Date("2026-01-01T00:00:00.000Z"),
                manifestJson: { capabilities: ["oauth.broker.provide"] },
              }];
            } else if (table === pluginCompanySettings || table === pluginConfig) {
              rows = [];
            } else if (table === instanceSettings) {
              rows = [{
                id: "settings-1",
                singletonKey: "default",
                general: {},
                experimental: { enableChatConnectors: true },
              }];
            } else if (table === chatSlackManagerGrants) {
              rows = [{
                id: grantId,
                companyId: companyA,
                userId: "user-1",
                slackUserId: "U12345",
                workspaceId: "T12345",
                workspaceName: "Acme",
                managerAppId: "APLUGIN99",
                accessSecretId: null,
                refreshSecretId: null,
                status: "active",
                revision: 1,
                expiresAt: null,
                rateLimits: { [SLACK_MANAGER_BROKER_ID_METADATA_KEY]: pluginOAuthBrokerId(pluginKey) },
                createdAt: new Date("2026-01-01T00:00:00.000Z"),
                updatedAt: new Date("2026-01-01T00:00:00.000Z"),
              }];
            }
            const chain = {
              where: () => chain,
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
          },
        };
      };

      const makeTx = () => ({
        select: makeSelect(true),
        execute: async () => [],
        update: () => ({
          set: () => ({
            where: async () => [],
          }),
        }),
        delete: () => ({
          where: async () => [],
        }),
        insert: () => ({
          values: () => ({
            returning: async () => [],
          }),
        }),
      });

      const fakeDb = {
        select: makeSelect(false),
        execute: async () => {
          if (inTransaction) throw new Error("DATABASE_POOL_MAX=1 deadlock: outer db.execute called while db.transaction is open");
          return [];
        },
        update: () => {
          if (inTransaction) throw new Error("DATABASE_POOL_MAX=1 deadlock: outer db.update called while db.transaction is open");
          return { set: () => ({ where: async () => [] }) };
        },
        delete: () => {
          if (inTransaction) throw new Error("DATABASE_POOL_MAX=1 deadlock: outer db.delete called while db.transaction is open");
          return { where: async () => [] };
        },
        insert: () => {
          if (inTransaction) throw new Error("DATABASE_POOL_MAX=1 deadlock: outer db.insert called while db.transaction is open");
          return {
            values: () => {
              events.push("logActivity");
              const promise = Promise.resolve([{ id: "act-1" }]);
              return Object.assign(promise, { returning: async () => [{ id: "act-1" }] });
            },
          };
        },
        transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
          inTransaction = true;
          events.push("tx:start");
          try {
            return await fn(makeTx());
          } finally {
            inTransaction = false;
            events.push("tx:end");
          }
        },
      } as unknown as Db;

      const fakeWorkerManager = {
        isRunning: (id: string) => id === pluginId,
        getWorker: (id: string) => (
          id === pluginId ? { supportedMethods: ["getOAuthBrokerStatus", "revokeBrokerToken"] } : undefined
        ),
        call: async (_id: string, method: string) => {
          if (inTransaction) {
            throw new Error(`Worker RPC "${method}" must not run while db.transaction is open`);
          }
          events.push(`rpc:${method}`);
          if (method === "getOAuthBrokerStatus") {
            return {
              configured: true,
              status: "active",
              confirmed: true,
              capabilities: ["slack.manager"],
              slackManagerAppId: "APLUGIN99",
            };
          }
          return { outcome: "revoked" };
        },
      } as unknown as PluginWorkerManager;

      registerDbPluginWorkerManager(fakeDb, fakeWorkerManager);
      const store = { ...minimalStore(), db: fakeDb } as SlackRegistrationStore;
      const grants = createSlackManagerGrants(store);

      await grants.revoke(grantId, companyA, {
        userId: "user-1",
        sessionId: "sess-1",
        requester: null,
        bypassPermissionCheck: true,
      });

      expect(events).toEqual(["rpc:getOAuthBrokerStatus", "tx:start", "tx:end", "logActivity"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
