import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import express from "express";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  documentAnnotationComments,
  documentRevisions,
  heartbeatRuns,
  instanceUserRoles,
  issueComments,
  issues,
  recordDatabasePermissions,
  recordDatabases,
  teamMembers,
  teams,
  type Db,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { recordRoutes } from "../routes/records.js";
import { documentLiveAccessService } from "../services/document-live-access.js";
import { documentLiveRooms } from "../services/document-live-rooms.js";
import { withDocumentQuestions } from "../services/document-questions.js";
import { redactUnauthorizedRecordActivityRows } from "../services/records/activity-redaction.js";
import {
  evaluateEffectivePermissions,
  isOrphanedRestrictedDatabase,
  type RecordServiceActor,
} from "../services/records/common.js";
import { ensureCallerAgentSetupGrant } from "../services/record-tools-schemas.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

function sha256(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

describe("evaluateEffectivePermissions for restricted record databases", () => {
  const teamId = "2e5da76e-e047-4bc3-bec0-2c5696e3aa0a";
  const agentId = "977d7219-b2be-41e6-86de-a4ca1881b148";

  const restrictedDb = {
    accessMode: "restricted" as const,
    createdByUserId: null,
    ownerTeamId: null,
  };

  const teamAndAgentGrants = [
    {
      principalType: "agent" as const,
      principalId: agentId,
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: true,
    },
    {
      principalType: "team" as const,
      principalId: teamId,
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: true,
    },
  ];

  it("denies a company owner outside the explicit permissions list", () => {
    const outsiderOwner: RecordServiceActor = {
      actorType: "user",
      actorId: "user-other-owner",
      userId: "user-other-owner",
      agentId: null,
      isLocalImplicit: false,
      isInstanceAdmin: false,
      membershipRole: "owner",
      actorTeamIds: [],
    };

    expect(evaluateEffectivePermissions(outsiderOwner, restrictedDb, teamAndAgentGrants)).toEqual({
      read: false,
      create: false,
      update: false,
      delete: false,
      manage_schema: false,
    });
  });

  it("denies an instance admin outside the explicit permissions list", () => {
    const outsiderAdmin: RecordServiceActor = {
      actorType: "user",
      actorId: "user-instance-admin",
      userId: "user-instance-admin",
      agentId: null,
      isLocalImplicit: false,
      isInstanceAdmin: true,
      membershipRole: "owner",
      actorTeamIds: [],
    };

    expect(evaluateEffectivePermissions(outsiderAdmin, restrictedDb, teamAndAgentGrants)).toEqual({
      read: false,
      create: false,
      update: false,
      delete: false,
      manage_schema: false,
    });

    expect(
      evaluateEffectivePermissions(
        outsiderAdmin,
        { ...restrictedDb, ownerTeamId: teamId },
        teamAndAgentGrants,
      ),
    ).toEqual({
      read: false,
      create: false,
      update: false,
      delete: false,
      manage_schema: false,
    });
  });

  it("allows a user who belongs to an explicitly granted team", () => {
    const teamMemberUser: RecordServiceActor = {
      actorType: "user",
      actorId: "user-in-team",
      userId: "user-in-team",
      agentId: null,
      isLocalImplicit: false,
      isInstanceAdmin: false,
      membershipRole: "owner",
      actorTeamIds: [teamId],
    };

    expect(evaluateEffectivePermissions(teamMemberUser, restrictedDb, teamAndAgentGrants)).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    });
  });

  it("allows the creator of a non-team-owned restricted database and local_implicit actors", () => {
    const creator: RecordServiceActor = {
      actorType: "user",
      actorId: "user-creator",
      userId: "user-creator",
      agentId: null,
      isLocalImplicit: false,
      isInstanceAdmin: false,
      membershipRole: "member",
      actorTeamIds: [],
    };
    const localImplicit: RecordServiceActor = {
      actorType: "user",
      actorId: "local-board",
      userId: "local-board",
      agentId: null,
      isLocalImplicit: true,
      isInstanceAdmin: true,
      membershipRole: "owner",
      actorTeamIds: [],
    };

    expect(
      evaluateEffectivePermissions(
        creator,
        { accessMode: "restricted", createdByUserId: "user-creator", ownerTeamId: null },
        [],
      ),
    ).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    });

    expect(evaluateEffectivePermissions(localImplicit, restrictedDb, teamAndAgentGrants)).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    });
  });

  it("grants effective manage_schema to a company owner who already has read access on an orphaned restricted database, without breaking privacy", () => {
    const orphanedDb = {
      accessMode: "restricted" as const,
      createdByUserId: null,
      ownerTeamId: null,
    };
    const roleEditGrants = [
      {
        principalType: "role" as const,
        principalId: "user",
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: false,
      },
      {
        principalType: "agent" as const,
        principalId: agentId,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: false,
      },
    ];
    const agentOnlyGrants = [
      {
        principalType: "agent" as const,
        principalId: agentId,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: false,
      },
    ];

    expect(isOrphanedRestrictedDatabase(orphanedDb, roleEditGrants)).toBe(true);
    expect(isOrphanedRestrictedDatabase(orphanedDb, teamAndAgentGrants)).toBe(false);

    const companyOwner: RecordServiceActor = {
      actorType: "user",
      actorId: "user-owner",
      userId: "user-owner",
      agentId: null,
      isLocalImplicit: false,
      isInstanceAdmin: false,
      membershipRole: "owner",
      actorTeamIds: [],
    };
    const companyMember: RecordServiceActor = {
      actorType: "user",
      actorId: "user-member",
      userId: "user-member",
      agentId: null,
      isLocalImplicit: false,
      isInstanceAdmin: false,
      membershipRole: "member",
      actorTeamIds: [],
    };

    // Company owner with visibility via role:user gets manage_schema to recover the orphaned DB
    expect(evaluateEffectivePermissions(companyOwner, orphanedDb, roleEditGrants)).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    });

    // Regular company member with visibility does NOT get manage_schema
    expect(evaluateEffectivePermissions(companyMember, orphanedDb, roleEditGrants)).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: false,
    });

    // Company owner with NO grant on an orphaned DB is still denied (no break-glass)
    expect(evaluateEffectivePermissions(companyOwner, orphanedDb, agentOnlyGrants)).toEqual({
      read: false,
      create: false,
      update: false,
      delete: false,
      manage_schema: false,
    });

    // Company owner on a NON-orphaned DB with only read/edit grant does NOT get manage_schema
    const nonOrphanedGrants = [
      ...roleEditGrants,
      {
        principalType: "user" as const,
        principalId: "user-other-manager",
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: true,
      },
    ];
    expect(evaluateEffectivePermissions(companyOwner, orphanedDb, nonOrphanedGrants)).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: false,
    });
  });

  it("upgrades an existing creating-agent grant to full Can manage when upgradeExistingToManage is set", () => {
    const upgraded = ensureCallerAgentSetupGrant(
      [
        {
          principalType: "agent",
          principalId: agentId,
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: false,
          canManageSchema: false,
        },
      ],
      agentId,
      { upgradeExistingToManage: true },
    );
    expect(upgraded).toEqual([
      {
        principalType: "agent",
        principalId: agentId,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: true,
      },
    ]);
  });
});

describeEmbeddedPostgres("Restricted record databases explicit permissions enforcement", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  let companyId!: string;
  let issuePrefix!: string;
  let ownerInTeamId!: string;
  let ownerOutsideId!: string;
  let instanceAdminOutsideId!: string;
  let memberOutsideId!: string;
  let f500TeamId!: string;
  let agentId!: string;
  let agentToken!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-records-restricted-");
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
    issuePrefix = `F${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`;

    const [company] = await db
      .insert(companies)
      .values({ name: `Restricted Records Co ${issuePrefix}`, issuePrefix })
      .returning();
    companyId = company!.id;

    const now = new Date();
    await db.insert(authUsers).values([
      {
        id: ownerInTeamId,
        name: "Owner In Team",
        email: `${ownerInTeamId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: ownerOutsideId,
        name: "Owner Outside",
        email: `${ownerOutsideId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: instanceAdminOutsideId,
        name: "Instance Admin Outside",
        email: `${instanceAdminOutsideId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: memberOutsideId,
        name: "Member Outside",
        email: `${memberOutsideId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: ownerInTeamId,
        membershipRole: "owner",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: ownerOutsideId,
        membershipRole: "owner",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: instanceAdminOutsideId,
        membershipRole: "owner",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: memberOutsideId,
        membershipRole: "member",
        status: "active",
      },
    ]);

    await db.insert(instanceUserRoles).values({
      userId: instanceAdminOutsideId,
      role: "instance_admin",
    });

    const [team] = await db
      .insert(teams)
      .values({
        companyId,
        name: "F500 Private Team",
        slug: `f500-${randomUUID().slice(0, 8)}`,
        defaultResourceVisibility: "team_private",
        createdByUserId: ownerInTeamId,
      })
      .returning();
    f500TeamId = team!.id;

    await db.insert(teamMembers).values({
      companyId,
      teamId: f500TeamId,
      subjectType: "user",
      subjectId: ownerInTeamId,
      role: "lead",
    });

    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "f500-agent",
        role: "general",
        adapterType: "process",
        status: "idle",
      })
      .returning();
    agentId = agent!.id;
    agentToken = `pck_f500_${randomUUID()}`;

    await db.insert(agentApiKeys).values({
      companyId,
      agentId,
      name: "f500-key",
      keyHash: sha256(agentToken),
      responsibleUserId: ownerInTeamId,
    });
  });

  function createTestApp() {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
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

  it("hides restricted f500 folder, databases, records, task links, and activity from owners/admins/members outside the explicit permissions list", async () => {
    const app = createTestApp();

    // Agent creates f500/accounts and f500/bets (createdByUserId = null)
    const accountsRes = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ path: "f500/accounts", name: "F500 Accounts" })
      .expect(201);
    const betsRes = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ path: "f500/bets", name: "F500 Bets" })
      .expect(201);
    const accountsDbId = accountsRes.body.id as string;

    const recRes = await request(app)
      .post(`/api/companies/${companyId}/record-databases/${accountsDbId}/records`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ title: "Top Secret Target Account" })
      .expect(201);
    const recordId = recRes.body.id as string;

    const [task] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Open company task linked to restricted record",
        status: "todo",
        priority: "medium",
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      })
      .returning();

    await request(app)
      .post(`/api/companies/${companyId}/records/${recordId}/issues`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ issueId: task!.id })
      .expect(200);

    // Owner in team restricts f500 folder to agent + private team (matches live f500 config)
    await request(app)
      .put(`/api/companies/${companyId}/record-databases/folders/permissions`)
      .set("x-test-user-id", ownerInTeamId)
      .send({
        prefix: "f500",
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
          {
            principalType: "team",
            principalId: f500TeamId,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: true,
          },
        ],
      })
      .expect(200);

    // Authorized team member (ownerInTeamId) sees f500 folder, both DBs, and records
    const authorizedList = await request(app)
      .get(`/api/companies/${companyId}/record-databases`)
      .set("x-test-user-id", ownerInTeamId)
      .expect(200);
    expect(authorizedList.body.databases.map((d: { path: string }) => d.path).sort()).toEqual([
      "f500/accounts",
      "f500/bets",
    ]);
    expect(authorizedList.body.folders.map((f: { path: string }) => f.path)).toEqual(["f500"]);

    await request(app)
      .get(`/api/companies/${companyId}/records/${recordId}`)
      .set("x-test-user-id", ownerInTeamId)
      .expect(200);

    // Unauthorized users: company owner, instance admin, and regular member outside the explicit list
    for (const unauthorizedUserId of [ownerOutsideId, instanceAdminOutsideId, memberOutsideId]) {
      const listRes = await request(app)
        .get(`/api/companies/${companyId}/record-databases`)
        .set("x-test-user-id", unauthorizedUserId)
        .expect(200);
      expect(listRes.body.databases).toHaveLength(0);
      expect(listRes.body.folders).toHaveLength(0);

      await request(app)
        .get(`/api/companies/${companyId}/record-databases/${accountsDbId}`)
        .set("x-test-user-id", unauthorizedUserId)
        .expect(403);

      await request(app)
        .get(`/api/companies/${companyId}/record-databases/${accountsDbId}/records`)
        .set("x-test-user-id", unauthorizedUserId)
        .expect(403);

      await request(app)
        .post(`/api/companies/${companyId}/record-databases/${accountsDbId}/records/query`)
        .set("x-test-user-id", unauthorizedUserId)
        .send({})
        .expect(403);

      await request(app)
        .get(`/api/companies/${companyId}/records/${recordId}`)
        .set("x-test-user-id", unauthorizedUserId)
        .expect(403);

      const batchRes = await request(app)
        .post(`/api/companies/${companyId}/records/batch-hydrate`)
        .set("x-test-user-id", unauthorizedUserId)
        .send({ recordIds: [recordId] })
        .expect(200);
      expect(batchRes.body.records).toHaveLength(0);

      const issueRecordsRes = await request(app)
        .get(`/api/issues/${task!.id}/records`)
        .set("x-test-user-id", unauthorizedUserId)
        .expect(200);
      expect(issueRecordsRes.body.records).toHaveLength(0);

      await request(app)
        .get(`/api/companies/${companyId}/record-databases/folders/permissions?prefix=f500`)
        .set("x-test-user-id", unauthorizedUserId)
        .expect(403);

      await request(app)
        .post(`/api/companies/${companyId}/record-databases/folders/rename`)
        .set("x-test-user-id", unauthorizedUserId)
        .send({ fromPrefix: "f500", toPrefix: "stolen" })
        .expect(403);

      // Activity redaction hides record, database, and folder entries for unauthorized users
      const redacted = await redactUnauthorizedRecordActivityRows(
        db,
        {
          type: "board",
          userId: unauthorizedUserId,
          source: "session",
          isInstanceAdmin: unauthorizedUserId === instanceAdminOutsideId,
          companyIds: [companyId],
        },
        companyId,
        [
          {
            entityType: "record",
            entityId: recordId,
            details: { databaseId: accountsDbId, title: "Top Secret Target Account" },
          },
          {
            entityType: "record_database",
            entityId: accountsDbId,
            details: { path: "f500/accounts" },
          },
          {
            entityType: "record_database_folder",
            entityId: "f500",
            details: { prefix: "f500", accessMode: "restricted" },
          },
        ],
      );
      expect(
        redacted.every((row) => (row.details as Record<string, unknown> | null)?.redacted === true),
      ).toBe(true);
    }

    // ?breakGlass=true does not bypass restricted record databases for owners or members
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${accountsDbId}?breakGlass=true`)
      .set("x-test-user-id", ownerOutsideId)
      .expect(403);

    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${accountsDbId}?breakGlass=true`)
      .set("x-test-user-id", memberOutsideId)
      .expect(403);

    // Non-team restricted DB created by ownerInTeamId is still hidden from ownerOutsideId and instanceAdminOutsideId
    const soloDbRes = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("x-test-user-id", ownerInTeamId)
      .send({ path: "private/notes", name: "Private Notes", accessMode: "restricted" })
      .expect(201);

    const outsiderListAfterSolo = await request(app)
      .get(`/api/companies/${companyId}/record-databases`)
      .set("x-test-user-id", ownerOutsideId)
      .expect(200);
    expect(outsiderListAfterSolo.body.databases).toHaveLength(0);

    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${soloDbRes.body.id}`)
      .set("x-test-user-id", ownerOutsideId)
      .expect(403);

    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${soloDbRes.body.id}`)
      .set("x-test-user-id", instanceAdminOutsideId)
      .expect(403);

    // Creator (ownerInTeamId) retains full access to their own non-team restricted DB
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${soloDbRes.body.id}`)
      .set("x-test-user-id", ownerInTeamId)
      .expect(200);

    // Suppress unused variable warning
    expect(betsRes.body.id).toBeTruthy();
  });

  it("prevents self-lockout when a company owner restricts a folder containing agent-created databases without listing themselves", async () => {
    const app = createTestApp();

    const dbRes = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ path: "exec/board-pack", name: "Board Pack" })
      .expect(201);

    await request(app)
      .put(`/api/companies/${companyId}/record-databases/folders/permissions`)
      .set("x-test-user-id", ownerInTeamId)
      .send({
        prefix: "exec",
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

    // ownerInTeamId was auto-retained so they did not lock themselves out
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${dbRes.body.id}`)
      .set("x-test-user-id", ownerInTeamId)
      .expect(200);

    // ownerOutsideId is still denied
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${dbRes.body.id}`)
      .set("x-test-user-id", ownerOutsideId)
      .expect(403);
  });

  it("prevents self-lockout when a company owner restricts an agent-created database with an empty permissions list", async () => {
    const app = createTestApp();

    const dbRes = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ path: "exec/solo-agent-db", name: "Solo Agent DB" })
      .expect(201);

    const putRes = await request(app)
      .put(`/api/companies/${companyId}/record-databases/${dbRes.body.id}/permissions`)
      .set("x-test-user-id", ownerInTeamId)
      .send({
        accessMode: "restricted",
        permissions: [],
      })
      .expect(200);

    expect(
      putRes.body.permissions.some(
        (p: { principalType: string; principalId: string; canManageSchema: boolean }) =>
          p.principalType === "user" &&
          p.principalId === ownerInTeamId &&
          p.canManageSchema === true,
      ),
    ).toBe(true);

    // ownerInTeamId retained manage_schema and can still read/manage the database
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${dbRes.body.id}`)
      .set("x-test-user-id", ownerInTeamId)
      .expect(200);

    await request(app)
      .put(`/api/companies/${companyId}/record-databases/${dbRes.body.id}/permissions`)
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
            canManageSchema: true,
          },
        ],
      })
      .expect(200);

    // Another company owner outside the explicit list is still denied
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${dbRes.body.id}`)
      .set("x-test-user-id", ownerOutsideId)
      .expect(403);
  });

  it("lets readers comment on and suggest changes to record notes, and only writers accept or type live", async () => {
    const app = createTestApp();
    const as = (userId: string) => (req: request.Test) => req.set("x-test-user-id", userId);
    const [owner, reader, outsider] = [as(ownerInTeamId), as(memberOutsideId), as(ownerOutsideId)];
    const { body: database } = await owner(request(app).post(`/api/companies/${companyId}/record-databases`))
      .send({ path: "notes/venues", name: "Venues" }).expect(201);
    const { body: record } = await owner(request(app).post(`/api/companies/${companyId}/record-databases/${database.id}/records`))
      .send({ title: "City hall", body: "The hall has 200 seats.\n\nDoors open at nine." }).expect(201);
    const permission = (principalType: string, principalId: string, canWrite: boolean) => ({
      principalType, principalId, canRead: true, canCreate: canWrite, canUpdate: canWrite, canDelete: canWrite, canManageSchema: canWrite,
    });
    await owner(request(app).put(`/api/companies/${companyId}/record-databases/${database.id}/permissions`)).send({
      accessMode: "restricted",
      permissions: [permission("user", ownerInTeamId, true), permission("user", memberOutsideId, false), permission("agent", agentId, false)],
    }).expect(200);

    const notesPath = `/api/companies/${companyId}/records/${record.id}/document`;
    const { latestRevisionId, documentId } = record.document;
    const base = { baseRevisionId: latestRevisionId, baseRevisionNumber: 1 };
    const suggestion = { original: "200 seats", replacement: "250 seats" };
    await outsider(request(app).get(`${notesPath}/annotations`)).expect(403);
    await outsider(request(app).post(`${notesPath}/annotations`)).send({ kind: "document", body: "Hi", ...base }).expect(403);
    const { body: suggested } = await reader(request(app).post(`${notesPath}/annotations`))
      .send({ kind: "suggestion", suggestion, ...base }).expect(201);
    const { body: commented } = await owner(request(app).post(`${notesPath}/annotations`)).send({
      kind: "comment",
      selector: {
        quote: { exact: "Doors", prefix: "seats. ", suffix: " open" },
        position: { normalizedStart: 24, normalizedEnd: 29, markdownStart: 25, markdownEnd: 30 },
      },
      body: "Is this still right?",
      askedAgentId: agentId,
      ...base,
    }).expect(201);
    const question = commented.comments[0];
    const change = (as: typeof reader, id: string, payload: object) => as(request(app).patch(`${notesPath}/annotations/${id}`)).send(payload);
    const { body: ownerSuggestion } = await owner(request(app).post(`${notesPath}/annotations`))
      .send({ kind: "suggestion", suggestion: { original: "nine", replacement: "ten" }, ...base }).expect(201);
    await change(reader, commented.id, { status: "resolved" }).expect(403);
    await change(reader, ownerSuggestion.id, { suggestionOutcome: "rejected" }).expect(403);
    await change(reader, ownerSuggestion.id, { status: "resolved" }).expect(403);
    const { body: ownSuggestion } = await reader(request(app).post(`${notesPath}/annotations`))
      .send({ kind: "suggestion", suggestion: { original: "open", replacement: "close" }, ...base }).expect(201);
    await change(reader, ownSuggestion.id, { suggestionOutcome: "withdrawn" }).expect(200);
    const { body: ownComment } = await reader(request(app).post(`${notesPath}/annotations`)).send({ kind: "document", body: "Done", ...base }).expect(201);
    await change(reader, ownComment.id, { status: "resolved" }).expect(200);
    await change(reader, ownComment.id, { status: "open" }).expect(403);
    await change(owner, ownerSuggestion.id, { suggestionOutcome: "rejected" }).expect(200);
    await reader(request(app).post(`${notesPath}/annotations/${commented.id}/comments`)).send({ body: "I think so." }).expect(201);
    await reader(request(app).put(`${notesPath}/annotations/${commented.id}/comments/${question.id}/reactions/eyes`)).send({}).expect(200);

    const [chat] = await db.insert(issues).values({
      companyId, title: "Chat", status: "in_progress", priority: "medium", createdByUserId: ownerInTeamId,
    }).returning();
    const [message] = await db.insert(issueComments).values({ companyId, issueId: chat!.id, body: "Is this still right?", authorUserId: ownerInTeamId }).returning();
    await db.update(documentAnnotationComments).set({ chatCommentId: message!.id }).where(eq(documentAnnotationComments.id, question.id));
    const askInRun = async (contextSnapshot: Record<string, unknown> | null) => {
      const [run] = contextSnapshot
        ? await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: chat!.id, status: "running", contextSnapshot }).returning()
        : [];
      const [asked] = await withDocumentQuestions(db, companyId, run?.id ?? null, [{ id: message!.id, body: message!.body }]);
      return asked!.body;
    };
    const asked = await askInRun({});
    expect(asked).toContain(`record ID ${record.id}`);
    expect(asked).toContain("The hall has 200 seats.");
    await db.delete(recordDatabasePermissions).where(and(eq(recordDatabasePermissions.databaseId, database.id), eq(recordDatabasePermissions.principalId, agentId)));
    await db.update(recordDatabases).set({ accessMode: "company_open" }).where(eq(recordDatabases.id, database.id));
    expect(await askInRun({})).toContain("The hall has 200 seats.");
    for (const body of [await askInRun(null), await askInRun({ executionPolicy: { authorizationPolicy: { trustPreset: "low_trust_review" } } })]) {
      expect(body).toContain("do not have access");
      expect(body).not.toContain("200 seats");
    }
    await db.update(recordDatabases).set({ accessMode: "restricted" }).where(eq(recordDatabases.id, database.id));

    const live = documentLiveAccessService(db);
    const person = (userId: string) => ({ type: "board" as const, userId, source: "session" as const, companyIds: [companyId] });
    expect(await live.readAccess(companyId, documentId, person(ownerInTeamId))).toEqual({ owner: { kind: "record", id: record.id }, canWrite: true });
    expect(await live.readAccess(companyId, documentId, person(memberOutsideId))).toMatchObject({ canWrite: false });
    expect(await live.readAccess(companyId, documentId, person(ownerOutsideId))).toBeNull();
    expect(await live.readAccess(randomUUID(), documentId, person(ownerInTeamId))).toBeNull();

    const accepted = {
      body: "The hall has 250 seats.\n\nDoors open at nine.",
      baseRevisionId: latestRevisionId,
      acceptedSuggestions: [{ id: suggested.id, ...suggestion, start: suggested.suggestion.start }],
    };
    await reader(request(app).put(notesPath)).send(accepted).expect(403);
    const { body: saved } = await owner(request(app).put(notesPath)).send(accepted).expect(200);
    const { body: history } = await owner(request(app).get(`${notesPath}/revisions`)).expect(200);
    expect(history.revisions[0].changeSummary).toBe("Accepted a suggestion");
    await owner(request(app).put(notesPath)).send({ body: "Too late", baseRevisionId: latestRevisionId }).expect(409);
    const { body: threads } = await reader(request(app).get(`${notesPath}/annotations?status=all&includeComments=true`)).expect(200);
    expect(threads.find(({ id }: { id: string }) => id === suggested.id)).toMatchObject({ status: "resolved", suggestionOutcome: "accepted" });
    expect(threads.find(({ id }: { id: string }) => id === commented.id)).toMatchObject({
      currentRevisionId: saved.document.latestRevisionId,
      anchorState: "active",
      comments: [{ reactions: [{ reaction: "eyes", count: 1, reactedByMe: true }] }, { body: "I think so." }],
    });

    const lease = documentLiveRooms.open(companyId, documentId, () => () => undefined);
    const member = (userId: string) => ({
      peer: { id: randomUUID(), userId, name: userId, imageUrl: null, color: 0, mode: "editing" as const },
      schema: "1", canWrite: true, at: null, isWaiting: true, selection: null, lastStepAt: 0, sent: [] as string[],
      send(text: string) { this.sent.push(text); }, close: () => undefined,
    });
    const [first, second] = [member(ownerInTeamId), member(instanceAdminOutsideId)];
    lease.room.join(first);
    lease.room.seed(first, { at: null, lineage: [], doc: {}, steps: [], clientIds: [], merges: [], savedVersion: null }, { id: saved.document.latestRevisionId, number: 2, body: accepted.body });
    lease.room.join(second);
    const { epoch } = first.sent.map((text) => JSON.parse(text)).find(({ type }) => type === "state");
    lease.room.receiveSteps(first, { type: "steps", version: 0, steps: [{ stepType: "replace" }], selection: null, isMerge: false });
    lease.room.receiveSteps(second, { type: "steps", version: 1, steps: [{ stepType: "replace" }], selection: null, isMerge: false });
    const { body: typed } = await owner(request(app).put(notesPath)).send({
      body: "Typed together.", baseRevisionId: saved.document.latestRevisionId, live: { epoch, version: 2 },
    }).expect(200);
    const [revision] = await db.select().from(documentRevisions).where(eq(documentRevisions.id, typed.document.latestRevisionId));
    expect(revision!.contributorUserIds).toEqual([ownerInTeamId, instanceAdminOutsideId]);
    const windowId = first.peer.id;
    const typedBeforeSaving = { body: "Typed together. Last words.", baseRevisionId: saved.document.latestRevisionId };
    await owner(request(app).put(notesPath)).send({ ...typedBeforeSaving, includesLive: { epoch, version: 1, windowId } }).expect(409);
    await owner(request(app).put(notesPath)).send({ ...typedBeforeSaving, includesLive: { epoch: randomUUID(), version: 2, windowId } }).expect(409);
    const recordPath = `/api/companies/${companyId}/records/${record.id}`;
    const { body: renamed } = await owner(request(app).patch(recordPath))
      .send({ title: "Town hall", expectedGeneration: saved.record.generation }).expect(200);
    await owner(request(app).patch(recordPath)).send({ title: "Hall", expectedGeneration: saved.record.generation }).expect(409);
    await owner(request(app).put(notesPath)).send({ body: "Over it", expectedGeneration: renamed.generation - 1 }).expect(409);
    expect(second.sent.map((text) => JSON.parse(text)).at(-1)).toMatchObject({ type: "included", savedVersion: 2, revision: { number: 3, body: "Typed together." } });
    const { body: last } = await owner(request(app).put(notesPath)).send({ ...typedBeforeSaving, includesLive: { epoch, version: 2, windowId } }).expect(200);
    expect(last.document.body).toBe("Typed together. Last words.");
    lease.room.noteDocument({ revisionNumber: 4, revisionId: last.document.latestRevisionId, isLocked: false });
    expect(second.sent.map((text) => JSON.parse(text)).slice(-3)).toMatchObject([
      { type: "left", id: windowId },
      { type: "saver", id: second.peer.id },
      { type: "changed", typed: { revisionNumber: 4, version: 2, windowId } },
    ]);
    lease.release();
  });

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

    // Responsible user (ownerInTeamId) becomes the human owner
    expect(createdRes.body.createdByUserId).toBe(ownerInTeamId);
    expect(createdRes.body.createdByAgentId).toBe(agentId);

    // Creating agent has full Can manage access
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

  it("prevents leaving an already-restricted database without a human owner with zero Can manage principals", async () => {
    const app = createTestApp();

    // Create an open DB as agent (createdByUserId = null), then restrict it with a manager
    const dbRes = await request(app)
      .post(`/api/companies/${companyId}/record-databases`)
      .set("Authorization", `Bearer ${agentToken}`)
      .send({ path: "ops/no-owner-db", name: "No Owner DB" })
      .expect(201);
    expect(dbRes.body.createdByUserId).toBeNull();

    await request(app)
      .put(`/api/companies/${companyId}/record-databases/${dbRes.body.id}/permissions`)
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
            canManageSchema: true,
          },
        ],
      })
      .expect(200);

    // Attempting to downgrade the last manager on an already-restricted ownerless DB must fail with 400
    const badPut = await request(app)
      .put(`/api/companies/${companyId}/record-databases/${dbRes.body.id}/permissions`)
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
  });

  it("allows a company owner with read visibility to recover an orphaned restricted database while denying owners without grants", async () => {
    const app = createTestApp();

    // Insert an orphaned restricted DB (like support/plain-requests) directly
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

    // Insert an orphaned restricted DB with NO user/role grant (invisible to human owners)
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

    // Company owner with role:user visibility sees manage_schema: true
    const permRes = await request(app)
      .get(`/api/companies/${companyId}/record-databases/${orphanedVisibleDb!.id}/permissions`)
      .set("x-test-user-id", ownerInTeamId)
      .expect(200);
    expect(permRes.body.effectivePermissions.manage_schema).toBe(true);

    // Company member with role:user visibility still has manage_schema: false
    const memberPermRes = await request(app)
      .get(`/api/companies/${companyId}/record-databases/${orphanedVisibleDb!.id}/permissions`)
      .set("x-test-user-id", memberOutsideId)
      .expect(200);
    expect(memberPermRes.body.effectivePermissions.manage_schema).toBe(false);

    // Recovering owner can update permissions and is auto-retained as a manager if no manager was listed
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
          p.principalType === "user" &&
          p.principalId === ownerInTeamId &&
          p.canManageSchema === true,
      ),
    ).toBe(true);

    // Hidden orphaned DB remains invisible to outsider company owner and instance admin (no break-glass)
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${orphanedHiddenDb!.id}`)
      .set("x-test-user-id", ownerOutsideId)
      .expect(403);
    await request(app)
      .get(`/api/companies/${companyId}/record-databases/${orphanedHiddenDb!.id}`)
      .set("x-test-user-id", instanceAdminOutsideId)
      .expect(403);
  });

  it("backfills existing orphaned restricted databases idempotently via migration 0610", async () => {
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

    // 1. Orphaned restricted DB with known creating agent (whose API key has responsibleUserId = ownerInTeamId)
    const [agentOrphanDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "support/plain-requests-backfill",
        name: "Plain Requests Backfill",
        accessMode: "restricted",
        createdByUserId: null,
        createdByAgentId: agentId,
      })
      .returning();
    await db.insert(recordDatabasePermissions).values({
      companyId,
      databaseId: agentOrphanDb!.id,
      principalType: "role",
      principalId: "user",
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: false,
    });

    // 2. Orphaned restricted DB with NO creating agent, but an existing read grant for a company owner
    const [noAgentOrphanDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "support/no-agent-orphan",
        name: "No Agent Orphan",
        accessMode: "restricted",
        createdByUserId: null,
        createdByAgentId: null,
      })
      .returning();
    await db.insert(recordDatabasePermissions).values({
      companyId,
      databaseId: noAgentOrphanDb!.id,
      principalType: "user",
      principalId: ownerOutsideId,
      canRead: true,
      canCreate: false,
      canUpdate: false,
      canDelete: false,
      canManageSchema: false,
    });

    // 3. Non-orphaned restricted DB (already has a manager grant) should stay untouched
    const [alreadyManagedDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "support/already-managed",
        name: "Already Managed",
        accessMode: "restricted",
        createdByUserId: null,
        createdByAgentId: agentId,
      })
      .returning();
    await db.insert(recordDatabasePermissions).values({
      companyId,
      databaseId: alreadyManagedDb!.id,
      principalType: "agent",
      principalId: agentId,
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: true,
    });

    // Execute migration twice to verify idempotency
    for (let pass = 0; pass < 2; pass += 1) {
      for (const stmt of statements) {
        await db.execute(sql.raw(stmt));
      }
    }

    const [repairedAgentDb] = await db
      .select()
      .from(recordDatabases)
      .where(eq(recordDatabases.id, agentOrphanDb!.id));
    expect(repairedAgentDb?.createdByUserId).toBe(ownerInTeamId);

    const [repairedOwnerPerm] = await db
      .select()
      .from(recordDatabasePermissions)
      .where(
        and(
          eq(recordDatabasePermissions.databaseId, noAgentOrphanDb!.id),
          eq(recordDatabasePermissions.principalType, "user"),
          eq(recordDatabasePermissions.principalId, ownerOutsideId),
        ),
      );
    expect(repairedOwnerPerm?.canManageSchema).toBe(true);

    const [untouchedDb] = await db
      .select()
      .from(recordDatabases)
      .where(eq(recordDatabases.id, alreadyManagedDb!.id));
    expect(untouchedDb?.createdByUserId).toBeNull();
  });
});
