import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { activityLog, agents, companies, companyMemberships, createDb, principalPermissionGrants } from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET, type PermissionKey } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentService } from "../services/agents.js";
import { authorizationService } from "../services/authorization.js";
import { accessService } from "../services/access.js";
import { agentJoinGrantsFromDefaults } from "../services/invite-grants.js";
import { builtInAgentService } from "../services/built-in-agents.js";
import { agentRoutes } from "../routes/agents.js";
import { errorHandler } from "../middleware/error-handler.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;
const expectedNewAgentGrantKeys: PermissionKey[] = ([
  "agents:read",
  "agents:configure",
  "agents:suggest-changes",
  "skills:create",
  "skills:suggest-changes",
  "tools:manage_connections",
  "tools:manage_profiles",
  "tools:view_audit",
  "audit:view_agent_actions",
  "tools:use",
  "tools:manage_runtime",
  "inbox:manage",
  "tasks:assign",
  "tasks:assign_scope",
  "tasks:manage_active_checkouts",
] satisfies PermissionKey[]).sort();

describeDatabase("new agent configuration defaults", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("agent-configure-defaults");
    db = createDb(started.connectionString);
    cleanup = started.cleanup;
  }, 20_000);

  afterAll(async () => {
    await cleanup?.();
  });

  it("grants standard new agents direct peer configuration, but keeps restricted agents narrow", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Agent permission defaults",
      issuePrefix: `PD${companyId.slice(0, 6).toUpperCase()}`,
    });
    const create = (name: string, permissions: Record<string, unknown> = {}, metadata?: Record<string, unknown>) =>
      createAgentLifecycle(db).requestHire(companyId, {
        name,
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions,
        metadata,
      }, metadata ? { allowBuiltInAgentMetadata: true } : undefined);

    const standard = await create("Standard");
    const peer = await create("Peer");
    const lowTrust = await create("Low trust", { trustPreset: LOW_TRUST_REVIEW_PRESET });
    const bundled = await create("Bundled", {}, {
      paperclipBuiltInAgent: { key: "reflection-coach", featureKeys: [] },
    });

    const grants = await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.companyId, companyId));
    for (const agent of [standard, peer]) {
      expect(grants.filter((grant) => grant.principalId === agent.id)
        .map((grant) => grant.permissionKey).sort()).toEqual(expectedNewAgentGrantKeys);
      expect(grants.find((grant) => grant.principalId === agent.id && grant.permissionKey === "tasks:assign_scope")?.scope)
        .toEqual({ subtreeRootAgentId: agent.id });
      expect(grants.find((grant) => grant.principalId === agent.id && grant.permissionKey === "inbox:manage")?.scope)
        .toEqual({ responsibleUserOnly: true });
    }
    for (const agent of [lowTrust, bundled]) {
      expect(grants.filter((grant) => grant.principalId === agent.id)).toEqual([]);
    }

    await db.insert(companyMemberships).values({
      companyId,
      principalType: "agent",
      principalId: standard.id,
      status: "active",
      membershipRole: "member",
    });

    for (const permissionKey of expectedNewAgentGrantKeys) {
      if (permissionKey === "tasks:assign_scope" || permissionKey === "inbox:manage") continue; // These grants require a target scope or the responsible-user inbox path.
      expect(await accessService(db).hasPermission(companyId, "agent", standard.id, permissionKey)).toBe(true);
    }
    expect(await authorizationService(db).decidePrincipalGrant({
      companyId,
      principalType: "agent",
      principalId: standard.id,
      action: "tasks:assign",
      permissionKey: "tasks:assign_scope",
      scope: { assigneeAgentId: standard.id },
    })).toMatchObject({ allowed: true });
    expect(await authorizationService(db).decidePrincipalGrant({
      companyId,
      principalType: "agent",
      principalId: standard.id,
      action: "tasks:assign",
      permissionKey: "tasks:assign_scope",
      scope: { assigneeAgentId: peer.id },
    })).toMatchObject({ allowed: false, reason: "deny_scope" });
    for (const permissionKey of [
      "agents:create", "environments:manage", "tools:admin", "users:invite",
      "users:manage_permissions", "joins:approve",
    ] as const) {
      expect(await accessService(db).hasPermission(companyId, "agent", standard.id, permissionKey)).toBe(false);
    }

    const decision = await authorizationService(db).decide({
      actor: { type: "agent", agentId: standard.id, companyId, source: "agent_key" },
      action: "agent_config:update",
      resource: { type: "agent", agentId: peer.id, companyId },
      scope: { requiresChangeGrant: true },
    });
    expect(decision).toMatchObject({ allowed: true, reason: "allow_direct_change" });

    // A later ordinary self-update must not recreate a grant removed by an operator.
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, standard.id));
    await agentService(db).update(standard.id, { title: "Updated own title" });
    expect(await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, standard.id))).toEqual([]);

    await db.update(agents).set({ status: "terminated", lifecycleState: "terminated" }).where(eq(agents.id, peer.id));
    await agentService(db).remove(peer.id);
    expect(await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, peer.id))).toEqual([]);

    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, companyId));
    await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  });

  it("keeps existing agents and their scoped grants unchanged during ordinary updates", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Existing permission defaults",
      issuePrefix: `PE${companyId.slice(0, 6).toUpperCase()}`,
    });
    const rows = await db.insert(agents).values([
      { companyId, name: "Existing", role: "engineer", permissions: {}, adapterType: "process", adapterConfig: {}, runtimeConfig: {} },
      { companyId, name: "Scoped", role: "engineer", permissions: {}, adapterType: "process", adapterConfig: {}, runtimeConfig: {} },
      { companyId, name: "Restricted", role: "engineer", permissions: { trustPreset: LOW_TRUST_REVIEW_PRESET }, adapterType: "process", adapterConfig: {}, runtimeConfig: {} },
      { companyId, name: "Built in", role: "engineer", metadata: { paperclipBuiltInAgent: { key: "reflection-coach", featureKeys: [] } }, permissions: {}, adapterType: "process", adapterConfig: {}, runtimeConfig: {} },
      { companyId, name: "Pending", role: "engineer", status: "pending_approval", permissions: {}, adapterType: "process", adapterConfig: {}, runtimeConfig: {} },
    ]).returning();
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "agent",
      principalId: rows[1]!.id,
      permissionKey: "agents:configure",
      scope: { agentIds: [rows[0]!.id] },
    });

    for (const row of rows) {
      if (row.status === "pending_approval") {
        await expect(agentService(db).update(row.id, { title: "Updated existing agent" }))
          .rejects.toThrow("Pending approval agent configuration cannot be changed before approval");
      } else {
        await agentService(db).update(row.id, { title: "Updated existing agent" });
      }
    }
    const grants = await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.companyId, companyId));
    expect(grants.map((grant) => grant.principalId).sort()).toEqual([rows[1]!.id]);
    expect(grants.map((grant) => grant.permissionKey)).toEqual(["agents:configure"]);
    expect(grants.find((grant) => grant.principalId === rows[1]!.id)?.scope).toEqual({ agentIds: [rows[0]!.id] });

    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, companyId));
    await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  });

  it("adds the default grant when a standard pending hire is approved", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Pending permission default",
      issuePrefix: `PP${companyId.slice(0, 6).toUpperCase()}`,
    });
    const pending = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Pending hire",
      status: "pending_approval",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    });
    expect(await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.companyId, companyId))).toEqual([]);

    const result = await createAgentLifecycle(db).approveHire(pending.id);
    expect(result?.activated).toBe(true);
    expect((await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.companyId, companyId)))
      .map((grant) => grant.permissionKey).sort()).toEqual(expectedNewAgentGrantKeys);

    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, companyId));
    await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  });

  it("keeps configuration access when invitation approval replaces a new agent's grants", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Invited permission default",
      issuePrefix: `PI${companyId.slice(0, 6).toUpperCase()}`,
    });
    const invited = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Invited agent",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await accessService(db).ensureMembership(companyId, "agent", invited.id, "member", "active");
    await accessService(db).setPrincipalGrants(
      companyId, "agent", invited.id, agentJoinGrantsFromDefaults(null, invited.id), null,
    );
    const grants = await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, invited.id));
    expect(grants.map((grant) => grant.permissionKey).sort()).toEqual(expectedNewAgentGrantKeys);

    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, companyId));
    await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  });

  it("excludes skills:create and task-assignment defaults on direct and approved hires when disabled", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Filtered hire defaults",
      issuePrefix: `FH${companyId.slice(0, 6).toUpperCase()}`,
    });
    const restrictedPermissions = {
      canCreateAgents: false,
      canCreateSkills: false,
      canAssignTasks: false,
    };
    const expectedFilteredGrantKeys = expectedNewAgentGrantKeys.filter(
      (key) => key !== "skills:create" && key !== "tasks:assign" && key !== "tasks:assign_scope",
    );

    const direct = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Direct restricted",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: restrictedPermissions,
    });
    const directGrants = await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, direct.id));
    expect(directGrants.map((grant) => grant.permissionKey).sort()).toEqual(expectedFilteredGrantKeys);

    const pending = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Pending restricted",
      status: "pending_approval",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: restrictedPermissions,
    });
    const approved = await createAgentLifecycle(db).approveHire(pending.id);
    expect(approved?.activated).toBe(true);
    const approvedGrants = await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, pending.id));
    expect(approvedGrants.map((grant) => grant.permissionKey).sort()).toEqual(expectedFilteredGrantKeys);

    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, companyId));
    await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  });

  it("excludes skills:create during root CEO default grant reconciliation when canCreateSkills=false", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Root CEO skill filter",
      issuePrefix: `RC${companyId.slice(0, 6).toUpperCase()}`,
    });
    const [rootCeo] = await db.insert(agents).values({
      companyId,
      name: "Root CEO",
      role: "ceo",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: { canCreateAgents: true, canCreateSkills: false },
    }).returning();

    await builtInAgentService(db).ensureCompanyDefaultAgentGrants(companyId);

    const ceoGrants = await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, rootCeo!.id));
    const keys = ceoGrants.map((grant) => grant.permissionKey);
    expect(keys).not.toContain("skills:create");
    expect(keys).toContain("agents:configure");

    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, companyId));
    await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  });

  it("revokes tasks:assign, tasks:assign_scope, and skills:create through PATCH /permissions and enforces denial on subtree assignment and workspace writes", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const userId = "board-user";
    await db.insert(companies).values({
      id: companyId,
      name: "Route permission revocation",
      issuePrefix: `PR${companyId.slice(0, 6).toUpperCase()}`,
    });

    const lead = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Lead engineer",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    });
    const report = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Direct report",
      role: "engineer",
      reportsTo: lead.id,
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await accessService(db).ensureMembership(companyId, "agent", lead.id, "member", "active");

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [companyId],
      };
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);

    const disableRes = await request(app)
      .patch(`/api/agents/${lead.id}/permissions`)
      .send({ canCreateAgents: false, canCreateSkills: false, canAssignTasks: false });
    expect(disableRes.status, JSON.stringify(disableRes.body)).toBe(200);
    expect(disableRes.body.access.canAssignTasks).toBe(false);
    expect(disableRes.body.access.taskAssignSource).toBe("none");

    const revokedKeys = (await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, lead.id)))
      .map((grant) => grant.permissionKey);
    expect(revokedKeys).not.toContain("tasks:assign");
    expect(revokedKeys).not.toContain("tasks:assign_scope");
    expect(revokedKeys).not.toContain("skills:create");

    const leadActor = { type: "agent" as const, agentId: lead.id, companyId, source: "agent_key" as const };
    const selfAssign = await authorizationService(db).decide({
      actor: leadActor,
      action: "tasks:assign",
      resource: { type: "company", companyId },
      scope: { assigneeAgentId: lead.id },
    });
    expect(selfAssign).toMatchObject({ allowed: false, reason: "deny_missing_grant" });

    const subordinateAssign = await authorizationService(db).decide({
      actor: leadActor,
      action: "tasks:assign",
      resource: { type: "company", companyId },
      scope: { assigneeAgentId: report.id },
    });
    expect(subordinateAssign).toMatchObject({ allowed: false, reason: "deny_missing_grant" });

    const workspaceWrite = await authorizationService(db).decide({
      actor: leadActor,
      action: "project:write_workspace",
      resource: { type: "issue", companyId, projectId, assigneeAgentId: lead.id },
      scope: { projectId, assigneeAgentId: lead.id },
    });
    expect(workspaceWrite).toMatchObject({ allowed: false, reason: "deny_missing_grant" });

    const reenableSkillsRes = await request(app)
      .patch(`/api/agents/${lead.id}/permissions`)
      .send({ canCreateAgents: false, canCreateSkills: true, canAssignTasks: false });
    expect(reenableSkillsRes.status, JSON.stringify(reenableSkillsRes.body)).toBe(200);
    const restoredKeys = (await db.select().from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, lead.id)))
      .map((grant) => grant.permissionKey);
    expect(restoredKeys).toContain("skills:create");
    expect(restoredKeys).not.toContain("tasks:assign");
    expect(restoredKeys).not.toContain("tasks:assign_scope");

    // Overlapping enable/disable saves serialize on the agent row lock so
    // saved canCreateSkills and the skills:create grant never diverge.
    for (let round = 0; round < 5; round++) {
      await request(app)
        .patch(`/api/agents/${lead.id}/permissions`)
        .send({ canCreateAgents: false, canCreateSkills: false, canAssignTasks: false })
        .expect(200);

      const [enableRes, disableRes] = await Promise.all([
        request(app)
          .patch(`/api/agents/${lead.id}/permissions`)
          .send({ canCreateAgents: false, canCreateSkills: true, canAssignTasks: false }),
        request(app)
          .patch(`/api/agents/${lead.id}/permissions`)
          .send({ canCreateAgents: false, canCreateSkills: false, canAssignTasks: false }),
      ]);
      expect(enableRes.status).toBe(200);
      expect(disableRes.status).toBe(200);

      const [finalAgent] = await db.select().from(agents).where(eq(agents.id, lead.id));
      const finalGrants = (await db.select().from(principalPermissionGrants)
        .where(eq(principalPermissionGrants.principalId, lead.id)))
        .map((grant) => grant.permissionKey);
      const savedCanCreateSkills = Boolean((finalAgent?.permissions as Record<string, unknown> | null)?.canCreateSkills);
      expect(finalGrants.includes("skills:create")).toBe(savedCanCreateSkills);
    }

    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, companyId));
    await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
    await db.delete(companies).where(eq(companies.id, companyId));
  });
});
