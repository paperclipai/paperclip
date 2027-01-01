import { createHash } from "node:crypto";
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import {
  DEFAULT_DATABASE_APPLICATION_NAME,
  applyPendingMigrations,
  createDb,
  inspectMigrations,
  resetPostgresDatabase,
} from "./client.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function createTempDatabase(): Promise<string> {
  const db = await startEmbeddedPostgresTestDatabase("paperclip-db-client-");
  cleanups.push(db.cleanup);
  return db.connectionString;
}

async function migrationHash(migrationFile: string): Promise<string> {
  const content = await fs.promises.readFile(
    new URL(`./migrations/${migrationFile}`, import.meta.url),
    "utf8",
  );
  return createHash("sha256").update(content).digest("hex");
}

const userVisibleUpdatedAtTables = new Set([
  "companies",
  "heartbeat_runs",
  "issue_comments",
  "issues",
  "routine_runs",
  "routines",
]);

const migrationUpdatedAtUpdateAllowlist = new Map<string, ReadonlySet<string>>([
  [
    "0105_instance_scoped_environments.sql",
    new Set(["issues"]),
  ],
  [
    "0131_repair_run_responsible_user_context_refs.sql",
    new Set(["heartbeat_runs"]),
  ],
  [
    "0135_repair_run_responsible_user_updated_at_sweep.sql",
    new Set(["companies", "heartbeat_runs", "issues", "routine_runs", "routines"]),
  ],
]);

function findUserVisibleUpdatedAtBackfillViolations(
  migrationFile: string,
  content: string,
): string[] {
  const allowedTables = migrationUpdatedAtUpdateAllowlist.get(migrationFile) ?? new Set<string>();
  const violations: string[] = [];

  for (const statement of content.split("--> statement-breakpoint")) {
    const updateMatch = statement.match(/\bUPDATE\s+"([^"]+)"/i);
    if (!updateMatch) continue;

    const tableName = updateMatch[1];
    if (!userVisibleUpdatedAtTables.has(tableName)) continue;
    if (!/\bSET\b[\s\S]*"updated_at"\s*=/i.test(statement)) continue;
    if (allowedTables.has(tableName)) continue;

    violations.push(`${migrationFile}: UPDATE "${tableName}" sets updated_at`);
  }

  return violations;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
});

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres migration tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("createDb pool defaults", () => {
  it("names its backends and closes them once idle", async () => {
    const url = await createTempDatabase();
    const observer = postgres(url, { max: 1, onnotice: () => {} });
    cleanups.push(async () => {
      await observer.end({ timeout: 1 });
    });

    const backendsNamed = async (name: string) => {
      const rows = await observer`
        select count(*)::int as count from pg_stat_activity where application_name = ${name}
      `;
      return rows[0]?.count ?? 0;
    };

    const db = createDb(url);
    cleanups.push(async () => {
      await db.$client.end({ timeout: 1 });
    });
    const [self] = await db.$client`select application_name from pg_stat_activity where pid = pg_backend_pid()`;
    expect(self?.application_name).toBe(DEFAULT_DATABASE_APPLICATION_NAME);

    const shortLived = createDb(url, { applicationName: "paperclip-idle-test", idleTimeoutSeconds: 1 });
    cleanups.push(async () => {
      await shortLived.$client.end({ timeout: 1 });
    });
    await shortLived.$client`select 1`;
    expect(await backendsNamed("paperclip-idle-test")).toBe(1);

    // The driver closes the idle connection after `idle_timeout`; without the
    // option (the driver default) the backend would stay until the process
    // exits. Wait past the timeout, then poll PostgreSQL's own view.
    const deadline = Date.now() + 10_000;
    let remaining = await backendsNamed("paperclip-idle-test");
    while (remaining > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      remaining = await backendsNamed("paperclip-idle-test");
    }
    expect(remaining).toBe(0);
  }, 30_000);
});

describeEmbeddedPostgres("resetPostgresDatabase", () => {
  it("recreates an existing database so stale tables are removed", async () => {
    const connectionString = await createTempDatabase();
    const adminUrl = new URL(connectionString);
    const databaseName = adminUrl.pathname.replace(/^\//, "");
    adminUrl.pathname = "/postgres";

    const setupSql = postgres(connectionString, { max: 1, onnotice: () => {} });
    try {
      await setupSql.unsafe(`CREATE TABLE stale_reseed_target_only (id integer PRIMARY KEY)`);
    } finally {
      await setupSql.end();
    }

    await resetPostgresDatabase(adminUrl.toString(), databaseName);

    const verifySql = postgres(connectionString, { max: 1, onnotice: () => {} });
    try {
      const rows = await verifySql.unsafe<{ stale_table: string | null }[]>(
        `SELECT to_regclass('public.stale_reseed_target_only')::text AS stale_table`,
      );
      expect(rows[0]?.stale_table).toBeNull();
    } finally {
      await verifySql.end();
    }
  }, 30_000);
});

describeEmbeddedPostgres("applyPendingMigrations", () => {
  it("rejects unallowlisted migration backfills that bump updated_at on user-visible tables", async () => {
    const entries = await fs.promises.readdir(new URL("./migrations", import.meta.url), {
      withFileTypes: true,
    });
    const violations: string[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;
      const content = await fs.promises.readFile(
        new URL(`./migrations/${entry.name}`, import.meta.url),
        "utf8",
      );
      violations.push(...findUserVisibleUpdatedAtBackfillViolations(entry.name, content));
    }

    expect(violations).toEqual([]);
    expect(
      findUserVisibleUpdatedAtBackfillViolations(
        "9999_bad_backfill.sql",
        `
          UPDATE "issues" AS i
          SET "responsible_user_id" = 'owner-user',
              "updated_at" = now()
          WHERE i."responsible_user_id" IS NULL;
        `,
      ),
    ).toEqual(['9999_bad_backfill.sql: UPDATE "issues" sets updated_at']);
  });

  it(
    "applies an inserted earlier migration without replaying later legacy migrations",
    async () => {
      const connectionString = await createTempDatabase();

      const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        const richMagnetoHash = await migrationHash("0030_rich_magneto.sql");

        await sql.unsafe(
          `DELETE FROM "drizzle"."__drizzle_migrations" WHERE hash = '${richMagnetoHash}'`,
        );
        await sql.unsafe(`DROP TABLE "company_logos"`);
      } finally {
        await sql.end();
      }

      const pendingState = await inspectMigrations(connectionString);
      expect(pendingState).toMatchObject({
        status: "needsMigrations",
        pendingMigrations: ["0030_rich_magneto.sql"],
        reason: "pending-migrations",
      });

      await applyPendingMigrations(connectionString);

      const finalState = await inspectMigrations(connectionString);
      expect(finalState.status).toBe("upToDate");

      const verifySql = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        const rows = await verifySql.unsafe<{ table_name: string }[]>(
          `
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name IN ('company_logos', 'execution_workspaces')
            ORDER BY table_name
          `,
        );
        expect(rows.map((row) => row.table_name)).toEqual([
          "company_logos",
          "execution_workspaces",
        ]);
      } finally {
        await verifySql.end();
      }
    },
    20_000,
  );

  it("finds finished retries by predecessor without scanning the company's runs", async () => {
    const connectionString = await createTempDatabase();
    const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
    try {
      const [company] = await sql`INSERT INTO companies (name, issue_prefix) VALUES ('Retries', 'RTR') RETURNING id`;
      const companyId = company!.id;
      const [agent] = await sql`INSERT INTO agents (company_id, name) VALUES (${companyId}, 'Worker') RETURNING id`;
      const agentId = agent!.id;
      await sql`
        INSERT INTO heartbeat_runs (company_id, agent_id, status)
        SELECT ${companyId}, ${agentId}, 'failed' FROM generate_series(1, 5000)
      `;
      const [child] = await sql`
        WITH retries AS (
          INSERT INTO heartbeat_runs (company_id, agent_id, status, retry_of_run_id)
          SELECT company_id, agent_id, 'succeeded', id FROM heartbeat_runs
          WHERE company_id = ${companyId} LIMIT 1000
          RETURNING retry_of_run_id
        )
        SELECT retry_of_run_id FROM retries LIMIT 1
      `;
      await sql`ANALYZE heartbeat_runs`;
      const runId = child!.retry_of_run_id;
      type PlanNode = {
        "Index Name"?: string;
        "Index Cond"?: string;
        "Actual Rows": number;
        "Shared Hit Blocks": number;
        "Shared Read Blocks": number;
        Plans?: PlanNode[];
      };
      type ExplainRow = { "QUERY PLAN": { Plan: PlanNode }[] };
      function planNodes(node: PlanNode): PlanNode[] {
        return [node, ...(node.Plans ?? []).flatMap(planNodes)];
      }

      const plan = await sql<ExplainRow[]>`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM heartbeat_runs
        WHERE company_id = ${companyId} AND retry_of_run_id = ${runId}
        ORDER BY created_at DESC, id DESC LIMIT 1
      `;
      const agentPlan = await sql<ExplainRow[]>`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM heartbeat_runs
        WHERE company_id = ${companyId} AND agent_id = ${agentId} AND retry_of_run_id = ${runId}
        ORDER BY created_at DESC, id DESC LIMIT 2
      `;
      for (const result of [plan, agentPlan]) {
        const root = result[0]!["QUERY PLAN"][0]!.Plan;
        const scan = planNodes(root).find((node) => node["Index Name"] === "heartbeat_runs_company_retry_of_idx");
        expect(scan, JSON.stringify(root)).toBeDefined();
        expect(scan!["Index Cond"]).toMatch(/\bcompany_id\s*=/);
        expect(scan!["Index Cond"]).toMatch(/\bretry_of_run_id\s*=/);
        expect(scan!["Actual Rows"]).toBe(1);
        expect(root["Shared Hit Blocks"] + root["Shared Read Blocks"]).toBeLessThan(32);
      }
    } finally {
      await sql.end();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("treats the originally published 0582 as applied after its in-place correction", async () => {
    const connectionString = await createTempDatabase();
    const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
    try {
      const currentHash = await migrationHash("0582_quarantined_artifacts_issues_to_private.sql");
      const published = "67ba7b7f55c2075bf6892e37633c6abc7004e31df6c1b5956a4998dd36d5b42c";
      const updated = await sql.unsafe(
        `UPDATE "drizzle"."__drizzle_migrations" SET hash = '${published}' WHERE hash = '${currentHash}'`,
      );
      expect(updated.count).toBe(1);
    } finally {
      await sql.end();
    }

    await expect(inspectMigrations(connectionString)).resolves.toMatchObject({ status: "upToDate" });
  }, 20_000);

  it.each([
    {
      indexName: "issues_company_project_visible_updated_idx", migrationFile: "0603_gray_strong_guy.sql",
      predicates: ["hidden_at IS NULL", "conversation_agent_id IS NULL", "project_id IS NOT NULL"],
      columns: ["company_id", "project_id", "updated_at DESC", "id DESC"],
    },
    {
      indexName: "muse_mailbox_offer_idx", migrationFile: "0608_fantastic_darkhawk.sql",
      predicates: ["kind = 'assignment'"], columns: ["(assignment_id, id)"],
    },
  ])("builds $indexName concurrently outside a transaction and is idempotent", async ({ indexName, migrationFile, predicates, columns }) => {
    const connectionString = await createTempDatabase();
    const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
    try {
      const hash = await migrationHash(migrationFile);
      await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash}`;
      await sql.unsafe(`DROP INDEX IF EXISTS ${indexName}`);

      await applyPendingMigrations(connectionString);

      const [index] = await sql`
        SELECT indisvalid, indisready, pg_get_expr(indpred, indrelid) AS predicate, pg_get_indexdef(indexrelid) AS definition
        FROM pg_index
        WHERE indexrelid = ${indexName}::regclass
      `;
      expect(index).toMatchObject({ indisvalid: true, indisready: true });
      for (const predicate of predicates) expect(index!.predicate).toContain(predicate);
      for (const column of columns) expect(index!.definition).toContain(column);

      await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash}`;
      await applyPendingMigrations(connectionString);
      await applyPendingMigrations(connectionString);
      const [history] = await sql`
        SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations WHERE hash = ${hash}
      `;
      expect(history!.count).toBe(1);
    } finally {
      await sql.end();
    }
  }, 90_000);
});
