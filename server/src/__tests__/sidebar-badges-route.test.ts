import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { expect, it } from "vitest";
import {
  agents,
  approvals,
  companyMemberships,
  heartbeatRuns,
  inboxDismissals,
  invites,
  issueAccessGrants,
  issueComments,
  issues,
  joinRequests,
  type Db,
} from "@paperclipai/db";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";
import { issueService } from "../services/issues.js";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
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
): () => void {
  const session = (db as unknown as { session: { prepareQuery: (...args: unknown[]) => { execute: (...args: unknown[]) => Promise<unknown> } } }).session;
  const originalPrepare = session.prepareQuery.bind(session);
  session.prepareQuery = (query: unknown, ...rest: unknown[]) => {
    const prepared = originalPrepare(query, ...rest);
    const originalExecute = prepared.execute.bind(prepared);
    prepared.execute = async (...args: unknown[]) => {
      const sqlText = (query as { sql?: string })?.sql;
      if (typeof sqlText === "string") queries.push(sqlText);
      if (!concurrency) return originalExecute(...args);
      concurrency.active += 1;
      if (concurrency.active > concurrency.max) concurrency.max = concurrency.active;
      try {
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

    // scope=joins skips unreadInboxIssueIds, approvals, and heartbeatRuns while preserving join dismissal filtering.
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
    expect(joinScopeQueries.some((q) => q.includes('"join_requests"'))).toBe(true);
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

  it("short-circuits scope=joins for actors without joins:approve and skips dismissals when zero pending joins exist", async () => {
    const { companyId, actor: adminActor } = await seedCompanyWithBoardAccess(ctx.db, "Sidebar joins scope");
    const viewerId = `viewer-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: viewerId,
      status: "active",
      membershipRole: "viewer",
      updatedAt: new Date(),
    });

    // Empty pending join requests for an admin: only 1 join_requests query, 0 inbox_dismissals / issues / approvals / runs queries.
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
    expect(emptyJoinQueries.filter((q) => q.includes('"join_requests"'))).toHaveLength(1);
    expect(emptyJoinQueries.filter((q) => q.includes('"inbox_dismissals"'))).toHaveLength(0);
    expect(emptyJoinQueries.filter((q) => q.includes('"issues"') || q.includes('"approvals"') || q.includes('"heartbeat_runs"'))).toHaveLength(0);

    // Seed a pending join request and verify a viewer without joins:approve runs 0 join_requests/dismissals/inbox queries.
    const inviteId = randomUUID();
    await ctx.db.insert(invites).values({
      id: inviteId,
      companyId,
      inviteType: "company_join",
      tokenHash: `tok-joins-scope-${inviteId}`,
      allowedJoinTypes: "both",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    });
    await ctx.db.insert(joinRequests).values({
      inviteId,
      companyId,
      requestType: "human",
      status: "pending_approval",
      requestIp: "127.0.0.1",
      requestingUserId: "candidate-user",
    });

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
    expect(viewerQueries.filter((q) => q.includes('"join_requests"'))).toHaveLength(0);
    expect(viewerQueries.filter((q) => q.includes('"inbox_dismissals"'))).toHaveLength(0);
    expect(viewerQueries.filter((q) => q.includes('"issues"') || q.includes('"approvals"') || q.includes('"heartbeat_runs"'))).toHaveLength(0);
  });
});
