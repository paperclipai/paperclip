import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, companyMemberships, createDb, issues, principalPermissionGrants } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue list route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue list routes updatedSince filter", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-list-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(companyId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId: "cloud-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  function uniqueIssuePrefix() {
    return `P${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`;
  }

  async function seedCloudTenantMember(companyId: string) {
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "cloud-user-1",
      status: "active",
      membershipRole: "owner",
      updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, {
      companyId,
      principalId: "cloud-user-1",
      membershipRole: "owner",
      grantedByUserId: null,
    });
  }

  it("returns 0 issues when updatedSince is in the future", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Existing issue",
      status: "todo",
      priority: "medium",
    });

    const futureDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ updatedSince: futureDate, limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("returns only issues updated after a past updatedSince timestamp", async () => {
    const companyId = randomUUID();
    const staleIssueId = randomUUID();
    const freshIssueId = randomUUID();
    const since = new Date("2026-07-01T00:00:00.000Z");
    const staleUpdatedAt = new Date("2026-06-30T00:00:00.000Z");
    const freshUpdatedAt = new Date("2026-07-02T00:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values([
      {
        id: staleIssueId,
        companyId,
        title: "Stale issue",
        status: "todo",
        priority: "medium",
        updatedAt: staleUpdatedAt,
      },
      {
        id: freshIssueId,
        companyId,
        title: "Fresh issue",
        status: "todo",
        priority: "medium",
        updatedAt: freshUpdatedAt,
      },
    ]);

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ updatedSince: since.toISOString(), limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.map((issue: { id: string }) => issue.id)).toEqual([freshIssueId]);
  });

  it("returns 400 for a malformed updatedSince timestamp", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ updatedSince: "not-a-date", limit: "20" });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: "updatedSince must be a valid ISO 8601 timestamp when provided",
    });
  });

  it("returns only issues updated before an updatedBefore timestamp", async () => {
    const companyId = randomUUID();
    const olderIssueId = randomUUID();
    const edgeIssueId = randomUUID();
    const newerIssueId = randomUUID();
    const before = new Date("2026-07-01T00:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values([
      { id: olderIssueId, companyId, title: "Older issue", status: "todo", priority: "medium", updatedAt: new Date("2026-06-30T23:59:59.000Z") },
      { id: edgeIssueId, companyId, title: "Edge issue", status: "todo", priority: "medium", updatedAt: before },
      { id: newerIssueId, companyId, title: "Newer issue", status: "todo", priority: "medium", updatedAt: new Date("2026-07-02T00:00:00.000Z") },
    ]);

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ updatedBefore: before.toISOString(), limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.map((issue: { id: string }) => issue.id)).toEqual([olderIssueId]);

    const between = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ updatedSince: "2026-06-01T00:00:00.000Z", updatedBefore: "2026-07-03T00:00:00.000Z", limit: "20" });
    expect(between.status, JSON.stringify(between.body)).toBe(200);
    expect(between.body.map((issue: { id: string }) => issue.id).sort()).toEqual([olderIssueId, edgeIssueId, newerIssueId].sort());
  });

  it("returns 400 for a malformed updatedBefore timestamp", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ updatedBefore: "not-a-date", limit: "20" });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: "updatedBefore must be a valid ISO 8601 timestamp when provided",
    });
  });

  it("applies updatedBefore and updatedSince when attention=blocked", async () => {
    const companyId = randomUUID();
    const olderBlockedId = randomUUID();
    const edgeBlockedId = randomUUID();
    const newerBlockedId = randomUUID();
    const before = new Date("2026-07-01T00:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values([
      { id: olderBlockedId, companyId, title: "Older blocked", status: "blocked", priority: "medium", updatedAt: new Date("2026-06-30T23:59:59.000Z") },
      { id: edgeBlockedId, companyId, title: "Edge blocked", status: "blocked", priority: "medium", updatedAt: before },
      { id: newerBlockedId, companyId, title: "Newer blocked", status: "blocked", priority: "medium", updatedAt: new Date("2026-07-02T00:00:00.000Z") },
    ]);

    const app = createApp(companyId);
    const res = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ attention: "blocked", updatedBefore: before.toISOString(), limit: "20" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.map((issue: { id: string }) => issue.id)).toEqual([olderBlockedId]);

    const between = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({
        attention: "blocked",
        updatedSince: "2026-06-30T23:59:59.000Z",
        updatedBefore: "2026-07-02T00:00:00.000Z",
        limit: "20",
      });
    expect(between.status, JSON.stringify(between.body)).toBe(200);
    expect(between.body.map((issue: { id: string }) => issue.id)).toEqual([edgeBlockedId]);
  });

  it("emits Server-Timing on view=index, view=rows, and coalesced requests and keeps Wave 4 fail-closed without company_scope:read", async () => {
    const companyId = randomUUID();
    const visibleId = randomUUID();
    const privateId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip Timing",
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await seedCloudTenantMember(companyId);
    await db.insert(issues).values([
      {
        id: visibleId,
        companyId,
        title: "Visible task",
        status: "todo",
        priority: "medium",
        createdByUserId: "cloud-user-1",
      },
      {
        id: privateId,
        companyId,
        title: "Private owner task",
        status: "in_review",
        priority: "high",
        visibility: "private",
        privacyRootIssueId: privateId,
        createdByUserId: "cloud-user-1",
        responsibleUserId: "cloud-user-1",
      },
    ]);

    const ownerApp = createApp(companyId);
    const [indexA, indexB] = await Promise.all([
      request(ownerApp)
        .get(`/api/companies/${companyId}/issues`)
        .query({ limit: "20", sortField: "updated", sortDir: "desc", view: "index" }),
      request(ownerApp)
        .get(`/api/companies/${companyId}/issues`)
        .query({ limit: "20", sortField: "updated", sortDir: "desc", view: "index" }),
    ]);
    for (const res of [indexA, indexB]) {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const timing = res.headers["server-timing"] ?? "";
      expect(timing).toMatch(/paperclip_issues;dur=\d+\.\d/);
      expect(timing).toMatch(/issues_access;dur=\d+\.\d/);
      expect(timing).toMatch(/issues_candidates;dur=\d+\.\d/);
      expect(timing).toMatch(/issues_list;dur=\d+\.\d/);
    }

    const rowsRes = await request(ownerApp)
      .get(`/api/companies/${companyId}/issues`)
      .query({ view: "rows", ids: `${visibleId},${privateId}`, limit: "20", includeRoutineExecutions: "true" });
    expect(rowsRes.status, JSON.stringify(rowsRes.body)).toBe(200);
    const rowsTiming = rowsRes.headers["server-timing"] ?? "";
    expect(rowsTiming).toMatch(/paperclip_issues;dur=\d+\.\d/);
    expect(rowsTiming).toMatch(/issues_query;dur=\d+\.\d/);
    expect(rowsTiming).toMatch(/issues_interruptions;dur=\d+\.\d/);
    expect(rowsTiming).toMatch(/issues_blocker_attention;dur=\d+\.\d/);
    expect(rowsTiming).toMatch(/issues_review_attention;dur=\d+\.\d/);

    // Low-trust agent is denied `company_scope:read`, while open issues still pass
    // SQL `readCondition`. Downstream Wave 4 reads must wait until `filterIssuesForActor`
    // finishes and must never receive issues outside the agent's trust boundary.
    const outsideBoundaryOpenId = randomUUID();
    await db.insert(issues).values({
      id: outsideBoundaryOpenId,
      companyId,
      title: "Open task outside trust boundary",
      status: "in_review",
      priority: "high",
      visibility: "open",
      createdByUserId: "cloud-user-1",
    });
    const [restrictedAgent] = await db.insert(agents).values({
      companyId,
      name: "Restricted reviewer",
      role: "engineer",
      status: "active",
      adapterType: "process",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: {
          trustPreset: "low_trust_review",
          trustBoundary: { mode: "low_trust_review", companyId, rootIssueId: visibleId },
        },
      },
    }).returning();

    const limitedApp = express();
    limitedApp.use(express.json());
    limitedApp.use((req, _res, next) => {
      (req as any).actor = {
        type: "agent",
        agentId: restrictedAgent!.id,
        companyId,
        source: "agent_key",
      };
      next();
    });
    limitedApp.use("/api", issueRoutes(db, {} as any));
    limitedApp.use(errorHandler);

    const executedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const client = db.$client as unknown as { unsafe: (q: string, p?: unknown[]) => unknown };
    const origUnsafe = client.unsafe.bind(client);
    client.unsafe = (q: string, p?: unknown[]) => {
      executedQueries.push({ sql: q, params: Array.isArray(p) ? p : [] });
      return origUnsafe(q, p);
    };
    let limitedRes: request.Response;
    try {
      limitedRes = await request(limitedApp)
        .get(`/api/companies/${companyId}/issues`)
        .query({ view: "rows", ids: `${visibleId},${outsideBoundaryOpenId}`, limit: "20" });
    } finally {
      client.unsafe = origUnsafe;
    }

    expect(limitedRes.status, JSON.stringify(limitedRes.body)).toBe(200);
    expect(limitedRes.body.map((issue: { id: string }) => issue.id)).toEqual([visibleId]);
    const limitedTiming = limitedRes.headers["server-timing"] ?? "";
    expect(limitedTiming).toMatch(/paperclip_issues;dur=\d+\.\d/);
    expect(limitedTiming).toMatch(/issues_filter;dur=\d+\.\d/);
    const filterReadIdx = executedQueries.findIndex(
      (q) => (q.sql.includes("ARRAY[") || q.sql.includes("privacy_ancestors")) && q.sql.includes('from "issues"'),
    );
    const interruptionIdx = executedQueries.findIndex((q) =>
      q.sql.includes("requested_interruption_issues"),
    );
    expect(filterReadIdx).toBeGreaterThanOrEqual(0);
    expect(interruptionIdx).toBeGreaterThan(filterReadIdx);
    const serializedInterruptionParams = JSON.stringify(executedQueries[interruptionIdx]!.params);
    expect(serializedInterruptionParams).toContain(visibleId);
    expect(serializedInterruptionParams).not.toContain(outsideBoundaryOpenId);
  });
});
