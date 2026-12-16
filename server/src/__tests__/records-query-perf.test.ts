import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authUsers,
  companies,
  companyMemberships,
  createDb,
  documents,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  recordDatabases,
  records,
  type Db,
} from "@paperclipai/db";
import { queryRecords } from "../services/records/records-query.js";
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

describeEmbeddedPostgres("records-query SQL fast path", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;
  let companyId!: string;
  let ownerUserId!: string;
  let databaseId!: string;
  let actor!: RecordServiceActor;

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
    await db.insert(authUsers).values({
      id: ownerUserId,
      name: "Owner",
      email: `${ownerUserId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: ownerUserId,
      membershipRole: "owner",
      status: "active",
    });
    actor = {
      actorType: "user",
      actorId: ownerUserId,
      userId: ownerUserId,
      agentId: null,
      isInstanceAdmin: true,
      membershipRole: "owner",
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
    databaseId = database!.id;

    const [doc] = await db
      .insert(documents)
      .values({
        companyId,
        title: "Alpha Body",
        format: "markdown",
        latestBody: "Contains secret needle keyword inside document body",
      })
      .returning();

    await db.insert(records).values([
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
    expect(recordQueries.length).toBeGreaterThanOrEqual(2);
    for (const q of recordQueries) {
      expect(q.query.toLowerCase()).toContain('left join "documents"');
    }
  });
});
