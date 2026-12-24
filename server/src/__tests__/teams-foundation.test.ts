import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import express from "express";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  principalPermissionGrants,
  teamMembers,
  teams,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET, pluginManifestV1Schema, type LiveEvent, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { accessService } from "../services/access.js";
import { createPluginWorkerManager } from "../services/plugin-worker-manager.js";
import { registerDbPluginWorkerManager, unregisterDbPluginWorkerManager } from "../services/plugin-worker-registry.js";
import { authorizationReadScope, actorHasTeamMembershipSql, getActorTeamIds, withFreshAuthorizationReads } from "../services/authorization-read-scope.js";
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

  it("resolves one plugin scope per member and authorization pass, including shared agents", async () => {
    const { id: companyId } = await seedCompany();
    const leadId = await seedUserMember(companyId, "owner");
    const memberId = await seedUserMember(companyId, "operator");
    const sharedId = (await seedAgent(companyId)).id;
    const foreignId = (await seedAgent((await seedCompany()).id)).id;
    const hiddenId = (await seedAgent(companyId)).id;
    const [team] = await db.insert(teams).values({ companyId, name: "Support", slug: "support" }).returning();
    const teamId = team!.id;
    await db.insert(teamMembers).values([leadId, memberId].map((subjectId) => ({
      companyId, teamId, subjectType: "user" as const, subjectId,
    })));

    const pluginId = randomUUID();
    const manifest: PaperclipPluginManifestV1 = {
      id: "test.agent-scope", apiVersion: 1, version: "1.0.0", displayName: "Agent scope",
      description: "Test provider", author: "Paperclip", categories: ["automation"],
      capabilities: ["agents.scope.provide"], entrypoints: { worker: "dist/worker.js" },
    };
    expect(pluginManifestV1Schema.parse(manifest).capabilities).toEqual(manifest.capabilities);
    await db.insert(plugins).values({
      id: pluginId, pluginKey: manifest.id, packageName: manifest.id, version: manifest.version,
      status: "ready", manifestJson: manifest,
    });
    const manager = createPluginWorkerManager();
    const access = accessService(db);
    const resolve = (userId: string) => access.resolveMemberAgentScope({
      actor: boardActor(companyId, userId), companyId, binding: { companyId, userId, pluginId },
    });
    const policy = { teamId, leadId, sharedId, hiddenId, foreignId, revision: "v1" };
    const readConfig = vi.fn(async (): Promise<Record<string, unknown>> => policy);
    try {
      registerDbPluginWorkerManager(db, manager);
      await manager.startWorker(pluginId, {
        entrypointPath: fileURLToPath(new URL("./fixtures/plugin-worker-member-agent-scope.mjs", import.meta.url)),
        execArgv: ["--import", createRequire(import.meta.url).resolve("tsx")],
        manifest, config: {}, apiVersion: 1, instanceInfo: { instanceId: "test", hostVersion: "1" },
        hostHandlers: { "config.get": readConfig },
      });
      const unavailable = { status: 503, message: "Member agent scope unavailable" };
      await expect(resolve(leadId)).rejects.toMatchObject(unavailable);
      await db.insert(pluginConfig).values({ companyId, pluginId });
      const [lead, repeated, member] = await withFreshAuthorizationReads(() =>
        Promise.all([resolve(leadId), resolve(leadId), resolve(memberId)]),
      );
      expect(readConfig).toHaveBeenCalledTimes(2);
      expect(lead).toBe(repeated);
      expect(lead).toEqual({ revision: "v1", agentIds: {
        discover: [sharedId], chat: [sharedId], assignTask: [sharedId],
      } });
      expect(member?.agentIds).toEqual({ discover: [sharedId], chat: [sharedId], assignTask: [] });
      expect(Object.isFrozen(lead?.agentIds.discover)).toBe(true);
      await db.delete(teamMembers).where(eq(teamMembers.subjectId, memberId));
      expect((await resolve(memberId))?.agentIds).toEqual({ discover: [], chat: [], assignTask: [] });
      await db.update(teams).set({ archivedAt: new Date() }).where(eq(teams.id, teamId));
      expect((await resolve(leadId))?.agentIds.discover).toEqual([]);

      await db.insert(pluginCompanySettings).values({ companyId, pluginId, enabled: false });
      await expect(resolve(memberId)).rejects.toMatchObject(unavailable);
      await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.pluginId, pluginId));
      await db.update(plugins).set({ version: "2.0.0" }).where(eq(plugins.id, pluginId));
      await expect(resolve(leadId)).rejects.toMatchObject(unavailable);
      await db.update(plugins).set({ version: manifest.version }).where(eq(plugins.id, pluginId));
      for (const response of [
        { mode: "invalid", result: { revision: "v2", agentIds: { discover: [sharedId] } } },
        { mode: "invalid", result: { revision: "v2", agentIds: { discover: ["*"], chat: [], assignTask: [] } } },
        { mode: "invalid", result: { revision: " ", agentIds: { discover: [], chat: [], assignTask: [] } } },
        { mode: "error" },
      ]) {
        readConfig.mockResolvedValueOnce(response);
        await withFreshAuthorizationReads(async () => {
          await expect(resolve(leadId)).rejects.toMatchObject(unavailable);
          await expect(resolve(leadId)).rejects.toMatchObject(unavailable);
        });
      }
      expect((await resolve(leadId))?.revision).toBe("v1");
      readConfig.mockResolvedValueOnce({ mode: "timeout" });
      await expect(resolve(leadId)).rejects.toMatchObject(unavailable);
      await expect(resolve(memberId)).rejects.toMatchObject(unavailable);
    } finally {
      unregisterDbPluginWorkerManager(db);
      await manager.stopAll();
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("requires a matching member and an available provider only for an explicit binding", async () => {
    const { id: companyId } = await seedCompany();
    const userId = await seedUserMember(companyId, "operator");
    const actor = boardActor(companyId, userId);
    const access = accessService(db);
    const binding = { companyId, userId, pluginId: randomUUID() };
    await expect(access.resolveMemberAgentScope({ actor, companyId, binding: null })).resolves.toBeNull();
    await expect(access.resolveMemberAgentScope({ actor, companyId, binding })).rejects.toMatchObject({ status: 503 });
    for (const mismatch of [{ userId: randomUUID() }, { companyId: randomUUID() }]) {
      await expect(access.resolveMemberAgentScope({
        actor, companyId, binding: { ...binding, ...mismatch },
      })).rejects.toMatchObject({ status: 403 });
    }
    for (const invalid of [
      { ...actor, source: "local_implicit" as const },
      { ...actor, companyIds: [] },
      { ...actor, type: "agent" as const },
    ]) {
      await expect(access.resolveMemberAgentScope({ actor: invalid, companyId, binding })).rejects.toMatchObject({ status: 403 });
    }
    const outsiderId = randomUUID();
    await expect(access.resolveMemberAgentScope({
      actor: { ...boardActor(companyId, outsiderId), isInstanceAdmin: true }, companyId, binding: { ...binding, userId: outsiderId },
    })).rejects.toMatchObject({ status: 403 });
  });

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

    // 3. Standard agent can join 2 active teams
    const stdA = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamA.id}/members`)
      .send({ subjectType: "agent", subjectId: standardAgent.id });
    expect(stdA.status).toBe(201);
    const stdB = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/${teamB.id}/members`)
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

    // 5. After removing standardAgent from teamB, switching to low_trust_review succeeds
    const removeStdB = await request(ownerApp)
      .delete(`/api/companies/${company.id}/teams/${teamB.id}/members/${stdB.body.id}`);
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
});
