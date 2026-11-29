import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";

// Count synchronous size probes of the backup archive. Every other call goes
// to the real implementation.
const partialProbes = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const statSync = ((target: fs.PathLike, ...rest: unknown[]) => {
    if (String(target).endsWith(".partial")) partialProbes.count++;
    return (actual.statSync as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof actual.statSync;
  return { ...actual, default: { ...actual, statSync }, statSync };
});

const { runDatabaseBackup } = await import("./backup-lib.js");
const {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} = await import("./test-embedded-postgres.js");

const cleanups: Array<() => Promise<void> | void> = [];
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
}, 60_000);

describeEmbeddedPostgres("runDatabaseBackup size probe", () => {
  it("does not stat the archive for every emitted JavaScript backup line", async () => {
    const db = await startEmbeddedPostgresTestDatabase("paperclip-db-size-probe-");
    cleanups.push(db.cleanup);
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-db-size-probe-"));
    cleanups.push(() => fs.rmSync(backupDir, { recursive: true, force: true }));
    const rows = 20_000;
    const source = postgres(db.connectionString, { max: 1, onnotice: () => {} });
    try {
      await source.unsafe(`
        CREATE TABLE size_probe_fixture (id integer PRIMARY KEY);
        INSERT INTO size_probe_fixture SELECT g FROM generate_series(1, ${rows}) g;
      `);
    } finally {
      await source.end();
    }

    partialProbes.count = 0;
    const result = await runDatabaseBackup({
      connectionString: db.connectionString,
      backupDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      backupEngine: "javascript",
      guardCheckIntervalMs: 60_000,
      freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
    });

    expect(fs.existsSync(result.backupFile)).toBe(true);
    // Each row emits an INSERT and a statement breakpoint. The probe must be
    // throttled, not run once per line.
    expect(partialProbes.count).toBeGreaterThan(0);
    expect(partialProbes.count).toBeLessThan(rows / 10);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
