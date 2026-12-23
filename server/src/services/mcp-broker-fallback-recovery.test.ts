import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mcpOauthClientChanges as mirrorChanges,
  mcpOauthClientMirrorState as mirrorState,
  mcpOauthClients as mirrorClients,
  mcpOauthDeviceRequests as mirrorDevices,
  mcpOauthGrants as oauthGrants,
  mcpOauthTokens as oauthTokens,
  pluginCompanySettings as pluginCompanySettingsTable,
  plugins as pluginsTable,
  type Db,
} from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { deriveLocalEncryptedInstanceSecret } from "../secrets/local-encrypted-provider.js";
import { resolveDotPrincipalControlAuthority } from "../modules/external-agents/cloud-principal-authority.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import type { CloudStackAuthConfig } from "./cloud-stack-jws.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import {
  getCachedMcpBrokerIdentity,
  resolveMcpBrokerIdentity,
  resolveMcpBrokerInstanceId,
} from "./mcp-broker-plugin.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  registerDbPluginWorkerManager,
  unregisterDbPluginWorkerManager,
} from "./plugin-worker-registry.js";
import {
  mcpClientMirrorGeneration,
  type McpClientMirrorReceipt,
  type McpClientMirrorRequest,
} from "./public-mcp/client-mirror-contract.js";
import { startMcpClientMirrorSync } from "./public-mcp/client-mirror-sync.js";
import { cloudEventValidationOrigin } from "./public-mcp/cloud-event-authority.js";
import { assertDotDeviceProfileAck, requiresMcpDeviceBroker } from "./public-mcp/device-cutover.js";
import { readIdleMcpClientMirror } from "./public-mcp/idle-client-mirror.js";
import { readIdleMcpWakeProof } from "./public-mcp/idle-wake-proof.js";
import {
  mcpRevocationAuthorityId,
  mcpRevocationKeyId,
  type McpRevocationIndexReceipt,
  type McpRevocationIndexRequest,
} from "./public-mcp/revocation-index-contract.js";
import { startMcpRevocationIndexSync } from "./public-mcp/revocation-index-sync.js";

const runtimeState = vi.hoisted(() => ({
  identity: null as { stackId: string; claimId: string; canonicalOrigin: string } | null,
  envConfig: null as CloudStackAuthConfig | null,
  enableOpenAiDot: false,
  legacySyncMirror: vi.fn(),
  legacySyncRevocation: vi.fn(),
}));

vi.mock("./cloud-runtime-identity.js", () => ({
  getCloudRuntimeIdentity: () => runtimeState.identity,
  onCloudRuntimeIdentityChange: () => () => {},
}));

vi.mock("./cloud-stack-jws.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cloud-stack-jws.js")>();
  return {
    ...actual,
    cloudStackAuthConfigFromEnv: () => runtimeState.envConfig,
    createCloudStackJwsClient: () => ({
      syncMcpClientMirror: runtimeState.legacySyncMirror,
      syncMcpRevocationIndex: runtimeState.legacySyncRevocation,
    }),
  };
});

vi.mock("./instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimentalReadOnly: async () => ({ enableOpenAiDot: runtimeState.enableOpenAiDot }),
  }),
}));

const MANAGED_CATALOG_KEY = "cloud-mcp-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-mcp-broker";
const ORIGIN = "https://tenant.example.test";
const CENTRAL_ORIGIN = "https://my.example.test";
const STACK_ID = "stack-fallback-recovery-1";
const CLAIM_ID = "claim-fallback-recovery-1";
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const GRANT_ID_1 = "00000000-0000-4000-8000-000000000001";
const GRANT_ID_2 = "00000000-0000-4000-8000-000000000002";

const LEGACY_CONFIG: CloudStackAuthConfig = {
  baseUrl: "https://legacy-broker.example.test",
  instanceId: "inst-legacy-fallback",
  environment: "test",
  signPrivateKey: "legacy-sign-key",
  sealPrivateKey: "legacy-seal-key",
};

type GrantRow = {
  id: string;
  companyId: string;
  userId: string;
  clientId: string;
  purpose: string;
  agentId: string | null;
  scopes: string[];
  resource: string;
  revokedAt: Date | null;
  revocationRevision: number;
  revocationIndexReceipt: McpRevocationIndexReceipt | null;
};

type MirrorRow = {
  id: string;
  revision: number;
  enabled: boolean;
  remoteResponsibility: boolean;
  receipt: McpClientMirrorReceipt | null;
  deviceCutoverStackId: string | null;
  deviceCutoverAt: Date | null;
  dotDeviceCutover: {
    version: 1;
    profile: "hosted-dot-v1";
    stackId: string;
    instanceId: string;
    origin: string;
  } | null;
};

function deriveRevocationKeyId(instanceId: string): string {
  return mcpRevocationKeyId(deriveLocalEncryptedInstanceSecret(`mcp-revocation-index:v1:${instanceId}`));
}

function makeMirrorResponse(serialized: string) {
  const req = JSON.parse(serialized) as McpClientMirrorRequest;
  if (req.operation === "begin") {
    return { complete: false, nextSequence: 0, receivedRecords: 0, nextDeviceSequence: 0 };
  }
  const receipt: McpClientMirrorReceipt = {
    version: 1,
    instanceId: req.instanceId,
    origin: req.origin,
    revision: req.revision,
    enabled: true,
    frontDoor: "tenant-personal-v1",
    ...(req.dotProfile ? { dotProfile: req.dotProfile } : {}),
    ...(req.deviceStatus ? { deviceStatus: req.deviceStatus } : {}),
    generation: "",
  };
  receipt.generation = mcpClientMirrorGeneration(receipt);
  return { complete: true, receipt };
}

function makeRevocationResponse(serialized: string) {
  const req = JSON.parse(serialized) as McpRevocationIndexRequest;
  if (req.operation !== "complete") {
    return { complete: false, baseRevision: -1 };
  }
  return {
    complete: true,
    receipt: {
      version: 1,
      authorityId: req.authorityId,
      keyId: req.keyId,
      revision: req.revision,
      generation: createHash("sha256").update(`${req.authorityId}:${req.revision}`).digest("hex"),
    },
  };
}

function createHarness(grantIds: string[] = [GRANT_ID_1]) {
  let xid = 0;
  let queryCount = 0;
  const pluginRows = [
    {
      id: "plugin-managed",
      pluginKey: MANAGED_PLUGIN_KEY,
      manifestJson: { capabilities: ["mcp.broker.provide"] },
    },
  ];
  let mirrorRow: MirrorRow | null = null;
  const grantRows: GrantRow[] = grantIds.map((id, idx) => ({
    id,
    companyId: COMPANY_ID,
    userId: `operator-${idx + 1}`,
    clientId: `client-${idx + 1}`,
    purpose: "personal",
    agentId: null,
    scopes: ["paperclip:read"],
    resource: `${ORIGIN}/mcp/paperclip`,
    revokedAt: null,
    revocationRevision: 0,
    revocationIndexReceipt: null,
  }));
  const tokenRows = grantRows.map((grant, idx) => ({
    id: `token-${idx + 1}`,
    grantId: grant.id,
    tokenHash: String(idx + 1).repeat(64).slice(0, 64),
    kind: "access",
    expiresAt: new Date(Date.parse("2099-01-01T00:00:00.000Z")),
    usedAt: null,
    revocationRevision: 0,
  }));

  let grantUpdateCursor = 0;
  const makeSelect = (fields?: Record<string, unknown>) => ({
    from: (table: unknown) => {
      if (table === pluginsTable) {
        return {
          where: () => ({
            orderBy: async () => {
              queryCount++;
              return pluginRows;
            },
          }),
        };
      }
      if (table === pluginCompanySettingsTable) {
        return {
          where: async () => {
            queryCount++;
            return [];
          },
        };
      }
      if (table === mirrorClients) {
        return Object.assign(Promise.resolve([{ total: 0 }]), {
          where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }),
        });
      }
      if (table === mirrorChanges) {
        return {
          where: () =>
            Object.assign(Promise.resolve([{ total: 0 }]), {
              orderBy: () => ({ limit: async () => { queryCount++; return []; } }),
            }),
          leftJoin: () => ({
            where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }),
          }),
        };
      }
      if (table === mirrorDevices) {
        return { where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }) };
      }
      if (table === oauthTokens) {
        const makeWakeTokenQuery = () => ({
          innerJoin: () => makeWakeTokenQuery(),
          leftJoin: () => makeWakeTokenQuery(),
          where: () => ({
            orderBy: () => ({
              limit: async () => {
                queryCount++;
                return tokenRows.map((token) => {
                  const grant = grantRows.find((row) => row.id === token.grantId)!;
                  return {
                    grantId: grant.id,
                    companyId: grant.companyId,
                    clientId: grant.clientId,
                    resource: grant.resource,
                    purpose: grant.purpose,
                    scopes: grant.scopes,
                    tokenHash: token.tokenHash,
                    tokenKind: token.kind,
                    tokenExpiresAt: token.expiresAt,
                    tokenUsedAt: token.usedAt,
                    dotBindingId: null,
                    dotProvider: null,
                    dotStatus: null,
                    dotGeneration: null,
                    dotPairingHash: null,
                    dotChallengeHash: null,
                    agentStatus: null,
                    membershipRole: "member",
                  };
                });
              },
            }),
          }),
        });
        return {
          where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }),
          innerJoin: () => makeWakeTokenQuery(),
        };
      }
      if (table === oauthGrants) {
        const makeWakeAuthorityQuery = () => ({
          innerJoin: () => makeWakeAuthorityQuery(),
          leftJoin: () => makeWakeAuthorityQuery(),
          where: () => ({
            orderBy: () => ({
              limit: async () => {
                queryCount++;
                return grantRows
                  .filter((row) => row.revokedAt === null)
                  .map((grant) => ({
                    grant: structuredClone(grant),
                    dotBindingId: null,
                    dotProvider: null,
                    dotStatus: null,
                    dotGeneration: null,
                    dotPairingHash: null,
                    dotChallengeHash: null,
                    agentStatus: null,
                    membershipRole: "member",
                  }));
              },
            }),
          }),
        });
        return {
          innerJoin: () => makeWakeAuthorityQuery(),
          where: () => ({
            limit: async () => {
              queryCount++;
              return grantRows.some((row) => row.revokedAt === null) ? [{ id: grantRows[0]!.id }] : [];
            },
            orderBy: () => ({
              limit: async () => {
                queryCount++;
                return grantRows
                  .filter((row) => row.revokedAt === null)
                  .map((grant) => ({ grant: structuredClone(grant) }));
              },
            }),
          }),
        };
      }
      // mirrorState
      return {
        where: () => {
          const runSelect = async () => {
            queryCount++;
            if (!mirrorRow) return [];
            if (fields && "latch" in fields) return [{ latch: structuredClone(mirrorRow.dotDeviceCutover) }];
            if (fields && "revision" in fields) return [{ revision: mirrorRow.revision }];
            return [structuredClone(mirrorRow)];
          };
          return {
            then: (onFulfilled?: (v: unknown[]) => unknown, onRejected?: (r: unknown) => unknown) =>
              runSelect().then(onFulfilled, onRejected),
            for: () => runSelect(),
          };
        },
      };
    },
  });

  const db: Record<string, unknown> = {
    execute: async () => [{ xid: String(++xid) }],
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({ ...db }),
    insert: (table: unknown) => ({
      values: (value: { id?: string; revision?: number }) => ({
        onConflictDoNothing: async () => {
          queryCount++;
          if (table === mirrorState && !mirrorRow) {
            mirrorRow = {
              id: value.id ?? "public",
              revision: value.revision ?? 0,
              enabled: true,
              remoteResponsibility: false,
              receipt: null,
              deviceCutoverStackId: null,
              deviceCutoverAt: null,
              dotDeviceCutover: null,
            };
          }
          return [];
        },
      }),
    }),
    select: makeSelect,
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          const runUpdate = async () => {
            queryCount++;
            if (table === mirrorState && mirrorRow) {
              if ("revision" in values) mirrorRow.revision += 1;
              if ("enabled" in values && typeof values.enabled === "boolean") mirrorRow.enabled = values.enabled;
              if ("remoteResponsibility" in values && typeof values.remoteResponsibility === "boolean") {
                mirrorRow.remoteResponsibility = values.remoteResponsibility;
              }
              if ("receipt" in values) mirrorRow.receipt = (values.receipt ?? null) as McpClientMirrorReceipt | null;
              if ("deviceCutoverStackId" in values) {
                mirrorRow.deviceCutoverStackId = (values.deviceCutoverStackId ?? null) as string | null;
              }
              if ("deviceCutoverAt" in values) {
                mirrorRow.deviceCutoverAt = values.deviceCutoverAt instanceof Date ? values.deviceCutoverAt : new Date();
              }
              if ("dotDeviceCutover" in values) {
                mirrorRow.dotDeviceCutover = (values.dotDeviceCutover ?? null) as MirrorRow["dotDeviceCutover"];
              }
              return [{ id: mirrorRow.id, revision: mirrorRow.revision }];
            }
            if (table === oauthGrants) {
              if (values.revocationIndexReceipt === null) {
                const target = grantRows[grantUpdateCursor % grantRows.length];
                if (target) target.revocationIndexReceipt = null;
              } else if (values.revocationIndexReceipt) {
                const receipt = values.revocationIndexReceipt as McpRevocationIndexReceipt;
                const target = grantRows.find(
                  (row) => mcpRevocationAuthorityId(row.id, receipt.keyId) === receipt.authorityId,
                );
                if (target) {
                  target.revocationIndexReceipt = receipt;
                  grantUpdateCursor++;
                }
              }
            }
            return [];
          };
          return {
            then: (onFulfilled?: (v: unknown[]) => unknown, onRejected?: (r: unknown) => unknown) =>
              runUpdate().then(onFulfilled, onRejected),
            returning: () => runUpdate(),
          };
        },
      }),
    }),
    delete: () => ({ where: async () => { queryCount++; return []; } }),
  };

  installDatabaseWorkSignals(
    db as unknown as { transaction: (...args: unknown[]) => Promise<unknown>; execute: (...args: unknown[]) => Promise<unknown> },
  );

  return {
    db: db as unknown as Db,
    createTx: () => ({ select: makeSelect }) as unknown as Pick<Db, "select">,
    grantRows,
    getMirrorRow: () => (mirrorRow ? structuredClone(mirrorRow) : null),
    getQueryCount: () => queryCount,
  };
}

function createWorkerManager(options: {
  supportedMethods: string[];
  callImpl: (pluginId: string, method: string, params: unknown) => Promise<unknown>;
}) {
  const token = Symbol("broker-worker");
  const worker = {
    pluginId: "plugin-managed",
    processToken: token,
    supportedMethods: options.supportedMethods,
    manifest: { id: MANAGED_PLUGIN_KEY, capabilities: ["mcp.broker.provide"] },
  };
  const call = vi.fn(options.callImpl);
  const manager = {
    isRunning: (pluginId: string) => pluginId === "plugin-managed",
    getWorker: (pluginId: string) => (pluginId === "plugin-managed" ? worker : undefined),
    listRunningWorkers: () => [worker],
    call,
    onWorkerReady: () => () => {},
    onConfigApplied: () => () => {},
  } as unknown as PluginWorkerManager;
  return { manager, call };
}

describe("MCP broker partial providers and fallback recovery", () => {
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
        plugins: [{ key, pluginKey, version: "1.0.0", directory: key, digest: distributionBundleDigest(directory) }],
      }),
    );
  }

  function stubManagedEnv() {
    vi.stubEnv(BUNDLED_CATALOG_ROOT_ENV_VAR, root);
    vi.stubEnv(
      MANAGED_CONFIG_ENV_KEY,
      JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [MANAGED_CATALOG_KEY] },
      }),
    );
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mcp-broker-fallback-rec-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
    runtimeState.identity = { stackId: STACK_ID, claimId: CLAIM_ID, canonicalOrigin: ORIGIN };
    runtimeState.envConfig = { ...LEGACY_CONFIG };
    runtimeState.enableOpenAiDot = false;
    runtimeState.legacySyncMirror.mockReset();
    runtimeState.legacySyncRevocation.mockReset();
    runtimeState.legacySyncMirror.mockImplementation(async (serialized: string) => makeMirrorResponse(serialized));
    runtimeState.legacySyncRevocation.mockImplementation(async ({ serialized }: { serialized: string }) =>
      makeRevocationResponse(serialized),
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    runtimeState.identity = null;
    runtimeState.envConfig = null;
    runtimeState.enableOpenAiDot = false;
    await rm(root, { recursive: true, force: true });
  });

  it("keeps front-door identity, cloudEventValidationOrigin, and installDotDeviceCutover aligned with legacy mirror fallback when a trusted plugin omits syncMcpClientMirror", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    stubManagedEnv();
    runtimeState.enableOpenAiDot = true;

    const harness = createHarness();
    const { manager } = createWorkerManager({
      supportedMethods: ["getMcpBrokerIdentity", "syncMcpRevocationIndex"],
      callImpl: async (_pluginId, method, params) => {
        if (method === "getMcpBrokerIdentity") {
          return { configured: true, instanceId: "inst-partial-plugin", environment: "test" };
        }
        if (method === "syncMcpRevocationIndex") {
          return { mcpRevocationIndex: makeRevocationResponse((params as { serialized: string }).serialized) };
        }
        throw new Error(`Unexpected method ${method}`);
      },
    });

    registerDbPluginWorkerManager(harness.db, manager);
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: (err) => {
        throw err;
      },
    });
    try {
      // Probe the partial plugin at instance scope first so latestVerifiedIdentity is populated for it.
      const partialIdentity = await resolveMcpBrokerIdentity(harness.db, { method: "getMcpBrokerIdentity" });
      expect(partialIdentity.identity?.instanceId).toBe("inst-partial-plugin");

      // Default / mirror cached identity must NOT return the partial plugin that omits syncMcpClientMirror,
      // while revocation-scoped cached lookup still sees it.
      expect(getCachedMcpBrokerIdentity(harness.db)).toBeNull();
      expect(getCachedMcpBrokerIdentity(harness.db, { method: "syncMcpClientMirror" })).toBeNull();
      expect(getCachedMcpBrokerIdentity(harness.db, { method: "syncMcpRevocationIndex" })?.instanceId).toBe(
        "inst-partial-plugin",
      );

      // Front-door identity helpers must all select the legacy mirror fallback instanceId.
      expect(await resolveMcpBrokerInstanceId(harness.db)).toBe(LEGACY_CONFIG.instanceId);
      expect((await resolveDotPrincipalControlAuthority(harness.db))?.instanceId).toBe(LEGACY_CONFIG.instanceId);

      // Mirror sync falls back to legacy, installs Dot device cutover latch, and settles quietly.
      const mirror = startMcpClientMirrorSync(harness.db, coordinator, ORIGIN);
      await mirror.worker.ready;

      const row = harness.getMirrorRow();
      expect(row?.receipt?.instanceId).toBe(LEGACY_CONFIG.instanceId);
      expect(row?.receipt?.dotProfile).toBe("hosted-dot-v1");
      expect(row?.dotDeviceCutover).toEqual({
        version: 1,
        profile: "hosted-dot-v1",
        stackId: STACK_ID,
        instanceId: LEGACY_CONFIG.instanceId,
        origin: ORIGIN,
      });
      expect(mirror.getInstanceId()).toBe(LEGACY_CONFIG.instanceId);
      expect(coordinator.nextWakeAt()).toBeNull();

      // cloudEventValidationOrigin accepts the legacy-published receipt using the matching instanceId.
      const validatedOrigin = await cloudEventValidationOrigin(
        harness.db,
        { origin: ORIGIN, resource: `${ORIGIN}/mcp/paperclip` },
        CENTRAL_ORIGIN,
        { token: "wrapper", expiresAt: Date.now() + 60_000, transport: "tenant-personal-v1" },
      );
      expect(validatedOrigin).toBe(ORIGIN);

      // Dot cutover enforcement and acknowledgement checks match the legacy mirror instanceId.
      expect(await requiresMcpDeviceBroker(harness.db, `${ORIGIN}/mcp/runner`)).toBe(true);
      await expect(
        assertDotDeviceProfileAck(harness.db, `${ORIGIN}/mcp/runner`, LEGACY_CONFIG.instanceId),
      ).resolves.toBeUndefined();
      await expect(
        assertDotDeviceProfileAck(harness.db, `${ORIGIN}/mcp/runner`, "inst-partial-plugin"),
      ).rejects.toThrow("reconciled");
    } finally {
      await coordinator.stop();
      unregisterDbPluginWorkerManager(harness.db);
    }
  });

  it("retains a recovery retry after legacy fallback in revocation-index-sync, re-publishes via recovered plugin, and passes readIdleMcpWakeProof", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    stubManagedEnv();

    const harness = createHarness([GRANT_ID_1, GRANT_ID_2]);
    let failIdentityProbe = true;
    const pluginRevocationCalls: McpRevocationIndexRequest[] = [];
    const legacyRevocationCalls: McpRevocationIndexRequest[] = [];
    runtimeState.legacySyncRevocation.mockImplementation(async ({ serialized }: { serialized: string }) => {
      const req = JSON.parse(serialized) as McpRevocationIndexRequest;
      legacyRevocationCalls.push(req);
      return makeRevocationResponse(serialized);
    });

    const { manager } = createWorkerManager({
      supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror", "syncMcpRevocationIndex"],
      callImpl: async (_pluginId, method, params) => {
        if (method === "getMcpBrokerIdentity") {
          if (failIdentityProbe) throw new Error("transient identity probe failure");
          return { configured: true, instanceId: "inst-plugin-recovered", environment: "test" };
        }
        if (method === "syncMcpRevocationIndex") {
          const serialized = (params as { serialized: string }).serialized;
          pluginRevocationCalls.push(JSON.parse(serialized) as McpRevocationIndexRequest);
          return { mcpRevocationIndex: makeRevocationResponse(serialized) };
        }
        return null;
      },
    });

    registerDbPluginWorkerManager(harness.db, manager);
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: (err) => {
        throw err;
      },
    });
    try {
      const worker = startMcpRevocationIndexSync(harness.db, coordinator);
      await worker.ready;

      // (a) Legacy fallback succeeds immediately for ALL grants in the company.
      const legacyKeyId = deriveRevocationKeyId(LEGACY_CONFIG.instanceId);
      const pluginKeyId = deriveRevocationKeyId("inst-plugin-recovered");
      expect(legacyKeyId).not.toBe(pluginKeyId);
      expect(harness.grantRows.map((g) => g.revocationIndexReceipt?.keyId)).toEqual([legacyKeyId, legacyKeyId]);
      expect(legacyRevocationCalls.length).toBeGreaterThan(0);
      expect(pluginRevocationCalls).toEqual([]);

      // (b) Recovery retry deadline is STILL retained even though legacy fallback succeeded.
      const retryDeadline = coordinator.nextWakeAt();
      expect(retryDeadline).not.toBeNull();
      expect(retryDeadline!).toBeGreaterThanOrEqual(Date.now() + 15_000);

      // (c) Plugin recovers without worker restart or config apply; retry wakes sync and re-publishes under plugin instanceId.
      failIdentityProbe = false;
      await vi.advanceTimersByTimeAsync(retryDeadline! - Date.now());

      expect(harness.grantRows.map((g) => g.revocationIndexReceipt?.keyId)).toEqual([pluginKeyId, pluginKeyId]);
      expect(pluginRevocationCalls.some((req) => req.operation === "complete")).toBe(true);
      expect(coordinator.nextWakeAt()).toBeNull();

      // (d) readIdleMcpWakeProof succeeds against the recovered plugin receipts.
      const proof = await readIdleMcpWakeProof(harness.createTx(), {
        brokerOwner: harness.db,
        stackId: STACK_ID,
        ownerId: "33333333-3333-4333-8333-333333333333",
        capabilityGeneration: "a".repeat(64),
        challenge: "c".repeat(64),
        personalResource: `${ORIGIN}/mcp/paperclip`,
        dotResource: `${ORIGIN}/mcp/runner`,
        personalEnabled: true,
        dotEnabled: false,
        now: Date.now(),
        budget: { beforeRead: async () => {}, check: () => {} },
      });
      expect(proof.grantIds).toEqual([GRANT_ID_1, GRANT_ID_2]);
      expect(proof.admission.revocationAuthorities).toHaveLength(2);

      // Quiet after recovery.
      const queriesAfterRecovery = harness.getQueryCount();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(harness.getQueryCount()).toBe(queriesAfterRecovery);
      expect(coordinator.nextWakeAt()).toBeNull();
    } finally {
      await coordinator.stop();
      unregisterDbPluginWorkerManager(harness.db);
    }
  });

  it("retains a recovery retry after legacy fallback in client-mirror-sync, re-publishes via recovered plugin, and passes readIdleMcpClientMirror", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    stubManagedEnv();
    runtimeState.enableOpenAiDot = true;

    const harness = createHarness();
    let failIdentityProbe = true;
    const pluginMirrorCalls: McpClientMirrorRequest[] = [];
    const errors: unknown[] = [];

    const { manager } = createWorkerManager({
      supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror", "syncMcpRevocationIndex"],
      callImpl: async (_pluginId, method, params) => {
        if (method === "getMcpBrokerIdentity") {
          if (failIdentityProbe) throw new Error("transient identity probe failure");
          return { configured: true, instanceId: "inst-plugin-mirror-recovered", environment: "test" };
        }
        if (method === "syncMcpClientMirror") {
          const serialized = (params as { serialized: string }).serialized;
          pluginMirrorCalls.push(JSON.parse(serialized) as McpClientMirrorRequest);
          return { mcpClientMirror: makeMirrorResponse(serialized) };
        }
        return null;
      },
    });

    registerDbPluginWorkerManager(harness.db, manager);
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: (err) => {
        errors.push(err);
      },
    });
    try {
      const mirror = startMcpClientMirrorSync(harness.db, coordinator, ORIGIN);
      await mirror.worker.ready;

      // (a) Legacy mirror publication succeeds immediately.
      expect(harness.getMirrorRow()?.receipt?.instanceId).toBe(LEGACY_CONFIG.instanceId);
      expect(harness.getMirrorRow()?.dotDeviceCutover?.instanceId).toBe(LEGACY_CONFIG.instanceId);
      expect(pluginMirrorCalls).toEqual([]);

      // (b) Recovery retry deadline is STILL retained.
      const retryDeadline = coordinator.nextWakeAt();
      expect(retryDeadline).not.toBeNull();
      expect(retryDeadline!).toBeGreaterThanOrEqual(Date.now() + 15_000);

      // (c) Plugin recovers without restart/config-apply; retry wakes mirror sync and re-publishes cleanly under plugin instanceId.
      failIdentityProbe = false;
      await vi.advanceTimersByTimeAsync(retryDeadline! - Date.now());
      await vi.advanceTimersByTimeAsync(1);

      const recoveredRow = harness.getMirrorRow();
      expect(recoveredRow?.receipt?.instanceId).toBe("inst-plugin-mirror-recovered");
      expect(recoveredRow?.receipt?.revision).toBe(recoveredRow?.revision);
      expect(recoveredRow?.dotDeviceCutover?.instanceId).toBe("inst-plugin-mirror-recovered");
      expect(mirror.getInstanceId()).toBe("inst-plugin-mirror-recovered");
      expect(pluginMirrorCalls.filter((req) => req.operation === "complete")).toHaveLength(1);
      expect(coordinator.nextWakeAt()).toBeNull();
      expect(errors).toEqual([]);

      // (d) readIdleMcpClientMirror passes with the recovered plugin's instanceId.
      const idleMirror = await readIdleMcpClientMirror(harness.db, {
        budget: { beforeRead: async () => {}, check: () => {} },
        enabled: true,
        origin: ORIGIN,
        instanceId: mirror.getInstanceId(),
        managedStackId: STACK_ID,
        dotEnabled: true,
      });
      expect(idleMirror.blocked).toBe(false);

      // Quiet after recovery.
      const queriesAfterRecovery = harness.getQueryCount();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(harness.getQueryCount()).toBe(queriesAfterRecovery);
      expect(coordinator.nextWakeAt()).toBeNull();
    } finally {
      await coordinator.stop();
      unregisterDbPluginWorkerManager(harness.db);
    }
  });

  it("does not schedule recovery retries when a running preferred plugin is genuinely unconfigured (configured: false)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    stubManagedEnv();

    const harness = createHarness();
    const { manager } = createWorkerManager({
      supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror", "syncMcpRevocationIndex"],
      callImpl: async (_pluginId, method) => {
        if (method === "getMcpBrokerIdentity") {
          return { configured: false };
        }
        throw new Error(`Unexpected method ${method}`);
      },
    });

    registerDbPluginWorkerManager(harness.db, manager);
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: (err) => {
        throw err;
      },
    });
    try {
      const mirror = startMcpClientMirrorSync(harness.db, coordinator, ORIGIN);
      const revocation = startMcpRevocationIndexSync(harness.db, coordinator);
      await Promise.all([mirror.worker.ready, revocation.ready]);

      expect(harness.getMirrorRow()?.receipt?.instanceId).toBe(LEGACY_CONFIG.instanceId);
      expect(harness.grantRows[0]!.revocationIndexReceipt?.keyId).toBe(
        deriveRevocationKeyId(LEGACY_CONFIG.instanceId),
      );
      // Genuinely unconfigured preferred plugin must settle completely idle (no retry loop).
      expect(coordinator.nextWakeAt()).toBeNull();

      const queriesAfterSettle = harness.getQueryCount();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(harness.getQueryCount()).toBe(queriesAfterSettle);
      expect(coordinator.nextWakeAt()).toBeNull();
    } finally {
      await coordinator.stop();
      unregisterDbPluginWorkerManager(harness.db);
    }
  });
});
