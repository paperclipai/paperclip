import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pluginCompanySettings,
  pluginConfig,
  plugins,
  tailscaleConnections,
  type Db,
} from "@paperclipai/db";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../../bundled-plugins.js";
import { distributionBundleDigest } from "../../distribution-plugin-catalog.js";
import { LEGACY_OAUTH_BROKER_ID, pluginOAuthBrokerId } from "../../oauth-broker-plugin.js";
import { registerDbPluginWorkerManager } from "../../plugin-worker-registry.js";
import type { PluginWorkerManager } from "../../plugin-worker-manager.js";
import { tailscaleConnectionService } from "./connections.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const PLUGIN_A_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLUGIN_B_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PLUGIN_A_KEY = "acme.tailscale-broker-a";
const PLUGIN_B_KEY = "acme.tailscale-broker-b";
const USER_ID = "fixture-owner";
const RETURN_URI = "https://paperclip.paperclip.app/api/tools/oauth/tailscale/callback";

const ENV_KEYS = [
  "PAPERCLIP_MANAGED_CONFIG",
  BUNDLED_CATALOG_ROOT_ENV_VAR,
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
  const root = await mkdtemp(path.join(tmpdir(), "tailscale-oauth-pin-catalog-"));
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

interface TailscaleRow {
  id: string;
  companyId: string;
  name: string;
  status: string;
  secretId: string | null;
  credentialVersion: number | null;
  credentialHash: string | null;
  createdByUserId: string;
  oauthStateHash: string | null;
  oauthExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function createFakeTailscaleDb(initialPlugins: Array<{ id: string; pluginKey: string; installOrder: number }>) {
  const pluginRows = initialPlugins.map(p => ({
    ...p,
    status: "ready",
    installedAt: new Date("2026-01-01T00:00:00.000Z"),
    manifestJson: { capabilities: ["oauth.broker.provide"] },
  }));
  const connectionRows: TailscaleRow[] = [];

  const fakeDb = {
    select: () => ({
      from(table: unknown) {
        let rows: unknown[] = [];
        if (table === plugins) {
          rows = [...pluginRows].sort((a, b) => a.installOrder - b.installOrder);
        } else if (table === pluginCompanySettings || table === pluginConfig) {
          rows = [];
        } else if (table === tailscaleConnections) {
          rows = [...connectionRows];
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
    insert: (table: unknown) => ({
      values: (val: Record<string, unknown>) => ({
        returning: async () => {
          if (table !== tailscaleConnections) return [val];
          const row: TailscaleRow = {
            id: randomUUID(),
            companyId: String(val.companyId),
            name: String(val.name),
            status: "pending",
            secretId: null,
            credentialVersion: null,
            credentialHash: null,
            createdByUserId: String(val.createdByUserId),
            oauthStateHash: null,
            oauthExpiresAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          connectionRows.push(row);
          return [row];
        },
      }),
    }),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => {
          let updated: TailscaleRow[] = [];
          if (table === tailscaleConnections && connectionRows.length > 0) {
            const row = connectionRows[0]!;
            Object.assign(row, patch);
            updated = [row];
          }
          return Object.assign(Promise.resolve(updated), { returning: async () => updated });
        },
      }),
    }),
  } as unknown as Db;

  return { fakeDb, pluginRows, connectionRows };
}

function createFakeSecrets() {
  const values = new Map<string, { value: string; version: number }>();
  return {
    create: vi.fn(),
    createSystemSecret: vi.fn(async (_companyId: string, input: { value: string }) => {
      const id = randomUUID();
      values.set(id, { value: input.value, version: 1 });
      return { id, latestVersion: 1 };
    }),
    resolveSystemSecretValue: vi.fn(async (_companyId: string, secretId: string) => values.get(secretId)!.value),
    rotate: vi.fn(async (secretId: string, input: { value: string }) => {
      const next = (values.get(secretId)?.version ?? 0) + 1;
      values.set(secretId, { value: input.value, version: next });
      return { id: secretId, latestVersion: next };
    }),
    remove: vi.fn(async (secretId: string) => {
      values.delete(secretId);
    }),
  };
}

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

describe("Tailscale OAuth broker pinning", () => {
  it("pins OAuth start state to plugin A and fails closed on callback when plugin A stops even if plugin B and legacy exist", async () => {
    const root = await createDistributionCatalog([
      { catalogKey: "broker-a", pluginKey: PLUGIN_A_KEY },
      { catalogKey: "broker-b", pluginKey: PLUGIN_B_KEY },
    ]);
    const legacyFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("legacy broker HTTP endpoint must never be called for a plugin-pinned Tailscale OAuth state");
    });

    try {
      setEnv({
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
        PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "https://my.paperclip.app",
        PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "production",
        PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: "stack-paperclip",
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: rawPrivateKey("ed25519"),
        PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: rawPrivateKey("x25519"),
      });

      const { fakeDb, connectionRows } = createFakeTailscaleDb([
        { id: PLUGIN_A_ID, pluginKey: PLUGIN_A_KEY, installOrder: 1 },
        { id: PLUGIN_B_ID, pluginKey: PLUGIN_B_KEY, installOrder: 2 },
      ]);

      let pluginARunning = true;
      let capturedState = "";
      const pluginACalls: string[] = [];
      const pluginBCalls: string[] = [];

      const workerManager = {
        isRunning: (id: string) => (id === PLUGIN_A_ID ? pluginARunning : id === PLUGIN_B_ID),
        getWorker: () => ({
          supportedMethods: ["getOAuthBrokerStatus", "startBrokerAuthorization", "claimBrokerCredentials"],
        }),
        call: async (id: string, method: string, params: Record<string, unknown>) => {
          if (id === PLUGIN_B_ID) {
            pluginBCalls.push(method);
            throw new Error(`Plugin B must never receive ${method} for a plugin-A Tailscale OAuth flow`);
          }
          pluginACalls.push(method);
          if (method === "getOAuthBrokerStatus") {
            return {
              configured: true,
              status: "active",
              confirmed: true,
              capabilities: ["tailscale.tailnet"],
              brokerOrigin: "https://broker-a.example.test",
            };
          }
          if (method === "startBrokerAuthorization") {
            capturedState = String(params.returnState);
            return {
              authorizationUrl: "https://login.tailscale.com/a/oauth_authorize",
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          if (method === "claimBrokerCredentials") {
            return {
              v: 1,
              accessToken: "tskey-auth-plugin-a",
              refreshToken: null,
              tokenType: "bearer",
              accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshTokenExpiresAt: null,
              scopes: ["auth_keys:create:once"],
              subject: USER_ID,
              companyId: COMPANY_ID,
              instanceId: "stack-paperclip",
              environment: "production",
              provider: "tailscale",
              profile: "tailscale.tailnet",
            };
          }
          throw new Error(`Unexpected RPC ${method}`);
        },
      } as unknown as PluginWorkerManager;

      registerDbPluginWorkerManager(fakeDb, workerManager);
      const secrets = createFakeSecrets();
      const service = tailscaleConnectionService(fakeDb, {
        pluginWorkerManager: workerManager,
        secrets: secrets as never,
        networks: {
          connect: vi.fn(async input => {
            await input.reload?.();
            await input.persist("fixture-enrolled-node-state");
            return "/private/tailscale/socket";
          }),
          disconnect: vi.fn(async () => undefined),
        },
      });

      // 1. Start via plugin A persists plugin:broker-a in oauthStateHash
      await service.start({ companyId: COMPANY_ID, userId: USER_ID, name: "Home tailnet", returnUri: RETURN_URI });
      const expectedDigest = createHash("sha256").update(capturedState).digest("hex");
      expect(connectionRows[0]!.oauthStateHash).toBe(`${expectedDigest}:${pluginOAuthBrokerId(PLUGIN_A_KEY)}`);

      // 2. Stop plugin A while plugin B and legacy are available -> complete() MUST fail closed with CONNECTOR_UNAVAILABLE
      pluginARunning = false;
      await expect(
        service.complete({
          state: capturedState,
          userId: USER_ID,
          claimId: "claim-tailscale-1",
          authorizeCompany: () => undefined,
        }),
      ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });

      expect(pluginBCalls).toEqual([]);
      expect(legacyFetchSpy).not.toHaveBeenCalled();

      // 3. Restart plugin A and complete a fresh flow -> routes ONLY to plugin A even with plugin B installed
      pluginARunning = true;
      await service.start({
        companyId: COMPANY_ID,
        userId: USER_ID,
        name: "Home tailnet",
        connectionId: connectionRows[0]!.id,
        returnUri: RETURN_URI,
      });
      const completed = await service.complete({
        state: capturedState,
        userId: USER_ID,
        claimId: "claim-tailscale-2",
        authorizeCompany: () => undefined,
      });
      expect(completed.status).toBe("connected");
      expect(pluginACalls).toContain("claimBrokerCredentials");
      expect(pluginBCalls).toEqual([]);
      expect(legacyFetchSpy).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("pins pre-existing legacy Tailscale OAuth state (bare digest without brokerId) to legacy and never leaks claimId to a newly added plugin", async () => {
    const root = await createDistributionCatalog([
      { catalogKey: "broker-b", pluginKey: PLUGIN_B_KEY },
    ]);

    try {
      setEnv({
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
        // Legacy connector env absent -> pinned "legacy" fails closed instead of switching to plugin B
        PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: undefined,
        PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: undefined,
      });

      const { fakeDb, connectionRows } = createFakeTailscaleDb([
        { id: PLUGIN_B_ID, pluginKey: PLUGIN_B_KEY, installOrder: 1 },
      ]);

      const state = randomBytes(32).toString("base64url");
      const bareDigest = createHash("sha256").update(state).digest("hex");
      connectionRows.push({
        id: randomUUID(),
        companyId: COMPANY_ID,
        name: "Pre-upgrade tailnet",
        status: "pending",
        secretId: null,
        credentialVersion: null,
        credentialHash: null,
        createdByUserId: USER_ID,
        oauthStateHash: bareDigest,
        oauthExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
        createdAt: new Date("2025-01-01T00:00:00.000Z"),
        updatedAt: new Date("2025-01-01T00:00:00.000Z"),
      });

      const pluginBCalls: string[] = [];
      const workerManager = {
        isRunning: (id: string) => id === PLUGIN_B_ID,
        getWorker: () => ({
          supportedMethods: ["getOAuthBrokerStatus", "claimBrokerCredentials"],
        }),
        call: async (_id: string, method: string) => {
          pluginBCalls.push(method);
          throw new Error(`Plugin B must never receive ${method} for a legacy Tailscale state`);
        },
      } as unknown as PluginWorkerManager;

      registerDbPluginWorkerManager(fakeDb, workerManager);
      const service = tailscaleConnectionService(fakeDb, {
        pluginWorkerManager: workerManager,
        secrets: createFakeSecrets() as never,
        networks: { connect: vi.fn(), disconnect: vi.fn() },
      });

      await expect(
        service.complete({
          state,
          userId: USER_ID,
          claimId: "legacy-claim-secret",
          authorizeCompany: () => undefined,
        }),
      ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });
      expect(pluginBCalls).toEqual([]);
      expect(LEGACY_OAUTH_BROKER_ID).toBe("legacy");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
