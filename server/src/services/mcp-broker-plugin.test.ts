import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { plugins as pluginsTable, type Db } from "@paperclipai/db";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { CloudStackJwsError } from "./cloud-stack-jws.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import {
  getCachedMcpBrokerIdentity,
  invalidateMcpBrokerIdentityCache,
  MCP_SUBSCRIPTION_AUTHORITY_MAX_BINDING_BYTES,
  normalizeMcpBrokerError,
  resolveAuthorizedMcpBrokerPlugin,
  resolveMcpBrokerClient,
  resolveMcpBrokerIdentity,
} from "./mcp-broker-plugin.js";
import {
  isSensitivePluginRpcMethod,
  sanitizeSensitiveRpcError,
  type PluginWorkerManager,
} from "./plugin-worker-manager.js";

const MANAGED_CATALOG_KEY = "cloud-mcp-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-mcp-broker";
const ORIGIN = "https://tenant.example.test";
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";

type ReadyPluginRow = {
  id: string;
  pluginKey: string;
  manifestJson: { capabilities?: string[] };
};

function createMockDb(pluginRows: ReadyPluginRow[]): Db {
  return {
    select: () => ({
      from: (table: unknown) => {
        if (table === pluginsTable) {
          return {
            where: () => ({
              orderBy: async () => pluginRows,
            }),
          };
        }
        return { where: () => ({ limit: async () => [] }) };
      },
    }),
  } as unknown as Db;
}

function createMockWorkerManager(options: {
  runningIds?: string[];
  supportedMethodsByPlugin?: Record<string, string[]>;
  processTokens?: Record<string, symbol>;
  callImpl?: (pluginId: string, method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;
}) {
  const running = new Set(options.runningIds ?? []);
  const tokens = new Map<string, symbol>(Object.entries(options.processTokens ?? {}));
  const call = vi.fn(async (pluginId: string, method: string, params: unknown, timeoutMs?: number) => {
    if (options.callImpl) return options.callImpl(pluginId, method, params, timeoutMs);
    return null;
  });
  const manager = {
    isRunning: (pluginId: string) => running.has(pluginId),
    getWorker: (pluginId: string) =>
      running.has(pluginId)
        ? {
            processToken: tokens.get(pluginId) ?? null,
            supportedMethods: options.supportedMethodsByPlugin?.[pluginId],
          }
        : undefined,
    call,
  } as unknown as PluginWorkerManager;
  return { manager, call, running, tokens };
}

describe("mcp-broker-plugin security, trust, caching, and error normalization", () => {
  let root: string;

  async function writeManagedDistributionPlugin(key: string, pluginKey: string) {
    const directory = path.join(root, "distribution", key);
    await mkdir(path.join(directory, "dist"), { recursive: true });
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
    );
    await writeFile(path.join(directory, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(directory, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            key,
            pluginKey,
            version: "1.0.0",
            directory: key,
            digest: distributionBundleDigest(directory),
          },
        ],
      }),
    );
  }

  function managedEnv(options: { enabledCompanies?: string[] } = {}): NodeJS.ProcessEnv {
    return {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: {
          autoInstall: [MANAGED_CATALOG_KEY],
          ...(options.enabledCompanies ? { enabledCompanies: { [MANAGED_CATALOG_KEY]: options.enabledCompanies } } : {}),
        },
      }),
    };
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mcp-broker-trust-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("rejects non-operator-trusted third-party plugins declaring mcp.broker.provide (fail-closed)", async () => {
    const db = createMockDb([
      {
        id: "plugin-untrusted",
        pluginKey: "@thirdparty/mcp-spoof",
        manifestJson: { capabilities: ["mcp.broker.provide"] },
      },
    ]);
    const { manager } = createMockWorkerManager({
      runningIds: ["plugin-untrusted"],
      processTokens: { "plugin-untrusted": Symbol("tok-untrusted") },
    });

    expect(
      await resolveAuthorizedMcpBrokerPlugin(db, {
        workerManager: manager,
        env: managedEnv(),
      }),
    ).toBeNull();
    expect(
      await resolveAuthorizedMcpBrokerPlugin(db, {
        workerManager: manager,
        env: {},
      }),
    ).toBeNull();
  });

  it("resolves only operator-trusted managed plugins and enforces supportedMethods and enabledCompanies", async () => {
    const tokManaged = Symbol("tok-managed");
    const db = createMockDb([
      {
        id: "plugin-untrusted",
        pluginKey: "@thirdparty/mcp-spoof",
        manifestJson: { capabilities: ["mcp.broker.provide"] },
      },
      {
        id: "plugin-managed",
        pluginKey: MANAGED_PLUGIN_KEY,
        manifestJson: { capabilities: ["mcp.broker.provide"] },
      },
    ]);
    const { manager } = createMockWorkerManager({
      runningIds: ["plugin-untrusted", "plugin-managed"],
      processTokens: { "plugin-untrusted": Symbol("u"), "plugin-managed": tokManaged },
      supportedMethodsByPlugin: {
        "plugin-managed": ["getMcpBrokerIdentity", "syncMcpClientMirror"],
      },
    });
    const env = managedEnv({ enabledCompanies: [COMPANY_ID] });

    const selected = await resolveAuthorizedMcpBrokerPlugin(db, {
      workerManager: manager,
      env,
      companyId: COMPANY_ID,
      method: "syncMcpClientMirror",
    });
    expect(selected?.pluginId).toBe("plugin-managed");
    expect(selected?.managed).toBe(true);

    expect(
      await resolveAuthorizedMcpBrokerPlugin(db, {
        workerManager: manager,
        env,
        companyId: "99999999-9999-4999-8999-999999999999",
        method: "syncMcpClientMirror",
      }),
    ).toBeNull();

    expect(
      await resolveAuthorizedMcpBrokerPlugin(db, {
        workerManager: manager,
        env,
        method: "verifyMcpSubscriptionAuthority",
      }),
    ).toBeNull();
  });

  it("caches plugin identity per processToken, invalidates on restart/explicit reset, and rejects invalid identity shapes", async () => {
    const token1 = Symbol("proc-1");
    const token2 = Symbol("proc-2");
    const db = createMockDb([
      {
        id: "plugin-managed",
        pluginKey: MANAGED_PLUGIN_KEY,
        manifestJson: { capabilities: ["mcp.broker.provide"] },
      },
    ]);
    let generation = "gen-v1";
    const { manager, call, tokens } = createMockWorkerManager({
      runningIds: ["plugin-managed"],
      processTokens: { "plugin-managed": token1 },
      callImpl: async (_id, method) => {
        if (method === "getMcpBrokerIdentity") {
          return {
            configured: true,
            instanceId: "inst-plugin-1",
            environment: "production",
            brokerBaseUrl: "https://broker.example.test/",
            credentialGeneration: generation,
          };
        }
        return null;
      },
    });
    const env = managedEnv();

    const first = await resolveMcpBrokerIdentity(db, { workerManager: manager, env });
    expect(first.configured).toBe(true);
    expect(first.identity).toMatchObject({
      instanceId: "inst-plugin-1",
      environment: "production",
      brokerBaseUrl: "https://broker.example.test",
      credentialGeneration: "gen-v1",
      pluginId: "plugin-managed",
    });
    expect(getCachedMcpBrokerIdentity(db, { workerManager: manager })?.instanceId).toBe("inst-plugin-1");

    const second = await resolveMcpBrokerIdentity(db, { workerManager: manager, env });
    expect(second.identity?.credentialGeneration).toBe("gen-v1");
    expect(call).toHaveBeenCalledTimes(1);

    generation = "gen-v2";
    tokens.set("plugin-managed", token2);
    expect(getCachedMcpBrokerIdentity(db, { workerManager: manager })).toBeNull();
    const afterRestart = await resolveMcpBrokerIdentity(db, { workerManager: manager, env });
    expect(afterRestart.identity?.credentialGeneration).toBe("gen-v2");
    expect(call).toHaveBeenCalledTimes(2);

    invalidateMcpBrokerIdentityCache(manager, "plugin-managed");
    expect(getCachedMcpBrokerIdentity(db, { workerManager: manager })).toBeNull();

    call.mockResolvedValueOnce({
      configured: true,
      instanceId: "inst-plugin-1",
      environment: "invalid-env",
    });
    const invalid = await resolveMcpBrokerIdentity(db, { workerManager: manager, env, bypassCache: true });
    expect(invalid.identity).toBeNull();
    expect(invalid.transientFailure).toBe(true);
  });

  it("enforces sensitive RPC redaction, input size bounds, timeouts, and allowlisted error normalization", async () => {
    expect(isSensitivePluginRpcMethod("syncMcpClientMirror")).toBe(true);
    expect(isSensitivePluginRpcMethod("syncMcpRevocationIndex")).toBe(true);
    expect(isSensitivePluginRpcMethod("verifyMcpSubscriptionAuthority")).toBe(true);

    const leaked = "secret_device_key_or_proof_999";
    const sanitized = sanitizeSensitiveRpcError("syncMcpClientMirror", {
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: `leaked ${leaked}`,
      data: {
        brokerErrorCode: "CONNECTOR_REQUEST_FAILED",
        status: 501,
        brokerReason: "INVALID_REQUEST",
        rawSecret: leaked,
      },
    });
    expect(JSON.stringify(sanitized)).not.toContain(leaked);
    expect(sanitized.message).toBe('MCP broker RPC "syncMcpClientMirror" failed (CONNECTOR_REQUEST_FAILED)');
    expect(sanitized.data).toEqual({
      mcpBrokerError: true,
      brokerErrorCode: "CONNECTOR_REQUEST_FAILED",
      status: 501,
      brokerReason: "INVALID_REQUEST",
    });

    const normalized = normalizeMcpBrokerError(
      new JsonRpcCallError({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: `raw ${leaked}`,
        data: {
          brokerErrorCode: "CONNECTOR_REQUEST_FAILED",
          status: 429,
          retryAt: Date.parse("2099-01-01T00:00:00.000Z"),
          brokerReason: "RATE_LIMITED",
        },
      }),
      "mcp-client-mirror",
    );
    expect(normalized).toBeInstanceOf(CloudStackJwsError);
    expect(normalized.message).not.toContain(leaked);
    expect(normalized.status).toBe(429);
    expect(normalized.brokerReason).toBe("RATE_LIMITED");
    expect(normalized.retryAt).toBe(Date.parse("2099-01-01T00:00:00.000Z"));

    const db = createMockDb([
      {
        id: "plugin-managed",
        pluginKey: MANAGED_PLUGIN_KEY,
        manifestJson: { capabilities: ["mcp.broker.provide"] },
      },
    ]);
    const { manager } = createMockWorkerManager({
      runningIds: ["plugin-managed"],
      processTokens: { "plugin-managed": Symbol("tok") },
      callImpl: async (_id, method) => {
        if (method === "getMcpBrokerIdentity") {
          return { configured: true, instanceId: "inst-1", environment: "test" };
        }
        return new Promise(() => {});
      },
    });
    const env = managedEnv();
    const { client } = await resolveMcpBrokerClient(db, { workerManager: manager, env, timeoutMs: 100 });
    expect(client).not.toBeNull();

    await expect(
      client!.verifyMcpSubscriptionAuthority({
        subject: "user-1",
        companyId: COMPANY_ID,
        serialized: "x".repeat(MCP_SUBSCRIPTION_AUTHORITY_MAX_BINDING_BYTES + 1),
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CONFIG_INVALID" });

    await expect(
      client!.verifyMcpSubscriptionAuthority({
        subject: "user-1",
        companyId: COMPANY_ID,
        serialized: JSON.stringify({ proof: "p", resource: `${ORIGIN}/mcp/runner` }),
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_UNAVAILABLE" });
  });

  it("isolates company-scoped and instance-wide identity caches, in-flight probes, client checks, and invalidation", async () => {
    const COMPANY_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const COMPANY_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const token = Symbol("proc-scoped");
    const db = createMockDb([
      {
        id: "plugin-managed",
        pluginKey: MANAGED_PLUGIN_KEY,
        manifestJson: { capabilities: ["mcp.broker.provide"] },
      },
    ]);

    const gates = new Map<string, { promise: Promise<void>; resolve: () => void }>();
    const newGate = (scope: string) => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      gates.set(scope, { promise, resolve });
      return { promise, resolve };
    };
    let companyBGen = "gen-b-1";
    const scopeCalls: string[] = [];

    const { manager, call } = createMockWorkerManager({
      runningIds: ["plugin-managed"],
      processTokens: { "plugin-managed": token },
      callImpl: async (_id, method, params) => {
        if (method !== "getMcpBrokerIdentity") return null;
        const companyId = (params as { companyId?: string } | undefined)?.companyId;
        const scope = companyId ?? "__instance__";
        scopeCalls.push(scope);
        const gate = gates.get(scope);
        if (gate) await gate.promise;
        if (companyId === COMPANY_A) {
          return { configured: false };
        }
        if (companyId === COMPANY_B) {
          return {
            configured: true,
            instanceId: "inst-b",
            environment: "production",
            credentialGeneration: companyBGen,
          };
        }
        return {
          configured: true,
          instanceId: "inst-global",
          environment: "production",
          credentialGeneration: "gen-global-1",
        };
      },
    });
    const env = managedEnv();

    // Concurrent in-flight probes across distinct scopes must NOT coalesce with each other,
    // while duplicate concurrent probes for the same scope DO coalesce.
    const gateA = newGate(COMPANY_A);
    const gateB = newGate(COMPANY_B);
    const gateGlobal = newGate("__instance__");

    const pA1 = resolveMcpBrokerIdentity(db, { workerManager: manager, env, companyId: COMPANY_A });
    const pA2 = resolveMcpBrokerIdentity(db, { workerManager: manager, env, companyId: COMPANY_A });
    const pB = resolveMcpBrokerIdentity(db, { workerManager: manager, env, companyId: COMPANY_B });
    const pGlobal = resolveMcpBrokerIdentity(db, { workerManager: manager, env });

    gateA.resolve();
    gateB.resolve();
    gateGlobal.resolve();

    const [resA1, resA2, resB, resGlobal] = await Promise.all([pA1, pA2, pB, pGlobal]);
    expect(scopeCalls).toEqual([COMPANY_A, COMPANY_B, "__instance__"]);
    expect(resA1.configured).toBe(false);
    expect(resA1.identity).toBeNull();
    expect(resA2.configured).toBe(false);
    expect(resB.configured).toBe(true);
    expect(resB.identity?.instanceId).toBe("inst-b");
    expect(resGlobal.configured).toBe(true);
    expect(resGlobal.identity?.instanceId).toBe("inst-global");

    // Instance-wide cached identity must retain "inst-global" and never be overwritten or cleared by company scopes.
    expect(getCachedMcpBrokerIdentity(db, { workerManager: manager })?.instanceId).toBe("inst-global");

    // Subsequent cached lookups return each scope's own answer without extra RPCs.
    gates.clear();
    const callsBeforeCachedReads = call.mock.calls.length;
    expect((await resolveMcpBrokerIdentity(db, { workerManager: manager, env, companyId: COMPANY_A })).configured).toBe(false);
    expect((await resolveMcpBrokerIdentity(db, { workerManager: manager, env, companyId: COMPANY_B })).identity?.instanceId).toBe("inst-b");
    expect((await resolveMcpBrokerIdentity(db, { workerManager: manager, env })).identity?.instanceId).toBe("inst-global");
    expect(call.mock.calls.length).toBe(callsBeforeCachedReads);

    // Re-probing Company A (configured: false) must not clear instance-wide cached identity.
    await resolveMcpBrokerIdentity(db, { workerManager: manager, env, companyId: COMPANY_A, bypassCache: true });
    expect(getCachedMcpBrokerIdentity(db, { workerManager: manager })?.instanceId).toBe("inst-global");

    // Company-scoped client uses its bound companyId for both isAuthorityCurrent() and getCurrentIdentity().
    const { client: clientB } = await resolveMcpBrokerClient(db, { workerManager: manager, env, companyId: COMPANY_B });
    expect(clientB).not.toBeNull();
    expect(clientB!.isAuthorityCurrent()).toBe(true);
    const liveB = await clientB!.getCurrentIdentity();
    expect(liveB?.instanceId).toBe("inst-b");
    expect(liveB?.credentialGeneration).toBe("gen-b-1");

    // Explicit companyId override on getCurrentIdentity queries the requested scope without mixing caches.
    const liveGlobalFromB = await clientB!.getCurrentIdentity(null);
    expect(liveGlobalFromB?.instanceId).toBe("inst-global");
    expect(clientB!.isAuthorityCurrent()).toBe(true);

    // Company B credential rotation invalidates clientB authority without affecting instance-wide cache.
    companyBGen = "gen-b-2";
    const rotatedB = await clientB!.getCurrentIdentity(COMPANY_B);
    expect(rotatedB?.credentialGeneration).toBe("gen-b-2");
    expect(clientB!.isAuthorityCurrent()).toBe(false);
    expect(getCachedMcpBrokerIdentity(db, { workerManager: manager })?.instanceId).toBe("inst-global");

    // Invalidation clears all scoped cache entries, drops stale in-flight write-back,
    // and fails closed (returning null identity + transientFailure) instead of returning stale data.
    let enteredStaleRpc!: () => void;
    const staleRpcEntered = new Promise<void>((res) => {
      enteredStaleRpc = res;
    });
    const staleGate = newGate(COMPANY_B);
    invalidateMcpBrokerIdentityCache(manager, "plugin-managed");
    expect(getCachedMcpBrokerIdentity(db, { workerManager: manager })).toBeNull();
    call.mockImplementationOnce(async () => {
      enteredStaleRpc();
      await staleGate.promise;
      return { configured: true, instanceId: "inst-b-stale", environment: "production" };
    });
    const staleProbe = resolveMcpBrokerIdentity(db, { workerManager: manager, env, companyId: COMPANY_B });
    await staleRpcEntered;
    invalidateMcpBrokerIdentityCache(manager, "plugin-managed");
    staleGate.resolve();
    const staleResolution = await staleProbe;
    expect(staleResolution.identity).toBeNull();
    expect(staleResolution.configured).toBe(false);
    expect(staleResolution.transientFailure).toBe(true);
    gates.clear();
    const callsAfterStale = call.mock.calls.length;
    const freshAfterInvalidation = await resolveMcpBrokerIdentity(db, { workerManager: manager, env, companyId: COMPANY_B });
    expect(freshAfterInvalidation.identity?.instanceId).toBe("inst-b");
    expect(call.mock.calls.length).toBe(callsAfterStale + 1);

    // Client getCurrentIdentity() also fails closed (returns null) when invalidated mid-probe,
    // and isAuthorityCurrent() immediately reflects cache epoch invalidation.
    const { client: liveClient } = await resolveMcpBrokerClient(db, { workerManager: manager, env, companyId: COMPANY_B });
    expect(liveClient).not.toBeNull();
    expect(liveClient!.isAuthorityCurrent()).toBe(true);
    let enteredClientProbe!: () => void;
    const clientProbeEntered = new Promise<void>((res) => {
      enteredClientProbe = res;
    });
    const clientGate = newGate(COMPANY_B);
    call.mockImplementationOnce(async () => {
      enteredClientProbe();
      await clientGate.promise;
      return { configured: true, instanceId: "inst-b", environment: "production", credentialGeneration: companyBGen };
    });
    const inFlightCurrent = liveClient!.getCurrentIdentity(COMPANY_B);
    await clientProbeEntered;
    invalidateMcpBrokerIdentityCache(manager, "plugin-managed");
    clientGate.resolve();
    expect(await inFlightCurrent).toBeNull();
    expect(liveClient!.isAuthorityCurrent()).toBe(false);
  });
});
