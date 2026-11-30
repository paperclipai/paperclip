import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { applyPendingMigrations } from "./client.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const indexName = "heartbeat_runs_company_ctx_recovery_action_created_idx";
const migrationFile = "0511_bent_harpoon.sql";

(support.supported ? describe : describe.skip)("recovery action expression index", () => {
  it("builds a valid partial index outside a transaction that serves latestRecoveryActionRun", async () => {
    const database = await startEmbeddedPostgresTestDatabase("recovery-action-index-");
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const migration = await readFile(new URL(`./migrations/${migrationFile}`, import.meta.url), "utf8");
      const hash = createHash("sha256").update(migration).digest("hex");
      await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash=${hash}`;
      await sql.unsafe(`DROP INDEX ${indexName}`);

      const [company] = await sql`INSERT INTO companies(name,issue_prefix) VALUES ('Recovery fixture','RIX1') RETURNING id`;
      const [agent] = await sql`INSERT INTO agents(company_id,name) VALUES (${company!.id},'Recovery agent') RETURNING id`;
      const action = randomUUID(), expected: string[] = [];
      for (let i = 0; i < 3; i++) {
        const id = randomUUID(); expected.push(id);
        await sql`INSERT INTO heartbeat_runs(id,company_id,agent_id,context_snapshot,created_at)
          VALUES (${id},${company!.id},${agent!.id},${sql.json({ recoveryActionId: action })},now() - ${`${3 - i} minutes`}::interval)`;
      }
      for (const snapshot of [{ recoveryActionId: randomUUID() }, { taskKey: "other" }, {}]) {
        await sql`INSERT INTO heartbeat_runs(company_id,agent_id,context_snapshot)
          VALUES (${company!.id},${agent!.id},${sql.json(snapshot)})`;
      }
      const latest = () => sql`SELECT id FROM heartbeat_runs
        WHERE company_id=${company!.id} AND context_snapshot ? 'recoveryActionId'
        AND context_snapshot ->> 'recoveryActionId' = ${action}
        ORDER BY created_at DESC LIMIT 1`;
      const [before] = await latest();
      expect(before!.id).toBe(expected[2]);

      await applyPendingMigrations(database.connectionString);

      const [index] = await sql`SELECT indisvalid,indisready,pg_get_expr(indpred,indrelid) predicate,pg_get_indexdef(indexrelid) definition
        FROM pg_index WHERE indexrelid=${indexName}::regclass`;
      expect(index).toMatchObject({ indisvalid: true, indisready: true });
      expect(index!.predicate).toContain("'recoveryActionId'");
      expect(index!.definition).toContain("company_id");
      expect(index!.definition).toContain("created_at DESC");

      const [after] = await latest();
      expect(after!.id).toBe(expected[2]);

      // A tiny table can plan any company-prefix index for the ordered lookup, so check
      // the predicate alone, with sequential scans off: only this index matches it.
      const plan = await sql.begin(async (tx) => {
        await tx`SET LOCAL enable_seqscan = off`;
        return tx.unsafe(`EXPLAIN SELECT id FROM heartbeat_runs WHERE company_id = '${company!.id}'
          AND context_snapshot ? 'recoveryActionId' AND context_snapshot ->> 'recoveryActionId' = '${action}'`);
      });
      expect(plan.map((row) => Object.values(row)[0]).join("\n")).toContain(indexName);

      await applyPendingMigrations(database.connectionString);
      const [history] = await sql`SELECT count(*)::int count FROM drizzle.__drizzle_migrations WHERE hash=${hash}`;
      expect(history!.count).toBe(1);
    } finally {
      await sql.end();
      await database.cleanup();
    }
  }, 90_000);
});
