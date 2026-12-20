import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  recordColumns,
  recordDatabases,
  records,
  type Db,
} from "@paperclipai/db";
import { listRecords, queryRecords } from "../services/records/records-query.js";
import { matchesFilterClause } from "../services/coordination/canonical-record.js";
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

describeEmbeddedPostgres("records-query Wave 2 overlap and auth-before-data", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;
  let companyId!: string;
  let ownerUserId!: string;
  let memberUserId!: string;
  let openActor!: RecordServiceActor;
  let restrictedActor!: RecordServiceActor;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-records-wave2-");
    db = createDb(tempDb.connectionString, {
      maxConnections: 1,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });

    const suffix = randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
    const [company] = await db
      .insert(companies)
      .values({ name: `Wave2 Co ${suffix}`, issuePrefix: `W2${suffix.slice(0, 3)}` })
      .returning();
    companyId = company!.id;

    ownerUserId = `user-owner-${randomUUID()}`;
    memberUserId = `user-member-${randomUUID()}`;
    await db.insert(authUsers).values([
      { id: ownerUserId, name: "Owner", email: `${ownerUserId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
      { id: memberUserId, name: "Member", email: `${memberUserId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerUserId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "user", principalId: memberUserId, membershipRole: "member", status: "active" },
    ]);
    openActor = { actorType: "user", actorId: ownerUserId, userId: ownerUserId, agentId: null, isInstanceAdmin: true, membershipRole: "owner" };
    restrictedActor = { actorType: "user", actorId: memberUserId, userId: memberUserId, agentId: null, isInstanceAdmin: false, membershipRole: "member" };

    const [openDb] = await db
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

    const [restrictedDb] = await db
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

    await db.insert(recordColumns).values({
      companyId,
      databaseId: openDb!.id,
      key: "notes",
      name: "Notes",
      kind: "text",
      position: 0,
    });

    await db.insert(records).values([
      { companyId, databaseId: openDb!.id, title: "Alpha Item", position: 0, values: {} },
      { companyId, databaseId: openDb!.id, title: "Beta Item", position: 1, values: {} },
      { companyId, databaseId: openDb!.id, title: "Gamma Item", position: 2, values: {} },
      { companyId, databaseId: restrictedDb!.id, title: "Secret Target", position: 0, values: {} },
    ]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (db) {
      await db.$client.end({ timeout: 5 }).catch(() => {});
    }
    if (tempDb) {
      await tempDb.cleanup();
    }
  });

  it("overlaps rowsQuery with active-column reads on default, paginated, and listRecords loads", async () => {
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

  it("enforces strict auth-before-data on 403 with zero records, documents, or columns queries", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const captured = await captureClientQueries(db, async () => {
        await expect(
          queryRecords(
            db,
            companyId,
            "targets",
            {
              search: "Secret",
              filters: [],
              sorts: [],
              includeBody: false,
              includeArchived: false,
              limit: 10,
            },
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
      });

      const forbiddenQueries = captured.queries.filter(
        (q) =>
          /\bfrom\s+"records"(?=\s|$)/i.test(q.query) ||
          /\bfrom\s+"documents"(?=\s|$)/i.test(q.query) ||
          /\bjoin\s+"documents"(?=\s|$)/i.test(q.query) ||
          /\bfrom\s+"record_columns"(?=\s|$)/i.test(q.query),
      );
      expect(forbiddenQueries).toEqual([]);

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects out-of-range pagination cursor offsets with 400 instead of RangeError", async () => {
    const page1 = await queryRecords(
      db,
      companyId,
      "items",
      { filters: [], sorts: [], includeBody: false, includeArchived: false, limit: 2 },
      openActor,
    );
    expect(page1.nextCursor).not.toBeNull();
    const decoded = JSON.parse(
      Buffer.from(page1.nextCursor!, "base64url").toString("utf8"),
    ) as { f: string; o: number };

    for (const badOffset of [1e16, 2_147_483_648]) {
      const badCursor = Buffer.from(
        JSON.stringify({ f: decoded.f, o: badOffset }),
        "utf8",
      ).toString("base64url");
      await expect(
        queryRecords(
          db,
          companyId,
          "items",
          {
            filters: [],
            sorts: [],
            includeBody: false,
            includeArchived: false,
            limit: 2,
            cursor: badCursor,
          },
          openActor,
        ),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it("filters records by builtin id field with eq, in, neq, not_in, and rejects unsupported operators", async () => {
    const all = await queryRecords(
      db,
      companyId,
      "items",
      { filters: [], sorts: [], includeBody: false, includeArchived: false, limit: 10 },
      openActor,
    );
    expect(all.records.length).toBeGreaterThanOrEqual(3);
    const [first, second] = all.records;

    const byIn = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "id", operator: "in", value: [first!.id, second!.id, "not-a-uuid"] }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      openActor,
    );
    expect(byIn.records.map((r) => r.id).sort()).toEqual([first!.id, second!.id].sort());

    const byEq = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "id", operator: "eq", value: first!.id }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      openActor,
    );
    expect(byEq.records.map((r) => r.id)).toEqual([first!.id]);

    const byInvalidEq = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "id", operator: "eq", value: "not-a-uuid" }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      openActor,
    );
    expect(byInvalidEq.records).toEqual([]);

    const byRecordIdUpper = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "recordId", operator: "eq", value: ` ${first!.id.toUpperCase()} ` }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      openActor,
    );
    expect(byRecordIdUpper.records.map((r) => r.id)).toEqual([first!.id]);

    const byNeq = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "recordId", operator: "neq", value: first!.id }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      openActor,
    );
    expect(byNeq.records.map((r) => r.id)).not.toContain(first!.id);
    expect(byNeq.records.length).toBe(all.records.length - 1);

    const byNotIn = await queryRecords(
      db,
      companyId,
      "items",
      {
        filters: [{ field: "recordId", operator: "not_in", value: [first!.id, second!.id] }],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 10,
      },
      openActor,
    );
    expect(byNotIn.records.map((r) => r.id)).not.toContain(first!.id);
    expect(byNotIn.records.map((r) => r.id)).not.toContain(second!.id);
    expect(byNotIn.records.length).toBe(all.records.length - 2);

    await expect(
      queryRecords(
        db,
        companyId,
        "items",
        {
          filters: [{ field: "id", operator: "contains", value: first!.id }],
          sorts: [],
          includeBody: false,
          includeArchived: false,
          limit: 10,
        },
        openActor,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("matches canonical record ID filters case-insensitively without shadowing custom id columns", () => {
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const baseView = {
      id: id1,
      databaseId: "00000000-0000-4000-8000-000000000001",
      databasePath: "items",
      recordKey: null,
      title: "Item 1",
      hasBody: false,
      bodyRevision: 0,
      bodyLength: 0,
      generation: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      props: {},
    };

    expect(
      matchesFilterClause(baseView, {
        field: "recordId",
        operator: "eq",
        value: ` ${id1.toUpperCase()} `,
      }),
    ).toBe(true);
    expect(
      matchesFilterClause(baseView, {
        field: "id",
        operator: "in",
        value: [id1.toUpperCase(), id2],
      }),
    ).toBe(true);
    expect(
      matchesFilterClause(baseView, {
        field: "recordId",
        operator: "neq",
        value: "not-a-uuid",
      }),
    ).toBe(true);

    const viewWithCustomId = {
      ...baseView,
      props: { id: "INV-001" },
    };
    expect(
      matchesFilterClause(viewWithCustomId, {
        field: "id",
        operator: "eq",
        value: "INV-001",
      }),
    ).toBe(true);
    expect(
      matchesFilterClause(viewWithCustomId, {
        field: "recordId",
        operator: "eq",
        value: id1.toUpperCase(),
      }),
    ).toBe(true);

    const viewWithCustomRecordid = {
      ...baseView,
      props: { recordid: "LEG-01" },
    };
    expect(
      matchesFilterClause(viewWithCustomRecordid, {
        field: "recordid",
        operator: "eq",
        value: "LEG-01",
      }),
    ).toBe(true);
    expect(
      matchesFilterClause(viewWithCustomRecordid, {
        field: "recordId",
        operator: "eq",
        value: id1,
      }),
    ).toBe(false);
    expect(
      matchesFilterClause(viewWithCustomRecordid, {
        field: "record_id",
        operator: "eq",
        value: id1.toUpperCase(),
      }),
    ).toBe(true);
  });
});
