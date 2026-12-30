import { and, desc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  chatConversations,
  chatEndpoints,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAccessGrants,
  issueComments,
  issueLabels,
  issues,
  labels,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { issueReferenceService } from "../services/issue-references.js";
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

      meter.startLog();
      const minimalServiceBefore = meter.read();
      const minimalServiceUpdate = await svc.updateBase(
        issueId,
        { description: "Minimal service patch" },
      );
      const minimalServiceAfter = meter.read();
      const minimalServiceLog = meter.stopLog();
      expect(minimalServiceUpdate?.description).toBe("Minimal service patch");
      expect((minimalServiceUpdate as Record<string, unknown>)?.labels).toBeUndefined();
      expect((minimalServiceUpdate as Record<string, unknown>)?.labelIds).toBeUndefined();
      expect((minimalServiceUpdate as Record<string, unknown>)?.watchdog).toBeUndefined();
      expect(minimalServiceAfter.statements - minimalServiceBefore.statements).toBeGreaterThan(0);
      expect(minimalServiceAfter.waits - minimalServiceBefore.waits).toBeGreaterThan(0);
      expect(minimalServiceLog.some((s) => s.sql.includes("issue_labels"))).toBe(false);
      expect(minimalServiceLog.some((s) => isWatchdogEnrichmentQuery(s.sql))).toBe(false);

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

  it("preserves existing inbound and outbound relatedWork on full PATCH responses with a plain comment", async () => {
    const { companyId, userId, actor: boardActor } = await seedCompanyWithBoardAccess(
      ctx.db,
      "Patch Plain Comment Refs",
    );
    await ctx.db.insert(authUsers).values({
      id: userId,
      name: "Refs User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const refPrefix = `REF${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    const ref1 = `${refPrefix}-1`;
    const ref2 = `${refPrefix}-2`;
    const ref3 = `${refPrefix}-3`;
    const targetId = randomUUID();
    const subjectId = randomUUID();
    const sourceId = randomUUID();
    await ctx.db.insert(issues).values([
      {
        id: targetId,
        companyId,
        identifier: ref1,
        title: "Outbound Target",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
      },
      {
        id: subjectId,
        companyId,
        identifier: ref2,
        title: "Subject Issue",
        description: `Depends on ${ref1} for setup`,
        status: "todo",
        priority: "medium",
        assigneeUserId: userId,
        createdByUserId: userId,
      },
      {
        id: sourceId,
        companyId,
        identifier: ref3,
        title: "Inbound Source",
        description: `Tracks ${ref2} progress`,
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
      },
    ]);
    const refsSvc = issueReferenceService(ctx.db);
    await refsSvc.syncIssue(subjectId);
    await refsSvc.syncIssue(sourceId);

    const boardApp = routeAppWithActor(ctx.db, boardActor as Express.Request["actor"]);
    const patchRes = await request(boardApp)
      .patch(`/api/issues/${subjectId}`)
      .send({ status: "in_progress", comment: "Plain progress update without tokens" })
      .expect(200);

    expect(patchRes.body.status).toBe("in_progress");
    expect(patchRes.body.relatedWork.outbound).toHaveLength(1);
    expect(patchRes.body.relatedWork.outbound[0].issue.id).toBe(targetId);
    expect(patchRes.body.relatedWork.inbound).toHaveLength(1);
    expect(patchRes.body.relatedWork.inbound[0].issue.id).toBe(sourceId);
    expect(patchRes.body.referencedIssueIdentifiers).toEqual([ref1]);

    const [commentActivity] = await ctx.db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityId, subjectId),
          eq(activityLog.action, "issue.comment_added"),
        ),
      )
      .orderBy(desc(activityLog.createdAt))
      .limit(1);
    expect(commentActivity?.details).toMatchObject({
      currentReferencedIssues: [expect.objectContaining({ id: targetId, identifier: ref1 })],
    });
  });

  it("loads externalConversationState before steering on POST comments and skips goal steering on active external conversations", async () => {
    const { companyId, userId, actor: boardActor } = await seedCompanyWithBoardAccess(
      ctx.db,
      "External State Steering",
    );
    await ctx.db.insert(authUsers).values({
      id: userId,
      name: "Board User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const keySuffix = randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase();
    const externalIdentifier = `EXT${keySuffix}-1`;
    const internalIdentifier = `INT${keySuffix}-1`;
    const warmupIdentifier = `WRM${keySuffix}-1`;
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    const externalIssueId = randomUUID();
    const internalIssueId = randomUUID();
    const warmupIssueId = randomUUID();
    await ctx.db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Ext Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });
    await ctx.db.insert(issues).values([
      {
        id: externalIssueId,
        companyId,
        identifier: externalIdentifier,
        title: "Slack Conversation Issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        createdByUserId: userId,
      },
      {
        id: internalIssueId,
        companyId,
        identifier: internalIdentifier,
        title: "Internal Issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        createdByUserId: userId,
      },
      {
        id: warmupIssueId,
        companyId,
        identifier: warmupIdentifier,
        title: "Unassigned Warmup Issue",
        status: "backlog",
        priority: "medium",
        createdByUserId: userId,
      },
    ]);
    await ctx.db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Slack Test App",
      type: "chat",
    });
    await ctx.db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Slack Test Connection",
      uid: `slack-conn-${connectionId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    await ctx.db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      provider: "slack",
      publicId: `slack-${endpointId}`,
      assignedAgentId: agentId,
      status: "active",
    });
    await ctx.db.insert(chatConversations).values({
      companyId,
      endpointId,
      issueId: externalIssueId,
      externalConversationId: "C123456",
      externalLabel: "#general",
      state: "active",
    });

    const freshDb = createDb(ctx.connectionString);
    const meter = meterDatabaseStatements(freshDb, ctx.connectionString);
    try {
      const boardApp = routeAppWithActor(freshDb, boardActor as Express.Request["actor"]);
      const svc = issueService(freshDb);
      const baseExt = await svc.getBaseById(externalIssueId);
      expect((baseExt as Record<string, unknown>)?.externalConversationState).toBeUndefined();

      await request(boardApp)
        .post(`/api/issues/${warmupIssueId}/comments`)
        .send({ body: "Warmup board comment" })
        .expect(201);

      meter.startLog();
      const extBefore = meter.read();
      const extRes = await request(boardApp)
        .post(`/api/issues/${externalIssueId}/comments`)
        .send({ body: "Please adjust the external thread response" })
        .expect(201);
      const extAfter = meter.read();
      const extLog = meter.stopLog();

      expect(extRes.status).toBe(201);
      expect(extAfter.statements - extBefore.statements).toBeGreaterThan(0);
      expect(extAfter.waits - extBefore.waits).toBeGreaterThan(0);
      const extSql = extLog.map((entry) => entry.sql);
      expect(extSql.some((s) => s.includes("chat_conversations"))).toBe(true);
      expect(extSql.some((s) => s.includes('left join "agents"'))).toBe(false);

      await vi.waitFor(async () => {
        const [wakeRun] = await freshDb
          .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, companyId),
              eq(heartbeatRuns.agentId, agentId),
            ),
          )
          .orderBy(desc(heartbeatRuns.createdAt))
          .limit(1);
        expect(wakeRun?.contextSnapshot).toMatchObject({
          issueId: externalIssueId,
          taskKey: externalIdentifier,
        });
      });

      const intDb = createDb(ctx.connectionString);
      const intMeter = meterDatabaseStatements(intDb, ctx.connectionString);
      try {
        const intBoardApp = routeAppWithActor(intDb, boardActor as Express.Request["actor"]);
        intMeter.startLog();
        await request(intBoardApp)
          .post(`/api/issues/${internalIssueId}/comments`)
          .send({ body: "Please check internal goal" })
          .expect(201);
        const intLog = intMeter.stopLog();
        expect(intLog.some((s) => s.sql.includes('left join "agents"'))).toBe(true);
      } finally {
        intMeter.uninstall();
        await intDb.$client.end({ timeout: 1 });
      }

      const faultDb = createDb(ctx.connectionString);
      const faultMeter = meterDatabaseStatements(faultDb, ctx.connectionString);
      try {
        const faultBoardApp = routeAppWithActor(faultDb, boardActor as Express.Request["actor"]);
        const countExternalRuns = async () => {
          const rows = await faultDb
            .select({ id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot })
            .from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
          return rows.filter(
            (row) => (row.contextSnapshot as { issueId?: string } | null)?.issueId === externalIssueId,
          ).length;
        };
        const externalRunsBeforeFault = await countExternalRuns();
        let faultIntercepted = false;
        const session = (faultDb as unknown as { session: { prepareQuery: (...args: unknown[]) => { execute: (...args: unknown[]) => Promise<unknown> } } }).session;
        const origPrepare = session.prepareQuery;
        session.prepareQuery = (query: unknown, ...rest: unknown[]) => {
          const prepared = origPrepare.call(session, query, ...rest);
          const sqlText = (query as { sql?: string })?.sql ?? "";
          if (sqlText.includes("chat_conversations")) {
            const origExec = prepared.execute.bind(prepared);
            void origExec;
            prepared.execute = async () => {
              faultIntercepted = true;
              throw new Error("simulated chat_conversations lookup failure");
            };
          }
          return prepared;
        };
        faultMeter.startLog();
        const faultBefore = faultMeter.read();
        try {
          const faultRes = await request(faultBoardApp)
            .post(`/api/issues/${externalIssueId}/comments`)
            .send({ body: "Do not steer or fork session on lookup failure" });
          expect(faultRes.status).toBeGreaterThanOrEqual(500);
        } finally {
          session.prepareQuery = origPrepare;
        }
        const faultAfter = faultMeter.read();
        const faultLog = faultMeter.stopLog();
        expect(faultIntercepted).toBe(true);
        expect(faultAfter.statements - faultBefore.statements).toBeGreaterThan(0);
        expect(faultLog.some((s) => s.sql.includes('from "issues"'))).toBe(true);
        expect(faultLog.some((s) => s.sql.includes('left join "agents"'))).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 50));
        const externalRunsAfterFault = await countExternalRuns();
        expect(externalRunsAfterFault).toBe(externalRunsBeforeFault);
      } finally {
        faultMeter.uninstall();
        await faultDb.$client.end({ timeout: 1 });
      }
    } finally {
      meter.uninstall();
      await freshDb.$client.end({ timeout: 1 });
    }
  });
});
