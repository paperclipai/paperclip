import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  mcpOauthGrants as oauthGrants,
  mcpOauthTokens as oauthTokens,
  pluginCompanySettings as pluginCompanySettingsTable,
  plugins as pluginsTable,
  type Db,
} from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import {
  registerDbPluginWorkerManager,
  unregisterDbPluginWorkerManager,
} from "./plugin-worker-registry.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { deriveLocalEncryptedInstanceSecret } from "../secrets/local-encrypted-provider.js";
import { startMcpRevocationIndexSync } from "./public-mcp/revocation-index-sync.js";
import { readIdleMcpWakeProof } from "./public-mcp/idle-wake-proof.js";
import {
  mcpRevocationAuthorityId,
  mcpRevocationKeyId,
  type McpRevocationIndexReceipt,
  type McpRevocationIndexRequest,
} from "./public-mcp/revocation-index-contract.js";
import type { CloudStackAuthConfig } from "./cloud-stack-jws.js";

const ORIGIN = "https://split.example.test";
const STACK_ID = "11111111-1111-4111-8111-111111111111";
const CLAIM_ID = "22222222-2222-4222-8222-222222222222";
const MANAGED_CATALOG_KEY = "cloud-mcp-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-mcp-broker";

const runtimeState = vi.hoisted(() => ({
  identity: {
    stackId: "11111111-1111-4111-8111-111111111111",
    claimId: "22222222-2222-4222-8222-222222222222",
    canonicalOrigin: "https://split.example.test",
  } as { stackId: string; claimId: string; canonicalOrigin: string } | null,
  envConfig: null as CloudStackAuthConfig | null,
  fallbackSyncRevocation: vi.fn(),
}));

vi.mock("./cloud-runtime-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cloud-runtime-identity.js")>();
  return {
    ...actual,
    getCloudRuntimeIdentity: () => runtimeState.identity,
  };
});

vi.mock("./cloud-stack-jws.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cloud-stack-jws.js")>();
  return {
    ...actual,
    cloudStackAuthConfigFromEnv: () => runtimeState.envConfig,
    createCloudStackJwsClient: () => ({
      syncMcpRevocationIndex: runtimeState.fallbackSyncRevocation,
    }),
  };
});

interface MockGrantRow {
  id: string;
  companyId: string;
  userId: string;
  clientId: string;
  purpose: string;
  scopes: string[];
  resource: string;
  revokedAt: Date | null;
  revocationRevision: number;
  revocationIndexReceipt: McpRevocationIndexReceipt | null;
}

interface MockTokenRow {
  id: string;
  grantId: string;
  tokenHash: string;
  kind: "access" | "refresh";
  expiresAt: Date | null;
  usedAt: Date | null;
  revocationRevision: number;
}

function makeGrantId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function makeReceipt(grantId: string, keyId: string, revision: number): McpRevocationIndexReceipt {
  const authorityId = mcpRevocationAuthorityId(grantId, keyId);
  return {
    version: 1,
    authorityId,
    keyId,
    revision,
    generation: createHash("sha256").update(`${authorityId}:${revision}`).digest("hex"),
  };
}

function deriveKeyId(instanceId: string): string {
  return mcpRevocationKeyId(deriveLocalEncryptedInstanceSecret(`mcp-revocation-index:v1:${instanceId}`));
}

function completeRevocation(request: McpRevocationIndexRequest) {
  if (request.operation === "complete" || request.operation === "begin") {
    return {
      complete: true as const,
      receipt: {
        version: 1 as const,
        authorityId: request.authorityId,
        keyId: request.keyId,
        revision: request.revision,
        generation: createHash("sha256").update(`${request.authorityId}:${request.revision}`).digest("hex"),
      },
    };
  }
  return { complete: false as const, baseRevision: -1 };
}

async function writeManagedDistributionPlugin(root: string, key: string, pluginKey: string) {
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

function stubManagedEnv(root: string, options: { enabledCompanies?: string[] } = {}) {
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

function extractCursorAfterId(condition: unknown): string | null {
  if (!condition) return null;
  const query = new PgDialect().sqlToQuery(condition as Parameters<PgDialect["sqlToQuery"]>[0]);
  const match = query.sql.match(/"mcp_oauth_grants"\."id"\s*>\s*\$(\d+)/);
  if (!match) return null;
  const paramIndex = Number(match[1]) - 1;
  const value = query.params[paramIndex];
  return typeof value === "string" ? value : null;
}

function extractEqGrantId(condition: unknown): string | null {
  if (!condition) return null;
  const query = new PgDialect().sqlToQuery(condition as Parameters<PgDialect["sqlToQuery"]>[0]);
  const match = query.sql.match(/"mcp_oauth_grants"\."id"\s*=\s*\$(\d+)/);
  if (!match) return null;
  const paramIndex = Number(match[1]) - 1;
  const value = query.params[paramIndex];
  return typeof value === "string" ? value : null;
}

function createPaginatedHarness(
  initialGrants: MockGrantRow[],
  initialTokens: MockTokenRow[] = [],
  initialCompanySettings: Array<{ pluginId: string; companyId: string; enabled: boolean }> = [],
) {
  let xid = 0;
  let queryCount = 0;
  let pluginQueryCount = 0;
  const grantRows = initialGrants.map((g) => structuredClone(g));
  const tokenRows = initialTokens.map((t) => structuredClone(t));
  const companySettingsRows = initialCompanySettings.map((s) => ({ ...s }));

  const buildSelect = () => () => ({
    from: (table: unknown) => {
      if (table === pluginsTable) {
        return {
          where: () => ({
            orderBy: async () => {
              queryCount++;
              pluginQueryCount++;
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
      if (table === pluginCompanySettingsTable) {
        return {
          where: async () => {
            queryCount++;
            return companySettingsRows.filter((row) => row.enabled === false);
          },
        };
      }
      if (table === oauthGrants) {
        const makeGrantQuery = () => ({
          innerJoin: () => makeGrantQuery(),
          leftJoin: () => makeGrantQuery(),
          where: (condition: unknown) => ({
            limit: async (limitCount: number) => {
              queryCount++;
              const active = grantRows
                .filter((row) => row.revokedAt === null)
                .sort((a, b) => a.id.localeCompare(b.id));
              return active.slice(0, limitCount).map((row) => ({ id: row.id }));
            },
            orderBy: () => ({
              limit: async (limitCount: number) => {
                queryCount++;
                const afterId = extractCursorAfterId(condition);
                const active = grantRows
                  .filter((row) => row.revokedAt === null && (afterId === null || row.id > afterId))
                  .sort((a, b) => a.id.localeCompare(b.id));
                return active.slice(0, limitCount).map((grant) => ({
                  grant: structuredClone(grant),
                  dotBindingId: null,
                  dotProvider: null,
                  dotStatus: null,
                  dotGeneration: null,
                  dotPairingHash: null,
                  dotChallengeHash: null,
                  agentStatus: null,
                  membershipRole: "owner",
                }));
              },
            }),
          }),
        });
        return makeGrantQuery();
      }
      if (table === oauthTokens) {
        const makeTokenQuery = () => ({
          innerJoin: () => makeTokenQuery(),
          leftJoin: () => makeTokenQuery(),
          where: () => ({
            orderBy: () => ({
              limit: async (limitCount: number) => {
                queryCount++;
                const grantById = new Map(grantRows.map((g) => [g.id, g]));
                return tokenRows
                  .slice(0, limitCount)
                  .map((token) => {
                    const grant = grantById.get(token.grantId);
                    if (!grant) return null;
                    return {
                      id: token.id,
                      grantId: grant.id,
                      companyId: grant.companyId,
                      clientId: grant.clientId,
                      resource: grant.resource,
                      purpose: grant.purpose,
                      scopes: [...grant.scopes],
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
                      membershipRole: "owner",
                      revision: token.revocationRevision,
                    };
                  })
                  .filter((row): row is NonNullable<typeof row> => row !== null);
              },
            }),
          }),
        });
        return makeTokenQuery();
      }
      return { where: () => ({ limit: async () => [] }) };
    },
  });

  const db: Record<string, unknown> = {
    execute: async () => [{ xid: String(++xid) }],
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({ ...db }),
    select: buildSelect(),
    update: (table: unknown) => ({
      set: (values: { revocationIndexReceipt?: McpRevocationIndexReceipt | null }) => ({
        where: async (condition: unknown) => {
          queryCount++;
          if (table === oauthGrants && "revocationIndexReceipt" in values) {
            const grantId = extractEqGrantId(condition);
            const target = grantId
              ? grantRows.find((row) => row.id === grantId)
              : undefined;
            if (target) {
              target.revocationIndexReceipt = values.revocationIndexReceipt ?? null;
            }
          }
          return [];
        },
      }),
    }),
  };

  installDatabaseWorkSignals(
    db as unknown as {
      transaction: (...args: unknown[]) => Promise<unknown>;
      execute: (...args: unknown[]) => Promise<unknown>;
    },
  );

  return {
    db: db as unknown as Db,
    createTx: () => ({ select: buildSelect() }) as unknown as Pick<Db, "select">,
    grantRows,
    getQueryCount: () => queryCount,
    getPluginQueryCount: () => pluginQueryCount,
    resetPluginQueryCount: () => {
      pluginQueryCount = 0;
    },
  };
}

function createMockWorkerManager(
  callImpl: (pluginId: string, method: string, params: unknown) => Promise<unknown>,
) {
  const processToken = Symbol("broker-proc");
  const manager = {
    isRunning: (pluginId: string) => pluginId === "plugin-managed",
    getWorker: (pluginId: string) =>
      pluginId === "plugin-managed"
        ? {
            pluginId,
            processToken,
            supportedMethods: ["getMcpBrokerIdentity", "syncMcpRevocationIndex"],
            manifest: { id: MANAGED_PLUGIN_KEY, capabilities: ["mcp.broker.provide"] },
          }
        : undefined,
    listRunningWorkers: () => [{ pluginId: "plugin-managed" }],
    call: vi.fn(callImpl),
    onWorkerReady: () => () => {},
    onConfigApplied: () => () => {},
  } as unknown as PluginWorkerManager;
  return { manager };
}

describe("MCP broker revocation sync pagination, company isolation, and split-routing sleep proof", () => {
  let root: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    root = await mkdtemp(path.join(tmpdir(), "mcp-broker-revocation-split-"));
    await writeManagedDistributionPlugin(root, MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
    runtimeState.identity = {
      stackId: STACK_ID,
      claimId: CLAIM_ID,
      canonicalOrigin: ORIGIN,
    };
    runtimeState.envConfig = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("advances bounded cursor past current grants exceeding the per-pass scan cap, catches earlier mutations via wraparound, and settles idle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    stubManagedEnv(root);

    const companyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const pluginKeyId = deriveKeyId("inst-plugin-paginated");

    // 6 grants total with pageSize=2, maxPagesPerPass=2 (4 grants scanned per pass).
    // First 5 grants are already current; grant #6 sits past the per-pass scan cap.
    const initialGrants: MockGrantRow[] = Array.from({ length: 6 }, (_, index) => {
      const id = makeGrantId(index + 1);
      return {
        id,
        companyId,
        userId: `operator-${index + 1}`,
        clientId: `client-${index + 1}`,
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: index < 5 ? makeReceipt(id, pluginKeyId, 0) : null,
      };
    });

    const harness = createPaginatedHarness(initialGrants);
    const publishedAuthorityIds: string[] = [];
    let mutateGrant1OnTailPublish = true;

    const { manager } = createMockWorkerManager(async (_pluginId, method, params) => {
      if (method === "getMcpBrokerIdentity") {
        return { configured: true, instanceId: "inst-plugin-paginated", environment: "test" };
      }
      if (method === "syncMcpRevocationIndex") {
        const req = JSON.parse((params as { serialized: string }).serialized) as McpRevocationIndexRequest;
        publishedAuthorityIds.push(`${req.authorityId}@${req.revision}`);
        // Simulate a mutation arriving to grant #1 (earlier than cursor!) while publishing grant #6.
        if (mutateGrant1OnTailPublish && req.authorityId === mcpRevocationAuthorityId(makeGrantId(6), pluginKeyId)) {
          mutateGrant1OnTailPublish = false;
          harness.grantRows[0]!.revocationRevision = 1;
          await harness.db.transaction(async (tx) => {
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpRevocationIndex, makeGrantId(1));
          });
        }
        return { mcpRevocationIndex: completeRevocation(req) };
      }
      return null;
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
      const worker = startMcpRevocationIndexSync(harness.db, coordinator, {
        pageSize: 2,
        maxPagesPerPass: 2,
      });
      await worker.ready;
      await vi.advanceTimersByTimeAsync(1_000);

      // Grant #6 past the per-pass scan cap published AND grant #1's mid-sweep mutation also published.
      expect(harness.grantRows[5]!.revocationIndexReceipt?.revision).toBe(0);
      expect(harness.grantRows[5]!.revocationIndexReceipt?.keyId).toBe(pluginKeyId);
      expect(harness.grantRows[0]!.revocationIndexReceipt?.revision).toBe(1);
      expect(publishedAuthorityIds).toEqual([
        `${mcpRevocationAuthorityId(makeGrantId(6), pluginKeyId)}@0`,
        `${mcpRevocationAuthorityId(makeGrantId(1), pluginKeyId)}@1`,
      ]);

      // Once all grants are clean, the worker settles completely idle with zero further queries.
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

  it("isolates transient per-company broker identity probe failures so healthy companies publish immediately while failed company retries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    stubManagedEnv(root);

    const companyA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const companyB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    // Company A has two grants earlier in ID order (one already published, one pending).
    // Company B has a pending grant later in ID order.
    const companyAKeyId = deriveKeyId("inst-plugin-a");
    const initialGrants: MockGrantRow[] = [
      {
        id: makeGrantId(1),
        companyId: companyA,
        userId: "operator-a1",
        clientId: "client-a1",
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: makeReceipt(makeGrantId(1), companyAKeyId, 0),
      },
      {
        id: makeGrantId(2),
        companyId: companyA,
        userId: "operator-a2",
        clientId: "client-a2",
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: null,
      },
      {
        id: makeGrantId(3),
        companyId: companyB,
        userId: "operator-b1",
        clientId: "client-b1",
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: null,
      },
    ];

    const harness = createPaginatedHarness(initialGrants);
    let companyAFailing = true;
    let companyAProbeCount = 0;
    const publishedCompanies: string[] = [];

    const { manager } = createMockWorkerManager(async (_pluginId, method, params) => {
      if (method === "getMcpBrokerIdentity") {
        const requestedCompanyId = (params as { companyId?: string })?.companyId;
        if (requestedCompanyId === companyA) {
          companyAProbeCount++;
          if (companyAFailing) {
            throw new Error("transient identity probe timeout for company A");
          }
          return { configured: true, instanceId: "inst-plugin-a", environment: "test" };
        }
        return { configured: true, instanceId: "inst-plugin-b", environment: "test" };
      }
      if (method === "syncMcpRevocationIndex") {
        const req = JSON.parse((params as { serialized: string }).serialized) as McpRevocationIndexRequest;
        publishedCompanies.push(req.companyId);
        return { mcpRevocationIndex: completeRevocation(req) };
      }
      return null;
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

      // Company A failed once (memoized across both of its grants) and did NOT block Company B.
      expect(companyAProbeCount).toBe(1);
      expect(publishedCompanies).toEqual([companyB]);
      expect(harness.grantRows[2]!.revocationIndexReceipt?.revision).toBe(0);
      expect(harness.grantRows[1]!.revocationIndexReceipt).toBeNull();

      // Retry deadline is scheduled for Company A.
      const scheduledRetry = coordinator.nextWakeAt();
      expect(scheduledRetry).not.toBeNull();
      expect(scheduledRetry!).toBeGreaterThan(0);

      // A new grant for Company B arrives while Company A is still in backoff:
      // Company B publishes immediately without re-probing Company A.
      harness.grantRows.push({
        id: makeGrantId(4),
        companyId: companyB,
        userId: "operator-b2",
        clientId: "client-b2",
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: null,
      });
      await harness.db.transaction(async (tx) => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpRevocationIndex, makeGrantId(4));
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(companyAProbeCount).toBe(1);
      expect(publishedCompanies).toEqual([companyB, companyB]);
      expect(harness.grantRows[3]!.revocationIndexReceipt?.revision).toBe(0);

      // Company A recovers before its retry fires; once the retry fires, grant A2 publishes and worker settles idle.
      // Total probes: 1 initial failed probe + 1 recovery probe + 1 post-publish live identity fence check.
      companyAFailing = false;
      await vi.advanceTimersByTimeAsync(scheduledRetry! - Date.now());
      expect(companyAProbeCount).toBe(3);
      expect(harness.grantRows[1]!.revocationIndexReceipt?.revision).toBe(0);
      expect(harness.grantRows[1]!.revocationIndexReceipt?.keyId).toBe(companyAKeyId);
      expect(coordinator.nextWakeAt()).toBeNull();

      const queriesAfterRecovery = harness.getQueryCount();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(harness.getQueryCount()).toBe(queriesAfterRecovery);
    } finally {
      await coordinator.stop();
      unregisterDbPluginWorkerManager(harness.db);
    }
  });

  it("allows split-routed plugin and legacy revocation receipts in readIdleMcpWakeProof without input.key while rejecting stale or mismatched company keys", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);

    const companyA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const companyB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    stubManagedEnv(root, { enabledCompanies: [companyA] });

    runtimeState.envConfig = {
      baseUrl: "https://legacy-broker.example.test",
      instanceId: "inst-legacy",
      environment: "test",
      signPrivateKey: "k1",
      sealPrivateKey: "k2",
    };

    const grantAId = makeGrantId(10);
    const grantBId = makeGrantId(20);
    const initialGrants: MockGrantRow[] = [
      {
        id: grantAId,
        companyId: companyA,
        userId: "operator-a",
        clientId: "client-a",
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: null,
      },
      {
        id: grantBId,
        companyId: companyB,
        userId: "operator-b",
        clientId: "client-b",
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: null,
      },
    ];
    const initialTokens: MockTokenRow[] = [
      {
        id: "token-a",
        grantId: grantAId,
        tokenHash: "a".repeat(64),
        kind: "access",
        expiresAt: new Date(2_000_000),
        usedAt: null,
        revocationRevision: 0,
      },
      {
        id: "token-b",
        grantId: grantBId,
        tokenHash: "b".repeat(64),
        kind: "access",
        expiresAt: new Date(2_000_000),
        usedAt: null,
        revocationRevision: 0,
      },
    ];

    const harness = createPaginatedHarness(initialGrants, initialTokens);
    let pluginInstanceId = "inst-plugin";
    let failPluginProbe = false;

    const { manager } = createMockWorkerManager(async (_pluginId, method, params) => {
      if (method === "getMcpBrokerIdentity") {
        if (failPluginProbe) throw new Error("plugin probe failed");
        return { configured: true, instanceId: pluginInstanceId, environment: "test" };
      }
      if (method === "syncMcpRevocationIndex") {
        const req = JSON.parse((params as { serialized: string }).serialized) as McpRevocationIndexRequest;
        return { mcpRevocationIndex: completeRevocation(req) };
      }
      return null;
    });

    runtimeState.fallbackSyncRevocation.mockImplementation(async ({ serialized }: { serialized: string }) =>
      completeRevocation(JSON.parse(serialized) as McpRevocationIndexRequest),
    );

    registerDbPluginWorkerManager(harness.db, manager);
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: (err) => {
        throw err;
      },
    });
    try {
      // Do NOT override input.key: plugin derives from inst-plugin, legacy derives from inst-legacy.
      const worker = startMcpRevocationIndexSync(harness.db, coordinator);
      await worker.ready;
      expect(coordinator.nextWakeAt()).toBeNull();

      const receiptA = harness.grantRows[0]!.revocationIndexReceipt;
      const receiptB = harness.grantRows[1]!.revocationIndexReceipt;
      expect(receiptA).not.toBeNull();
      expect(receiptB).not.toBeNull();
      expect(receiptA!.keyId).toBe(deriveKeyId("inst-plugin"));
      expect(receiptB!.keyId).toBe(deriveKeyId("inst-legacy"));
      expect(receiptA!.keyId).not.toBe(receiptB!.keyId);

      // Call readIdleMcpWakeProof using a separate transaction handle (tx !== db) + brokerOwner: db,
      // matching how readIdleMcpSleepProof invokes it in production.
      harness.resetPluginQueryCount();
      const budget = { beforeRead: vi.fn(async () => {}), check: vi.fn() };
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
        now: 1_000_000,
        budget,
      });

      expect(proof.grantIds).toEqual([grantAId, grantBId]);
      expect(proof.admission.revocationAuthorities).toHaveLength(2);
      // Mock-harness verification: readIdleMcpWakeProof reads the plugins table once for the pass
      // (real Postgres statement/wait metering is enforced in mcp-broker-query-budget.test.ts).
      expect(harness.getPluginQueryCount()).toBe(1);

      // A stale / mismatched keyId within Company A must still fail readIdleMcpWakeProof.
      const staleKeyId = deriveKeyId("inst-stale");
      harness.grantRows[0]!.revocationIndexReceipt = makeReceipt(grantAId, staleKeyId, 0);
      await expect(
        readIdleMcpWakeProof(harness.createTx(), {
          brokerOwner: harness.db,
          stackId: STACK_ID,
          ownerId: "33333333-3333-4333-8333-333333333333",
          capabilityGeneration: "a".repeat(64),
          challenge: "c".repeat(64),
          personalResource: `${ORIGIN}/mcp/paperclip`,
          dotResource: `${ORIGIN}/mcp/runner`,
          personalEnabled: true,
          dotEnabled: false,
          now: 1_000_000,
          budget,
        }),
      ).rejects.toThrow("MCP revocation key rotation is incomplete");

      // Restoring Company A's receipt, then adding a second grant in Company A with a different keyId must also fail.
      harness.grantRows[0]!.revocationIndexReceipt = receiptA;
      harness.grantRows.push({
        id: makeGrantId(11),
        companyId: companyA,
        userId: "operator-a2",
        clientId: "client-a2",
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: makeReceipt(makeGrantId(11), staleKeyId, 0),
      });
      await expect(
        readIdleMcpWakeProof(harness.createTx(), {
          brokerOwner: harness.db,
          stackId: STACK_ID,
          ownerId: "33333333-3333-4333-8333-333333333333",
          capabilityGeneration: "a".repeat(64),
          challenge: "c".repeat(64),
          personalResource: `${ORIGIN}/mcp/paperclip`,
          dotResource: `${ORIGIN}/mcp/runner`,
          personalEnabled: true,
          dotEnabled: false,
          now: 1_000_000,
          budget,
        }),
      ).rejects.toThrow("MCP revocation key rotation is incomplete");

      // Transient probe failure for Company A's plugin after cache TTL expiry must fail closed.
      harness.grantRows.pop();
      failPluginProbe = true;
      vi.advanceTimersByTime(65_000);
      await expect(
        readIdleMcpWakeProof(harness.createTx(), {
          brokerOwner: harness.db,
          stackId: STACK_ID,
          ownerId: "33333333-3333-4333-8333-333333333333",
          capabilityGeneration: "a".repeat(64),
          challenge: "c".repeat(64),
          personalResource: `${ORIGIN}/mcp/paperclip`,
          dotResource: `${ORIGIN}/mcp/runner`,
          personalEnabled: true,
          dotEnabled: false,
          now: 1_065_000,
          budget,
        }),
      ).rejects.toThrow("MCP revocation key rotation is incomplete");

      // If Company A's plugin rotates to a new instanceId while receipt still holds inst-plugin, must fail closed.
      failPluginProbe = false;
      pluginInstanceId = "inst-plugin-v2";
      vi.advanceTimersByTime(20_000);
      await expect(
        readIdleMcpWakeProof(harness.createTx(), {
          brokerOwner: harness.db,
          stackId: STACK_ID,
          ownerId: "33333333-3333-4333-8333-333333333333",
          capabilityGeneration: "a".repeat(64),
          challenge: "c".repeat(64),
          personalResource: `${ORIGIN}/mcp/paperclip`,
          dotResource: `${ORIGIN}/mcp/runner`,
          personalEnabled: true,
          dotEnabled: false,
          now: 1_085_000,
          budget,
        }),
      ).rejects.toThrow("MCP revocation key rotation is incomplete");
    } finally {
      await coordinator.stop();
      unregisterDbPluginWorkerManager(harness.db);
    }
  });

  it("excludes companies with pluginCompanySettings.enabled = false from plugin revocation sync (falling back to legacy when configured, deferring without key leaks when plugin-only)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const companyDisabled = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const companyEnabled = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const grantDisabledId = makeGrantId(301);
    const grantEnabledId = makeGrantId(302);
    const makeGrants = (): MockGrantRow[] => [
      {
        id: grantDisabledId,
        companyId: companyDisabled,
        userId: "user-disabled",
        clientId: "client-disabled",
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: null,
      },
      {
        id: grantEnabledId,
        companyId: companyEnabled,
        userId: "user-enabled",
        clientId: "client-enabled",
        purpose: "personal",
        scopes: ["paperclip:read"],
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: null,
      },
    ];

    stubManagedEnv(root, { enabledCompanies: [companyDisabled, companyEnabled] });

    // Case 1: Legacy fallback configured -> disabled company must NOT be excluded from SQL scan
    // and must publish via legacy while enabled company publishes via plugin; disabled company key
    // is never sent to the disabled plugin.
    const pluginPublished: McpRevocationIndexRequest[] = [];
    const legacyPublished: McpRevocationIndexRequest[] = [];
    const legacyHarness = createPaginatedHarness(makeGrants(), [], [
      { pluginId: "plugin-managed", companyId: companyDisabled, enabled: false },
      { pluginId: "plugin-managed", companyId: companyEnabled, enabled: true },
    ]);
    runtimeState.envConfig = {
      baseUrl: "https://legacy-broker.example.test",
      instanceId: "inst-legacy-fallback",
      environment: "test",
      signPrivateKey: "sign-k",
      sealPrivateKey: "seal-k",
    };
    runtimeState.fallbackSyncRevocation.mockImplementation(async ({ serialized }: { serialized: string }) => {
      const req = JSON.parse(serialized) as McpRevocationIndexRequest;
      legacyPublished.push(req);
      return completeRevocation(req);
    });
    const { manager } = createMockWorkerManager(async (_id, method, params) => {
      if (method === "getMcpBrokerIdentity") {
        return { configured: true, instanceId: "inst-plugin-active", environment: "test" };
      }
      if (method === "syncMcpRevocationIndex") {
        const req = JSON.parse((params as { serialized: string }).serialized) as McpRevocationIndexRequest;
        pluginPublished.push(req);
        return { mcpRevocationIndex: completeRevocation(req) };
      }
      return null;
    });

    registerDbPluginWorkerManager(legacyHarness.db, manager);
    const legacyCoord = createDeliveryWorkCoordinator({
      owner: legacyHarness.db,
      canRun: () => true,
      onError: (err) => {
        throw err;
      },
    });
    try {
      const worker = startMcpRevocationIndexSync(legacyHarness.db, legacyCoord);
      worker?.wake();
      await vi.advanceTimersByTimeAsync(50);

      expect(pluginPublished.map((r) => r.companyId)).toEqual([companyEnabled]);
      expect(legacyPublished.map((r) => r.companyId)).toEqual([companyDisabled]);
      expect(legacyHarness.grantRows[0]!.revocationIndexReceipt?.keyId).toBe(deriveKeyId("inst-legacy-fallback"));
      expect(legacyHarness.grantRows[1]!.revocationIndexReceipt?.keyId).toBe(deriveKeyId("inst-plugin-active"));
    } finally {
      await legacyCoord.stop();
      unregisterDbPluginWorkerManager(legacyHarness.db);
    }

    // Case 2: Plugin-only (no legacy configured) -> disabled company is deferred/skipped without
    // sending its revocation key to the disabled plugin, while enabled company still publishes.
    pluginPublished.length = 0;
    runtimeState.envConfig = null;
    const pluginOnlyHarness = createPaginatedHarness(makeGrants(), [], [
      { pluginId: "plugin-managed", companyId: companyDisabled, enabled: false },
    ]);
    registerDbPluginWorkerManager(pluginOnlyHarness.db, manager);
    const pluginOnlyCoord = createDeliveryWorkCoordinator({
      owner: pluginOnlyHarness.db,
      canRun: () => true,
      onError: (err) => {
        throw err;
      },
    });
    try {
      const worker = startMcpRevocationIndexSync(pluginOnlyHarness.db, pluginOnlyCoord);
      worker?.wake();
      await vi.advanceTimersByTimeAsync(50);

      expect(pluginPublished.map((r) => r.companyId)).toEqual([companyEnabled]);
      expect(pluginOnlyHarness.grantRows[0]!.revocationIndexReceipt).toBeNull();
      expect(pluginOnlyHarness.grantRows[1]!.revocationIndexReceipt?.keyId).toBe(deriveKeyId("inst-plugin-active"));
    } finally {
      await pluginOnlyCoord.stop();
      unregisterDbPluginWorkerManager(pluginOnlyHarness.db);
    }
  });
});
