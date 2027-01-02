import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  decisionTargetIssues,
  decisions,
  heartbeatRuns,
  issues,
  toolApplications,
  toolConnections,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { cacheInvalidationBus } from "../services/cache-invalidation-bus.js";
import { attentionService } from "../services/attention.js";
import { loadDecisionLane } from "../services/attention-decision-lane.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";
import { issueReadSqlCondition, type AuthorizationActor } from "../services/authorization.js";
import { captureClientQueries } from "./helpers/query-plan.js";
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
  readCachedToolProfileEntriesByProfileIds,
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

  it("caches empty decisions through attentionService.list (createStatementLimitedDb) and invalidates on insert", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Attention Decision Agent",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      status: "idle",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Attention Origin Issue",
      status: "todo",
      priority: "medium",
      issueNumber: 1,
      identifier: "A-1",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "succeeded",
    });

    const attention = attentionService(db);
    // First list call runs through createStatementLimitedDb and marks company open decisions empty.
    const first = await attention.list(companyId, {});
    expect(first.items.filter((item) => item.sourceKind === "decision")).toHaveLength(0);
    expect(isCompanyOpenDecisionsKnownEmpty(db, companyId)).toBe(true);

    // Second list call skips querying `decisions` entirely.
    const selectSpy = vi.spyOn(db, "select");
    const second = await attention.list(companyId, {});
    expect(second.items.filter((item) => item.sourceKind === "decision")).toHaveLength(0);
    // Verify none of the SQL queries in the second attention.list pass targeted `decisions`.
    const decisionSelects = selectSpy.mock.calls.filter((args) => {
      const fields = args[0] as Record<string, unknown> | undefined;
      return Boolean(fields && "originIssueId" in fields && "ruleKey" in fields);
    });
    expect(decisionSelects).toHaveLength(0);

    // Inserting an open decision immediately invalidates the cache so attention.list returns it.
    const decisionId = randomUUID();
    await db.insert(decisions).values({
      id: decisionId,
      companyId,
      originAgentId: agentId,
      originIssueId: issueId,
      originRunId: runId,
      title: "Approve release?",
      body: "Ready",
      options: [{ id: "yes", label: "Yes", effects: [] }],
      status: "open",
      expiresAt: new Date(Date.now() + 3_600_000),
      signedSpec: "sig",
      targetSnapshots: {},
      continuationPolicy: "none",
      metadata: {},
    });

    expect(isCompanyOpenDecisionsKnownEmpty(db, companyId)).toBe(false);
    const third = await attention.list(companyId, {});
    expect(third.items.some((item) => item.sourceKind === "decision" && item.subject.id === decisionId)).toBe(true);
  });

  it("coalesces concurrent overlapping batch and single-ID misses for tool_applications and tool_connections", async () => {
    const companyId = await seedCompany();
    const pair1 = await seedAppAndConnection(companyId);
    const pair2 = await seedAppAndConnection(companyId);

    // Warm hooks then clear cache so both pairs are cold.
    await readCachedToolApplicationById(db, pair1.applicationId);
    invalidateToolAccessReadCache(db);

    const selectSpy = vi.spyOn(db, "select");
    const [batchA, batchB, singleApp] = await Promise.all([
      readCachedToolApplicationsByIds(db, [pair1.applicationId, pair2.applicationId]),
      readCachedToolApplicationsByIds(db, [pair1.applicationId, pair2.applicationId]),
      readCachedToolApplicationById(db, pair1.applicationId),
    ]);
    expect(batchA.size).toBe(2);
    expect(batchB.size).toBe(2);
    expect(singleApp?.id).toBe(pair1.applicationId);
    expect(selectSpy.mock.calls.length).toBe(1);

    selectSpy.mockClear();
    const [connBatchA, connBatchB, singleConn] = await Promise.all([
      readCachedToolConnectionPoliciesByIds(db, [pair1.connectionId, pair2.connectionId]),
      readCachedToolConnectionPoliciesByIds(db, [pair1.connectionId, pair2.connectionId]),
      readCachedToolConnectionPolicyById(db, pair1.connectionId),
    ]);
    expect(connBatchA.size).toBe(2);
    expect(connBatchB.size).toBe(2);
    expect(singleConn?.id).toBe(pair1.connectionId);
    expect(selectSpy.mock.calls.length).toBe(1);
  });

  it("refuses to join pre-invalidation in-flight reads after peer invalidation across all caches", async () => {
    const companyId = await seedCompany();
    const { applicationId, connectionId } = await seedAppAndConnection(companyId);
    const secrets = secretService(db);
    await secrets.create(companyId, {
      name: "INFLIGHT_SECRET",
      value: "initial-value",
      provider: "local_encrypted",
    });

    // Ensure hooks are installed, then clear all caches.
    await readCachedToolApplicationById(db, applicationId);
    await hasAnyDecisionRow(db);
    await secrets.getByName(companyId, "INFLIGHT_SECRET");
    invalidateToolAccessReadCache(db);
    invalidateDecisionPresenceCache(db);
    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: `peer-reset-${randomUUID()}`,
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "company_secrets",
    });

    function deferFirstSelect() {
      const origSelect = db.select.bind(db);
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let selectCalls = 0;
      const spy = vi.spyOn(db, "select").mockImplementation((...args: Parameters<typeof db.select>) => {
        selectCalls += 1;
        const callIndex = selectCalls;
        const builder = origSelect(...args);
        if (callIndex !== 1) return builder;
        const origFrom = builder.from.bind(builder);
        (builder as unknown as { from: typeof builder.from }).from = ((...fromArgs: Parameters<typeof builder.from>) => {
          const query = origFrom(...fromArgs);
          const origThen = query.then.bind(query);
          // Gate resolution of the first select until releaseFirst() is called.
          (query as unknown as { then: typeof query.then }).then = (onFulfilled, onRejected) =>
            firstGate.then(() => origThen(onFulfilled, onRejected));
          return query;
        }) as typeof builder.from;
        return builder;
      });
      return {
        releaseFirst,
        getCalls: () => selectCalls,
        restore: () => spy.mockRestore(),
      };
    }

    // 1. tool_applications: peer invalidation mid-flight must NOT let caller 2 join caller 1.
    {
      const deferred = deferFirstSelect();
      const firstRead = readCachedToolApplicationById(db, applicationId);
      cacheInvalidationBus.receivePeerInvalidation({
        version: 1,
        originBootId: `peer-app-${randomUUID()}`,
        originSeq: 1,
        emittedAtMs: Date.now(),
        scope: "tool_applications",
      });
      const secondRead = readCachedToolApplicationById(db, applicationId);
      const secondResult = await secondRead;
      expect(secondResult?.id).toBe(applicationId);
      expect(deferred.getCalls()).toBe(2);
      deferred.releaseFirst();
      await firstRead;
      deferred.restore();
    }

    // 2. tool_connections: peer invalidation mid-flight must NOT let caller 2 join caller 1.
    {
      const deferred = deferFirstSelect();
      const firstRead = readCachedToolConnectionPolicyById(db, connectionId);
      cacheInvalidationBus.receivePeerInvalidation({
        version: 1,
        originBootId: `peer-conn-${randomUUID()}`,
        originSeq: 1,
        emittedAtMs: Date.now(),
        scope: "tool_connections",
      });
      const secondRead = readCachedToolConnectionPolicyById(db, connectionId);
      const secondResult = await secondRead;
      expect(secondResult?.id).toBe(connectionId);
      expect(deferred.getCalls()).toBe(2);
      deferred.releaseFirst();
      await firstRead;
      deferred.restore();
    }

    // 3. decisions: peer invalidation mid-flight must NOT let caller 2 join caller 1.
    {
      const deferred = deferFirstSelect();
      const firstRead = hasAnyDecisionRow(db);
      cacheInvalidationBus.receivePeerInvalidation({
        version: 1,
        originBootId: `peer-dec-${randomUUID()}`,
        originSeq: 1,
        emittedAtMs: Date.now(),
        scope: "decisions",
      });
      const secondRead = hasAnyDecisionRow(db);
      await secondRead;
      expect(deferred.getCalls()).toBe(2);
      deferred.releaseFirst();
      await firstRead;
      deferred.restore();
    }

    // 4. secrets.getByName: peer invalidation mid-flight must NOT let caller 2 join caller 1.
    {
      const deferred = deferFirstSelect();
      const firstRead = secrets.getByName(companyId, "INFLIGHT_SECRET");
      cacheInvalidationBus.receivePeerInvalidation({
        version: 1,
        originBootId: `peer-sec-${randomUUID()}`,
        originSeq: 1,
        emittedAtMs: Date.now(),
        scope: "company_secrets",
      });
      const secondRead = secrets.getByName(companyId, "INFLIGHT_SECRET");
      const secondResult = await secondRead;
      expect(secondResult?.name).toBe("INFLIGHT_SECRET");
      expect(deferred.getCalls()).toBe(2);
      deferred.releaseFirst();
      await firstRead;
      deferred.restore();
    }
  });

  it("caches tool_profile_entries reads across requests and invalidates on local writes, peer invalidations, and inside transactions", async () => {
    const companyId = await seedCompany();
    const profileId = randomUUID();
    const emptyProfileId = randomUUID();
    const entryId = randomUUID();

    await db.insert(toolProfiles).values([
      { id: profileId, companyId, profileKey: `cached-${profileId}`, name: "Cached Profile", status: "active" },
      { id: emptyProfileId, companyId, profileKey: `empty-${emptyProfileId}`, name: "Empty Profile", status: "active" },
    ]);
    await db.insert(toolProfileEntries).values({
      id: entryId,
      companyId,
      profileId,
      selectorType: "tool_name",
      toolName: "github:list_prs",
      effect: "include",
    });

    const unsafeSpy = vi.spyOn(db.$client, "unsafe");
    const first = await readCachedToolProfileEntriesByProfileIds(db, companyId, [profileId, emptyProfileId]);
    expect(first.map((row) => row.id)).toEqual([entryId]);
    expect(unsafeSpy).toHaveBeenCalledTimes(1);

    // Repeated reads hit cache (including empty profiles) with 0 DB statements.
    unsafeSpy.mockClear();
    for (let i = 0; i < 5; i += 1) {
      const hit = await readCachedToolProfileEntriesByProfileIds(db, companyId, [profileId, emptyProfileId]);
      expect(hit.map((row) => row.id)).toEqual([entryId]);
    }
    expect(unsafeSpy).toHaveBeenCalledTimes(0);

    // Local write via Drizzle settlement hook invalidates immediately (0ms).
    const secondEntryId = randomUUID();
    await db.insert(toolProfileEntries).values({
      id: secondEntryId,
      companyId,
      profileId,
      selectorType: "tool_name",
      toolName: "github:get_pr",
      effect: "include",
    });
    unsafeSpy.mockClear();
    const afterInsert = await readCachedToolProfileEntriesByProfileIds(db, companyId, [profileId]);
    expect(afterInsert.map((row) => row.id).sort()).toEqual([entryId, secondEntryId].sort());
    expect(unsafeSpy).toHaveBeenCalledTimes(1);

    // Peer invalidation clears cached profile entries.
    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: `peer-profile-entries-${randomUUID()}`,
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "tool_profile_entries",
    });
    unsafeSpy.mockClear();
    const afterPeer = await readCachedToolProfileEntriesByProfileIds(db, companyId, [profileId]);
    expect(afterPeer).toHaveLength(2);
    expect(unsafeSpy).toHaveBeenCalledTimes(1);

    // Inside a transaction, reads fail closed and observe uncommitted writes.
    await db.transaction(async (tx) => {
      const txEntryId = randomUUID();
      await tx.insert(toolProfileEntries).values({
        id: txEntryId,
        companyId,
        profileId,
        selectorType: "tool_name",
        toolName: "github:create_pr",
        effect: "include",
      });
      const txRows = await readCachedToolProfileEntriesByProfileIds(tx, companyId, [profileId]);
      expect(txRows.map((row) => row.id)).toContain(txEntryId);
    });
  });

  it("caches empty open-decision presence when actor readCondition is present without caching false empties for unreadable private target issues", async () => {
    invalidateDecisionPresenceCache(db);
    const companyId = await seedCompany();
    const workerId = randomUUID();
    const viewerUserId = `viewer-${randomUUID()}`;
    const ownerUserId = `owner-${randomUUID()}`;
    await db.insert(agents).values({
      id: workerId, companyId, name: "Decision Lane Worker", role: "engineer",
      adapterType: "process", adapterConfig: {}, runtimeConfig: {}, status: "idle",
    });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: viewerUserId, status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: ownerUserId, status: "active", membershipRole: "owner" },
    ]);
    const settledOriginIssueId = randomUUID();
    await db.insert(issues).values({
      id: settledOriginIssueId, companyId, identifier: "DEC-1", title: "Settled decision origin",
      status: "in_progress", priority: "medium", issueNumber: 1,
    });
    const settledRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: settledRunId, companyId, agentId: workerId, invocationSource: "assignment", status: "succeeded",
    });
    await db.insert(decisions).values({
      id: randomUUID(), companyId, originAgentId: workerId, originIssueId: settledOriginIssueId, originRunId: settledRunId,
      title: "Already decided", body: "Historical decision", options: [{ id: "ok", label: "OK", effects: [] }],
      status: "decided", expiresAt: new Date(Date.now() + 3_600_000), signedSpec: "sig-decided",
      targetSnapshots: {}, continuationPolicy: "none", metadata: {},
    });

    const viewerActor: AuthorizationActor = {
      type: "board", userId: viewerUserId, source: "cloud_tenant", companyIds: [companyId], isInstanceAdmin: false,
    };
    const ownerActor: AuthorizationActor = {
      type: "board", userId: ownerUserId, source: "cloud_tenant", companyIds: [companyId], isInstanceAdmin: false,
    };
    const viewerReadCondition = await issueReadSqlCondition(db, viewerActor);
    const ownerReadCondition = await issueReadSqlCondition(db, ownerActor);
    invalidateDecisionPresenceCache(db);

    const { result: firstEmpty, queries: firstQueries } = await captureClientQueries(db, () =>
      loadDecisionLane({
        readDb: db, cacheDb: db, companyId, readCondition: viewerReadCondition, summaryOnly: true,
        dismissals: new Map(), includeAllSources: true, openDecisionLimit: 50, timing: createAttentionReadTiming(),
      }),
    );
    expect(firstEmpty.openDecisions).toEqual([]);
    expect(firstQueries).toHaveLength(1);
    expect(isCompanyOpenDecisionsKnownEmpty(db, companyId)).toBe(true);

    const { result: cachedEmpty, queries: cachedQueries } = await captureClientQueries(db, () =>
      loadDecisionLane({
        readDb: db, cacheDb: db, companyId, readCondition: viewerReadCondition, summaryOnly: false,
        dismissals: new Map(), includeAllSources: true, openDecisionLimit: 50, timing: createAttentionReadTiming(),
      }),
    );
    expect(cachedEmpty.openDecisions).toEqual([]);
    expect(cachedQueries).toHaveLength(0);

    const privateIssueId = randomUUID();
    await db.insert(issues).values({
      id: privateIssueId, companyId, identifier: "DEC-PRIV-1", title: "Private target issue",
      status: "in_progress", priority: "medium", issueNumber: 2,
      visibility: "private", privacyRootIssueId: privateIssueId, responsibleUserId: ownerUserId,
    });
    const privateDecisionId = randomUUID();
    await db.insert(decisions).values({
      id: privateDecisionId, companyId, originAgentId: workerId, originIssueId: settledOriginIssueId, originRunId: settledRunId,
      title: "Private decision", body: "Targets private task", options: [{ id: "approve", label: "Approve", effects: [] }],
      status: "open", expiresAt: new Date(Date.now() + 3_600_000), signedSpec: "sig-private",
      targetSnapshots: {}, continuationPolicy: "none", metadata: {},
    });
    await db.insert(decisionTargetIssues).values({ decisionId: privateDecisionId, issueId: privateIssueId, companyId });

    const restrictedRead = await loadDecisionLane({
      readDb: db, cacheDb: db, companyId, readCondition: viewerReadCondition, summaryOnly: false,
      dismissals: new Map(), includeAllSources: true, openDecisionLimit: 50, timing: createAttentionReadTiming(),
    });
    expect(restrictedRead.openDecisions).toEqual([]);
    expect(isCompanyOpenDecisionsKnownEmpty(db, companyId)).toBe(false);

    const ownerRead = await loadDecisionLane({
      readDb: db, cacheDb: db, companyId, readCondition: ownerReadCondition, summaryOnly: false,
      dismissals: new Map(), includeAllSources: true, openDecisionLimit: 50, timing: createAttentionReadTiming(),
    });
    expect(ownerRead.openDecisions.map((d) => d.id)).toEqual([privateDecisionId]);
  });
});
