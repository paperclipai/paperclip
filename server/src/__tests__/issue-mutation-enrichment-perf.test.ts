import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { expect, it } from "vitest";
import {
  agents,
  authUsers,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAccessGrants,
  issueComments,
  issueLabels,
  issues,
  labels,
} from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { errorHandler } from "../middleware/index.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  describeEmbeddedPostgres,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

function routeAppWithActor(
  db: ReturnType<typeof createDb>,
  actor: Express.Request["actor"],
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", issueRoutes(db, {} as never));
  app.use(errorHandler);
  return app;
}

const isWatchdogEnrichmentQuery = (sql: string) => {
  if (!sql.includes("issue_watchdogs")) return false;
  const whereIndex = sql.indexOf(" where ");
  if (whereIndex === -1) return false;
  const issueIdIndex = sql.indexOf('"issue_id"', whereIndex);
  const statusIndex = sql.indexOf('"status"', whereIndex);
  return issueIdIndex !== -1 && statusIndex !== -1 && issueIdIndex < statusIndex;
};

describeEmbeddedPostgres("issue mutation enrichment and reference fast paths", () => {
  const ctx = useEmbeddedPostgres("paperclip-issue-mut-perf-");

  it("skips enriched joins, duplicate access checks, and reference scans on plain comments and minimal PATCH", async () => {
    const { companyId, userId, actor: boardActor } = await seedCompanyWithBoardAccess(
      ctx.db,
      "Mutation Perf",
    );
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const labelId = randomUUID();

    await ctx.db.insert(authUsers).values({
      id: userId,
      name: "Perf User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await ctx.db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Perf Agent",
      role: "engineer",
      status: "running",
      adapterType: "process",
    });
    await ctx.db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
    });
    await ctx.db.insert(companyMemberships).values({
      companyId,
      principalType: "agent",
      principalId: agentId,
      status: "active",
      membershipRole: "member",
      updatedAt: new Date(),
    });
    await ctx.db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Perf Target Issue",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      createdByUserId: userId,
      responsibleUserId: userId,
    });
    await ctx.db.insert(issueAccessGrants).values({
      issueId,
      subjectType: "agent",
      subjectId: agentId,
      source: "assignment",
    });
    await ctx.db.insert(labels).values({
      id: labelId,
      companyId,
      name: "perf",
      color: "#112233",
    });
    await ctx.db.insert(issueLabels).values({
      companyId,
      issueId,
      labelId,
    });

    const agentActor: Express.Request["actor"] = {
      type: "agent",
      source: "agent_jwt",
      agentId,
      companyId,
      runId,
      onBehalfOfUserId: userId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }],
    };

    const freshDb = createDb(ctx.connectionString);
    const meter = meterDatabaseStatements(freshDb, ctx.connectionString);
    try {
      const svc = issueService(freshDb);
      meter.startLog();
      const baseBefore = meter.read();
      const baseRow = await svc.getBaseById(issueId);
      const baseAfter = meter.read();
      const baseLog = meter.stopLog();

      meter.startLog();
      const fullBefore = meter.read();
      const fullRow = await svc.getById(issueId);
      const fullAfter = meter.read();
      const fullLog = meter.stopLog();

      expect(baseRow?.id).toBe(issueId);
      expect(baseRow?.title).toBe("Perf Target Issue");
      expect((baseRow as Record<string, unknown>)?.externalConversationState).toBeUndefined();
      expect((baseRow as Record<string, unknown>)?.displayStatus).toBeUndefined();
      expect(baseAfter.statements - baseBefore.statements).toBe(1);
      expect(baseAfter.waits - baseBefore.waits).toBe(1);
      expect(baseLog.some((s) => s.sql.includes("issue_labels"))).toBe(false);
      expect(baseLog.some((s) => s.sql.includes("issue_watchdogs"))).toBe(false);
      expect(fullRow?.id).toBe(issueId);
      expect(fullAfter.statements - fullBefore.statements).toBeGreaterThan(baseAfter.statements - baseBefore.statements);
      expect(fullLog.some((s) => s.sql.includes("issue_labels"))).toBe(true);
      expect(fullLog.some((s) => isWatchdogEnrichmentQuery(s.sql))).toBe(true);
      expect(fullLog.some((s) => s.sql.includes('from "issues"') && s.sql.includes("issue_recovery_actions"))).toBe(true);
      expect(fullLog.some((s) => s.sql.includes('from "issues"') && s.sql.includes("chat_publications"))).toBe(true);

      const agentApp = routeAppWithActor(freshDb, agentActor);
      const boardApp = routeAppWithActor(freshDb, boardActor as Express.Request["actor"]);

      const warmupComment = await request(agentApp)
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Warmup plain comment without references" });
      expect(warmupComment.status, `${JSON.stringify(warmupComment.body)} :: ${warmupComment.headers["x-test-error"] ?? ""}`).toBe(201);

      meter.startLog();
      const commentBefore = meter.read();
      const commentRes = await request(agentApp)
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Plain status note with zero ticket references" })
        .expect(201);
      const commentAfter = meter.read();
      const commentLog = meter.stopLog();

      expect(commentRes.body.body).toBe("Plain status note with zero ticket references");
      const commentStatements = commentLog.map((entry) => entry.sql);
      expect(commentStatements.filter((s) => s.includes("issue_reference_mentions"))).toHaveLength(0);
      expect(commentStatements.filter((s) => s.includes('from "issues"') && s.includes("issue_recovery_actions"))).toHaveLength(0);
      expect(commentStatements.filter(isWatchdogEnrichmentQuery)).toHaveLength(0);
      expect(commentStatements.filter((s) => s.includes("issue_labels"))).toHaveLength(0);
      expect(commentStatements.filter((s) => s.includes('from "issues"') && s.includes("chat_publications"))).toHaveLength(0);
      expect(commentAfter.statements - commentBefore.statements).toBeGreaterThan(0);
      expect(commentAfter.waits - commentBefore.waits).toBeGreaterThan(0);

      meter.startLog();
      const patchMinimalBefore = meter.read();
      const patchMinimalRes = await request(agentApp)
        .patch(`/api/issues/${issueId}`)
        .set("Prefer", "return=minimal")
        .send({ priority: "high" })
        .expect(200);
      const patchMinimalAfter = meter.read();
      const patchMinimalLog = meter.stopLog();

      expect(patchMinimalRes.headers["preference-applied"]).toBe("return=minimal");
      expect(patchMinimalRes.body).toMatchObject({
        id: issueId,
        changes: expect.objectContaining({
          priority: { from: "medium", to: "high" },
        }),
      });
      const patchMinimalStatements = patchMinimalLog.map((entry) => entry.sql);
      expect(patchMinimalStatements.filter((s) => s.includes("issue_reference_mentions"))).toHaveLength(0);
      expect(patchMinimalStatements.filter((s) => s.includes('from "issues"') && s.includes("issue_recovery_actions"))).toHaveLength(0);
      expect(patchMinimalStatements.filter(isWatchdogEnrichmentQuery)).toHaveLength(0);
      expect(patchMinimalStatements.filter((s) => s.includes("issue_labels"))).toHaveLength(0);
      expect(patchMinimalStatements.filter((s) => s.includes("chat_publications"))).toHaveLength(0);

      meter.startLog();
      const patchFullBefore = meter.read();
      const patchFullRes = await request(agentApp)
        .patch(`/api/issues/${issueId}`)
        .send({ priority: "critical" })
        .expect(200);
      const patchFullAfter = meter.read();
      const patchFullLog = meter.stopLog();

      expect(patchFullRes.body.id).toBe(issueId);
      expect(patchFullRes.body.priority).toBe("critical");
      expect(patchFullRes.body.labelIds).toEqual([labelId]);
      expect(patchFullAfter.statements - patchFullBefore.statements).toBeGreaterThan(
        patchMinimalAfter.statements - patchMinimalBefore.statements,
      );
      expect(patchFullLog.some((s) => s.sql.includes("issue_labels"))).toBe(true);
      expect(patchFullLog.some((s) => isWatchdogEnrichmentQuery(s.sql))).toBe(true);

      const minimalServiceUpdate = await svc.update(
        issueId,
        { description: "Minimal service patch" },
        { includeLabelsAndWatchdog: false },
      );
      expect(minimalServiceUpdate?.description).toBe("Minimal service patch");
      expect(minimalServiceUpdate?.labelIds).toEqual([]);

      const commentRows = await freshDb
        .select({ body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(commentRows.length).toBeGreaterThanOrEqual(2);

      const boardMinimalRes = await request(boardApp)
        .patch(`/api/issues/${issueId}`)
        .set("Prefer", "return=minimal")
        .send({ priority: "low" })
        .expect(200);
      expect(boardMinimalRes.headers["preference-applied"]).toBe("return=minimal");
      expect(boardMinimalRes.body.changes.priority).toEqual({ from: "critical", to: "low" });
    } finally {
      meter.uninstall();
      await freshDb.$client.end({ timeout: 1 });
    }
  });
});
