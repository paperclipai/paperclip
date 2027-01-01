import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  chatEndpoints,
  companies,
  companyMemberships,
  createDb,
  issueAccessGrants,
  issues,
  projectAccessMembers,
  projects,
  teamMembers,
  teams,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { authorizationReadScope } from "../services/authorization-read-scope.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { routineRoutes } from "../routes/routines.js";
import { chatChannelRoutes } from "../routes/chat-channels.js";
import { routineService } from "../services/routines.js";
import { chatChannelService } from "../services/chat-channels.js";
import { errorHandler } from "../middleware/error-handler.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

function boardActor(
  companyId: string,
  userId: string,
  membershipRole: "owner" | "admin" | "operator" | "viewer" = "admin",
): Express.Request["actor"] {
  return {
    type: "board",
    userId,
    companyIds: [companyId],
    memberships: [{ companyId, membershipRole, status: "active" }],
    source: "session",
    isInstanceAdmin: false,
  };
}

function agentActor(companyId: string, agentId: string): Express.Request["actor"] {
  return {
    type: "agent",
    agentId,
    companyId,
    source: "agent_key",
  };
}

function createRoutinesApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(authorizationReadScope);
  app.use("/api", routineRoutes(db));
  app.use(errorHandler);
  return app;
}

function createChatApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(authorizationReadScope);
  app.use("/api", chatChannelRoutes(db, { heartbeat: { wakeup: async () => null }, publicBaseUrl: "https://example.test" }));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("Phase 3 routines & chat endpoints team visibility", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const createdCompanyIds: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p3-routines-chat-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyFixture() {
    const suffix = randomUUID().slice(0, 8);
    const [company] = await db
      .insert(companies)
      .values({
        name: `Team Scope Co ${suffix}`,
        issuePrefix: `T${suffix.slice(0, 4).toUpperCase()}`,
      })
      .returning();
    createdCompanyIds.push(company!.id);

    const memberUserId = `user-member-${suffix}`;
    const outsiderUserId = `user-outsider-${suffix}`;
    const projectMemberUserId = `user-proj-${suffix}`;

    for (const userId of [memberUserId, outsiderUserId, projectMemberUserId]) {
      await db.insert(companyMemberships).values({
        companyId: company!.id,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: "admin",
      });
      await ensureHumanRoleDefaultGrants(db, {
        companyId: company!.id,
        principalId: userId,
        membershipRole: "admin",
        grantedByUserId: null,
      });
    }

    const [memberAgent] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: `Member Agent ${suffix}`,
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();

    const [outsiderAgent] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: `Outsider Agent ${suffix}`,
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();

    const [team] = await db
      .insert(teams)
      .values({
        companyId: company!.id,
        name: `Alpha Team ${suffix}`,
        slug: `alpha-${suffix}`,
        defaultResourceVisibility: "team_private",
      })
      .returning();

    const [archivedTeam] = await db
      .insert(teams)
      .values({
        companyId: company!.id,
        name: `Archived Team ${suffix}`,
        slug: `archived-${suffix}`,
        defaultResourceVisibility: "team_private",
        archivedAt: new Date(),
      })
      .returning();

    await db.insert(teamMembers).values([
      {
        companyId: company!.id,
        teamId: team!.id,
        subjectType: "user",
        subjectId: memberUserId,
        role: "lead",
      },
      {
        companyId: company!.id,
        teamId: team!.id,
        subjectType: "agent",
        subjectId: memberAgent!.id,
        role: "member",
      },
    ]);

    return {
      company: company!,
      team: team!,
      archivedTeam: archivedTeam!,
      memberUserId,
      outsiderUserId,
      projectMemberUserId,
      memberAgent: memberAgent!,
      outsiderAgent: outsiderAgent!,
    };
  }

  it("enforces ownerTeamId validation and team-private routine visibility for humans and agents", async () => {
    const fx = await seedCompanyFixture();
    const otherSuffix = randomUUID().slice(0, 8);
    const [otherCompany] = await db
      .insert(companies)
      .values({
        name: `Other Co ${otherSuffix}`,
        issuePrefix: `O${otherSuffix.slice(0, 4).toUpperCase()}`,
      })
      .returning();
    createdCompanyIds.push(otherCompany!.id);
    const [otherTeam] = await db
      .insert(teams)
      .values({
        companyId: otherCompany!.id,
        name: "Other Team",
        slug: `other-${otherSuffix}`,
      })
      .returning();

    const memberApp = createRoutinesApp(db, boardActor(fx.company.id, fx.memberUserId));
    const outsiderApp = createRoutinesApp(db, boardActor(fx.company.id, fx.outsiderUserId));
    const memberAgentApp = createRoutinesApp(db, agentActor(fx.company.id, fx.memberAgent.id));
    const outsiderAgentApp = createRoutinesApp(db, agentActor(fx.company.id, fx.outsiderAgent.id));

    // Rejects cross-company ownerTeamId and archived team
    const crossCompanyRes = await request(memberApp)
      .post(`/api/companies/${fx.company.id}/routines`)
      .send({
        title: "Cross-company team routine",
        assigneeAgentId: fx.memberAgent.id,
        ownerTeamId: otherTeam!.id,
        visibility: "private",
      });
    expect(crossCompanyRes.status).toBe(422);

    const archivedTeamRes = await request(memberApp)
      .post(`/api/companies/${fx.company.id}/routines`)
      .send({
        title: "Archived team routine",
        assigneeAgentId: fx.memberAgent.id,
        ownerTeamId: fx.archivedTeam.id,
        visibility: "private",
      });
    expect(archivedTeamRes.status).toBe(422);

    // Create team-private routine and open routine
    const createPrivateRes = await request(memberApp)
      .post(`/api/companies/${fx.company.id}/routines`)
      .send({
        title: "Alpha Private Routine",
        assigneeAgentId: fx.memberAgent.id,
        ownerTeamId: fx.team.id,
        visibility: "private",
      });
    expect(createPrivateRes.status).toBe(201);
    expect(createPrivateRes.body.ownerTeamId).toBe(fx.team.id);
    expect(createPrivateRes.body.visibility).toBe("private");
    const privateRoutineId = createPrivateRes.body.id as string;

    const createOpenRes = await request(memberApp)
      .post(`/api/companies/${fx.company.id}/routines`)
      .send({
        title: "Company Open Routine",
        assigneeAgentId: fx.memberAgent.id,
      });
    expect(createOpenRes.status).toBe(201);
    const openRoutineId = createOpenRes.body.id as string;

    // Member sees both in list and autocomplete
    const memberList = await request(memberApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(memberList.status).toBe(200);
    expect(memberList.body.map((r: any) => r.id)).toEqual(expect.arrayContaining([privateRoutineId, openRoutineId]));
    const privateRow = memberList.body.find((r: any) => r.id === privateRoutineId);
    expect(privateRow.ownerTeamId).toBe(fx.team.id);
    expect(privateRow.visibility).toBe("private");

    const memberAuto = await request(memberApp).get(`/api/companies/${fx.company.id}/routines?view=autocomplete`);
    expect(memberAuto.status).toBe(200);
    expect(memberAuto.body.map((r: any) => r.id)).toEqual(expect.arrayContaining([privateRoutineId, openRoutineId]));

    // Outsider human only sees open routine
    const outsiderList = await request(outsiderApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(outsiderList.status).toBe(200);
    expect(outsiderList.body.map((r: any) => r.id)).toEqual([openRoutineId]);

    const outsiderAuto = await request(outsiderApp).get(`/api/companies/${fx.company.id}/routines?view=autocomplete`);
    expect(outsiderAuto.status).toBe(200);
    expect(outsiderAuto.body.map((r: any) => r.id)).toEqual([openRoutineId]);

    // Outsider human gets 404 on get, update, triggers, revisions, runs
    expect((await request(outsiderApp).get(`/api/routines/${privateRoutineId}`)).status).toBe(404);
    expect((await request(outsiderApp).patch(`/api/routines/${privateRoutineId}`).send({ title: "Hijacked" })).status).toBe(404);
    expect((await request(outsiderApp).post(`/api/routines/${privateRoutineId}/triggers`).send({ kind: "api" })).status).toBe(404);
    expect((await request(outsiderApp).get(`/api/routines/${privateRoutineId}/revisions`)).status).toBe(404);
    expect((await request(outsiderApp).get(`/api/routines/${privateRoutineId}/runs`)).status).toBe(404);

    // Outsider agent gets 404 and does not see it in list
    const outsiderAgentList = await request(outsiderAgentApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(outsiderAgentList.status).toBe(200);
    expect(outsiderAgentList.body.map((r: any) => r.id)).toEqual([openRoutineId]);
    expect((await request(outsiderAgentApp).get(`/api/routines/${privateRoutineId}`)).status).toBe(404);
    expect((await request(outsiderAgentApp).get(`/api/routines/${privateRoutineId}/revisions`)).status).toBe(404);

    // Member human and member agent can read, update, trigger, and inspect revisions
    expect((await request(memberApp).get(`/api/routines/${privateRoutineId}`)).status).toBe(200);
    expect((await request(memberApp).patch(`/api/routines/${privateRoutineId}`).send({ title: "Alpha Private Updated" })).status).toBe(200);
    expect((await request(memberApp).post(`/api/routines/${privateRoutineId}/triggers`).send({ kind: "api", label: "manual-api" })).status).toBe(201);
    expect((await request(memberApp).get(`/api/routines/${privateRoutineId}/revisions`)).status).toBe(200);
    expect((await request(memberApp).get(`/api/routines/${privateRoutineId}/runs`)).status).toBe(200);

    const memberAgentList = await request(memberAgentApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(memberAgentList.status).toBe(200);
    expect(memberAgentList.body.map((r: any) => r.id)).toEqual(expect.arrayContaining([privateRoutineId, openRoutineId]));
    expect((await request(memberAgentApp).get(`/api/routines/${privateRoutineId}`)).status).toBe(200);
    expect((await request(memberAgentApp).get(`/api/routines/${privateRoutineId}/revisions`)).status).toBe(200);

    // Confused-deputy agent (member agent acting on behalf of outsider user) cannot see or read private team routine
    const confusedAgentApp = createRoutinesApp(db, {
      type: "agent",
      agentId: fx.memberAgent.id,
      companyId: fx.company.id,
      source: "agent_key",
      onBehalfOfUserId: fx.outsiderUserId,
      onBehalfOfMemberships: [{ companyId: fx.company.id, membershipRole: "operator", status: "active" }],
    });
    const confusedList = await request(confusedAgentApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(confusedList.status).toBe(200);
    expect(confusedList.body.map((r: any) => r.id)).toEqual([openRoutineId]);
    expect((await request(confusedAgentApp).get(`/api/routines/${privateRoutineId}`)).status).toBe(404);

    // Running a private team routine creates a private execution issue with a team access grant
    const dispatchSvc = routineService(db, {
      heartbeat: { wakeup: async () => null },
    });
    const run = await dispatchSvc.runRoutine(
      privateRoutineId,
      { source: "manual" },
      { userId: fx.memberUserId },
    );
    expect(run.linkedIssueId).toBeTruthy();
    const [execIssue] = await db
      .select({ id: issues.id, visibility: issues.visibility })
      .from(issues)
      .where(eq(issues.id, run.linkedIssueId!));
    expect(execIssue?.visibility).toBe("private");
    const teamGrants = await db
      .select()
      .from(issueAccessGrants)
      .where(
        and(
          eq(issueAccessGrants.issueId, run.linkedIssueId!),
          eq(issueAccessGrants.subjectType, "team"),
          eq(issueAccessGrants.subjectId, fx.team.id),
        ),
      );
    expect(teamGrants.length).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("hides routines bound to private/team projects from non-members", async () => {
    const fx = await seedCompanyFixture();
    const [privateProject] = await db
      .insert(projects)
      .values({
        companyId: fx.company.id,
        name: "Secret Project",
        visibility: "private",
        ownerTeamId: fx.team.id,
      })
      .returning();

    await db.insert(projectAccessMembers).values({
      companyId: fx.company.id,
      projectId: privateProject!.id,
      subjectType: "user",
      subjectId: fx.projectMemberUserId,
    });

    const svc = routineService(db);
    const created = await svc.create(
      fx.company.id,
      {
        title: "Private Project Routine",
        projectId: privateProject!.id,
        assigneeAgentId: fx.memberAgent.id,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [],
      },
      { userId: fx.memberUserId },
    );

    const teamMemberApp = createRoutinesApp(db, boardActor(fx.company.id, fx.memberUserId));
    const projMemberApp = createRoutinesApp(db, boardActor(fx.company.id, fx.projectMemberUserId));
    const outsiderApp = createRoutinesApp(db, boardActor(fx.company.id, fx.outsiderUserId));

    expect((await request(teamMemberApp).get(`/api/routines/${created.id}`)).status).toBe(200);
    expect((await request(projMemberApp).get(`/api/routines/${created.id}`)).status).toBe(200);
    expect((await request(outsiderApp).get(`/api/routines/${created.id}`)).status).toBe(404);

    const outsiderList = await request(outsiderApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(outsiderList.status).toBe(200);
    expect(outsiderList.body).toEqual([]);

    const projMemberList = await request(projMemberApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(projMemberList.status).toBe(200);
    expect(projMemberList.body.map((r: any) => r.id)).toEqual([created.id]);

    // A second team explicitly granted access via project_access_members (subjectType = 'team') can also see the routine
    const [sharedTeam] = await db
      .insert(teams)
      .values({
        companyId: fx.company.id,
        name: "Partner Team",
        slug: `partner-${randomUUID().slice(0, 6)}`,
        defaultResourceVisibility: "team_private",
      })
      .returning();
    await db.insert(teamMembers).values({
      companyId: fx.company.id,
      teamId: sharedTeam!.id,
      subjectType: "user",
      subjectId: fx.outsiderUserId,
      role: "member",
    });
    await db.insert(projectAccessMembers).values({
      companyId: fx.company.id,
      projectId: privateProject!.id,
      subjectType: "team",
      subjectId: sharedTeam!.id,
    });
    expect((await request(outsiderApp).get(`/api/routines/${created.id}`)).status).toBe(200);
    const sharedTeamList = await request(outsiderApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(sharedTeamList.status).toBe(200);
    expect(sharedTeamList.body.map((r: any) => r.id)).toEqual([created.id]);
  }, 30_000);

  it("enforces ownerTeamId validation and team membership on chat endpoints", async () => {
    const fx = await seedCompanyFixture();
    const memberApp = createChatApp(db, boardActor(fx.company.id, fx.memberUserId));
    const outsiderApp = createChatApp(db, boardActor(fx.company.id, fx.outsiderUserId));

    // Rejects archived team
    const archivedRes = await request(memberApp)
      .post(`/api/companies/${fx.company.id}/chat-endpoints`)
      .send({
        provider: "github",
        assignedAgentId: fx.memberAgent.id,
        ownerTeamId: fx.archivedTeam.id,
      });
    expect(archivedRes.status).toBe(422);

    // Create team-owned and open chat endpoints (github provider does not require enableChatConnectors)
    const createTeamEp = await request(memberApp)
      .post(`/api/companies/${fx.company.id}/chat-endpoints`)
      .send({
        provider: "github",
        assignedAgentId: fx.memberAgent.id,
        ownerTeamId: fx.team.id,
        name: "Team GitHub Bot",
      });
    expect(createTeamEp.status).toBe(201);
    expect(createTeamEp.body.ownerTeamId).toBe(fx.team.id);
    const teamEndpointId = createTeamEp.body.id as string;

    const createOpenEp = await request(memberApp)
      .post(`/api/companies/${fx.company.id}/chat-endpoints`)
      .send({
        provider: "github",
        assignedAgentId: fx.memberAgent.id,
        name: "Open GitHub Bot",
      });
    expect(createOpenEp.status).toBe(201);
    expect(createOpenEp.body.ownerTeamId).toBeNull();
    const openEndpointId = createOpenEp.body.id as string;

    // Member sees both; outsider only sees open endpoint
    const memberList = await request(memberApp).get(`/api/companies/${fx.company.id}/chat-endpoints`);
    expect(memberList.status).toBe(200);
    expect(memberList.body.map((e: any) => e.id)).toEqual(expect.arrayContaining([teamEndpointId, openEndpointId]));

    const outsiderList = await request(outsiderApp).get(`/api/companies/${fx.company.id}/chat-endpoints`);
    expect(outsiderList.status).toBe(200);
    expect(outsiderList.body.map((e: any) => e.id)).toEqual([openEndpointId]);

    // Outsider gets 404 on read, update, and remove/setup
    expect((await request(outsiderApp).get(`/api/chat-endpoints/${teamEndpointId}`)).status).toBe(404);
    expect(
      (await request(outsiderApp).patch(`/api/chat-endpoints/${teamEndpointId}`).send({ allowDirectMessages: false })).status,
    ).toBe(404);
    expect(
      (await request(outsiderApp).post(`/api/chat-endpoints/${teamEndpointId}/setup`).send({ action: "remove" })).status,
    ).toBe(404);

    // Member can read and update
    expect((await request(memberApp).get(`/api/chat-endpoints/${teamEndpointId}`)).status).toBe(200);
    const patchRes = await request(memberApp)
      .patch(`/api/chat-endpoints/${teamEndpointId}`)
      .send({ allowDirectMessages: false });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.allowDirectMessages).toBe(false);
    expect(patchRes.body.ownerTeamId).toBe(fx.team.id);

    // Clearing ownerTeamId makes it visible to outsider
    const clearTeamRes = await request(memberApp)
      .patch(`/api/chat-endpoints/${teamEndpointId}`)
      .send({ ownerTeamId: null });
    expect(clearTeamRes.status).toBe(200);
    expect(clearTeamRes.body.ownerTeamId).toBeNull();
    expect((await request(outsiderApp).get(`/api/chat-endpoints/${teamEndpointId}`)).status).toBe(200);

    // Verify DB column reflects update
    const [row] = await db.select({ ownerTeamId: chatEndpoints.ownerTeamId }).from(chatEndpoints).where(eq(chatEndpoints.id, teamEndpointId));
    expect(row?.ownerTeamId).toBeNull();
  }, 30_000);

  it("supports making a routine private, managing user/agent/team access members, and making it public again", async () => {
    const fx = await seedCompanyFixture();
    await db
      .update(companyMemberships)
      .set({ membershipRole: "operator" })
      .where(
        and(
          eq(companyMemberships.companyId, fx.company.id),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, fx.outsiderUserId),
        ),
      );
    const ownerApp = createRoutinesApp(db, boardActor(fx.company.id, fx.memberUserId, "operator"));
    const outsiderApp = createRoutinesApp(db, boardActor(fx.company.id, fx.outsiderUserId, "operator"));
    const projUserApp = createRoutinesApp(db, boardActor(fx.company.id, fx.projectMemberUserId, "operator"));
    const outsiderAgentApp = createRoutinesApp(db, agentActor(fx.company.id, fx.outsiderAgent.id));

    // Create an open routine owned by memberUserId
    const createRes = await request(ownerApp)
      .post(`/api/companies/${fx.company.id}/routines`)
      .send({
        title: "Daily briefing",
        assigneeAgentId: fx.memberAgent.id,
      });
    expect(createRes.status).toBe(201);
    const routineId = createRes.body.id as string;
    expect(createRes.body.visibility).toBe("open");

    // Outsider can see it while open
    expect((await request(outsiderApp).get(`/api/routines/${routineId}`)).status).toBe(200);

    // Owner makes it private
    const makePrivateRes = await request(ownerApp)
      .patch(`/api/routines/${routineId}`)
      .send({ visibility: "private" });
    expect(makePrivateRes.status).toBe(200);
    expect(makePrivateRes.body.visibility).toBe("private");

    // Outsider user and outsider agent can no longer see it in detail or list
    expect((await request(outsiderApp).get(`/api/routines/${routineId}`)).status).toBe(404);
    expect((await request(outsiderAgentApp).get(`/api/routines/${routineId}`)).status).toBe(404);
    const outsiderListPrivate = await request(outsiderApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(outsiderListPrivate.status).toBe(200);
    expect(outsiderListPrivate.body.map((r: any) => r.id)).not.toContain(routineId);

    // Owner adds outsiderUserId, outsiderAgent, and team to access-members
    const addUserRes = await request(ownerApp)
      .post(`/api/routines/${routineId}/access-members`)
      .send({ subjectType: "user", subjectId: fx.outsiderUserId });
    expect(addUserRes.status).toBe(201);
    expect(addUserRes.body.subjectType).toBe("user");
    expect(addUserRes.body.subjectId).toBe(fx.outsiderUserId);
    const userMemberId = addUserRes.body.id as string;

    const addAgentRes = await request(ownerApp)
      .post(`/api/routines/${routineId}/access-members`)
      .send({ subjectType: "agent", subjectId: fx.outsiderAgent.id });
    expect(addAgentRes.status).toBe(201);
    expect(addAgentRes.body.subjectType).toBe("agent");
    expect(addAgentRes.body.displayName).toBe(fx.outsiderAgent.name);

    const addTeamRes = await request(ownerApp)
      .post(`/api/routines/${routineId}/access-members`)
      .send({ subjectType: "team", subjectId: fx.team.id });
    expect(addTeamRes.status).toBe(201);
    expect(addTeamRes.body.subjectType).toBe("team");
    expect(addTeamRes.body.displayName).toBe(fx.team.name);

    // List access members returns all three
    const listMembersRes = await request(ownerApp).get(`/api/routines/${routineId}/access-members`);
    expect(listMembersRes.status).toBe(200);
    expect(listMembersRes.body).toHaveLength(3);

    // Outsider user & outsider agent can now see the private routine
    expect((await request(outsiderApp).get(`/api/routines/${routineId}`)).status).toBe(200);
    expect((await request(outsiderAgentApp).get(`/api/routines/${routineId}`)).status).toBe(200);
    const outsiderListGranted = await request(outsiderApp).get(`/api/companies/${fx.company.id}/routines`);
    expect(outsiderListGranted.body.map((r: any) => r.id)).toContain(routineId);

    // Non-owner operator cannot modify access, flip visibility, or change access-granting ownership/assignee fields
    const nonOwnerAdd = await request(outsiderApp)
      .post(`/api/routines/${routineId}/access-members`)
      .send({ subjectType: "user", subjectId: fx.projectMemberUserId });
    expect(nonOwnerAdd.status).toBe(403);
    const nonOwnerPublic = await request(outsiderApp)
      .patch(`/api/routines/${routineId}`)
      .send({ visibility: "open" });
    expect(nonOwnerPublic.status).toBe(403);
    const nonOwnerTeam = await request(outsiderApp)
      .patch(`/api/routines/${routineId}`)
      .send({ ownerTeamId: fx.team.id });
    expect(nonOwnerTeam.status).toBe(403);
    const nonOwnerResponsible = await request(outsiderApp)
      .patch(`/api/routines/${routineId}`)
      .send({ responsibleUserId: fx.projectMemberUserId });
    expect(nonOwnerResponsible.status).toBe(403);
    const nonOwnerAssignee = await request(outsiderApp)
      .patch(`/api/routines/${routineId}`)
      .send({ assigneeAgentId: fx.outsiderAgent.id });
    expect(nonOwnerAssignee.status).toBe(403);

    // Removing outsiderUserId revokes their access immediately
    const removeUserRes = await request(ownerApp).delete(`/api/routines/${routineId}/access-members/${userMemberId}`);
    expect(removeUserRes.status).toBe(200);
    expect((await request(outsiderApp).get(`/api/routines/${routineId}`)).status).toBe(404);
    expect((await request(projUserApp).get(`/api/routines/${routineId}`)).status).toBe(404);

    // Owner makes the routine public again
    const makePublicRes = await request(ownerApp)
      .patch(`/api/routines/${routineId}`)
      .send({ visibility: "open" });
    expect(makePublicRes.status).toBe(200);
    expect(makePublicRes.body.visibility).toBe("open");
    expect((await request(outsiderApp).get(`/api/routines/${routineId}`)).status).toBe(200);
    expect((await request(projUserApp).get(`/api/routines/${routineId}`)).status).toBe(200);
  }, 30_000);
});
