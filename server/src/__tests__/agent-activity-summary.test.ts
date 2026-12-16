import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  companySkills,
  companySkillSources,
  createDb,
  issues,
  projectMemberships,
  projectSkillSources,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { activityService } from "../services/activity.js";
import { countAgentActivitySince } from "../services/agent-activity-summary.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { skillAccessRequestContext, withSkillActor } from "../services/skill-access.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres agent activity summary tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("agent activity summary", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-activity-summary-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(projectSkillSources);
    await db.delete(companySkills);
    await db.delete(companySkillSources);
    await db.delete(issues);
    await db.delete(projectMemberships);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use(skillAccessRequestContext);
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedCompanyAndAgent(name = "Summary Co", prefix = "SUM") {
    const [company] = await db
      .insert(companies)
      .values({ name, issuePrefix: prefix })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({ companyId: company!.id, name: `${name} Bot`, role: "engineer" })
      .returning();
    return { company: company!, agent: agent! };
  }

  it("matches activityService.list visibility across issues, private projects, conversations, skills, cases, and time windows", async () => {
    const { company, agent } = await seedCompanyAndAgent("Parity Co", "PAR");
    const [otherAgent] = await db
      .insert(agents)
      .values({ companyId: company.id, name: "Other Bot", role: "engineer" })
      .returning();

    const viewerUserId = "user-viewer";
    const otherUserId = "user-other";
    await db.insert(companyMemberships).values([
      {
        companyId: company.id,
        principalType: "user",
        principalId: viewerUserId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId: company.id,
        principalType: "user",
        principalId: otherUserId,
        status: "active",
        membershipRole: "member",
      },
    ]);

    const [publicProject] = await db
      .insert(projects)
      .values({ companyId: company.id, name: "Public Project", visibility: "open" })
      .returning();
    const [restrictedProject] = await db
      .insert(projects)
      .values({ companyId: company.id, name: "Restricted Project", visibility: "private" })
      .returning();

    const [visibleIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        projectId: publicProject!.id,
        title: "Visible Issue",
        status: "todo",
      })
      .returning();
    const [hiddenIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        projectId: publicProject!.id,
        title: "Hidden Issue",
        status: "todo",
        hiddenAt: new Date(),
      })
      .returning();
    const [restrictedIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        projectId: restrictedProject!.id,
        title: "Restricted Issue",
        status: "todo",
      })
      .returning();
    const [otherPersonalConversation] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Other Personal Conversation",
        status: "todo",
        originKind: "responsibility_bar",
        responsibleUserId: otherUserId,
      })
      .returning();
    const [ownPersonalConversation] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Own Personal Conversation",
        status: "todo",
        originKind: "responsibility_bar",
        responsibleUserId: viewerUserId,
      })
      .returning();

    const [restrictedSkillSource] = await db
      .insert(companySkillSources)
      .values({
        companyId: company.id,
        repositoryUrl: "https://example.test/restricted",
        fullName: "example/restricted",
        trackingRef: "main",
        accessScope: "projects",
      })
      .returning();
    await db.insert(projectSkillSources).values({
      companyId: company.id,
      projectId: restrictedProject!.id,
      sourceId: restrictedSkillSource!.id,
      repositoryUrl: "https://example.test/restricted",
      trackingRef: "main",
      active: true,
      status: "ready",
    });
    const [restrictedSkill] = await db
      .insert(companySkills)
      .values({
        companyId: company.id,
        key: "company/restricted/skill",
        slug: "restricted-skill",
        name: "Restricted Skill",
        markdown: "# Restricted",
        sourceType: "github",
        accessSourceId: restrictedSkillSource!.id,
      })
      .returning();

    const now = Date.now();
    const since = new Date(now - 7 * 24 * 60 * 60 * 1000);
    const inWindow = new Date(now - 60 * 60 * 1000);
    const beforeWindow = new Date(now - 10 * 24 * 60 * 60 * 1000);

    await db.insert(activityLog).values([
      // 1. Visible issue in window -> COUNTED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: "issue.updated",
        entityType: "issue",
        entityId: visibleIssue!.id,
        createdAt: inWindow,
      },
      // 2. Non-issue agent event in window -> COUNTED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: "agent.status_changed",
        entityType: "agent",
        entityId: agent.id,
        createdAt: inWindow,
      },
      // 3. Viewer's own personal conversation in window -> COUNTED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: ownPersonalConversation!.id,
        createdAt: inWindow,
      },
      // 4. Older event before `since` -> EXCLUDED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: "agent.status_changed",
        entityType: "agent",
        entityId: agent.id,
        createdAt: beforeWindow,
      },
      // 5. Hidden issue -> EXCLUDED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: "issue.updated",
        entityType: "issue",
        entityId: hiddenIssue!.id,
        createdAt: inWindow,
      },
      // 6. Restricted project issue -> EXCLUDED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: "issue.updated",
        entityType: "issue",
        entityId: restrictedIssue!.id,
        createdAt: inWindow,
      },
      // 7. Other user's personal conversation -> EXCLUDED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: otherPersonalConversation!.id,
        createdAt: inWindow,
      },
      // 8. Restricted project skill -> EXCLUDED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: "company.skill_updated",
        entityType: "company_skill",
        entityId: restrictedSkill!.id,
        createdAt: inWindow,
      },
      // 9. Case entity -> EXCLUDED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: "case.updated",
        entityType: "case",
        entityId: randomUUID(),
        createdAt: inWindow,
      },
      // 10. Different agent -> EXCLUDED
      {
        companyId: company.id,
        actorType: "agent",
        actorId: otherAgent!.id,
        agentId: otherAgent!.id,
        action: "agent.status_changed",
        entityType: "agent",
        entityId: otherAgent!.id,
        createdAt: inWindow,
      },
    ]);

    const viewerActor: Express.Request["actor"] = {
      type: "board",
      userId: viewerUserId,
      companyIds: [company.id],
      source: "session",
      isInstanceAdmin: false,
    };

    const [summary, listedInWindow] = await withSkillActor(viewerActor, async () => {
      const readCondition = await issueReadSqlCondition(db, viewerActor);
      const count = await countAgentActivitySince(db, {
        companyId: company.id,
        agentId: agent.id,
        since,
        cap: 200,
        readCondition,
        dashboardUserId: viewerUserId,
      });
      const listed = await activityService(db).list({
        companyId: company.id,
        agentId: agent.id,
        limit: 200,
        readCondition,
        dashboardUserId: viewerUserId,
      });
      return [count, listed.filter((row) => row.createdAt.getTime() >= since.getTime())] as const;
    });

    expect(summary).toEqual({ count: 3, capped: false });
    expect(listedInWindow).toHaveLength(3);
  });

  it("returns exact count up to cap and capped=true only when more than cap events match", async () => {
    const { company, agent } = await seedCompanyAndAgent("Cap Co", "CAP");
    const now = Date.now();
    const since = new Date(now - 7 * 24 * 60 * 60 * 1000);
    const inWindow = new Date(now - 60_000);

    await db.insert(activityLog).values(
      Array.from({ length: 5 }, (_, index) => ({
        companyId: company.id,
        actorType: "agent",
        actorId: agent.id,
        agentId: agent.id,
        action: `agent.event_${index}`,
        entityType: "agent",
        entityId: agent.id,
        createdAt: inWindow,
      })),
    );

    const exact = await countAgentActivitySince(db, {
      companyId: company.id,
      agentId: agent.id,
      since,
      cap: 5,
    });
    expect(exact).toEqual({ count: 5, capped: false });

    const capped = await countAgentActivitySince(db, {
      companyId: company.id,
      agentId: agent.id,
      since,
      cap: 4,
    });
    expect(capped).toEqual({ count: 4, capped: true });
  });

  it("enforces authz, cross-company isolation, and query validation on GET /api/agents/:id/activity-summary", async () => {
    const { company: companyA, agent: agentA } = await seedCompanyAndAgent("Alpha Co", "ALP");
    const { company: companyB } = await seedCompanyAndAgent("Beta Co", "BET");
    const now = Date.now();
    const sinceIso = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();

    await db.insert(activityLog).values([
      {
        companyId: companyA.id,
        actorType: "agent",
        actorId: agentA.id,
        agentId: agentA.id,
        action: "agent.status_changed",
        entityType: "agent",
        entityId: agentA.id,
        createdAt: new Date(now - 10_000),
      },
      {
        companyId: companyA.id,
        actorType: "agent",
        actorId: agentA.id,
        agentId: agentA.id,
        action: "agent.status_changed",
        entityType: "agent",
        entityId: agentA.id,
        createdAt: new Date(now - 5_000),
      },
    ]);

    // 401 unauthenticated
    const anonApp = createApp({ type: "none", source: "none" });
    const anonRes = await request(anonApp)
      .get(`/api/agents/${agentA.id}/activity-summary`)
      .query({ since: sinceIso, cap: "200" });
    expect(anonRes.status).toBe(401);

    // 404 cross-company (no existence oracle)
    const otherCompanyApp = createApp({
      type: "board",
      userId: "user-beta",
      companyIds: [companyB.id],
      source: "session",
      isInstanceAdmin: false,
    });
    const crossRes = await request(otherCompanyApp)
      .get(`/api/agents/${agentA.id}/activity-summary`)
      .query({ since: sinceIso, cap: "200" });
    expect(crossRes.status).toBe(404);

    // 403 when actor is a restricted (low_trust_review) agent without company_scope:read
    const [restrictedAgent] = await db
      .insert(agents)
      .values({
        companyId: companyA.id,
        name: "Restricted Bot",
        role: "engineer",
        permissions: { trustPreset: "low_trust_review" },
      })
      .returning();
    const restrictedAgentApp = createApp({
      type: "agent",
      agentId: restrictedAgent!.id,
      companyId: companyA.id,
      source: "agent_jwt",
      runId: randomUUID(),
    });
    const forbiddenRes = await request(restrictedAgentApp)
      .get(`/api/agents/${restrictedAgent!.id}/activity-summary`)
      .query({ since: sinceIso, cap: "200" });
    expect(forbiddenRes.status).toBe(403);

    // 400 on missing/invalid since or invalid cap
    const boardApp = createApp({
      type: "board",
      userId: "user-alpha",
      companyIds: [companyA.id],
      source: "session",
      isInstanceAdmin: true,
    });
    const missingSinceRes = await request(boardApp)
      .get(`/api/agents/${agentA.id}/activity-summary`);
    expect(missingSinceRes.status).toBe(400);

    const badSinceRes = await request(boardApp)
      .get(`/api/agents/${agentA.id}/activity-summary`)
      .query({ since: "not-a-timestamp" });
    expect(badSinceRes.status).toBe(400);

    const badCapRes = await request(boardApp)
      .get(`/api/agents/${agentA.id}/activity-summary`)
      .query({ since: sinceIso, cap: "501" });
    expect(badCapRes.status).toBe(400);

    const zeroCapRes = await request(boardApp)
      .get(`/api/agents/${agentA.id}/activity-summary`)
      .query({ since: sinceIso, cap: "0" });
    expect(zeroCapRes.status).toBe(400);

    // 200 happy path (uncapped and capped)
    const okRes = await request(boardApp)
      .get(`/api/agents/${agentA.id}/activity-summary`)
      .query({ since: sinceIso, cap: "200" });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ count: 2, capped: false });

    const cappedRes = await request(boardApp)
      .get(`/api/agents/${agentA.id}/activity-summary`)
      .query({ since: sinceIso, cap: "1" });
    expect(cappedRes.status).toBe(200);
    expect(cappedRes.body).toEqual({ count: 1, capped: true });
  });
});
