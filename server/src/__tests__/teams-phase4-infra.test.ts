import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  authUsers,
  budgetIncidents,
  companies,
  companyMemberships,
  connectionGrants,
  costEvents,
  createDb,
  environments,
  instanceSettings,
  projects,
  responsibilities,
  responsibilityPermissions,
  teamMembers,
  teams,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/error-handler.js";
import { authorizationReadScope } from "../services/authorization-read-scope.js";
import { canActorReadApproval, type AuthorizationActor } from "../services/authorization.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { budgetService, flushBudgetEvaluationWork } from "../services/budgets.js";
import { decisionQueueService } from "../services/decision-queues.js";
import { environmentService } from "../services/environments.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { responsibilityService } from "../services/responsibilities.js";
import { teamService } from "../services/teams.js";
import { approvalRoutes } from "../routes/approvals.js";
import { decisionQueueRoutes } from "../routes/decision-queues.js";
import { environmentRoutes } from "../routes/environments.js";
import { responsibilityRoutes } from "../routes/responsibilities.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

function boardActor(
  companyId: string,
  userId: string,
  membershipRole: "owner" | "admin" | "operator" | "viewer" = "operator",
): AuthorizationActor {
  return {
    type: "board",
    userId,
    companyIds: [companyId],
    memberships: [{ companyId, membershipRole, status: "active" }],
    source: "session",
    isInstanceAdmin: false,
  };
}

describeEmbeddedPostgres("teams Phase 4 — infra, budgets & governance", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdEnvironmentIds: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-teams-phase4-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    for (const envId of createdEnvironmentIds.splice(0)) {
      await db.delete(environments).where(eq(environments.id, envId));
    }
    createdCompanyIds.splice(0);
    createdUserIds.splice(0);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function createFixture() {
    const companyId = randomUUID();
    const issuePrefix = `T${Math.floor(Math.random() * 9000 + 1000)}`;
    await db.insert(companies).values({
      id: companyId,
      name: `Phase4 Co ${issuePrefix}`,
      issuePrefix,
      status: "active",
    });
    createdCompanyIds.push(companyId);

    const adminUserId = `user-admin-${randomUUID().slice(0, 8)}`;
    const memberUserId = `user-member-${randomUUID().slice(0, 8)}`;
    const outsiderUserId = `user-outsider-${randomUUID().slice(0, 8)}`;
    for (const [id, name, role] of [
      [adminUserId, "Admin User", "admin"],
      [memberUserId, "Team Member", "operator"],
      [outsiderUserId, "Outsider User", "operator"],
    ] as const) {
      const now = new Date();
      await db.insert(authUsers).values({
        id,
        name,
        email: `${id}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      createdUserIds.push(id);
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: id,
        membershipRole: role,
        status: "active",
      });
      await ensureHumanRoleDefaultGrants(db, {
        companyId,
        principalId: id,
        membershipRole: role,
        grantedByUserId: null,
      });
    }

    const teamAgentId = randomUUID();
    const outsiderAgentId = randomUUID();
    await db.insert(agents).values([
      {
        id: teamAgentId,
        companyId,
        name: "Team Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      },
      {
        id: outsiderAgentId,
        companyId,
        name: "Outsider Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      },
    ]);

    const [team] = await db
      .insert(teams)
      .values({
        companyId,
        slug: `eng-${randomUUID().slice(0, 6)}`,
        name: "Engineering Team",
        defaultResourceVisibility: "team_private",
      })
      .returning();
    await db.insert(teamMembers).values([
      {
        companyId,
        teamId: team!.id,
        subjectType: "user",
        subjectId: memberUserId,
        role: "lead",
      },
      {
        companyId,
        teamId: team!.id,
        subjectType: "agent",
        subjectId: teamAgentId,
        role: "member",
      },
    ]);

    const teamProjectId = randomUUID();
    const otherProjectId = randomUUID();
    await db.insert(projects).values([
      {
        id: teamProjectId,
        companyId,
        name: "Team Project",
        ownerTeamId: team.id,
      },
      {
        id: otherProjectId,
        companyId,
        name: "Other Project",
      },
    ]);

    return {
      companyId,
      adminUserId,
      memberUserId,
      outsiderUserId,
      teamAgentId,
      outsiderAgentId,
      team,
      teamProjectId,
      otherProjectId,
    };
  }

  function makeApp(actor: AuthorizationActor, mount: (app: express.Express) => void) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use(authorizationReadScope);
    mount(app);
    app.use(errorHandler);
    return app;
  }

  it("tracks spend across team agents/projects and triggers warning + hard-stop auto-pause + resume", async () => {
    const fx = await createFixture();
    const budgets = budgetService(db);

    // Rejects nonexistent team
    await expect(
      budgets.upsertPolicy(
        fx.companyId,
        {
          scopeType: "team",
          scopeId: randomUUID(),
          amount: 1000,
          warnPercent: 80,
          hardStopEnabled: true,
          windowKind: "calendar_month_utc",
        },
        fx.adminUserId,
      ),
    ).rejects.toThrow(/Team not found/);

    // Create team budget policy: $10.00 (1000 cents), warn at 80% (800 cents)
    const policy = await budgets.upsertPolicy(
      fx.companyId,
      {
        scopeType: "team",
        scopeId: fx.team.id,
        amount: 1000,
        warnPercent: 80,
        hardStopEnabled: true,
        windowKind: "calendar_month_utc",
      },
      fx.adminUserId,
    );
    expect(policy.scopeType).toBe("team");
    expect(policy.scopeId).toBe(fx.team.id);
    expect(policy.scopeName).toBe("Engineering Team");
    expect(policy.status).toBe("ok");

    // Non-team agent on non-team project spends 5000 cents -> should NOT count toward team budget
    await db.insert(costEvents).values({
      companyId: fx.companyId,
      agentId: fx.outsiderAgentId,
      projectId: fx.otherProjectId,
      provider: "openai",
      biller: "openai",
      billingType: "metered_api",
      model: "gpt-5",
      inputTokens: 1000,
      outputTokens: 500,
      costCents: 5000,
      costStatus: "priced",
      occurredAt: new Date(),
    });
    await budgets.evaluateAffectedScopes(fx.companyId, fx.outsiderAgentId, fx.otherProjectId);
    await flushBudgetEvaluationWork(db, { companyId: fx.companyId });
    let overview = await budgets.overview(fx.companyId, { scopeType: "team", scopeId: fx.team.id });
    expect(overview.policies[0]?.observedAmount).toBe(0);
    expect(overview.policies[0]?.status).toBe("ok");

    // Team agent spends 500 cents + outsider agent on team-owned project spends 350 cents = 850 cents (>= 80% warn)
    await db.insert(costEvents).values([
      {
        companyId: fx.companyId,
        agentId: fx.teamAgentId,
        projectId: fx.otherProjectId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 500,
        outputTokens: 200,
        costCents: 500,
        costStatus: "priced",
        occurredAt: new Date(),
      },
      {
        companyId: fx.companyId,
        agentId: fx.outsiderAgentId,
        projectId: fx.teamProjectId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 300,
        outputTokens: 150,
        costCents: 350,
        costStatus: "priced",
        occurredAt: new Date(),
      },
    ]);
    await budgets.evaluateAffectedScopes(fx.companyId, fx.teamAgentId, fx.teamProjectId);
    await flushBudgetEvaluationWork(db, { companyId: fx.companyId });

    overview = await budgets.overview(fx.companyId, { scopeType: "team", scopeId: fx.team.id });
    expect(overview.policies[0]?.observedAmount).toBe(850);
    expect(overview.policies[0]?.status).toBe("warning");
    expect(overview.activeIncidents.some((i) => i.thresholdType === "soft" && i.scopeType === "team")).toBe(true);
    expect(await budgets.getInvocationBlock(fx.companyId, fx.teamAgentId)).toBeNull();

    // Team agent spends another 200 cents -> total 1050 cents >= 1000 hard-stop!
    await db.insert(costEvents).values({
      companyId: fx.companyId,
      agentId: fx.teamAgentId,
      projectId: fx.teamProjectId,
      provider: "openai",
      biller: "openai",
      billingType: "metered_api",
      model: "gpt-5",
      inputTokens: 200,
      outputTokens: 100,
      costCents: 200,
      costStatus: "priced",
      occurredAt: new Date(),
    });
    await budgets.evaluateAffectedScopes(fx.companyId, fx.teamAgentId, fx.teamProjectId);
    await flushBudgetEvaluationWork(db, { companyId: fx.companyId });

    overview = await budgets.overview(fx.companyId, { scopeType: "team", scopeId: fx.team.id });
    expect(overview.policies[0]?.observedAmount).toBe(1050);
    expect(overview.policies[0]?.status).toBe("hard_stop");
    expect(overview.policies[0]?.paused).toBe(true);
    const hardIncident = overview.activeIncidents.find(
      (i) => i.thresholdType === "hard" && i.scopeType === "team" && i.scopeId === fx.team.id,
    );
    expect(hardIncident).toBeDefined();

    // Team agent and team project are paused & blocked; outsider agent on other project is unaffected
    const [teamAgentRow] = await db.select().from(agents).where(eq(agents.id, fx.teamAgentId));
    const [teamProjectRow] = await db.select().from(projects).where(eq(projects.id, fx.teamProjectId));
    const [otherProjectRow] = await db.select().from(projects).where(eq(projects.id, fx.otherProjectId));
    expect(teamAgentRow?.lifecycleHolds).toContain("budget");
    expect(teamProjectRow?.pauseReason).toBe("budget");
    expect(otherProjectRow?.pauseReason).toBeNull();

    const teamAgentBlock = await budgets.getInvocationBlock(fx.companyId, fx.teamAgentId);
    expect(teamAgentBlock?.scopeType).toBe("team");
    const teamProjectBlock = await budgets.getInvocationBlock(fx.companyId, fx.outsiderAgentId, {
      projectId: fx.teamProjectId,
    });
    expect(teamProjectBlock?.scopeType).toBe("team");
    const outsiderBlock = await budgets.getInvocationBlock(fx.companyId, fx.outsiderAgentId, {
      projectId: fx.otherProjectId,
    });
    expect(outsiderBlock).toBeNull();

    // Resolve incident by raising budget -> resumes team agent & team project and unblocks
    await budgets.resolveIncident(
      fx.companyId,
      hardIncident!.id,
      { action: "raise_budget_and_resume", amount: 2500 },
      fx.adminUserId,
    );
    const [resumedAgent] = await db.select().from(agents).where(eq(agents.id, fx.teamAgentId));
    const [resumedProject] = await db.select().from(projects).where(eq(projects.id, fx.teamProjectId));
    expect(resumedAgent?.lifecycleHolds).not.toContain("budget");
    expect(resumedProject?.pauseReason).toBeNull();
    expect(await budgets.getInvocationBlock(fx.companyId, fx.teamAgentId)).toBeNull();
  });

  it("enforces environment_access_members (default open, team restriction, confused-deputy intersection, and break-glass)", async () => {
    const fx = await createFixture();
    const envSvc = environmentService(db);

    const env = await envSvc.create({
      name: "Team Sandbox Env",
      driver: "sandbox",
      status: "active",
      config: { provider: "daytona" },
      envVars: {},
    });
    createdEnvironmentIds.push(env.id);

    // Default open when environment_access_members has 0 rows
    expect(await envSvc.canActorAccessEnvironment(fx.companyId, env.id, { userId: fx.outsiderUserId })).toBe(true);
    expect(await envSvc.canActorAccessEnvironment(fx.companyId, env.id, { agentId: fx.outsiderAgentId })).toBe(true);

    // Restrict environment to fx.team
    const memberRow = await envSvc.addAccessMember(fx.companyId, env.id, {
      subjectType: "team",
      subjectId: fx.team.id,
      createdByUserId: fx.adminUserId,
    });
    expect(memberRow.subjectType).toBe("team");
    expect((await envSvc.listAccessMembers(fx.companyId, env.id)).length).toBe(1);

    // Team member user & team agent allowed; outsider user & outsider agent denied
    expect(await envSvc.canActorAccessEnvironment(fx.companyId, env.id, { userId: fx.memberUserId })).toBe(true);
    expect(await envSvc.canActorAccessEnvironment(fx.companyId, env.id, { userId: fx.outsiderUserId })).toBe(false);
    expect(await envSvc.canActorAccessEnvironment(fx.companyId, env.id, { userId: fx.adminUserId })).toBe(false);
    expect(await envSvc.canActorAccessEnvironment(fx.companyId, env.id, { agentId: fx.teamAgentId })).toBe(true);
    expect(await envSvc.canActorAccessEnvironment(fx.companyId, env.id, { agentId: fx.outsiderAgentId })).toBe(false);

    // Confused-deputy intersection: agent ∩ responsibleUser
    expect(
      await envSvc.canActorAccessEnvironment(fx.companyId, env.id, {
        agentId: fx.teamAgentId,
        responsibleUserId: fx.memberUserId,
      }),
    ).toBe(true);
    expect(
      await envSvc.canActorAccessEnvironment(fx.companyId, env.id, {
        agentId: fx.teamAgentId,
        responsibleUserId: fx.outsiderUserId,
      }),
    ).toBe(false);
    expect(
      await envSvc.canActorAccessEnvironment(fx.companyId, env.id, {
        agentId: fx.outsiderAgentId,
        responsibleUserId: fx.memberUserId,
      }),
    ).toBe(false);
    await expect(
      envSvc.assertActorAccess(fx.companyId, env.id, {
        agentId: fx.teamAgentId,
        responsibleUserId: fx.outsiderUserId,
      }),
    ).rejects.toThrow(/does not have access/);

    // Route-level list & get checks
    const memberApp = makeApp(boardActor(fx.companyId, fx.memberUserId, "operator"), (app) => {
      app.use("/api", environmentRoutes(db));
    });
    const outsiderApp = makeApp(boardActor(fx.companyId, fx.outsiderUserId, "operator"), (app) => {
      app.use("/api", environmentRoutes(db));
    });
    const adminApp = makeApp(boardActor(fx.companyId, fx.adminUserId, "admin"), (app) => {
      app.use("/api", environmentRoutes(db));
    });

    const memberList = await request(memberApp).get(`/api/companies/${fx.companyId}/environments`);
    expect(memberList.status).toBe(200);
    expect(memberList.body.some((e: { id: string }) => e.id === env.id)).toBe(true);

    const outsiderList = await request(outsiderApp).get(`/api/companies/${fx.companyId}/environments`);
    expect(outsiderList.status).toBe(200);
    expect(outsiderList.body.some((e: { id: string }) => e.id === env.id)).toBe(false);

    const outsiderGet = await request(outsiderApp).get(`/api/environments/${env.id}?companyId=${fx.companyId}`);
    expect(outsiderGet.status).toBe(404);

    // Non-member admin gets 404 without breakGlass, 200 with audited ?breakGlass=true
    const adminGet = await request(adminApp).get(`/api/environments/${env.id}?companyId=${fx.companyId}`);
    expect(adminGet.status).toBe(404);

    const adminBreakGlass = await request(adminApp).get(
      `/api/environments/${env.id}?companyId=${fx.companyId}&breakGlass=true`,
    );
    expect(adminBreakGlass.status).toBe(200);
    expect(adminBreakGlass.body.id).toBe(env.id);

    const [auditRow] = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, fx.companyId),
          eq(activityLog.action, "team.break_glass_read"),
        ),
      );
    expect(auditRow).toBeDefined();

    // Removing the last access member reverts environment to default-open
    await envSvc.removeAccessMember(fx.companyId, env.id, memberRow.id);
    expect(await envSvc.canActorAccessEnvironment(fx.companyId, env.id, { userId: fx.outsiderUserId })).toBe(true);
  });

  it("enforces team-scoped AI connection grants and installs during list and select", async () => {
    const fx = await createFixture();
    const appId = randomUUID();
    const connId = randomUUID();
    const grantId = randomUUID();

    await db.insert(toolApplications).values({
      id: appId,
      companyId: fx.companyId,
      applicationKey: `openai-team-${randomUUID().slice(0, 6)}`,
      name: "OpenAI",
      type: "rest_api",
    });
    await db.insert(toolConnections).values({
      id: connId,
      companyId: fx.companyId,
      applicationId: appId,
      name: "Team OpenAI Key",
      uid: connId,
      connectionPurpose: "ai",
      transport: "runtime_auth",
      enabled: true,
      status: "active",
      healthStatus: "ok",
      config: {
        ai: {
          provider: "openai",
          method: "api_key",
        },
      },
      createdByUserId: fx.memberUserId,
    });
    await db.insert(connectionGrants).values({
      id: grantId,
      companyId: fx.companyId,
      connectionId: connId,
      kind: "team",
      subjectTeamId: fx.team.id,
      status: "active",
      credentialSecretRefs: [],
    });
    await db.insert(toolConnectionInstalls).values({
      companyId: fx.companyId,
      connectionId: connId,
      targetType: "team",
      targetId: fx.team.id,
      createdByUserId: fx.memberUserId,
    });

    const aiSvc = aiConnectionService(db);
    const memberAccounts = await aiSvc.list(fx.companyId, fx.memberUserId);
    expect(memberAccounts.some((a) => a.id === connId && a.grantId === grantId)).toBe(true);

    const outsiderAccounts = await aiSvc.list(fx.companyId, fx.outsiderUserId);
    expect(outsiderAccounts.some((a) => a.id === connId)).toBe(false);

    const binding = {
      mode: "shared" as const,
      provider: "openai" as const,
      method: "api_key" as const,
      connectionId: connId,
      grantId,
    };

    // Team member user + team member agent -> allowed
    const selected = await aiSvc.select({
      companyId: fx.companyId,
      userId: fx.memberUserId,
      agentId: fx.teamAgentId,
      adapterType: "codex_local",
      binding,
    });
    expect(selected.grant.id).toBe(grantId);

    // Team member user + outsider agent -> forbidden
    await expect(
      aiSvc.select({
        companyId: fx.companyId,
        userId: fx.memberUserId,
        agentId: fx.outsiderAgentId,
        adapterType: "codex_local",
        binding,
      }),
    ).rejects.toThrow(/not permitted for this agent/);

    // Outsider user + team member agent -> denied
    await expect(
      aiSvc.select({
        companyId: fx.companyId,
        userId: fx.outsiderUserId,
        agentId: fx.teamAgentId,
        adapterType: "codex_local",
        binding,
      }),
    ).rejects.toThrow();
  });

  it("enforces team membership on responsibilities, decision_queues, and team approvals with 404 + audited break-glass", async () => {
    const fx = await createFixture();

    // Enable responsibilities feature flag
    await db
      .insert(instanceSettings)
      .values({
        singletonKey: "default",
        experimental: { enableResponsibilities: true, enableRecords: true },
      })
      .onConflictDoUpdate({
        target: instanceSettings.singletonKey,
        set: { experimental: { enableResponsibilities: true, enableRecords: true } },
      });

    // 1) Responsibilities: ownerTeamId + principalType='team' + restricted
    const respSvc = responsibilityService(db);
    const createdResp = await respSvc.create(
      fx.companyId,
      {
        title: "Team Reliability Bar",
        ownerTeamId: fx.team.id,
      },
      { type: "board", userId: fx.memberUserId },
      fx.memberUserId,
      { barOptional: true },
    );
    const respId = createdResp.responsibility.id;
    await db
      .update(responsibilities)
      .set({ accessMode: "restricted" })
      .where(eq(responsibilities.id, respId));
    await db.insert(responsibilityPermissions).values({
      companyId: fx.companyId,
      responsibilityId: respId,
      principalType: "team",
      principalId: fx.team.id,
      canRead: true,
      canEdit: true,
      canManage: false,
    });

    const memberRespApp = makeApp(boardActor(fx.companyId, fx.memberUserId, "operator"), (app) => {
      app.use("/api", responsibilityRoutes(db));
    });
    const outsiderRespApp = makeApp(boardActor(fx.companyId, fx.outsiderUserId, "operator"), (app) => {
      app.use("/api", responsibilityRoutes(db));
    });
    const adminRespApp = makeApp(boardActor(fx.companyId, fx.adminUserId, "admin"), (app) => {
      app.use("/api", responsibilityRoutes(db));
    });

    const memberRespGet = await request(memberRespApp).get(`/api/responsibilities/${respId}`);
    expect(memberRespGet.status).toBe(200);
    expect(memberRespGet.body.ownerTeamId).toBe(fx.team.id);

    const outsiderRespGet = await request(outsiderRespApp).get(`/api/responsibilities/${respId}`);
    expect(outsiderRespGet.status).toBe(404);

    // No silent admin inheritance -> 404 without breakGlass, 200 with audited breakGlass
    const adminRespGet = await request(adminRespApp).get(`/api/responsibilities/${respId}`);
    expect(adminRespGet.status).toBe(404);

    const adminRespBg = await request(adminRespApp).get(`/api/responsibilities/${respId}?breakGlass=true`);
    expect(adminRespBg.status).toBe(200);

    // 2) Decision Queues: ownerTeamId + visibility='private'
    const dqSvc = decisionQueueService(db);
    await dqSvc.create({
      companyId: fx.companyId,
      key: "team-private-queue",
      title: "Team Private Queue",
      ownerTeamId: fx.team.id,
      visibility: "private",
      authActor: boardActor(fx.companyId, fx.memberUserId, "operator"),
      actor: {
        actorType: "user",
        actorId: fx.memberUserId,
        agentId: null,
        userId: fx.memberUserId,
        runId: null,
        agentApiKeyId: null,
        responsibleUserId: fx.memberUserId,
      },
    });

    const memberDqApp = makeApp(boardActor(fx.companyId, fx.memberUserId, "operator"), (app) => {
      app.use("/api", decisionQueueRoutes(db));
    });
    const outsiderDqApp = makeApp(boardActor(fx.companyId, fx.outsiderUserId, "operator"), (app) => {
      app.use("/api", decisionQueueRoutes(db));
    });
    const adminDqApp = makeApp(boardActor(fx.companyId, fx.adminUserId, "admin"), (app) => {
      app.use("/api", decisionQueueRoutes(db));
    });

    const memberDqList = await request(memberDqApp).get(`/api/companies/${fx.companyId}/decision-queues`);
    expect(memberDqList.status).toBe(200);
    expect(memberDqList.body.some((q: { key: string }) => q.key === "team-private-queue")).toBe(true);

    const outsiderDqList = await request(outsiderDqApp).get(`/api/companies/${fx.companyId}/decision-queues`);
    expect(outsiderDqList.status).toBe(200);
    expect(outsiderDqList.body.some((q: { key: string }) => q.key === "team-private-queue")).toBe(false);

    const outsiderDqItems = await request(outsiderDqApp).get(
      `/api/companies/${fx.companyId}/decision-queues/team-private-queue/items`,
    );
    expect(outsiderDqItems.status).toBe(404);

    const adminDqItems = await request(adminDqApp).get(
      `/api/companies/${fx.companyId}/decision-queues/team-private-queue/items`,
    );
    expect(adminDqItems.status).toBe(404);

    const adminDqBg = await request(adminDqApp).get(
      `/api/companies/${fx.companyId}/decision-queues/team-private-queue/items?breakGlass=true`,
    );
    expect(adminDqBg.status).toBe(200);

    // Confused-deputy agent cannot list or access private team queue
    const confusedDqApp = makeApp(
      {
        type: "agent",
        companyId: fx.companyId,
        agentId: fx.teamAgentId,
        source: "agent_key",
        onBehalfOfUserId: fx.outsiderUserId,
        onBehalfOfMemberships: [{ companyId: fx.companyId, membershipRole: "operator", status: "active" }],
      },
      (app) => {
        app.use("/api", decisionQueueRoutes(db));
      },
    );
    const confusedDqList = await request(confusedDqApp).get(`/api/companies/${fx.companyId}/decision-queues`);
    expect(confusedDqList.status).toBe(200);
    expect(confusedDqList.body.some((q: { key: string }) => q.key === "team-private-queue")).toBe(false);
    expect(
      (await request(confusedDqApp).get(`/api/companies/${fx.companyId}/decision-queues/team-private-queue/items`)).status,
    ).toBe(404);

    // Outsider posting an existing private queue key gets 409 conflict instead of leaking the queue
    await expect(
      dqSvc.create({
        companyId: fx.companyId,
        key: "team-private-queue",
        title: "Probe Private Key",
        authActor: boardActor(fx.companyId, fx.outsiderUserId, "operator"),
        actor: {
          actorType: "user",
          actorId: fx.outsiderUserId,
          agentId: null,
          userId: fx.outsiderUserId,
          runId: null,
          agentApiKeyId: null,
          responsibleUserId: fx.outsiderUserId,
        },
      }),
    ).rejects.toMatchObject({ status: 409 });

    // 3) Team-scoped approval (budget_override_required for team)
    const [teamApproval] = await db
      .insert(approvals)
      .values({
        companyId: fx.companyId,
        type: "budget_override_required",
        status: "pending",
        payload: {
          scopeType: "team",
          scopeId: fx.team.id,
          scopeName: fx.team.name,
        },
      })
      .returning();

    const memberApprApp = makeApp(boardActor(fx.companyId, fx.memberUserId, "operator"), (app) => {
      app.use("/api", approvalRoutes(db));
    });
    const outsiderApprApp = makeApp(boardActor(fx.companyId, fx.outsiderUserId, "operator"), (app) => {
      app.use("/api", approvalRoutes(db));
    });
    const adminApprApp = makeApp(boardActor(fx.companyId, fx.adminUserId, "admin"), (app) => {
      app.use("/api", approvalRoutes(db));
    });

    const memberApprGet = await request(memberApprApp).get(`/api/approvals/${teamApproval!.id}`);
    expect(memberApprGet.status).toBe(200);

    const outsiderApprGet = await request(outsiderApprApp).get(`/api/approvals/${teamApproval!.id}`);
    expect(outsiderApprGet.status).toBe(404);

    const outsiderApprList = await request(outsiderApprApp).get(`/api/companies/${fx.companyId}/approvals`);
    expect(outsiderApprList.status).toBe(200);
    expect(outsiderApprList.body.some((a: { id: string }) => a.id === teamApproval!.id)).toBe(false);

    const adminApprGet = await request(adminApprApp).get(`/api/approvals/${teamApproval!.id}`);
    expect(adminApprGet.status).toBe(404);

    const adminApprBg = await request(adminApprApp).get(`/api/approvals/${teamApproval!.id}?breakGlass=true`);
    expect(adminApprBg.status).toBe(200);

    // Verify all break-glass reads were audited
    const breakGlassLogs = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, fx.companyId),
          eq(activityLog.action, "team.break_glass_read"),
        ),
      );
    expect(breakGlassLogs.length).toBeGreaterThanOrEqual(3);

    // 4) Confused-deputy agent on restricted responsibility (agent in team, responsible user outside -> 404)
    const confusedRespApp = makeApp(
      {
        type: "agent",
        companyId: fx.companyId,
        agentId: fx.teamAgentId,
        source: "agent_key",
        onBehalfOfUserId: fx.outsiderUserId,
        onBehalfOfMemberships: [{ companyId: fx.companyId, membershipRole: "operator", status: "active" }],
      },
      (app) => {
        app.use("/api", responsibilityRoutes(db));
      },
    );
    expect((await request(confusedRespApp).get(`/api/responsibilities/${respId}`)).status).toBe(404);

    // 5) Shared approvalReadSqlCondition / canActorReadApproval hides team budget approvals from outsider and confused-deputy agents (native tool boundary)
    expect(
      await canActorReadApproval(
        db,
        {
          type: "agent",
          companyId: fx.companyId,
          agentId: fx.outsiderAgentId,
          source: "agent_key",
        },
        teamApproval!.id,
      ),
    ).toBe(false);
    expect(
      await canActorReadApproval(
        db,
        {
          type: "agent",
          companyId: fx.companyId,
          agentId: fx.teamAgentId,
          source: "agent_key",
          onBehalfOfUserId: fx.outsiderUserId,
        },
        teamApproval!.id,
      ),
    ).toBe(false);
    expect(
      await canActorReadApproval(
        db,
        {
          type: "agent",
          companyId: fx.companyId,
          agentId: fx.teamAgentId,
          source: "agent_key",
          onBehalfOfUserId: fx.memberUserId,
        },
        teamApproval!.id,
      ),
    ).toBe(true);
  });

  it("rejects cross-company environment queries and preserves overlapping team budget hard-stops until member departure", async () => {
    const fx = await createFixture();
    const otherCompanyId = randomUUID();
    const otherEnvApp = makeApp(boardActor(fx.companyId, fx.memberUserId, "operator"), (app) => {
      app.use("/api", environmentRoutes(db));
    });
    const crossCompanyList = await request(otherEnvApp).get(`/api/companies/${otherCompanyId}/environments`);
    expect(crossCompanyList.status).toBe(403);

    // Multi-team budget reconciliation: agent belongs to Team A (fx.team) and Team B
    const teamsSvc = teamService(db);
    const adminActor = boardActor(fx.companyId, fx.adminUserId, "admin");
    const teamB = await teamsSvc.createTeam(
      fx.companyId,
      { name: "Team Bravo", defaultResourceVisibility: "team_private" },
      adminActor,
    );
    const teamBMember = await teamsSvc.addTeamMember(
      fx.companyId,
      teamB.id,
      { subjectType: "agent", subjectId: fx.teamAgentId, role: "member" },
      adminActor,
    );

    const budgets = budgetService(db);
    await budgets.upsertPolicy(
      fx.companyId,
      {
        scopeType: "team",
        scopeId: fx.team.id,
        amount: 500,
        warnPercent: 80,
        hardStopEnabled: true,
        windowKind: "calendar_month_utc",
      },
      fx.adminUserId,
    );
    await budgets.upsertPolicy(
      fx.companyId,
      {
        scopeType: "team",
        scopeId: teamB.id,
        amount: 500,
        warnPercent: 80,
        hardStopEnabled: true,
        windowKind: "calendar_month_utc",
      },
      fx.adminUserId,
    );

    // Single 600-cent spend hits BOTH Team A and Team B hard stops
    await db.insert(costEvents).values({
      companyId: fx.companyId,
      agentId: fx.teamAgentId,
      projectId: fx.otherProjectId,
      provider: "openai",
      biller: "openai",
      billingType: "metered_api",
      model: "gpt-5",
      inputTokens: 600,
      outputTokens: 100,
      costCents: 600,
      costStatus: "priced",
      occurredAt: new Date(),
    });
    await budgets.evaluateAffectedScopes(fx.companyId, fx.teamAgentId, fx.otherProjectId);
    await flushBudgetEvaluationWork(db, { companyId: fx.companyId });

    const overviewA = await budgets.overview(fx.companyId, { scopeType: "team", scopeId: fx.team.id });
    const incidentA = overviewA.activeIncidents.find(
      (i) => i.thresholdType === "hard" && i.scopeType === "team" && i.scopeId === fx.team.id,
    );
    expect(incidentA).toBeDefined();

    // Raising Team A's budget must NOT unpause teamAgentId because Team B is still hard-stopped
    await budgets.resolveIncident(
      fx.companyId,
      incidentA!.id,
      { action: "raise_budget_and_resume", amount: 2000 },
      fx.adminUserId,
    );
    const [stillPausedAgent] = await db.select().from(agents).where(eq(agents.id, fx.teamAgentId));
    expect(stillPausedAgent?.lifecycleHolds).toContain("budget");

    // Removing teamAgentId from Team B clears its stale budget hold (Team A is under budget now)
    await teamsSvc.removeTeamMember(fx.companyId, teamB.id, teamBMember.id, adminActor);
    const [reconciledAgent] = await db.select().from(agents).where(eq(agents.id, fx.teamAgentId));
    expect(reconciledAgent?.lifecycleHolds).not.toContain("budget");

    // Archiving a budget-stopped team also clears budget pause on its team-owned project
    const [teamBProj] = await db
      .insert(projects)
      .values({
        companyId: fx.companyId,
        name: "Team B Paused Project",
        ownerTeamId: teamB.id,
        pauseReason: "budget",
        pausedAt: new Date(),
      })
      .returning();
    await teamsSvc.archiveTeam(fx.companyId, teamB.id, adminActor);
    const [reconciledProj] = await db.select().from(projects).where(eq(projects.id, teamBProj!.id));
    expect(reconciledProj?.pauseReason).toBeNull();
  });
});
