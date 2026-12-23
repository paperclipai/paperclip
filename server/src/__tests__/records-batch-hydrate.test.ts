import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assets,
  authUsers,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  recordAttachments,
  recordColumns,
  recordDatabases,
  recordRelations,
  records,
  type Db,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { batchHydrateRecords } from "../services/records/records-batch-hydrate.js";
import { hydrateCompanyRecordDetailInTx } from "../services/records/records-hydrate.js";
import type { RecordServiceActor } from "../services/records/common.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

describeEmbeddedPostgres("batchHydrateRecords multi-database query collapse", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;
  let companyId!: string;
  let ownerActor!: RecordServiceActor;
  let restrictedActor!: RecordServiceActor;
  const dbIds: string[] = [];
  const recIds: string[] = [];
  const relColIds: string[] = [];
  const fileColIds: string[] = [];
  const assetIds: string[] = [];
  let privateTargetDbId!: string;
  let privateTargetRecordId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-records-batch-hydrate-");
    db = createDb(tempDb.connectionString, {
      maxConnections: 1,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });

    const suffix = randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
    const [company] = await db
      .insert(companies)
      .values({ name: `Batch Hydrate Co ${suffix}`, issuePrefix: `BH${suffix.slice(0, 3)}` })
      .returning();
    companyId = company!.id;

    const ownerUserId = `owner-${randomUUID()}`;
    const memberUserId = `member-${randomUUID()}`;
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

    ownerActor = {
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

    const [privateDb] = await db
      .insert(recordDatabases)
      .values({
        companyId,
        name: "Private Vault",
        path: "private-vault",
        accessMode: "restricted",
        createdByUserId: ownerUserId,
      })
      .returning();
    privateTargetDbId = privateDb!.id;

    const [privateRec] = await db
      .insert(records)
      .values({
        companyId,
        databaseId: privateTargetDbId,
        title: "Secret Target",
        values: {},
      })
      .returning();
    privateTargetRecordId = privateRec!.id;

    for (let i = 0; i < 4; i++) {
      const [recDb] = await db
        .insert(recordDatabases)
        .values({
          companyId,
          name: `Database ${i}`,
          path: `db-${i}`,
          accessMode: "company_open",
          createdByUserId: ownerUserId,
        })
        .returning();
      dbIds.push(recDb!.id);

      const [relCol] = await db
        .insert(recordColumns)
        .values({
          companyId,
          databaseId: recDb!.id,
          key: `rel_${i}`,
          name: `Relation ${i}`,
          kind: "relation",
          isCanonicalEdgeOwner: true,
          relationTargetDatabaseId: i === 0 ? privateTargetDbId : dbIds[i - 1],
          position: 0,
        })
        .returning();
      relColIds.push(relCol!.id);

      const [fileCol] = await db
        .insert(recordColumns)
        .values({
          companyId,
          databaseId: recDb!.id,
          key: `file_${i}`,
          name: `Files ${i}`,
          kind: "files",
          position: 1,
        })
        .returning();
      fileColIds.push(fileCol!.id);

      const [asset] = await db
        .insert(assets)
        .values({
          companyId,
          provider: "local_disk",
          objectKey: `companies/${companyId}/assets/records/file-${i}.png`,
          contentType: "image/png",
          byteSize: 128,
          sha256: `sha-${i}-${randomUUID()}`,
          originalFilename: `file-${i}.png`,
        })
        .returning();
      assetIds.push(asset!.id);

      const [rec] = await db
        .insert(records)
        .values({
          companyId,
          databaseId: recDb!.id,
          title: `Record ${i}`,
          values: { [fileCol!.id]: [asset!.id] },
        })
        .returning();
      recIds.push(rec!.id);

      await db.insert(recordAttachments).values({
        companyId,
        databaseId: recDb!.id,
        recordId: rec!.id,
        columnId: fileCol!.id,
        assetId: asset!.id,
        position: 0,
      });

      await db.insert(recordRelations).values({
        companyId,
        canonicalColumnId: relCol!.id,
        fromRecordId: rec!.id,
        toRecordId: i === 0 ? privateTargetRecordId : recIds[i - 1]!,
        fromPosition: 0,
        toPosition: 0,
      });
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("collapses relation and attachment hydration across 4 databases into single set-based queries while preserving ACL redaction", async () => {
    const { result, queries } = await captureClientQueries(db, () =>
      batchHydrateRecords(
        db,
        companyId,
        {
          recordIds: recIds,
          databaseIds: dbIds,
          includeArchived: false,
        },
        restrictedActor,
      ),
    );

    expect(result.records.map((record) => record.id)).toEqual(recIds);
    expect(result.databases).toHaveLength(4);

    const firstRecord = result.records[0]!;
    expect(firstRecord.relationsByColumnId?.[relColIds[0]!]).toEqual([
      expect.objectContaining({
        id: privateTargetRecordId,
        title: "Private record",
        redacted: true,
      }),
    ]);

    const secondRecord = result.records[1]!;
    expect(secondRecord.relationsByColumnId?.[relColIds[1]!]).toEqual([
      expect.objectContaining({
        id: recIds[0],
        title: "Record 0",
        databaseId: dbIds[0],
      }),
    ]);
    expect(secondRecord.attachmentsByColumnId?.[fileColIds[1]!]).toEqual([
      expect.objectContaining({ assetId: assetIds[1], filename: "file-1.png" }),
    ]);

    const relationQueries = queries.filter((q) =>
      /\bfrom\s+"record_relations"(?=\s|$)/i.test(q.query),
    );
    const attachmentQueries = queries.filter((q) =>
      /\bfrom\s+"record_attachments"(?=\s|$)/i.test(q.query),
    );
    const permQueries = queries.filter((q) =>
      /\bfrom\s+"record_database_permissions"(?=\s|$)/i.test(q.query),
    );

    expect(relationQueries).toHaveLength(1);
    expect(attachmentQueries).toHaveLength(1);
    expect(permQueries.length).toBeLessThanOrEqual(2);

    const ownerResult = await batchHydrateRecords(
      db,
      companyId,
      {
        recordIds: [recIds[0]!, privateTargetRecordId],
        databaseIds: [],
        includeArchived: false,
      },
      ownerActor,
    );
    expect(ownerResult.records[0]!.relationsByColumnId?.[relColIds[0]!]).toEqual([
      expect.objectContaining({
        id: privateTargetRecordId,
        title: "Secret Target",
      }),
    ]);
  });

  it("caps peak in-flight DB queries at 4 when enriching paired relations pointing outside the batch", async () => {
    const [externalPairedCol] = await db
      .insert(recordColumns)
      .values({
        companyId,
        databaseId: privateTargetDbId,
        key: "backlinks_from_db0",
        name: "Backlinks From DB 0",
        kind: "relation",
        isCanonicalEdgeOwner: false,
        pairedColumnId: relColIds[0]!,
        relationTargetDatabaseId: dbIds[0]!,
        position: 0,
      })
      .returning();

    await db
      .update(recordColumns)
      .set({ pairedColumnId: externalPairedCol!.id })
      .where(eq(recordColumns.id, relColIds[0]!));

    const [docAsset] = await db
      .insert(assets)
      .values({
        companyId,
        provider: "local_disk",
        objectKey: `companies/${companyId}/assets/records/inline-doc.pdf`,
        contentType: "application/pdf",
        byteSize: 256,
        sha256: `sha-doc-${randomUUID()}`,
        originalFilename: "inline-doc.pdf",
      })
      .returning();

    await db.insert(recordAttachments).values({
      companyId,
      databaseId: dbIds[0]!,
      recordId: recIds[0]!,
      columnId: null,
      assetId: docAsset!.id,
      position: 0,
    });

    let inFlight = 0;
    let maxInFlight = 0;
    let totalSelects = 0;
    const instrumentedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "select") return Reflect.get(target, prop, receiver);
        return (...args: Parameters<Db["select"]>) => {
          const queryBuilder = target.select(...args);
          const wrapThenable = <T extends object>(obj: T): T =>
            new Proxy(obj, {
              get(innerTarget, innerProp, innerReceiver) {
                if (innerProp === "then") {
                  return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
                    inFlight += 1;
                    totalSelects += 1;
                    if (inFlight > maxInFlight) maxInFlight = inFlight;
                    const run = (async () => {
                      await new Promise((resolve) => setTimeout(resolve, 2));
                      return await (innerTarget as unknown as PromiseLike<unknown>);
                    })().finally(() => {
                      inFlight -= 1;
                    });
                    return run.then(onFulfilled, onRejected);
                  };
                }
                const value = Reflect.get(innerTarget, innerProp, innerReceiver);
                if (typeof value === "function") {
                  return (...fnArgs: unknown[]) => {
                    const next = value.apply(innerTarget, fnArgs);
                    return next && typeof next === "object" ? wrapThenable(next) : next;
                  };
                }
                return value;
              },
            });
          return wrapThenable(queryBuilder);
        };
      },
    });

    const batch = await batchHydrateRecords(
      instrumentedDb,
      companyId,
      {
        recordIds: recIds,
        databaseIds: dbIds,
        includeArchived: false,
      },
      ownerActor,
    );

    expect(totalSelects).toBeGreaterThan(4);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    const db0 = batch.databases.find((database) => database.id === dbIds[0])!;
    const rel0 = db0.columns.find((col) => col.id === relColIds[0])!;
    expect(rel0.relationTargetDatabasePath).toBe("private-vault");
    expect(rel0.pairedColumnKey).toBe("backlinks_from_db0");

    const ownerParityBatch = await batchHydrateRecords(
      db,
      companyId,
      {
        recordIds: [recIds[0]!, privateTargetRecordId],
        databaseIds: [],
        includeArchived: false,
      },
      ownerActor,
    );
    const batchRec0 = ownerParityBatch.records.find((record) => record.id === recIds[0]!)!;
    const batchPrivateRec = ownerParityBatch.records.find(
      (record) => record.id === privateTargetRecordId,
    )!;
    expect(batchPrivateRec.relationsByColumnId?.[externalPairedCol!.id]).toEqual([
      expect.objectContaining({
        id: recIds[0]!,
        title: "Record 0",
        databaseId: dbIds[0]!,
      }),
    ]);
    expect(batchRec0.attachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ assetId: assetIds[0]!, columnId: fileColIds[0]! }),
        expect.objectContaining({ assetId: docAsset!.id, columnId: null, filename: "inline-doc.pdf" }),
      ]),
    );

    const [rec0Row] = await db.select().from(records).where(eq(records.id, recIds[0]!));
    const [db0Row] = await db.select().from(recordDatabases).where(eq(recordDatabases.id, dbIds[0]!));
    const singleRec0 = await hydrateCompanyRecordDetailInTx({
      tx: db,
      companyId,
      recordRow: rec0Row!,
      database: db0Row!,
      actor: ownerActor,
    });
    expect(batchRec0.relationsByColumnId).toEqual(singleRec0.relationsByColumnId);
    expect(batchRec0.attachmentsByColumnId).toEqual(singleRec0.attachmentsByColumnId);
    expect(batchRec0.attachments).toEqual(singleRec0.attachments);
  });
});
