import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  recordColumns,
  recordDatabasePermissions,
  recordDatabases,
  records,
  recordViews,
  type Db,
} from "@paperclipai/db";
import {
  recordsService,
  resolveRecordServiceActor,
  type RecordServiceActor,
} from "../services/records.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

describeEmbeddedPostgres("recordsService.listDatabases fast path", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;
  let observedDb!: Db;
  let companyId!: string;
  let otherCompanyId!: string;
  let ownerUserId!: string;
  let memberUserId!: string;
  let viewerUserId!: string;
  let agentId!: string;
  let restrictedUserDbId!: string;
  let restrictedAgentDbId!: string;
  let openRoleRestrictedDbId!: string;
  let emptyDbId!: string;
  let archivedDbId!: string;
  let archivedPairedColId!: string;
  let capturedSql: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-records-list-fast-path-");
    db = createDb(tempDb.connectionString, { maxConnections: 10 });
    observedDb = drizzle(db.$client, {
      schema: db._.fullSchema,
      logger: {
        logQuery: (query) => {
          capturedSql.push(query.replace(/\s+/g, " ").trim());
        },
      },
    }) as unknown as Db;

    const suffix = randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
    const [company, otherCompany] = await db
      .insert(companies)
      .values([
        { name: `Fast Path Co ${suffix}`, issuePrefix: `FP${suffix.slice(0, 3)}` },
        { name: `Other Co ${suffix}`, issuePrefix: `OT${suffix.slice(0, 3)}` },
      ])
      .returning();
    companyId = company!.id;
    otherCompanyId = otherCompany!.id;

    ownerUserId = `user-owner-${randomUUID()}`;
    memberUserId = `user-member-${randomUUID()}`;
    viewerUserId = `user-viewer-${randomUUID()}`;
    await db.insert(authUsers).values([
      {
        id: ownerUserId,
        name: "Owner",
        email: `${ownerUserId}@example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: memberUserId,
        name: "Member",
        email: `${memberUserId}@example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: viewerUserId,
        name: "Viewer",
        email: `${viewerUserId}@example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: ownerUserId,
        membershipRole: "owner",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: memberUserId,
        membershipRole: "member",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: viewerUserId,
        membershipRole: "viewer",
        status: "active",
      },
    ]);

    const [agentRow] = await db
      .insert(agents)
      .values({
        companyId,
        name: "List Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      })
      .returning();
    agentId = agentRow!.id;

    const insertedDbs = await db
      .insert(recordDatabases)
      .values([
        {
          companyId,
          path: "crm/accounts",
          name: "Accounts",
          singularName: "Account",
          description: "Customer accounts",
          accessMode: "company_open",
          createdByUserId: ownerUserId,
        },
        {
          companyId,
          path: "crm/deals",
          name: "Deals",
          singularName: "Deal",
          description: "Pipeline deals",
          accessMode: "restricted",
          createdByUserId: ownerUserId,
        },
        {
          companyId,
          path: "ops/incidents",
          name: "Incidents",
          singularName: "Incident",
          description: "Agent-only restricted incidents",
          accessMode: "restricted",
          createdByUserId: ownerUserId,
        },
        {
          companyId,
          path: "ops/runbooks",
          name: "Runbooks",
          singularName: "Runbook",
          description: "Role-restricted open db",
          accessMode: "company_open",
          createdByUserId: ownerUserId,
        },
        {
          companyId,
          path: "finance/empty_ledger",
          name: "Empty Ledger",
          singularName: "Entry",
          description: "Empty database",
          accessMode: "company_open",
          createdByUserId: ownerUserId,
        },
        {
          companyId,
          path: "archive/legacy",
          name: "Legacy",
          singularName: "Legacy Item",
          description: "Archived database",
          accessMode: "company_open",
          createdByUserId: ownerUserId,
          archivedAt: new Date(),
        },
        {
          companyId: otherCompanyId,
          path: "crm/other_company_db",
          name: "Other Company DB",
          accessMode: "company_open",
          createdByUserId: ownerUserId,
        },
      ])
      .returning();

    const accountsDb = insertedDbs.find((d) => d.path === "crm/accounts")!;
    const dealsDb = insertedDbs.find((d) => d.path === "crm/deals")!;
    const incidentsDb = insertedDbs.find((d) => d.path === "ops/incidents")!;
    const runbooksDb = insertedDbs.find((d) => d.path === "ops/runbooks")!;
    const emptyDb = insertedDbs.find((d) => d.path === "finance/empty_ledger")!;
    const legacyDb = insertedDbs.find((d) => d.path === "archive/legacy")!;

    restrictedUserDbId = dealsDb.id;
    restrictedAgentDbId = incidentsDb.id;
    openRoleRestrictedDbId = runbooksDb.id;
    emptyDbId = emptyDb.id;
    archivedDbId = legacyDb.id;

    await db.insert(recordDatabasePermissions).values([
      {
        companyId,
        databaseId: dealsDb.id,
        principalType: "user",
        principalId: memberUserId,
        canRead: true,
        canCreate: true,
        canUpdate: false,
        canDelete: false,
        canManageSchema: false,
      },
      {
        companyId,
        databaseId: incidentsDb.id,
        principalType: "agent",
        principalId: agentId,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: false,
        canManageSchema: false,
      },
      {
        companyId,
        databaseId: runbooksDb.id,
        principalType: "role",
        principalId: "member",
        canRead: true,
        canCreate: false,
        canUpdate: false,
        canDelete: false,
        canManageSchema: false,
      },
    ]);

    const [accountDealRelCol, dealAccountRelCol, incidentRelCol, legacyCol] = await db
      .insert(recordColumns)
      .values([
        {
          companyId,
          databaseId: accountsDb.id,
          key: "deals",
          name: "Deals",
          kind: "relation",
          config: { cardinality: "many" },
          position: 0,
          relationTargetDatabaseId: dealsDb.id,
          isCanonicalEdgeOwner: true,
        },
        {
          companyId,
          databaseId: dealsDb.id,
          key: "account",
          name: "Account",
          kind: "relation",
          config: { cardinality: "one" },
          position: 0,
          relationTargetDatabaseId: accountsDb.id,
          isCanonicalEdgeOwner: false,
        },
        {
          companyId,
          databaseId: accountsDb.id,
          key: "incidents",
          name: "Incidents",
          kind: "relation",
          config: { cardinality: "many" },
          position: 1,
          relationTargetDatabaseId: incidentsDb.id,
          isCanonicalEdgeOwner: true,
        },
        {
          companyId,
          databaseId: legacyDb.id,
          key: "legacy_source",
          name: "Legacy Source",
          kind: "relation",
          config: { cardinality: "many" },
          position: 0,
          relationTargetDatabaseId: runbooksDb.id,
          isCanonicalEdgeOwner: false,
          archivedAt: new Date(),
        },
      ])
      .returning();

    archivedPairedColId = legacyCol!.id;

    await db
      .update(recordColumns)
      .set({ pairedColumnId: dealAccountRelCol!.id })
      .where(eq(recordColumns.id, accountDealRelCol!.id));
    await db
      .update(recordColumns)
      .set({ pairedColumnId: accountDealRelCol!.id })
      .where(eq(recordColumns.id, dealAccountRelCol!.id));

    await db.insert(recordColumns).values({
      companyId,
      databaseId: runbooksDb.id,
      key: "legacy_link",
      name: "Legacy Link",
      kind: "relation",
      config: { cardinality: "many" },
      position: 0,
      relationTargetDatabaseId: legacyDb.id,
      pairedColumnId: archivedPairedColId,
      isCanonicalEdgeOwner: true,
    });

    await db.insert(recordViews).values([
      {
        companyId,
        databaseId: accountsDb.id,
        name: "Default Table",
        layout: "table",
        position: 0,
        isDefault: true,
      },
      {
        companyId,
        databaseId: dealsDb.id,
        name: "Deals Board",
        layout: "board",
        position: 0,
        isDefault: true,
      },
    ]);

    await db.insert(records).values([
      { companyId, databaseId: accountsDb.id, title: "Acme", values: {} },
      { companyId, databaseId: accountsDb.id, title: "Beta", values: {} },
      { companyId, databaseId: accountsDb.id, title: "Archived Co", values: {}, archivedAt: new Date() },
      { companyId, databaseId: dealsDb.id, title: "Big Deal", values: {} },
      { companyId, databaseId: incidentsDb.id, title: "SEV-1", values: {} },
      { companyId, databaseId: legacyDb.id, title: "Old Record", values: {} },
    ]);

    void incidentRelCol;
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  function makeActor(overrides: Partial<RecordServiceActor>): RecordServiceActor {
    return {
      actorType: "user",
      actorId: memberUserId,
      userId: memberUserId,
      agentId: null,
      membershipRole: "member",
      ...overrides,
    };
  }

  it("preserves exact permissions, counts, folders, ordering, and relation metadata across actors", async () => {
    const service = recordsService(db);

    const memberRes = await service.listDatabases(
      companyId,
      { includeArchived: false },
      makeActor({ userId: memberUserId, actorId: memberUserId, membershipRole: "member" }),
    );
    expect(memberRes.databases.map((d) => d.path)).toEqual([
      "crm/accounts",
      "crm/deals",
      "finance/empty_ledger",
      "ops/runbooks",
    ]);
    expect(memberRes.folders.map((f) => f.path)).toEqual(["crm", "finance", "ops"]);

    const accounts = memberRes.databases.find((d) => d.path === "crm/accounts")!;
    expect(accounts.recordCount).toBe(2);
    expect(accounts.columns?.find((c) => c.key === "deals")).toMatchObject({
      relationTargetDatabaseId: restrictedUserDbId,
      relationTargetDatabasePath: "crm/deals",
      relationTargetDatabaseName: "Deals",
      pairedColumnKey: "account",
    });
    expect(accounts.columns?.find((c) => c.key === "incidents")).toMatchObject({
      relationTargetDatabaseId: restrictedAgentDbId,
      relationTargetDatabasePath: "ops/incidents",
      relationTargetDatabaseName: "Incidents",
    });

    const deals = memberRes.databases.find((d) => d.path === "crm/deals")!;
    expect(deals.recordCount).toBe(1);
    expect(deals.effectivePermissions).toEqual({
      read: true,
      create: true,
      update: false,
      delete: false,
      manage_schema: false,
    });

    const runbooks = memberRes.databases.find((d) => d.path === "ops/runbooks")!;
    expect(runbooks.id).toBe(openRoleRestrictedDbId);
    expect(runbooks.effectivePermissions).toEqual({
      read: true,
      create: false,
      update: false,
      delete: false,
      manage_schema: false,
    });
    expect(runbooks.columns?.find((c) => c.key === "legacy_link")).toMatchObject({
      relationTargetDatabaseId: archivedDbId,
      relationTargetDatabasePath: "archive/legacy",
      relationTargetDatabaseName: "Legacy",
      pairedColumnId: archivedPairedColId,
      pairedColumnKey: "legacy_source",
    });

    const empty = memberRes.databases.find((d) => d.id === emptyDbId)!;
    expect(empty.recordCount).toBe(0);
    expect(empty.columns).toEqual([]);
    expect(empty.views).toEqual([]);
    expect(empty.defaultViewId).toBeNull();

    const viewerRes = await service.listDatabases(
      companyId,
      { includeArchived: false },
      makeActor({ userId: viewerUserId, actorId: viewerUserId, membershipRole: "viewer" }),
    );
    expect(viewerRes.databases.map((d) => d.path)).toEqual([
      "crm/accounts",
      "finance/empty_ledger",
      "ops/runbooks",
    ]);
    expect(viewerRes.databases[0]?.effectivePermissions).toEqual({
      read: true,
      create: false,
      update: false,
      delete: false,
      manage_schema: false,
    });

    const agentRes = await service.listDatabases(
      companyId,
      { includeArchived: false },
      {
        actorType: "agent",
        actorId: agentId,
        userId: null,
        agentId,
        agentRole: "engineer",
      },
    );
    expect(agentRes.databases.map((d) => d.path)).toEqual([
      "crm/accounts",
      "finance/empty_ledger",
      "ops/incidents",
      "ops/runbooks",
    ]);

    const ownerWithArchived = await service.listDatabases(
      companyId,
      { includeArchived: true },
      makeActor({ userId: ownerUserId, actorId: ownerUserId, membershipRole: "owner" }),
    );
    expect(ownerWithArchived.databases.map((d) => d.path)).toEqual([
      "archive/legacy",
      "crm/accounts",
      "crm/deals",
      "finance/empty_ledger",
      "ops/incidents",
      "ops/runbooks",
    ]);

    const prefixFiltered = await service.listDatabases(
      companyId,
      { includeArchived: false, prefix: "crm" },
      makeActor({ userId: memberUserId, actorId: memberUserId, membershipRole: "member" }),
    );
    expect(prefixFiltered.databases.map((d) => d.path)).toEqual(["crm/accounts", "crm/deals"]);

    const searchFiltered = await service.listDatabases(
      companyId,
      { includeArchived: false, search: "pipeline" },
      makeActor({ userId: memberUserId, actorId: memberUserId, membershipRole: "member" }),
    );
    expect(searchFiltered.databases.map((d) => d.path)).toEqual(["crm/deals"]);
  });

  it("avoids redundant enrichment round trips and skips hydration queries on empty filtered results", async () => {
    const service = recordsService(observedDb);
    const ownerActor = makeActor({
      userId: ownerUserId,
      actorId: ownerUserId,
      membershipRole: "owner",
    });

    capturedSql = [];
    const allActiveAndArchived = await service.listDatabases(
      companyId,
      { includeArchived: true },
      ownerActor,
    );
    expect(allActiveAndArchived.databases.length).toBe(6);
    expect(capturedSql.length).toBe(7);

    capturedSql = [];
    const noActorRes = await service.listDatabases(companyId, { includeArchived: true });
    expect(noActorRes.databases.length).toBe(6);
    expect(capturedSql.length).toBe(6);

    capturedSql = [];
    const emptyPrefix = await service.listDatabases(
      companyId,
      { includeArchived: false, prefix: "nonexistent" },
      ownerActor,
    );
    expect(emptyPrefix.databases).toEqual([]);
    expect(capturedSql.length).toBe(2);

    const req = {
      actor: {
        type: "board" as const,
        userId: memberUserId,
        source: "cloud_tenant" as const,
        isInstanceAdmin: false,
        companyIds: [companyId],
      },
    } as any;
    const resolvedActor = await resolveRecordServiceActor(db, req, companyId);
    expect(resolvedActor.membershipRole).toBe("member");
  });
it("returns the latest active record update time in filtered and unfiltered lists", async () => {
    const service = recordsService(db);
    const [accounts] = await db
      .select()
      .from(recordDatabases)
      .where(and(eq(recordDatabases.companyId, companyId), eq(recordDatabases.path, "crm/accounts")));
    const databaseId = accounts!.id;
    const original = await db.select().from(records).where(eq(records.databaseId, databaseId));
    try {
      await db.update(records)
        .set({ updatedAt: new Date("2026-01-01T00:00:00.000Z") })
        .where(and(eq(records.databaseId, databaseId), eq(records.title, "Acme")));
      await db.update(records)
        .set({ updatedAt: new Date("2026-01-03T00:00:00.000Z") })
        .where(and(eq(records.databaseId, databaseId), eq(records.title, "Beta")));
      await db.update(records)
        .set({ updatedAt: new Date("2026-01-05T00:00:00.000Z") })
        .where(and(eq(records.databaseId, databaseId), eq(records.title, "Archived Co")));

      for (const query of [
        { includeArchived: false },
        { includeArchived: false, prefix: "crm" },
        { includeArchived: false, search: "accounts" },
      ]) {
        const result = await service.listDatabases(companyId, query);
        expect(result.databases.find((d) => d.id === databaseId)).toMatchObject({
          updatedAt: accounts!.updatedAt.toISOString(),
          lastRecordAt: "2026-01-03T00:00:00.000Z",
        });
      }

      for (const query of [
        { includeArchived: false },
        { includeArchived: false, prefix: "finance" },
      ]) {
        const result = await service.listDatabases(companyId, query);
        expect(result.databases.find((d) => d.id === emptyDbId)).toMatchObject({
          lastRecordAt: null,
        });
      }

      await db.update(records)
        .set({ updatedAt: new Date("2026-01-04T00:00:00.000Z") })
        .where(and(eq(records.databaseId, databaseId), eq(records.title, "Acme")));
      const changed = await service.listDatabases(companyId, { includeArchived: false });
      expect(changed.databases.find((d) => d.id === databaseId)).toMatchObject({
        lastRecordAt: "2026-01-04T00:00:00.000Z",
      });
    } finally {
      for (const row of original) {
        await db.update(records).set({ updatedAt: row.updatedAt }).where(eq(records.id, row.id));
      }
    }
  });
});
