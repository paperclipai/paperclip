import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  instanceUserRoles,
  recordDatabasePermissions,
  recordDatabases,
  teamMembers,
  teams,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { recordRoutes } from "../routes/records.js";
import {
  evaluateEffectivePermissions,
  isOrphanedRestrictedDatabase,
  type EvaluableRecordDatabasePermission,
  type RecordServiceActor,
} from "../services/records/common.js";
import {
  fullManageGrant,
  isOwnerlessRestrictedDatabase,
  reconcileRestrictedManagerInvariant,
} from "../services/records/agent-database-ownership.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

describe("orphaned restricted database recovery & manager invariant helpers", () => {
  const companyOwner: RecordServiceActor = {
    actorType: "user",
    actorId: "owner-1",
    userId: "owner-1",
    agentId: null,
    membershipRole: "owner",
    isInstanceAdmin: false,
    isLocalImplicit: false,
    actorTeamIds: [],
  };

  const companyMember: RecordServiceActor = {
    actorType: "user",
    actorId: "member-1",
    userId: "member-1",
    agentId: null,
    membershipRole: "member",
    isInstanceAdmin: false,
    isLocalImplicit: false,
    actorTeamIds: [],
  };

  const orphanedDb = {
    accessMode: "restricted" as const,
    createdByUserId: null,
    ownerTeamId: null,
  };

  const roleEditGrants: EvaluableRecordDatabasePermission[] = [
    {
      principalType: "role",
      principalId: "user",
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: false,
    },
  ];

  const agentOnlyGrants: EvaluableRecordDatabasePermission[] = [
    {
      principalType: "agent",
      principalId: "agent-1",
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: false,
    },
  ];

  it("grants manage_schema to a company owner with read visibility on an orphaned private DB, but not to members, invisible owners, or namespaces", () => {
    expect(isOwnerlessRestrictedDatabase(orphanedDb)).toBe(true);
    expect(isOrphanedRestrictedDatabase(orphanedDb, roleEditGrants)).toBe(true);

    expect(evaluateEffectivePermissions(companyOwner, orphanedDb, roleEditGrants)).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    });

    // Disabled when allowOrphanRecovery is false (e.g. folders/namespaces or self-lockout checks)
    expect(
      evaluateEffectivePermissions(companyOwner, orphanedDb, roleEditGrants, {
        allowOrphanRecovery: false,
      }),
    ).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: false,
    });

    // Non-owner member with read visibility does NOT get manage_schema
    expect(evaluateEffectivePermissions(companyMember, orphanedDb, roleEditGrants)).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: false,
    });

    // Company owner WITHOUT read visibility stays denied (no break-glass)
    expect(evaluateEffectivePermissions(companyOwner, orphanedDb, agentOnlyGrants)).toEqual({
      read: false,
      create: false,
      update: false,
      delete: false,
      manage_schema: false,
    });

    // Non-orphaned DB (already has a manager grant) does NOT elevate company owner
    const nonOrphanedGrants: EvaluableRecordDatabasePermission[] = [
      ...roleEditGrants,
      {
        principalType: "agent",
        principalId: "agent-1",
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: true,
      },
    ];
    expect(isOrphanedRestrictedDatabase(orphanedDb, nonOrphanedGrants)).toBe(false);
    expect(evaluateEffectivePermissions(companyOwner, orphanedDb, nonOrphanedGrants)).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: false,
    });
  });

  it("reconcileRestrictedManagerInvariant auto-retains on open->restricted and orphan recovery, and rejects stripping the last manager", () => {
    const localImplicitActor: RecordServiceActor = {
      actorType: "user",
      actorId: "local-board",
      userId: "local-board",
      agentId: null,
      membershipRole: "owner",
      isInstanceAdmin: true,
      isLocalImplicit: true,
      actorTeamIds: [],
    };

    const grants: Parameters<typeof reconcileRestrictedManagerInvariant>[0]["grantsToInsert"] = [];
    const seen = new Set<string>();
    reconcileRestrictedManagerInvariant({
      database: { accessMode: "company_open", createdByUserId: null, ownerTeamId: null },
      nextAccessMode: "restricted",
      actor: localImplicitActor,
      grantsToInsert: grants,
      seenPrincipals: seen,
      wasOrphanedRestricted: false,
    });
    expect(grants).toEqual([fullManageGrant("user", "local-board")]);

    expect(() =>
      reconcileRestrictedManagerInvariant({
        database: { accessMode: "restricted", createdByUserId: null, ownerTeamId: null },
        nextAccessMode: "restricted",
        actor: companyOwner,
        grantsToInsert: [
          {
            principalType: "role",
            principalId: "user",
            canRead: true,
            canCreate: false,
            canUpdate: false,
            canDelete: false,
            canManageSchema: false,
          },
        ],
        seenPrincipals: new Set(["role:user"]),
        wasOrphanedRestricted: false,
      }),
    ).toThrow(/manage access/i);
  });
});

describeEmbeddedPostgres("private DB ownership, recovery, PATCH/PUT invariants, and migration 0610 integration", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  let companyId!: string;
  let ownerInTeamId!: string;
  let ownerOutsideId!: string;
  let instanceAdminOutsideId!: string;
  let memberOutsideId!: string;
  let viewerUserId!: string;
  let departedUserId!: string;
  let privateTeamId!: string;
  let agentId!: string;
  let agentToken!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-records-ownership-");
    db = createDb(tempDb.connectionString, { maxConnections: 10 });
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    ownerInTeamId = `user-owner-in-${randomUUID()}`;
    ownerOutsideId = `user-owner-out-${randomUUID()}`;
    instanceAdminOutsideId = `user-admin-out-${randomUUID()}`;
    memberOutsideId = `user-member-out-${randomUUID()}`;
    viewerUserId = `user-viewer-${randomUUID()}`;
    departedUserId = `user-departed-${randomUUID()}`;
    const issuePrefix = `P${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`;

    const [company] = await db
      .insert(companies)
      .values({ name: `Ownership Records Co ${issuePrefix}`, issuePrefix })
      .returning();
    companyId = company!.id;

    const now = new Date();
    await db.insert(authUsers).values(
      [
        ownerInTeamId,
        ownerOutsideId,
        instanceAdminOutsideId,
        memberOutsideId,
        viewerUserId,
        departedUserId,
      ].map((id) => ({
        id,
        name: id,
        email: `${id}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })),
    );

    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerInTeamId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "user", principalId: ownerOutsideId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "user", principalId: instanceAdminOutsideId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "user", principalId: memberOutsideId, membershipRole: "member", status: "active" },
      { companyId, principalType: "user", principalId: viewerUserId, membershipRole: "viewer", status: "active" },
      { companyId, principalType: "user", principalId: departedUserId, membershipRole: "owner", status: "suspended" },
    ]);

    await db.insert(instanceUserRoles).values({
      userId: instanceAdminOutsideId,
      role: "instance_admin",
    });

    const [team] = await db
      .insert(teams)
      .values({
        companyId,
        name: "Private Team",
        slug: `priv-${randomUUID().slice(0, 8)}`,
        defaultResourceVisibility: "team_private",
        createdByUserId: ownerInTeamId,
      })
      .returning();
    privateTeamId = team!.id;

    await db.insert(teamMembers).values({
      companyId,
      teamId: privateTeamId,
      subjectType: "user",
      subjectId: ownerInTeamId,
      role: "lead",
    });

    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "support-agent",
        role: "general",
        adapterType: "process",
        status: "idle",
      })
      .returning();
    agentId = agent!.id;
    agentToken = `pck_sup_${randomUUID()}`;

    await db.insert(agentApiKeys).values({
      companyId,
      agentId,
      name: "support-key",
      keyHash: sha256(agentToken),
      responsibleUserId: ownerInTeamId,
    });
  });

  function createTestApp(mode: "authenticated" | "local_trusted" = "authenticated") {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: mode,
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use("/api", recordRoutes(db));
    app.use(errorHandler);
    return app;
  }

  it("sets createdByUserId to the responsible user and grants creating agent Can manage on agent-created restricted databases", async () => {
    const app = createTestApp();

    const createdRes = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({
        path: "support/agent-private",
        name: "Agent Private DB",
        accessMode: "restricted",
      })
      .expect(201);

    expect(createdRes.body.createdByUserId).toBe(ownerInTeamId);
    expect(createdRes.body.createdByAgentId).toBe(agentId);
    expect(createdRes.body.effectivePermissions).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    });
    expect(
      createdRes.body.permissions.some(
        (p: { principalType: string; principalId: string; canManageSchema: boolean }) =>
          p.principalType === "agent" && p.principalId === agentId && p.canManageSchema === true,
      ),
    ).toBe(true);

    // Responsible human automatically has Owner / manage_schema access
    const ownerGet = await request(app)
      .get(`/api/companies/${companyId}/record-databases/${createdRes.body.id}`)
      .set("x-test-user-id", ownerInTeamId)
      .expect(200);
    expect(ownerGet.body.effectivePermissions.manage_schema).toBe(true);

    // Outsider company owner and instance admin remain denied (no break-glass)
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${createdRes.body.id}`)
      .set("x-test-user-id", ownerOutsideId)
      .expect(403);
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${createdRes.body.id}`)
      .set("x-test-user-id", instanceAdminOutsideId)
      .expect(403);
  });

  it("preserves responsible human access on team-owned agent-created restricted databases after an agent permission PUT", async () => {
    const app = createTestApp();

    // Add agentId as team lead (whose responsible user ownerInTeamId is in privateTeamId)
    await db.insert(teamMembers).values({
      companyId,
      teamId: privateTeamId,
      subjectType: "agent",
      subjectId: agentId,
      role: "lead",
    });

    const createdRes = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({
        path: "team/agent-private",
        name: "Team Agent Private DB",
        accessMode: "restricted",
        ownerTeamId: privateTeamId,
      })
      .expect(201);

    // Team-owned DB keeps createdByUserId null and gives responsible user an explicit full-manage grant
    expect(createdRes.body.ownerTeamId).toBe(privateTeamId);
    expect(createdRes.body.createdByUserId).toBeNull();

    // Agent replaces permissions without listing the responsible human
    const putRes = await request(app)
      .put(`/api/companies/${companyId}/record-databases/${createdRes.body.id}/permissions`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({
        accessMode: "restricted",
        permissions: [
          {
            principalType: "agent",
            principalId: agentId,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: true,
          },
        ],
      })
      .expect(200);

    expect(
      putRes.body.permissions.some(
        (p: { principalType: string; principalId: string; canManageSchema: boolean }) =>
          p.principalType === "user" && p.principalId === ownerInTeamId && p.canManageSchema === true,
      ),
    ).toBe(true);

    // Even if the responsible human leaves the team, their explicit grant keeps full manage access
    await db
      .delete(teamMembers)
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          eq(teamMembers.teamId, privateTeamId),
          eq(teamMembers.subjectType, "user"),
          eq(teamMembers.subjectId, ownerInTeamId),
        ),
      );

    const humanGet = await request(app)
      .get(`/api/companies/${companyId}/record-databases/${createdRes.body.id}`)
      .set("x-test-user-id", ownerInTeamId)
      .expect(200);
    expect(humanGet.body.effectivePermissions.manage_schema).toBe(true);
  });

  it("allows restricting an ownerless open DB via PUT (owner with role:user and local-trusted with []) and PATCH, while blocking self-lockout", async () => {
    const app = createTestApp();

    // 1. Company owner restricts an agent-created open DB with a role:user read/edit grant
    const openDb1 = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ path: "ops/restrict-via-put-role", name: "Restrict Via PUT Role" })
      .expect(201);
    expect(openDb1.body.createdByUserId).toBeNull();

    const restrictWithRole = await request(app)
      .put(`/api/companies/${companyId}/record-databases/${openDb1.body.id}/permissions`)
      .set("x-test-user-id", ownerInTeamId)
      .send({
        accessMode: "restricted",
        permissions: [
          {
            principalType: "role",
            principalId: "user",
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: false,
          },
        ],
      })
      .expect(200);
    expect(
      restrictWithRole.body.permissions.some(
        (p: { principalType: string; principalId: string; canManageSchema: boolean }) =>
          p.principalType === "user" && p.principalId === ownerInTeamId && p.canManageSchema === true,
      ),
    ).toBe(true);

    // Downgrading the last manager on the now-restricted ownerless DB must fail with 400
    const badPut = await request(app)
      .put(`/api/companies/${companyId}/record-databases/${openDb1.body.id}/permissions`)
      .set("x-test-user-id", ownerInTeamId)
      .send({
        accessMode: "restricted",
        permissions: [
          {
            principalType: "user",
            principalId: ownerInTeamId,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: false,
          },
        ],
      })
      .expect(400);
    expect(badPut.body.error).toContain("manage access");

    // 2. Local-trusted user restricting an ownerless open DB with an empty grant list succeeds and keeps a real manager
    const localApp = createTestApp("local_trusted");
    const openDb2 = await request(localApp)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ path: "ops/restrict-via-local", name: "Restrict Via Local" })
      .expect(201);

    const localRestrict = await request(localApp)
      .put(`/api/companies/${companyId}/record-databases/${openDb2.body.id}/permissions`)
      .send({
        accessMode: "restricted",
        permissions: [],
      })
      .expect(200);
    expect(
      localRestrict.body.permissions.some(
        (p: { principalType: string; canManageSchema: boolean }) =>
          p.principalType === "user" && p.canManageSchema === true,
      ),
    ).toBe(true);

    // 3. PATCHing an ownerless open DB to restricted auto-grants the acting user Can manage
    const openDb3 = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ path: "ops/restrict-via-patch", name: "Restrict Via PATCH" })
      .expect(201);

    const patchedRes = await request(app)
      .patch(`/api/companies/${companyId}/record-databases/${openDb3.body.id}`)
      .set("x-test-user-id", memberOutsideId)
      .send({ accessMode: "restricted" })
      .expect(200);
    expect(patchedRes.body.accessMode).toBe("restricted");
    expect(patchedRes.body.effectivePermissions.manage_schema).toBe(true);
    expect(
      patchedRes.body.permissions.some(
        (p: { principalType: string; principalId: string; canManageSchema: boolean }) =>
          p.principalType === "user" && p.principalId === memberOutsideId && p.canManageSchema === true,
      ),
    ).toBe(true);

    // 4. Clearing ownerTeamId on an already-restricted team-owned DB with zero explicit managers must fail with 400
    const [teamOnlyDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "ops/team-only-restricted",
        name: "Team Only Restricted",
        accessMode: "restricted",
        ownerTeamId: privateTeamId,
        createdByUserId: null,
      })
      .returning();

    const clearTeamRes = await request(app)
      .patch(`/api/companies/${companyId}/record-databases/${teamOnlyDb!.id}`)
      .set("x-test-user-id", ownerInTeamId)
      .send({ ownerTeamId: null })
      .expect(400);
    expect(clearTeamRes.body.error).toContain("manage access");
  });

  it("allows a company owner with read visibility to recover an orphaned restricted database while denying owners without grants", async () => {
    const app = createTestApp();

    const [orphanedVisibleDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "support/plain-requests-orphan",
        name: "Plain Requests Orphan",
        accessMode: "restricted",
        createdByUserId: null,
        createdByAgentId: agentId,
      })
      .returning();

    await db.insert(recordDatabasePermissions).values([
      {
        companyId,
        databaseId: orphanedVisibleDb!.id,
        principalType: "agent",
        principalId: agentId,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: false,
      },
      {
        companyId,
        databaseId: orphanedVisibleDb!.id,
        principalType: "role",
        principalId: "user",
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: false,
      },
    ]);

    const [orphanedHiddenDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "support/hidden-orphan",
        name: "Hidden Orphan",
        accessMode: "restricted",
        createdByUserId: null,
        createdByAgentId: agentId,
      })
      .returning();

    await db.insert(recordDatabasePermissions).values({
      companyId,
      databaseId: orphanedHiddenDb!.id,
      principalType: "agent",
      principalId: agentId,
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: false,
    });

    const permRes = await request(app)
      .get(`/api/companies/${companyId}/record-databases/${orphanedVisibleDb!.id}/permissions`)
      .set("x-test-user-id", ownerInTeamId)
      .expect(200);
    expect(permRes.body.effectivePermissions.manage_schema).toBe(true);

    const memberPermRes = await request(app)
      .get(`/api/companies/${companyId}/record-databases/${orphanedVisibleDb!.id}/permissions`)
      .set("x-test-user-id", memberOutsideId)
      .expect(200);
    expect(memberPermRes.body.effectivePermissions.manage_schema).toBe(false);

    // Metadata-only PATCHes (rename, archive, unarchive) by a recovering company owner
    // must succeed even while the database is still orphaned with zero persisted managers.
    const renameOrphanRes = await request(app)
      .patch(`/api/companies/${companyId}/record-databases/${orphanedVisibleDb!.id}`)
      .set("x-test-user-id", ownerInTeamId)
      .send({ name: "Plain Requests Renamed" })
      .expect(200);
    expect(renameOrphanRes.body.name).toBe("Plain Requests Renamed");

    const archiveOrphanRes = await request(app)
      .patch(`/api/companies/${companyId}/record-databases/${orphanedVisibleDb!.id}`)
      .set("x-test-user-id", ownerInTeamId)
      .send({ archived: true })
      .expect(200);
    expect(archiveOrphanRes.body.archivedAt).toBeTruthy();

    await request(app)
      .patch(`/api/companies/${companyId}/record-databases/${orphanedVisibleDb!.id}`)
      .set("x-test-user-id", ownerInTeamId)
      .send({ archived: false })
      .expect(200);

    const recoverRes = await request(app)
      .put(`/api/companies/${companyId}/record-databases/${orphanedVisibleDb!.id}/permissions`)
      .set("x-test-user-id", ownerInTeamId)
      .send({
        accessMode: "restricted",
        permissions: [
          {
            principalType: "role",
            principalId: "user",
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: false,
          },
        ],
      })
      .expect(200);
    expect(
      recoverRes.body.permissions.some(
        (p: { principalType: string; principalId: string; canManageSchema: boolean }) =>
          p.principalType === "user" && p.principalId === ownerInTeamId && p.canManageSchema === true,
      ),
    ).toBe(true);

    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${orphanedHiddenDb!.id}`)
      .set("x-test-user-id", ownerOutsideId)
      .expect(403);
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${orphanedHiddenDb!.id}`)
      .set("x-test-user-id", instanceAdminOutsideId)
      .expect(403);
  });

  it("backfills orphaned restricted databases safely and idempotently via migration 0610", async () => {
    const migrationSql = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../packages/db/src/migrations/0610_backfill_orphaned_restricted_record_databases.sql",
      ),
      "utf8",
    );
    const statements = migrationSql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);

    // 1. Orphaned DB with verified creation-time heartbeat_run + active non-viewer responsible user
    const [verifiedRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "succeeded",
        responsibleUserId: ownerInTeamId,
      })
      .returning();
    const [verifiedRunDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "support/verified-run-orphan",
        name: "Verified Run Orphan",
        accessMode: "restricted",
        createdByUserId: null,
        createdByAgentId: agentId,
      })
      .returning();
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId: verifiedRun!.id,
      responsibleUserId: ownerInTeamId,
      action: "record_database.created",
      entityType: "record_database",
      entityId: verifiedRunDb!.id,
    });

    // 2. Orphaned DB whose creation run belonged to a departed (suspended) user + an active owner with can_read
    const [departedRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "succeeded",
        responsibleUserId: departedUserId,
      })
      .returning();
    const [departedOwnerDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "support/departed-owner-orphan",
        name: "Departed Owner Orphan",
        accessMode: "restricted",
        createdByUserId: null,
        createdByAgentId: agentId,
      })
      .returning();
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId: departedRun!.id,
      responsibleUserId: departedUserId,
      action: "record_database.created",
      entityType: "record_database",
      entityId: departedOwnerDb!.id,
    });
    await db.insert(recordDatabasePermissions).values({
      companyId,
      databaseId: departedOwnerDb!.id,
      principalType: "user",
      principalId: ownerOutsideId,
      canRead: true,
      canCreate: false,
      canUpdate: false,
      canDelete: false,
      canManageSchema: false,
    });

    // 3. Orphaned DB with NO run_id (unverified activity_log / API-key-only) -> must NOT assign created_by_user_id
    const [unverifiedDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "support/unverified-activity-orphan",
        name: "Unverified Activity Orphan",
        accessMode: "restricted",
        createdByUserId: null,
        createdByAgentId: agentId,
      })
      .returning();
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId: null,
      responsibleUserId: ownerInTeamId,
      action: "record_database.created",
      entityType: "record_database",
      entityId: unverifiedDb!.id,
    });

    // 4. Orphaned DB whose creation run belonged to a viewer -> must NOT assign viewer as owner
    const [viewerRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "succeeded",
        responsibleUserId: viewerUserId,
      })
      .returning();
    const [viewerRunDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "support/viewer-run-orphan",
        name: "Viewer Run Orphan",
        accessMode: "restricted",
        createdByUserId: null,
        createdByAgentId: agentId,
      })
      .returning();
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId: viewerRun!.id,
      responsibleUserId: viewerUserId,
      action: "record_database.created",
      entityType: "record_database",
      entityId: viewerRunDb!.id,
    });

    // Execute migration twice to verify idempotency
    for (let pass = 0; pass < 2; pass += 1) {
      for (const stmt of statements) {
        await db.execute(sql.raw(stmt));
      }
    }

    // 1. Verified active non-viewer run owner was assigned
    const [repairedVerified] = await db
      .select()
      .from(recordDatabases)
      .where(eq(recordDatabases.id, verifiedRunDb!.id));
    expect(repairedVerified?.createdByUserId).toBe(ownerInTeamId);

    // 2. Departed user was NOT assigned; instead active company owner's read grant was upgraded to Can manage
    const [repairedDepartedDb] = await db
      .select()
      .from(recordDatabases)
      .where(eq(recordDatabases.id, departedOwnerDb!.id));
    expect(repairedDepartedDb?.createdByUserId).toBeNull();
    const [upgradedOwnerPerm] = await db
      .select()
      .from(recordDatabasePermissions)
      .where(
        and(
          eq(recordDatabasePermissions.databaseId, departedOwnerDb!.id),
          eq(recordDatabasePermissions.principalType, "user"),
          eq(recordDatabasePermissions.principalId, ownerOutsideId),
        ),
      );
    expect(upgradedOwnerPerm?.canManageSchema).toBe(true);

    // 3. Unverified activity (run_id IS NULL) did NOT assign created_by_user_id (no break-glass)
    const [untouchedUnverified] = await db
      .select()
      .from(recordDatabases)
      .where(eq(recordDatabases.id, unverifiedDb!.id));
    expect(untouchedUnverified?.createdByUserId).toBeNull();

    // 4. Viewer was NOT assigned as owner
    const [untouchedViewer] = await db
      .select()
      .from(recordDatabases)
      .where(eq(recordDatabases.id, viewerRunDb!.id));
    expect(untouchedViewer?.createdByUserId).toBeNull();
  });
});
