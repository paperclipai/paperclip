import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mcpOauthClientMirrorState as mirrorState,
  mcpOauthClients as mirrorClients,
  mcpOauthClientChanges as mirrorChanges,
  mcpOauthDeviceRequests as mirrorDevices,
  mcpOauthGrants as oauthGrants,
  mcpOauthTokens as oauthTokens,
  pluginCompanySettings as pluginCompanySettingsTable,
  plugins as pluginsTable,
  type Db,
} from "@paperclipai/db";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import {
  CLOUD_CONTROL_AUDIENCE,
  CLOUD_CONTROL_HEADER,
  CLOUD_CONTROL_JWS_TYPE,
  CLOUD_RUNTIME_IDENTITY_ISSUER,
  resetCloudControlReplayFenceForTests,
} from "./cloud-runtime-identity.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import { invalidateMcpBrokerIdentityCache, resolveMcpBrokerInstanceId } from "./mcp-broker-plugin.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  registerDbPluginWorkerManager,
  unregisterDbPluginWorkerManager,
} from "./plugin-worker-registry.js";
import { mcpClientMirrorGeneration, type McpClientMirrorRequest } from "./public-mcp/client-mirror-contract.js";
import { startMcpClientMirrorSync } from "./public-mcp/client-mirror-sync.js";
import { cloudEventValidationOrigin } from "./public-mcp/cloud-event-authority.js";
import { requiresMcpDeviceBroker } from "./public-mcp/device-cutover.js";
import { assertCurrentMcpDeviceMint, verifyMcpDeviceMintContext } from "./public-mcp/device-mint-authority.js";
import { authorizeDotCloudEvent } from "./public-mcp/dot-cloud-event-authority.js";
import { dotDeviceMintDigest } from "./public-mcp/dot-device-mint.js";
import type { McpPrincipal } from "./public-mcp/oauth.js";
import { startMcpRevocationIndexSync } from "./public-mcp/revocation-index-sync.js";
import type { McpRevocationIndexRequest } from "./public-mcp/revocation-index-contract.js";
import {
  dotPrincipalControlDigest,
  dotPrincipalControlPath,
  resolveDotPrincipalControlAuthority,
  sameDotPrincipalControlAuthority,
} from "../modules/external-agents/cloud-principal-authority.js";
import {
  dotPrincipalControlBodyParser,
  dotPrincipalControlRoutes,
  isDotPrincipalControlPost,
} from "../modules/external-agents/cloud-principal-http.js";

const runtimeState = vi.hoisted(() => ({
  identity: null as { stackId: string; claimId: string; canonicalOrigin: string } | null,
  envConfig: null as {
    baseUrl: string;
    instanceId: string;
    environment: "development" | "test" | "staging" | "production";
    signPrivateKey: string;
    sealPrivateKey: string;
  } | null,
  fallbackSyncMirror: vi.fn(),
  fallbackSyncRevocation: vi.fn(),
  fallbackDotAuthority: vi.fn(),
}));

vi.mock("./cloud-runtime-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cloud-runtime-identity.js")>();
  return {
    ...actual,
    getCloudRuntimeIdentity: () => runtimeState.identity,
    onCloudRuntimeIdentityChange: () => () => {},
  };
});

vi.mock("./cloud-stack-jws.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cloud-stack-jws.js")>();
  return {
    ...actual,
    cloudStackAuthConfigFromEnv: () => runtimeState.envConfig,
    createCloudStackJwsClient: () => ({
      syncMcpClientMirror: runtimeState.fallbackSyncMirror,
      syncMcpRevocationIndex: runtimeState.fallbackSyncRevocation,
      dotSubscriptionAuthority: runtimeState.fallbackDotAuthority,
    }),
  };
});

vi.mock("./instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimentalReadOnly: async () => ({ enableOpenAiDot: false }),
  }),
}));

const MANAGED_CATALOG_KEY = "cloud-mcp-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-mcp-broker";
const ORIGIN = "https://tenant.example.test";
const STACK_ID = "stack-mcp-1";
const CLAIM_ID = "claim-mcp-1";
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const GRANT_ID = "22222222-2222-4222-8222-222222222222";

function createMockWorkerManager(options: {
  runningIds?: string[];
  processTokens?: Record<string, symbol>;
  callImpl: (pluginId: string, method: string, params: unknown) => Promise<unknown>;
}) {
  const running = new Set(options.runningIds ?? []);
  const tokens = new Map<string, symbol>(Object.entries(options.processTokens ?? {}));
  const call = vi.fn(async (pluginId: string, method: string, params: unknown) =>
    options.callImpl(pluginId, method, params),
  );
  const manager = {
    isRunning: (pluginId: string) => running.has(pluginId),
    getWorker: (pluginId: string) =>
      running.has(pluginId)
        ? { processToken: tokens.get(pluginId) ?? null }
        : undefined,
    call,
  } as unknown as PluginWorkerManager;
  return { manager, call, running };
}

describe("mcp-broker-plugin caller routing and fallback", () => {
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

  function stubManagedProcessEnv(options: { enabledCompanies?: string[] } = {}) {
    vi.stubEnv(BUNDLED_CATALOG_ROOT_ENV_VAR, root);
    vi.stubEnv(
      MANAGED_CONFIG_ENV_KEY,
      JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: {
          autoInstall: [MANAGED_CATALOG_KEY],
          ...(options.enabledCompanies ? { enabledCompanies: { [MANAGED_CATALOG_KEY]: options.enabledCompanies } } : {}),
        },
      }),
    );
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mcp-broker-routing-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
    runtimeState.identity = { stackId: STACK_ID, claimId: CLAIM_ID, canonicalOrigin: ORIGIN };
    runtimeState.envConfig = null;
    runtimeState.fallbackSyncMirror.mockReset();
    runtimeState.fallbackSyncRevocation.mockReset();
    runtimeState.fallbackDotAuthority.mockReset();
    resetCloudControlReplayFenceForTests();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetCloudControlReplayFenceForTests();
    await rm(root, { recursive: true, force: true });
  });

  it("routes startMcpClientMirrorSync through operator-trusted plugin and falls back to cloud-stack-jws when absent", async () => {
    const mirrorRow = {
      id: "public",
      revision: 1,
      enabled: true,
      remoteResponsibility: false,
      receipt: null as unknown,
      deviceCutoverStackId: null as string | null,
      deviceCutoverAt: null as Date | null,
    };
    const db = {
      execute: async () => [],
      transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(db),
      insert: () => ({ values: () => ({ onConflictDoNothing: async () => [] }) }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            Object.assign(mirrorRow, patch);
            return Object.assign(Promise.resolve([]), { returning: async () => [{ id: "public" }] });
          },
        }),
      }),
      delete: () => ({ where: async () => [] }),
      select: (fields?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          if (table === pluginsTable) {
            return {
              where: () => ({
                orderBy: async () => [
                  {
                    id: "plugin-managed",
                    pluginKey: MANAGED_PLUGIN_KEY,
                    manifestJson: { capabilities: ["mcp.broker.provide"] },
                  },
                ],
              }),
            };
          }
          if (table === mirrorClients) {
            return Object.assign(Promise.resolve([{ total: 0 }]), {
              where: () => ({ orderBy: () => ({ limit: async () => [] }) }),
            });
          }
          if (table === mirrorChanges) {
            return {
              where: () =>
                Object.assign(Promise.resolve([{ total: 0 }]), {
                  orderBy: () => ({ limit: async () => [] }),
                }),
            };
          }
          if (table === mirrorDevices) {
            return { where: () => ({ orderBy: () => ({ limit: async () => [] }) }) };
          }
          return {
            where: () =>
              Object.assign(
                Promise.resolve([fields && "revision" in fields ? { revision: mirrorRow.revision } : { ...mirrorRow }]),
                { for: async () => [{ ...mirrorRow }] },
              ),
          };
        },
      }),
    } as unknown as Db;

    const pluginMirrorCalls: McpClientMirrorRequest[] = [];
    const { manager } = createMockWorkerManager({
      runningIds: ["plugin-managed"],
      processTokens: { "plugin-managed": Symbol("mirror-proc") },
      callImpl: async (_id, method, params) => {
        if (method === "getMcpBrokerIdentity") {
          return { configured: true, instanceId: "inst-plugin-mirror", environment: "test" };
        }
        if (method === "syncMcpClientMirror") {
          const parsed = JSON.parse((params as { serialized: string }).serialized) as McpClientMirrorRequest;
          pluginMirrorCalls.push(parsed);
          const receipt = {
            version: 1 as const,
            instanceId: parsed.instanceId,
            origin: parsed.origin,
            revision: parsed.revision,
            enabled: true,
            frontDoor: "tenant-personal-v1" as const,
            deviceStatus: parsed.deviceStatus,
            generation: "",
          };
          receipt.generation = mcpClientMirrorGeneration(receipt);
          return { mcpClientMirror: { complete: true, receipt } };
        }
        return null;
      },
    });
    stubManagedProcessEnv();
    registerDbPluginWorkerManager(db, manager);
    try {
      const register = vi.fn();
      const handle = startMcpClientMirrorSync(db, { register }, ORIGIN);
      await register.mock.calls[0]![1].run(new AbortController().signal);
      expect(pluginMirrorCalls).toHaveLength(1);
      expect(pluginMirrorCalls[0]!.instanceId).toBe("inst-plugin-mirror");
      expect(handle.getInstanceId()).toBe("inst-plugin-mirror");
      expect(runtimeState.fallbackSyncMirror).not.toHaveBeenCalled();
    } finally {
      unregisterDbPluginWorkerManager(db);
    }

    mirrorRow.receipt = null;
    mirrorRow.remoteResponsibility = false;
    runtimeState.envConfig = {
      baseUrl: "https://broker.example.test",
      instanceId: "inst-env-mirror",
      environment: "test",
      signPrivateKey: "k1",
      sealPrivateKey: "k2",
    };
    runtimeState.fallbackSyncMirror.mockImplementationOnce(async (serialized: string) => {
      const parsed = JSON.parse(serialized) as McpClientMirrorRequest;
      const receipt = {
        version: 1 as const,
        instanceId: parsed.instanceId,
        origin: parsed.origin,
        revision: parsed.revision,
        enabled: true,
        frontDoor: "tenant-personal-v1" as const,
        deviceStatus: parsed.deviceStatus,
        generation: "",
      };
      receipt.generation = mcpClientMirrorGeneration(receipt);
      return { complete: true, receipt };
    });
    const fallbackRegister = vi.fn();
    startMcpClientMirrorSync(db, { register: fallbackRegister }, ORIGIN);
    await fallbackRegister.mock.calls[0]![1].run(new AbortController().signal);
    expect(runtimeState.fallbackSyncMirror).toHaveBeenCalledTimes(1);
  });

  it("routes startMcpRevocationIndexSync through operator-trusted plugin and falls back when absent", async () => {
    const grantRow = {
      id: GRANT_ID,
      companyId: COMPANY_ID,
      userId: "operator-1",
      clientId: "client-1",
      resource: `${ORIGIN}/mcp/paperclip`,
      revokedAt: null as Date | null,
      revocationRevision: 0,
      revocationIndexReceipt: null as unknown,
    };
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === pluginsTable) {
            return {
              where: () => ({
                orderBy: async () => [
                  {
                    id: "plugin-managed",
                    pluginKey: MANAGED_PLUGIN_KEY,
                    manifestJson: { capabilities: ["mcp.broker.provide"] },
                  },
                ],
              }),
            };
          }
          if (table === oauthGrants) {
            return {
              where: () => ({
                limit: async () => [{ id: grantRow.id }],
                orderBy: () => ({ limit: async () => [{ grant: { ...grantRow } }] }),
              }),
            };
          }
          if (table === pluginCompanySettingsTable) {
            return { where: async () => [] };
          }
          if (table === oauthTokens) {
            return { where: () => ({ orderBy: () => ({ limit: async () => [] }) }) };
          }
          return { where: () => ({ limit: async () => [] }) };
        },
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: async () => {
            Object.assign(grantRow, patch);
            return [];
          },
        }),
      }),
    } as unknown as Db;

    const completeRevocation = (req: McpRevocationIndexRequest) => ({
      complete: true,
      receipt: {
        version: 1,
        authorityId: req.authorityId,
        keyId: req.keyId,
        revision: req.revision,
        generation: createHash("sha256").update(`${req.authorityId}:${req.revision}`).digest("hex"),
      },
    });
    const pluginCalls: McpRevocationIndexRequest[] = [];
    const { manager } = createMockWorkerManager({
      runningIds: ["plugin-managed"],
      processTokens: { "plugin-managed": Symbol("rev-proc") },
      callImpl: async (_id, method, params) => {
        if (method === "getMcpBrokerIdentity") {
          return { configured: true, instanceId: "inst-plugin-rev", environment: "test" };
        }
        if (method === "syncMcpRevocationIndex") {
          const parsed = JSON.parse((params as { serialized: string }).serialized) as McpRevocationIndexRequest;
          pluginCalls.push(parsed);
          return { mcpRevocationIndex: completeRevocation(parsed) };
        }
        return null;
      },
    });
    stubManagedProcessEnv();
    registerDbPluginWorkerManager(db, manager);
    try {
      const register = vi.fn();
      startMcpRevocationIndexSync(db, { register }, { key: Buffer.alloc(32, 7).toString("base64url") });
      await register.mock.calls[0]![1].run(new AbortController().signal);
      expect(pluginCalls).toHaveLength(1);
      expect(pluginCalls[0]!.companyId).toBe(COMPANY_ID);
      expect(runtimeState.fallbackSyncRevocation).not.toHaveBeenCalled();
    } finally {
      unregisterDbPluginWorkerManager(db);
    }

    grantRow.revocationIndexReceipt = null;
    runtimeState.envConfig = {
      baseUrl: "https://broker.example.test",
      instanceId: "inst-env-rev",
      environment: "test",
      signPrivateKey: "k1",
      sealPrivateKey: "k2",
    };
    runtimeState.fallbackSyncRevocation.mockImplementationOnce(async ({ serialized }: { serialized: string }) =>
      completeRevocation(JSON.parse(serialized) as McpRevocationIndexRequest),
    );
    const fallbackRegister = vi.fn();
    startMcpRevocationIndexSync(db, { register: fallbackRegister }, { key: Buffer.alloc(32, 7).toString("base64url") });
    await fallbackRegister.mock.calls[0]![1].run(new AbortController().signal);
    expect(runtimeState.fallbackSyncRevocation).toHaveBeenCalledTimes(1);
  });

  it("enforces enabledCompanies per grant in startMcpRevocationIndexSync without leaking unauthorized company keys", async () => {
    const companyA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const companyB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const grantRows = [
      {
        id: "33333333-3333-4333-8333-333333333331",
        companyId: companyA,
        userId: "operator-a",
        clientId: "client-a",
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null as Date | null,
        revocationRevision: 0,
        revocationIndexReceipt: null as { version: 1; authorityId: string; keyId: string; revision: number; generation: string } | null,
      },
      {
        id: "33333333-3333-4333-8333-333333333332",
        companyId: companyB,
        userId: "operator-b",
        clientId: "client-b",
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null as Date | null,
        revocationRevision: 0,
        revocationIndexReceipt: null as { version: 1; authorityId: string; keyId: string; revision: number; generation: string } | null,
      },
    ];
    let pluginTableQueries = 0;
    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === pluginsTable) {
            return {
              where: () => ({
                orderBy: async () => {
                  pluginTableQueries++;
                  return [
                    {
                      id: "plugin-managed",
                      pluginKey: MANAGED_PLUGIN_KEY,
                      manifestJson: { capabilities: ["mcp.broker.provide"] },
                    },
                  ];
                },
              }),
            };
          }
          if (table === oauthGrants) {
            return {
              where: () => ({
                limit: async () => [{ id: grantRows[0]!.id }],
                orderBy: () => ({
                  limit: async () => grantRows.map((grant) => ({ grant: { ...grant } })),
                }),
              }),
            };
          }
          if (table === pluginCompanySettingsTable) {
            return { where: async () => [] };
          }
          if (table === oauthTokens) {
            return { where: () => ({ orderBy: () => ({ limit: async () => [] }) }) };
          }
          return { where: () => ({ limit: async () => [] }) };
        },
      }),
      update: () => ({
        set: (patch: { revocationIndexReceipt?: { version: 1; authorityId: string; keyId: string; revision: number; generation: string } | null }) => ({
          where: async () => {
            if (patch.revocationIndexReceipt) {
              const target = grantRows.find((g) => g.revocationIndexReceipt === null);
              if (target) target.revocationIndexReceipt = patch.revocationIndexReceipt;
            }
            return [];
          },
        }),
      }),
    } as unknown as Db;

    const completeRevocation = (req: McpRevocationIndexRequest) => ({
      complete: true,
      receipt: {
        version: 1 as const,
        authorityId: req.authorityId,
        keyId: req.keyId,
        revision: req.revision,
        generation: createHash("sha256").update(`${req.authorityId}:${req.revision}`).digest("hex"),
      },
    });
    const pluginIdentityCalls: unknown[] = [];
    const pluginRevocationCalls: McpRevocationIndexRequest[] = [];
    const { manager } = createMockWorkerManager({
      runningIds: ["plugin-managed"],
      processTokens: { "plugin-managed": Symbol("rev-scoped-proc") },
      callImpl: async (_id, method, params) => {
        if (method === "getMcpBrokerIdentity") {
          pluginIdentityCalls.push(params);
          return { configured: true, instanceId: "inst-plugin-scoped", environment: "test" };
        }
        if (method === "syncMcpRevocationIndex") {
          const parsed = JSON.parse((params as { serialized: string }).serialized) as McpRevocationIndexRequest;
          pluginRevocationCalls.push(parsed);
          return { mcpRevocationIndex: completeRevocation(parsed) };
        }
        return null;
      },
    });
    stubManagedProcessEnv({ enabledCompanies: [companyA] });
    registerDbPluginWorkerManager(db, manager);
    try {
      // 1. Plugin-only (no legacy fallback): companyA publishes through plugin,
      //    companyB is NEVER sent to the plugin and does not trigger extra plugins queries.
      const register = vi.fn();
      startMcpRevocationIndexSync(db, { register }, { key: Buffer.alloc(32, 7).toString("base64url") });
      await register.mock.calls[0]![1].run(new AbortController().signal);
      expect(pluginTableQueries).toBe(1);
      expect(pluginRevocationCalls).toHaveLength(1);
      expect(pluginRevocationCalls[0]!.companyId).toBe(companyA);
      expect(pluginIdentityCalls.every((p) => (p as { companyId?: string })?.companyId === companyA)).toBe(true);
      expect(grantRows[0]!.revocationIndexReceipt).not.toBeNull();
      expect(grantRows[1]!.revocationIndexReceipt).toBeNull();
      expect(runtimeState.fallbackSyncRevocation).not.toHaveBeenCalled();

      // 2. With legacy fallback configured: companyA still uses plugin, companyB falls back to legacy
      //    and is STILL never sent to the plugin.
      grantRows[0]!.revocationIndexReceipt = null;
      grantRows[1]!.revocationIndexReceipt = null;
      pluginRevocationCalls.length = 0;
      pluginIdentityCalls.length = 0;
      runtimeState.envConfig = {
        baseUrl: "https://broker.example.test",
        instanceId: "inst-env-fallback",
        environment: "test",
        signPrivateKey: "k1",
        sealPrivateKey: "k2",
      };
      const legacyCompanies: string[] = [];
      runtimeState.fallbackSyncRevocation.mockImplementation(async ({ companyId, serialized }: { companyId: string; serialized: string }) => {
        legacyCompanies.push(companyId);
        return completeRevocation(JSON.parse(serialized) as McpRevocationIndexRequest);
      });
      await register.mock.calls[0]![1].run(new AbortController().signal);
      expect(pluginRevocationCalls).toHaveLength(1);
      expect(pluginRevocationCalls[0]!.companyId).toBe(companyA);
      expect(pluginIdentityCalls.every((p) => (p as { companyId?: string })?.companyId === companyA)).toBe(true);
      expect(legacyCompanies).toEqual([companyB]);
    } finally {
      unregisterDbPluginWorkerManager(db);
    }
  });

  it("routes authorizeDotCloudEvent through operator-trusted plugin, fences rotation, and falls back when absent", async () => {
    const resource = `${ORIGIN}/mcp/runner`;
    const principal: McpPrincipal = {
      grant: {
        id: GRANT_ID,
        userId: "operator-1",
        companyId: COMPANY_ID,
        clientId: "tenant-client",
        purpose: "agent",
        agentId: null,
        scopes: ["paperclip:agent"],
        resource,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: null,
        createdAt: new Date(0),
      },
      actor: { type: "none", source: "mcp_oauth", companyId: COMPANY_ID },
      company: { id: COMPANY_ID, name: "Test", issuePrefix: "TST", status: "active" },
    };
    const oauth = { config: { origin: ORIGIN, resource }, authorizeGrant: vi.fn().mockResolvedValue(principal) };
    const proof = { token: "dot-proof-1", expiresAt: Date.now() + 60_000, transport: "tenant-dot-v1" as const };
    const db = {
      select: () => ({
        from: (table: unknown) =>
          table === pluginsTable
            ? {
                where: () => ({
                  orderBy: async () => [
                    {
                      id: "plugin-managed",
                      pluginKey: MANAGED_PLUGIN_KEY,
                      manifestJson: { capabilities: ["mcp.broker.provide"] },
                    },
                  ],
                }),
              }
            : { where: async () => [] },
      }),
    } as unknown as Db;

    let credGen = "gen-1";
    let rotateDuringVerify = false;
    let invalidateDuringFinalIdentity = false;
    let finalIdentityGate: Promise<void> | null = null;
    let releaseFinalIdentity: (() => void) | null = null;
    const identityProbeParams: unknown[] = [];
    const { manager, call } = createMockWorkerManager({
      runningIds: ["plugin-managed"],
      processTokens: { "plugin-managed": Symbol("dot-proc") },
      callImpl: async (_id, method, params) => {
        if (method === "getMcpBrokerIdentity") {
          identityProbeParams.push(params);
          const companyId = (params as { companyId?: string } | undefined)?.companyId;
          // Return a distinct instance-wide answer to prove authorizeDotCloudEvent
          // compares company-scoped before/after identities instead of mixing scopes.
          if (companyId !== COMPANY_ID) {
            return { configured: true, instanceId: "inst-global-different", environment: "test", credentialGeneration: "gen-global" };
          }
          const preInvalidationReply = { configured: true, instanceId: "inst-plugin-dot", environment: "test", credentialGeneration: credGen };
          if (invalidateDuringFinalIdentity && finalIdentityGate) {
            invalidateMcpBrokerIdentityCache(manager, "plugin-managed");
            await finalIdentityGate;
          }
          return preInvalidationReply;
        }
        if (method === "verifyMcpSubscriptionAuthority") {
          if (rotateDuringVerify) credGen = "gen-rotated";
          if (invalidateDuringFinalIdentity) {
            finalIdentityGate = new Promise<void>((res) => {
              releaseFinalIdentity = res;
            });
          }
          return {
            authority: {
              version: 1,
              stackId: STACK_ID,
              instanceId: "inst-plugin-dot",
              userId: principal.grant.userId,
              companyId: COMPANY_ID,
              grantId: GRANT_ID,
              clientId: "cloud-client",
              upstreamClientId: principal.grant.clientId,
              resource,
              expiresAt: proof.expiresAt,
            },
          };
        }
        return null;
      },
    });
    stubManagedProcessEnv();
    registerDbPluginWorkerManager(db, manager);
    try {
      await authorizeDotCloudEvent(oauth, principal, proof, vi.fn(), Date.now, { db });
      expect(oauth.authorizeGrant).toHaveBeenCalledTimes(1);
      expect(identityProbeParams).toEqual([{ companyId: COMPANY_ID }, { companyId: COMPANY_ID }]);
      expect(call).toHaveBeenCalledWith(
        "plugin-managed",
        "verifyMcpSubscriptionAuthority",
        {
          subject: principal.grant.userId,
          companyId: COMPANY_ID,
          serialized: JSON.stringify({ proof: proof.token, resource }),
        },
        expect.any(Number),
      );
      expect(runtimeState.fallbackDotAuthority).not.toHaveBeenCalled();

      rotateDuringVerify = true;
      await expect(authorizeDotCloudEvent(oauth, principal, proof, vi.fn(), Date.now, { db })).rejects.toMatchObject({
        code: -32602,
      });
      expect(oauth.authorizeGrant).toHaveBeenCalledTimes(1);

      // Invalidation while the final identity check is in flight MUST fail closed
      // even when the worker resolves with the old pre-invalidation identity.
      rotateDuringVerify = false;
      invalidateDuringFinalIdentity = true;
      const pendingAuth = authorizeDotCloudEvent(oauth, principal, proof, vi.fn(), Date.now, { db });
      await vi.waitFor(() => {
        expect(releaseFinalIdentity).not.toBeNull();
      });
      releaseFinalIdentity!();
      await expect(pendingAuth).rejects.toMatchObject({ code: -32602 });
      expect(oauth.authorizeGrant).toHaveBeenCalledTimes(1);
    } finally {
      unregisterDbPluginWorkerManager(db);
    }

    runtimeState.envConfig = {
      baseUrl: "https://broker.example.test",
      instanceId: "inst-env-dot",
      environment: "test",
      signPrivateKey: "k1",
      sealPrivateKey: "k2",
    };
    runtimeState.fallbackDotAuthority.mockResolvedValueOnce({
      version: 1,
      stackId: STACK_ID,
      instanceId: "inst-env-dot",
      userId: principal.grant.userId,
      companyId: COMPANY_ID,
      grantId: GRANT_ID,
      clientId: "cloud-client",
      upstreamClientId: principal.grant.clientId,
      resource,
      expiresAt: proof.expiresAt,
    });
    await authorizeDotCloudEvent(oauth, principal, proof, vi.fn(), Date.now, { db });
    expect(runtimeState.fallbackDotAuthority).toHaveBeenCalledTimes(1);
  });

  it("uses plugin broker identity in cloud-event-authority, device-cutover, device-mint-authority, and external-agents principal routes", async () => {
    const receipt = {
      version: 1 as const,
      instanceId: "inst-plugin-id",
      origin: ORIGIN,
      revision: 1,
      enabled: true,
      frontDoor: "tenant-personal-v1" as const,
      deviceStatus: { keyId: "a".repeat(64), generation: "b".repeat(64), count: 0 },
      generation: "",
    };
    receipt.generation = mcpClientMirrorGeneration(receipt);
    const cutoverLatch = {
      version: 1 as const,
      profile: "hosted-dot-v1" as const,
      stackId: STACK_ID,
      instanceId: "inst-plugin-id",
      origin: ORIGIN,
    };

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === pluginsTable) {
            return {
              where: () => ({
                orderBy: async () => [
                  {
                    id: "plugin-managed",
                    pluginKey: MANAGED_PLUGIN_KEY,
                    manifestJson: { capabilities: ["mcp.broker.provide"] },
                  },
                ],
              }),
            };
          }
          if (table === mirrorState) {
            return {
              where: async () => [
                {
                  revision: 1,
                  enabled: true,
                  remoteResponsibility: true,
                  receipt,
                  deviceCutoverAt: new Date(1),
                  deviceCutoverStackId: STACK_ID,
                  latch: cutoverLatch,
                  dotDeviceCutover: cutoverLatch,
                },
              ],
            };
          }
          return { where: async () => [] };
        },
      }),
    } as unknown as Db;

    let credGen = "gen-principal-1";
    const { manager, running } = createMockWorkerManager({
      runningIds: ["plugin-managed"],
      processTokens: { "plugin-managed": Symbol("id-proc") },
      callImpl: async (_id, method) => {
        if (method === "getMcpBrokerIdentity") {
          return {
            configured: true,
            instanceId: "inst-plugin-id",
            environment: "test",
            brokerBaseUrl: "https://broker.example.test",
            credentialGeneration: credGen,
          };
        }
        return null;
      },
    });
    stubManagedProcessEnv();
    registerDbPluginWorkerManager(db, manager);

    try {
      const validationOrigin = await cloudEventValidationOrigin(
        db,
        { origin: ORIGIN, resource: `${ORIGIN}/mcp/paperclip` },
        "https://central.example.test",
        { token: "opaque", expiresAt: Date.now() + 60_000, transport: "tenant-personal-v1" },
      );
      expect(validationOrigin).toBe(ORIGIN);
      expect(await requiresMcpDeviceBroker(db, `${ORIGIN}/mcp/runner`)).toBe(true);

      // Stopping the broker plugin (restart window) makes resolveMcpBrokerInstanceId return null,
      // yet requiresMcpDeviceBroker MUST stay true to keep tenant device ingress closed.
      running.delete("plugin-managed");
      expect(await resolveMcpBrokerInstanceId(db)).toBeNull();
      expect(await requiresMcpDeviceBroker(db, `${ORIGIN}/mcp/runner`)).toBe(true);
      running.add("plugin-managed");

      const resolvedId = await resolveMcpBrokerInstanceId(db);
      expect(resolvedId).toBe("inst-plugin-id");
      const pair = generateKeyPairSync("ed25519");
      const kid = "mint-unit-kid";
      vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", STACK_ID);
      vi.stubEnv(
        "PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS",
        JSON.stringify({
          keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid, alg: "EdDSA", use: "sig" }],
        }),
      );
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const nowSec = Math.floor(Date.now() / 1000);
      const mintBody = {
        client_id: "dot-client",
        resource: `${ORIGIN}/mcp/runner`,
        scope: "paperclip:agent",
        expected_instance_id: "inst-plugin-id",
      };
      const mintHeader = encode({ alg: "EdDSA", typ: CLOUD_CONTROL_JWS_TYPE, kid });
      const mintPayload = encode({
        v: 1,
        iss: CLOUD_RUNTIME_IDENTITY_ISSUER,
        aud: CLOUD_CONTROL_AUDIENCE,
        sub: STACK_ID,
        action: "mcp-device:mint",
        requestId: `${randomUUID()}.${dotDeviceMintDigest(mintBody)}`,
        iat: nowSec,
        exp: nowSec + 60,
      });
      const mintJws = `${mintHeader}.${mintPayload}.${sign(null, Buffer.from(`${mintHeader}.${mintPayload}`), pair.privateKey).toString("base64url")}`;
      const ctx = verifyMcpDeviceMintContext(
        {
          get: ((name: string) =>
            name === CLOUD_CONTROL_HEADER ? mintJws : undefined) as Parameters<typeof verifyMcpDeviceMintContext>[0]["get"],
        },
        `${ORIGIN}/mcp/runner`,
        mintBody,
        { instanceId: resolvedId },
      );
      expect(ctx?.instanceId).toBe("inst-plugin-id");
      expect(() => assertCurrentMcpDeviceMint(ctx!, `${ORIGIN}/mcp/runner`, { instanceId: resolvedId })).not.toThrow();

      const before = await resolveDotPrincipalControlAuthority(db);
      expect(before?.instanceId).toBe("inst-plugin-id");
      expect(before?.credentialGeneration).toBe("gen-principal-1");

      const principalBody = {
        accessToken: "dot-access-token-1",
        upstreamClientId: "dot-client",
        selectingUserId: "user-1",
        canonicalVerifiedResource: `${ORIGIN}/mcp/runner`,
        expectedInstanceId: "inst-plugin-id",
      };
      const principalHeader = encode({ alg: "EdDSA", typ: CLOUD_CONTROL_JWS_TYPE, kid });
      const makePrincipalJws = () => {
        const payload = encode({
          v: 1,
          iss: CLOUD_RUNTIME_IDENTITY_ISSUER,
          aud: CLOUD_CONTROL_AUDIENCE,
          sub: STACK_ID,
          action: "mcp-dot:principal",
          requestId: `${randomUUID()}.${dotPrincipalControlDigest(principalBody)}`,
          iat: nowSec,
          exp: nowSec + 60,
        });
        return `${principalHeader}.${payload}.${sign(null, Buffer.from(`${principalHeader}.${payload}`), pair.privateKey).toString("base64url")}`;
      };
      const principal: McpPrincipal = {
        grant: {
          id: GRANT_ID,
          companyId: COMPANY_ID,
          userId: "user-1",
          clientId: "dot-client",
          resource: `${ORIGIN}/mcp/runner`,
          purpose: "agent",
          agentId: null,
          scopes: ["paperclip:agent"],
          revokedAt: null,
          revocationRevision: 0,
          revocationIndexReceipt: null,
          createdAt: new Date(0),
        },
        actor: { type: "none", source: "mcp_oauth", companyId: COMPANY_ID },
        company: { id: COMPANY_ID, name: "Unit", issuePrefix: "UNI", status: "active" },
      };
      const authenticate = vi.fn(async () => principal);
      const app = express();
      app.use(dotPrincipalControlBodyParser());
      const json = express.json();
      app.use((req, res, next) => (isDotPrincipalControlPost(req) ? next() : json(req, res, next)));
      app.use(
        dotPrincipalControlRoutes(
          { mode: "openai_dot_agent", config: { origin: ORIGIN, resource: `${ORIGIN}/mcp/runner` }, authenticate },
          { db },
        ),
      );

      const okRes = await request(app)
        .post(dotPrincipalControlPath)
        .set(CLOUD_CONTROL_HEADER, makePrincipalJws())
        .send(principalBody);
      expect(okRes.status).toBe(200);
      expect(okRes.body.instanceId).toBe("inst-plugin-id");

      authenticate.mockImplementationOnce(async () => {
        credGen = "gen-principal-rotated";
        return principal;
      });
      const rotatedRes = await request(app)
        .post(dotPrincipalControlPath)
        .set(CLOUD_CONTROL_HEADER, makePrincipalJws())
        .send(principalBody);
      expect(rotatedRes.status).toBe(503);
      expect(sameDotPrincipalControlAuthority(before!, await resolveDotPrincipalControlAuthority(db))).toBe(false);
    } finally {
      unregisterDbPluginWorkerManager(db);
    }
  });
});
