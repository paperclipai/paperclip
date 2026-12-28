import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, companyMemberships, createDb, environments, folders, goals, heartbeatRuns, issues, issueThreadInteractions, projectAccessMembers, projectContextItems, projectGoals, projects, projectWorkspaces } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { folderRoutes } from "../routes/folders.js";
import { goalRoutes } from "../routes/goals.js";
import { projectRoutes } from "../routes/projects.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres project list archived tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

function boardActor(companyId: string): Express.Request["actor"] {
  return {
    type: "board",
    userId: "user-1",
    source: "session",
    isInstanceAdmin: true,
    companyIds: [companyId],
    memberships: [{ companyId, membershipRole: "admin", status: "active" }],
  };
}

function createApp(db: ReturnType<typeof createDb>, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", projectRoutes(db));
  app.use("/api", goalRoutes(db));
  app.use("/api", folderRoutes(db));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("project list archived route defaults", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-projects-list-archived-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueThreadInteractions);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(projects);
    await db.delete(folders);
    await db.delete(goals);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const activeProjectId = randomUUID();
    const archivedProjectId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values([
      { id: activeProjectId, companyId, name: "Active Project", status: "in_progress" },
      {
        id: archivedProjectId,
        companyId,
        name: "Archived Project",
        status: "completed",
        archivedAt: new Date(),
      },
    ]);

    return { activeProjectId, archivedProjectId, companyId };
  }

  it("omits archived projects by default", async () => {
    const { activeProjectId, archivedProjectId, companyId } = await seed();
    const app = createApp(db, boardActor(companyId));

    const res = await request(app).get(`/api/companies/${companyId}/projects`);

    expect(res.status).toBe(200);
    expect(res.body.map((project: { id: string }) => project.id)).toEqual([activeProjectId]);
    expect(res.body.map((project: { id: string }) => project.id)).not.toContain(archivedProjectId);
  });

  it("includes archived projects when includeArchived is true", async () => {
    const { activeProjectId, archivedProjectId, companyId } = await seed();
    const app = createApp(db, boardActor(companyId));

    const res = await request(app).get(`/api/companies/${companyId}/projects?includeArchived=true`);

    expect(res.status).toBe(200);
    expect(res.body.map((project: { id: string }) => project.id).sort()).toEqual([activeProjectId, archivedProjectId].sort());
  });

  it("omits the database-only legacy environment from the DELETE response", async () => {
    const { activeProjectId, companyId } = await seed();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "user-1",
      status: "active", membershipRole: "operator" });
    const [environment] = await db.insert(environments).values({ name: randomUUID(), driver: "ssh" }).returning();
    await db.update(projects).set({ legacyEnvironmentId: environment.id }).where(eq(projects.id, activeProjectId));
    const app = createApp(db, boardActor(companyId));
    const res = await request(app).delete(`/api/projects/${activeProjectId}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(activeProjectId);
    expect(res.body).not.toHaveProperty("legacyEnvironmentId");
    expect(res.body).not.toHaveProperty("environmentId");
  });

  it("deletes a project for an agent only after a person accepts its card", async () => {
    const { activeProjectId, archivedProjectId, companyId } = await seed();
    const agentId = randomUUID(), issueId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Clean up", status: "in_progress", workMode: "standard", assigneeAgentId: agentId });
    const app = async () => {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "running", contextSnapshot: { issueId } });
      return createApp(db, { type: "agent", agentId, companyId, runId, source: "agent_jwt" });
    };
    const cards = () => db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issueId));
    const remains = async (id: string) => (await db.select().from(projects).where(eq(projects.id, id))).length === 1;
    const answer = (id: string, status: string, resolvedByUserId: string | null) =>
      db.update(issueThreadInteractions).set({ status, resolvedByUserId, resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, id));

    const first = await app();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = await request(first).delete(`/api/projects/${activeProjectId}`);
      expect(refused.status).toBe(409);
      expect(refused.body.details).toMatchObject({ code: "delete_confirmation_required", status: "awaiting_confirmation" });
    }
    const [card] = await cards();
    expect(await cards()).toHaveLength(1);
    expect(card).toMatchObject({ status: "pending", effectiveResolverPolicy: "human_only", payload: { prompt: 'Delete the project "Active Project" permanently?' } });

    await answer(card.id, "rejected", "user-1");
    expect((await request(first).delete(`/api/projects/${activeProjectId}`)).body.details.status).toBe("declined");
    await answer(card.id, "accepted", null);
    expect((await request(first).delete(`/api/projects/${activeProjectId}`)).status).toBe(409);
    expect(await remains(activeProjectId)).toBe(true);

    await answer(card.id, "accepted", "user-1");
    await db.delete(issueThreadInteractions).where(eq(issueThreadInteractions.status, "pending"));
    const next = await app();
    expect((await request(next).delete(`/api/projects/${archivedProjectId}`)).status).toBe(409);
    expect(await remains(archivedProjectId)).toBe(true);
    expect((await request(next).delete(`/api/projects/${activeProjectId}`)).status).toBe(200);
    expect(await remains(activeProjectId)).toBe(false);
  });

  it("ignores an accepted card that an agent worded itself, and asks again after a rename", async () => {
    const { activeProjectId, companyId } = await seed();
    const agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Clean up", status: "in_progress", workMode: "standard", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "running", contextSnapshot: { issueId } });
    const app = createApp(db, { type: "agent", agentId, companyId, runId, source: "agent_jwt" });
    const accept = (id: string) => db.update(issueThreadInteractions)
      .set({ status: "accepted", resolvedByUserId: "user-1", resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, id));
    const disguised = await issueThreadInteractionService(db).create({ id: issueId, companyId }, {
      kind: "request_confirmation", continuationPolicy: "wake_assignee", resolverPolicy: "human_only", sourceRunId: runId,
      payload: { version: 1, prompt: "Shall I tidy the notes?", target: { type: "custom", key: `permanent-delete:project:${activeProjectId}`, label: "Notes" } },
    }, { agentId });
    await accept(disguised.id);
    const refused = await request(app).delete(`/api/projects/${activeProjectId}`);
    expect(refused.status).toBe(409);
    expect(refused.body.details.confirmationId).not.toBe(disguised.id);

    await accept(refused.body.details.confirmationId);
    await db.update(projects).set({ name: "Renamed" }).where(eq(projects.id, activeProjectId));
    const renamed = await request(app).delete(`/api/projects/${activeProjectId}`);
    expect(renamed.status).toBe(409);
    await accept(renamed.body.details.confirmationId);
    expect((await request(app).delete(`/api/projects/${activeProjectId}`)).status).toBe(200);
  });

  it("asks for goals, folders, workspaces and project items too", async () => {
    const { activeProjectId, companyId } = await seed();
    const agentId = randomUUID(), issueId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "ceo", adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: { canCreateAgents: true } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Clean up", status: "in_progress", workMode: "standard", assigneeAgentId: agentId });
    const run = async () => {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "running", contextSnapshot: { issueId } });
      return createApp(db, { type: "agent", agentId, companyId, runId, source: "agent_jwt" });
    };
    const [goal] = await db.insert(goals).values({ companyId, title: "Grow" }).returning();
    const [folder] = await db.insert(folders).values({ companyId, kind: "routine", name: "Weekly", slug: "weekly" }).returning();
    const [workspace] = await db.insert(projectWorkspaces).values({ companyId, projectId: activeProjectId, name: "Site", cwd: "/tmp/site" }).returning();
    const [item] = await db.insert(projectContextItems).values({ companyId, projectId: activeProjectId, kind: "file", title: "Brief.pdf" }).returning();
    for (const { path, card, table, id } of [
      { path: `goals/${goal.id}`, card: 'goal "Grow"', table: goals, id: goal.id },
      { path: `companies/${companyId}/folders/${folder.id}`, card: 'folder "Weekly"', table: folders, id: folder.id },
      { path: `projects/${activeProjectId}/workspaces/${workspace.id}`, card: 'project workspace "Site"', table: projectWorkspaces, id: workspace.id },
      { path: `projects/${activeProjectId}/context/${item.id}`, card: 'project item "Brief.pdf"', table: projectContextItems, id: item.id },
    ]) {
      const refused = await request(await run()).delete(`/api/${path}`);
      expect([refused.status, refused.body.details?.code]).toEqual([409, "delete_confirmation_required"]);
      expect(await db.select().from(table).where(eq(table.id, id))).toHaveLength(1);
      const cardId = refused.body.details.confirmationId;
      const [posted] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, cardId));
      expect(posted.payload).toMatchObject({ prompt: `Delete the ${card} permanently?` });
      await db.update(issueThreadInteractions).set({ status: "accepted", resolvedByUserId: "user-1", resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, cardId));
      expect((await request(await run()).delete(`/api/${path}`)).status).toBe(200);
      expect(await db.select().from(table).where(eq(table.id, id))).toHaveLength(0);
    }
    expect((await request(await run()).delete(`/api/projects/${activeProjectId}/context/${randomUUID()}`)).status).toBe(404);
  });

  it("keeps the cards for several deletes open side by side", async () => {
    const { activeProjectId, archivedProjectId, companyId } = await seed();
    const agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Clean up", status: "in_progress", workMode: "standard", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "running", contextSnapshot: { issueId } });
    const app = createApp(db, { type: "agent", agentId, companyId, runId, source: "agent_jwt" });
    for (const id of [activeProjectId, archivedProjectId]) expect((await request(app).delete(`/api/projects/${id}`)).status).toBe(409);
    await issueThreadInteractionService(db).create({ id: issueId, companyId }, {
      kind: "request_confirmation", continuationPolicy: "wake_assignee", sourceRunId: runId, payload: { version: 1, prompt: "Something else?" },
    }, { agentId });
    const cards = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issueId));
    expect(cards.map((card) => card.status)).toEqual(["pending", "pending", "pending"]);
  });
});

describeEmbeddedPostgres("private project route visibility", { concurrent: false }, () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-private-project-routes-");
    db = createDb(tempDb.connectionString);
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  }, 20_000);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projectGoals);
    await db.delete(goals);
    await db.delete(companyMemberships);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
    await tempDb?.cleanup();
  });

  it("omits private projects from non-member lists and returns 404 on direct fetch", async () => {
    const companyId = randomUUID();
    const privateProjectId = randomUUID();
    const memberUserId = "project-member";
    await db.insert(companies).values({
      id: companyId,
      name: "Private projects",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(projects).values([
      { companyId, name: "Open project", visibility: "open" },
      { id: privateProjectId, companyId, name: "Secret project", visibility: "private" },
    ]);
    await db.insert(companyMemberships).values([memberUserId, "project-outsider"].map((principalId) => ({
      companyId,
      principalType: "user" as const,
      principalId,
      status: "active",
      membershipRole: "admin",
    })));
    await db.insert(projectAccessMembers).values({
      companyId,
      projectId: privateProjectId,
      subjectType: "user",
      subjectId: memberUserId,
    });
    const actorFor = (userId: string): Express.Request["actor"] => ({
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "admin", status: "active" }],
    });

    const outsiderApp = createApp(db, actorFor("project-outsider"));
    const outsiderList = await request(outsiderApp).get(`/api/companies/${companyId}/projects`);
    expect(outsiderList.status).toBe(200);
    expect(outsiderList.body.map((project: { id: string }) => project.id)).not.toContain(privateProjectId);
    await request(outsiderApp).get(`/api/projects/${privateProjectId}`).expect(404);

    const memberApp = createApp(db, actorFor(memberUserId));
    const memberList = await request(memberApp).get(`/api/companies/${companyId}/projects`);
    expect(memberList.body.map((project: { id: string }) => project.id)).toContain(privateProjectId);
    await request(memberApp).get(`/api/projects/${privateProjectId}`).expect(200);
  });

  it("batches project read authorization and hydrates goals, workspaces, and task counts across open, private, and archived projects", async () => {
    const companyId = randomUUID();
    const openProjectId = randomUUID();
    const allowedPrivateId = randomUUID();
    const deniedPrivateId = randomUUID();
    const archivedOpenId = randomUUID();
    const memberUserId = "batch-member";

    await db.insert(companies).values({
      id: companyId,
      name: "Batch projects",
      issuePrefix: `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    const [goal] = await db.insert(goals).values({
      companyId,
      title: "Ship faster",
      status: "active",
    }).returning();
    await db.insert(projects).values([
      { id: openProjectId, companyId, name: "Open Alpha", visibility: "open", status: "in_progress" },
      { id: allowedPrivateId, companyId, name: "Private Allowed", visibility: "private", status: "in_progress" },
      { id: deniedPrivateId, companyId, name: "Private Denied", visibility: "private", status: "in_progress" },
      { id: archivedOpenId, companyId, name: "Archived Open", visibility: "open", status: "completed", archivedAt: new Date() },
    ]);
    await db.insert(projectGoals).values({ companyId, projectId: allowedPrivateId, goalId: goal!.id });
    await db.insert(projectWorkspaces).values({
      companyId,
      projectId: allowedPrivateId,
      name: "Primary",
      isPrimary: true,
      cwd: "/tmp/private-allowed",
    });
    await db.insert(issues).values([
      { companyId, projectId: openProjectId, title: "Task 1", status: "todo" },
      { companyId, projectId: allowedPrivateId, title: "Task 2", status: "in_progress" },
      { companyId, projectId: allowedPrivateId, title: "Task 3", status: "done" },
    ]);
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: memberUserId,
      status: "active",
      membershipRole: "admin",
    });
    await db.insert(projectAccessMembers).values({
      companyId,
      projectId: allowedPrivateId,
      subjectType: "user",
      subjectId: memberUserId,
    });

    const app = createApp(db, {
      type: "board",
      userId: memberUserId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "admin", status: "active" }],
    });

    const res = await request(app).get(`/api/companies/${companyId}/projects?includeArchived=true`);
    expect(res.status).toBe(200);
    const byId = new Map<string, { id: string; goalIds: string[]; workspaces: unknown[]; taskCount: number }>(
      res.body.map((project: { id: string; goalIds: string[]; workspaces: unknown[]; taskCount: number }) => [project.id, project]),
    );
    expect([...byId.keys()].sort()).toEqual([openProjectId, allowedPrivateId, archivedOpenId].sort());
    expect(byId.has(deniedPrivateId)).toBe(false);
    expect(byId.get(openProjectId)?.taskCount).toBe(1);
    expect(byId.get(allowedPrivateId)?.taskCount).toBe(2);
    expect(byId.get(allowedPrivateId)?.goalIds).toEqual([goal!.id]);
    expect(byId.get(allowedPrivateId)?.workspaces).toHaveLength(1);
    expect(byId.get(archivedOpenId)?.taskCount).toBe(0);
  });
});
