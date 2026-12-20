import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authUsers, companies, companyMemberships, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  recordColumns, recordDatabasePermissions, recordDatabases, recordRelations, records,
  type CompanyRecordRow, type Db, type RecordColumnRow, type RecordDatabaseRow,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  RecordGenerationConflictError, RecordPropertiesValidationError,
  type DbOrTx, type RecordServiceActor,
} from "../services/records/common.js";
import { applyRelationOperationsInTx, modifyRecordRelationsInTx } from "../services/records/records-relations.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureTransactionQueries } from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("records-relations batched cross-DB checks and Wave-1 overlap", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;
  let companyId!: string;
  let otherCompanyId!: string;
  let ownerActor!: RecordServiceActor;
  let memberActor!: RecordServiceActor;
  let viewerActor!: RecordServiceActor;
  let sourceDb!: RecordDatabaseRow;
  let targetDbs: RecordDatabaseRow[] = [];
  let restrictedTargetDb!: RecordDatabaseRow;
  let otherCompanyDb!: RecordDatabaseRow;
  let relCols: RecordColumnRow[] = [];
  let restrictedRelCol!: RecordColumnRow;
  let selfRelCol!: RecordColumnRow;
  let textCol!: RecordColumnRow;
  let sourceRecord!: CompanyRecordRow;
  let targetRecords: CompanyRecordRow[] = [];
  let restrictedTargetRecord!: CompanyRecordRow;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-records-rel-perf-");
    db = createDb(tempDb.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });

    const suffix = randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
    const [coA, coB] = await db
      .insert(companies)
      .values([
        { name: `RelPerf Co ${suffix}`, issuePrefix: `RA${suffix.slice(0, 3)}` },
        { name: `RelPerf Other ${suffix}`, issuePrefix: `RB${suffix.slice(0, 3)}` },
      ])
      .returning();
    companyId = coA!.id;
    otherCompanyId = coB!.id;

    const ownerId = `owner-${randomUUID()}`;
    const memberId = `member-${randomUUID()}`;
    const viewerId = `viewer-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values([
      { id: ownerId, name: "Owner", email: `${ownerId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: memberId, name: "Member", email: `${memberId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: viewerId, name: "Viewer", email: `${viewerId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "user", principalId: memberId, membershipRole: "member", status: "active" },
      { companyId, principalType: "user", principalId: viewerId, membershipRole: "viewer", status: "active" },
    ]);
    ownerActor = { actorType: "user", actorId: ownerId, userId: ownerId, agentId: null, isInstanceAdmin: true, membershipRole: "owner" };
    memberActor = { actorType: "user", actorId: memberId, userId: memberId, agentId: null, isInstanceAdmin: false, membershipRole: "member" };
    viewerActor = { actorType: "user", actorId: viewerId, userId: viewerId, agentId: null, isInstanceAdmin: false, membershipRole: "viewer" };

    const insertedDbs = await db
      .insert(recordDatabases)
      .values([
        { companyId, path: "src", name: "Source", singularName: "Source", accessMode: "company_open", createdByUserId: ownerId },
        { companyId, path: "t1", name: "T1", singularName: "T1", accessMode: "company_open", createdByUserId: ownerId },
        { companyId, path: "t2", name: "T2", singularName: "T2", accessMode: "company_open", createdByUserId: ownerId },
        { companyId, path: "t3", name: "T3", singularName: "T3", accessMode: "company_open", createdByUserId: ownerId },
        { companyId, path: "secret", name: "Secret", singularName: "Secret", accessMode: "restricted", createdByUserId: ownerId },
        { companyId: otherCompanyId, path: "other", name: "Other", singularName: "Other", accessMode: "company_open", createdByUserId: ownerId },
      ])
      .returning();
    sourceDb = insertedDbs[0]!;
    targetDbs = insertedDbs.slice(1, 4);
    restrictedTargetDb = insertedDbs[4]!;
    otherCompanyDb = insertedDbs[5]!;

    await db.insert(recordDatabasePermissions).values({
      companyId, databaseId: targetDbs[0]!.id, principalType: "user", principalId: memberId,
      canRead: true, canCreate: true, canUpdate: true, canDelete: false, canManageSchema: false,
    });

    const cols = await db
      .insert(recordColumns)
      .values([
        { companyId, databaseId: sourceDb.id, key: "rel_1", name: "Rel 1", kind: "relation", position: 0, relationTargetDatabaseId: targetDbs[0]!.id, isCanonicalEdgeOwner: true },
        { companyId, databaseId: sourceDb.id, key: "rel_2", name: "Rel 2", kind: "relation", position: 1, relationTargetDatabaseId: targetDbs[1]!.id, isCanonicalEdgeOwner: true },
        { companyId, databaseId: sourceDb.id, key: "rel_3", name: "Rel 3", kind: "relation", position: 2, relationTargetDatabaseId: targetDbs[2]!.id, isCanonicalEdgeOwner: true },
        { companyId, databaseId: sourceDb.id, key: "rel_secret", name: "Secret Rel", kind: "relation", position: 3, relationTargetDatabaseId: restrictedTargetDb.id, isCanonicalEdgeOwner: true },
        { companyId, databaseId: sourceDb.id, key: "rel_self", name: "Self Rel", kind: "relation", position: 4, relationTargetDatabaseId: sourceDb.id, isCanonicalEdgeOwner: true },
        { companyId, databaseId: sourceDb.id, key: "notes", name: "Notes", kind: "text", position: 5 },
      ])
      .returning();
    relCols = cols.slice(0, 3);
    restrictedRelCol = cols[3]!;
    selfRelCol = cols[4]!;
    textCol = cols[5]!;

    const insertedRecords = await db
      .insert(records)
      .values([
        { companyId, databaseId: sourceDb.id, title: "Source Row", position: 0, values: {} },
        { companyId, databaseId: targetDbs[0]!.id, title: "Target 1", position: 0, values: {} },
        { companyId, databaseId: targetDbs[1]!.id, title: "Target 2", position: 0, values: {} },
        { companyId, databaseId: targetDbs[2]!.id, title: "Target 3", position: 0, values: {} },
        { companyId, databaseId: restrictedTargetDb.id, title: "Secret Row", position: 0, values: {} },
        { companyId: otherCompanyId, databaseId: otherCompanyDb.id, title: "Other Co Row", position: 0, values: {} },
      ])
      .returning();
    sourceRecord = insertedRecords[0]!;
    targetRecords = insertedRecords.slice(1, 4);
    restrictedTargetRecord = insertedRecords[4]!;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (db) await db.$client.end({ timeout: 5 }).catch(() => {});
    if (tempDb) await tempDb.cleanup();
  });

  it("batches cross-DB target and permission lookups to 2 queries instead of 2N and runs 0 for same-DB/empty ops", async () => {
    const activeColumns = [...relCols, restrictedRelCol, selfRelCol, textCol];
    const multi = await captureTransactionQueries(db, (wrappedDb) =>
      wrappedDb.transaction((tx) =>
        applyRelationOperationsInTx({
          tx: tx as unknown as DbOrTx, companyId, sourceRecordId: sourceRecord.id, activeColumns, actor: memberActor,
          relations: {
            [relCols[0]!.id]: { mode: "replace", targets: [targetRecords[0]!.id] },
            [relCols[1]!.id]: { mode: "replace", targets: [targetRecords[1]!.id] },
            [relCols[2]!.id]: { mode: "replace", targets: [targetRecords[2]!.id] },
          },
        }),
      ),
    );
    expect(multi.queries.filter((q) => /\bfrom\s+"record_databases"/i.test(q.query))).toHaveLength(1);
    expect(multi.queries.filter((q) => /\bfrom\s+"record_database_permissions"/i.test(q.query))).toHaveLength(1);
    const linked = await db.select({ toId: recordRelations.toRecordId }).from(recordRelations).where(eq(recordRelations.fromRecordId, sourceRecord.id));
    expect(linked).toHaveLength(3);

    const noCrossDb = await captureTransactionQueries(db, (wrappedDb) =>
      wrappedDb.transaction((tx) =>
        applyRelationOperationsInTx({
          tx: tx as unknown as DbOrTx, companyId, sourceRecordId: sourceRecord.id, activeColumns, actor: memberActor,
          relations: {
            [selfRelCol.id]: { mode: "replace", targets: [sourceRecord.id] },
            [relCols[0]!.id]: { mode: "replace", targets: [] },
          },
        }),
      ),
    );
    expect(noCrossDb.queries.filter((q) => /\bfrom\s+"record_databases"/i.test(q.query))).toHaveLength(0);
    expect(noCrossDb.queries.filter((q) => /\bfrom\s+"record_database_permissions"/i.test(q.query))).toHaveLength(0);
  });

  it("preserves 403/400 error ordering, restricted UUID-only removal, and cross-company isolation", async () => {
    const activeColumns = [...relCols, restrictedRelCol, selfRelCol, textCol];
    const runApply = (actor: RecordServiceActor, relations: Parameters<typeof applyRelationOperationsInTx>[0]["relations"], cols = activeColumns) =>
      db.transaction((tx) =>
        applyRelationOperationsInTx({ tx: tx as unknown as DbOrTx, companyId, sourceRecordId: sourceRecord.id, activeColumns: cols, actor, relations }),
      );

    await runApply(ownerActor, { [restrictedRelCol.id]: { mode: "replace", targets: [restrictedTargetRecord.id] } });
    await expect(runApply(memberActor, { [restrictedRelCol.id]: { mode: "patch", add: [restrictedTargetRecord.id], remove: [] } })).rejects.toMatchObject({ status: 403 });
    await expect(
      runApply(memberActor, {
        [relCols[0]!.id]: { mode: "replace", targets: [randomUUID()] },
        [restrictedRelCol.id]: { mode: "replace", targets: [restrictedTargetRecord.id] },
      }),
    ).rejects.toBeInstanceOf(RecordPropertiesValidationError);
    await expect(runApply(memberActor, { [restrictedRelCol.id]: { mode: "patch", add: [], remove: [randomUUID()] } })).rejects.toBeInstanceOf(RecordPropertiesValidationError);
    await runApply(memberActor, { [restrictedRelCol.id]: { mode: "patch", add: [], remove: [restrictedTargetRecord.id] } });

    const foreignCol: RecordColumnRow = { ...relCols[0]!, relationTargetDatabaseId: otherCompanyDb.id };
    await expect(runApply(memberActor, { [foreignCol.id]: { mode: "replace", targets: ["Other Co Row"] } }, [foreignCol])).rejects.toBeInstanceOf(RecordPropertiesValidationError);
  });

  it("overlaps Wave-1 permission and column reads in modifyRecordRelationsInTx and enforces auth before 409/400", async () => {
    const [freshSource] = await db.select().from(records).where(eq(records.id, sourceRecord.id));
    const runModify = (actor: RecordServiceActor, input: Parameters<typeof modifyRecordRelationsInTx>[0]["input"]) =>
      db.transaction((tx) =>
        modifyRecordRelationsInTx({ tx: tx as unknown as DbOrTx, companyId, database: sourceDb, recordRow: freshSource!, input, action: "add", actor }),
      );

    await expect(runModify(viewerActor, { column: "nonexistent", targetRecords: [], expectedGeneration: 999 })).rejects.toMatchObject({ status: 403 });
    await expect(runModify(memberActor, { column: relCols[0]!.key, targetRecords: [targetRecords[0]!.id], expectedGeneration: 999 })).rejects.toBeInstanceOf(RecordGenerationConflictError);
    await expect(runModify(memberActor, { column: textCol.key, targetRecords: [targetRecords[0]!.id] })).rejects.toMatchObject({ status: 400 });

    let permInFlight = false;
    let colsInFlight = false;
    let overlapped = false;
    let releaseHold: (() => void) | null = null;
    const hold = (onDone: () => void) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => { onDone(); resolve(); }, 40);
        releaseHold = () => { clearTimeout(timer); onDone(); resolve(); };
      });

    const updated = await db.transaction(async (rawTx) => {
      const txClient = (rawTx as unknown as { session?: { client?: { unsafe: (...args: unknown[]) => unknown } } }).session?.client;
      const origUnsafe = txClient!.unsafe.bind(txClient);
      txClient!.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
        if (typeof query === "string" && !overlapped) {
          const isPerm = /\bfrom\s+"record_database_permissions"/i.test(query);
          const isCols = /\bfrom\s+"record_columns"/i.test(query);
          if (isPerm || isCols) {
            if ((isPerm && colsInFlight) || (isCols && permInFlight)) {
              overlapped = true;
              releaseHold?.();
              return origUnsafe(query, params, opts);
            }
            if (isPerm) permInFlight = true;
            else colsInFlight = true;
            const pending = origUnsafe(query, params, opts) as { values: () => Promise<unknown> };
            const wait = hold(() => { if (isPerm) permInFlight = false; else colsInFlight = false; });
            return { values: async () => { await wait; return pending.values(); } };
          }
        }
        return origUnsafe(query, params, opts);
      };
      try {
        return await modifyRecordRelationsInTx({
          tx: rawTx as unknown as DbOrTx, companyId, database: sourceDb, recordRow: freshSource!,
          input: { column: relCols[0]!.key, targetRecords: [targetRecords[0]!.id] }, action: "add", actor: memberActor,
        });
      } finally {
        txClient!.unsafe = origUnsafe;
      }
    });

    expect(overlapped).toBe(true);
    expect(updated.generation).toBe(freshSource!.generation + 1);
  });
});
