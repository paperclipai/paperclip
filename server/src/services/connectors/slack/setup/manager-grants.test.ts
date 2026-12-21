import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { chatSlackManagerGrants, instanceSettings, pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import { registerDbPluginWorkerManager } from "../../../plugin-worker-registry.js";
import type { PluginWorkerManager } from "../../../plugin-worker-manager.js";
import { createSlackManagerGrants } from "./manager-grants.js";
import type { SlackRegistrationStore } from "./registration.js";

const ENV_KEYS = [
  "PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN",
  "PAPERCLIP_MANAGED_CONFIG",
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
  it("selects managed setup by default on Cloud stacks when PAPERCLIP_SLACK_MANAGED_SETUP_ENABLED is unset", async () => {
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
    expect(await grants.defaultMethod()).toBe("managed");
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

  it("accepts managed setup in both choices() and defaultMethod() on plugin-only Cloud stacks without legacy env vars", async () => {
    const companyA = "11111111-1111-4111-8111-111111111111";
    const companyB = "22222222-2222-4222-8222-222222222222";
    const pluginId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const pluginKey = "paperclip-cloud.plugin-cloud-connectors";

    setEnv({
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-fixture",
      PAPERCLIP_MANAGED_CONFIG: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "2026.720.0",
        features: {},
        plugins: {
          autoInstall: [pluginKey],
          enabledCompanies: { [pluginKey]: [companyA] },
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
  });
});
