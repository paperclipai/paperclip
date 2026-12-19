import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  decisions,
  heartbeatRuns,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { cacheInvalidationBus } from "../services/cache-invalidation-bus.js";
import {
  getDecisionPresenceCacheToken,
  hasAnyDecisionRow,
  invalidateDecisionPresenceCache,
  isCompanyOpenDecisionsKnownEmpty,
  markCompanyOpenDecisionsEmpty,
} from "../services/decision-presence-cache.js";
import { decisionContinuationService } from "../services/decision-continuations.js";
import { decisionEffectRecoveryService } from "../services/decision-effect-recovery.js";
import { decisionExpiryService } from "../services/decision-expiry.js";
import { decisionTargetService } from "../services/decision-targets.js";
import { secretService } from "../services/secrets.js";
import {
  invalidateToolAccessReadCache,
  readCachedCompanyToolApplications,
  readCachedToolApplicationById,
  readCachedToolApplicationsByIds,
  readCachedToolConnectionPoliciesByIds,
  readCachedToolConnectionPolicyById,
} from "../services/tool-access-read-cache.js";
import {
  createToolAccessDecisionCache,
  toolAccessPolicyService,
} from "../services/tool-access-policy.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("tool_applications, tool_connections, decisions, and secrets.getByName caches", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-loop2-scan-caches-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterEach(() => {
    vi.restoreAllMocks();
    invalidateToolAccessReadCache();
    invalidateDecisionPresenceCache();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Scan Cache Co ${companyId.slice(0, 8)}`,
      issuePrefix: `S${companyId.replaceAll("-", "").slice(0, 7).toUpperCase()}`,
    });
    return companyId;
  }

  async function seedAppAndConnection(companyId: string) {
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `app-${applicationId.slice(0, 8)}`,
      name: `App ${applicationId.slice(0, 8)}`,
      type: "mcp_http",
      status: "active",
      metadata: {},
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: `Conn ${connectionId.slice(0, 8)}`,
      uid: `conn-${connectionId.slice(0, 8)}`,
      connectionKind: "managed",
      connectionPurpose: "tool",
      ownership: "customer",
      transport: "mcp_remote",
      authKind: "none",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      config: {},
      transportConfig: {},
    });
    return { applicationId, connectionId };
  }

  it("caches tool_applications and tool_connections policy reads, ignores health-only writes, and invalidates on mutations & peer events", async () => {
    const companyId = await seedCompany();
    const { applicationId, connectionId } = await seedAppAndConnection(companyId);

    // Warm caches via prefetchForListing + company listing.
    const selectSpy = vi.spyOn(db, "select");
    const policySvc = toolAccessPolicyService(db);

    await policySvc.prefetchForListing(
      { companyId, connectionIds: [connectionId] },
      createToolAccessDecisionCache(),
    );
    const afterFirstPrefetch = selectSpy.mock.calls.length;
    expect(afterFirstPrefetch).toBeGreaterThanOrEqual(2);

    // 25 subsequent prefetches with fresh per-call caches should hit the cross-call cache with 0 DB selects.
    selectSpy.mockClear();
    for (let i = 0; i < 25; i += 1) {
      await policySvc.prefetchForListing(
        { companyId, connectionIds: [connectionId] },
        createToolAccessDecisionCache(),
      );
      const app = await readCachedToolApplicationById(db, applicationId);
      expect(app?.status).toBe("active");
      const conn = await readCachedToolConnectionPolicyById(db, connectionId);
      expect(conn?.enabled).toBe(true);
    }
    expect(selectSpy.mock.calls.length).toBe(0);

    // Company applications listing warms once, then serves from cache.
    const list1 = await readCachedCompanyToolApplications(db, companyId);
    expect(list1).toHaveLength(1);
    expect(selectSpy.mock.calls.length).toBe(1);
    const list2 = await readCachedCompanyToolApplications(db, companyId);
    expect(list2).toHaveLength(1);
    expect(selectSpy.mock.calls.length).toBe(1);

    // Health-only update on tool_connections MUST NOT invalidate the policy summary cache.
    await db
      .update(toolConnections)
      .set({ healthStatus: "ok", healthCheckedAt: new Date(), healthMessage: "healthy", updatedAt: new Date() })
      .where(eq(toolConnections.id, connectionId));
    selectSpy.mockClear();
    const connAfterHealth = await readCachedToolConnectionPolicyById(db, connectionId);
    expect(connAfterHealth?.enabled).toBe(true);
    expect(selectSpy.mock.calls.length).toBe(0);

    // Policy-relevant update on tool_connections invalidates immediately (0ms).
    await db
      .update(toolConnections)
      .set({ enabled: false, status: "disabled", updatedAt: new Date() })
      .where(eq(toolConnections.id, connectionId));
    const connAfterDisable = await readCachedToolConnectionPolicyById(db, connectionId);
    expect(connAfterDisable?.enabled).toBe(false);
    expect(connAfterDisable?.status).toBe("disabled");
    expect(selectSpy.mock.calls.length).toBe(1);

    // Mutation on tool_applications invalidates both byId and byCompany immediately (0ms).
    await db
      .update(toolApplications)
      .set({ status: "disabled", updatedAt: new Date() })
      .where(eq(toolApplications.id, applicationId));
    selectSpy.mockClear();
    const appAfterDisable = await readCachedToolApplicationById(db, applicationId);
    expect(appAfterDisable?.status).toBe("disabled");
    expect(selectSpy.mock.calls.length).toBe(1);
    const companyAppsAfterDisable = await readCachedCompanyToolApplications(db, companyId);
    expect(companyAppsAfterDisable[0]?.status).toBe("disabled");

    // Batch lookup serves cached entries with 0 DB selects.
    selectSpy.mockClear();
    const batchApps = await readCachedToolApplicationsByIds(db, [applicationId]);
    const batchConns = await readCachedToolConnectionPoliciesByIds(db, [connectionId]);
    expect(batchApps.get(applicationId)?.status).toBe("disabled");
    expect(batchConns.get(connectionId)?.enabled).toBe(false);
    expect(selectSpy.mock.calls.length).toBe(0);

    // Peer invalidation forces a fresh DB read.
    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: `peer-${randomUUID()}`,
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "tool_applications",
    });
    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: `peer-${randomUUID()}`,
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "tool_connections",
    });
    selectSpy.mockClear();
    await readCachedToolApplicationById(db, applicationId);
    await readCachedToolConnectionPolicyById(db, connectionId);
    expect(selectSpy.mock.calls.length).toBe(2);

    // Inside a transaction, reads fail closed and observe uncommitted writes.
    await db.transaction(async (tx) => {
      await tx
        .update(toolApplications)
        .set({ status: "active" })
        .where(eq(toolApplications.id, applicationId));
      const txRow = await readCachedToolApplicationById(tx, applicationId);
      expect(txRow?.status).toBe("active");
    });
  });

  it("short-circuits empty decisions table scans across workers and readers and invalidates immediately on writes", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Decision Worker",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      status: "idle",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Decision Origin Issue",
      status: "todo",
      priority: "medium",
      issueNumber: 1,
      identifier: `S-1`,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "succeeded",
    });

    const expiry = decisionExpiryService(db, async () => {});
    const recovery = decisionEffectRecoveryService(db, async () => false);
    const continuations = decisionContinuationService(db, async () => {});
    const targets = decisionTargetService(db, expiry.expire);

    // First call probes `decisions` once; all subsequent worker & reader checks issue 0 queries.
    const selectSpy = vi.spyOn(db, "select");
    expect(await hasAnyDecisionRow(db)).toBe(false);
    expect(selectSpy.mock.calls.length).toBe(1);

    selectSpy.mockClear();
    for (let i = 0; i < 20; i += 1) {
      expect(await hasAnyDecisionRow(db)).toBe(false);
      expect(await expiry.due(new Date(), 50)).toEqual([]);
      expect(await expiry.next()).toBeNull();
      expect(await recovery.sweep(new Date(), 50)).toEqual({ resumed: 0 });
      expect(await recovery.next()).toBeNull();
      expect(await continuations.sweep(50)).toEqual({ retry: false });
      targets.changed(new Set([`issue:${issueId}`]));
      expect(await targets.sweep(new Date())).toEqual({ expired: 0 });
      expect(isCompanyOpenDecisionsKnownEmpty(db, companyId)).toBe(true);
    }
    expect(selectSpy.mock.calls.length).toBe(0);

    // Inside a transaction, presence checks fail closed (return true).
    await db.transaction(async (tx) => {
      expect(await hasAnyDecisionRow(tx)).toBe(true);
    });

    // Inserting a decision immediately invalidates the empty-table & company-open caches (0ms).
    const decisionId = randomUUID();
    const expiresAt = new Date(Date.now() + 3_600_000);
    await db.insert(decisions).values({
      id: decisionId,
      companyId,
      originAgentId: agentId,
      originIssueId: issueId,
      originRunId: runId,
      title: "Approve deploy?",
      body: "Ready to ship",
      options: [{ id: "yes", label: "Yes", effects: [] }],
      status: "open",
      expiresAt,
      signedSpec: "sig",
      targetSnapshots: {},
      continuationPolicy: "none",
      metadata: {},
    });

    expect(isCompanyOpenDecisionsKnownEmpty(db, companyId)).toBe(false);
    expect(await hasAnyDecisionRow(db)).toBe(true);
    expect(await expiry.next()).toBe(expiresAt.getTime());

    // Company open empty-marker ignores stale tokens after invalidation.
    const token = getDecisionPresenceCacheToken(db);
    invalidateDecisionPresenceCache(db, companyId);
    markCompanyOpenDecisionsEmpty(db, companyId, token);
    expect(isCompanyOpenDecisionsKnownEmpty(db, companyId)).toBe(false);

    // Peer invalidation clears cached flags.
    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: `peer-${randomUUID()}`,
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "decisions",
    });
    selectSpy.mockClear();
    expect(await hasAnyDecisionRow(db)).toBe(true);
    expect(selectSpy.mock.calls.length).toBe(1);
  });

  it("caches secrets.getByName hits and misses and invalidates immediately on writes and peer events", async () => {
    const companyId = await seedCompany();
    const secrets = secretService(db);

    const selectSpy = vi.spyOn(db, "select");
    // Missing secret: 1 DB select, then 0 selects on repeated calls.
    expect(await secrets.getByName(companyId, "GITHUB_TOKEN")).toBeNull();
    expect(selectSpy.mock.calls.length).toBe(1);

    selectSpy.mockClear();
    for (let i = 0; i < 20; i += 1) {
      expect(await secrets.getByName(companyId, "GITHUB_TOKEN")).toBeNull();
    }
    expect(selectSpy.mock.calls.length).toBe(0);

    // Creating the secret immediately invalidates the negative cache entry (0ms).
    const created = await secrets.create(companyId, {
      name: "GITHUB_TOKEN",
      value: "ghp_test_secret_value_12345",
      provider: "local_encrypted",
    });

    selectSpy.mockClear();
    const found1 = await secrets.getByName(companyId, "GITHUB_TOKEN");
    expect(found1?.id).toBe(created.id);
    expect(selectSpy.mock.calls.length).toBe(1);

    // Repeated positive lookups issue 0 DB selects.
    for (let i = 0; i < 20; i += 1) {
      const found = await secrets.getByName(companyId, "GITHUB_TOKEN");
      expect(found?.id).toBe(created.id);
    }
    expect(selectSpy.mock.calls.length).toBe(1);

    // Peer invalidation forces a fresh DB read.
    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: `peer-${randomUUID()}`,
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "company_secrets",
    });
    selectSpy.mockClear();
    const foundAfterPeer = await secrets.getByName(companyId, "GITHUB_TOKEN");
    expect(foundAfterPeer?.id).toBe(created.id);
    expect(selectSpy.mock.calls.length).toBe(1);

    // Transaction reads bypass the cache.
    await db.transaction(async (tx) => {
      const txSecrets = secretService(tx);
      const txRow = await txSecrets.getByName(companyId, "GITHUB_TOKEN");
      expect(txRow?.id).toBe(created.id);
    });
  });
});
