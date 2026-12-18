import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@paperclipai/db/schema/index";
import { expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  issueComments,
  issueReadStates,
  issues,
  type Db,
} from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { errorHandler } from "../middleware/index.js";
import {
  describeEmbeddedPostgres,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("POST /api/issues/:id/read narrow lookup", () => {
  const ctx = useEmbeddedPostgres("paperclip-issue-read-perf-");

  function createObservedDb() {
    const queries: string[] = [];
    const observed = drizzle(ctx.db.$client, {
      schema,
      logger: {
        logQuery(query) {
          queries.push(query);
        },
      },
    }) as Db;
    return { observed, queries };
  }

  function createApp(
    db: Db,
    actor: BoardActor | Express.Request["actor"],
    overrides?: { getById?: ReturnType<typeof vi.fn>; getByIdentifier?: ReturnType<typeof vi.fn> },
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor as Express.Request["actor"];
      next();
    });
    const services = overrides
      ? {
          issueService: {
            ...issueService(db),
            ...(overrides.getById ? { getById: overrides.getById } : {}),
            ...(overrides.getByIdentifier ? { getByIdentifier: overrides.getByIdentifier } : {}),
          },
        }
      : undefined;
    app.use("/api", issueRoutes(db, {} as never, services as never));
    app.use(errorHandler);
    return app;
  }

  it("reads only narrow access columns via getReadAccessContextById for UUID and identifier without invoking svc.getById or svc.getByIdentifier", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "ReadPerf");
    const [task] = await ctx.db
      .insert(issues)
      .values({
        companyId: company.companyId,
        title: "Large task",
        description: "x".repeat(32_768),
        issueNumber: 42,
        identifier: "RDP-42",
      })
      .returning();

    const { observed, queries } = createObservedDb();
    const getByIdSpy = vi.fn(() => {
      throw new Error("svc.getById must not be called on POST /issues/:id/read");
    });
    const getByIdentifierSpy = vi.fn(() => {
      throw new Error("svc.getByIdentifier must not be called on POST /issues/:id/read");
    });
    const app = createApp(
      observed,
      { ...company.actor, source: "session" as const },
      { getById: getByIdSpy, getByIdentifier: getByIdentifierSpy },
    );

    queries.length = 0;
    const res = await request(app)
      .post(`/api/issues/${task.id}/read`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.issueId).toBe(task.id);
    expect(res.body.userId).toBe(company.actor.userId);
    expect(getByIdSpy).not.toHaveBeenCalled();
    expect(getByIdentifierSpy).not.toHaveBeenCalled();

    const uuidIssueSelects = queries.filter((q) => /select\b/i.test(q) && /\bfrom\s+"issues"/i.test(q));
    expect(uuidIssueSelects).toHaveLength(1);
    expect(uuidIssueSelects[0]).not.toContain('"description"');
    expect(uuidIssueSelects[0]).not.toContain("issue_labels");
    expect(uuidIssueSelects[0]).not.toContain("chat_message_links");
    expect(uuidIssueSelects[0]).not.toContain("issue_thread_interactions");

    queries.length = 0;
    const byIdRes = await request(app)
      .post(`/api/issues/${task.identifier}/read`)
      .send({});
    expect(byIdRes.status).toBe(200);
    expect(byIdRes.body.issueId).toBe(task.id);
    expect(getByIdSpy).not.toHaveBeenCalled();
    expect(getByIdentifierSpy).not.toHaveBeenCalled();

    const identIssueSelects = queries.filter((q) => /select\b/i.test(q) && /\bfrom\s+"issues"/i.test(q));
    expect(identIssueSelects.length).toBeGreaterThanOrEqual(1);
    for (const selectSql of identIssueSelects) {
      expect(selectSql).not.toContain('"description"');
      expect(selectSql).not.toContain("issue_labels");
      expect(selectSql).not.toContain("chat_message_links");
      expect(selectSql).not.toContain("issue_thread_interactions");
    }

    const activities = await ctx.db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, task.id), eq(activityLog.action, "issue.read_marked")));
    expect(activities).toHaveLength(2);
    expect(activities[0]?.actorId).toBe(company.actor.userId);
  });

  it("preserves identifier resolution, 404/403/400 ACL guards, and throughCommentId semantics", async () => {
    const companyA = await seedCompanyWithBoardAccess(ctx.db, "ReadAclA");
    const companyB = await seedCompanyWithBoardAccess(ctx.db, "ReadAclB");
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId: companyA.companyId, name: "Chat Agent", adapterType: "process" })
      .returning();

    const [regularTask] = await ctx.db
      .insert(issues)
      .values({
        companyId: companyA.companyId,
        title: "Identifier task",
        issueNumber: 7,
        identifier: "RAA-7",
      })
      .returning();
    const [foreignTask] = await ctx.db
      .insert(issues)
      .values({
        companyId: companyB.companyId,
        title: "Foreign tenant task",
      })
      .returning();
    const [otherPersonalTask] = await ctx.db
      .insert(issues)
      .values({
        companyId: companyA.companyId,
        title: "Other user dashboard",
        originKind: "responsibility_dashboard",
        originId: "other-user-id",
      })
      .returning();
    const [chatTask] = await ctx.db
      .insert(issues)
      .values({
        companyId: companyA.companyId,
        title: "Owned chat",
        assigneeAgentId: agent.id,
        conversationAgentId: agent.id,
        conversationUserId: companyA.actor.userId,
        conversationState: "active",
      })
      .returning();
    const commentCreatedAt = new Date("2026-03-15T12:34:56.789Z");
    const [chatComment] = await ctx.db
      .insert(issueComments)
      .values({
        companyId: companyA.companyId,
        issueId: chatTask.id,
        authorUserId: companyA.actor.userId,
        body: "Read up to here",
        createdAt: commentCreatedAt,
      })
      .returning();

    const boardApp = createApp(ctx.db, { ...companyA.actor, source: "session" as const });

    const byIdentifierRes = await request(boardApp)
      .post(`/api/issues/${regularTask.identifier}/read`)
      .send({});
    expect(byIdentifierRes.status).toBe(200);
    expect(byIdentifierRes.body.issueId).toBe(regularTask.id);

    const missingRes = await request(boardApp)
      .post(`/api/issues/${randomUUID()}/read`)
      .send({});
    expect(missingRes.status).toBe(404);
    expect(missingRes.body).toEqual({ error: "Issue not found" });

    const invalidIdRes = await request(boardApp)
      .post("/api/issues/not-a-valid-ref/read")
      .send({});
    expect(invalidIdRes.status).toBe(404);

    const crossTenantRes = await request(boardApp)
      .post(`/api/issues/${foreignTask.id}/read`)
      .send({});
    expect(crossTenantRes.status).toBe(404);

    const hiddenPersonalRes = await request(boardApp)
      .post(`/api/issues/${otherPersonalTask.id}/read`)
      .send({});
    expect(hiddenPersonalRes.status).toBe(404);

    const agentApp = createApp(ctx.db, {
      type: "agent",
      agentId: agent.id,
      companyId: companyA.companyId,
      source: "agent_key",
    });
    const agentRes = await request(agentApp)
      .post(`/api/issues/${regularTask.id}/read`)
      .send({});
    expect(agentRes.status).toBe(403);
    expect(agentRes.body).toEqual({ error: "User authentication required" });

    const noUserApp = createApp(ctx.db, {
      type: "board",
      userId: undefined,
      source: "local_implicit",
      companyIds: [companyA.companyId],
    });
    const noUserRes = await request(noUserApp)
      .post(`/api/issues/${regularTask.id}/read`)
      .send({});
    expect(noUserRes.status).toBe(403);
    expect(noUserRes.body).toEqual({ error: "User context required" });

    const invalidBodyRes = await request(boardApp)
      .post(`/api/issues/${regularTask.id}/read`)
      .send({ throughCommentId: "not-a-uuid" });
    expect(invalidBodyRes.status).toBe(400);

    const nonChatCommentRes = await request(boardApp)
      .post(`/api/issues/${regularTask.id}/read`)
      .send({ throughCommentId: chatComment.id });
    expect(nonChatCommentRes.status).toBe(403);

    const missingCommentRes = await request(boardApp)
      .post(`/api/issues/${chatTask.id}/read`)
      .send({ throughCommentId: randomUUID() });
    expect(missingCommentRes.status).toBe(404);

    const throughCommentRes = await request(boardApp)
      .post(`/api/issues/${chatTask.id}/read`)
      .send({ throughCommentId: chatComment.id });
    expect(throughCommentRes.status).toBe(200);
    expect(new Date(throughCommentRes.body.lastReadAt).toISOString()).toBe(commentCreatedAt.toISOString());

    const [persisted] = await ctx.db
      .select()
      .from(issueReadStates)
      .where(and(eq(issueReadStates.issueId, chatTask.id), eq(issueReadStates.userId, companyA.actor.userId!)));
    expect(persisted?.lastReadAt.toISOString()).toBe(commentCreatedAt.toISOString());
  });
});
