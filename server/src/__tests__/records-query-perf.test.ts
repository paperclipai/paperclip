import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authUsers,
  companies,
  companyMemberships,
  createDb,
  documents,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issues,
  recordColumns,
  recordDatabases,
  recordIssueLinks,
  recordRelations,
  recordRequirements,
  records,
  requirements,
  type Db,
} from "@paperclipai/db";
import { listRecords, queryRecords } from "../services/records/records-query.js";
import { hydrateCompanyRecordDetailInTx } from "../services/records/records-hydrate.js";
import { batchHydrateRecords } from "../services/records/records-batch-hydrate.js";
import { listRecordRequirements } from "../services/coordination/record-requirements.js";
import type { RecordServiceActor } from "../services/records/common.js";
import { errorHandler } from "../middleware/error-handler.js";
import { recordRoutes } from "../routes/records.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

describeEmbeddedPostgres("records-query SQL fast path", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;
  let companyId!: string;
  let ownerUserId!: string;
  let memberUserId!: string;
  let databaseId!: string;
  let targetsDatabaseId!: string;
  let itemsDatabaseRow!: typeof recordDatabases.$inferSelect;
  let alphaRecordRow!: typeof records.$inferSelect;
  let betaRecordId!: string;
  let gammaRecordId!: string;
  let targetOneId!: string;
  let targetTwoId!: string;
  let targetTwoUuidKey!: string;
  let targetArchivedId!: string;
  let relationColId!: string;
  let actor!: RecordServiceActor;
  let restrictedActor!: RecordServiceActor;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-records-query-perf-");
    db = createDb(tempDb.connectionString, {
      maxConnections: 1,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });

    const suffix = randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
    const [company] = await db
      .insert(companies)
      .values({ name: `Records Query Co ${suffix}`, issuePrefix: `RQ${suffix.slice(0, 3)}` })
      .returning();
    companyId = company!.id;

    ownerUserId = `user-owner-${randomUUID()}`;
    memberUserId = `user-member-${randomUUID()}`;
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
    ]);
    actor = {
      actorType: "user",
      actorId: ownerUserId,
      userId: ownerUserId,
      agentId: null,
      isInstanceAdmin: true,
      membershipRole: "owner",
    };
    restrictedActor = {
      actorType: "user",
      actorId: memberUserId,
      userId: memberUserId,
      agentId: null,
      isInstanceAdmin: false,
      membershipRole: "member",
    };

    const [database] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "items",
        name: "Items",
        singularName: "Item",
        accessMode: "company_open",
        createdByUserId: ownerUserId,
      })
      .returning();
    itemsDatabaseRow = database!;
    databaseId = database!.id;

    const [targetsDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: "targets",
        name: "Targets",
        singularName: "Target",
        accessMode: "restricted",
        createdByUserId: ownerUserId,
      })
      .returning();
    targetsDatabaseId = targetsDb!.id;

    const [relCol] = await db
      .insert(recordColumns)
      .values({
        companyId,
        databaseId,
        key: "target_ref",
        name: "Target Ref",
        kind: "relation",
        position: 0,
        relationTargetDatabaseId: targetsDatabaseId,
        isCanonicalEdgeOwner: true,
      })
      .returning();
    relationColId = relCol!.id;

    const [doc] = await db
      .insert(documents)
      .values({
        companyId,
        title: "Alpha Body",
        format: "markdown",
        latestBody: "Contains secret needle keyword inside document body",
      })
      .returning();

    const insertedItems = await db
      .insert(records)
      .values([
        {
          companyId,
          databaseId,
          title: "Alpha Item",
          documentId: doc!.id,
          position: 0,
          values: {},
        },
        {
          companyId,
          databaseId,
          title: "Beta Item",
          position: 1,
          values: {},
        },
        {
          companyId,
          databaseId,
          title: "Gamma Item",
          position: 2,
          values: {},
        },
      ])
      .returning();
    alphaRecordRow = insertedItems.find((r) => r.title === "Alpha Item")!;
    betaRecordId = insertedItems.find((r) => r.title === "Beta Item")!.id;
    gammaRecordId = insertedItems.find((r) => r.title === "Gamma Item")!.id;

    targetTwoUuidKey = randomUUID();
    const insertedTargets = await db
      .insert(records)
      .values([
        {
          companyId,
          databaseId: targetsDatabaseId,
          title: "Target One",
          recordKey: "TGT-1",
          position: 0,
          values: {},
        },
        {
          companyId,
          databaseId: targetsDatabaseId,
          title: "Target Two",
          recordKey: targetTwoUuidKey,
          position: 1,
          values: {},
        },
        {
          companyId,
          databaseId: targetsDatabaseId,
          title: "Target Archived",
          recordKey: "TGT-3",
          position: 2,
          archivedAt: new Date("2025-01-01T00:00:00.000Z"),
          values: {},
        },
      ])
      .returning();
    targetOneId = insertedTargets.find((r) => r.title === "Target One")!.id;
    targetTwoId = insertedTargets.find((r) => r.title === "Target Two")!.id;
    targetArchivedId = insertedTargets.find((r) => r.title === "Target Archived")!.id;

    await db.insert(recordRelations).values([
      {
        companyId,
        canonicalColumnId: relationColId,
        fromRecordId: alphaRecordRow.id,
        toRecordId: targetOneId,
        fromPosition: 0,
        toPosition: 0,
      },
      {
        companyId,
        canonicalColumnId: relationColId,
        fromRecordId: betaRecordId,
        toRecordId: targetTwoId,
        fromPosition: 0,
        toPosition: 0,
      },
      {
        companyId,
        canonicalColumnId: relationColId,
        fromRecordId: gammaRecordId,
        toRecordId: targetArchivedId,
        fromPosition: 0,
        toPosition: 0,
      },
    ]);

    const [linkedIssue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "Linked Task",
        status: "todo",
        priority: "medium",
        identifier: `RQ-1`,
      })
      .returning();
    await db.insert(recordIssueLinks).values({
      companyId,
      recordId: alphaRecordRow.id,
      issueId: linkedIssue!.id,
      relationship: "related",
    });

    const [reqRow] = await db
      .insert(requirements)
      .values({
        companyId,
        key: "alpha_has_title",
        title: "Alpha has title",
        kind: "state",
        scope: "reusable",
        strength: "required",
        ownerDatabaseId: databaseId,
        predicate: {
          kind: "record",
          recordId: "self",
          cel: 'title != ""',
        },
      })
      .returning();
    await db.insert(recordRequirements).values({
      companyId,
      recordId: alphaRecordRow.id,
      requirementId: reqRow!.id,
      position: 0,
      scopeFinalized: true,
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (db) {
      await db.$client.end({ timeout: 5 }).catch(() => {});
    }
    if (tempDb) {
      await tempDb.cleanup();
    }
  });

  it("omits LEFT JOIN documents and uses a literal LIMIT when search is empty", async () => {
    const { result, queries } = await captureClientQueries(db, () =>
      queryRecords(
        db,
        companyId,
        "items",
        { filters: [], sorts: [], includeBody: false, includeArchived: false, limit: 2 },
        actor,
      ),
    );

    expect(result.totalCount).toBe(3);
    expect(result.records.map((r) => r.title)).toEqual(["Alpha Item", "Beta Item"]);
    expect(result.nextCursor).not.toBeNull();

    const recordQueries = queries.filter((q) => /\bfrom\s+"records"(?=\s|$)/i.test(q.query));
    expect(recordQueries.length).toBeGreaterThanOrEqual(2);
    for (const q of recordQueries) {
      expect(q.query.toLowerCase()).not.toContain('join "documents"');
    }

    const rowsQuery = recordQueries.find((q) => /\border by\b/i.test(q.query));
    expect(rowsQuery).toBeDefined();
    expect(rowsQuery!.query).toMatch(/\blimit\s+3\b/i);
    expect(rowsQuery!.query).not.toMatch(/\blimit\s+\$\d+/i);

    const page2 = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 2,
        cursor: result.nextCursor!,
      },
      actor,
    );
    expect(page2.totalCount).toBe(3);
    expect(page2.records.map((r) => r.title)).toEqual(["Gamma Item"]);
    expect(page2.nextCursor).toBeNull();
  });

  it("joins documents when search is non-empty and matches document body", async () => {
    const { result, queries } = await captureClientQueries(db, () =>
      queryRecords(
        db,
        companyId,
        "items",
        {
          search: "needle",
          filters: [],
          sorts: [],
          includeBody: false,
          includeArchived: false,
          limit: 10,
        },
        actor,
      ),
    );

    expect(result.totalCount).toBe(1);
    expect(result.records.map((r) => r.title)).toEqual(["Alpha Item"]);

    const recordQueries = queries.filter((q) => /\bfrom\s+"records"(?=\s|$)/i.test(q.query));
    expect(recordQueries.length).toBe(1);
    for (const q of recordQueries) {
      expect(q.query.toLowerCase()).toContain('left join "documents"');
    }
  });

  it("skips count(*) query when offset=0 and rows <= limit, while keeping exact totalCount", async () => {
    const singlePage = await captureClientQueries(db, () =>
      queryRecords(
        db,
        companyId,
        "items",
        { filters: [], sorts: [], includeBody: false, includeArchived: false, limit: 10 },
        actor,
      ),
    );
    expect(singlePage.result.totalCount).toBe(3);
    expect(singlePage.result.nextCursor).toBeNull();
    expect(
      singlePage.queries.filter((q) => /\bcount\(\*\)/i.test(q.query) && /\bfrom\s+"records"/i.test(q.query)),
    ).toHaveLength(0);

    const exactLimitPage = await captureClientQueries(db, () =>
      queryRecords(
        db,
        companyId,
        "items",
        { filters: [], sorts: [], includeBody: false, includeArchived: false, limit: 3 },
        actor,
      ),
    );
    expect(exactLimitPage.result.totalCount).toBe(3);
    expect(exactLimitPage.result.nextCursor).toBeNull();
    expect(
      exactLimitPage.queries.filter((q) => /\bcount\(\*\)/i.test(q.query) && /\bfrom\s+"records"/i.test(q.query)),
    ).toHaveLength(0);

    const hasMorePage = await captureClientQueries(db, () =>
      queryRecords(
        db,
        companyId,
        "items",
        { filters: [], sorts: [], includeBody: false, includeArchived: false, limit: 2 },
        actor,
      ),
    );
    expect(hasMorePage.result.totalCount).toBe(3);
    expect(hasMorePage.result.nextCursor).not.toBeNull();
    expect(
      hasMorePage.queries.filter((q) => /\bcount\(\*\)/i.test(q.query) && /\bfrom\s+"records"/i.test(q.query)),
    ).toHaveLength(1);
  });

  it("uses UUID fast-path for relation filters while preserving cross-DB read permission checks and non-UUID fallback", async () => {
    const eqUuid = await captureClientQueries(db, () =>
      queryRecords(
        db,
        companyId,
        "items",
        {
          filters: [{ field: "target_ref", operator: "eq", value: targetOneId }],
          sorts: [],
          includeBody: false,
          includeArchived: false,
          limit: 10,
        },
        actor,
      ),
    );
    expect(eqUuid.result.records.map((r) => r.title)).toEqual(["Alpha Item"]);
    expect(eqUuid.result.totalCount).toBe(1);
    expect(
      eqUuid.queries.filter((q) => /\bfrom\s+"records"(?=\s|$)/i.test(q.query)),
    ).toHaveLength(1);

    // UUID-shaped recordKey on a readable target still matches without an extra resolver query
    const eqUuidKey = await captureClientQueries(db, () =>
      queryRecords(
        db,
        companyId,
        "items",
        {
          filters: [{ field: "target_ref", operator: "eq", value: targetTwoUuidKey }],
          sorts: [],
          includeBody: false,
          includeArchived: false,
          limit: 10,
        },
        actor,
      ),
    );
    expect(eqUuidKey.result.records.map((r) => r.title)).toEqual(["Beta Item"]);
    expect(
      eqUuidKey.queries.filter((q) => /\bfrom\s+"records"(?=\s|$)/i.test(q.query)),
    ).toHaveLength(1);

    const neqUuidKey = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "neq", value: targetTwoUuidKey }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      actor,
    );
    expect(neqUuidKey.records.map((r) => r.title)).toEqual(["Alpha Item", "Gamma Item"]);

    // Cross-DB unauthorized actor cannot probe a UUID-shaped recordKey on an unreadable target DB
    const unauthorizedUuidKeyProbe = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "eq", value: targetTwoUuidKey }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      restrictedActor,
    );
    expect(unauthorizedUuidKeyProbe.records).toHaveLength(0);

    const inUuid = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "in", value: [targetOneId, targetTwoId] }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      actor,
    );
    expect(inUuid.records.map((r) => r.title)).toEqual(["Alpha Item", "Beta Item"]);

    const neqUuid = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "neq", value: targetOneId }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      actor,
    );
    expect(neqUuid.records.map((r) => r.title)).toEqual(["Beta Item", "Gamma Item"]);

    const notInUuid = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "not_in", value: [targetOneId, targetTwoId] }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      actor,
    );
    expect(notInUuid.records.map((r) => r.title)).toEqual(["Gamma Item"]);

    // Archived target UUID and wrong-database UUID must not match
    const archivedEq = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "eq", value: targetArchivedId }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      actor,
    );
    expect(archivedEq.records).toHaveLength(0);

    const wrongDbEq = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "eq", value: alphaRecordRow.id }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      actor,
    );
    expect(wrongDbEq.records).toHaveLength(0);

    // Memoization across multiple relation filters targeting the same database
    const multiFilter = await captureClientQueries(db, () =>
      queryRecords(
        db,
        companyId,
        "items",
        {
          filters: [
            { field: "target_ref", operator: "in", value: [targetOneId, targetTwoId] },
            { field: "target_ref", operator: "neq", value: targetTwoId },
          ],
          sorts: [],
          includeBody: false,
          includeArchived: false,
          limit: 10,
        },
        actor,
      ),
    );
    expect(multiFilter.result.records.map((r) => r.title)).toEqual(["Alpha Item"]);
    const targetDbLookups = multiFilter.queries.filter(
      (q) =>
        /\bfrom\s+"record_databases"/i.test(q.query) &&
        q.params.includes(targetsDatabaseId),
    );
    expect(targetDbLookups).toHaveLength(1);

    // Non-UUID title token still resolves for authorized actor
    const titleFilter = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "eq", value: "Target One" }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      actor,
    );
    expect(titleFilter.records.map((r) => r.title)).toEqual(["Alpha Item"]);

    // Cross-DB unauthorized actor cannot probe target title/recordKey
    const unauthorizedTitleProbe = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "eq", value: "Target One" }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      restrictedActor,
    );
    expect(unauthorizedTitleProbe.records).toHaveLength(0);

    // Cross-DB unauthorized actor with known UUID still gets redacted relation parity
    const unauthorizedUuidFilter = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "target_ref", operator: "eq", value: targetOneId }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      restrictedActor,
    );
    expect(unauthorizedUuidFilter.records.map((r) => r.title)).toEqual(["Alpha Item"]);
    expect(unauthorizedUuidFilter.records[0]!.relationsByColumnId?.[relationColId]).toEqual([
      expect.objectContaining({
        id: targetOneId,
        title: "Private record",
        redacted: true,
      }),
    ]);
  });

  it("hydrateCompanyRecordDetailInTx returns full detail without duplicate document or issue-count queries", async () => {
    const { result, queries } = await captureClientQueries(db, () =>
      hydrateCompanyRecordDetailInTx({
        tx: db,
        companyId,
        database: itemsDatabaseRow,
        recordRow: alphaRecordRow,
        actor,
      }),
    );

    expect(result.id).toBe(alphaRecordRow.id);
    expect(result.hasBody).toBe(true);
    expect(result.body).toBe("Contains secret needle keyword inside document body");
    expect(result.document?.body).toBe("Contains secret needle keyword inside document body");
    expect(result.linkedIssueCount).toBe(1);
    expect(result.linkedIssues).toHaveLength(1);
    expect(result.linkedIssues[0]!.title).toBe("Linked Task");
    expect(result.relationsByColumnId?.[relationColId]).toEqual([
      expect.objectContaining({ id: targetOneId, title: "Target One" }),
    ]);
    expect(result.databaseAccessMode).toBe("company_open");
    expect(result.effectivePermissions?.read).toBe(true);

    const docQueries = queries.filter((q) => /\bfrom\s+"documents"/i.test(q.query));
    expect(docQueries).toHaveLength(1);
    const issueLinkQueries = queries.filter((q) => /\bfrom\s+"record_issue_links"/i.test(q.query));
    expect(issueLinkQueries).toHaveLength(1);
  });

  it("listRecordRequirements avoids transaction when empty, hydrates when non-empty, and enforces permission denial", async () => {
    const empty = await captureClientQueries(db, () =>
      listRecordRequirements(db, companyId, betaRecordId, actor),
    );
    expect(empty.result).toEqual([]);
    expect(empty.queries.some((q) => /^\s*(begin|commit)\b/i.test(q.query))).toBe(false);

    const nonEmpty = await listRecordRequirements(db, companyId, alphaRecordRow.id, actor);
    expect(nonEmpty).toHaveLength(1);
    expect(nonEmpty[0]!.requirement.key).toBe("alpha_has_title");
    expect(nonEmpty[0]!.outcome).toBe("met");

    await expect(
      listRecordRequirements(db, companyId, targetOneId, restrictedActor),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("batchHydrateRecords hydrates records and databases in batched queries with exact 403/404/archived/cross-company parity", async () => {
    const missingRecordId = randomUUID();
    const missingDbId = randomUUID();

    // 1) Owner reads active + archived records across 2 databases in one batched call.
    const { result: ownerBatch, queries: ownerQueries } = await captureClientQueries(db, () =>
      batchHydrateRecords(
        db,
        companyId,
        {
          recordIds: [alphaRecordRow.id, betaRecordId, targetOneId, targetArchivedId, missingRecordId],
          databaseIds: [databaseId, missingDbId],
          includeArchived: true,
        },
        actor,
      ),
    );

    expect(ownerBatch.records.map((r) => r.id)).toEqual([
      alphaRecordRow.id,
      betaRecordId,
      targetOneId,
      targetArchivedId,
    ]);
    expect(ownerBatch.redactedRecordIds).toEqual([]);
    expect(ownerBatch.missingRecordIds).toEqual([missingRecordId]);
    expect(ownerBatch.databases.map((d) => d.id).sort()).toEqual(
      [databaseId, targetsDatabaseId].sort(),
    );
    expect(ownerBatch.redactedDatabaseIds).toEqual([]);
    expect(ownerBatch.missingDatabaseIds).toEqual([missingDbId]);

    const alphaHydrated = ownerBatch.records.find((r) => r.id === alphaRecordRow.id)!;
    expect(alphaHydrated.hasBody).toBe(true);
    expect(alphaHydrated.body).toBe("Contains secret needle keyword inside document body");
    expect(alphaHydrated.linkedIssueCount).toBe(1);
    expect(alphaHydrated.linkedIssues).toHaveLength(1);
    expect(alphaHydrated.relationsByColumnId?.[relationColId]).toEqual([
      expect.objectContaining({ id: targetOneId, title: "Target One" }),
    ]);

    // Ensure records & databases were queried in bulk, not N+1 per record.
    const recordSelectQueries = ownerQueries.filter(
      (q) => /\bfrom\s+"records"(?=\s|$)/i.test(q.query) && !/\bcount\(\*\)/i.test(q.query),
    );
    expect(recordSelectQueries.length).toBeGreaterThan(0);
    expect(recordSelectQueries.length).toBeLessThanOrEqual(2);

    // 2) includeArchived: false omits archived records as missing (matching GET /records/:id 404).
    const activeOnly = await batchHydrateRecords(
      db,
      companyId,
      {
        recordIds: [alphaRecordRow.id, targetArchivedId],
        databaseIds: [],
        includeArchived: false,
      },
      actor,
    );
    expect(activeOnly.records.map((r) => r.id)).toEqual([alphaRecordRow.id]);
    expect(activeOnly.missingRecordIds).toEqual([targetArchivedId]);

    // 3) Restricted actor sees open records, gets restricted records in redactedRecordIds,
    //    and NEVER leaks the restricted database when not explicitly requested.
    const restrictedBatch = await batchHydrateRecords(
      db,
      companyId,
      {
        recordIds: [alphaRecordRow.id, targetOneId, missingRecordId],
        databaseIds: [databaseId],
        includeArchived: true,
      },
      restrictedActor,
    );
    expect(restrictedBatch.records.map((r) => r.id)).toEqual([alphaRecordRow.id]);
    expect(restrictedBatch.redactedRecordIds).toEqual([targetOneId]);
    expect(restrictedBatch.missingRecordIds).toEqual([missingRecordId]);
    expect(restrictedBatch.databases.map((d) => d.id)).toEqual([databaseId]);
    expect(restrictedBatch.redactedDatabaseIds).toEqual([]);
    expect(restrictedBatch.records[0]!.relationsByColumnId?.[relationColId]).toEqual([
      expect.objectContaining({
        id: targetOneId,
        title: "Private record",
        redacted: true,
      }),
    ]);

    // Explicitly requesting the restricted database reports it in redactedDatabaseIds.
    const restrictedExplicitDb = await batchHydrateRecords(
      db,
      companyId,
      {
        recordIds: [],
        databaseIds: [targetsDatabaseId],
        includeArchived: true,
      },
      restrictedActor,
    );
    expect(restrictedExplicitDb.databases).toEqual([]);
    expect(restrictedExplicitDb.redactedDatabaseIds).toEqual([targetsDatabaseId]);

    // 4) Archived database parity: active records in an archived database are
    //    missing when includeArchived=false, returned when includeArchived=true,
    //    and archived database details are never returned (matching getDatabase).
    const [archivedDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        path: `archived-batch-db-${randomUUID().slice(0, 6)}`,
        name: "Archived Batch DB",
        accessMode: "company_open",
        archivedAt: new Date(),
      })
      .returning();
    const [recordInArchivedDb] = await db
      .insert(records)
      .values({
        companyId,
        databaseId: archivedDb!.id,
        title: "Active Row In Archived DB",
        values: {},
      })
      .returning();

    const archivedDbExcluded = await batchHydrateRecords(
      db,
      companyId,
      {
        recordIds: [recordInArchivedDb!.id],
        databaseIds: [archivedDb!.id],
        includeArchived: false,
      },
      actor,
    );
    expect(archivedDbExcluded.records).toEqual([]);
    expect(archivedDbExcluded.missingRecordIds).toEqual([recordInArchivedDb!.id]);
    expect(archivedDbExcluded.databases).toEqual([]);
    expect(archivedDbExcluded.missingDatabaseIds).toEqual([archivedDb!.id]);

    const archivedDbIncluded = await batchHydrateRecords(
      db,
      companyId,
      {
        recordIds: [recordInArchivedDb!.id],
        databaseIds: [],
        includeArchived: true,
      },
      actor,
    );
    expect(archivedDbIncluded.records.map((r) => r.id)).toEqual([recordInArchivedDb!.id]);
    expect(archivedDbIncluded.databases).toEqual([]);
    expect(archivedDbIncluded.missingDatabaseIds).toEqual([archivedDb!.id]);
  });

  it("POST /companies/:companyId/records/batch-hydrate enforces company access, validation bounds, and returns batched payload", async () => {
    const otherCompanyId = randomUUID();
    const createApp = (actorObj: express.Request["actor"]) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = actorObj;
        next();
      });
      app.use("/api", recordRoutes(db));
      app.use(errorHandler);
      return app;
    };

    const ownerApp = createApp({
      type: "board",
      userId: ownerUserId,
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: false,
    });

    // Happy path
    const okRes = await request(ownerApp)
      .post(`/api/companies/${companyId}/records/batch-hydrate`)
      .send({
        recordIds: [alphaRecordRow.id, betaRecordId],
        databaseIds: [databaseId],
        includeArchived: true,
      })
      .expect(200);
    expect(okRes.body.records.map((r: { id: string }) => r.id)).toEqual([
      alphaRecordRow.id,
      betaRecordId,
    ]);
    expect(okRes.body.databases.map((d: { id: string }) => d.id)).toEqual([databaseId]);

    // Cross-company denial (403)
    await request(ownerApp)
      .post(`/api/companies/${otherCompanyId}/records/batch-hydrate`)
      .send({ recordIds: [alphaRecordRow.id] })
      .expect(403);

    // Validation: >50 UUIDs rejected (400)
    await request(ownerApp)
      .post(`/api/companies/${companyId}/records/batch-hydrate`)
      .send({ recordIds: Array.from({ length: 51 }, () => randomUUID()) })
      .expect(400);

    // Validation: non-UUID rejected (400)
    await request(ownerApp)
      .post(`/api/companies/${companyId}/records/batch-hydrate`)
      .send({ recordIds: ["not-a-uuid"] })
      .expect(400);
  });

  it("overlaps rowsQuery with permission and active-column reads on default and paginated loads", async () => {
    const client = db.$client as unknown as { unsafe: (...args: unknown[]) => unknown };
    const origUnsafe = client.unsafe.bind(client);

    const observeWaveOverlap = async <T>(fn: () => Promise<T>) => {
      let columnsInFlight = false;
      let rowsInFlight = false;
      let rowsOverlappedColumns = false;
      let countOverlappedColumns = false;
      let releaseHold: (() => void) | null = null;
      const queries: string[] = [];

      const holdUntilRelease = (onDone: () => void) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            onDone();
            resolve();
          }, 35);
          releaseHold = () => {
            clearTimeout(timer);
            onDone();
            resolve();
          };
        });

      client.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
        if (typeof query === "string") {
          queries.push(query);
          const isColumnsQuery = /\bfrom\s+"record_columns"/i.test(query);
          const isRecordsRowsQuery =
            /\bfrom\s+"records"(?=\s|$)/i.test(query) && /\border by\b/i.test(query);
          const isRecordsCountQuery =
            /\bfrom\s+"records"(?=\s|$)/i.test(query) && /\bcount\(\*\)/i.test(query);

          if (isColumnsQuery) {
            if (rowsInFlight) {
              rowsOverlappedColumns = true;
              releaseHold?.();
              return origUnsafe(query, params, opts);
            }
            columnsInFlight = true;
            const pending = origUnsafe(query, params, opts) as { values: () => Promise<unknown> };
            const wait = holdUntilRelease(() => {
              columnsInFlight = false;
            });
            return {
              values: async () => {
                await wait;
                return pending.values();
              },
            };
          }

          if (isRecordsRowsQuery) {
            if (columnsInFlight) {
              rowsOverlappedColumns = true;
              releaseHold?.();
              return origUnsafe(query, params, opts);
            }
            rowsInFlight = true;
            const pending = origUnsafe(query, params, opts) as { values: () => Promise<unknown> };
            const wait = holdUntilRelease(() => {
              rowsInFlight = false;
            });
            return {
              values: async () => {
                await wait;
                return pending.values();
              },
            };
          }

          if (isRecordsCountQuery && (columnsInFlight || rowsInFlight)) {
            countOverlappedColumns = true;
          }
        }
        return origUnsafe(query, params, opts);
      };

      try {
        const result = await fn();
        return {
          result,
          queries,
          rowsStartedDuringColumns: rowsOverlappedColumns,
          countStartedDuringColumns: countOverlappedColumns,
        };
      } finally {
        client.unsafe = origUnsafe;
      }
    };

    const page1 = await observeWaveOverlap(() =>
      queryRecords(
        db,
        companyId,
        "items",
        {
          filters: [],
          sorts: [{ field: "title", direction: "desc" }],
          includeBody: false,
          includeArchived: false,
          limit: 2,
        },
        restrictedActor,
      ),
    );
    expect(page1.rowsStartedDuringColumns).toBe(true);
    expect(page1.countStartedDuringColumns).toBe(false);
    expect(page1.result.totalCount).toBe(3);
    expect(page1.result.records.map((r) => r.title)).toEqual(["Gamma Item", "Beta Item"]);
    expect(page1.result.nextCursor).not.toBeNull();

    const page2 = await observeWaveOverlap(() =>
      queryRecords(
        db,
        companyId,
        "items",
        {
          filters: [],
          sorts: [{ field: "title", direction: "desc" }],
          includeBody: false,
          includeArchived: false,
          limit: 2,
          cursor: page1.result.nextCursor!,
        },
        restrictedActor,
      ),
    );
    expect(page2.rowsStartedDuringColumns).toBe(true);
    expect(page2.countStartedDuringColumns).toBe(true);
    expect(page2.result.totalCount).toBe(3);
    expect(page2.result.records.map((r) => r.title)).toEqual(["Alpha Item"]);
    expect(page2.result.nextCursor).toBeNull();
    const page2RowsSql = page2.queries.find(
      (q) => /\bfrom\s+"records"(?=\s|$)/i.test(q) && /\border by\b/i.test(q),
    );
    expect(page2RowsSql).toMatch(/\boffset\s+2\b/i);
    expect(page2RowsSql).not.toMatch(/\boffset\s+\$\d+/i);

    const listed = await observeWaveOverlap(() =>
      listRecords(
        db,
        companyId,
        "items",
        { includeBody: false, includeArchived: false, limit: 2 },
        restrictedActor,
      ),
    );
    expect(listed.rowsStartedDuringColumns).toBe(true);
    expect(listed.result.totalCount).toBe(3);
    expect(listed.result.records.map((r) => r.title)).toEqual(["Alpha Item", "Beta Item"]);
    expect(listed.result.nextCursor).not.toBeNull();
  });

  it("fails closed with 403 and zero unhandled rejections when unauthorized on overlapped queryRecords", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const client = db.$client as unknown as { unsafe: (...args: unknown[]) => unknown };
    const origUnsafe = client.unsafe.bind(client);
    client.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
      if (
        typeof query === "string" &&
        (/\bfrom\s+"record_columns"/i.test(query) || /\bfrom\s+"records"(?=\s|$)/i.test(query))
      ) {
        return {
          values: () =>
            new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error("simulated concurrent query error")), 10);
            }),
        };
      }
      return origUnsafe(query, params, opts);
    };

    try {
      await expect(
        queryRecords(
          db,
          companyId,
          "targets",
          { filters: [], sorts: [], includeBody: false, includeArchived: false, limit: 10 },
          restrictedActor,
        ),
      ).rejects.toMatchObject({ status: 403 });

      await expect(
        queryRecords(
          db,
          companyId,
          "targets",
          {
            filters: [],
            sorts: [],
            includeBody: false,
            includeArchived: false,
            limit: 10,
            cursor: "not-a-valid-cursor",
          },
          restrictedActor,
        ),
      ).rejects.toMatchObject({ status: 403 });

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      client.unsafe = origUnsafe;
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
