import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentGroupConnectionAccess,
  agents,
  companies,
  companyMemberships,
  connectionGrantDelegations,
  connectionGrants,
  createDb,
  principalPermissionGrants,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfiles,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentGroupRoutes } from "../routes/agent-groups.js";
import { errorHandler } from "../middleware/index.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("agent groups", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-agent-groups-");
    db = createDb(database.connectionString, { maxConnections: 4 });
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  }, 60_000);

  const roles = { owner: "owner", admin: "admin", operator: "operator" } as const;
  type Role = keyof typeof roles;

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: companyId, issuePrefix: companyId.slice(0, 8) });
    await db.insert(companyMemberships).values(Object.entries(roles).map(([userId, membershipRole]) => ({
      companyId, principalType: "user", principalId: `${companyId}-${userId}`, status: "active", membershipRole,
    })));
    await db.insert(principalPermissionGrants).values(["agents:configure", "tools:manage_connections"].map((permissionKey) => ({
      companyId, principalType: "user", principalId: `${companyId}-admin`, permissionKey,
      scope: null, grantedByUserId: `${companyId}-owner`,
    })));
    const agentIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.insert(agents).values(agentIds.map((id) => ({
      id, companyId, name: id, role: "engineer", adapterType: "codex_local",
    })));
    const [botAgent, firstAgent, secondAgent, thirdAgent] = agentIds as [string, string, string, string];
    return { companyId, botAgent, firstAgent, secondAgent, thirdAgent };
  }

  async function seedConnection(companyId: string, credentialPolicy: "per_agent" | "per_user", createdBy: Role = "admin") {
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(toolApplications).values({ id: applicationId, companyId, name: applicationId, type: "mcp_http" });
    await db.insert(toolConnections).values({
      id: connectionId, companyId, applicationId, name: `GitHub ${credentialPolicy}`, uid: connectionId,
      transport: "mcp_remote", status: "active", enabled: true, credentialPolicy,
      config: { sourceTemplateKey: "github" }, createdByUserId: `${companyId}-${createdBy}`,
    });
    return connectionId;
  }

  async function seedDedicatedConnection(companyId: string, botAgent: string) {
    const connectionId = await seedConnection(companyId, "per_agent");
    const [grant] = await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "agent", subjectAgentId: botAgent, status: "active", credentialSecretRefs: [],
      providerTenant: {
        github: {
          login: "release-bot", userId: "4242", installationCount: 1, repositoryCount: 1,
          repositorySelection: "all", installationIds: ["1"], installationOwnerLogins: ["acme"],
        },
      },
      createdByUserId: `${companyId}-admin`,
    }).returning();
    return { connectionId, grantId: grant!.id };
  }

  function app(companyId: string, role: Role, client: ReturnType<typeof createDb> = db) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = {
        type: "board", userId: `${companyId}-${role}`, sessionId: `session-${randomUUID()}`, userName: role, userEmail: null,
        isInstanceAdmin: false, source: "session", companyIds: [companyId],
        memberships: [{ companyId, membershipRole: roles[role], status: "active" }],
      };
      next();
    });
    server.use("/api", agentGroupRoutes(client));
    server.use(errorHandler);
    return server;
  }

  async function createGroup(companyId: string, name: string, agentIds: string[], role: Role = "admin") {
    return request(app(companyId, role)).post(`/api/companies/${companyId}/agent-groups`).send({ name, agentIds });
  }

  async function sharedAgentIds(grantId: string) {
    const rows = await db.select().from(connectionGrantDelegations).where(eq(connectionGrantDelegations.grantId, grantId));
    return rows.map((row) => row.agentId).sort();
  }

  async function seedAppProfile(companyId: string, connectionId: string, agentIds: string[]) {
    const [profile] = await db.insert(toolProfiles).values({ companyId, profileKey: `app:${connectionId}`, name: `App ${connectionId}` }).returning();
    if (agentIds.length > 0) {
      await db.insert(toolProfileBindings).values(agentIds.map((targetId) => ({ companyId, profileId: profile!.id, targetType: "agent" as const, targetId })));
    }
    return profile!.id;
  }

  async function boundAgentIds(profileId: string) {
    const rows = await db.select().from(toolProfileBindings).where(eq(toolProfileBindings.profileId, profileId));
    return rows.map((row) => row.targetId).sort();
  }

  async function installedAgentIds(connectionId: string) {
    const rows = await db.select().from(toolConnectionInstalls).where(and(
      eq(toolConnectionInstalls.connectionId, connectionId),
      eq(toolConnectionInstalls.targetType, "agent"),
    ));
    return rows.map((row) => row.targetId).sort();
  }

  it("lets only a company owner or admin manage groups, and lets every board member read them", async () => {
    const company = await seedCompany();

    const refused = await createGroup(company.companyId, "Release", [company.firstAgent], "operator");
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("Only a company owner or admin can manage agent groups");

    const created = await createGroup(company.companyId, "Release", [company.firstAgent], "admin");
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "Release", agentIds: [company.firstAgent], connections: [] });
    expect((await createGroup(company.companyId, "Routines", [], "owner")).status).toBe(201);

    const duplicate = await createGroup(company.companyId, "Release", []);
    expect(duplicate.status).toBe(409);

    const listed = await request(app(company.companyId, "operator")).get(`/api/companies/${company.companyId}/agent-groups`);
    expect(listed.status).toBe(200);
    expect(listed.body.map((group: { name: string }) => group.name)).toEqual(["Release", "Routines"]);

    const renameRefused = await request(app(company.companyId, "operator"))
      .patch(`/api/agent-groups/${created.body.id}`).send({ name: "Renamed" });
    expect(renameRefused.status).toBe(403);
    const renamed = await request(app(company.companyId, "admin"))
      .patch(`/api/agent-groups/${created.body.id}`).send({ name: "Renamed", description: "Ships releases" });
    expect(renamed.body).toMatchObject({ name: "Renamed", description: "Ships releases" });
  });

  it("hides a group from another company and refuses agents of another company", async () => {
    const company = await seedCompany();
    const otherCompany = await seedCompany();
    const created = await createGroup(company.companyId, "Release", [company.firstAgent]);

    const foreignRead = await request(app(otherCompany.companyId, "admin")).get(`/api/agent-groups/${created.body.id}`);
    expect(foreignRead.status).toBe(404);

    const foreignAgent = await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${created.body.id}/members`).send({ agentIds: [otherCompany.firstAgent] });
    expect(foreignAgent.status).toBe(422);
  });

  it("shares a dedicated account with the group and takes back only what the group gave", async () => {
    const company = await seedCompany();
    const dedicated = await seedDedicatedConnection(company.companyId, company.botAgent);
    await db.insert(connectionGrantDelegations).values({
      companyId: company.companyId, grantId: dedicated.grantId, agentId: company.thirdAgent,
      createdByUserId: `${company.companyId}-admin`,
    });
    const created = await createGroup(company.companyId, "Routines", [company.firstAgent, company.secondAgent, company.thirdAgent]);

    const assigned = await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${created.body.id}/connections/${dedicated.connectionId}`);
    expect(assigned.status).toBe(200);
    expect(assigned.body.connections).toEqual([expect.objectContaining({
      connectionId: dedicated.connectionId, identity: "dedicated", accountLogin: "release-bot", appKey: "github", missingAgentIds: [],
    })]);
    expect(await sharedAgentIds(dedicated.grantId)).toEqual([company.firstAgent, company.secondAgent, company.thirdAgent].sort());
    expect(await installedAgentIds(dedicated.connectionId)).toEqual([company.firstAgent, company.secondAgent, company.thirdAgent].sort());

    const shrunk = await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${created.body.id}/members`).send({ agentIds: [company.firstAgent] });
    expect(shrunk.status).toBe(200);
    expect(await sharedAgentIds(dedicated.grantId)).toEqual([company.firstAgent, company.thirdAgent].sort());
    expect(await installedAgentIds(dedicated.connectionId)).toEqual([company.firstAgent]);

    const unassigned = await request(app(company.companyId, "admin"))
      .delete(`/api/agent-groups/${created.body.id}/connections/${dedicated.connectionId}`);
    expect(unassigned.status).toBe(200);
    expect(unassigned.body.connections).toEqual([]);
    expect(await sharedAgentIds(dedicated.grantId)).toEqual([company.thirdAgent]);
    expect(await installedAgentIds(dedicated.connectionId)).toEqual([]);
    expect(await db.select().from(agentGroupConnectionAccess).where(eq(agentGroupConnectionAccess.connectionId, dedicated.connectionId)))
      .toEqual([]);
  });

  it("makes a personal connection available to the group and follows its membership", async () => {
    const company = await seedCompany();
    const personalConnectionId = await seedConnection(company.companyId, "per_user");
    const created = await createGroup(company.companyId, "On demand", [company.firstAgent]);

    const assigned = await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${created.body.id}/connections/${personalConnectionId}`);
    expect(assigned.status).toBe(200);
    expect(assigned.body.connections).toEqual([expect.objectContaining({
      connectionId: personalConnectionId, identity: "personal", accountLogin: null, missingAgentIds: [],
    })]);
    expect(await installedAgentIds(personalConnectionId)).toEqual([company.firstAgent]);

    await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${created.body.id}/members`).send({ agentIds: [company.firstAgent, company.secondAgent] });
    expect(await installedAgentIds(personalConnectionId)).toEqual([company.firstAgent, company.secondAgent].sort());

    const deleted = await request(app(company.companyId, "admin")).delete(`/api/agent-groups/${created.body.id}`);
    expect(deleted.status).toBe(200);
    expect(await installedAgentIds(personalConnectionId)).toEqual([]);
  });

  it("keeps an agent's access while another of its groups has the connection", async () => {
    const company = await seedCompany();
    const personalConnectionId = await seedConnection(company.companyId, "per_user");
    const release = await createGroup(company.companyId, "Release", [company.firstAgent, company.secondAgent]);
    const support = await createGroup(company.companyId, "Support", [company.firstAgent]);
    const assign = (groupId: string) => request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${groupId}/connections/${personalConnectionId}`);
    await assign(release.body.id);
    await assign(support.body.id);

    await request(app(company.companyId, "admin"))
      .delete(`/api/agent-groups/${release.body.id}/connections/${personalConnectionId}`);

    expect(await installedAgentIds(personalConnectionId)).toEqual([company.firstAgent]);
  });

  it("reports agents that lost access and gives it back when the connection is assigned again", async () => {
    const company = await seedCompany();
    const dedicated = await seedDedicatedConnection(company.companyId, company.botAgent);
    const created = await createGroup(company.companyId, "Routines", [company.firstAgent, company.botAgent]);
    const assign = () => request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${created.body.id}/connections/${dedicated.connectionId}`);
    await assign();
    expect(await sharedAgentIds(dedicated.grantId)).toEqual([company.firstAgent]);

    await db.delete(connectionGrantDelegations).where(eq(connectionGrantDelegations.grantId, dedicated.grantId));
    const read = await request(app(company.companyId, "operator")).get(`/api/agent-groups/${created.body.id}`);
    expect(read.body.connections[0].missingAgentIds).toEqual([company.firstAgent]);

    const assignedAgain = await assign();
    expect(assignedAgain.body.connections[0].missingAgentIds).toEqual([]);
    expect(await sharedAgentIds(dedicated.grantId)).toEqual([company.firstAgent]);
  });

  it("changes access only for the agents of the group that the request changes", async () => {
    const company = await seedCompany();
    const personalConnectionId = await seedConnection(company.companyId, "per_user");
    const support = await createGroup(company.companyId, "Support", [company.secondAgent]);
    const release = await createGroup(company.companyId, "Release", [company.firstAgent]);
    const assign = (groupId: string) => request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${groupId}/connections/${personalConnectionId}`);
    await assign(support.body.id);
    await db.delete(toolConnectionInstalls).where(and(
      eq(toolConnectionInstalls.connectionId, personalConnectionId),
      eq(toolConnectionInstalls.targetId, company.secondAgent),
    ));

    await assign(release.body.id);

    expect(await installedAgentIds(personalConnectionId)).toEqual([company.firstAgent]);
  });

  it("refuses a company owner who cannot change the settings of the group's agents", async () => {
    const company = await seedCompany();
    const personalConnectionId = await seedConnection(company.companyId, "per_user");
    const created = await createGroup(company.companyId, "On demand", [company.firstAgent], "owner");

    const assigned = await request(app(company.companyId, "owner"))
      .put(`/api/agent-groups/${created.body.id}/connections/${personalConnectionId}`);

    expect(assigned.status).toBe(403);
    expect(assigned.body.error).toBe(`You cannot edit agent ${company.firstAgent}, so you cannot change its connection installs`);
    expect(await installedAgentIds(personalConnectionId)).toEqual([]);
    const read = await request(app(company.companyId, "owner")).get(`/api/agent-groups/${created.body.id}`);
    expect(read.body.connections).toEqual([]);
  });

  it("rolls back a membership change or a deletion that the caller may not make", async () => {
    const company = await seedCompany();
    const personalConnectionId = await seedConnection(company.companyId, "per_user");
    const created = await createGroup(company.companyId, "On demand", [company.firstAgent]);
    await request(app(company.companyId, "admin")).put(`/api/agent-groups/${created.body.id}/connections/${personalConnectionId}`);

    const shrunk = await request(app(company.companyId, "owner"))
      .put(`/api/agent-groups/${created.body.id}/members`).send({ agentIds: [] });
    const deleted = await request(app(company.companyId, "owner")).delete(`/api/agent-groups/${created.body.id}`);

    expect(shrunk.status).toBe(403);
    expect(deleted.status).toBe(403);
    const read = await request(app(company.companyId, "owner")).get(`/api/agent-groups/${created.body.id}`);
    expect(read.body.agentIds).toEqual([company.firstAgent]);
    expect(await installedAgentIds(personalConnectionId)).toEqual([company.firstAgent]);
  });

  it("keeps both groups' access when they are assigned the same connection at once", async () => {
    const company = await seedCompany();
    const personalConnectionId = await seedConnection(company.companyId, "per_user");
    const release = await createGroup(company.companyId, "Release", [company.firstAgent]);
    const support = await createGroup(company.companyId, "Support", [company.secondAgent]);

    await Promise.all([release, support].map((group) => request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${group.body.id}/connections/${personalConnectionId}`)));

    expect(await installedAgentIds(personalConnectionId)).toEqual([company.firstAgent, company.secondAgent].sort());
  });

  it("changes members with a single database connection", async () => {
    const company = await seedCompany();
    const personalConnectionId = await seedConnection(company.companyId, "per_user");
    const created = await createGroup(company.companyId, "On demand", [company.firstAgent]);
    await request(app(company.companyId, "admin")).put(`/api/agent-groups/${created.body.id}/connections/${personalConnectionId}`);
    const singleConnectionDb = createDb(database.connectionString, { maxConnections: 1 });

    try {
      const changed = await request(app(company.companyId, "admin", singleConnectionDb))
        .put(`/api/agent-groups/${created.body.id}/members`).send({ agentIds: [company.firstAgent, company.secondAgent] });
      expect(changed.status).toBe(200);
    } finally {
      await singleConnectionDb.$client.end({ timeout: 1 });
    }
    expect(await installedAgentIds(personalConnectionId)).toEqual([company.firstAgent, company.secondAgent].sort());
  });

  it("keeps access that a person gave again after removing the group's access", async () => {
    const company = await seedCompany();
    const personalConnectionId = await seedConnection(company.companyId, "per_user");
    const created = await createGroup(company.companyId, "On demand", [company.firstAgent]);
    await request(app(company.companyId, "admin")).put(`/api/agent-groups/${created.body.id}/connections/${personalConnectionId}`);
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, personalConnectionId));
    await db.insert(toolConnectionInstalls).values({
      companyId: company.companyId, connectionId: personalConnectionId, targetType: "agent", targetId: company.firstAgent,
    });

    await request(app(company.companyId, "admin")).delete(`/api/agent-groups/${created.body.id}/connections/${personalConnectionId}`);

    expect(await installedAgentIds(personalConnectionId)).toEqual([company.firstAgent]);
  });

  it("refuses a dedicated connection that has no connected account", async () => {
    const company = await seedCompany();
    const connectionId = await seedConnection(company.companyId, "per_agent");
    const created = await createGroup(company.companyId, "Routines", [company.firstAgent]);

    const assigned = await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${created.body.id}/connections/${connectionId}`);

    expect(assigned.status).toBe(409);
    expect(assigned.body.error).toBe("Connect the dedicated account before you assign this connection to a group");
  });

  it("changes members of a dedicated account group after a shared agent is terminated", async () => {
    const company = await seedCompany();
    const dedicated = await seedDedicatedConnection(company.companyId, company.botAgent);
    await db.insert(connectionGrantDelegations).values({
      companyId: company.companyId, grantId: dedicated.grantId, agentId: company.thirdAgent,
      createdByUserId: `${company.companyId}-admin`,
    });
    const created = await createGroup(company.companyId, "Routines", [company.firstAgent]);
    await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${created.body.id}/connections/${dedicated.connectionId}`);
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, company.thirdAgent));

    const grown = await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${created.body.id}/members`).send({ agentIds: [company.firstAgent, company.secondAgent] });

    expect(grown.status).toBe(200);
    expect(await sharedAgentIds(dedicated.grantId)).toEqual([company.firstAgent, company.secondAgent].sort());
  });

  it("lets the person who created a connection assign it to a group without rights on each agent", async () => {
    const company = await seedCompany();
    const ownConnectionId = await seedConnection(company.companyId, "per_user", "operator");
    const otherConnectionId = await seedConnection(company.companyId, "per_user", "admin");
    const group = await createGroup(company.companyId, "Reviewers", [company.firstAgent, company.secondAgent]);

    const refused = await request(app(company.companyId, "operator"))
      .put(`/api/agent-groups/${group.body.id}/connections/${otherConnectionId}`).send({});
    expect(refused.status).toBe(403);
    expect(await installedAgentIds(otherConnectionId)).toEqual([]);

    const assigned = await request(app(company.companyId, "operator"))
      .put(`/api/agent-groups/${group.body.id}/connections/${ownConnectionId}`).send({});
    expect(assigned.status).toBe(200);
    expect(await installedAgentIds(ownConnectionId)).toEqual([company.firstAgent, company.secondAgent].sort());

    const removed = await request(app(company.companyId, "operator"))
      .delete(`/api/agent-groups/${group.body.id}/connections/${ownConnectionId}`);
    expect(removed.status).toBe(200);
    expect(await installedAgentIds(ownConnectionId)).toEqual([]);

    const membersRefused = await request(app(company.companyId, "operator"))
      .put(`/api/agent-groups/${group.body.id}/members`).send({ agentIds: [company.firstAgent] });
    expect(membersRefused.status).toBe(403);
  });

  it("refuses a connection manager who shares another person's dedicated account through a group", async () => {
    const company = await seedCompany();
    const dedicated = await seedDedicatedConnection(company.companyId, company.botAgent);
    await db.insert(principalPermissionGrants).values({
      companyId: company.companyId, principalType: "user", principalId: `${company.companyId}-operator`,
      permissionKey: "tools:manage_connections", scope: null, grantedByUserId: `${company.companyId}-owner`,
    });
    const group = await createGroup(company.companyId, "Releases", [company.firstAgent, company.secondAgent]);

    const refused = await request(app(company.companyId, "operator"))
      .put(`/api/agent-groups/${group.body.id}/connections/${dedicated.connectionId}`).send({});

    expect(refused.status).toBe(403);
    expect(await sharedAgentIds(dedicated.grantId)).toEqual([]);
    expect(await installedAgentIds(dedicated.connectionId)).toEqual([]);
  });

  it("binds the connection's app profile for group members and removes only the group's bindings", async () => {
    const company = await seedCompany();
    const connectionId = await seedConnection(company.companyId, "per_user");
    const profileId = await seedAppProfile(company.companyId, connectionId, [company.firstAgent]);
    const group = await createGroup(company.companyId, "Reviewers", [company.firstAgent, company.secondAgent]);

    const assigned = await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${group.body.id}/connections/${connectionId}`).send({});
    expect(assigned.status).toBe(200);
    expect(assigned.body.connections[0].missingAgentIds).toEqual([]);
    expect(await boundAgentIds(profileId)).toEqual([company.firstAgent, company.secondAgent].sort());

    const removed = await request(app(company.companyId, "admin"))
      .delete(`/api/agent-groups/${group.body.id}/connections/${connectionId}`);
    expect(removed.status).toBe(200);
    expect(await boundAgentIds(profileId)).toEqual([company.firstAgent]);
  });

  it("records an explicit access choice when a connection is assigned to an empty group", async () => {
    const company = await seedCompany();
    const connectionId = await seedConnection(company.companyId, "per_user");
    const group = await createGroup(company.companyId, "Empty", []);

    const assigned = await request(app(company.companyId, "admin"))
      .put(`/api/agent-groups/${group.body.id}/connections/${connectionId}`);

    expect(assigned.status).toBe(200);
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(connection!.config).toMatchObject({ agentAccessConfigured: true });
    expect(connection!.transportConfig).toMatchObject({ agentAccessConfigured: true });
    expect(await installedAgentIds(connectionId)).toEqual([]);
  });
});
