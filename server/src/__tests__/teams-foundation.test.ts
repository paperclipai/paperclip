import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  principalPermissionGrants,
  teamMembers,
  teams,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET, type LiveEvent } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { authorizationReadScope, actorHasTeamMembershipSql, getActorTeamIds } from "../services/authorization-read-scope.js";
import { agentService } from "../services/agents.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { teamService, type TeamPolicyHook, type TeamServiceOptions } from "../services/teams.js";
import { registerTeamPolicyHook } from "../services/team-policy-hook.js";
import { teamRoutes } from "../routes/teams.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

function boardActor(
  companyId: string,
  userId: string,
  membershipRole: "owner" | "admin" | "operator" | "viewer" = "operator",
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

function createApp(db: Db, actor: Express.Request["actor"], options?: TeamServiceOptions) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(authorizationReadScope);
  app.use("/api", teamRoutes(db, options));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({
      error: err.message ?? "Internal server error",
      ...(err.details ? { details: err.details } : {}),
    });
  });
  return app;
}

describeEmbeddedPostgres("teams foundation (Phase 1)", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-teams-foundation-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(teamMembers);
    await db.delete(teams);
    await db.delete(principalPermissionGrants);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const [company] = await db
      .insert(companies)
      .values({
        name: `Teams Co ${randomUUID().slice(0, 6)}`,
        issuePrefix: `TM${randomUUID().slice(0, 4).toUpperCase()}`,
      })
      .returning();
    return company!;
  }

  async function seedUserMember(
    companyId: string,
    role: "owner" | "admin" | "operator" | "viewer",
    opts?: { withDefaultGrants?: boolean },
  ) {
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: role,
    });
    if (opts?.withDefaultGrants !== false) {
      await ensureHumanRoleDefaultGrants(db, {
        companyId,
        principalId: userId,
        membershipRole: role,
        grantedByUserId: null,
      });
    }
    return userId;
  }

  async function seedAgent(
    companyId: string,
    opts?: { trustPreset?: "standard" | "low_trust_review" },
  ) {
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: `Agent ${randomUUID().slice(0, 6)}`,
        role: "engineer",
        status: "idle",
        adapterType: "process",
        permissions:
          opts?.trustPreset === "low_trust_review"
            ? {
                canCreateAgents: false,
                trustPreset: LOW_TRUST_REVIEW_PRESET,
                authorizationPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET },
              }
            : { canCreateAgents: false },
      })
      .returning();
    return agent!;
  }

  it("supports full team and member CRUD, auto-adds creator as lead, and enforces partial unique slug", async () => {
    const company = await seedCompany();
    const ownerId = await seedUserMember(company.id, "owner");
    const operatorId = await seedUserMember(company.id, "operator");
    const agent = await seedAgent(company.id);

    const ownerApp = createApp(db, boardActor(company.id, ownerId, "owner"));

    // Create team
    const createRes = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Platform Core", slug: "platform-core", description: "Core team" });
    expect(createRes.status).toBe(201);
    expect(createRes.body.slug).toBe("platform-core");
    expect(createRes.body.defaultResourceVisibility).toBe("team_private");
    expect(createRes.body.memberCount).toBe(1);
    expect(createRes.body.currentActorRole).toBe("lead");

    const teamId = createRes.body.id as string;

    // Duplicate active slug fails with 409
    const dupSlugRes = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Platform Core 2", slug: "platform-core" });
    expect(dupSlugRes.status).toBe(409);

    // Update team
    const updateRes = await request(ownerApp)
      .patch(`/api/companies/${company.id}/teams/${teamId}`)
      .send({ name: "Platform Eng", color: "#2563eb" });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.name).toBe("Platform Eng");
    expect(updateRes.body.color).toBe("#2563eb");

    // Add user member and agent member
    const addUserRes = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamId}/members`)
      .send({ subjectType: "user", subjectId: operatorId, role: "member" });
    expect(addUserRes.status).toBe(201);
    expect(addUserRes.body.role).toBe("member");

    const addAgentRes = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamId}/members`)
      .send({ subjectType: "agent", subjectId: agent.id });
    expect(addAgentRes.status).toBe(201);
    expect(addAgentRes.body.role).toBe("member");

    // Duplicate member fails with 409
    const dupMemberRes = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamId}/members`)
      .send({ subjectType: "user", subjectId: operatorId });
    expect(dupMemberRes.status).toBe(409);

    // List members
    const listMembersRes = await request(ownerApp)
      .get(`/api/companies/${company.id}/teams/${teamId}/members`);
    expect(listMembersRes.status).toBe(200);
    expect(listMembersRes.body).toHaveLength(3);

    // Update member role
    const patchMemberRes = await request(ownerApp)
      .patch(`/api/companies/${company.id}/teams/${teamId}/members/${addUserRes.body.id}`)
      .send({ role: "lead" });
    expect(patchMemberRes.status).toBe(200);
    expect(patchMemberRes.body.role).toBe("lead");

    // Remove member
    const removeMemberRes = await request(ownerApp)
      .delete(`/api/companies/${company.id}/teams/${teamId}/members/${addAgentRes.body.id}`);
    expect(removeMemberRes.status).toBe(200);

    // Archive team and verify slug can be reused
    const archiveRes = await request(ownerApp)
      .delete(`/api/companies/${company.id}/teams/${teamId}`);
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.archivedAt).toBeTruthy();

    const reuseSlugRes = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Platform Core Reborn", slug: "platform-core" });
    expect(reuseSlugRes.status).toBe(201);
    expect(reuseSlugRes.body.id).not.toBe(teamId);

    // Verify activity logs recorded for mutations
    const logs = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(eq(activityLog.companyId, company.id));
    const actions = logs.map((l) => l.action);
    expect(actions).toContain("team.created");
    expect(actions).toContain("team.updated");
    expect(actions).toContain("team.archived");
    expect(actions).toContain("team_member.added");
    expect(actions).toContain("team_member.updated");
    expect(actions).toContain("team_member.removed");
  });

  it("enables teams:create by default for company members and respects explicit revocation and viewer read-only", async () => {
    const company = await seedCompany();
    const defaultMemberId = await seedUserMember(company.id, "operator", { withDefaultGrants: true });
    const bareMemberId = await seedUserMember(company.id, "operator", { withDefaultGrants: false });
    const revokedMemberId = await seedUserMember(company.id, "operator", { withDefaultGrants: false });
    const viewerId = await seedUserMember(company.id, "viewer", { withDefaultGrants: true });

    // Give revokedMemberId an explicit grant list that omits teams:create
    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: revokedMemberId,
      permissionKey: "commentary:view",
      scope: null,
    });

    const defaultRes = await request(createApp(db, boardActor(company.id, defaultMemberId, "operator")))
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Default Member Team" });
    expect(defaultRes.status).toBe(201);

    const bareRes = await request(createApp(db, boardActor(company.id, bareMemberId, "operator")))
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Bare Member Team" });
    expect(bareRes.status).toBe(201);

    const revokedRes = await request(createApp(db, boardActor(company.id, revokedMemberId, "operator")))
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Revoked Member Team" });
    expect(revokedRes.status).toBe(403);

    const viewerRes = await request(createApp(db, boardActor(company.id, viewerId, "viewer")))
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Viewer Team" });
    expect(viewerRes.status).toBe(403);
  });

  it("enforces team lead vs non-lead vs company admin permissions", async () => {
    const company = await seedCompany();
    const adminId = await seedUserMember(company.id, "admin");
    const leadId = await seedUserMember(company.id, "operator");
    const memberId = await seedUserMember(company.id, "operator");
    const thirdUserId = await seedUserMember(company.id, "operator");

    const leadApp = createApp(db, boardActor(company.id, leadId, "operator"));
    const memberApp = createApp(db, boardActor(company.id, memberId, "operator"));
    const adminApp = createApp(db, boardActor(company.id, adminId, "admin"));

    // Lead creates team (auto-becomes lead)
    const created = await request(leadApp)
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Design Systems" });
    expect(created.status).toBe(201);
    const teamId = created.body.id as string;

    // Lead can add member & update team
    const added = await request(leadApp)
      .post(`/api/companies/${company.id}/teams/${teamId}/members`)
      .send({ subjectType: "user", subjectId: memberId, role: "member" });
    expect(added.status).toBe(201);

    const leadUpdate = await request(leadApp)
      .patch(`/api/companies/${company.id}/teams/${teamId}`)
      .send({ description: "Updated by lead" });
    expect(leadUpdate.status).toBe(200);

    // Non-lead member cannot update team or add members
    const memberUpdate = await request(memberApp)
      .patch(`/api/companies/${company.id}/teams/${teamId}`)
      .send({ description: "Unauthorized edit" });
    expect(memberUpdate.status).toBe(403);

    const memberAdd = await request(memberApp)
      .post(`/api/companies/${company.id}/teams/${teamId}/members`)
      .send({ subjectType: "user", subjectId: thirdUserId });
    expect(memberAdd.status).toBe(403);

    // Non-admin team lead cannot archive the team
    const leadArchive = await request(leadApp)
      .delete(`/api/companies/${company.id}/teams/${teamId}`);
    expect(leadArchive.status).toBe(403);

    // Company admin CAN archive the team
    const adminArchive = await request(adminApp)
      .delete(`/api/companies/${company.id}/teams/${teamId}`);
    expect(adminArchive.status).toBe(200);
    expect(adminArchive.body.archivedAt).toBeTruthy();
  });

  it("invokes TeamPolicyHook for allow, deny, thrown error (fail closed), and timeout (fail closed)", async () => {
    const company = await seedCompany();
    const ownerId = await seedUserMember(company.id, "owner");
    const actor = boardActor(company.id, ownerId, "owner");

    // 1. Explicit allow
    const seenActions: string[] = [];
    const allowHook: TeamPolicyHook = (input) => {
      seenActions.push(input.action);
      return { allowed: true, source: "test_hook" };
    };
    const allowSvc = teamService(db, { policyHook: allowHook });
    const team = await allowSvc.createTeam(company.id, { name: "Hook Allowed" }, actor);
    await allowSvc.assertTeamGrantAllowed({ companyId: company.id, teamId: team.id, actor });
    expect(seenActions).toEqual(["team.create", "team_grant.add"]);

    // 2. Explicit deny
    const denyApp = createApp(db, actor, {
      policyHook: () => ({ allowed: false, reason: "enterprise_lock", source: "test_hook" }),
    });
    const denyRes = await request(denyApp)
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Hook Denied" });
    expect(denyRes.status).toBe(403);
    expect(denyRes.body.error).toContain("enterprise_lock");

    // 3. Thrown error -> fail closed
    const throwApp = createApp(db, actor, {
      policyHook: () => {
        throw new Error("policy backend crashed");
      },
    });
    const throwRes = await request(throwApp)
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Hook Crashed" });
    expect(throwRes.status).toBe(403);

    // 4. Timeout -> fail closed
    const timeoutApp = createApp(db, actor, {
      policyHookTimeoutMs: 25,
      policyHook: () => new Promise(() => {}),
    });
    const timeoutRes = await request(timeoutApp)
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Hook Timed Out" });
    expect(timeoutRes.status).toBe(403);
  });

  it("enforces single-team invariant for low_trust_review agents in both addTeamMember and updatePermissions", async () => {
    const company = await seedCompany();
    const ownerId = await seedUserMember(company.id, "owner");
    const ownerActor = boardActor(company.id, ownerId, "owner");
    const ownerApp = createApp(db, ownerActor);

    const lowTrustAgent = await seedAgent(company.id, { trustPreset: "low_trust_review" });
    const standardAgent = await seedAgent(company.id, { trustPreset: "standard" });

    const teamA = (
      await request(ownerApp)
        .post(`/api/companies/${company.id}/teams`)
        .send({ name: "Team Alpha" })
    ).body;
    const teamB = (
      await request(ownerApp)
        .post(`/api/companies/${company.id}/teams`)
        .send({ name: "Team Beta" })
    ).body;

    // 1. Adding low_trust_review agent to 1st active team succeeds
    const firstAdd = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamA.id}/members`)
      .send({ subjectType: "agent", subjectId: lowTrustAgent.id });
    expect(firstAdd.status).toBe(201);

    // 2. Adding low_trust_review agent to 2nd active team fails with 409 Conflict
    const secondAdd = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamB.id}/members`)
      .send({ subjectType: "agent", subjectId: lowTrustAgent.id });
    expect(secondAdd.status).toBe(409);

    // 3. Standard agent can join 2 active teams (separate from low-trust teams)
    const teamStdA = (
      await request(ownerApp).post(`/api/companies/${company.id}/teams`).send({ name: "Std Team A" })
    ).body;
    const teamStdB = (
      await request(ownerApp).post(`/api/companies/${company.id}/teams`).send({ name: "Std Team B" })
    ).body;
    const stdA = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamStdA.id}/members`)
      .send({ subjectType: "agent", subjectId: standardAgent.id });
    expect(stdA.status).toBe(201);
    const stdB = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamStdB.id}/members`)
      .send({ subjectType: "agent", subjectId: standardAgent.id });
    expect(stdB.status).toBe(201);

    // 4. Switching multi-team standard agent to low_trust_review fails with 409 Conflict
    const agentsSvc = agentService(db);
    await expect(
      agentsSvc.updatePermissions(standardAgent.id, {
        canCreateAgents: false,
        trustPreset: LOW_TRUST_REVIEW_PRESET,
        authorizationPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET },
      }),
    ).rejects.toMatchObject({ status: 409 });

    // 5. After removing standardAgent from teamStdB, switching to low_trust_review succeeds
    const removeStdB = await request(ownerApp)
      .delete(`/api/companies/${company.id}/teams/${teamStdB.id}/members/${stdB.body.id}`);
    expect(removeStdB.status).toBe(200);

    const updatedAgent = await agentsSvc.updatePermissions(standardAgent.id, {
      canCreateAgents: false,
      trustPreset: LOW_TRUST_REVIEW_PRESET,
      authorizationPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET },
    });
    expect(updatedAgent?.permissions?.trustPreset).toBe(LOW_TRUST_REVIEW_PRESET);

    // 6. Archiving teamA allows lowTrustAgent to join teamB
    const archiveA = await request(ownerApp)
      .delete(`/api/companies/${company.id}/teams/${teamA.id}`);
    expect(archiveA.status).toBe(200);

    const joinAfterArchive = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamB.id}/members`)
      .send({ subjectType: "agent", subjectId: lowTrustAgent.id });
    expect(joinAfterArchive.status).toBe(201);
  });

  it("immediately revokes access on member removal and supports sargable SQL helper", async () => {
    const company = await seedCompany();
    const leadId = await seedUserMember(company.id, "operator");
    const memberId = await seedUserMember(company.id, "operator");

    const leadApp = createApp(db, boardActor(company.id, leadId, "operator"));
    const memberApp = createApp(db, boardActor(company.id, memberId, "operator"));

    const team = (
      await request(leadApp)
        .post(`/api/companies/${company.id}/teams`)
        .send({ name: "Secret Ops", defaultResourceVisibility: "team_private" })
    ).body;

    const added = (
      await request(leadApp)
        .post(`/api/companies/${company.id}/teams/${team.id}/members`)
        .send({ subjectType: "user", subjectId: memberId })
    ).body;

    // Member can read private team and appears in getActorTeamIds & SQL helper
    const readBefore = await request(memberApp)
      .get(`/api/companies/${company.id}/teams/${team.id}`);
    expect(readBefore.status).toBe(200);
    expect(await getActorTeamIds(db, company.id, "user", memberId)).toEqual([team.id]);

    const sqlBefore = await db
      .select({ id: teams.id })
      .from(teams)
      .where(
        and(
          eq(teams.id, team.id),
          actorHasTeamMembershipSql({
            companyIdColumn: teams.companyId,
            teamIdColumn: teams.id,
            subjectType: "user",
            subjectId: memberId,
          }),
        ),
      );
    expect(sqlBefore).toHaveLength(1);

    // Remove member
    const removed = await request(leadApp)
      .delete(`/api/companies/${company.id}/teams/${team.id}/members/${added.id}`);
    expect(removed.status).toBe(200);

    // Immediately revoked on next request (no cross-request positive cache)
    const readAfter = await request(memberApp)
      .get(`/api/companies/${company.id}/teams/${team.id}`);
    expect(readAfter.status).toBe(403);
    expect(await getActorTeamIds(db, company.id, "user", memberId)).toEqual([]);

    const sqlAfter = await db
      .select({ id: teams.id })
      .from(teams)
      .where(
        and(
          eq(teams.id, team.id),
          actorHasTeamMembershipSql({
            companyIdColumn: teams.companyId,
            teamIdColumn: teams.id,
            subjectType: "user",
            subjectId: memberId,
          }),
        ),
      );
    expect(sqlAfter).toHaveLength(0);
  });

  it("does not silently grant admins access to team_private teams and audits ?breakGlass=true with lead notification", async () => {
    const company = await seedCompany();
    const ownerId = await seedUserMember(company.id, "owner");
    const leadId = await seedUserMember(company.id, "operator");
    const outsiderId = await seedUserMember(company.id, "operator");

    const leadApp = createApp(db, boardActor(company.id, leadId, "operator"));
    const ownerApp = createApp(db, boardActor(company.id, ownerId, "owner"));
    const outsiderApp = createApp(db, boardActor(company.id, outsiderId, "operator"));

    const privateTeam = (
      await request(leadApp)
        .post(`/api/companies/${company.id}/teams`)
        .send({ name: "Security Incident", defaultResourceVisibility: "team_private" })
    ).body;

    // Owner does NOT silently inherit access to private team
    const ownerList = await request(ownerApp)
      .get(`/api/companies/${company.id}/teams`);
    expect(ownerList.status).toBe(200);
    expect(ownerList.body.map((t: any) => t.id)).not.toContain(privateTeam.id);

    const ownerReadWithoutBreakGlass = await request(ownerApp)
      .get(`/api/companies/${company.id}/teams/${privateTeam.id}`);
    expect(ownerReadWithoutBreakGlass.status).toBe(403);

    // Non-admin cannot use ?breakGlass=true
    const outsiderBreakGlass = await request(outsiderApp)
      .get(`/api/companies/${company.id}/teams/${privateTeam.id}?breakGlass=true`);
    expect(outsiderBreakGlass.status).toBe(403);

    // Subscribe to live events to verify visible notice to team leads
    const events: LiveEvent[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(company.id, (event) => {
      events.push(event);
    });

    try {
      const ownerBreakGlass = await request(ownerApp)
        .get(`/api/companies/${company.id}/teams/${privateTeam.id}?breakGlass=true`);
      expect(ownerBreakGlass.status).toBe(200);
      expect(ownerBreakGlass.body.id).toBe(privateTeam.id);
      expect(ownerBreakGlass.body.breakGlass).toBe(true);
    } finally {
      unsubscribe();
    }

    // Verify activity log audit entry
    const auditLogs = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, company.id),
          eq(activityLog.action, "team.break_glass_read"),
        ),
      );
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0]?.actorId).toBe(ownerId);
    expect(auditLogs[0]?.entityId).toBe(privateTeam.id);
    expect((auditLogs[0]?.details as any)?.teamLeadUserIds).toEqual([leadId]);

    // Verify live event emitted to notify team leads
    const breakGlassEvent = events.find((e) => e.type === "team.break_glass_read");
    expect(breakGlassEvent).toBeDefined();
    expect(breakGlassEvent?.payload?.teamId).toBe(privateTeam.id);
    expect(breakGlassEvent?.payload?.teamLeadUserIds).toEqual([leadId]);
  });

  it("blocks agent team-lead mutations when responsible user is not a team lead or admin, and runs registered TeamPolicyHook automatically", async () => {
    const company = await seedCompany();
    const leadUserId = await seedUserMember(company.id, "operator");
    const outsiderUserId = await seedUserMember(company.id, "operator");
    const leadAgent = await seedAgent(company.id);
    const targetAgent = await seedAgent(company.id);

    const leadApp = createApp(db, boardActor(company.id, leadUserId, "operator"));
    const team = (
      await request(leadApp)
        .post(`/api/companies/${company.id}/teams`)
        .send({ name: "Protected Pod", defaultResourceVisibility: "team_private" })
    ).body;

    // Promote leadAgent to team lead
    await request(leadApp)
      .post(`/api/companies/${company.id}/teams/${team.id}/members`)
      .send({ subjectType: "agent", subjectId: leadAgent.id, role: "lead" })
      .expect(201);

    // Confused-deputy: agent is lead, but responsible user is NOT lead/admin -> 403
    const confusedAgentApp = createApp(db, {
      type: "agent",
      companyId: company.id,
      agentId: leadAgent.id,
      source: "agent_key",
      onBehalfOfUserId: outsiderUserId,
      onBehalfOfMemberships: [{ companyId: company.id, membershipRole: "operator", status: "active" }],
    });
    const deniedEnroll = await request(confusedAgentApp)
      .post(`/api/companies/${company.id}/teams/${team.id}/members`)
      .send({ subjectType: "agent", subjectId: targetAgent.id, role: "member" });
    expect(deniedEnroll.status).toBe(403);

    // Agent lead with no responsible user also fails closed -> 403
    const unattributedAgentApp = createApp(db, {
      type: "agent",
      companyId: company.id,
      agentId: leadAgent.id,
      source: "agent_key",
    });
    const deniedUnattributed = await request(unattributedAgentApp)
      .post(`/api/companies/${company.id}/teams/${team.id}/members`)
      .send({ subjectType: "agent", subjectId: targetAgent.id, role: "member" });
    expect(deniedUnattributed.status).toBe(403);

    // Agent lead acting on behalf of a team lead human succeeds -> 201
    const authorizedAgentApp = createApp(db, {
      type: "agent",
      companyId: company.id,
      agentId: leadAgent.id,
      source: "agent_key",
      onBehalfOfUserId: leadUserId,
      onBehalfOfMemberships: [{ companyId: company.id, membershipRole: "operator", status: "active" }],
    });
    const allowedEnroll = await request(authorizedAgentApp)
      .post(`/api/companies/${company.id}/teams/${team.id}/members`)
      .send({ subjectType: "agent", subjectId: targetAgent.id, role: "member" });
    expect(allowedEnroll.status).toBe(201);

    // Registered global TeamPolicyHook runs automatically via teamService(db) without explicit options
    registerTeamPolicyHook(db, async (input) => {
      if (input.action === "team.create") {
        return { allowed: false, code: "PLAN_REQUIRED", reason: "Upgrade required for more teams" };
      }
      return { allowed: true };
    });
    try {
      const blockedCreate = await request(leadApp)
        .post(`/api/companies/${company.id}/teams`)
        .send({ name: "Blocked By Hook" });
      expect(blockedCreate.status).toBe(403);
    } finally {
      registerTeamPolicyHook(db, null);
    }
  });

  it("blocks mixed-trust agent teams (including concurrent races), blocks low-trust leads, enforces preset transitions, and reports agentTrustPosture (TS1-TS4)", async () => {
    const company = await seedCompany();
    const adminId = await seedUserMember(company.id, "admin");
    const adminActor = boardActor(company.id, adminId, "admin");
    const adminApp = createApp(db, adminActor);
    const svc = teamService(db);
    const agentsSvc = agentService(db);

    const stdAgentA = await seedAgent(company.id, { trustPreset: "standard" });
    const stdAgentB = await seedAgent(company.id, { trustPreset: "standard" });
    const lowAgentA = await seedAgent(company.id, { trustPreset: "low_trust_review" });
    const lowAgentB = await seedAgent(company.id, { trustPreset: "low_trust_review" });

    // Empty team reports agentTrustPosture: "empty"
    const emptyTeam = await svc.createTeam(company.id, { name: "Race Team" }, adminActor);
    expect(emptyTeam.agentTrustPosture).toBe("empty");
    expect(emptyTeam.standardTrustAgentCount).toBe(0);
    expect(emptyTeam.lowTrustAgentCount).toBe(0);

    // TS1: Concurrent mixed-trust addTeamMember into the same empty team serializes via FOR UPDATE
    const raceResults = await Promise.allSettled([
      svc.addTeamMember(
        company.id,
        emptyTeam.id,
        { subjectType: "agent", subjectId: stdAgentA.id, role: "member" },
        adminActor,
      ),
      svc.addTeamMember(
        company.id,
        emptyTeam.id,
        { subjectType: "agent", subjectId: lowAgentA.id, role: "member" },
        adminActor,
      ),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
    const rejected = raceResults.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as { status?: number; details?: { code?: string } }).status).toBe(409);
    expect((rejected[0]!.reason as { details?: { code?: string } }).details?.code).toBe(
      "low_trust_team_mixed_trust_conflict",
    );

    // Clean up Race Team membership and create separate standard and low-trust teams
    const stdTeam = await svc.createTeam(company.id, { name: "Engineering" }, adminActor);
    const lowTeam = await svc.createTeam(company.id, { name: "PR Triage" }, adminActor);

    // TS4: Low-trust agent cannot be added as team lead
    const badLeadRes = await request(adminApp)
      .post(`/api/companies/${company.id}/teams/${lowTeam.id}/members`)
      .send({ subjectType: "agent", subjectId: lowAgentB.id, role: "lead" });
    expect(badLeadRes.status).toBe(403);
    expect(badLeadRes.body.details?.code).toBe("low_trust_team_lead_forbidden");

    // Low-trust actor cannot create a team
    const lowActorApp = createApp(db, {
      type: "agent",
      companyId: company.id,
      agentId: lowAgentB.id,
      source: "agent_key",
      onBehalfOfUserId: adminId,
      onBehalfOfMemberships: [{ companyId: company.id, membershipRole: "admin", status: "active" }],
    });
    const lowCreateRes = await request(lowActorApp)
      .post(`/api/companies/${company.id}/teams`)
      .send({ name: "Unauthorized Team" });
    expect(lowCreateRes.status).toBe(403);
    expect(lowCreateRes.body.details?.code).toBe("low_trust_team_lead_forbidden");

    // Add lowAgentB as member to lowTeam, then attempt promotion to lead -> 403
    const lowMember = await svc.addTeamMember(
      company.id,
      lowTeam.id,
      { subjectType: "agent", subjectId: lowAgentB.id, role: "member" },
      adminActor,
    );
    const promoteRes = await request(adminApp)
      .patch(`/api/companies/${company.id}/teams/${lowTeam.id}/members/${lowMember.id}`)
      .send({ role: "lead" });
    expect(promoteRes.status).toBe(403);
    expect(promoteRes.body.details?.code).toBe("low_trust_team_lead_forbidden");

    // Adding standard agent to lowTeam fails with 409
    const mixStdIntoLow = await request(adminApp)
      .post(`/api/companies/${company.id}/teams/${lowTeam.id}/members`)
      .send({ subjectType: "agent", subjectId: stdAgentB.id, role: "member" });
    expect(mixStdIntoLow.status).toBe(409);
    expect(mixStdIntoLow.body.details?.code).toBe("low_trust_team_mixed_trust_conflict");

    // Add stdAgentB + a second standard agent to stdTeam; check posture
    const stdAgentC = await seedAgent(company.id, { trustPreset: "standard" });
    await svc.addTeamMember(
      company.id,
      stdTeam.id,
      { subjectType: "agent", subjectId: stdAgentB.id, role: "member" },
      adminActor,
    );
    await svc.addTeamMember(
      company.id,
      stdTeam.id,
      { subjectType: "agent", subjectId: stdAgentC.id, role: "member" },
      adminActor,
    );
    const enrichedStd = await svc.getTeam(company.id, stdTeam.id, adminActor);
    expect(enrichedStd.agentTrustPosture).toBe("standard");
    expect(enrichedStd.standardTrustAgentCount).toBe(2);
    expect(enrichedStd.lowTrustAgentCount).toBe(0);

    // Adding low-trust agent to stdTeam fails with 409
    const lowAgentC = await seedAgent(company.id, { trustPreset: "low_trust_review" });
    const mixLowIntoStd = await request(adminApp)
      .post(`/api/companies/${company.id}/teams/${stdTeam.id}/members`)
      .send({ subjectType: "agent", subjectId: lowAgentC.id, role: "member" });
    expect(mixLowIntoStd.status).toBe(409);
    expect(mixLowIntoStd.body.details?.code).toBe("low_trust_team_mixed_trust_conflict");

    // Add lowAgentC to lowTeam -> two low-trust agents in same team succeeds
    await svc.addTeamMember(
      company.id,
      lowTeam.id,
      { subjectType: "agent", subjectId: lowAgentC.id, role: "member" },
      adminActor,
    );
    const enrichedLow = await svc.getTeam(company.id, lowTeam.id, adminActor);
    expect(enrichedLow.agentTrustPosture).toBe("low_trust");
    expect(enrichedLow.standardTrustAgentCount).toBe(0);
    expect(enrichedLow.lowTrustAgentCount).toBe(2);

    // TS2: Upgrading lowAgentB -> standard while lowAgentC is in lowTeam -> 409
    await expect(
      agentsSvc.updatePermissions(lowAgentB.id, { canCreateAgents: false, trustPreset: "standard" }),
    ).rejects.toMatchObject({
      status: 409,
      details: { code: "low_trust_team_mixed_trust_conflict" },
    });

    // TS3: Downgrading stdAgentB -> low_trust_review while stdAgentC is in stdTeam -> 409
    await expect(
      agentsSvc.updatePermissions(stdAgentB.id, {
        canCreateAgents: false,
        trustPreset: LOW_TRUST_REVIEW_PRESET,
      }),
    ).rejects.toMatchObject({
      status: 409,
      details: { code: "low_trust_team_mixed_trust_conflict" },
    });

    // Solo standard lead downgraded to low_trust_review succeeds and auto-demotes lead -> member
    const soloTeam = await svc.createTeam(company.id, { name: "Solo Team" }, adminActor);
    const soloAgent = await seedAgent(company.id, { trustPreset: "standard" });
    const soloMember = await svc.addTeamMember(
      company.id,
      soloTeam.id,
      { subjectType: "agent", subjectId: soloAgent.id, role: "lead" },
      adminActor,
    );
    await agentsSvc.updatePermissions(soloAgent.id, {
      canCreateAgents: false,
      trustPreset: LOW_TRUST_REVIEW_PRESET,
    });
    const [demotedRow] = await db
      .select({ role: teamMembers.role })
      .from(teamMembers)
      .where(eq(teamMembers.id, soloMember.id));
    expect(demotedRow?.role).toBe("member");
  });

  it("lets standard-trust user-directed agents discover private teams their responsible user belongs to, without exposing unrelated or low-trust private teams", async () => {
    const company = await seedCompany();
    const ownerId = await seedUserMember(company.id, "owner");
    const otherUserId = await seedUserMember(company.id, "operator");
    const ownerActor = boardActor(company.id, ownerId, "owner");
    const otherActor = boardActor(company.id, otherUserId, "operator");

    const svc = teamService(db);
    const foundersTeam = await svc.createTeam(
      company.id,
      { name: "Founders", defaultResourceVisibility: "team_private" },
      ownerActor,
    );
    const otherPrivateTeam = await svc.createTeam(
      company.id,
      { name: "Other Private", defaultResourceVisibility: "team_private" },
      otherActor,
    );
    const openTeam = await svc.createTeam(
      company.id,
      { name: "Company Open", defaultResourceVisibility: "company_open" },
      ownerActor,
    );

    const stdAgent = await seedAgent(company.id, { trustPreset: "standard" });
    const lowAgent = await seedAgent(company.id, { trustPreset: "low_trust_review" });

    // Standard-trust agent directed by owner (who is in Founders) discovers Founders + openTeam, not otherPrivateTeam
    const stdApp = createApp(db, {
      type: "agent",
      agentId: stdAgent.id,
      companyId: company.id,
      onBehalfOfUserId: ownerId,
      onBehalfOfMemberships: [{ companyId: company.id, membershipRole: "owner", status: "active" }],
      source: "agent_jwt",
    });
    const stdRes = await request(stdApp).get(`/api/companies/${company.id}/teams`);
    expect(stdRes.status).toBe(200);
    const stdTeamIds = (stdRes.body as Array<{ id: string }>).map((t) => t.id);
    expect(stdTeamIds).toContain(foundersTeam.id);
    expect(stdTeamIds).toContain(openTeam.id);
    expect(stdTeamIds).not.toContain(otherPrivateTeam.id);

    // Low-trust agent directed by owner still does NOT discover private teams it is not a member of
    const lowApp = createApp(db, {
      type: "agent",
      agentId: lowAgent.id,
      companyId: company.id,
      onBehalfOfUserId: ownerId,
      onBehalfOfMemberships: [{ companyId: company.id, membershipRole: "owner", status: "active" }],
      source: "agent_jwt",
    });
    const lowRes = await request(lowApp).get(`/api/companies/${company.id}/teams`);
    expect(lowRes.status).toBe(200);
    const lowTeamIds = (lowRes.body as Array<{ id: string }>).map((t) => t.id);
    expect(lowTeamIds).toContain(openTeam.id);
    expect(lowTeamIds).not.toContain(foundersTeam.id);
    expect(lowTeamIds).not.toContain(otherPrivateTeam.id);
  });
});
