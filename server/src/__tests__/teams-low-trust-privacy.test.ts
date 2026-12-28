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
  createDb,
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
  type AuthorizationActor,
} from "../services/authorization.js";
import { authorizationReadScope } from "../services/authorization-read-scope.js";
import { agentService } from "../services/agents.js";
import { addChannelMember } from "../services/headless-channel-admin.js";
import { ensureChannel } from "../services/headless-channel-write-helpers.js";
import { type HeadlessActorContext } from "../services/headless-common.js";
import { issueService } from "../services/issues.js";
import {
  assertLowTrustTaskCreationAllowed,
  assertLowTrustTaskWriteAllowed,
} from "../services/low-trust-privacy.js";
import { issueWithinResolvedLowTrustBoundary } from "../services/low-trust-runtime-containment.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { projectService } from "../services/projects.js";
import { recordsService } from "../services/records.js";
import { resolveRecordServiceActorFromAuthorizationActor } from "../services/records/common.js";
import { teamService } from "../services/teams.js";
import { loadTeamDerivedLowTrustBoundary } from "../services/trust-preset-resolver.js";
import { issueRoutes } from "../routes/issues.js";
import { projectRoutes } from "../routes/projects.js";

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

function createTeamsPrivacyApp(db: Db, actor: AuthorizationActor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as typeof req.actor;
    next();
  });
  app.use(authorizationReadScope);
  app.use("/api", projectRoutes(db));
  app.use("/api", issueRoutes(db, {} as never));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({
      error: err.message ?? "Internal server error",
      ...(err.details ? { details: err.details } : {}),
    });
  });
  return app;
}

describeEmbeddedPostgres("teams x low-trust privacy", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-teams-low-trust-privacy-");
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
        name: `TeamPriv Co ${randomUUID().slice(0, 6)}`,
        issuePrefix: `TP${randomUUID().slice(0, 4).toUpperCase()}`,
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

  it("supports team-shared private tasks, private subtask list/run parity, auto-grant on creation, cross-team handoff auto-unassign, channel/project/DB write locks, and archival (T1-T5, TS5-TS10)", async () => {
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

    const adminApp = createTeamsPrivacyApp(db, adminActor);

    // T2: Private project-less task shared directly to PR Triage -> both low-trust teammates gain boundary + read/write/list/run on task + private subtask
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

    // Regression: private subtask without its own team grant is included in list filtering and run boundary containment
    const listedForScanner = await issuesSvc.list(company.id, {
      readCondition: await issueReadSqlCondition(db, scannerActor),
      lowTrustBoundary: { ...scannerBoundary!, companyId: company.id },
    });
    expect(listedForScanner.map((row) => row.id)).toEqual(
      expect.arrayContaining([sharedPrivateTask.id, privateSubtask.id]),
    );
    expect(
      await issueWithinResolvedLowTrustBoundary({
        db,
        boundary: { ...scannerBoundary!, companyId: company.id },
        issue: { companyId: company.id, id: privateSubtask.id, projectId: null },
      }),
    ).toBe(true);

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

    // Regression: opening a private project only unassigns open-visibility tasks, preserving private tasks' low-trust assignees
    const privProject3 = await projectService(db).create(company.id, {
      name: "Triage Project 3",
      visibility: "private",
      ownerTeamId: prTriage.id,
    });
    const openVisTaskInPrivProj = await issuesSvc.create(company.id, {
      title: "Project-inherited open task",
      visibility: "private",
      projectId: privProject3.id,
      createdByUserId: adminId,
      responsibleUserId: adminId,
      assigneeAgentId: prReviewer.id,
      status: "in_progress",
    });
    // Simulate a task whose own visibility is open (protected only by the private project container)
    await db
      .update(issues)
      .set({ visibility: "open", privacyRootIssueId: null })
      .where(eq(issues.id, openVisTaskInPrivProj.id));
    const privateVisTaskInPrivProj = await issuesSvc.create(company.id, {
      title: "Explicitly private task",
      visibility: "private",
      projectId: privProject3.id,
      createdByUserId: adminId,
      responsibleUserId: adminId,
      assigneeAgentId: prScanner.id,
      status: "in_progress",
    });
    const openProjRes = await request(adminApp)
      .patch(`/api/projects/${privProject3.id}`)
      .send({ visibility: "open" });
    expect(openProjRes.status).toBe(200);
    const [openVisAfter] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, openVisTaskInPrivProj.id));
    const [privateVisAfter] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, privateVisTaskInPrivProj.id));
    expect(openVisAfter?.assigneeAgentId).toBeNull();
    expect(privateVisAfter?.assigneeAgentId).toBe(prScanner.id);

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
    const createdRec = await recSvc.upsertRecord(
      company.id,
      intakeDb.id,
      { title: "Finding 1", properties: { summary: "ok" } },
      scannerRecActor,
    );
    expect(createdRec.record.id).toBeTruthy();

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
