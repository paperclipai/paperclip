import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  channelAccessMembers,
  channels,
  companies,
  companyMemberships,
  companySecretBindings,
  companySecrets,
  createDb,
  documents,
  folders,
  issueAccessGrants,
  issues,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  recordDatabasePermissions,
  recordDatabases,
  records,
  teamMembers,
  teams,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  authorizationService,
  issueReadSqlCondition,
  projectReadSqlCondition,
  type AuthorizationActor,
} from "../services/authorization.js";
import { authorizationReadScope } from "../services/authorization-read-scope.js";
import { documentService } from "../services/documents.js";
import { folderService } from "../services/folders.js";
import { addChannelMember, listChannelMembers } from "../services/headless-channel-admin.js";
import { listChannels } from "../services/headless-channels.js";
import { ensureChannel } from "../services/headless-channel-write-helpers.js";
import { canAccessChannel, type HeadlessActorContext } from "../services/headless-common.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { projectService } from "../services/projects.js";
import { recordsService } from "../services/records.js";
import { resolveRecordServiceActorFromAuthorizationActor } from "../services/records/common.js";
import { teamService } from "../services/teams.js";
import {
  loadTeamDerivedLowTrustBoundary,
  resolveCoreTrustPreset,
} from "../services/trust-preset-resolver.js";
import { folderRoutes } from "../routes/folders.js";
import { issueRoutes } from "../routes/issues.js";
import { projectRoutes } from "../routes/projects.js";
import { recordRoutes } from "../routes/records.js";
import { agentService } from "../services/agents.js";
import { issueService } from "../services/issues.js";
import { assertLowTrustTaskCreationAllowed, assertLowTrustTaskWriteAllowed } from "../services/low-trust-privacy.js";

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

function agentActor(
  companyId: string,
  agentId: string,
  opts?: { onBehalfOfUserId?: string; runId?: string },
): AuthorizationActor {
  return {
    type: "agent",
    companyId,
    agentId,
    source: "agent_key",
    ...(opts?.onBehalfOfUserId ? { onBehalfOfUserId: opts.onBehalfOfUserId } : {}),
    ...(opts?.runId ? { runId: opts.runId } : {}),
  };
}

function headlessActor(
  companyId: string,
  opts: {
    userId?: string | null;
    agentId?: string | null;
    responsibleUserId?: string | null;
  },
): HeadlessActorContext {
  const isAgent = Boolean(opts.agentId);
  return {
    companyId,
    companyName: "Test Company",
    companyPrefix: "TST",
    agentIdentityPolicy: "open_local_profiles",
    principalType: isAgent ? "agent" : "user",
    userId: isAgent ? null : (opts.userId ?? null),
    agentId: opts.agentId ?? null,
    agentName: isAgent ? "Test Agent" : null,
    agentRole: isAgent ? "engineer" : null,
    responsibleUserId: opts.responsibleUserId ?? null,
    isInstanceAdmin: false,
    actorProfile: null,
    scopes: null,
  };
}

function createPhase2App(db: Db, actor: AuthorizationActor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as typeof req.actor;
    next();
  });
  app.use(authorizationReadScope);
  app.use("/api", projectRoutes(db));
  app.use("/api", issueRoutes(db, {} as never));
  app.use("/api", folderRoutes(db));
  app.use("/api", recordRoutes(db));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({
      error: err.message ?? "Internal server error",
      ...(err.details ? { details: err.details } : {}),
    });
  });
  return app;
}

describeEmbeddedPostgres("teams Phase 2 — core work & low-trust pods", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-teams-phase2-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(records);
    await db.delete(recordDatabasePermissions);
    await db.delete(recordDatabases);
    await db.delete(channelAccessMembers);
    await db.delete(channels);
    await db.delete(issueAccessGrants);
    await db.delete(issues);
    await db.delete(projectAccessMembers);
    await db.delete(projects);
    await db.delete(documents);
    await db.delete(folders);
    await db.delete(companySecrets);
    await db.delete(teamMembers);
    await db.delete(teams);
    await db.delete(principalPermissionGrants);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const [company] = await db
      .insert(companies)
      .values({
        name: `Phase2 Co ${randomUUID().slice(0, 6)}`,
        issuePrefix: `P2${randomUUID().slice(0, 4).toUpperCase()}`,
      })
      .returning();
    return company!;
  }

  async function seedHuman(
    companyId: string,
    role: "owner" | "admin" | "operator" | "viewer" = "operator",
  ) {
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
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: role,
    });
    await ensureHumanRoleDefaultGrants(db, {
      companyId,
      principalId: userId,
      membershipRole: role,
      grantedByUserId: null,
    });
    return userId;
  }

  async function seedAgent(
    companyId: string,
    name: string,
    permissions: Record<string, unknown> = {},
  ) {
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name,
        role: "engineer",
        status: "idle",
        adapterType: "process",
        permissions,
      })
      .returning();
    return agent!;
  }

  it("Use Case #1: low-trust quarantine pod collaborates across team projects & team Record DB while preserving inbound isolation and Mixed Team Rule", async () => {
    const company = await seedCompany();
    const teamHumanId = await seedHuman(company.id, "operator");
    const teamHumanActor = boardActor(company.id, teamHumanId, "operator");

    const lowAgentA = await seedAgent(company.id, "LowTrust-A", {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
    });
    const lowAgentB = await seedAgent(company.id, "LowTrust-B", {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
    });
    const stdAgentInTeam = await seedAgent(company.id, "StdAgent-InTeam", {});

    const teamsSvc = teamService(db);
    const podTeam = await teamsSvc.createTeam(
      company.id,
      { name: "PR Triage Pod", defaultResourceVisibility: "team_private" },
      teamHumanActor,
    );
    await teamsSvc.addTeamMember(
      company.id,
      podTeam.id,
      { subjectType: "agent", subjectId: lowAgentA.id, role: "member" },
      teamHumanActor,
    );
    await teamsSvc.addTeamMember(
      company.id,
      podTeam.id,
      { subjectType: "agent", subjectId: lowAgentB.id, role: "member" },
      teamHumanActor,
    );
    await expect(
      teamsSvc.addTeamMember(
        company.id,
        podTeam.id,
        { subjectType: "agent", subjectId: stdAgentInTeam.id, role: "member" },
        teamHumanActor,
      ),
    ).rejects.toMatchObject({
      status: 409,
      details: { code: "low_trust_team_mixed_trust_conflict" },
    });

    // 2 team projects (visibility defaults from team's defaultResourceVisibility = 'team_private' -> 'private')
    const projSvc = projectService(db);
    const teamProj1 = await projSvc.create(company.id, {
      name: "Pod Repo 1",
      ownerTeamId: podTeam.id,
    });
    const teamProj2 = await projSvc.create(company.id, {
      name: "Pod Repo 2",
      ownerTeamId: podTeam.id,
    });
    expect(teamProj1.visibility).toBe("private");
    expect(teamProj2.visibility).toBe("private");

    // 1 org-wide company_open project outside the team
    const orgOpenProj = await projSvc.create(company.id, {
      name: "Org Open Project",
      visibility: "open",
    });

    // 1 team-scoped secret + binding (LowTrustBoundary.allowedSecretBindingIds holds binding IDs)
    const [teamSecret] = await db
      .insert(companySecrets)
      .values({
        companyId: company.id,
        key: "POD_GH_TOKEN",
        name: "POD_GH_TOKEN",
        scope: "team",
        ownerTeamId: podTeam.id,
        provider: "local_encrypted",
      })
      .returning();
    const [teamSecretBinding] = await db
      .insert(companySecretBindings)
      .values({
        companyId: company.id,
        secretId: teamSecret!.id,
        targetType: "agent",
        targetId: lowAgentA.id,
        configPath: "env.POD_GH_TOKEN",
      })
      .returning();

    // Verify dynamic team-derived LowTrustBoundary
    const derivedBoundary = await loadTeamDerivedLowTrustBoundary(db, {
      companyId: company.id,
      agentId: lowAgentA.id,
    });
    expect(derivedBoundary).not.toBeNull();
    expect(derivedBoundary!.projectIds).toEqual([teamProj1.id, teamProj2.id].sort());
    expect(derivedBoundary!.allowedAgentIds).toEqual([lowAgentB.id]); // NEVER includes stdAgentInTeam!
    expect(derivedBoundary!.allowedSecretBindingIds).toEqual([teamSecretBinding!.id]);
    expect(derivedBoundary!.allowedSecretBindingIds).not.toContain(teamSecret!.id);

    // Verify narrowing intersection with an explicit narrower boundary
    const narrowed = resolveCoreTrustPreset({
      companyId: company.id,
      agent: { companyId: company.id, permissions: lowAgentA.permissions },
      project: {
        companyId: company.id,
        executionWorkspacePolicy: {
          authorizationPolicy: {
            trustBoundary: {
              mode: LOW_TRUST_REVIEW_PRESET,
              companyId: company.id,
              projectIds: [teamProj1.id],
            },
          },
        },
      },
      teamBoundary: derivedBoundary,
    });
    expect(narrowed.kind).toBe("low_trust_review");
    if (narrowed.kind === "low_trust_review") {
      expect(narrowed.boundary.projectIds).toEqual([teamProj1.id]);
    }

    // Create issues in teamProj1 (quarantined output from lowAgentA), teamProj2, and orgOpenProj
    const [quarantinedIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        projectId: teamProj1.id,
        title: "Quarantined PR review finding",
        status: "todo",
        visibility: "private",
        createdByAgentId: lowAgentA.id,
      })
      .returning();
    const [podIssue2] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        projectId: teamProj2.id,
        title: "Second pod task",
        status: "todo",
        visibility: "private",
      })
      .returning();
    const [orgOpenIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        projectId: orgOpenProj.id,
        title: "Company-wide roadmap",
        status: "todo",
        visibility: "open",
      })
      .returning();

    const authz = authorizationService(db);
    const lowActorA = agentActor(company.id, lowAgentA.id);
    const lowActorB = agentActor(company.id, lowAgentB.id);
    const stdTeamActor = agentActor(company.id, stdAgentInTeam.id);

    // Low-trust agents collaborate across both team projects & can read each other's quarantined output
    expect(
      (await authz.decide({
        actor: lowActorB,
        action: "project:read",
        resource: { type: "project", companyId: company.id, projectId: teamProj1.id },
      })).allowed,
    ).toBe(true);
    expect(
      (await authz.decide({
        actor: lowActorB,
        action: "project:read",
        resource: { type: "project", companyId: company.id, projectId: teamProj2.id },
      })).allowed,
    ).toBe(true);
    expect(
      (await authz.decide({
        actor: lowActorB,
        action: "issue:read",
        resource: { type: "issue", companyId: company.id, issueId: quarantinedIssue!.id },
      })).allowed,
    ).toBe(true);
    expect(
      (await authz.decide({
        actor: lowActorA,
        action: "issue:read",
        resource: { type: "issue", companyId: company.id, issueId: podIssue2!.id },
      })).allowed,
    ).toBe(true);
    // Low-trust agent A can read/wake fellow low-trust agent B, NOT standard-trust agent in same team
    expect(
      (await authz.decide({
        actor: lowActorA,
        action: "agent:read",
        resource: { type: "agent", companyId: company.id, agentId: lowAgentB.id },
      })).allowed,
    ).toBe(true);
    expect(
      (await authz.decide({
        actor: lowActorA,
        action: "agent:read",
        resource: { type: "agent", companyId: company.id, agentId: stdAgentInTeam.id },
      })).allowed,
    ).toBe(false);

    // Inbound isolation: low-trust agent CANNOT read org company_open project or issue outside Team T
    expect(
      (await authz.decide({
        actor: lowActorA,
        action: "project:read",
        resource: { type: "project", companyId: company.id, projectId: orgOpenProj.id },
      })).allowed,
    ).toBe(false);
    expect(
      (await authz.decide({
        actor: lowActorA,
        action: "issue:read",
        resource: { type: "issue", companyId: company.id, issueId: orgOpenIssue!.id },
      })).allowed,
    ).toBe(false);

    // Human in same team CAN inspect the private team issue
    expect(
      (await authz.decide({
        actor: teamHumanActor,
        action: "issue:read",
        resource: { type: "issue", companyId: company.id, issueId: quarantinedIssue!.id },
      })).allowed,
    ).toBe(true);

    // Team Record DB collaboration for low-trust agents without manual UUID lists, blocked from org company_open DB
    const recSvc = recordsService(db);
    const humanRecActor = await resolveRecordServiceActorFromAuthorizationActor(
      db,
      teamHumanActor,
      company.id,
    );
    const teamDb = await recSvc.createDatabase(
      company.id,
      {
        path: "pod/findings",
        name: "Pod Findings",
        ownerTeamId: podTeam.id,
      },
      humanRecActor,
    );
    expect(teamDb.accessMode).toBe("restricted");

    const orgOpenDb = await recSvc.createDatabase(
      company.id,
      {
        path: "org/directory",
        name: "Org Directory",
        accessMode: "company_open",
      },
      humanRecActor,
    );

    const lowRecActorA = await resolveRecordServiceActorFromAuthorizationActor(
      db,
      lowActorA,
      company.id,
    );
    const lowRecActorB = await resolveRecordServiceActorFromAuthorizationActor(
      db,
      lowActorB,
      company.id,
    );

    // Low-trust team has only low-trust agents: Low-trust A creates & Low-trust B reads
    const createdRec = await recSvc.createRecord(
      company.id,
      teamDb.id,
      { title: "Suspicious diff in PR #42", properties: {} },
      lowRecActorA,
    );
    const fetchedByB = await recSvc.getRecordByDatabaseRef(company.id, teamDb.id, createdRec.id, lowRecActorB);
    expect(fetchedByB.title).toBe("Suspicious diff in PR #42");

    // Low-trust A is blocked from reading orgOpenDb
    await expect(
      recSvc.getDatabase(company.id, orgOpenDb.id, {}, lowRecActorA),
    ).rejects.toThrow(/Permission denied/i);

    // Granting stdAgentInTeam read access to teamDb allows reads and immediately engages the low-trust write lock
    await recSvc.putPermissions(
      company.id,
      teamDb.id,
      {
        accessMode: "restricted",
        permissions: [
          {
            principalType: "agent",
            principalId: stdAgentInTeam.id,
            canRead: true,
            canCreate: false,
            canUpdate: false,
            canDelete: false,
            canManageSchema: false,
          },
        ],
      },
      humanRecActor,
    );
    const stdRecActor = await resolveRecordServiceActorFromAuthorizationActor(
      db,
      stdTeamActor,
      company.id,
    );
    const fetchedByStd = await recSvc.getRecordByDatabaseRef(company.id, teamDb.id, createdRec.id, stdRecActor);
    expect(fetchedByStd.title).toBe("Suspicious diff in PR #42");
    await expect(
      recSvc.createRecord(
        company.id,
        teamDb.id,
        { title: "Blocked again after standard agent rejoined", properties: {} },
        lowRecActorA,
      ),
    ).rejects.toThrow(/standard-trust agents/i);
  });

  it("returns 404 to non-members (including company admins without breakGlass), leaks zero records in SQL queries, and audits breakGlass", async () => {
    const company = await seedCompany();
    const teamLeadId = await seedHuman(company.id, "operator");
    const outsiderId = await seedHuman(company.id, "operator");
    const companyAdminId = await seedHuman(company.id, "admin");

    const leadActor = boardActor(company.id, teamLeadId, "operator");
    const outsiderActor = boardActor(company.id, outsiderId, "operator");
    const adminActor = boardActor(company.id, companyAdminId, "admin");

    const teamsSvc = teamService(db);
    const secretTeam = await teamsSvc.createTeam(
      company.id,
      { name: "Security Team", defaultResourceVisibility: "team_private" },
      leadActor,
    );

    // 1. Team-private Project
    const projSvc = projectService(db);
    const teamProj = await projSvc.create(company.id, {
      name: "Sec Private Project",
      ownerTeamId: secretTeam.id,
    });
    expect(teamProj.visibility).toBe("private");

    // 2. Team-private Issue inside teamProj
    const [teamIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        projectId: teamProj.id,
        title: "Zero-day disclosure",
        status: "todo",
        visibility: "private",
      })
      .returning();

    // 3. Team-private Channel
    const leadHeadless = headlessActor(company.id, { userId: teamLeadId });
    const outsiderHeadless = headlessActor(company.id, { userId: outsiderId });
    const adminHeadless = headlessActor(company.id, { userId: companyAdminId });
    const teamChannel = await ensureChannel(db, company.id, leadHeadless, {
      path: "sec/incidents",
      ownerTeamId: secretTeam.id,
    });
    expect(teamChannel.visibility).toBe("private");

    // 4. Team-private Record DB
    const recSvc = recordsService(db);
    const leadRecActor = await resolveRecordServiceActorFromAuthorizationActor(db, leadActor, company.id);
    const teamDb = await recSvc.createDatabase(
      company.id,
      { path: "sec/vulns", name: "Vulns", ownerTeamId: secretTeam.id },
      leadRecActor,
    );
    expect(teamDb.accessMode).toBe("restricted");

    // 5. Team-private Standalone Folder & Document
    const foldersSvc = folderService(db);
    const teamFolder = await foldersSvc.create(company.id, {
      kind: "routine",
      name: "Sec Runbooks",
      ownerTeamId: secretTeam.id,
    });
    expect(teamFolder.visibility).toBe("private");

    const docsSvc = documentService(db);
    const teamDoc = await docsSvc.createStandaloneDocument({
      companyId: company.id,
      title: "Incident Playbook",
      body: "Confidential steps",
      ownerTeamId: secretTeam.id,
    });
    expect(teamDoc.visibility).toBe("private");

    // --- Verify Team Lead HAS access to all 5 surfaces ---
    const leadApp = createPhase2App(db, leadActor);
    expect((await request(leadApp).get(`/api/projects/${teamProj.id}`)).status).toBe(200);
    expect((await request(leadApp).get(`/api/companies/${company.id}/record-databases/${teamDb.id}`)).status).toBe(200);
    expect((await request(leadApp).get(`/api/companies/${company.id}/folders/${teamFolder.id}`)).status).toBe(200);
    expect(await canAccessChannel(db, teamChannel, leadHeadless)).toBe(true);
    expect(await docsSvc.getStandaloneDocumentById(company.id, teamDoc.id, leadActor)).not.toBeNull();

    // --- Verify Outsider AND Company Admin (without breakGlass) get 404 / denied on all 5 surfaces ---
    for (const [label, actor, hActor] of [
      ["outsider", outsiderActor, outsiderHeadless],
      ["companyAdmin", adminActor, adminHeadless],
    ] as const) {
      const app = createPhase2App(db, actor);
      expect((await request(app).get(`/api/projects/${teamProj.id}`)).status, `${label} project`).toBe(404);
      expect(
        (await request(app).get(`/api/companies/${company.id}/record-databases/${teamDb.id}`)).status,
        `${label} record DB`,
      ).toBe(404);
      expect(
        (await request(app).get(`/api/companies/${company.id}/folders/${teamFolder.id}`)).status,
        `${label} folder`,
      ).toBe(404);
      expect(await canAccessChannel(db, teamChannel, hActor), `${label} channel`).toBe(false);
      expect(
        (await listChannels(db, company.id, hActor)).map((c) => c.id),
        `${label} channel list`,
      ).not.toContain(teamChannel.id);
      expect(
        await docsSvc.getStandaloneDocumentById(company.id, teamDoc.id, actor),
        `${label} standalone doc`,
      ).toBeNull();
      expect(
        (await docsSvc.listStandaloneDocuments(company.id, actor)).map((d) => d.id),
        `${label} standalone doc list`,
      ).not.toContain(teamDoc.id);

      // Search/activity/attention SQL read pushdown leaks ZERO team-private projects or issues
      const visibleProjIds = (
        await db
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.companyId, company.id), await projectReadSqlCondition(db, actor)))
      ).map((r) => r.id);
      expect(visibleProjIds, `${label} projectReadSqlCondition`).not.toContain(teamProj.id);

      const visibleIssueIds = (
        await db
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.companyId, company.id), await issueReadSqlCondition(db, actor)))
      ).map((r) => r.id);
      expect(visibleIssueIds, `${label} issueReadSqlCondition`).not.toContain(teamIssue!.id);
    }

    // --- Audited ?breakGlass=true ---
    // Non-admin gets 403
    const outsiderApp = createPhase2App(db, outsiderActor);
    expect((await request(outsiderApp).get(`/api/projects/${teamProj.id}?breakGlass=true`)).status).toBe(403);
    expect(
      (await request(outsiderApp).get(`/api/companies/${company.id}/folders/${teamFolder.id}?breakGlass=true`)).status,
    ).toBe(403);

    // Company admin gets 200 AND audited activity log entry
    const adminApp = createPhase2App(db, adminActor);
    expect((await request(adminApp).get(`/api/projects/${teamProj.id}?breakGlass=true`)).status).toBe(200);
    expect(
      (await request(adminApp).get(`/api/companies/${company.id}/record-databases/${teamDb.id}?breakGlass=true`)).status,
    ).toBe(200);
    expect(
      (await request(adminApp).get(`/api/companies/${company.id}/folders/${teamFolder.id}?breakGlass=true`)).status,
    ).toBe(200);
    expect(
      await docsSvc.getStandaloneDocumentById(company.id, teamDoc.id, adminActor, { breakGlass: true }),
    ).not.toBeNull();

    const breakGlassLogs = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.companyId, company.id), eq(activityLog.action, "team.break_glass_read")));
    expect(breakGlassLogs.length).toBeGreaterThanOrEqual(4);

    // --- Team Grants on Channels (policy hook enforced) ---
    const peerTeam = await teamsSvc.createTeam(
      company.id,
      { name: "Peer Team", defaultResourceVisibility: "team_private" },
      leadActor,
    );
    await teamsSvc.addTeamMember(
      company.id,
      peerTeam.id,
      { subjectType: "user", subjectId: outsiderId, role: "member" },
      leadActor,
    );
    await addChannelMember(db, company.id, leadHeadless, {
      channel: teamChannel.path,
      subjectType: "team",
      subjectId: peerTeam.id,
    });
    const members = await listChannelMembers(db, company.id, teamChannel.path, leadHeadless);
    expect(members.some((m) => m.subjectType === "team" && m.subjectId === peerTeam.id)).toBe(true);
    expect(await canAccessChannel(db, teamChannel, outsiderHeadless)).toBe(true);
  });

  it("enforces agent ∩ responsibleUser: non-team human cannot use a team agent to read team-private resources", async () => {
    const company = await seedCompany();
    const teamHumanId = await seedHuman(company.id, "operator");
    const nonTeamHumanId = await seedHuman(company.id, "operator");
    const teamHumanActor = boardActor(company.id, teamHumanId, "operator");

    const teamAgent = await seedAgent(company.id, "TeamBot", {});
    const teamsSvc = teamService(db);
    const engTeam = await teamsSvc.createTeam(
      company.id,
      { name: "Core Eng", defaultResourceVisibility: "team_private" },
      teamHumanActor,
    );
    await teamsSvc.addTeamMember(
      company.id,
      engTeam.id,
      { subjectType: "agent", subjectId: teamAgent.id, role: "member" },
      teamHumanActor,
    );

    const projSvc = projectService(db);
    const teamProj = await projSvc.create(company.id, {
      name: "Eng Private",
      ownerTeamId: engTeam.id,
    });
    const [teamIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        projectId: teamProj.id,
        title: "Eng Secret Spec",
        status: "todo",
        visibility: "private",
      })
      .returning();
    const teamChannel = await ensureChannel(
      db,
      company.id,
      headlessActor(company.id, { userId: teamHumanId }),
      { path: "eng/private", ownerTeamId: engTeam.id },
    );
    const recSvc = recordsService(db);
    const teamDb = await recSvc.createDatabase(
      company.id,
      { path: "eng/secrets-index", name: "Eng Index", ownerTeamId: engTeam.id },
      await resolveRecordServiceActorFromAuthorizationActor(db, teamHumanActor, company.id),
    );
    const teamFolder = await folderService(db).create(company.id, {
      kind: "routine",
      name: "Eng Private Folder",
      ownerTeamId: engTeam.id,
    });
    const teamDoc = await documentService(db).createStandaloneDocument({
      companyId: company.id,
      title: "Eng Private Doc",
      body: "Secret architecture",
      ownerTeamId: engTeam.id,
    });

    const authz = authorizationService(db);
    const confusedDeputyActor = agentActor(company.id, teamAgent.id, {
      onBehalfOfUserId: nonTeamHumanId,
    });
    const authorizedDelegatedActor = agentActor(company.id, teamAgent.id, {
      onBehalfOfUserId: teamHumanId,
    });

    // Non-team human CANNOT use teamAgent on any team-private surface
    expect(
      (await authz.decide({
        actor: confusedDeputyActor,
        action: "project:read",
        resource: { type: "project", companyId: company.id, projectId: teamProj.id },
      })).allowed,
    ).toBe(false);
    expect(
      (await authz.decide({
        actor: confusedDeputyActor,
        action: "issue:read",
        resource: { type: "issue", companyId: company.id, issueId: teamIssue!.id },
      })).allowed,
    ).toBe(false);
    expect(
      await canAccessChannel(
        db,
        teamChannel,
        headlessActor(company.id, { agentId: teamAgent.id, responsibleUserId: nonTeamHumanId }),
      ),
    ).toBe(false);
    const confusedRecActor = await resolveRecordServiceActorFromAuthorizationActor(
      db,
      confusedDeputyActor,
      company.id,
    );
    await expect(
      recSvc.getDatabase(company.id, teamDb.id, {}, confusedRecActor),
    ).rejects.toThrow(/not found/i);
    expect(
      await folderService(db).getById(company.id, teamFolder.id, confusedDeputyActor),
    ).toBeNull();
    expect(
      await documentService(db).getStandaloneDocumentById(company.id, teamDoc.id, confusedDeputyActor),
    ).toBeNull();

    // Read-only responsible user on team-owned restricted DB can read via teamAgent, but CANNOT write/delete/manage_schema
    const readOnlyHumanId = await seedHuman(company.id, "operator");
    await db.insert(recordDatabasePermissions).values({
      companyId: company.id,
      databaseId: teamDb.id,
      principalType: "user",
      principalId: readOnlyHumanId,
      canRead: true,
      canCreate: false,
      canUpdate: false,
      canDelete: false,
      canManageSchema: false,
    });
    const readOnlyDelegatedRecActor = await resolveRecordServiceActorFromAuthorizationActor(
      db,
      agentActor(company.id, teamAgent.id, { onBehalfOfUserId: readOnlyHumanId }),
      company.id,
    );
    const readOnlyDbView = await recSvc.getDatabase(company.id, teamDb.id, {}, readOnlyDelegatedRecActor);
    expect(readOnlyDbView.effectivePermissions?.read).toBe(true);
    expect(readOnlyDbView.effectivePermissions?.create).toBe(false);
    expect(readOnlyDbView.effectivePermissions?.update).toBe(false);
    expect(readOnlyDbView.effectivePermissions?.delete).toBe(false);
    expect(readOnlyDbView.effectivePermissions?.manage_schema).toBe(false);

    // Team human CAN use teamAgent on all team-private surfaces
    expect(
      (await authz.decide({
        actor: authorizedDelegatedActor,
        action: "project:read",
        resource: { type: "project", companyId: company.id, projectId: teamProj.id },
      })).allowed,
    ).toBe(true);
    expect(
      (await authz.decide({
        actor: authorizedDelegatedActor,
        action: "issue:read",
        resource: { type: "issue", companyId: company.id, issueId: teamIssue!.id },
      })).allowed,
    ).toBe(true);
    expect(
      await canAccessChannel(
        db,
        teamChannel,
        headlessActor(company.id, { agentId: teamAgent.id, responsibleUserId: teamHumanId }),
      ),
    ).toBe(true);
    const authorizedRecActor = await resolveRecordServiceActorFromAuthorizationActor(
      db,
      authorizedDelegatedActor,
      company.id,
    );
    expect((await recSvc.getDatabase(company.id, teamDb.id, {}, authorizedRecActor)).id).toBe(
      teamDb.id,
    );
    expect(
      (await folderService(db).getById(company.id, teamFolder.id, authorizedDelegatedActor))?.id,
    ).toBe(teamFolder.id);
    expect(
      (await documentService(db).getStandaloneDocumentById(company.id, teamDoc.id, authorizedDelegatedActor))?.id,
    ).toBe(teamDoc.id);
  });

  it("inherits team defaultResourceVisibility via REST POST /projects, blocks non-manager ownerTeamId PATCH, and gates private folder writes", async () => {
    const company = await seedCompany();
    const leadId = await seedHuman(company.id, "admin");
    const readerId = await seedHuman(company.id, "operator");
    const outsiderId = await seedHuman(company.id, "operator");
    const leadActor = boardActor(company.id, leadId, "admin");
    const readerActor = boardActor(company.id, readerId, "operator");
    const outsiderActor = boardActor(company.id, outsiderId, "operator");

    const teamsSvc = teamService(db);
    const privTeam = await teamsSvc.createTeam(
      company.id,
      { name: "Private Eng", defaultResourceVisibility: "team_private" },
      leadActor,
    );
    await teamsSvc.addTeamMember(
      company.id,
      privTeam.id,
      { subjectType: "user", subjectId: readerId, role: "member" },
      leadActor,
    );

    const leadApp = createPhase2App(db, leadActor);
    const readerApp = createPhase2App(db, readerActor);
    const outsiderApp = createPhase2App(db, outsiderActor);

    // POST /projects omitting visibility inherits 'private' from team's defaultResourceVisibility
    const createdProjRes = await request(leadApp)
      .post(`/api/companies/${company.id}/projects`)
      .send({ name: "Auto Private Project", ownerTeamId: privTeam.id });
    expect(createdProjRes.status).toBe(201);
    expect(createdProjRes.body.visibility).toBe("private");
    expect(createdProjRes.body.ownerTeamId).toBe(privTeam.id);

    // Non-manager reader cannot reassign/clear ownerTeamId via PATCH
    const hijackRes = await request(readerApp)
      .patch(`/api/projects/${createdProjRes.body.id}`)
      .send({ ownerTeamId: null });
    expect(hijackRes.status).toBe(403);

    // Private team folder writes (delete, move, moveItem) are blocked for outsiders
    const teamFolder = await folderService(db).create(company.id, {
      kind: "routine",
      name: "Locked Team Folder",
      ownerTeamId: privTeam.id,
    });
    const deleteRes = await request(outsiderApp).delete(
      `/api/companies/${company.id}/folders/${teamFolder.id}`,
    );
    expect([403, 404]).toContain(deleteRes.status);
    const moveRes = await request(outsiderApp)
      .post(`/api/companies/${company.id}/folders/${teamFolder.id}/move`)
      .send({ parentId: null, position: 0 });
    expect([403, 404]).toContain(moveRes.status);
  });

  it("supports team-shared private tasks, auto-grant on creation, cross-team handoff auto-unassign, channel/project/DB write locks, and archival (T1-T5, TS5-TS10)", async () => {
    const company = await seedCompany();
    const adminId = await seedHuman(company.id, "admin");
    const bridgeHumanId = await seedHuman(company.id, "operator");
    const adminActor = boardActor(company.id, adminId, "admin");
    const teamsSvc = teamService(db);
    const issuesSvc = issueService(db);
    const authz = authorizationService(db);
    const recSvc = recordsService(db);

    const prScanner = await seedAgent(company.id, "PR Scanner", {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
    });
    const prReviewer = await seedAgent(company.id, "PR Reviewer", {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
    });
    const otherLowBot = await seedAgent(company.id, "Other Low Bot", {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
    });
    const devBot = await seedAgent(company.id, "Dev Bot", {});

    // Create low-trust team PR Triage (zero projects yet!), separate low-trust Team B, and standard team Engineering
    const prTriage = await teamsSvc.createTeam(
      company.id,
      { name: "PR Triage", defaultResourceVisibility: "team_private" },
      adminActor,
    );
    const otherLowTeam = await teamsSvc.createTeam(
      company.id,
      { name: "Other Low Team", defaultResourceVisibility: "team_private" },
      adminActor,
    );
    const engTeam = await teamsSvc.createTeam(
      company.id,
      { name: "Engineering", defaultResourceVisibility: "team_private" },
      adminActor,
    );

    await teamsSvc.addTeamMember(company.id, prTriage.id, { subjectType: "user", subjectId: bridgeHumanId, role: "member" }, adminActor);
    await teamsSvc.addTeamMember(company.id, prTriage.id, { subjectType: "agent", subjectId: prScanner.id, role: "member" }, adminActor);
    await teamsSvc.addTeamMember(company.id, prTriage.id, { subjectType: "agent", subjectId: prReviewer.id, role: "member" }, adminActor);
    await teamsSvc.addTeamMember(company.id, otherLowTeam.id, { subjectType: "agent", subjectId: otherLowBot.id, role: "member" }, adminActor);
    await teamsSvc.addTeamMember(company.id, engTeam.id, { subjectType: "user", subjectId: bridgeHumanId, role: "member" }, adminActor);
    await teamsSvc.addTeamMember(company.id, engTeam.id, { subjectType: "agent", subjectId: devBot.id, role: "member" }, adminActor);

    const adminApp = createPhase2App(db, adminActor);

    // T2: Private project-less task shared directly to PR Triage -> both low-trust teammates gain boundary + read/write on task + private subtask
    const sharedPrivateTask = await issuesSvc.create(company.id, {
      title: "Triage external PR #42",
      visibility: "private",
      createdByUserId: adminId,
      responsibleUserId: adminId,
      assigneeAgentId: prReviewer.id,
      status: "in_progress",
    });
    const privateSubtask = await issuesSvc.create(company.id, {
      title: "Check diff chunk 1",
      visibility: "private",
      parentId: sharedPrivateTask.id,
      createdByUserId: adminId,
      responsibleUserId: adminId,
      assigneeAgentId: prScanner.id,
      status: "in_progress",
    });

    const shareToLowTeamRes = await request(adminApp)
      .post(`/api/issues/${sharedPrivateTask.id}/access-grants`)
      .send({ subjectType: "team", subjectId: prTriage.id });
    expect(shareToLowTeamRes.status).toBe(201);

    const scannerBoundary = await loadTeamDerivedLowTrustBoundary(db, {
      companyId: company.id,
      agentId: prScanner.id,
    });
    expect(scannerBoundary?.issueIds).toContain(sharedPrivateTask.id);

    const scannerActor = agentActor(company.id, prScanner.id, { onBehalfOfUserId: bridgeHumanId });
    const readParentDecision = await authz.decide({
      actor: scannerActor,
      action: "issue:read",
      resource: { type: "issue", companyId: company.id, issueId: sharedPrivateTask.id },
    });
    expect(readParentDecision.allowed).toBe(true);

    const readSubtaskDecision = await authz.decide({
      actor: scannerActor,
      action: "issue:read",
      resource: { type: "issue", companyId: company.id, issueId: privateSubtask.id },
    });
    expect(readSubtaskDecision.allowed).toBe(true);

    // TS10: Separate low-trust team has zero access to PR Triage's task
    const otherLowActor = agentActor(company.id, otherLowBot.id, { onBehalfOfUserId: adminId });
    const otherReadDecision = await authz.decide({
      actor: otherLowActor,
      action: "issue:read",
      resource: { type: "issue", companyId: company.id, issueId: sharedPrivateTask.id },
    });
    expect(otherReadDecision.allowed).toBe(false);

    // T3: Low-trust teammate creates a private task in an open project -> auto-granted to PR Triage
    const openProject = await projectService(db).create(company.id, {
      name: "Open Repo",
      visibility: "open",
    });
    const autoGrantedTask = await issuesSvc.create(company.id, {
      title: "PR finding in open repo",
      visibility: "private",
      projectId: openProject.id,
      createdByAgentId: prReviewer.id,
      responsibleUserId: bridgeHumanId,
      assigneeAgentId: prReviewer.id,
    });
    const autoGrants = await db
      .select()
      .from(issueAccessGrants)
      .where(
        and(
          eq(issueAccessGrants.issueId, autoGrantedTask.id),
          eq(issueAccessGrants.subjectType, "team"),
          eq(issueAccessGrants.subjectId, prTriage.id),
        ),
      );
    expect(autoGrants).toHaveLength(1);
    expect(autoGrants[0]!.source).toBe("team");

    // T4 & TS5: Sharing PR Triage's private task with Engineering (standard team) auto-unassigns both parent & descendant low-trust assignees
    const shareToEngRes = await request(adminApp)
      .post(`/api/issues/${sharedPrivateTask.id}/access-grants`)
      .send({ subjectType: "team", subjectId: engTeam.id });
    expect(shareToEngRes.status).toBe(201);

    const [parentAfterShare] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status })
      .from(issues)
      .where(eq(issues.id, sharedPrivateTask.id));
    const [childAfterShare] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status })
      .from(issues)
      .where(eq(issues.id, privateSubtask.id));
    expect(parentAfterShare?.assigneeAgentId).toBeNull();
    expect(parentAfterShare?.status).toBe("todo");
    expect(childAfterShare?.assigneeAgentId).toBeNull();
    expect(childAfterShare?.status).toBe("todo");

    // Subsequent low-trust writes and TS9 subtask creation under shared parent are blocked
    await expect(
      assertLowTrustTaskWriteAllowed(db, company.id, sharedPrivateTask, scannerActor),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertLowTrustTaskCreationAllowed(
        db,
        company.id,
        { parentId: sharedPrivateTask.id },
        scannerActor,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // PR Triage's OTHER task remains 100% writable!
    await expect(
      assertLowTrustTaskWriteAllowed(db, company.id, autoGrantedTask, scannerActor),
    ).resolves.toBeUndefined();

    // TS6: Adding Engineering to a private project or private channel auto-unassigns low-trust assignees
    const privProject = await projectService(db).create(company.id, {
      name: "Triage Project",
      visibility: "private",
      ownerTeamId: prTriage.id,
    });
    const projIssue = await issuesSvc.create(company.id, {
      title: "Project triage task",
      visibility: "private",
      projectId: privProject.id,
      createdByUserId: adminId,
      responsibleUserId: adminId,
      assigneeAgentId: prReviewer.id,
      status: "in_progress",
    });
    const shareProjRes = await request(adminApp)
      .post(`/api/projects/${privProject.id}/access-members`)
      .send({ subjectType: "team", subjectId: engTeam.id });
    expect(shareProjRes.status).toBe(201);
    const [projIssueAfter] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, projIssue.id));
    expect(projIssueAfter?.assigneeAgentId).toBeNull();

    // PATCH /projects/:id changing ownerTeamId to Engineering also auto-unassigns
    const privProject2 = await projectService(db).create(company.id, {
      name: "Triage Project 2",
      visibility: "private",
      ownerTeamId: prTriage.id,
    });
    const projIssue2 = await issuesSvc.create(company.id, {
      title: "Project 2 triage task",
      visibility: "private",
      projectId: privProject2.id,
      createdByUserId: adminId,
      responsibleUserId: adminId,
      assigneeAgentId: prReviewer.id,
    });
    const patchProjRes = await request(adminApp)
      .patch(`/api/projects/${privProject2.id}`)
      .send({ ownerTeamId: engTeam.id });
    expect(patchProjRes.status).toBe(200);
    const [projIssue2After] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, projIssue2.id));
    expect(projIssue2After?.assigneeAgentId).toBeNull();

    // Private channel member add with Engineering auto-unassigns low-trust assignee
    const privChannel = await ensureChannel(
      db,
      company.id,
      headlessActor(company.id, { userId: adminId }),
      { path: "triage/private", visibility: "private", ownerTeamId: prTriage.id },
    );
    const chanIssue = await issuesSvc.create(company.id, {
      title: "Channel triage task",
      visibility: "private",
      channelId: privChannel.id,
      createdByUserId: adminId,
      responsibleUserId: adminId,
      assigneeAgentId: prReviewer.id,
    });
    await addChannelMember(
      db,
      company.id,
      headlessActor(company.id, { userId: adminId }),
      { channel: privChannel.id, subjectType: "team", subjectId: engTeam.id },
    );
    const [chanIssueAfter] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, chanIssue.id));
    expect(chanIssueAfter?.assigneeAgentId).toBeNull();

    // TS7: Restricted DB shared with Engineering immediately blocks low-trust writes
    const adminRecActor = await resolveRecordServiceActorFromAuthorizationActor(db, adminActor, company.id);
    const intakeDb = await recSvc.createDatabase(
      company.id,
      {
        path: "pr/findings",
        name: "PR Findings",
        accessMode: "restricted",
        ownerTeamId: prTriage.id,
        columns: [{ key: "summary", name: "Summary", kind: "text" }],
      },
      adminRecActor,
    );
    const scannerRecActor = await resolveRecordServiceActorFromAuthorizationActor(
      db,
      scannerActor,
      company.id,
    );
    // Low-trust team member can write before Engineering is granted read
    const createdRec = await recSvc.upsertRecord(
      company.id,
      intakeDb.id,
      { title: "Finding 1", properties: { summary: "ok" } },
      scannerRecActor,
    );
    expect(createdRec.record.id).toBeTruthy();

    // Share DB with Engineering -> low-trust write now blocked with 403
    await recSvc.putPermissions(
      company.id,
      intakeDb.id,
      {
        accessMode: "restricted",
        permissions: [
          {
            principalType: "team",
            principalId: engTeam.id,
            canRead: true,
            canCreate: false,
            canUpdate: false,
            canDelete: false,
            canManageSchema: false,
          },
        ],
      },
      adminRecActor,
    );
    await expect(
      recSvc.upsertRecord(
        company.id,
        intakeDb.id,
        { title: "Finding 2", properties: { summary: "blocked" } },
        scannerRecActor,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // TS2 auto-unassign half: upgrading a standalone low-trust agent with a direct grant on a peer's task auto-unassigns the peer
    const soloLowBot = await seedAgent(company.id, "Solo Low Bot", {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
    });
    const sharedSoloTask = await issuesSvc.create(company.id, {
      title: "Peer low-trust task",
      visibility: "private",
      createdByUserId: adminId,
      responsibleUserId: adminId,
      assigneeAgentId: prReviewer.id,
    });
    await db.insert(issueAccessGrants).values({
      issueId: sharedSoloTask.id,
      subjectType: "agent",
      subjectId: soloLowBot.id,
      source: "explicit",
      grantedByUserId: adminId,
    });
    await agentService(db).updatePermissions(soloLowBot.id, {
      canCreateAgents: false,
      trustPreset: "standard",
    });
    const [soloTaskAfter] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, sharedSoloTask.id));
    expect(soloTaskAfter?.assigneeAgentId).toBeNull();

    // T5: Archiving PR Triage immediately clears team-derived boundary (fail-closed)
    await teamsSvc.archiveTeam(company.id, prTriage.id, adminActor);
    const boundaryAfterArchive = await loadTeamDerivedLowTrustBoundary(db, {
      companyId: company.id,
      agentId: prScanner.id,
    });
    expect(boundaryAfterArchive).toBeNull();
  });
});
