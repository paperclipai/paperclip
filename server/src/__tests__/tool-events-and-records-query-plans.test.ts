import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  recordDatabases,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { queryRecords } from "../services/records/records-query.js";
import { toolAccessService } from "../services/tool-access.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

const MIGRATION_FILE = "0552_opposite_sabretooth.sql";
const TOOL_CALL_EVENTS_INDEX = "tool_call_events_company_connection_created_idx";
const RECORDS_ACTIVE_ORDER_INDEX = "records_company_database_active_order_idx";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TOOL_EVENTS_RECORDS_PLAN_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("tool_call_events and records concurrent indexes and generic query plans", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("tool-events-records-plans-");
    db = createDb(database.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("builds both concurrent indexes outside a transaction, stays idempotent, and marks them valid and ready", async () => {
    const migrationPath = fileURLToPath(
      new URL(`../../../packages/db/src/migrations/${MIGRATION_FILE}`, import.meta.url),
    );
    const migrationSql = await readFile(migrationPath, "utf8");
    const hash = createHash("sha256").update(migrationSql).digest("hex");

    expect(migrationSql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${TOOL_CALL_EVENTS_INDEX}"`);
    expect(migrationSql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${RECORDS_ACTIVE_ORDER_INDEX}"`);

    await db.$client`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash}`;
    await db.$client.unsafe(`DROP INDEX IF EXISTS "${TOOL_CALL_EVENTS_INDEX}"`);
    await db.$client.unsafe(`DROP INDEX IF EXISTS "${RECORDS_ACTIVE_ORDER_INDEX}"`);

    // Initial concurrent build outside a transaction.
    await applyPendingMigrations(database.connectionString);

    // Replay the migration SQL directly with both indexes already present to prove
    // CREATE INDEX CONCURRENTLY IF NOT EXISTS succeeds idempotently on retry.
    await db.$client`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash}`;
    await applyPendingMigrations(database.connectionString);

    // A subsequent run with the migration already recorded must be a no-op.
    await applyPendingMigrations(database.connectionString);

    const [history] = await db.$client<{ count: number }[]>`
      SELECT count(*)::int AS count
      FROM drizzle.__drizzle_migrations
      WHERE hash = ${hash}
    `;
    expect(history?.count).toBe(1);

    const indexes = await db.$client<
      Array<{
        name: string;
        indisvalid: boolean;
        indisready: boolean;
        predicate: string | null;
        definition: string;
      }>
    >`
      SELECT
        c.relname AS name,
        i.indisvalid,
        i.indisready,
        pg_get_expr(i.indpred, i.indrelid) AS predicate,
        pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname IN (${TOOL_CALL_EVENTS_INDEX}, ${RECORDS_ACTIVE_ORDER_INDEX})
      ORDER BY c.relname
    `;

    expect(indexes).toHaveLength(2);
    const byName = new Map(indexes.map((row) => [row.name, row]));

    const toolEventsIdx = byName.get(TOOL_CALL_EVENTS_INDEX);
    expect(toolEventsIdx).toMatchObject({
      indisvalid: true,
      indisready: true,
      predicate: null,
    });
    expect(toolEventsIdx?.definition).toContain("(company_id, connection_id, created_at DESC)");

    const recordsIdx = byName.get(RECORDS_ACTIVE_ORDER_INDEX);
    expect(recordsIdx).toMatchObject({
      indisvalid: true,
      indisready: true,
    });
    expect(recordsIdx?.predicate).toContain("archived_at IS NULL");
    expect(recordsIdx?.definition).toContain('(company_id, database_id, "position", created_at, id)');
  }, 90_000);

  it("uses both indexes under force_generic_plan with zero Seq Scans and sort-free default records ordering", async () => {
    const companyIds = Array.from({ length: 20 }, () => randomUUID());
    const targetCompanyId = companyIds[0]!;
    const otherCompanyId = companyIds[1]!;

    try {
    await db.insert(companies).values(
      companyIds.map((id, i) => ({
        id,
        name: `Index Proof Co ${i}`,
        issuePrefix: `I${String(i).padStart(2, "0")}${id.slice(0, 4).toUpperCase()}`,
      })),
    );

    const targetAppId = randomUUID();
    const otherAppId = randomUUID();
    await db.insert(toolApplications).values([
      {
        id: targetAppId,
        companyId: targetCompanyId,
        name: "Target App",
        type: "mcp_http",
      },
      {
        id: otherAppId,
        companyId: otherCompanyId,
        name: "Other App",
        type: "mcp_http",
      },
    ]);

    const targetConnIds = Array.from({ length: 3 }, () => randomUUID());
    const noiseConnIds = Array.from({ length: 40 }, () => randomUUID());
    await db.insert(toolConnections).values([
      ...targetConnIds.map((id, idx) => ({
        id,
        companyId: targetCompanyId,
        applicationId: targetAppId,
        name: `Target Conn ${idx}`,
        uid: `target-conn-${idx}-${id.slice(0, 8)}`,
        transport: "mcp_remote" as const,
      })),
      ...noiseConnIds.map((id, idx) => ({
        id,
        companyId: otherCompanyId,
        applicationId: otherAppId,
        name: `Noise Conn ${idx}`,
        uid: `noise-conn-${idx}-${id.slice(0, 8)}`,
        transport: "mcp_remote" as const,
      })),
    ]);

    const companyArraySql = sql.raw(`ARRAY[${companyIds.map((id) => `'${id}'::uuid`).join(",")}]`);
    const targetConnArraySql = sql.raw(`ARRAY[${targetConnIds.map((id) => `'${id}'::uuid`).join(",")}]`);
    const noiseConnArraySql = sql.raw(`ARRAY[${noiseConnIds.map((id) => `'${id}'::uuid`).join(",")}]`);

    // Seed 15,000 tool_call_events across companies and connections.
    await db.execute(sql`
      INSERT INTO tool_call_events (id, company_id, event_type, connection_id, created_at)
      SELECT
        gen_random_uuid(),
        CASE WHEN g <= 1200 THEN ${targetCompanyId}::uuid ELSE (${companyArraySql})[2 + (g % 19)] END,
        'tool_call_completed',
        CASE WHEN g <= 1200 THEN (${targetConnArraySql})[1 + (g % 3)] ELSE (${noiseConnArraySql})[1 + (g % 40)] END,
        now() - ((g + 10) || ' seconds')::interval
      FROM generate_series(1, 15000) AS g
    `);

    const latestEventTime = new Date(Date.now() - 1000);
    await db.execute(sql`
      INSERT INTO tool_call_events (id, company_id, event_type, connection_id, created_at)
      VALUES (gen_random_uuid(), ${targetCompanyId}::uuid, 'tool_call_completed', ${targetConnIds[0]!}::uuid, ${latestEventTime.toISOString()}::timestamptz)
    `);

    // Seed 20 record databases across 4 companies (20,000 rows => ~250 estimated rows per (company_id, database_id)
    // under force_generic_plan, well above LIMIT 51 so PostgreSQL uses ordered Index Scan without Sort).
    const recordCompanyIds = companyIds.slice(0, 4);
    const targetDbId = randomUUID();
    const otherDbIds = Array.from({ length: 19 }, () => randomUUID());
    await db.insert(recordDatabases).values([
      {
        id: targetDbId,
        companyId: targetCompanyId,
        path: "items/target",
        name: "Target Items",
      },
      ...otherDbIds.map((id, i) => ({
        id,
        companyId: recordCompanyIds[(i + 1) % recordCompanyIds.length]!,
        path: `items/other-${i}`,
        name: `Other Items ${i}`,
      })),
    ]);

    const otherDbCompanyArraySql = sql.raw(
      `ARRAY[${otherDbIds.map((_, i) => `'${recordCompanyIds[(i + 1) % recordCompanyIds.length]!}'::uuid`).join(",")}]`,
    );
    const otherDbArraySql = sql.raw(`ARRAY[${otherDbIds.map((id) => `'${id}'::uuid`).join(",")}]`);
    await db.execute(sql`
      INSERT INTO records (id, company_id, database_id, title, position, archived_at, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        CASE WHEN g <= 4000 THEN ${targetCompanyId}::uuid ELSE (${otherDbCompanyArraySql})[1 + (g % 19)] END,
        CASE WHEN g <= 4000 THEN ${targetDbId}::uuid ELSE (${otherDbArraySql})[1 + (g % 19)] END,
        'Record ' || g,
        0,
        CASE WHEN g <= 4000 AND g % 5 = 0 THEN now() - (g || ' seconds')::interval ELSE NULL END,
        now() - ((20000 - g) || ' seconds')::interval,
        now() - ((20000 - g) || ' seconds')::interval
      FROM generate_series(1, 20000) AS g
    `);

    await db.$client.unsafe("VACUUM ANALYZE tool_call_events");
    await db.$client.unsafe("VACUUM ANALYZE records");

    // 1. Verify listConnectionsSnapshot LATERAL LIMIT 1 query plan under force_generic_plan.
    const connectionsCapture = await captureClientQueries(db, () =>
      toolAccessService(db).listConnections(targetCompanyId),
    );
    const targetConn0 = connectionsCapture.result.find((c) => c.id === targetConnIds[0]);
    expect(targetConn0?.lastUsedAt).toBeTruthy();
    expect(Math.abs(new Date(targetConn0!.lastUsedAt!).getTime() - latestEventTime.getTime())).toBeLessThan(1000);

    const lastUsedQuery = connectionsCapture.queries.find(
      (q) =>
        q.query.includes('"tool_call_events"') &&
        q.query.toLowerCase().includes("lateral") &&
        q.query.toLowerCase().includes("limit 1"),
    );
    expect(lastUsedQuery).toBeDefined();

    const lastUsedPlan = await explainGenericPlan(db, lastUsedQuery!);
    expect(lastUsedPlan.some((node) => node.type === "Seq Scan")).toBe(false);
    expect(
      lastUsedPlan.some(
        (node) =>
          node.index === TOOL_CALL_EVENTS_INDEX &&
          (node.type === "Index Only Scan" || node.type === "Index Scan" || node.type === "Bitmap Index Scan"),
      ),
    ).toBe(true);

    // 2. Verify records-query default table order plan under force_generic_plan (sort-free).
    const recordsCapture = await captureClientQueries(db, () =>
      queryRecords(db, targetCompanyId, targetDbId, {
        filters: [],
        sorts: [],
        includeBody: false,
        includeArchived: false,
        limit: 50,
      }),
    );
    expect(recordsCapture.result.records).toHaveLength(50);
    expect(recordsCapture.result.records.every((r) => r.archivedAt === null)).toBe(true);

    const orderedRecordsQuery = recordsCapture.queries.find(
      (q) => q.query.includes('from "records"') && q.query.toLowerCase().includes("order by"),
    );
    expect(orderedRecordsQuery).toBeDefined();

    const recordsPlan = await explainGenericPlan(db, orderedRecordsQuery!);
    expect(recordsPlan.some((node) => node.type === "Seq Scan"), JSON.stringify({ query: orderedRecordsQuery?.query, plan: recordsPlan })).toBe(false);
    expect(recordsPlan.some((node) => node.type === "Sort"), JSON.stringify({ query: orderedRecordsQuery?.query, plan: recordsPlan })).toBe(false);
    expect(
      recordsPlan.some(
        (node) =>
          node.index === RECORDS_ACTIVE_ORDER_INDEX &&
          (node.type === "Index Scan" || node.type === "Index Only Scan"),
      ),
    ).toBe(true);
    } finally {
      await db.delete(companies).where(inArray(companies.id, companyIds));
    }
  }, 90_000);
});
