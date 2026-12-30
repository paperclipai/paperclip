import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkillPolicies,
  companySkills,
  createDb,
  goals,
  issues,
  principalPermissionGrants,
  projects,
  routines,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { goalRoutes } from "../routes/goals.js";
import { teamsCatalogRoutes } from "../routes/teams-catalog.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Goals & teams-catalog authz tests unsupported: ${support.reason}`);
}

describeDatabase("goals and teams-catalog authorization", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let seq = 0;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-goals-teams-authz-");
    db = createDb(database.connectionString, { maxConnections: 6 });
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(routines);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(companySkillPolicies);
    await db.delete(companySkills);
    await db.delete(goals);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await database?.cleanup();
  });

  function createApp(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", goalRoutes(db));
    app.use("/api", teamsCatalogRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedCompany(opts: { requireBoardApprovalForNewAgents?: boolean } = {}) {
    const [company] = await db
      .insert(companies)
      .values({
        name: `Authz Co ${++seq}`,
        issuePrefix: `AZ${seq}`,
        requireBoardApprovalForNewAgents: opts.requireBoardApprovalForNewAgents ?? false,
      })
      .returning();
    return company!;
  }

  async function seedUser(companyId: string, role: "owner" | "admin" | "member" | "viewer") {
    const id = `user-${++seq}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id,
      name: `User ${seq}`,
      email: `user-${seq}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: id,
      status: "active",
      membershipRole: role,
    });
    return id;
  }

  async function seedAgent(
    companyId: string,
    opts: {
      status?: string;
      canCreateAgents?: boolean;
      lowTrustReview?: boolean;
    } = {},
  ) {
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: `Agent ${++seq}`,
        role: "engineer",
        adapterType: "process",
        status: opts.status ?? "idle",
        permissions: {
          canCreateAgents: opts.canCreateAgents ?? false,
          ...(opts.lowTrustReview
            ? { authorizationPolicy: { trustPreset: "low_trust_review" } }
            : {}),
        },
      })
      .returning();
    return agent!;
  }

  it("blocks low_trust_review, skill_test, and task_bridge agents from reading or mutating company goals", async () => {
    const company = await seedCompany();
    const lowTrustAgent = await seedAgent(company.id, { lowTrustReview: true });
    const standardAgent = await seedAgent(company.id);
    const [existingGoal] = await db
      .insert(goals)
      .values({ companyId: company.id, title: "Existing Goal", level: "company", status: "active" })
      .returning();

    const restrictedActors: Array<[string, Record<string, unknown>]> = [
      [
        "low_trust_review",
        { type: "agent", agentId: lowTrustAgent.id, companyId: company.id, source: "agent_key" },
      ],
      [
        "skill_test",
        {
          type: "agent",
          agentId: standardAgent.id,
          companyId: company.id,
          source: "agent_key",
          keyId: "key-skill-test",
          keyScope: { kind: "skill_test", issueId: "00000000-0000-4000-8000-000000000001" },
        },
      ],
      [
        "task_bridge",
        {
          type: "agent",
          agentId: standardAgent.id,
          companyId: company.id,
          source: "agent_key",
          keyId: "key-task-bridge",
          keyScope: { kind: "task_bridge", projectId: "00000000-0000-4000-8000-000000000002" },
        },
      ],
    ];

    for (const [label, actor] of restrictedActors) {
      const app = createApp(actor);
      const listRes = await request(app).get(`/api/companies/${company.id}/goals`);
      expect(listRes.status, `${label} GET list`).toBe(403);

      const getRes = await request(app).get(`/api/goals/${existingGoal!.id}`);
      expect(getRes.status, `${label} GET by id`).toBe(403);

      const createRes = await request(app)
        .post(`/api/companies/${company.id}/goals`)
        .send({ title: "Injected", level: "team" });
      expect(createRes.status, `${label} POST`).toBe(403);

      const patchRes = await request(app)
        .patch(`/api/goals/${existingGoal!.id}`)
        .send({ title: "Tampered" });
      expect(patchRes.status, `${label} PATCH`).toBe(403);

      const deleteRes = await request(app).delete(`/api/goals/${existingGoal!.id}`);
      expect(deleteRes.status, `${label} DELETE`).toBe(403);
    }

    const remaining = await db.select().from(goals).where(eq(goals.companyId, company.id));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.title).toBe("Existing Goal");
  });

  it("allows viewers to read goals but blocks goal mutations, while standard active agents and members create and edit", async () => {
    const company = await seedCompany();
    const viewerId = await seedUser(company.id, "viewer");
    const memberId = await seedUser(company.id, "member");
    const activeAgent = await seedAgent(company.id);
    const pendingAgent = await seedAgent(company.id, { status: "pending_approval" });
    const [existingGoal] = await db
      .insert(goals)
      .values({ companyId: company.id, title: "Q4 Target", level: "company", status: "active" })
      .returning();

    const viewerApp = createApp({
      type: "board",
      userId: viewerId,
      companyIds: [company.id],
      source: "session",
      isInstanceAdmin: false,
    });
    expect((await request(viewerApp).get(`/api/companies/${company.id}/goals`)).status).toBe(200);
    expect((await request(viewerApp).get(`/api/goals/${existingGoal!.id}`)).status).toBe(200);
    expect((await request(viewerApp).post(`/api/companies/${company.id}/goals`).send({ title: "Nope" })).status).toBe(403);
    expect((await request(viewerApp).patch(`/api/goals/${existingGoal!.id}`).send({ title: "Nope" })).status).toBe(403);
    expect((await request(viewerApp).delete(`/api/goals/${existingGoal!.id}`)).status).toBe(403);

    const pendingApp = createApp({
      type: "agent",
      agentId: pendingAgent.id,
      companyId: company.id,
      source: "agent_key",
    });
    expect((await request(pendingApp).post(`/api/companies/${company.id}/goals`).send({ title: "Pending" })).status).toBe(403);

    const agentApp = createApp({
      type: "agent",
      agentId: activeAgent.id,
      companyId: company.id,
      source: "agent_key",
    });
    const createdByAgent = await request(agentApp)
      .post(`/api/companies/${company.id}/goals`)
      .send({ title: "Agent Goal", level: "team" });
    expect(createdByAgent.status, JSON.stringify(createdByAgent.body)).toBe(201);
    expect((await request(agentApp).patch(`/api/goals/${createdByAgent.body.id}`).send({ title: "Updated" })).status).toBe(200);
    const refusedDelete = await request(agentApp).delete(`/api/goals/${createdByAgent.body.id}`);
    expect([refusedDelete.status, refusedDelete.body.error]).toEqual([403, expect.stringContaining("Nothing was deleted")]);

    const memberApp = createApp({
      type: "board",
      userId: memberId,
      companyIds: [company.id],
      source: "session",
      isInstanceAdmin: false,
    });
    const createdByMember = await request(memberApp)
      .post(`/api/companies/${company.id}/goals`)
      .send({ title: "Member Goal", level: "team" });
    expect(createdByMember.status, JSON.stringify(createdByMember.body)).toBe(201);
  });

  it("blocks low_trust_review, skill_test, and task_bridge agents on teams catalog install, preview, and installed list", async () => {
    const company = await seedCompany({ requireBoardApprovalForNewAgents: false });
    const lowTrustCreator = await seedAgent(company.id, { canCreateAgents: true, lowTrustReview: true });
    const standardCreator = await seedAgent(company.id, { canCreateAgents: true });

    const restrictedActors: Array<[string, Record<string, unknown>]> = [
      [
        "low_trust_review",
        { type: "agent", agentId: lowTrustCreator.id, companyId: company.id, source: "agent_key" },
      ],
      [
        "skill_test",
        {
          type: "agent",
          agentId: standardCreator.id,
          companyId: company.id,
          source: "agent_key",
          keyId: "key-st",
          keyScope: { kind: "skill_test", issueId: "00000000-0000-4000-8000-000000000001" },
        },
      ],
      [
        "task_bridge",
        {
          type: "agent",
          agentId: standardCreator.id,
          companyId: company.id,
          source: "agent_key",
          keyId: "key-tb",
          keyScope: { kind: "task_bridge", projectId: "00000000-0000-4000-8000-000000000002" },
        },
      ],
    ];

    for (const [label, actor] of restrictedActors) {
      const app = createApp(actor);
      const installedRes = await request(app).get(`/api/companies/${company.id}/teams/catalog/installed`);
      expect(installedRes.status, `${label} GET installed`).toBe(403);

      const previewRes = await request(app)
        .post(`/api/companies/${company.id}/teams/catalog/core-exec-team/preview`)
        .send({});
      expect(previewRes.status, `${label} POST preview`).toBe(403);

      const installRes = await request(app)
        .post(`/api/companies/${company.id}/teams/catalog/core-exec-team/install`)
        .send({});
      expect(installRes.status, `${label} POST install`).toBe(403);
    }

    const companyAgents = await db.select().from(agents).where(eq(agents.companyId, company.id));
    expect(companyAgents).toHaveLength(2);
  });

  it("enforces board hire approval, agent sourcePolicy restrictions, and company skill policy on teams catalog install", async () => {
    const companyWithApproval = await seedCompany({ requireBoardApprovalForNewAgents: true });
    const creatorInApprovalCo = await seedAgent(companyWithApproval.id, { canCreateAgents: true });
    const approvalAgentApp = createApp({
      type: "agent",
      agentId: creatorInApprovalCo.id,
      companyId: companyWithApproval.id,
      source: "agent_key",
    });

    const hireBlocked = await request(approvalAgentApp)
      .post(`/api/companies/${companyWithApproval.id}/teams/catalog/core-exec-team/install`)
      .send({});
    expect(hireBlocked.status, JSON.stringify(hireBlocked.body)).toBe(403);
    expect(await db.select().from(agents).where(eq(agents.companyId, companyWithApproval.id))).toHaveLength(1);

    const companyOpenHire = await seedCompany({ requireBoardApprovalForNewAgents: false });
    const creatorInOpenCo = await seedAgent(companyOpenHire.id, { canCreateAgents: true });
    const openAgentApp = createApp({
      type: "agent",
      agentId: creatorInOpenCo.id,
      companyId: companyOpenHire.id,
      source: "agent_key",
    });

    const sourcePolicyBlocked = await request(openAgentApp)
      .post(`/api/companies/${companyOpenHire.id}/teams/catalog/core-exec-team/install`)
      .send({ sourcePolicy: { allowExternalSources: true } });
    expect(sourcePolicyBlocked.status, JSON.stringify(sourcePolicyBlocked.body)).toBe(403);

    const previewPolicyBlocked = await request(openAgentApp)
      .post(`/api/companies/${companyOpenHire.id}/teams/catalog/core-exec-team/preview`)
      .send({ sourcePolicy: { allowLocalPathSources: true } });
    expect(previewPolicyBlocked.status, JSON.stringify(previewPolicyBlocked.body)).toBe(403);

    await db.insert(companySkillPolicies).values({
      companyId: companyOpenHire.id,
      schemaVersion: 1,
      revision: 1,
      defaultEffect: "deny",
      rules: [],
    });

    const skillPolicyBlocked = await request(openAgentApp)
      .post(`/api/companies/${companyOpenHire.id}/teams/catalog/core-exec-team/install`)
      .send({});
    expect(skillPolicyBlocked.status, JSON.stringify(skillPolicyBlocked.body)).toBe(403);
    expect(await db.select().from(agents).where(eq(agents.companyId, companyOpenHire.id))).toHaveLength(1);
    expect(await db.select().from(companySkills).where(eq(companySkills.companyId, companyOpenHire.id))).toHaveLength(0);

    const ownerId = await seedUser(companyWithApproval.id, "owner");
    await db.insert(principalPermissionGrants).values({
      companyId: companyWithApproval.id,
      principalType: "user",
      principalId: ownerId,
      permissionKey: "agents:create",
    });
    await db
      .update(companies)
      .set({ defaultResponsibleUserId: ownerId })
      .where(eq(companies.id, companyWithApproval.id));
    const ownerApp = createApp({
      type: "board",
      userId: ownerId,
      companyIds: [companyWithApproval.id],
      source: "session",
      isInstanceAdmin: false,
    });
    const ownerBlockedByHireApproval = await request(ownerApp)
      .post(`/api/companies/${companyWithApproval.id}/teams/catalog/core-exec-team/install`)
      .send({});
    expect(ownerBlockedByHireApproval.status, JSON.stringify(ownerBlockedByHireApproval.body)).toBe(403);
    expect(ownerBlockedByHireApproval.body?.details?.code ?? ownerBlockedByHireApproval.body?.code).toBe(
      "board_hire_approval_required",
    );

    const openOwnerId = await seedUser(companyOpenHire.id, "owner");
    await db.insert(principalPermissionGrants).values({
      companyId: companyOpenHire.id,
      principalType: "user",
      principalId: openOwnerId,
      permissionKey: "agents:create",
    });
    await db
      .update(companies)
      .set({ defaultResponsibleUserId: openOwnerId })
      .where(eq(companies.id, companyOpenHire.id));
    await db.delete(companySkillPolicies).where(eq(companySkillPolicies.companyId, companyOpenHire.id));
    const openOwnerApp = createApp({
      type: "board",
      userId: openOwnerId,
      companyIds: [companyOpenHire.id],
      source: "session",
      isInstanceAdmin: false,
    });
    const ownerInstalled = await request(openOwnerApp)
      .post(`/api/companies/${companyOpenHire.id}/teams/catalog/core-exec-team/install`)
      .send({});
    expect(ownerInstalled.status, JSON.stringify(ownerInstalled.body)).toBe(201);
  });

  it("enforces company skill policy for bundled team skills even when include.skills is false and uses persisted workspace shape", async () => {
    const company = await seedCompany({ requireBoardApprovalForNewAgents: false });
    const ownerId = await seedUser(company.id, "owner");
    await db
      .update(companies)
      .set({ defaultResponsibleUserId: ownerId })
      .where(eq(companies.id, company.id));
    const creator = await seedAgent(company.id, { canCreateAgents: true });
    const agentApp = createApp({
      type: "agent",
      agentId: creator.id,
      companyId: company.id,
      source: "agent_key",
    });

    // Default-deny policy with an allow rule only for "catalog" sourceType must still block
    // content-machine's bundled local skill (content-calendar, persisted as workspace/managed),
    // even when include.skills is false (because agent import still writes package skill files).
    await db.insert(companySkillPolicies).values({
      companyId: company.id,
      schemaVersion: 1,
      revision: 1,
      defaultEffect: "deny",
      rules: [
        {
          id: "allow-catalog-only",
          effect: "allow",
          priority: 10,
          actions: ["skills.install"],
          subject: { type: "all_agents" },
          resources: { sourceTypes: ["catalog"] },
        },
      ],
    });

    const blockedWithSkillsFalse = await request(agentApp)
      .post(`/api/companies/${company.id}/teams/catalog/content-machine/install`)
      .send({ include: { skills: false } });
    expect(blockedWithSkillsFalse.status, JSON.stringify(blockedWithSkillsFalse.body)).toBe(403);
    expect(await db.select().from(companySkills).where(eq(companySkills.companyId, company.id))).toHaveLength(0);
    expect(await db.select().from(agents).where(eq(agents.companyId, company.id))).toHaveLength(1);

    // Explicitly allowing the persisted workspace skill key unblocks the install.
    await db
      .update(companySkillPolicies)
      .set({
        revision: 2,
        rules: [
          {
            id: "allow-content-calendar-workspace",
            effect: "allow",
            priority: 10,
            actions: ["skills.install"],
            subject: { type: "all_agents" },
            resources: {
              sourceTypes: ["workspace"],
              skillKeys: [`company/${company.id}/content-calendar`],
            },
          },
        ],
      })
      .where(eq(companySkillPolicies.companyId, company.id));

    const allowedInstall = await request(agentApp)
      .post(`/api/companies/${company.id}/teams/catalog/content-machine/install`)
      .send({ include: { skills: false } });
    expect(allowedInstall.status, JSON.stringify(allowedInstall.body)).toBe(201);
  });

  it("allows project-only selectedFiles catalog install without triggering hire-approval or excluded-skill denials", async () => {
    const company = await seedCompany({ requireBoardApprovalForNewAgents: true });
    const ownerId = await seedUser(company.id, "owner");
    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: ownerId,
      permissionKey: "agents:create",
    });
    await db
      .update(companies)
      .set({ defaultResponsibleUserId: ownerId })
      .where(eq(companies.id, company.id));
    await db.insert(companySkillPolicies).values({
      companyId: company.id,
      schemaVersion: 1,
      revision: 1,
      defaultEffect: "deny",
      rules: [],
    });

    const ownerApp = createApp({
      type: "board",
      userId: ownerId,
      companyIds: [company.id],
      source: "session",
      isInstanceAdmin: false,
    });
    const partialRes = await request(ownerApp)
      .post(`/api/companies/${company.id}/teams/catalog/content-machine/install`)
      .send({ selectedFiles: ["projects/content-operations/PROJECT.md"] });
    expect(partialRes.status, JSON.stringify(partialRes.body)).toBe(201);
    expect(await db.select().from(agents).where(eq(agents.companyId, company.id))).toHaveLength(0);
    expect(await db.select().from(companySkills).where(eq(companySkills.companyId, company.id))).toHaveLength(0);
  });
});
