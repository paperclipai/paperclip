import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  chatEndpoints,
  companies,
  companyMemberships,
  companySecretVersions,
  companySecrets,
  companySkillPolicies,
  companySkillSources,
  connectionGrantDelegations,
  connectionGrantMembers,
  connectionGrants,
  createDb,
  heartbeatRuns,
  principalPermissionGrants,
  projects,
  routineRevisions,
  routines,
  teamMembers,
  teamSkillSources,
  teams,
  toolAccessAuditEvents,
  toolApplications,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import {
  createConnectionInstallationSchema,
  replaceConnectionGrantMembersSchema,
} from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { authorizationReadScope } from "../services/authorization-read-scope.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { readConnectionAccessBoundaries } from "../services/tool-access/connection-access-boundary.js";
import { credentialDestinations } from "../services/connection-credential-destination.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { secretService } from "../services/secrets.js";
import { secretRoutes } from "../routes/secrets.js";
import { skillSourceService } from "../services/skill-sources.js";
import { skillAccessService } from "../services/skill-access.js";
import { companySkillPolicyService } from "../services/company-skill-policy.js";
import { routineService } from "../services/routines.js";
import { routineRoutes } from "../routes/routines.js";
import { chatChannelRoutes } from "../routes/chat-channels.js";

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

function agentActor(
  companyId: string,
  agentId: string,
  runId: string,
  responsibleUserId?: string | null,
): Express.Request["actor"] {
  return {
    type: "agent",
    agentId,
    companyId,
    runId,
    source: "agent_jwt",
    ...(responsibleUserId
      ? {
          onBehalfOfUserId: responsibleUserId,
          responsibleUserId,
          onBehalfOfMemberships: [{ companyId, membershipRole: "admin", status: "active" }],
        }
      : {}),
  } as Express.Request["actor"];
}

function createTestApp(db: Db, actor: Express.Request["actor"], mount: (app: express.Express) => void) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(authorizationReadScope);
  mount(app);
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({
      error: err.message ?? "Internal server error",
      ...(err.details ? { details: err.details } : {}),
    });
  });
  return app;
}

describeEmbeddedPostgres("Teams Phase 3 — Connectors, Secrets, Skills, Routines & Chat Endpoints", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-teams-phase3-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(toolAccessAuditEvents);
    await db.delete(connectionGrantDelegations);
    await db.delete(connectionGrantMembers);
    await db.delete(connectionGrants);
    await db.delete(toolProfileBindings);
    await db.delete(toolProfileEntries);
    await db.delete(toolProfiles);
    await db.delete(toolConnectionInstalls);
    await db.delete(toolCatalogEntries);
    await db.delete(chatEndpoints);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(routineRevisions);
    await db.delete(routines);
    await db.delete(teamSkillSources);
    await db.delete(companySkillSources);
    await db.delete(companySkillPolicies);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(projects);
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

  async function seedBaseFixture() {
    const [company] = await db
      .insert(companies)
      .values({
        name: `Phase3 Co ${randomUUID().slice(0, 6)}`,
        issuePrefix: `P3${randomUUID().slice(0, 4).toUpperCase()}`,
      })
      .returning();

    const seedUser = async (role: "owner" | "admin" | "operator" | "viewer") => {
      const userId = `user-${randomUUID()}`;
      const now = new Date();
      await db.insert(authUsers).values({
        id: userId,
        name: `User ${userId.slice(-6)}`,
        email: `${userId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(companyMemberships).values({
        companyId: company!.id,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: role,
      });
      await ensureHumanRoleDefaultGrants(db, {
        companyId: company!.id,
        principalId: userId,
        membershipRole: role,
        grantedByUserId: null,
      });
      return userId;
    };

    const seedAgent = async (name: string) => {
      const [agent] = await db
        .insert(agents)
        .values({
          companyId: company!.id,
          name,
          role: "engineer",
          status: "idle",
          adapterType: "process",
          permissions: {},
        })
        .returning();
      await db.insert(companyMemberships).values({
        companyId: company!.id,
        principalType: "agent",
        principalId: agent!.id,
        status: "active",
        membershipRole: "operator",
      });
      return agent!;
    };

    const salesHuman = await seedUser("admin");
    const engHuman = await seedUser("admin");
    const salesAgent = await seedAgent("Sales SDR Agent");
    const engAgent = await seedAgent("Eng Backend Agent");

    const [salesTeam] = await db
      .insert(teams)
      .values({
        companyId: company!.id,
        name: "Sales",
        slug: `sales-${randomUUID().slice(0, 6)}`,
        createdByUserId: salesHuman,
      })
      .returning();
    await db.insert(teamMembers).values([
      {
        companyId: company!.id,
        teamId: salesTeam!.id,
        subjectType: "user",
        subjectId: salesHuman,
        role: "lead",
        createdByUserId: salesHuman,
      },
      {
        companyId: company!.id,
        teamId: salesTeam!.id,
        subjectType: "agent",
        subjectId: salesAgent.id,
        role: "member",
        createdByUserId: salesHuman,
      },
    ]);

    return {
      company: company!,
      salesTeam: salesTeam!,
      salesHuman,
      engHuman,
      salesAgent,
      engAgent,
    };
  }

  describe("1. Connectors, Grants, Installs & Tool Profiles (Use Case #2: Sales Shared Gmail)", () => {
    it("shares a team grant & install among Sales humans/agents, returns 404 to non-members, and blocks confused-deputy agent runs", async () => {
      const { company, salesTeam, salesHuman, engHuman, salesAgent, engAgent } = await seedBaseFixture();
      const accessSvc = toolAccessService(db);

      const [appRow] = await db
        .insert(toolApplications)
        .values({
          companyId: company.id,
          applicationKey: "gmail-sales-shared",
          name: "Gmail",
          type: "mcp_http",
          status: "active",
          metadata: { sourceTemplateKey: "sales_gmail_mcp" },
        })
        .returning();

      const [connRow] = await db
        .insert(toolConnections)
        .values({
          companyId: company.id,
          applicationId: appRow!.id,
          name: "Sales Shared Gmail",
          uid: `gmail-sales-${randomUUID().slice(0, 6)}`,
          connectionKind: "managed",
          connectionPurpose: "tool",
          ownership: "customer",
          transport: "mcp_remote",
          authKind: "oauth",
          credentialSource: "paperclip_vault",
          credentialPolicy: "shared",
          status: "active",
          enabled: true,
          healthStatus: "healthy",
          config: {
            sourceTemplateKey: "sales_gmail_mcp",
            agentAccessConfigured: true,
            mcpAgentAccessConfigured: true,
            endpoint: "https://gmail-mcp.example.com/mcp",
          },
          transportConfig: {
            sourceTemplateKey: "sales_gmail_mcp",
            endpoint: "https://gmail-mcp.example.com/mcp",
          },
          credentialDestinations: credentialDestinations({
            sourceTemplateKey: "sales_gmail_mcp",
            endpoint: "https://gmail-mcp.example.com/mcp",
          }),
          createdByUserId: salesHuman,
        })
        .returning();

      const [catalogEntry] = await db
        .insert(toolCatalogEntries)
        .values({
          companyId: company.id,
          applicationId: appRow!.id,
          connectionId: connRow!.id,
          toolName: "gmail_send_message",
          name: "gmail_send_message",
          title: "Send Gmail message",
          description: "Send an email from the shared Sales Gmail inbox",
          entryKind: "tool",
          riskLevel: "write",
          status: "active",
          versionHash: "v1-gmail-send",
          inputSchema: { type: "object", properties: { to: { type: "string" } } },
        })
        .returning();

      // Create a kind='team' connection grant owned by Sales
      const teamGrant = await accessSvc.addConnectionInstallation(
        connRow!.id,
        {
          kind: "team",
          subjectTeamId: salesTeam.id,
          providerTenant: { name: "sales@acme.com", externalId: "sales@acme.com" },
        },
        { actorType: "user", actorId: salesHuman },
      );
      expect(teamGrant.kind).toBe("team");
      expect(teamGrant.subjectTeamId).toBe(salesTeam.id);

      // Install the connection to the Sales team (targetType='team')
      await accessSvc.putConnectionInstalls(
        connRow!.id,
        { installs: [{ targetType: "team", targetId: salesTeam.id }] },
        { actorType: "user", actorId: salesHuman },
      );

      // Add a team-bound tool profile allowing gmail_send_message
      const [profile] = await db
        .insert(toolProfiles)
        .values({
          companyId: company.id,
          profileKey: "sales-gmail-profile",
          name: "Sales Gmail Profile",
          status: "active",
          defaultAction: "deny",
          metadata: {},
        })
        .returning();
      await db.insert(toolProfileEntries).values({
        companyId: company.id,
        profileId: profile!.id,
        selectorType: "catalog_entry",
        effect: "include",
        applicationId: appRow!.id,
        connectionId: connRow!.id,
        catalogEntryId: catalogEntry!.id,
      });
      await accessSvc.bindProfile(
        profile!.id,
        { targetType: "team", targetId: salesTeam.id, priority: 10 },
        { actorType: "user", actorId: salesHuman },
      );

      // 1a. Team installs, access boundaries, and team tool profile binding resolution
      const salesEffective = await accessSvc.getEffectiveProfilesForAgent(company.id, salesAgent.id);
      const engEffective = await accessSvc.getEffectiveProfilesForAgent(company.id, engAgent.id);
      expect(salesEffective.installedConnections.map((c) => c.id)).toContain(connRow!.id);
      expect(engEffective.installedConnections.map((c) => c.id)).not.toContain(connRow!.id);
      expect(salesEffective.allowedToolNames).toContain("gmail_send_message");
      expect(engEffective.allowedToolNames).not.toContain("gmail_send_message");

      const salesBoundaries = await readConnectionAccessBoundaries(db, {
        companyId: company.id,
        agentId: salesAgent.id,
        connectionIds: [connRow!.id],
      });
      const engBoundaries = await readConnectionAccessBoundaries(db, {
        companyId: company.id,
        agentId: engAgent.id,
        connectionIds: [connRow!.id],
      });
      expect(salesBoundaries.get(connRow!.id)?.installedForAgent).toBe(true);
      expect(engBoundaries.get(connRow!.id)?.installedForAgent).toBe(false);

      // 1c. REST routes: listing & managing team grants
      const salesHumanApp = createTestApp(db, boardActor(company.id, salesHuman, "admin"), (app) => {
        app.use("/api", toolAccessRoutes(db));
      });
      const engHumanApp = createTestApp(db, boardActor(company.id, engHuman, "admin"), (app) => {
        app.use("/api", toolAccessRoutes(db));
      });

      const salesGrantsRes = await request(salesHumanApp)
        .get(`/api/tool-connections/${connRow!.id}/grants`)
        .expect(200);
      expect(salesGrantsRes.body.grants.map((g: { id: string }) => g.id)).toContain(teamGrant.id);

      const engGrantsRes = await request(engHumanApp)
        .get(`/api/tool-connections/${connRow!.id}/grants`)
        .expect(200);
      expect(engGrantsRes.body.grants.map((g: { id: string }) => g.id)).not.toContain(teamGrant.id);

      // Non-member receives 404 when trying to revoke or delegate the team grant
      await request(engHumanApp)
        .delete(`/api/tool-connections/${connRow!.id}/grants/${teamGrant.id}`)
        .expect(404);
      await request(engHumanApp)
        .post(`/api/tool-connections/${connRow!.id}/grants/${teamGrant.id}/delegations`)
        .send({ agentId: engAgent.id })
        .expect(404);

      // 1d. Tool discovery & anti-confused-deputy (agent ∩ responsibleUser) via ToolGateway
      const gateway = createToolGatewayService(db);

      // Create two active runs for salesAgent: one with salesHuman, one with engHuman (confused deputy!)
      const [salesRun] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: salesAgent.id,
          invocationSource: "assignment",
          status: "running",
          responsibleUserId: salesHuman,
          contextSnapshot: { responsibleUserId: salesHuman },
        })
        .returning();
      const [confusedDeputyRun] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: salesAgent.id,
          invocationSource: "assignment",
          status: "running",
          responsibleUserId: engHuman,
          contextSnapshot: { responsibleUserId: engHuman },
        })
        .returning();
      const [engRunWithSalesUser] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: engAgent.id,
          invocationSource: "assignment",
          status: "running",
          responsibleUserId: salesHuman,
          contextSnapshot: { responsibleUserId: salesHuman },
        })
        .returning();

      // Sales agent + Sales responsibleUser -> ALLOWED in discovery
      const salesSession = await gateway.createSession({
        companyId: company.id,
        agentId: salesAgent.id,
        runId: salesRun!.id,
      });
      const salesAgentTools = await gateway.listToolsForSession(salesSession.token);
      expect(salesAgentTools.some((t) => t.upstreamToolName === "gmail_send_message")).toBe(true);

      // Anti-confused-deputy: Sales agent + non-Sales responsibleUser -> DENIED in discovery!
      const confusedDeputySession = await gateway.createSession({
        companyId: company.id,
        agentId: salesAgent.id,
        runId: confusedDeputyRun!.id,
      });
      const confusedDeputyTools = await gateway.listToolsForSession(confusedDeputySession.token);
      expect(confusedDeputyTools.some((t) => t.upstreamToolName === "gmail_send_message")).toBe(false);

      // Non-Sales agent + Sales responsibleUser -> DENIED in discovery!
      const engSession = await gateway.createSession({
        companyId: company.id,
        agentId: engAgent.id,
        runId: engRunWithSalesUser!.id,
      });
      const engAgentTools = await gateway.listToolsForSession(engSession.token);
      expect(engAgentTools.some((t) => t.upstreamToolName === "gmail_send_message")).toBe(false);

      // Direct credential resolution via toolAccessService.vaultGrantForConnection / human actor check:
      // Sales human can list the team grant via service; Eng human cannot
      const salesListedGrants = await accessSvc.listConnectionGrants(
        connRow!.id,
        company.id,
        undefined,
        { actorType: "user", actorId: salesHuman },
      );
      expect(salesListedGrants.grants.some((g) => g.id === teamGrant.id)).toBe(true);
      const engListedGrants = await accessSvc.listConnectionGrants(
        connRow!.id,
        company.id,
        undefined,
        { actorType: "user", actorId: engHuman },
      );
      expect(engListedGrants.grants.some((g) => g.id === teamGrant.id)).toBe(false);

      // Sales agent with non-Sales responsibleUser also receives 404 when attempting grant management
      const confusedDeputyApp = createTestApp(
        db,
        agentActor(company.id, salesAgent.id, confusedDeputyRun!.id, engHuman),
        (app) => {
          app.use("/api", toolAccessRoutes(db));
        },
      );
      await request(confusedDeputyApp)
        .delete(`/api/tool-connections/${connRow!.id}/grants/${teamGrant.id}`)
        .expect(404);

      // 1e. connection_grant_members supports subjectType = 'team' and 'agent'
      const orgGrant = await accessSvc.addConnectionInstallation(
        connRow!.id,
        {
          kind: "organization",
          providerTenant: { name: "org@acme.com", externalId: "org@acme.com" },
          isDefault: true,
        },
        { actorType: "user", actorId: salesHuman },
      );
      const updatedOrgGrant = await accessSvc.replaceConnectionGrantMembers(
        connRow!.id,
        orgGrant.id,
        [],
        { actorType: "user", actorId: salesHuman },
        {
          members: [
            { subjectType: "team", subjectId: salesTeam.id },
            { subjectType: "agent", subjectId: salesAgent.id },
          ],
        },
      );
      expect(updatedOrgGrant.members).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ subjectType: "team", subjectId: salesTeam.id }),
          expect.objectContaining({ subjectType: "agent", subjectId: salesAgent.id }),
        ]),
      );
    });
  });

  describe("2. Team-Scoped Secrets (scope = 'team')", () => {
    it("allows team members to create, list, inspect, rotate, and resolve a team secret while denying non-members", async () => {
      const { company, salesTeam, salesHuman, engHuman, salesAgent, engAgent } = await seedBaseFixture();
      const secretsSvc = secretService(db);

      const salesApp = createTestApp(db, boardActor(company.id, salesHuman, "admin"), (app) => {
        app.use("/api", secretRoutes(db));
      });
      const engApp = createTestApp(db, boardActor(company.id, engHuman, "admin"), (app) => {
        app.use("/api", secretRoutes(db));
      });

      // Sales human creates a team-scoped secret
      const createRes = await request(salesApp)
        .post(`/api/companies/${company.id}/secrets`)
        .send({
          name: "SALES_CRM_API_KEY",
          value: "sk_sales_super_secret_123",
          scope: "team",
          ownerTeamId: salesTeam.id,
        })
        .expect(201);
      const secretId = createRes.body.id as string;
      expect(createRes.body.scope).toBe("team");
      expect(createRes.body.ownerTeamId).toBe(salesTeam.id);

      // Non-member cannot create a secret in Sales team
      const nonMemberCreateRes = await request(engApp)
        .post(`/api/companies/${company.id}/secrets`)
        .send({
          name: "UNAUTHORIZED_SALES_SECRET",
          value: "nope",
          scope: "team",
          ownerTeamId: salesTeam.id,
        });
      expect([403, 404]).toContain(nonMemberCreateRes.status);

      // Sales human sees it in list; non-Sales admin does NOT (no silent admin inheritance)
      const salesList = await request(salesApp)
        .get(`/api/companies/${company.id}/secrets`)
        .expect(200);
      expect(salesList.body.some((s: { id: string }) => s.id === secretId)).toBe(true);

      const engList = await request(engApp)
        .get(`/api/companies/${company.id}/secrets`)
        .expect(200);
      expect(engList.body.some((s: { id: string }) => s.id === secretId)).toBe(false);

      // Non-member cannot rotate or delete the team secret (with or without ?breakGlass=true)
      const engRotate = await request(engApp)
        .post(`/api/secrets/${secretId}/rotate`)
        .send({ value: "hacked" });
      expect([403, 404]).toContain(engRotate.status);

      const engDelete = await request(engApp).delete(`/api/secrets/${secretId}`);
      expect([403, 404]).toContain(engDelete.status);

      const engListBreakGlass = await request(engApp)
        .get(`/api/companies/${company.id}/secrets?breakGlass=true`)
        .expect(200);
      expect(engListBreakGlass.body.some((s: { id: string }) => s.id === secretId)).toBe(false);

      const engCreateBreakGlass = await request(engApp)
        .post(`/api/companies/${company.id}/secrets?breakGlass=true`)
        .send({
          name: "UNAUTHORIZED_BREAK_GLASS_SECRET",
          value: "nope",
          scope: "team",
          ownerTeamId: salesTeam.id,
        });
      expect(engCreateBreakGlass.status).toBe(403);

      const engRotateBreakGlass = await request(engApp)
        .post(`/api/secrets/${secretId}/rotate?breakGlass=true`)
        .send({ value: "hacked" });
      expect(engRotateBreakGlass.status).toBe(404);

      const engDeleteBreakGlass = await request(engApp).delete(
        `/api/secrets/${secretId}?breakGlass=true`,
      );
      expect(engDeleteBreakGlass.status).toBe(404);

      const secretBreakGlassLogs = await db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, company.id),
            inArray(activityLog.action, ["secret.break_glass_read", "secret.break_glass_access"]),
          ),
        );
      expect(secretBreakGlassLogs).toHaveLength(0);

      // Team member binds and resolves the secret; non-member is denied
      await secretsSvc.createBinding({
        companyId: company.id,
        secretId,
        targetType: "agent",
        targetId: salesAgent.id,
        configPath: "env.SALES_CRM_API_KEY",
        versionSelector: "latest",
        actor: { userId: salesHuman },
      });

      const resolvedForSalesAgent = await secretsSvc.resolveSecretValue(company.id, secretId, "latest", {
        consumerType: "agent",
        consumerId: salesAgent.id,
        configPath: "env.SALES_CRM_API_KEY",
        actorType: "agent",
        actorId: salesAgent.id,
        responsibleUserId: salesHuman,
      });
      expect(resolvedForSalesAgent).toBe("sk_sales_super_secret_123");

      await expect(
        secretsSvc.resolveSecretValue(company.id, secretId, "latest", {
          consumerType: "agent",
          consumerId: engAgent.id,
          configPath: "env.SALES_CRM_API_KEY",
          actorType: "agent",
          actorId: engAgent.id,
          responsibleUserId: engHuman,
        }),
      ).rejects.toThrow();

      // Anti-confused-deputy: Sales agent with non-Sales responsibleUser is also denied
      await expect(
        secretsSvc.resolveSecretValue(company.id, secretId, "latest", {
          consumerType: "agent",
          consumerId: salesAgent.id,
          configPath: "env.SALES_CRM_API_KEY",
          actorType: "agent",
          actorId: salesAgent.id,
          responsibleUserId: engHuman,
        }),
      ).rejects.toThrow();
    });
  });

  describe("3. Team Skill Sources & Team Skill Policy Rules", () => {
    it("scopes accessScope='teams' skill sources via team_skill_sources and evaluates { type: 'teams', teamIds } policies", async () => {
      const { company, salesTeam, salesHuman, engHuman, salesAgent, engAgent } = await seedBaseFixture();
      const sourcesSvc = skillSourceService(db);
      const policySvc = companySkillPolicyService(db);

      const [sourceRow] = await db
        .insert(companySkillSources)
        .values({
          companyId: company.id,
          repositoryUrl: "https://github.com/acme/sales-playbooks",
          fullName: "acme/sales-playbooks",
          trackingRef: "main",
          accessScope: "teams",
          enabled: true,
          automaticUpdates: false,
        })
        .returning();
      await db.insert(teamSkillSources).values({
        companyId: company.id,
        teamId: salesTeam.id,
        skillSourceId: sourceRow!.id,
      });

      // Team source is visible to Sales human & agent, hidden from non-Sales human & agent
      const salesHumanAccess = skillAccessService(db, { type: "board", userId: salesHuman, companyIds: [company.id], source: "session", isInstanceAdmin: false });
      const engHumanAccess = skillAccessService(db, { type: "board", userId: engHuman, companyIds: [company.id], source: "session", isInstanceAdmin: false });
      const salesAgentAccess = skillAccessService(db, { type: "agent", agentId: salesAgent.id, companyId: company.id, source: "agent_jwt" });
      const engAgentAccess = skillAccessService(db, { type: "agent", agentId: engAgent.id, companyId: company.id, source: "agent_jwt" });

      expect(await salesHumanAccess.visibleSourceIds(company.id)).toContain(sourceRow!.id);
      expect(await salesAgentAccess.visibleSourceIds(company.id)).toContain(sourceRow!.id);
      expect(await engHumanAccess.visibleSourceIds(company.id)).not.toContain(sourceRow!.id);
      expect(await engAgentAccess.visibleSourceIds(company.id)).not.toContain(sourceRow!.id);

      // Verify skillSourceService detail returns teamIds
      const loaded = await sourcesSvc.detail(company.id, sourceRow!.id);
      expect((loaded as { teamIds?: string[] }).teamIds).toEqual([salesTeam.id]);

      // Skill policy evaluation with { type: 'teams', teamIds }
      await policySvc.replace({
        companyId: company.id,
        expectedRevision: 0,
        policy: {
          schemaVersion: 1,
          defaultEffect: "deny",
          rules: [
            {
              id: randomUUID(),
              effect: "allow",
              actions: ["skills.install"],
              subject: { type: "teams", teamIds: [salesTeam.id] },
              priority: 10,
            },
          ],
        },
        activity: { actorType: "user", actorId: salesHuman },
      });

      const salesAgentDecision = await policySvc.evaluate({
        companyId: company.id,
        action: "skills.install",
        principal: { type: "agent", id: salesAgent.id, role: "engineer" },
      });
      const engAgentDecision = await policySvc.evaluate({
        companyId: company.id,
        action: "skills.install",
        principal: { type: "agent", id: engAgent.id, role: "engineer" },
      });
      expect(salesAgentDecision.allowed).toBe(true);
      expect(engAgentDecision.allowed).toBe(false);
    });
  });

  describe("4. Team-Private Routines", () => {
    it("hides team-private routines (404) from non-members across list, get, update, and revisions", async () => {
      const { company, salesTeam, salesHuman, engHuman, salesAgent } = await seedBaseFixture();
      const routinesSvc = routineService(db);

      const [project] = await db
        .insert(projects)
        .values({
          companyId: company.id,
          name: "Sales Ops",
          status: "in_progress",
        })
        .returning();

      const routine = await routinesSvc.create(
        company.id,
        {
          title: "Daily Sales Pipeline Digest",
          description: "Summarize confidential Sales deals",
          projectId: project!.id,
          assigneeAgentId: salesAgent.id,
          ownerTeamId: salesTeam.id,
          visibility: "private",
          priority: "medium",
          status: "active",
          concurrencyPolicy: "coalesce_if_active",
          catchUpPolicy: "skip_missed",
          variables: [],
        },
        { userId: salesHuman },
      );
      expect(routine.ownerTeamId).toBe(salesTeam.id);
      expect(routine.visibility).toBe("private");

      const salesApp = createTestApp(db, boardActor(company.id, salesHuman, "admin"), (app) => {
        app.use("/api", routineRoutes(db));
      });
      const engApp = createTestApp(db, boardActor(company.id, engHuman, "admin"), (app) => {
        app.use("/api", routineRoutes(db));
      });

      // List: visible to Sales, hidden from Eng
      const salesList = await request(salesApp)
        .get(`/api/companies/${company.id}/routines`)
        .expect(200);
      expect(salesList.body.some((r: { id: string }) => r.id === routine.id)).toBe(true);

      const engList = await request(engApp)
        .get(`/api/companies/${company.id}/routines`)
        .expect(200);
      expect(engList.body.some((r: { id: string }) => r.id === routine.id)).toBe(false);

      // Get, Patch, Revisions: 200 for Sales, 404 for Eng
      await request(salesApp).get(`/api/routines/${routine.id}`).expect(200);
      await request(engApp).get(`/api/routines/${routine.id}`).expect(404);
      await request(engApp)
        .patch(`/api/routines/${routine.id}`)
        .send({ title: "Tampered" })
        .expect(404);
      await request(engApp).get(`/api/routines/${routine.id}/revisions`).expect(404);
    });
  });

  describe("5. Team-Owned Chat Endpoints", () => {
    it("enforces team membership when listing, reading, and updating team-owned chat endpoints", async () => {
      const { company, salesTeam, salesHuman, engHuman, salesAgent } = await seedBaseFixture();

      const [appRow] = await db
        .insert(toolApplications)
        .values({
          companyId: company.id,
          applicationKey: "slack-sales-chat",
          name: "Slack",
          type: "chat",
          status: "active",
          metadata: {},
        })
        .returning();
      const [connRow] = await db
        .insert(toolConnections)
        .values({
          companyId: company.id,
          applicationId: appRow!.id,
          name: "Sales Slack",
          uid: `slack-sales-${randomUUID().slice(0, 6)}`,
          connectionKind: "managed",
          connectionPurpose: "channel",
          ownership: "customer",
          transport: "chat_sdk",
          authKind: "none",
          credentialSource: "paperclip_vault",
          credentialPolicy: "shared",
          status: "active",
          enabled: true,
          healthStatus: "healthy",
          config: { provider: "slack" },
          transportConfig: {},
          createdByUserId: salesHuman,
        })
        .returning();

      const [endpoint] = await db
        .insert(chatEndpoints)
        .values({
          companyId: company.id,
          connectionId: connRow!.id,
          provider: "slack",
          publicId: `pub-${randomUUID().slice(0, 8)}`,
          assignedAgentId: salesAgent.id,
          sponsorUserId: salesHuman,
          ownerTeamId: salesTeam.id,
          status: "active",
        })
        .returning();

      const salesApp = createTestApp(db, boardActor(company.id, salesHuman, "admin"), (app) => {
        app.use("/api", chatChannelRoutes(db, { heartbeat: { wakeup: async () => null }, publicBaseUrl: "http://localhost:3100" }));
      });
      const engApp = createTestApp(db, boardActor(company.id, engHuman, "admin"), (app) => {
        app.use("/api", chatChannelRoutes(db, { heartbeat: { wakeup: async () => null }, publicBaseUrl: "http://localhost:3100" }));
      });

      // List: Sales sees it, Eng does not
      const salesList = await request(salesApp)
        .get(`/api/companies/${company.id}/chat-endpoints`)
        .expect(200);
      expect(salesList.body.some((e: { id: string }) => e.id === endpoint!.id)).toBe(true);

      const engList = await request(engApp)
        .get(`/api/companies/${company.id}/chat-endpoints`)
        .expect(200);
      expect(engList.body.some((e: { id: string }) => e.id === endpoint!.id)).toBe(false);

      // Get & Patch: Sales 200, Eng 404
      await request(salesApp).get(`/api/chat-endpoints/${endpoint!.id}`).expect(200);
      await request(engApp).get(`/api/chat-endpoints/${endpoint!.id}`).expect(404);
      await request(engApp)
        .patch(`/api/chat-endpoints/${endpoint!.id}`)
        .send({ name: "Hijacked" })
        .expect(404);

      // Confused-deputy agent (Sales agent acting on behalf of Eng human) is denied -> 404 & hidden from list
      await db.insert(principalPermissionGrants).values({
        companyId: company.id,
        principalType: "agent",
        principalId: salesAgent.id,
        permissionKey: "tools:manage_connections",
        grantedByUserId: salesHuman,
      });
      const [salesChatRun] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: salesAgent.id,
          invocationSource: "assignment",
          status: "running",
          responsibleUserId: salesHuman,
          contextSnapshot: { responsibleUserId: salesHuman },
        })
        .returning();
      const [confusedChatRun] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: salesAgent.id,
          invocationSource: "assignment",
          status: "running",
          responsibleUserId: engHuman,
          contextSnapshot: { responsibleUserId: engHuman },
        })
        .returning();

      const authorizedAgentChatApp = createTestApp(
        db,
        agentActor(company.id, salesAgent.id, salesChatRun!.id, salesHuman),
        (app) => {
          app.use("/api", chatChannelRoutes(db, { heartbeat: { wakeup: async () => null }, publicBaseUrl: "http://localhost:3100" }));
        },
      );
      const confusedChatApp = createTestApp(
        db,
        agentActor(company.id, salesAgent.id, confusedChatRun!.id, engHuman),
        (app) => {
          app.use("/api", chatChannelRoutes(db, { heartbeat: { wakeup: async () => null }, publicBaseUrl: "http://localhost:3100" }));
        },
      );
      const authorizedAgentList = await request(authorizedAgentChatApp)
        .get(`/api/companies/${company.id}/chat-endpoints`);
      expect(authorizedAgentList.status, JSON.stringify(authorizedAgentList.body)).toBe(200);
      expect(authorizedAgentList.body.some((e: { id: string }) => e.id === endpoint!.id)).toBe(true);
      await request(authorizedAgentChatApp).get(`/api/chat-endpoints/${endpoint!.id}`).expect(200);

      const confusedList = await request(confusedChatApp)
        .get(`/api/companies/${company.id}/chat-endpoints`);
      expect(confusedList.status, JSON.stringify(confusedList.body)).toBe(200);
      expect(confusedList.body.some((e: { id: string }) => e.id === endpoint!.id)).toBe(false);
      await request(confusedChatApp).get(`/api/chat-endpoints/${endpoint!.id}`).expect(404);

      // REST schema validators accept kind='team' + subjectTeamId and team/agent members
      expect(
        createConnectionInstallationSchema.safeParse({
          kind: "team",
          subjectTeamId: salesTeam.id,
        }).success,
      ).toBe(true);
      expect(
        createConnectionInstallationSchema.safeParse({
          kind: "team",
        }).success,
      ).toBe(false);
      expect(
        replaceConnectionGrantMembersSchema.safeParse({
          members: [
            { subjectType: "team", subjectId: salesTeam.id },
            { subjectType: "agent", subjectId: salesAgent.id },
            { subjectType: "user", subjectId: salesHuman },
          ],
        }).success,
      ).toBe(true);
    });
  });
});
