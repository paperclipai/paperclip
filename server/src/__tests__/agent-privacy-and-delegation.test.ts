import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentAccessMembers,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  recordDatabasePermissions,
  recordDatabases,
  routines,
  teamMembers,
  teams,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { authorizationReadScope } from "../services/authorization-read-scope.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { agentRoutes } from "../routes/agents.js";
import { projectRoutes } from "../routes/projects.js";
import { recordRoutes } from "../routes/records.js";
import { routineRoutes } from "../routes/routines.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(authorizationReadScope);
  app.use("/api", agentRoutes(db));
  app.use("/api", projectRoutes(db));
  app.use("/api", recordRoutes(db));
  app.use("/api", routineRoutes(db));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({
      error: err.message ?? "Internal server error",
      ...(err.details ? { details: err.details } : {}),
    });
  });
  return app;
}

describeEmbeddedPostgres("agent privacy and subordinate delegation", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-privacy-delegation-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(agentAccessMembers);
    await db.delete(recordDatabasePermissions);
    await db.delete(recordDatabases);
    await db.delete(projectAccessMembers);
    await db.delete(routines);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(teamMembers);
    await db.delete(teams);
    await db.delete(principalPermissionGrants);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedFixture() {
    const [company] = await db
      .insert(companies)
      .values({
        name: `F500 Co ${randomUUID().slice(0, 6)}`,
        issuePrefix: `F${randomUUID().slice(0, 4).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      })
      .returning();
    const companyId = company!.id;

    const ownerUserId = `owner-${randomUUID()}`;
    const outsiderUserId = `outsider-${randomUUID()}`;
    const teamMemberUserId = `member-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values([
      { id: ownerUserId, name: "Founder Owner", email: `${ownerUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: outsiderUserId, name: "Outsider Operator", email: `${outsiderUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: teamMemberUserId, name: "Founder Member", email: `${teamMemberUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
    ]);

    for (const [uid, role] of [
      [ownerUserId, "owner"],
      [outsiderUserId, "operator"],
      [teamMemberUserId, "operator"],
    ] as const) {
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: uid,
        membershipRole: role,
        status: "active",
      });
      await ensureHumanRoleDefaultGrants(db, {
        companyId,
        principalId: uid,
        membershipRole: role,
        grantedByUserId: null,
      });
    }

    const [foundersTeam] = await db
      .insert(teams)
      .values({
        companyId,
        slug: `founders-${randomUUID().slice(0, 6)}`,
        name: "Founders",
        defaultResourceVisibility: "team_private",
        createdByUserId: ownerUserId,
      })
      .returning();

    await db.insert(teamMembers).values([
      { companyId, teamId: foundersTeam!.id, subjectType: "user", subjectId: ownerUserId, role: "lead" },
      { companyId, teamId: foundersTeam!.id, subjectType: "user", subjectId: teamMemberUserId, role: "member" },
    ]);

    const [managerAgent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Mayer",
        role: "ceo",
        status: "idle",
        adapterType: "process",
        permissions: { canCreateAgents: true },
      })
      .returning();

    const [subordinateAgent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "F500 Strategy CEO",
        role: "ceo",
        status: "idle",
        adapterType: "process",
        reportsTo: managerAgent!.id,
        permissions: { canCreateAgents: true },
      })
      .returning();

    const [peerAgent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Unrelated Peer",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        permissions: {},
      })
      .returning();

    const [lowTrustAgent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Low Trust Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        permissions: {
          canCreateAgents: false,
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId, projectIds: [] },
          },
        },
      })
      .returning();

    for (const a of [managerAgent!, subordinateAgent!, peerAgent!, lowTrustAgent!]) {
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "agent",
        principalId: a.id,
        membershipRole: "member",
        status: "active",
      });
    }

    // Create a user-directed issue and run so `agentRunDirectedByPerson` is true for managerAgent
    const [directedIssue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Setup F500 Strategy CEO",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: managerAgent!.id,
        createdByUserId: ownerUserId,
      })
      .returning();

    const [directedRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: managerAgent!.id,
        issueId: directedIssue!.id,
        status: "running",
        invocationSource: "assignment",
      })
      .returning();

    const managerActor: Express.Request["actor"] = {
      type: "agent",
      agentId: managerAgent!.id,
      companyId,
      runId: directedRun!.id,
      onBehalfOfUserId: ownerUserId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "agent_key",
    };

    const peerActor: Express.Request["actor"] = {
      type: "agent",
      agentId: peerAgent!.id,
      companyId,
      onBehalfOfUserId: outsiderUserId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "operator", status: "active" }],
      source: "agent_key",
    };

    const lowTrustActor: Express.Request["actor"] = {
      type: "agent",
      agentId: lowTrustAgent!.id,
      companyId,
      onBehalfOfUserId: ownerUserId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "agent_key",
    };

    const outsiderBoardActor: Express.Request["actor"] = {
      type: "board",
      userId: outsiderUserId,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }],
      source: "session",
      isInstanceAdmin: false,
    };

    const teamMemberBoardActor: Express.Request["actor"] = {
      type: "board",
      userId: teamMemberUserId,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }],
      source: "session",
      isInstanceAdmin: false,
    };

    return {
      companyId,
      ownerUserId,
      outsiderUserId,
      teamMemberUserId,
      foundersTeam: foundersTeam!,
      managerAgent: managerAgent!,
      subordinateAgent: subordinateAgent!,
      peerAgent: peerAgent!,
      lowTrustAgent: lowTrustAgent!,
      managerActor,
      peerActor,
      lowTrustActor,
      outsiderBoardActor,
      teamMemberBoardActor,
    };
  }

  it("supports private agents with explicit access members and prevents self-lockout", async () => {
    const f = await seedFixture();
    const managerApp = createApp(db, f.managerActor);
    const peerApp = createApp(db, f.peerActor);
    const outsiderBoardApp = createApp(db, f.outsiderBoardActor);
    const teamMemberBoardApp = createApp(db, f.teamMemberBoardActor);

    // 1. Manager toggles subordinate agent to private via PATCH with only the Founders team listed.
    // Self-lockout safety must automatically retain managerAgent, subordinateAgent, and ownerUserId.
    const patchRes = await request(managerApp)
      .patch(`/api/agents/${f.subordinateAgent.id}`)
      .send({
        visibility: "private",
        accessMembers: [{ subjectType: "team", subjectId: f.foundersTeam.id }],
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.visibility).toBe("private");
    expect(patchRes.body.privacyOwnerUserId).toBe(f.ownerUserId);

    // Manager can still read the private agent and its access members (no self-lockout).
    const managerGet = await request(managerApp).get(`/api/agents/${f.subordinateAgent.id}`);
    expect(managerGet.status).toBe(200);
    expect(managerGet.body.visibility).toBe("private");

    const membersRes = await request(managerApp).get(`/api/agents/${f.subordinateAgent.id}/access-members`);
    expect(membersRes.status).toBe(200);
    const memberKeys = new Set(
      (membersRes.body as Array<{ subjectType: string; subjectId: string }>).map(
        (m) => `${m.subjectType}:${m.subjectId}`,
      ),
    );
    expect(memberKeys.has(`team:${f.foundersTeam.id}`)).toBe(true);
    expect(memberKeys.has(`agent:${f.managerAgent.id}`)).toBe(true);
    expect(memberKeys.has(`agent:${f.subordinateAgent.id}`)).toBe(true);
    expect(memberKeys.has(`user:${f.ownerUserId}`)).toBe(true);

    // A member of the granted Founders team can read the private agent.
    expect((await request(teamMemberBoardApp).get(`/api/agents/${f.subordinateAgent.id}`)).status).toBe(200);

    // Outsider user and peer agent cannot read or mutate the private agent, its configuration, or see it in list/org.
    expect((await request(outsiderBoardApp).get(`/api/agents/${f.subordinateAgent.id}`)).status).toBe(404);
    expect((await request(outsiderBoardApp).get(`/api/agents/${f.subordinateAgent.id}/configuration`)).status).toBe(404);
    expect((await request(outsiderBoardApp).patch(`/api/agents/${f.subordinateAgent.id}`).send({ title: "Unauthorized Edit" })).status).toBe(404);
    expect((await request(peerApp).get(`/api/agents/${f.subordinateAgent.id}`)).status).toBe(404);
    const outsiderList = await request(outsiderBoardApp).get(`/api/companies/${f.companyId}/agents`);
    expect(outsiderList.status).toBe(200);
    expect((outsiderList.body as Array<{ id: string }>).some((a) => a.id === f.subordinateAgent.id)).toBe(false);
    expect((await request(outsiderBoardApp).get(`/api/agents/${f.subordinateAgent.id}/runtime-state`)).status).toBe(404);
    expect((await request(outsiderBoardApp).get(`/api/agents/${f.subordinateAgent.id}/task-sessions`)).status).toBe(404);
    expect((await request(outsiderBoardApp).get(`/api/agents/${f.subordinateAgent.id}/keys`)).status).toBe(404);
    expect((await request(outsiderBoardApp).get(`/api/agents/${f.subordinateAgent.id}/skills`)).status).toBe(404);
    expect((await request(outsiderBoardApp).get(`/api/agents/${f.subordinateAgent.id}/project-access`)).status).toBe(404);
    expect(
      (
        await request(outsiderBoardApp)
          .post(`/api/agents/${f.subordinateAgent.id}/project-access`)
          .send({ projectIds: [randomUUID()] })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(outsiderBoardApp)
          .get(`/api/agents/${f.subordinateAgent.id}/activity-summary`)
          .query({ since: new Date(Date.now() - 60_000).toISOString() })
      ).status,
    ).toBe(404);
    const outsiderOrg = await request(outsiderBoardApp).get(`/api/companies/${f.companyId}/org`);
    expect(outsiderOrg.status).toBe(200);
    const flattenOrgIds = (nodes: Array<{ id: string; reports?: Array<{ id: string; reports?: unknown[] }> }>): string[] =>
      nodes.flatMap((n) => [n.id, ...(Array.isArray(n.reports) ? flattenOrgIds(n.reports as typeof nodes) : [])]);
    expect(flattenOrgIds(outsiderOrg.body)).not.toContain(f.subordinateAgent.id);

    // 2. PUT /agents/:id/access-members with an empty accessMembers list while private must NOT lock out caller/target/owner.
    const putRes = await request(managerApp)
      .put(`/api/agents/${f.subordinateAgent.id}/access-members`)
      .send({ visibility: "private", accessMembers: [] });
    expect(putRes.status).toBe(200);
    const afterPutKeys = new Set(
      (putRes.body.accessMembers as Array<{ subjectType: string; subjectId: string }>).map(
        (m) => `${m.subjectType}:${m.subjectId}`,
      ),
    );
    expect(afterPutKeys.has(`agent:${f.managerAgent.id}`)).toBe(true);
    expect(afterPutKeys.has(`agent:${f.subordinateAgent.id}`)).toBe(true);
    expect(afterPutKeys.has(`user:${f.ownerUserId}`)).toBe(true);

    // 3. DELETE must reject removing privacy owner, target agent itself, or calling manager agent while private.
    const membersAfterPut = putRes.body.accessMembers as Array<{ id: string; subjectType: string; subjectId: string }>;
    const ownerRow = membersAfterPut.find((m) => m.subjectType === "user" && m.subjectId === f.ownerUserId)!;
    const selfRow = membersAfterPut.find((m) => m.subjectType === "agent" && m.subjectId === f.subordinateAgent.id)!;
    const callerRow = membersAfterPut.find((m) => m.subjectType === "agent" && m.subjectId === f.managerAgent.id)!;

    expect((await request(managerApp).delete(`/api/agents/${f.subordinateAgent.id}/access-members/${ownerRow.id}`)).status).toBe(422);
    expect((await request(managerApp).delete(`/api/agents/${f.subordinateAgent.id}/access-members/${selfRow.id}`)).status).toBe(422);
    expect((await request(managerApp).delete(`/api/agents/${f.subordinateAgent.id}/access-members/${callerRow.id}`)).status).toBe(422);
  });

  it("allows an authorized manager agent to grant its subordinate access to a private project it belongs to", async () => {
    const f = await seedFixture();
    const [privateProject] = await db
      .insert(projects)
      .values({
        companyId: f.companyId,
        name: "F500",
        visibility: "private",
        privacyOwnerUserId: f.ownerUserId,
      })
      .returning();
    const [unjoinedProject] = await db
      .insert(projects)
      .values({
        companyId: f.companyId,
        name: "Secret Other",
        visibility: "private",
        privacyOwnerUserId: f.ownerUserId,
      })
      .returning();

    // Grant managerAgent and ownerUser access to F500, but NOT to Secret Other.
    await db.insert(projectAccessMembers).values([
      { companyId: f.companyId, projectId: privateProject!.id, subjectType: "user", subjectId: f.ownerUserId },
      { companyId: f.companyId, projectId: privateProject!.id, subjectType: "agent", subjectId: f.managerAgent.id },
      { companyId: f.companyId, projectId: unjoinedProject!.id, subjectType: "user", subjectId: f.ownerUserId },
    ]);

    const managerApp = createApp(db, f.managerActor);
    const lowTrustApp = createApp(db, f.lowTrustActor);

    // Manager can add its direct subordinate to F500.
    const addSubRes = await request(managerApp)
      .post(`/api/projects/${privateProject!.id}/access-members`)
      .send({ subjectType: "agent", subjectId: f.subordinateAgent.id });
    expect(addSubRes.status).toBe(201);
    expect(addSubRes.body.subjectType).toBe("agent");
    expect(addSubRes.body.subjectId).toBe(f.subordinateAgent.id);

    // Manager CANNOT add an unrelated peer agent.
    const addPeerRes = await request(managerApp)
      .post(`/api/projects/${privateProject!.id}/access-members`)
      .send({ subjectType: "agent", subjectId: f.peerAgent.id });
    expect(addPeerRes.status).toBe(403);

    // Manager CANNOT add a user or team.
    const addUserRes = await request(managerApp)
      .post(`/api/projects/${privateProject!.id}/access-members`)
      .send({ subjectType: "user", subjectId: f.outsiderUserId });
    expect(addUserRes.status).toBe(403);
    // The agent hands the step to the person, so the denial names the page that holds the control.
    expect(addUserRes.body.details?.code).toBe("board_access_required");
    expect(addUserRes.body.details?.remediation).toContain(
      `[Open the project's access settings](/<prefix>/projects/${privateProject!.id}/configuration)`,
    );

    // Manager CANNOT add subordinate to a private project it does not belong to.
    const addUnjoinedRes = await request(managerApp)
      .post(`/api/projects/${unjoinedProject!.id}/access-members`)
      .send({ subjectType: "agent", subjectId: f.subordinateAgent.id });
    expect(addUnjoinedRes.status).toBe(404);

    // Low-trust agent is always denied.
    await db.insert(projectAccessMembers).values({
      companyId: f.companyId,
      projectId: privateProject!.id,
      subjectType: "agent",
      subjectId: f.lowTrustAgent.id,
    });
    const lowTrustRes = await request(lowTrustApp)
      .post(`/api/projects/${privateProject!.id}/access-members`)
      .send({ subjectType: "agent", subjectId: f.subordinateAgent.id });
    expect([403, 404]).toContain(lowTrustRes.status);
  });

  it("allows an authorized agent to grant a team principal on a restricted Record Database without self-lockout", async () => {
    const f = await seedFixture();
    const managerApp = createApp(db, f.managerActor);
    const peerApp = createApp(db, f.peerActor);

    // Manager creates a Record Database (company_open initially).
    const createDbRes = await request(managerApp)
      .post(`/api/companies/${f.companyId}/record-databases`)
      .send({ path: "f500/accounts", name: "F500 Accounts" });
    expect(createDbRes.status).toBe(201);
    const dbId = createDbRes.body.id as string;

    // Manager is NOT a member/lead of Founders, but its responsible user (ownerUserId) IS.
    // Manager locks the DB to `restricted` granting Founders team + subordinateAgent, omitting itself.
    const permRes = await request(managerApp)
      .put(`/api/companies/${f.companyId}/record-databases/${dbId}/permissions`)
      .send({
        accessMode: "restricted",
        permissions: [
          {
            principalType: "team",
            principalId: f.foundersTeam.id,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: false,
          },
          {
            principalType: "agent",
            principalId: f.subordinateAgent.id,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: true,
          },
        ],
      });
    expect(permRes.status).toBe(200);
    expect(permRes.body.accessMode).toBe("restricted");
    const grants = permRes.body.permissions as Array<{ principalType: string; principalId: string; canManageSchema: boolean }>;
    expect(grants.some((g) => g.principalType === "team" && g.principalId === f.foundersTeam.id)).toBe(true);
    expect(grants.some((g) => g.principalType === "agent" && g.principalId === f.subordinateAgent.id)).toBe(true);
    // Self-lockout safety: calling agent is automatically preserved with schema management access.
    expect(
      grants.some(
        (g) => g.principalType === "agent" && g.principalId === f.managerAgent.id && g.canManageSchema === true,
      ),
    ).toBe(true);

    // An agent whose responsible user (outsiderUserId) is neither admin nor a member of Founders is denied.
    const peerDbRes = await request(peerApp)
      .post(`/api/companies/${f.companyId}/record-databases`)
      .send({ path: "peer/notes", name: "Peer Notes" });
    expect(peerDbRes.status).toBe(201);
    const deniedPermRes = await request(peerApp)
      .put(`/api/companies/${f.companyId}/record-databases/${peerDbRes.body.id}/permissions`)
      .send({
        accessMode: "restricted",
        permissions: [
          {
            principalType: "team",
            principalId: f.foundersTeam.id,
            canRead: true,
            canCreate: false,
            canUpdate: false,
            canDelete: false,
            canManageSchema: false,
          },
        ],
      });
    expect(deniedPermRes.status).toBe(403);
  });

  it("allows a directed manager agent to create and update routines for its direct-report subordinate", async () => {
    const f = await seedFixture();
    const managerApp = createApp(db, f.managerActor);

    // Manager creates a routine assigned to its direct-report subordinate.
    const createRes = await request(managerApp)
      .post(`/api/companies/${f.companyId}/routines`)
      .send({
        title: "Weekly F500 Pipeline Review",
        description: "Review F500 accounts and pipeline",
        assigneeAgentId: f.subordinateAgent.id,
        status: "paused",
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.assigneeAgentId).toBe(f.subordinateAgent.id);

    // Manager can update the subordinate's routine.
    const patchRes = await request(managerApp)
      .patch(`/api/routines/${createRes.body.id}`)
      .send({ title: "Weekly F500 Executive Pipeline Review" });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.title).toBe("Weekly F500 Executive Pipeline Review");

    // Manager CANNOT create a routine for an unrelated peer agent.
    const peerRoutineRes = await request(managerApp)
      .post(`/api/companies/${f.companyId}/routines`)
      .send({
        title: "Unauthorized Peer Routine",
        assigneeAgentId: f.peerAgent.id,
      });
    expect(peerRoutineRes.status).toBe(403);

    // Undirected manager agent (no runId) CANNOT create a routine for a subordinate.
    const undirectedManagerApp = createApp(db, {
      ...f.managerActor,
      runId: undefined,
    });
    const undirectedRes = await request(undirectedManagerApp)
      .post(`/api/companies/${f.companyId}/routines`)
      .send({
        title: "Undirected Subordinate Routine",
        assigneeAgentId: f.subordinateAgent.id,
      });
    expect(undirectedRes.status).toBe(403);

    // Manager agent directed by a viewer (without tasks:assign) CANNOT create or update subordinate routines.
    const viewerUserId = `viewer-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: viewerUserId,
      name: "Viewer",
      email: `${viewerUserId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId: f.companyId,
      principalType: "user",
      principalId: viewerUserId,
      membershipRole: "viewer",
      status: "active",
    });
    const [viewerIssue] = await db
      .insert(issues)
      .values({
        companyId: f.companyId,
        title: "Viewer task",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: f.managerAgent.id,
        createdByUserId: viewerUserId,
      })
      .returning();
    const [viewerRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.companyId,
        agentId: f.managerAgent.id,
        issueId: viewerIssue!.id,
        status: "running",
        invocationSource: "assignment",
      })
      .returning();
    const viewerDirectedManagerApp = createApp(db, {
      type: "agent",
      agentId: f.managerAgent.id,
      companyId: f.companyId,
      runId: viewerRun!.id,
      onBehalfOfUserId: viewerUserId,
      onBehalfOfMemberships: [{ companyId: f.companyId, membershipRole: "viewer", status: "active" }],
      source: "agent_key",
    });
    expect(
      (
        await request(viewerDirectedManagerApp)
          .post(`/api/companies/${f.companyId}/routines`)
          .send({ title: "Viewer Subordinate Routine", assigneeAgentId: f.subordinateAgent.id })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(viewerDirectedManagerApp)
          .patch(`/api/routines/${createRes.body.id}`)
          .send({ title: "Unauthorized Viewer Update" })
      ).status,
    ).toBe(403);
  });
});
