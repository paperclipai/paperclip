import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { applyPendingMigrations } from "./client.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const indexName = "issues_company_project_visible_updated_idx";
const migrationFile = "0603_gray_strong_guy.sql";

(support.supported ? describe : describe.skip)("project visible issues updated index migration", () => {
  it("builds concurrently outside a transaction and is idempotent on re-run", async () => {
    const database = await startEmbeddedPostgresTestDatabase("project-visible-updated-index-");
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const migration = await readFile(new URL(`./migrations/${migrationFile}`, import.meta.url), "utf8");
      const hash = createHash("sha256").update(migration).digest("hex");
      await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash}`;
      await sql.unsafe(`DROP INDEX IF EXISTS ${indexName}`);

      await applyPendingMigrations(database.connectionString);

      const [index] = await sql`
        SELECT indisvalid, indisready, pg_get_expr(indpred, indrelid) AS predicate, pg_get_indexdef(indexrelid) AS definition
        FROM pg_index
        WHERE indexrelid = ${indexName}::regclass
      `;
      expect(index).toMatchObject({ indisvalid: true, indisready: true });
      expect(index!.predicate).toContain("hidden_at IS NULL");
      expect(index!.predicate).toContain("conversation_agent_id IS NULL");
      expect(index!.predicate).toContain("project_id IS NOT NULL");
      expect(index!.definition).toContain("company_id");
      expect(index!.definition).toContain("project_id");
      expect(index!.definition).toContain("updated_at DESC");
      expect(index!.definition).toContain("id DESC");

      // Re-running migrations is a no-op and keeps a single history entry.
      await applyPendingMigrations(database.connectionString);
      const [history] = await sql`
        SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations WHERE hash = ${hash}
      `;
      expect(history!.count).toBe(1);
    } finally {
      await sql.end();
      await database.cleanup();
    }
  }, 90_000);
});
