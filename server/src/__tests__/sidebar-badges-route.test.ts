import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { expect, it } from "vitest";
import {
  agents,
  approvals,
  chatShareRecipients,
  chatShares,
  directChatMessages,
  directChats,
  companyMemberships,
  createDb,
  heartbeatRuns,
  inboxDismissals,
  invites,
  issueAccessGrants,
  issueComments,
  issueReadStates,
  issues,
  joinRequests,
  principalPermissionGrants,
  type Db,
} from "@paperclipai/db";
import {
  sidebarBadgeRoutes,
} from "../routes/sidebar-badges.js";
import { cacheInvalidationBus } from "../services/cache-invalidation-bus.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService } from "../services/issues.js";
import { hiddenSidebarChatShareIds, loadUnreadSidebarChatShares, loadUnreadSidebarDirectChats, sidebarBadgeService } from "../services/sidebar-badges.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

function countExecutedQueries(
  db: Db,
  queries: string[],
  concurrency?: { active: number; max: number },
  onExecute?: () => Promise<void> | void,
): () => void {
  const session = (db as unknown as { session: { prepareQuery: (...args: unknown[]) => { execute: (...args: unknown[]) => Promise<unknown> } } }).session;
  const originalPrepare = session.prepareQuery.bind(session);
  session.prepareQuery = (query: unknown, ...rest: unknown[]) => {
    const prepared = originalPrepare(query, ...rest);
    const originalExecute = prepared.execute.bind(prepared);
    prepared.execute = async (...args: unknown[]) => {
      const sqlText = (query as { sql?: string })?.sql;
      if (typeof sqlText === "string") queries.push(sqlText);
      if (!concurrency) {
        await onExecute?.();
        return originalExecute(...args);
      }
      concurrency.active += 1;
      if (concurrency.active > concurrency.max) concurrency.max = concurrency.active;
      try {
        await onExecute?.();
        return await originalExecute(...args);
      } finally {
        concurrency.active -= 1;
      }
    };
    return prepared;
  };
  return () => {
    session.prepareQuery = originalPrepare;
  };
}

describeEmbeddedPostgres("sidebar-badges route fast path", () => {
  const ctx = useEmbeddedPostgres("paperclip-sidebar-route-");

  it("computes all badge fields with dismissals, privacy grants, and single-query unread/run checks", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Sidebar route");
    const t0 = new Date("2026-10-01T00:00:00.000Z");
    const t1 = new Date("2026-10-01T00:01:00.000Z");
    const t2 = new Date("2026-10-01T00:02:00.000Z");

    const [agentA, agentB, agentC, agentD] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await ctx.db.insert(agents).values([
      { id: agentA, companyId, name: "Agent A", role: "engineer" },
      { id: agentB, companyId, name: "Agent B", role: "engineer" },
      { id: agentC, companyId, name: "Agent C", role: "engineer" },
      { id: agentD, companyId, name: "Agent D", role: "engineer" },
    ]);

    const [unreadIssueId, privateIssueId] = [randomUUID(), randomUUID()];
    await ctx.db.insert(issues).values([
      { id: unreadIssueId, companyId, title: "Unread Mine", createdByUserId: userId, createdAt: t0, updatedAt: t0 },
      {
        id: privateIssueId,
        companyId,
        title: "Private Issue",
        visibility: "private",
        privacyRootIssueId: privateIssueId,
        createdByUserId: "other-user",
        responsibleUserId: "other-user",
        createdAt: t0,
        updatedAt: t0,
      },
    ]);
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: unreadIssueId,
      authorType: "user",
      authorUserId: "other-user",
      body: "External reply",
      createdAt: t1,
    });

    const [visibleApprovalId, dismissedApprovalId, privateApprovalId] = [randomUUID(), randomUUID(), randomUUID()];
    await ctx.db.insert(approvals).values([
      { id: visibleApprovalId, companyId, type: "hire_agent", status: "pending", payload: {}, updatedAt: t0 },
      { id: dismissedApprovalId, companyId, type: "hire_agent", status: "revision_requested", payload: {}, updatedAt: t0 },
      { id: privateApprovalId, companyId, type: "hire_agent", status: "pending", payload: { issueId: privateIssueId }, updatedAt: t0 },
    ]);

    const [visibleRunId, dismissedRunId, privateRunId, companyRunId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await ctx.db.insert(heartbeatRuns).values([
      { id: visibleRunId, companyId, agentId: agentA, scopeKind: "issue", issueId: unreadIssueId, status: "failed", responsibleUserId: userId, invocationSource: "manual", createdAt: t1 },
      { id: dismissedRunId, companyId, agentId: agentB, scopeKind: "company", issueId: null, status: "timed_out", responsibleUserId: userId, invocationSource: "manual", createdAt: t1 },
      { id: privateRunId, companyId, agentId: agentC, scopeKind: "issue", issueId: privateIssueId, status: "failed", responsibleUserId: userId, invocationSource: "manual", createdAt: t1 },
      { id: companyRunId, companyId, agentId: agentD, scopeKind: "company", issueId: null, status: "failed", responsibleUserId: userId, invocationSource: "manual", createdAt: t1 },
    ]);

    const [invite1, invite2, invite3] = [randomUUID(), randomUUID(), randomUUID()];
    await ctx.db.insert(invites).values([invite1, invite2, invite3].map((id, idx) => ({
      id,
      companyId,
      inviteType: "company_join",
      tokenHash: `tok-${idx}-${id}`,
      allowedJoinTypes: "both",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    })));
    const [visibleJoinId, dismissedJoinId, snoozedJoinId] = [randomUUID(), randomUUID(), randomUUID()];
    await ctx.db.insert(joinRequests).values([
      { id: visibleJoinId, inviteId: invite1, companyId, requestType: "human", status: "pending_approval", requestIp: "127.0.0.1", requestingUserId: "joiner-1", createdAt: t0, updatedAt: t0 },
      { id: dismissedJoinId, inviteId: invite2, companyId, requestType: "agent", status: "pending_approval", requestIp: "127.0.0.1", createdAt: t0, updatedAt: t0 },
      { id: snoozedJoinId, inviteId: invite3, companyId, requestType: "agent", status: "pending_approval", requestIp: "127.0.0.1", createdAt: t0, updatedAt: t0 },
    ]);

    await ctx.db.insert(inboxDismissals).values([
      { companyId, userId, itemKey: `approval:${dismissedApprovalId}`, kind: "dismiss", dismissedAt: t2 },
      { companyId, userId, itemKey: `run:${dismissedRunId}`, kind: "dismiss", dismissedAt: t2 },
      { companyId, userId, itemKey: `join:${dismissedJoinId}`, kind: "dismiss", dismissedAt: t2 },
      { companyId, userId, itemKey: `join:${snoozedJoinId}`, kind: "snooze", dismissedAt: t1, snoozedUntil: new Date("2099-01-01T00:00:00.000Z") },
    ]);

    const app = routeApp(ctx.db, actor, sidebarBadgeRoutes);
    const url = `/api/companies/${companyId}/sidebar-badges`;

    const warmup = await request(app).get(url).expect(200);
    expect(warmup.body).toEqual({
      inbox: 5,
      approvals: 1,
      failedRuns: 2,
      joinRequests: 1,
      unreadIssueIds: [unreadIssueId],
    });

    const queries: string[] = [];
    const concurrency = { active: 0, max: 0 };
    const restore = countExecutedQueries(ctx.db, queries, concurrency);
    try {
      const res = await request(app).get(url).expect(200);
      expect(res.body).toEqual(warmup.body);
    } finally {
      restore();
    }
    expect(concurrency.max).toBeLessThanOrEqual(3);
    const heartbeatRunQueries = queries.filter((q) => q.includes('"heartbeat_runs"'));
    expect(heartbeatRunQueries).toHaveLength(1);
    expect(heartbeatRunQueries[0]).toMatch(/limit 200\b/i);
    const issueReadDecisionQueries = queries.filter(
      (q) => q.startsWith('select "id" from "issues" where ("issues"."company_id" = $1 and "issues"."id" = ANY('),
    );
    expect(issueReadDecisionQueries).toHaveLength(1);
    const unreadQueries = queries.filter((q) => q.includes('"top_mine"'));
    expect(unreadQueries).toHaveLength(1);

    // scope=joins skips unreadInboxIssueIds, approvals, and heartbeatRuns while preserving join dismissal filtering in 1 query.
    const joinScopeQueries: string[] = [];
    const restoreJoinScope = countExecutedQueries(ctx.db, joinScopeQueries);
    try {
      const joinScopeRes = await request(app).get(`${url}?scope=joins`).expect(200);
      expect(joinScopeRes.body).toEqual({
        inbox: 1,
        approvals: 0,
        failedRuns: 0,
        joinRequests: 1,
        unreadIssueIds: [],
      });
    } finally {
      restoreJoinScope();
    }
    expect(joinScopeQueries).toHaveLength(1);
    expect(joinScopeQueries[0]).toContain('"join_requests"');
    expect(joinScopeQueries.filter((q) => q.includes('"top_mine"') || q.includes('"issues"'))).toHaveLength(0);
    expect(joinScopeQueries.filter((q) => q.includes('"approvals"'))).toHaveLength(0);
    expect(joinScopeQueries.filter((q) => q.includes('"heartbeat_runs"'))).toHaveLength(0);

    const [grant] = await ctx.db.insert(issueAccessGrants).values({
      issueId: privateIssueId,
      subjectType: "user",
      subjectId: userId,
      source: "explicit",
    }).returning();
    const withGrant = await request(app).get(url).expect(200);
    expect(withGrant.body).toEqual({
      inbox: 7,
      approvals: 2,
      failedRuns: 3,
      joinRequests: 1,
      unreadIssueIds: [unreadIssueId],
    });

    await ctx.db.update(issueAccessGrants).set({ revokedAt: new Date() }).where(eq(issueAccessGrants.id, grant!.id));
    const afterRevoke = await request(app).get(url).expect(200);
    expect(afterRevoke.body).toEqual(warmup.body);
  });

  it("omits joinRequests for members without joins:approve and skips run privacy queries when zero failures", async () => {
    const { companyId } = await seedCompanyWithBoardAccess(ctx.db, "Sidebar viewer");
    const viewerId = `viewer-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: viewerId,
      status: "active",
      membershipRole: "viewer",
      updatedAt: new Date(),
    });
    const inviteId = randomUUID();
    await ctx.db.insert(invites).values({
      id: inviteId,
      companyId,
      inviteType: "company_join",
      tokenHash: `tok-viewer-${inviteId}`,
      allowedJoinTypes: "both",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    });
    await ctx.db.insert(joinRequests).values({
      inviteId,
      companyId,
      requestType: "agent",
      status: "pending_approval",
      requestIp: "127.0.0.1",
    });

    const viewerActor = {
      type: "board" as const,
      source: "session" as const,
      userId: viewerId,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "viewer", status: "active" }],
      isInstanceAdmin: false,
    };
    const app = routeApp(ctx.db, viewerActor, sidebarBadgeRoutes);
    const res = await request(app).get(`/api/companies/${companyId}/sidebar-badges`).expect(200);
    expect(res.body).toEqual({
      inbox: 0,
      approvals: 0,
      failedRuns: 0,
      joinRequests: 0,
      unreadIssueIds: [],
    });

    const queries: string[] = [];
    const restore = countExecutedQueries(ctx.db, queries);
    try {
      const badges = await sidebarBadgeService(ctx.db).get(companyId, {
        currentUserId: viewerId,
        actor: viewerActor,
        verifiedCompanyScopeReadId: companyId,
        promises: {
          dismissals: Promise.resolve(new Map()),
          joinRequests: Promise.resolve([]),
          unreadTouchedIssues: Promise.resolve(0),
        },
      });
      expect(badges).toEqual({ inbox: 0, approvals: 0, failedRuns: 0, joinRequests: 0 });
    } finally {
      restore();
    }
    expect(queries.filter((q) => q.includes('"issues"'))).toHaveLength(0);

    const unreadQueries: string[] = [];
    const restoreUnread = countExecutedQueries(ctx.db, unreadQueries);
    try {
      expect(await issueService(ctx.db).unreadInboxIssueIds(companyId, viewerId, sql<boolean>`true`)).toEqual([]);
    } finally {
      restoreUnread();
    }
    expect(unreadQueries).toHaveLength(1);
  });

  it("overlaps permission check with single-query join+dismissals in scope=joins and fails closed for actors without joins:approve", async () => {
    const { companyId, actor: adminActor } = await seedCompanyWithBoardAccess(ctx.db, "Sidebar joins scope");
    const ownerId = `owner-${randomUUID()}`;
    const viewerId = `viewer-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: ownerId,
        status: "active",
        membershipRole: "owner",
        updatedAt: new Date(),
      },
      {
        companyId,
        principalType: "user",
        principalId: viewerId,
        status: "active",
        membershipRole: "viewer",
        updatedAt: new Date(),
      },
    ]);
    await ctx.db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: ownerId,
      permissionKey: "joins:approve",
      updatedAt: new Date(),
    });

    // Empty pending join requests for an instance admin: 1 single query, 0 issues/approvals/runs queries.
    const adminApp = routeApp(ctx.db, adminActor, sidebarBadgeRoutes);
    const emptyJoinQueries: string[] = [];
    const restoreAdmin = countExecutedQueries(ctx.db, emptyJoinQueries);
    try {
      const res = await request(adminApp)
        .get(`/api/companies/${companyId}/sidebar-badges?scope=joins`)
        .expect(200);
      expect(res.body).toEqual({
        inbox: 0,
        approvals: 0,
        failedRuns: 0,
        joinRequests: 0,
        unreadIssueIds: [],
      });
    } finally {
      restoreAdmin();
    }
    expect(emptyJoinQueries).toHaveLength(1);
    expect(emptyJoinQueries[0]).toContain('"join_requests"');
    expect(emptyJoinQueries.filter((q) => q.includes('"issues"') || q.includes('"approvals"') || q.includes('"heartbeat_runs"'))).toHaveLength(0);

    // Seed pending join requests (one visible, one dismissed by owner) and verify:
    // 1) A non-instance-admin company owner overlaps permission check and join+dismissals query concurrently.
    // 2) A viewer without joins:approve fails closed with 0 joinRequests and 0 inbox/approvals/runs queries.
    const [invite1, invite2] = [randomUUID(), randomUUID()];
    await ctx.db.insert(invites).values([invite1, invite2].map((id, idx) => ({
      id,
      companyId,
      inviteType: "company_join",
      tokenHash: `tok-joins-scope-${idx}-${id}`,
      allowedJoinTypes: "both",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    })));
    const [visibleJoinId, dismissedJoinId] = [randomUUID(), randomUUID()];
    const t0 = new Date("2026-10-01T00:00:00.000Z");
    const t1 = new Date("2026-10-01T00:01:00.000Z");
    await ctx.db.insert(joinRequests).values([
      {
        id: visibleJoinId,
        inviteId: invite1,
        companyId,
        requestType: "human",
        status: "pending_approval",
        requestIp: "127.0.0.1",
        requestingUserId: "candidate-user",
        createdAt: t0,
        updatedAt: t0,
      },
      {
        id: dismissedJoinId,
        inviteId: invite2,
        companyId,
        requestType: "agent",
        status: "pending_approval",
        requestIp: "127.0.0.1",
        createdAt: t0,
        updatedAt: t0,
      },
    ]);
    await ctx.db.insert(inboxDismissals).values({
      companyId,
      userId: ownerId,
      itemKey: `join:${dismissedJoinId}`,
      kind: "dismiss",
      dismissedAt: t1,
    });

    const ownerActor = {
      type: "board" as const,
      source: "session" as const,
      userId: ownerId,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      isInstanceAdmin: false,
    };
    const freshDb = createDb(ctx.connectionString);
    const ownerApp = routeApp(freshDb, ownerActor, sidebarBadgeRoutes);
    const ownerQueries: string[] = [];
    const ownerConcurrency = { active: 0, max: 0 };
    let startedExecutions = 0;
    let releaseBarrier: (() => void) | null = null;
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = () => {
        if (safetyTimer) {
          clearTimeout(safetyTimer);
          safetyTimer = null;
        }
        resolve();
      };
    });
    const restoreOwner = countExecutedQueries(freshDb, ownerQueries, ownerConcurrency, async () => {
      startedExecutions += 1;
      if (startedExecutions === 1) {
        safetyTimer = setTimeout(() => releaseBarrier?.(), 500);
        await barrierPromise;
      } else {
        releaseBarrier?.();
      }
    });
    try {
      const res = await request(ownerApp)
        .get(`/api/companies/${companyId}/sidebar-badges?scope=joins`)
        .expect(200);
      expect(res.body).toEqual({
        inbox: 1,
        approvals: 0,
        failedRuns: 0,
        joinRequests: 1,
        unreadIssueIds: [],
      });
    } finally {
      restoreOwner();
      await freshDb.$client.end({ timeout: 1 });
    }
    expect(ownerConcurrency.max).toBeGreaterThanOrEqual(2);
    expect(ownerQueries.filter((q) => q.includes('"join_requests"'))).toHaveLength(1);
    expect(ownerQueries.filter((q) => q.startsWith('select "item_key"'))).toHaveLength(0);
    expect(ownerQueries.filter((q) => q.includes('"issues"') || q.includes('"approvals"') || q.includes('"heartbeat_runs"'))).toHaveLength(0);

    const viewerActor = {
      type: "board" as const,
      source: "session" as const,
      userId: viewerId,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "viewer", status: "active" }],
      isInstanceAdmin: false,
    };
    const viewerApp = routeApp(ctx.db, viewerActor, sidebarBadgeRoutes);
    const viewerQueries: string[] = [];
    const restoreViewer = countExecutedQueries(ctx.db, viewerQueries);
    try {
      const res = await request(viewerApp)
        .get(`/api/companies/${companyId}/sidebar-badges?scope=joins`)
        .expect(200);
      expect(res.body).toEqual({
        inbox: 0,
        approvals: 0,
        failedRuns: 0,
        joinRequests: 0,
        unreadIssueIds: [],
      });
    } finally {
      restoreViewer();
    }
    expect(viewerQueries.filter((q) => q.includes('"issues"') || q.includes('"approvals"') || q.includes('"heartbeat_runs"'))).toHaveLength(0);
  });

  it("coalesces concurrent identical badge bursts, serves strong ETag 304, recomputes sequentially, isolates actors, and retires pre-revocation in-flight entries", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Sidebar coalesce");
    const viewerId = `viewer-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: viewerId,
      status: "active",
      membershipRole: "viewer",
      updatedAt: new Date(),
    });
    const t0 = new Date("2026-10-01T00:00:00.000Z");
    const t1 = new Date("2026-10-01T00:01:00.000Z");
    const unreadIssueId = randomUUID();
    await ctx.db.insert(issues).values({
      id: unreadIssueId,
      companyId,
      title: "Burst Unread",
      createdByUserId: userId,
      createdAt: t0,
      updatedAt: t0,
    });
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: unreadIssueId,
      authorType: "user",
      authorUserId: "other-user",
      body: "Reply",
      createdAt: t1,
    });

    const freshDb = createDb(ctx.connectionString);
    const meter = meterDatabaseStatements(freshDb, ctx.connectionString);
    try {
      const app = routeApp(freshDb, actor, sidebarBadgeRoutes);
      const url = `/api/companies/${companyId}/sidebar-badges`;

      const warmupRes = await request(app).get(url).expect(200);
      expect(warmupRes.body.unreadIssueIds).toEqual([unreadIssueId]);

      const burstQueries: string[] = [];
      let releaseFirstQuery: () => void = () => {};
      let restoreBurstCounter: () => void = () => {};
      const firstQueryEntered = new Promise<void>((resolve) => {
        restoreBurstCounter = countExecutedQueries(freshDb, burstQueries, undefined, async () => {
          if (burstQueries.length === 1) {
            resolve();
            await new Promise<void>((unblock) => {
              releaseFirstQuery = unblock;
            });
          }
        });
      });
      const beforeBurst = meter.read();
      let burstResponses: request.Response[];
      try {
        const burstPromise = Promise.all(Array.from({ length: 10 }, () => request(app).get(url)));
        await firstQueryEntered;
        releaseFirstQuery();
        burstResponses = await burstPromise;
      } finally {
        restoreBurstCounter();
      }
      const afterBurst = meter.read();

      for (const res of burstResponses) {
        expect(res.status).toBe(200);
        expect(res.body).toEqual(warmupRes.body);
        expect(typeof res.headers.etag).toBe("string");
      }
      expect(burstResponses.filter((res) => res.headers["x-paperclip-request-cache"] === "miss")).toHaveLength(1);
      expect(burstResponses.filter((res) => res.headers["x-paperclip-request-cache"] === "coalesced")).toHaveLength(9);
      expect(burstQueries.filter((q) => q.includes('"top_mine"'))).toHaveLength(1);
      expect(afterBurst.statements - beforeBurst.statements).toBeLessThanOrEqual(8);
      expect(afterBurst.waits - beforeBurst.waits).toBeLessThanOrEqual(6);

      const etag = burstResponses[0]!.headers.etag!;
      const beforeSequential = meter.read();
      const sequentialRes = await request(app).get(url).expect(200);
      const notModifiedRes = await request(app).get(url).set("If-None-Match", etag).expect(304);
      const afterSequential = meter.read();
      expect(sequentialRes.headers["x-paperclip-request-cache"]).toBe("miss");
      expect(sequentialRes.body).toEqual(warmupRes.body);
      expect(notModifiedRes.text).toBe("");
      expect(afterSequential.statements - beforeSequential.statements).toBeGreaterThan(0);
      expect(afterSequential.waits - beforeSequential.waits).toBeGreaterThan(0);

      let releasePreRevocation: () => void = () => {};
      const preRevocationQueries: string[] = [];
      let restorePreRevocation: () => void = () => {};
      const preRevocationEntered = new Promise<void>((resolve) => {
        restorePreRevocation = countExecutedQueries(freshDb, preRevocationQueries, undefined, async () => {
          if (preRevocationQueries.length === 1) {
            resolve();
            await new Promise<void>((unblock) => {
              releasePreRevocation = unblock;
            });
          }
        });
      });
      try {
        const preRevocationPromise = request(app).get(url).then((res) => res);
        await preRevocationEntered;
        cacheInvalidationBus.publish({
          scope: "principal_permission_grants",
          companyId,
        });
        const postRevocationPromise = request(app).get(url).then((res) => res);
        const postRevocationRes = await postRevocationPromise;
        releasePreRevocation();
        const preRevocationRes = await preRevocationPromise;
        expect(preRevocationRes.status).toBe(200);
        expect(postRevocationRes.status).toBe(200);
        expect(postRevocationRes.headers["x-paperclip-request-cache"]).toBe("miss");
        expect(preRevocationQueries.filter((q) => q.includes('"top_mine"'))).toHaveLength(2);
      } finally {
        releasePreRevocation();
        restorePreRevocation();
      }

      let releasePreMarkRead: () => void = () => {};
      const origPrepare = (freshDb as unknown as { session: { prepareQuery: (...args: unknown[]) => { execute: (...args: unknown[]) => Promise<unknown> } } }).session.prepareQuery;
      let heldAfterUnread = false;
      const customRestore = (() => {
        const session = (freshDb as unknown as { session: { prepareQuery: (...args: unknown[]) => { execute: (...args: unknown[]) => Promise<unknown> } } }).session;
        const basePrepare = origPrepare.bind(session);
        let markReadBarrierResolve!: () => void;
        const barrierReady = new Promise<void>((r) => {
          markReadBarrierResolve = r;
        });
        session.prepareQuery = (query: unknown, ...rest: unknown[]) => {
          const prepared = basePrepare(query, ...rest);
          const origExec = prepared.execute.bind(prepared);
          prepared.execute = async (...args: unknown[]) => {
            const sqlText = (query as { sql?: string })?.sql ?? "";
            const resVal = await origExec(...args);
            if (!heldAfterUnread && sqlText.includes('"top_mine"')) {
              heldAfterUnread = true;
              markReadBarrierResolve();
              await new Promise<void>((unblock) => {
                releasePreMarkRead = unblock;
              });
            }
            return resVal;
          };
          return prepared;
        };
        return {
          barrierReady,
          restore: () => {
            session.prepareQuery = origPrepare;
          },
        };
      })();
      try {
        const staleInFlightPromise = request(app).get(url).then((res) => res);
        await customRestore.barrierReady;
        await freshDb.insert(issueReadStates).values({
          companyId,
          issueId: unreadIssueId,
          userId,
          lastReadAt: new Date("2026-10-01T00:05:00.000Z"),
        });
        const freshAfterMarkReadRes = await request(app).get(url).expect(200);
        releasePreMarkRead();
        const staleFirstRes = await staleInFlightPromise;
        expect(staleFirstRes.body.unreadIssueIds).toEqual([unreadIssueId]);
        expect(freshAfterMarkReadRes.headers["x-paperclip-request-cache"]).toBe("miss");
        expect(freshAfterMarkReadRes.body.unreadIssueIds).toEqual([]);
      } finally {
        releasePreMarkRead();
        customRestore.restore();
      }

      const viewerActor = {
        type: "board" as const,
        source: "session" as const,
        userId: viewerId,
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "viewer", status: "active" }],
        isInstanceAdmin: false,
      };
      const viewerApp = routeApp(freshDb, viewerActor, sidebarBadgeRoutes);
      const viewerRes = await request(viewerApp).get(url).expect(200);
      expect(viewerRes.body).toEqual({
        inbox: 0,
        approvals: 0,
        failedRuns: 0,
        joinRequests: 0,
        unreadIssueIds: [],
      });
      await request(viewerApp)
        .get(`/api/companies/${randomUUID()}/sidebar-badges`)
        .set("If-None-Match", etag)
        .expect(403);

      const agentActor = {
        type: "agent" as const,
        source: "agent_jwt" as const,
        agentId: randomUUID(),
        companyId,
        onBehalfOfUserId: userId,
        onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }],
      };
      const agentRes = await request(
        routeApp(freshDb, agentActor as unknown as Parameters<typeof routeApp>[1], sidebarBadgeRoutes),
      ).get(url).expect(200);
      expect(agentRes.body.unreadIssueIds).toEqual([]);

      const unrecognizedActor = {
        ...actor,
        customOpaqueContext: "fail-closed",
      };
      const unrecognizedRes = await request(
        routeApp(freshDb, unrecognizedActor as unknown as Parameters<typeof routeApp>[1], sidebarBadgeRoutes),
      ).get(url).expect(200);
      expect(unrecognizedRes.headers["x-paperclip-request-cache"]).toBe("bypass");
    } finally {
      meter.uninstall();
      await freshDb.$client.end({ timeout: 1 });
    }
  });

  it("counts unread received shares only while Chat sharing is on, with one more statement", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Sidebar shares");
    const issueId = randomUUID();
    await ctx.db.insert(issues).values({ id: issueId, companyId, title: "Shared from", createdByUserId: "sender" });
    const t0 = new Date("2026-10-01T00:00:00.000Z");
    const shareIds = {
      unread: randomUUID(), read: randomUUID(), dismissed: randomUUID(), other: randomUUID(),
      snoozed: randomUUID(), woken: randomUUID(),
    };
    await ctx.db.insert(chatShares).values(
      Object.values(shareIds).map((id) => ({ id, companyId, issueId, createdByUserId: "sender", createdAt: t0 })),
    );
    await ctx.db.insert(chatShareRecipients).values([
      { companyId, shareId: shareIds.unread, subjectType: "user", subjectId: userId, createdAt: t0 },
      { companyId, shareId: shareIds.read, subjectType: "user", subjectId: userId, createdAt: t0, readAt: t0 },
      { companyId, shareId: shareIds.dismissed, subjectType: "user", subjectId: userId, createdAt: t0 },
      { companyId, shareId: shareIds.other, subjectType: "user", subjectId: "someone-else", createdAt: t0 },
      { companyId, shareId: shareIds.snoozed, subjectType: "user", subjectId: userId, createdAt: t0 },
      { companyId, shareId: shareIds.woken, subjectType: "user", subjectId: userId, createdAt: t0 },
    ]);
    // A snooze hides a share only until it ends; the statement leaves hidden shares out before its limit.
    await ctx.db.insert(inboxDismissals).values([
      { companyId, userId, itemKey: `share:${shareIds.snoozed}`, kind: "snooze", dismissedAt: new Date(), snoozedUntil: new Date(Date.now() + 3_600_000) },
      { companyId, userId, itemKey: `share:${shareIds.woken}`, kind: "snooze", dismissedAt: new Date(), snoozedUntil: new Date(Date.now() - 3_600_000) },
    ]);
    await ctx.db.insert(inboxDismissals).values({
      companyId,
      userId,
      itemKey: `share:${shareIds.dismissed}`,
      dismissedAt: new Date("2026-10-02T00:00:00.000Z"),
    });
    // One conversation with an unread text message, and one whose only unread message is a share.
    const chatWith = async (peer: string, message: { body?: string; chatShareId?: string }) => {
      const [low, high] = [userId, peer].sort();
      const [chat] = await ctx.db.insert(directChats).values({ companyId, userLowId: low!, userHighId: high! }).returning();
      await ctx.db.insert(directChatMessages).values({ companyId, chatId: chat!.id, authorUserId: peer, createdAt: t0, ...message });
    };
    await chatWith("writer", { body: "Lunch?" });
    await chatWith("sharer", { chatShareId: shareIds.unread });
    // Archived after its message: left out by the statement, before its limit.
    await chatWith("archived", { body: "Old news" });
    await ctx.db.insert(inboxDismissals).values({
      companyId, userId, itemKey: "dm:archived", dismissedAt: new Date("2026-10-02T00:00:00.000Z"),
    });
    // A snooze hides a conversation only until it ends.
    await chatWith("snoozed", { body: "Later" });
    await chatWith("woken", { body: "Now again" });
    await ctx.db.insert(inboxDismissals).values([
      { companyId, userId, itemKey: "dm:snoozed", kind: "snooze", dismissedAt: new Date(), snoozedUntil: new Date(Date.now() + 3_600_000) },
      { companyId, userId, itemKey: "dm:woken", kind: "snooze", dismissedAt: new Date(), snoozedUntil: new Date(Date.now() - 3_600_000) },
    ]);
    expect((await loadUnreadSidebarDirectChats(ctx.db, companyId, userId)).map((row) => row.userId).sort()).toEqual(["woken", "writer"]);

    // The statement leaves out the shares the route's dismissals hide: the
    // archived one and the one whose snooze has not ended.
    const hidden = hiddenSidebarChatShareIds(new Map([
      [`share:${shareIds.dismissed}`, Date.parse("2026-10-02T00:00:00.000Z")],
      [`share:${shareIds.snoozed}`, Number.MAX_SAFE_INTEGER],
      ["approval:not-a-share", 1],
    ]));
    expect(hidden.sort()).toEqual([shareIds.dismissed, shareIds.snoozed].sort());
    expect((await loadUnreadSidebarChatShares(ctx.db, companyId, userId, hidden)).map((row) => row.shareId).sort())
      .toEqual([shareIds.unread, shareIds.woken].sort());

    // A client of its own, metered from its first statement.
    const freshDb = createDb(ctx.connectionString);
    const meter = meterDatabaseStatements(freshDb, ctx.connectionString);
    const settings = instanceSettingsService(freshDb);
    try {
      const app = routeApp(freshDb, actor, sidebarBadgeRoutes);
      const url = `/api/companies/${companyId}/sidebar-badges`;
      const metered = async () => {
        meter.startLog();
        const res = await request(app).get(url).expect(200);
        return { body: res.body, statements: meter.stopLog().map((statement) => statement.sql) };
      };

      // The first request may load the instance settings into their cache.
      await request(app).get(url).expect(200);
      const off = await metered();
      expect(off.body).toEqual({ inbox: 0, approvals: 0, failedRuns: 0, joinRequests: 0, unreadIssueIds: [] });
      expect(off.statements.filter((q) => q.includes('"chat_share_recipients"') || q.includes('"direct_chats"') || q.includes('"instance_settings"'))).toHaveLength(0);

      await settings.updateExperimental({ enableChatSharing: true });
      const warm = await request(app).get(url).expect(200);
      expect(warm.body).toEqual({ inbox: 4, approvals: 0, failedRuns: 0, joinRequests: 0, chatShares: 2, directChats: 2, unreadIssueIds: [] });

      const on = await metered();
      expect(on.body).toEqual(warm.body);
      expect(on.statements.filter((q) => q.includes('"chat_share_recipients"'))).toHaveLength(1);
      expect(on.statements.filter((q) => q.includes('"instance_settings"'))).toHaveLength(0);
      expect(on.statements.filter((q) => q.includes('"direct_chats"'))).toHaveLength(1);
      expect(on.statements.length).toBe(off.statements.length + 2);

      const joins = await request(app).get(`${url}?scope=joins`).expect(200);
      expect(joins.body).toEqual({ inbox: 0, approvals: 0, failedRuns: 0, joinRequests: 0, unreadIssueIds: [] });
    } finally {
      await settings.updateExperimental({ enableChatSharing: false });
      meter.uninstall();
      await freshDb.$client.end({ timeout: 1 });
    }
  });
});
