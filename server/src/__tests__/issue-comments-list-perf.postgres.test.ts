import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  applyPendingMigrations,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueLabels,
  issues,
  labels,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { recordAntigravitySwarmRequest } from "../services/antigravity-swarm.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import type { StorageService } from "../storage/types.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_ISSUE_COMMENTS_PERF_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Actual Total Time": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: PlanNode[];
};

describe.skipIf(!support.supported)("GET /api/issues/:id/comments fast path", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let capture = false;
  const captured: Array<{ query: string; parameters: unknown[] }> = [];

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else temporary = await startEmbeddedPostgresTestDatabase("issue-comments-perf-");
    db = createDb(external ?? temporary!.connectionString, {
      maxConnections: 8,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    db.$client.options.onnotice = () => {};
    db.$client.options.debug = (_connection, query, parameters) => {
      if (capture && /^\s*(?:select|with)\b/i.test(query)) {
        captured.push({ query, parameters: [...parameters] });
      }
    };
  }, 30_000);

  afterEach(async () => {
    capture = false;
    captured.length = 0;
    await db.execute(sql`truncate companies, "user" cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  function createApp(companyId: string, userId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
      };
      next();
    });
    const storage: StorageService = {
      provider: "local_disk",
      putFile: vi.fn(async () => {
        throw new Error("Unexpected storage.putFile call");
      }),
      getObject: vi.fn(async () => {
        throw new Error("Unexpected storage.getObject call");
      }),
      headObject: vi.fn(async () => ({ exists: false })),
      deleteObject: vi.fn(async () => undefined),
    };
    app.use("/api", issueRoutes(db, storage));
    app.use(errorHandler);
    return app;
  }

  async function explainGeneric(query: string, parameters: unknown[]) {
    const result = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL plan_cache_mode = 'force_generic_plan'");
      return tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters as never[]);
    });
    const root = (result[0]!["QUERY PLAN"] as Array<{ Plan: PlanNode; "Execution Time": number }>)[0]!;
    const rowsByRelation = new Map<string, number>();
    const seqScans = new Set<string>();
    const visit = (node: PlanNode) => {
      const examined = node["Actual Loops"] * (
        node["Actual Rows"]
        + (node["Rows Removed by Filter"] ?? 0)
        + (node["Rows Removed by Index Recheck"] ?? 0)
      );
      if (node["Relation Name"]) {
        rowsByRelation.set(node["Relation Name"], (rowsByRelation.get(node["Relation Name"]) ?? 0) + examined);
        if (node["Node Type"] === "Seq Scan") seqScans.add(node["Relation Name"]);
      }
      node.Plans?.forEach(visit);
    };
    visit(root.Plan);
    return { rowsByRelation, seqScans, execMs: root["Execution Time"] };
  }

  it("avoids activity_log seq scans, extra label/user queries, and preserves exact comment semantics", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const userId = `user-${randomUUID().slice(0, 8)}`;
    const otherUserId = `user-${randomUUID().slice(0, 8)}`;
    const prefix = `PF${companyId.replace(/-/g, "").slice(0, 4).toUpperCase()}`;

    await db.insert(companies).values([
      { id: companyId, name: "Staging Perf Co", issuePrefix: prefix },
      { id: otherCompanyId, name: "Other Co", issuePrefix: `OT${otherCompanyId.replace(/-/g, "").slice(0, 4).toUpperCase()}` },
    ]);
    await db.insert(authUsers).values([
      { id: userId, name: "Dotta", email: `${userId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
      { id: otherUserId, name: "Other", email: `${otherUserId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    ]);
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Engineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const targetIssueId = randomUUID();
    const otherIssueId = randomUUID();
    const targetIdentifier = `${prefix}-9093`;

    await db.insert(issues).values([
      {
        id: targetIssueId,
        companyId,
        identifier: targetIdentifier,
        issueNumber: 9093,
        title: "Target staging issue",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
      },
      {
        id: otherIssueId,
        companyId,
        identifier: `${prefix}-1`,
        issueNumber: 1,
        title: "Historical issue",
        status: "done",
        priority: "medium",
        assigneeAgentId: agentId,
      },
    ]);

    const labelId = randomUUID();
    await db.insert(labels).values({ id: labelId, companyId, name: "perf", color: "#ff0000" });
    await db.insert(issueLabels).values({ companyId, issueId: targetIssueId, labelId });

    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, issue_id, status, context_snapshot, created_at)
      select ${companyId}::uuid, ${agentId}::uuid, ${otherIssueId}::uuid, 'succeeded',
        jsonb_build_object('issueId', ${otherIssueId}::text),
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
      from generate_series(1, 5000) n
    `);

    const [targetRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: targetIssueId,
      status: "succeeded",
      contextSnapshot: { issueId: targetIssueId },
      createdAt: new Date("2026-06-01T00:00:00Z"),
    }).returning();

    const redactions = createRunSecretRedactionRegistry(db);
    await redactions.register(companyId, targetRun!.id, "super-secret-staging-token-12345");

    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, created_at)
      select ${companyId}::uuid, 'user', ${userId}, 'issue.updated', 'issue', ${otherIssueId}::text,
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
      from generate_series(1, 20000) n
    `);

    await db.execute(sql`
      insert into issue_comments (company_id, issue_id, author_type, author_agent_id, body, created_at)
      select ${companyId}::uuid, ${otherIssueId}::uuid, 'agent', ${agentId}::uuid, 'Historical comment ' || n,
        '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
      from generate_series(1, 5000) n
    `);

    const [swarmComment, otherUserComment, agentComment, deletedComment] = await db.insert(issueComments).values([
      {
        companyId,
        issueId: targetIssueId,
        authorType: "user",
        authorUserId: userId,
        body: "run the swarm check",
        createdAt: new Date("2026-06-01T00:01:00Z"),
      },
      {
        companyId,
        issueId: targetIssueId,
        authorType: "user",
        authorUserId: otherUserId,
        body: "/swarm fake text",
        createdAt: new Date("2026-06-01T00:01:30Z"),
      },
      {
        companyId,
        issueId: targetIssueId,
        authorType: "agent",
        authorAgentId: agentId,
        createdByRunId: targetRun!.id,
        body: "Leaked super-secret-staging-token-12345 in output",
        createdAt: new Date("2026-06-01T00:02:00Z"),
      },
      {
        companyId,
        issueId: targetIssueId,
        authorType: "user",
        authorUserId: userId,
        body: "removed",
        deletedAt: new Date("2026-06-01T00:04:00Z"),
        deletedByType: "user",
        deletedByUserId: userId,
        createdAt: new Date("2026-06-01T00:03:30Z"),
      },
    ]).returning();

    await recordAntigravitySwarmRequest(db, {
      companyId,
      issueId: targetIssueId,
      commentId: swarmComment!.id,
      userId,
    });
    await recordAntigravitySwarmRequest(db, {
      companyId,
      issueId: targetIssueId,
      commentId: otherUserComment!.id,
      userId,
    });
    await recordAntigravitySwarmRequest(db, {
      companyId,
      issueId: targetIssueId,
      commentId: agentComment!.id,
      userId,
    });

    await db.execute(sql`analyze issues, issue_comments, heartbeat_runs, activity_log, issue_labels, labels, "user"`);

    const app = createApp(companyId, userId);

    const warmup = await request(app).get(`/api/issues/${targetIdentifier}/comments`);
    expect(warmup.status).toBe(200);

    captured.length = 0;
    capture = true;
    const byIdentifierRes = await request(app).get(`/api/issues/${targetIdentifier}/comments`);
    capture = false;

    expect(byIdentifierRes.status).toBe(200);
    expect(byIdentifierRes.body.map((c: any) => c.id)).toEqual([
      deletedComment!.id,
      agentComment!.id,
      otherUserComment!.id,
      swarmComment!.id,
    ]);
    expect(byIdentifierRes.body.find((c: any) => c.id === swarmComment!.id)?.nativeCommand).toBe("swarm");
    expect(byIdentifierRes.body.find((c: any) => c.id === otherUserComment!.id)?.nativeCommand).toBeUndefined();
    expect(byIdentifierRes.body.find((c: any) => c.id === agentComment!.id)?.nativeCommand).toBeUndefined();
    expect(byIdentifierRes.body.find((c: any) => c.id === agentComment!.id)?.body).not.toContain("super-secret-staging-token-12345");
    expect(byIdentifierRes.body.find((c: any) => c.id === deletedComment!.id)?.body).toBe("");

    expect(captured.length).toBeLessThanOrEqual(6);
    expect(captured.some((entry) => /issue_labels|issue_watchdogs/.test(entry.query))).toBe(false);
    expect(captured.some((entry) => /^\s*select\s+"id"\s+from\s+"user"/i.test(entry.query))).toBe(false);

    for (const entry of captured) {
      const plan = await explainGeneric(entry.query, entry.parameters);
      expect(plan.seqScans.has("activity_log")).toBe(false);
      expect(plan.seqScans.has("heartbeat_runs")).toBe(false);
      expect(plan.seqScans.has("issue_comments")).toBe(false);
      expect(plan.rowsByRelation.get("activity_log") ?? 0).toBeLessThanOrEqual(50);
      expect(plan.rowsByRelation.get("heartbeat_runs") ?? 0).toBeLessThanOrEqual(50);
      expect(plan.rowsByRelation.get("issue_comments") ?? 0).toBeLessThanOrEqual(50);
    }

    captured.length = 0;
    capture = true;
    const byUuidRes = await request(app).get(`/api/issues/${targetIssueId}/comments`);
    capture = false;

    expect(byUuidRes.status).toBe(200);
    expect(byUuidRes.body).toEqual(byIdentifierRes.body);
    expect(captured.length).toBeLessThanOrEqual(6);

    await db.execute(sql`
      insert into issue_comments (company_id, issue_id, author_type, author_agent_id, body, created_at)
      select ${companyId}::uuid, ${targetIssueId}::uuid, 'agent', ${agentId}::uuid, 'Older target comment ' || n,
        '2026-05-01T00:00:00Z'::timestamptz + n * interval '1 second'
      from generate_series(1, 150) n
    `);
    await db.execute(sql`analyze issue_comments`);

    captured.length = 0;
    capture = true;
    const paginatedRes = await request(app).get(
      `/api/issues/${targetIdentifier}/comments?after=${swarmComment!.id}&order=asc&limit=2`,
    );
    capture = false;

    expect(paginatedRes.status).toBe(200);
    expect(paginatedRes.body.map((c: any) => c.id)).toEqual([otherUserComment!.id, agentComment!.id]);
    expect(captured.length).toBeLessThanOrEqual(6);
    expect(captured.some((entry) => /comment_anchor/i.test(entry.query))).toBe(true);
    for (const entry of captured) {
      const plan = await explainGeneric(entry.query, entry.parameters);
      expect(plan.seqScans.has("activity_log")).toBe(false);
      expect(plan.seqScans.has("heartbeat_runs")).toBe(false);
      expect(plan.seqScans.has("issue_comments")).toBe(false);
      expect(plan.rowsByRelation.get("activity_log") ?? 0).toBeLessThanOrEqual(50);
      expect(plan.rowsByRelation.get("heartbeat_runs") ?? 0).toBeLessThanOrEqual(50);
      expect(plan.rowsByRelation.get("issue_comments") ?? 0).toBeLessThanOrEqual(200);
    }

    const invalidCursorRes = await request(app).get(`/api/issues/${targetIdentifier}/comments?after=not-a-uuid`);
    expect(invalidCursorRes.status).toBe(200);
    expect(invalidCursorRes.body).toEqual([]);

    const missingCursorRes = await request(app).get(`/api/issues/${targetIdentifier}/comments?after=${randomUUID()}`);
    expect(missingCursorRes.status).toBe(200);
    expect(missingCursorRes.body).toEqual([]);

    const foreignApp = createApp(otherCompanyId, otherUserId);
    const crossTenantRes = await request(foreignApp).get(`/api/issues/${targetIdentifier}/comments`);
    expect(crossTenantRes.status).toBe(404);
  }, 120_000);
});
