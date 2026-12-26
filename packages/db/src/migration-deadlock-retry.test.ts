import { createHash } from "node:crypto";
import fs from "node:fs";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { applyPendingMigrations, inspectMigrations, runMigrationTransaction } from "./client.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function deadlock(): Error {
  return Object.assign(new Error("deadlock detected"), { code: "40P01" });
}

function fakeExecutor() {
  const statements: string[] = [];
  return {
    statements,
    sql: { unsafe: async (statement: string) => { statements.push(statement); return []; } },
  };
}

describe("runMigrationTransaction", () => {
  it("reruns a migration transaction that PostgreSQL rolled back as a deadlock victim", async () => {
    const { sql, statements } = fakeExecutor();
    const sleeps: number[] = [];
    let attempts = 0;

    await runMigrationTransaction(sql as never, async () => {
      attempts += 1;
      if (attempts < 3) throw deadlock();
    }, { sleep: async (ms) => { sleeps.push(ms); } });

    expect(attempts).toBe(3);
    expect(statements).toEqual(["BEGIN", "ROLLBACK", "BEGIN", "ROLLBACK", "BEGIN", "COMMIT"]);
    expect(sleeps).toHaveLength(2);
  });

  it("does not retry other migration failures", async () => {
    const { sql, statements } = fakeExecutor();
    const failure = Object.assign(new Error("syntax error"), { code: "42601" });
    let attempts = 0;

    await expect(runMigrationTransaction(sql as never, async () => {
      attempts += 1;
      throw failure;
    }, { sleep: async () => {} })).rejects.toBe(failure);

    expect(attempts).toBe(1);
    expect(statements).toEqual(["BEGIN", "ROLLBACK"]);
  });

  it("surfaces the deadlock after the bounded attempts are exhausted", async () => {
    const { sql } = fakeExecutor();
    let attempts = 0;

    await expect(runMigrationTransaction(sql as never, async () => {
      attempts += 1;
      throw deadlock();
    }, { maxAttempts: 3, sleep: async () => {} })).rejects.toMatchObject({ code: "40P01" });

    expect(attempts).toBe(3);
  });
});

describeEmbeddedPostgres("applyPendingMigrations deadlock recovery", () => {
  it("applies a migration whose first attempt is chosen as a deadlock victim by live app traffic", async () => {
    const db = await startEmbeddedPostgresTestDatabase("paperclip-db-migration-deadlock-");
    cleanups.push(db.cleanup);
    const connectionString = db.connectionString;

    // Reproduce PAPERCLIP-CLOUD-BACKEND-A9: 0529 takes ACCESS EXCLUSIVE on
    // companies, then needs SHARE ROW EXCLUSIVE on agents for a foreign key.
    const migrationFile = "0529_far_apocalypse.sql";
    const content = await fs.promises.readFile(new URL(`./migrations/${migrationFile}`, import.meta.url), "utf8");
    const hash = createHash("sha256").update(content).digest("hex");
    const admin = postgres(connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => { await admin.end(); });
    await admin.unsafe(`DROP TABLE "budget_run_attempts"`);
    await admin.unsafe(`ALTER TABLE "companies" DROP COLUMN "stop_reason", DROP COLUMN "stopped_at",
      DROP COLUMN "ai_billing_policy"`);
    await admin.unsafe(`DELETE FROM "drizzle"."__drizzle_migrations" WHERE hash = '${hash}'`);
    await expect(inspectMigrations(connectionString)).resolves.toMatchObject({
      status: "needsMigrations",
      pendingMigrations: [migrationFile],
    });

    // An app transaction writes agents, then checks a companies reference.
    const appPool = postgres(connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => { await appPool.end(); });
    const app = await appPool.reserve();
    await app.unsafe("BEGIN");
    await app.unsafe(`UPDATE "agents" SET "name" = "name" WHERE false`);

    const migration = applyPendingMigrations(connectionString).then(() => null, (error: unknown) => error);
    const deadline = Date.now() + 15_000;
    for (;;) {
      const waiting = await admin.unsafe<{ waiting: boolean }[]>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks
          WHERE relation = '"agents"'::regclass AND mode = 'ShareRowExclusiveLock' AND NOT granted
        ) AS waiting`);
      if (waiting[0]?.waiting) break;
      if (Date.now() > deadline) throw new Error("migration never waited for the agents lock");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // The migrator has waited longest, so PostgreSQL aborts it as the victim.
    await app.unsafe(`SELECT 1 FROM "companies" FOR KEY SHARE`);
    await app.unsafe("COMMIT");
    app.release();

    await expect(migration).resolves.toBeNull();
    await expect(inspectMigrations(connectionString)).resolves.toMatchObject({ status: "upToDate" });
    const rows = await admin.unsafe<{ exists: boolean }[]>(
      `SELECT to_regclass('public.budget_run_attempts') IS NOT NULL AS exists`,
    );
    expect(rows[0]?.exists).toBe(true);
  }, 60_000);
});
