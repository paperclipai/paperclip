import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";

// Count synchronous size probes of backup archives, and optionally stall the
// verification read of a partial archive. Every other call still goes to the
// real implementation.
const partialProbes = vi.hoisted(() => ({ count: 0, stallReads: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { PassThrough } = await import("node:stream");
  const statSync = ((target: fs.PathLike, ...rest: unknown[]) => {
    if (String(target).endsWith(".partial")) partialProbes.count++;
    return (actual.statSync as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof actual.statSync;
  const createReadStream = ((target: fs.PathLike, ...rest: unknown[]) => {
    // A stream that never yields models a read that hangs (slow or stuck disk).
    if (partialProbes.stallReads && String(target).endsWith(".partial")) return new PassThrough();
    return (actual.createReadStream as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof actual.createReadStream;
  return {
    ...actual,
    default: { ...actual, statSync, createReadStream },
    statSync,
    createReadStream,
  };
});
import { createBufferedTextFileWriter, runDatabaseBackup, runDatabaseRestore } from "./backup-lib.js";
import { closeRegisteredClients, createDb, ensurePostgresDatabase, getPostgresDataDirectory } from "./client.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void> | void> = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function createTempDatabase(): Promise<string> {
  const db = await startEmbeddedPostgresTestDatabase("paperclip-db-backup-");
  cleanups.push(db.cleanup);
  return db.connectionString;
}

async function createSiblingDatabase(connectionString: string, databaseName: string): Promise<string> {
  const adminUrl = new URL(connectionString);
  adminUrl.pathname = "/postgres";
  await ensurePostgresDatabase(adminUrl.toString(), databaseName);
  const targetUrl = new URL(connectionString);
  targetUrl.pathname = `/${databaseName}`;
  return targetUrl.toString();
}

async function withPgDumpFixture(directory: string, script: string, run: () => Promise<void>): Promise<void> {
  const executable = path.join(directory, "pg-dump-fixture");
  fs.writeFileSync(executable, script, { mode: 0o700 });
  const previous = process.env.PAPERCLIP_PG_DUMP_PATH;
  process.env.PAPERCLIP_PG_DUMP_PATH = executable;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.PAPERCLIP_PG_DUMP_PATH;
    else process.env.PAPERCLIP_PG_DUMP_PATH = previous;
  }
}

const BACKUP_LIMIT_ENV = [
  "PAPERCLIP_BACKUP_FREE_SPACE_MULTIPLIER",
  "PAPERCLIP_BACKUP_MIN_FREE_BYTES",
  "PAPERCLIP_BACKUP_MAX_BYTES",
  "PAPERCLIP_BACKUP_MAX_SECONDS",
] as const;

/** Run with every backup limit variable unset, plus the given overrides. */
async function withBackupLimitEnv(overrides: Record<string, string>, run: () => Promise<void>): Promise<void> {
  const previous = new Map(BACKUP_LIMIT_ENV.map((name) => [name, process.env[name]]));
  for (const name of BACKUP_LIMIT_ENV) delete process.env[name];
  Object.assign(process.env, overrides);
  try {
    await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
}, 60_000);

describe("createBufferedTextFileWriter", () => {
  it("preserves line boundaries across buffered flushes", async () => {
    const tempDir = createTempDir("paperclip-buffered-writer-");
    const outputPath = path.join(tempDir, "backup.sql");
    const writer = createBufferedTextFileWriter(outputPath, 16);
    const lines = [
      "-- header",
      "BEGIN;",
      "",
      "INSERT INTO test VALUES (1);",
      "-- footer",
    ];

    for (const line of lines) {
      writer.emit(line);
    }

    await writer.close();

    expect(fs.readFileSync(outputPath, "utf8")).toBe(lines.join("\n"));
  });
});

describe("runDatabaseBackup", () => {
  let support: ReturnType<typeof getEmbeddedPostgresTestSupport> | undefined;
  beforeEach(async ({ skip }) => {
    const result = await (support ??= getEmbeddedPostgresTestSupport());
    if (!result.supported) skip(result.reason ?? "Embedded PostgreSQL is not supported");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it.each([
    { limit: "minFreeBytes", options: { minFreeBytes: 1024 * 1024 } },
    { limit: "minFreeSpaceMultiplier", options: { minFreeSpaceMultiplier: 3 } },
  ])("refuses to start when free space is below the configured $limit", async ({ options }) => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-preflight-");

    await expect(runDatabaseBackup({
      connectionString,
      backupDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      backupEngine: "javascript",
      ...options,
      freeSpaceBytes: async () => 1024,
    })).rejects.toThrow(/Refusing to start backup/);
    expect(fs.readdirSync(backupDir)).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("applies no free-space, size or time limit when none is configured", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-no-limits-");
    const partialNamesFile = path.join(createTempDir("paperclip-db-no-limits-names-"), "names");
    let freeSpaceProbes = 0;
    // The fixture records the name of the partial it writes to.
    const script = [
      "#!/bin/sh",
      `while ! ls '${backupDir}'/paperclip-*.partial >/dev/null 2>&1; do sleep 0.05; done`,
      `ls '${backupDir}' > '${partialNamesFile}'`,
      "printf 'SELECT 1;\\n-- PostgreSQL database dump complete\\n'",
      "",
    ].join("\n");
    await withBackupLimitEnv({}, () => withPgDumpFixture(backupDir, script, async () => {
      partialProbes.count = 0;
      const result = await runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "pg_dump",
        guardCheckIntervalMs: 5,
        // An unknown free-space reading refuses the backup when a free-space
        // limit is on.
        freeSpaceBytes: async () => {
          freeSpaceProbes++;
          return null;
        },
      });
      expect(fs.existsSync(result.backupFile)).toBe(true);
    }));
    expect(freeSpaceProbes).toBe(0);
    // No size cap: the archive is never measured while it is written.
    expect(partialProbes.count).toBe(0);
    // No time limit: the partial carries no deadline.
    const partialNames = fs.readFileSync(partialNamesFile, "utf8").split("\n").filter((name) => name.endsWith(".partial"));
    expect(partialNames).toHaveLength(1);
    expect(partialNames[0]).toMatch(/^paperclip-.*\.sql\.gz\.[0-9a-f-]{36}\.partial$/);
    expect(partialNames[0]).not.toContain(".until-");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("gives backups that start together separate partial files", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-concurrent-partials-");
    const namesDir = createTempDir("paperclip-db-concurrent-partials-names-");
    // Each dump waits until both partials exist (or about 5 s pass), then
    // records the partial names it sees.
    const script = [
      "#!/bin/sh",
      "i=0",
      `while [ "$(ls '${backupDir}' | grep -c '\\.partial$')" -lt 2 ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done`,
      `ls '${backupDir}' > '${namesDir}'/names.$$`,
      "printf 'SELECT 1;\\n-- PostgreSQL database dump complete\\n'",
      "",
    ].join("\n");
    await withBackupLimitEnv({}, () => withPgDumpFixture(backupDir, script, async () => {
      const backup = () => runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "pg_dump",
      });
      const results = await Promise.all([backup(), backup()]);
      for (const result of results) expect(fs.existsSync(result.backupFile)).toBe(true);
    }));
    const partialNames = new Set(fs.readdirSync(namesDir).flatMap((file) => (
      fs.readFileSync(path.join(namesDir, file), "utf8").split("\n").filter((name) => name.endsWith(".partial"))
    )));
    expect(partialNames.size).toBe(2);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("touches a partial without a deadline so other backups do not treat it as abandoned", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-partial-heartbeat-");
    const mtimeFile = path.join(createTempDir("paperclip-db-partial-heartbeat-mtime-"), "mtime");
    // The fixture backdates its partial by two days (past the one-day
    // staleness rule), waits for guard polls, then records the partial's mtime.
    const script = `#!${process.execPath}\n` + [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `const dir = ${JSON.stringify(backupDir)};`,
      "const timer = setInterval(() => {",
      "  const name = fs.readdirSync(dir).find((entry) => entry.endsWith('.partial'));",
      "  if (!name) return;",
      "  clearInterval(timer);",
      "  const file = path.join(dir, name);",
      "  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);",
      "  fs.utimesSync(file, old, old);",
      "  setTimeout(() => {",
      `    fs.writeFileSync(${JSON.stringify(mtimeFile)}, String(fs.statSync(file).mtimeMs));`,
      "    process.stdout.write('SELECT 1;\\n-- PostgreSQL database dump complete\\n');",
      "  }, 500);",
      "}, 20);",
      "",
    ].join("\n");
    await withBackupLimitEnv({}, () => withPgDumpFixture(backupDir, script, async () => {
      const result = await runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "pg_dump",
        guardCheckIntervalMs: 20,
      });
      expect(fs.existsSync(result.backupFile)).toBe(true);
    }));
    expect(Date.now() - Number(fs.readFileSync(mtimeFile, "utf8"))).toBeLessThan(60_000);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it.each([
    { name: "PAPERCLIP_BACKUP_MIN_FREE_BYTES", value: String(1024 * 1024), error: /Refusing to start backup/ },
    { name: "PAPERCLIP_BACKUP_FREE_SPACE_MULTIPLIER", value: "3", error: /Refusing to start backup/ },
    { name: "PAPERCLIP_BACKUP_MAX_BYTES", value: "1", error: /Database backup aborted: archive reached/ },
    { name: "PAPERCLIP_BACKUP_MAX_SECONDS", value: "1", error: /Database backup aborted after/ },
  ])("turns a limit on from $name", async ({ name, value, error }) => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-limit-env-");
    await withBackupLimitEnv({ [name]: value }, () => withPgDumpFixture(
      backupDir,
      "#!/bin/sh\nprintf 'SELECT 1;\\n-- PostgreSQL database dump complete\\n'\n",
      async () => {
        // A stalled verification read outlasts a one-second time limit.
        partialProbes.stallReads = name === "PAPERCLIP_BACKUP_MAX_SECONDS";
        try {
          await expect(runDatabaseBackup({
            connectionString,
            backupDir,
            retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
            backupEngine: "pg_dump",
            guardCheckIntervalMs: 20,
            freeSpaceBytes: async () => 1024,
          })).rejects.toThrow(error);
        } finally {
          partialProbes.stallReads = false;
        }
      },
    ));
    expect(fs.readdirSync(backupDir).filter((entry) => entry.startsWith("paperclip-"))).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("falls back to JavaScript after a pg_dump disk-full error only when no limit is on", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-enospc-fallback-");
    const script = "#!/bin/sh\necho 'pg_dump: error: could not write: No space left on device' >&2\nexit 1\n";
    await withBackupLimitEnv({}, () => withPgDumpFixture(backupDir, script, async () => {
      const result = await runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "auto",
      });
      const sqlText = gunzipSync(fs.readFileSync(result.backupFile)).toString("utf8");
      expect(sqlText.trimEnd().endsWith("-- Paperclip database backup complete")).toBe(true);
      fs.rmSync(result.backupFile);

      await expect(runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "auto",
        maxDurationSeconds: 3600,
      })).rejects.toThrow(/No space left on device/);
    }));
    expect(fs.readdirSync(backupDir).filter((entry) => entry.startsWith("paperclip-"))).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("streams JavaScript backups through gzip without a plain SQL file", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-streaming-");
    const source = postgres(connectionString, { max: 1, onnotice: () => {} });
    try {
      await source.unsafe(`
        CREATE TABLE streaming_fixture (id integer PRIMARY KEY, payload text NOT NULL);
        INSERT INTO streaming_fixture VALUES (1, repeat('x', 65536));
      `);
    } finally {
      await source.end();
    }

    const result = await runDatabaseBackup({
      connectionString,
      backupDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      backupEngine: "javascript",
      freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
    });

    const names = fs.readdirSync(backupDir);
    expect(names).toEqual([path.basename(result.backupFile)]);
    expect(names.some((name) => name.endsWith(".sql"))).toBe(false);
    const sqlText = gunzipSync(fs.readFileSync(result.backupFile)).toString("utf8");
    expect(sqlText).toContain("streaming_fixture");
    expect(sqlText.trimEnd().endsWith("-- Paperclip database backup complete")).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("rejects a pg_dump archive without a completion trailer and keeps no partial file", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-trailer-");
    const executable = path.join(backupDir, "pg-dump-fixture");
    fs.writeFileSync(executable, "#!/bin/sh\nprintf 'SELECT 1;\\n'\n", { mode: 0o700 });
    const previous = process.env.PAPERCLIP_PG_DUMP_PATH;
    process.env.PAPERCLIP_PG_DUMP_PATH = executable;
    try {
      await expect(runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "pg_dump",
        freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
      })).rejects.toThrow(/completion trailer is missing/);
      expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_PG_DUMP_PATH;
      else process.env.PAPERCLIP_PG_DUMP_PATH = previous;
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("aborts a JavaScript backup when the archive exceeds maxOutputBytes", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-size-guard-");
    const source = postgres(connectionString, { max: 1, onnotice: () => {} });
    try {
      await source.unsafe(`
        CREATE TABLE size_guard_fixture (id integer PRIMARY KEY, payload text NOT NULL);
        INSERT INTO size_guard_fixture SELECT g, repeat('x', 8192) FROM generate_series(1, 400) g;
      `);
    } finally {
      await source.end();
    }

    await expect(runDatabaseBackup({
      connectionString,
      backupDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      backupEngine: "javascript",
      maxOutputBytes: 0,
      guardCheckIntervalMs: 5,
      freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
    })).rejects.toThrow(/Database backup aborted/);
    expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("rejects a pg_dump archive that passes maxOutputBytes before the first guard poll", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-fast-size-");
    await withPgDumpFixture(
      backupDir,
      "#!/bin/sh\nprintf 'SELECT 1;\\n-- PostgreSQL database dump complete\\n'\n",
      async () => {
        await expect(runDatabaseBackup({
          connectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          backupEngine: "pg_dump",
          maxOutputBytes: 1,
          guardCheckIntervalMs: 60_000,
          freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
        })).rejects.toThrow(/Database backup aborted: archive reached/);
      },
    );
    expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("rejects a JavaScript archive that passes maxOutputBytes only when gzip flushes", async () => {
    const connectionString = await createTempDatabase();
    const referenceDir = createTempDir("paperclip-db-final-size-reference-");
    const backupDir = createTempDir("paperclip-db-final-size-");
    const reference = await runDatabaseBackup({
      connectionString,
      backupDir: referenceDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      backupEngine: "javascript",
      freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
    });

    // The last deflate block and the 8-byte gzip trailer land only after the
    // final in-stream check, so a limit just under the finished size is crossed
    // only once gzip has flushed.
    await expect(runDatabaseBackup({
      connectionString,
      backupDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      backupEngine: "javascript",
      maxOutputBytes: reference.sizeBytes - 4,
      guardCheckIntervalMs: 60_000,
      freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
    })).rejects.toThrow(/Database backup aborted: archive reached/);
    expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("cancels a JavaScript backup query blocked on a table lock when maxDurationSeconds elapses", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-lock-timeout-");
    const holder = postgres(connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(() => holder.end({ timeout: 0 }));
    await holder.unsafe(`
      CREATE TABLE lock_fixture (id integer PRIMARY KEY);
      INSERT INTO lock_fixture VALUES (1);
    `);
    const lockHolder = await holder.reserve();
    try {
      await lockHolder`BEGIN`;
      await lockHolder`LOCK TABLE lock_fixture IN ACCESS EXCLUSIVE MODE`;

      const startedAt = Date.now();
      await expect(runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "javascript",
        maxDurationSeconds: 1,
        guardCheckIntervalMs: 20,
        freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
      })).rejects.toThrow(/Database backup aborted after/);
      expect(Date.now() - startedAt).toBeLessThan(15_000);
      expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);

      // The cancelled query must leave the lock queue now, not when the lock is released.
      const observer = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        let waiting = -1;
        for (let attempt = 0; attempt < 50 && waiting !== 0; attempt++) {
          const rows = await observer<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
          `;
          waiting = rows[0]?.n ?? -1;
          if (waiting !== 0) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
        expect(waiting).toBe(0);
      } finally {
        await observer.end();
      }
    } finally {
      await lockHolder`ROLLBACK`.catch(() => {});
      lockHolder.release();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("force-kills a pg_dump that ignores SIGTERM after a guard abort", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-sigkill-");
    await withPgDumpFixture(
      backupDir,
      `#!${process.execPath}\n`
        + "process.on('SIGTERM', () => {});\n"
        + "setInterval(() => process.stdout.write('SELECT 1;\\n'), 50);\n",
      async () => {
        const startedAt = Date.now();
        await expect(runDatabaseBackup({
          connectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          backupEngine: "pg_dump",
          maxDurationSeconds: 1,
          guardCheckIntervalMs: 20,
          freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
        })).rejects.toThrow(/Database backup aborted after/);
        expect(Date.now() - startedAt).toBeLessThan(15_000);
      },
    );
    expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("does not start a JavaScript re-dump in auto mode when publishing the pg_dump archive fails", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-publish-failure-");
    await withPgDumpFixture(backupDir, "#!/bin/sh\nprintf 'SELECT 1;\\n'\n", async () => {
      await expect(runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "auto",
        freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
      })).rejects.toThrow(/completion trailer is missing/);
    });
    expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it.skipIf(process.getuid?.() === 0)(
    "fails the backup instead of the process when the archive cannot be read back",
    async () => {
      const connectionString = await createTempDatabase();
      const backupDir = createTempDir("paperclip-db-verify-read-error-");
      // The archive stays writable through the open descriptor, but the
      // verification read gets EACCES when it opens the file.
      const script = [
        "#!/bin/sh",
        `while ! ls '${backupDir}'/paperclip-*.partial >/dev/null 2>&1; do sleep 0.05; done`,
        `chmod 000 '${backupDir}'/paperclip-*.partial`,
        "printf 'SELECT 1;\\n-- PostgreSQL database dump complete\\n'",
        "",
      ].join("\n");
      await withPgDumpFixture(backupDir, script, async () => {
        await expect(runDatabaseBackup({
          connectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          backupEngine: "pg_dump",
          freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
        })).rejects.toThrow(/Backup archive verification failed .*EACCES/);
      });
      expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );

  it("removes abandoned partial archives before the free-space check and keeps live ones", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-abandoned-partial-");
    const hourMs = 60 * 60 * 1000;
    const partial = (name: string, ageMs: number) => {
      const file = path.join(backupDir, name);
      fs.writeFileSync(file, Buffer.alloc(1024));
      const writtenAt = new Date(Date.now() - ageMs);
      fs.utimesSync(file, writtenAt, writtenAt);
      return file;
    };
    // The owner's deadline is in the name. A partial with a passed deadline has
    // no owner, whatever its age. A partial with a future deadline can wait on
    // a lock without writes for longer than this caller's own limit.
    const runId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const expired = partial(`paperclip-20200101-000000.sql.gz.${runId}.until-${Date.now() - 2 * hourMs}.partial`, 2 * hourMs);
    const live = partial(`paperclip-20200101-000001.sql.gz.${runId}.until-${Date.now() + 2 * hourMs}.partial`, 2 * hourMs);
    // A partial without a deadline expires after a day without a write.
    const noDeadlineOld = partial(`paperclip-20200101-000002.sql.gz.${runId}.partial`, 25 * hourMs);
    const noDeadlineRecent = partial(`paperclip-20200101-000003.sql.gz.${runId}.partial`, 2 * hourMs);
    // Older builds named partials without a run id.
    const olderExpired = partial(`paperclip-20200101-000004.sql.gz.until-${Date.now() - 2 * hourMs}.partial`, 2 * hourMs);
    const legacyOld = partial("paperclip-20200101-000005.sql.gz.partial", 25 * hourMs);
    const legacyRecent = partial("paperclip-20200101-000006.sql.gz.partial", 2 * hourMs);
    const otherPrefix = partial(`other-20200101-000000.sql.gz.${runId}.until-${Date.now() - 2 * hourMs}.partial`, 2 * hourMs);

    const result = await runDatabaseBackup({
      connectionString,
      backupDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      backupEngine: "javascript",
      maxDurationSeconds: 60,
      minFreeBytes: 1024 * 1024,
      // The abandoned archives are what leave too little room for a new dump.
      freeSpaceBytes: async () => (
        fs.existsSync(expired) || fs.existsSync(legacyOld) ? 1024 : 10 * 1024 * 1024 * 1024
      ),
    });

    expect(fs.existsSync(expired)).toBe(false);
    expect(fs.existsSync(noDeadlineOld)).toBe(false);
    expect(fs.existsSync(olderExpired)).toBe(false);
    expect(fs.existsSync(legacyOld)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(noDeadlineRecent)).toBe(true);
    expect(fs.existsSync(legacyRecent)).toBe(true);
    expect(fs.existsSync(otherPrefix)).toBe(true);
    expect(fs.existsSync(result.backupFile)).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("does not delete the partial of a live backup that waits on a lock under a longer time limit", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-live-partial-");
    const holder = postgres(connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(() => holder.end({ timeout: 0 }));
    await holder.unsafe(`
      CREATE TABLE live_partial_fixture (id integer PRIMARY KEY);
      INSERT INTO live_partial_fixture VALUES (1);
    `);
    const lockHolder = await holder.reserve();
    let owner: ReturnType<typeof runDatabaseBackup> | null = null;
    try {
      await lockHolder`BEGIN`;
      await lockHolder`LOCK TABLE live_partial_fixture IN ACCESS EXCLUSIVE MODE`;

      // A server backup with a 2 h limit blocks on the lock and stops writing.
      owner = runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "javascript",
        maxDurationSeconds: 7200,
        freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
      });
      owner.catch(() => {});
      let ownerPartial: string | undefined;
      for (let attempt = 0; attempt < 100 && !ownerPartial; attempt++) {
        ownerPartial = fs.readdirSync(backupDir).find((name) => name.endsWith(".partial"));
        if (!ownerPartial) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      }
      expect(ownerPartial).toBeDefined();
      const ownerPartialPath = path.join(backupDir, ownerPartial!);
      // Simulate 80 minutes without a write: longer than the caller's limit
      // (default 1 h) plus the grace period, but inside the owner's 2 h limit.
      const lastWrite = new Date(Date.now() - 80 * 60 * 1000);
      fs.utimesSync(ownerPartialPath, lastWrite, lastWrite);

      // A CLI backup with the default limit starts during the wait.
      await expect(runDatabaseBackup({
        connectionString,
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        backupEngine: "javascript",
        maxDurationSeconds: 1,
        guardCheckIntervalMs: 20,
        freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
      })).rejects.toThrow(/Database backup aborted after/);
      expect(fs.existsSync(ownerPartialPath)).toBe(true);
    } finally {
      await lockHolder`ROLLBACK`.catch(() => {});
      lockHolder.release();
    }

    const result = await owner!;
    expect(fs.existsSync(result.backupFile)).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it.each(["pg_dump", "javascript"] as const)(
    "stops %s archive verification when maxDurationSeconds elapses and publishes nothing",
    async (backupEngine) => {
      const connectionString = await createTempDatabase();
      const backupDir = createTempDir(`paperclip-db-verify-deadline-${backupEngine}-`);
      const run = async () => {
        const startedAt = Date.now();
        partialProbes.stallReads = true;
        try {
          await expect(runDatabaseBackup({
            connectionString,
            backupDir,
            retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
            backupEngine,
            maxDurationSeconds: 2,
            guardCheckIntervalMs: 20,
            freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
          })).rejects.toThrow(/Database backup aborted after/);
        } finally {
          partialProbes.stallReads = false;
        }
        expect(Date.now() - startedAt).toBeLessThan(15_000);
      };
      if (backupEngine === "pg_dump") {
        await withPgDumpFixture(
          backupDir,
          "#!/bin/sh\nprintf 'SELECT 1;\\n-- PostgreSQL database dump complete\\n'\n",
          run,
        );
      } else {
        await run();
      }
      expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );

  it("cancels the current backend after the dump connection outlives its postgres.js max_lifetime", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-lifetime-cancel-");
    const holder = postgres(connectionString, { max: 2, onnotice: () => {} });
    cleanups.push(() => holder.end({ timeout: 0 }));
    // Tables dump in name order: the backup waits on a_fixture first, then on
    // b_fixture.
    await holder.unsafe(`
      CREATE TABLE a_fixture (id integer PRIMARY KEY);
      INSERT INTO a_fixture VALUES (1);
      CREATE TABLE b_fixture (id integer PRIMARY KEY);
      INSERT INTO b_fixture VALUES (1);
    `);
    const firstLock = await holder.reserve();
    const secondLock = await holder.reserve();
    const previousLifetime = process.env.PGMAX_LIFETIME;
    try {
      await firstLock`BEGIN`;
      await firstLock`LOCK TABLE a_fixture IN ACCESS EXCLUSIVE MODE`;
      await secondLock`BEGIN`;
      await secondLock`LOCK TABLE b_fixture IN ACCESS EXCLUSIVE MODE`;

      // postgres.js reads PGMAX_LIFETIME when no max_lifetime option is given.
      // One second stands in for its 30-60 minute default: the lifetime ends
      // while the backup waits on a_fixture, so the next query would run on a
      // new backend that the watchdog has never seen.
      process.env.PGMAX_LIFETIME = "1";
      const releaseFirst = setTimeout(() => { // test-budget:allow-sleep: postgres.js max_lifetime is whole seconds on its own real timer; the lock must outlast the 1s lifetime
        void firstLock`ROLLBACK`.catch(() => {});
      }, 2_000);
      try {
        await expect(runDatabaseBackup({
          connectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          backupEngine: "javascript",
          maxDurationSeconds: 5,
          guardCheckIntervalMs: 20,
          freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
        })).rejects.toThrow(/Database backup aborted after/);
      } finally {
        clearTimeout(releaseFirst);
        if (previousLifetime === undefined) delete process.env.PGMAX_LIFETIME;
        else process.env.PGMAX_LIFETIME = previousLifetime;
      }

      // The statement waiting on b_fixture must be cancelled, whichever
      // backend it runs on.
      const observer = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        let waiting = -1;
        for (let attempt = 0; attempt < 50 && waiting !== 0; attempt++) {
          const rows = await observer<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
          `;
          waiting = rows[0]?.n ?? -1;
          if (waiting !== 0) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
        expect(waiting).toBe(0);
      } finally {
        await observer.end();
      }
    } finally {
      await firstLock`ROLLBACK`.catch(() => {});
      await secondLock`ROLLBACK`.catch(() => {});
      firstLock.release();
      secondLock.release();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("does not stat the archive for every emitted JavaScript backup line", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-size-probe-");
    const rows = 20_000;
    const source = postgres(connectionString, { max: 1, onnotice: () => {} });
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
      connectionString,
      backupDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      backupEngine: "javascript",
      maxOutputBytes: 10 * 1024 * 1024 * 1024,
      guardCheckIntervalMs: 60_000,
      freeSpaceBytes: async () => 10 * 1024 * 1024 * 1024,
    });

    expect(fs.existsSync(result.backupFile)).toBe(true);
    // Each row emits an INSERT and a statement breakpoint. The probe must be
    // throttled, not run once per line.
    expect(partialProbes.count).toBeGreaterThan(0);
    expect(partialProbes.count).toBeLessThan(rows / 10);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("rejects a JavaScript archive that drops free space below the floor before the first guard poll", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-final-free-space-");
    let probes = 0;
    await expect(runDatabaseBackup({
      connectionString,
      backupDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      backupEngine: "javascript",
      minFreeBytes: 1024 * 1024,
      guardCheckIntervalMs: 60_000,
      // The preflight sees enough room. The finished archive used it up.
      freeSpaceBytes: async () => (probes++ === 0 ? 10 * 1024 * 1024 * 1024 : 1024),
    })).rejects.toThrow(/Database backup aborted: only .* free/);
    expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("rejects a pg_dump archive that drops free space below the floor before the first guard poll", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("paperclip-db-final-free-space-pg-dump-");
    let probes = 0;
    await withPgDumpFixture(
      backupDir,
      "#!/bin/sh\nprintf 'SELECT 1;\\n-- PostgreSQL database dump complete\\n'\n",
      async () => {
        await expect(runDatabaseBackup({
          connectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          backupEngine: "pg_dump",
          minFreeBytes: 1024 * 1024,
          guardCheckIntervalMs: 60_000,
          freeSpaceBytes: async () => (probes++ === 0 ? 10 * 1024 * 1024 * 1024 : 1024),
        })).rejects.toThrow(/Database backup aborted: only .* free/);
      },
    );
    expect(fs.readdirSync(backupDir).filter((name) => name.startsWith("paperclip-"))).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("preserves a post-pg_dump verification error without falling back or pruning", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("checkpoint-pg-dump-");
    const executable = path.join(backupDir, "pg-dump-fixture");
    fs.writeFileSync(executable, "#!/bin/sh\nprintf 'SELECT 1;\\n-- PostgreSQL database dump complete\\n'\n", { mode: 0o700 });
    const history = path.join(backupDir, "paperclip-history.sql.gz");
    const historyBytes = gzipSync("SELECT 'history';");
    fs.writeFileSync(history, historyBytes);
    fs.utimesSync(history, new Date(0), new Date(0));
    const previous = process.env.PAPERCLIP_PG_DUMP_PATH;
    process.env.PAPERCLIP_PG_DUMP_PATH = executable;
    const failure = new Error("fixture archive fsync failed");
    let verified = 0;
    try {
      await expect(runDatabaseBackup({
        connectionString, backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        verifyBeforePrune: async archive => {
          verified++;
          expect(gunzipSync(fs.readFileSync(archive)).toString()).toBe("SELECT 1;\n-- PostgreSQL database dump complete\n");
          throw failure;
        },
      })).rejects.toBe(failure);
      expect(verified).toBe(1);
      expect(fs.readFileSync(history)).toEqual(historyBytes);
      expect(fs.readdirSync(backupDir).filter(name => name.endsWith(".sql.gz"))).toEqual(["paperclip-history.sql.gz"]);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_PG_DUMP_PATH;
      else process.env.PAPERCLIP_PG_DUMP_PATH = previous;
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("preserves identity generation, sequence options and progress in JavaScript backups", async () => {
    const source = await createTempDatabase();
    const target = await createSiblingDatabase(source, "identity_restore_target");
    const sourceSql = postgres(source, { max: 1, onnotice: () => {} });
    const targetSql = postgres(target, { max: 1, onnotice: () => {} });
    try {
      await sourceSql.unsafe(`
        CREATE SCHEMA identity_fixture;
        CREATE TABLE identity_fixture.records (
          id bigint GENERATED ALWAYS AS IDENTITY (START WITH 7 INCREMENT BY 2) PRIMARY KEY,
          default_id integer GENERATED BY DEFAULT AS IDENTITY,
          value text NOT NULL
        );
        INSERT INTO identity_fixture.records (value) VALUES ('one'), ('two');
      `);
      const backup = await runDatabaseBackup({ connectionString: source, backupDir: createTempDir("identity-backup-"), backupEngine: "javascript", retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 } });
      await runDatabaseRestore({ connectionString: target, backupFile: backup.backupFile });
      expect(await targetSql`SELECT id::text, default_id, value FROM identity_fixture.records ORDER BY id`)
        .toEqual([{ id: "7", default_id: 1, value: "one" }, { id: "9", default_id: 2, value: "two" }]);
      expect(await targetSql`INSERT INTO identity_fixture.records (value) VALUES ('three') RETURNING id::text, default_id`)
        .toEqual([{ id: "11", default_id: 3 }]);
      await expect(targetSql`INSERT INTO identity_fixture.records (id, value) VALUES (99, 'explicit')`).rejects.toThrow("non-DEFAULT");
    } finally {
      await sourceSql.end();
      await targetSql.end();
    }
  }, 30_000);

  it(
    "keeps the newest backup for each retained calendar month",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const backupDir = createTempDir("paperclip-db-backup-retention-");
      const realDateNow = Date.now;
      Date.now = () => Date.UTC(2026, 2, 31, 12, 0, 0);

      const janNewest = path.join(backupDir, "paperclip-test-2026-01-28T12-00-00.sql.gz");
      const janOlder = path.join(backupDir, "paperclip-test-2026-01-10T12-00-00.sql.gz");
      const decOld = path.join(backupDir, "paperclip-test-2025-12-15T12-00-00.sql.gz");

      try {
        fs.writeFileSync(janNewest, "jan-newest");
        fs.writeFileSync(janOlder, "jan-older");
        fs.writeFileSync(decOld, "dec-old");

        fs.utimesSync(janNewest, new Date("2026-01-28T12:00:00Z"), new Date("2026-01-28T12:00:00Z"));
        fs.utimesSync(janOlder, new Date("2026-01-10T12:00:00Z"), new Date("2026-01-10T12:00:00Z"));
        fs.utimesSync(decOld, new Date("2025-12-15T12:00:00Z"), new Date("2025-12-15T12:00:00Z"));

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 2 },
          filenamePrefix: "paperclip-test",
        });

        expect(result.prunedCount).toBe(2);
        expect(fs.existsSync(janNewest)).toBe(true);
        expect(fs.existsSync(janOlder)).toBe(false);
        expect(fs.existsSync(decOld)).toBe(false);
      } finally {
        Date.now = realDateNow;
      }
    },
    30_000,
  );

  it(
    "backs up and restores large table payloads without materializing one giant string",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-backup-output-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE TYPE "public"."backup_test_state" AS ENUM ('pending', 'done');
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."backup_test_records" (
            "id" serial PRIMARY KEY,
            "title" text NOT NULL,
            "payload" text NOT NULL,
            "state" "public"."backup_test_state" NOT NULL,
            "metadata" jsonb,
            "created_at" timestamptz NOT NULL DEFAULT now()
          );
        `);
        await sourceSql.unsafe(`
          CREATE FUNCTION "public"."backup_test_mark_done"()
          RETURNS trigger
          LANGUAGE plpgsql
          AS $$
          BEGIN
            NEW."state" := 'done';
            RETURN NEW;
          END;
          $$;
          CREATE TRIGGER "backup_test_mark_done_trigger"
          BEFORE UPDATE OF "title" ON "public"."backup_test_records"
          FOR EACH ROW
          EXECUTE FUNCTION "public"."backup_test_mark_done"();
        `);

        const payload = "x".repeat(8192);
        for (let index = 0; index < 160; index += 1) {
          const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index));
          await sourceSql`
            INSERT INTO "public"."backup_test_records" (
              "title",
              "payload",
              "state",
              "metadata",
              "created_at"
            )
            VALUES (
              ${`row-${index}`},
              ${payload},
              ${index % 2 === 0 ? "pending" : "done"}::"public"."backup_test_state",
              ${JSON.stringify({ index, even: index % 2 === 0 })}::jsonb,
              ${createdAt}
            )
          `;
        }

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-test",
          backupEngine: "javascript",
        });

        expect(result.backupFile).toMatch(/paperclip-test-.*\.sql\.gz$/);
        expect(result.sizeBytes).toBeGreaterThan(0);
        expect(fs.existsSync(result.backupFile)).toBe(true);

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const counts = await restoreSql.unsafe<{ count: number }[]>(`
          SELECT count(*)::int AS count
          FROM "public"."backup_test_records"
        `);
        expect(counts[0]?.count).toBe(160);

        const sampleRows = await restoreSql.unsafe<{
          title: string;
          payload: string;
          state: string;
          metadata: { index: number; even: boolean } | string;
        }[]>(`
          SELECT "title", "payload", "state"::text AS "state", "metadata"
          FROM "public"."backup_test_records"
          WHERE "title" IN ('row-0', 'row-159')
          ORDER BY "title"
        `);
        expect(sampleRows.map((row) => ({
          ...row,
          metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
        }))).toEqual([
          {
            title: "row-0",
            payload,
            state: "pending",
            metadata: { index: 0, even: true },
          },
          {
            title: "row-159",
            payload,
            state: "done",
            metadata: { index: 159, even: false },
          },
        ]);

        await restoreSql.unsafe(`
          UPDATE "public"."backup_test_records"
          SET "title" = 'triggered'
          WHERE "title" = 'row-0'
        `);
        const triggeredRows = await restoreSql.unsafe<{ state: string }[]>(`
          SELECT "state"::text AS "state"
          FROM "public"."backup_test_records"
          WHERE "title" = 'triggered'
        `);
        expect(triggeredRows).toEqual([{ state: "done" }]);
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "backs up and restores non-public database schemas and migration history",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_full_logical_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-full-logical-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE SCHEMA IF NOT EXISTS "drizzle";
          CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
            "id" serial PRIMARY KEY,
            "hash" text NOT NULL,
            "created_at" bigint
          );
          INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at")
          VALUES ('paperclip-migration-history', 1770000000000);
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."backup_parent_records" (
            "id" uuid PRIMARY KEY,
            "name" text NOT NULL
          );
          INSERT INTO "public"."backup_parent_records" ("id", "name")
          VALUES ('11111111-1111-4111-8111-111111111111', 'parent');
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."plugin_rows" (
            "id" serial PRIMARY KEY,
            "note" text NOT NULL
          );
          CREATE TABLE "public"."audit_rows" (
            "id" serial PRIMARY KEY,
            "secret_note" text
          );
          INSERT INTO "public"."plugin_rows" ("note")
          VALUES ('public-collision');
          INSERT INTO "public"."audit_rows" ("secret_note")
          VALUES ('public-secret');
        `);
        await sourceSql.unsafe(`
          CREATE SCHEMA "plugin_backup_scope";
          CREATE TYPE "plugin_backup_scope"."plugin_status" AS ENUM ('ready', 'done');
          CREATE TABLE "plugin_backup_scope"."plugin_rows" (
            "id" serial PRIMARY KEY,
            "parent_id" uuid NOT NULL REFERENCES "public"."backup_parent_records"("id") ON DELETE CASCADE,
            "status" "plugin_backup_scope"."plugin_status" NOT NULL,
            "note" text NOT NULL
          );
          CREATE TABLE "plugin_backup_scope"."audit_rows" (
            "id" serial PRIMARY KEY,
            "secret_note" text
          );
          CREATE UNIQUE INDEX "plugin_rows_note_uq" ON "plugin_backup_scope"."plugin_rows" ("note");
          INSERT INTO "plugin_backup_scope"."plugin_rows" ("parent_id", "status", "note")
            VALUES ('11111111-1111-4111-8111-111111111111', 'ready', 'first');
          INSERT INTO "plugin_backup_scope"."audit_rows" ("secret_note")
          VALUES ('plugin-secret');
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-full-logical-test",
          backupEngine: "javascript",
          excludeTables: ["plugin_rows"],
          nullifyColumns: {
            audit_rows: ["secret_note"],
          },
        });

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const migrationRows = await restoreSql.unsafe<{ hash: string }[]>(`
          SELECT "hash"
          FROM "drizzle"."__drizzle_migrations"
          WHERE "hash" = 'paperclip-migration-history'
        `);
        expect(migrationRows).toEqual([{ hash: "paperclip-migration-history" }]);

        const pluginRows = await restoreSql.unsafe<{ note: string; status: string; parent_name: string }[]>(`
          SELECT r."note", r."status"::text AS "status", p."name" AS "parent_name"
          FROM "plugin_backup_scope"."plugin_rows" r
          JOIN "public"."backup_parent_records" p ON p."id" = r."parent_id"
        `);
        expect(pluginRows).toEqual([{ note: "first", status: "ready", parent_name: "parent" }]);

        const publicCollisionRows = await restoreSql.unsafe<{ count: number }[]>(`
          SELECT count(*)::int AS count
          FROM "public"."plugin_rows"
        `);
        expect(publicCollisionRows[0]?.count).toBe(0);

        const publicAuditRows = await restoreSql.unsafe<{ secret_note: string | null }[]>(`
          SELECT "secret_note"
          FROM "public"."audit_rows"
        `);
        expect(publicAuditRows).toEqual([{ secret_note: null }]);

        const pluginAuditRows = await restoreSql.unsafe<{ secret_note: string | null }[]>(`
          SELECT "secret_note"
          FROM "plugin_backup_scope"."audit_rows"
        `);
        expect(pluginAuditRows).toEqual([{ secret_note: "plugin-secret" }]);

        await expect(
          restoreSql.unsafe(`
            INSERT INTO "plugin_backup_scope"."plugin_rows" ("parent_id", "status", "note")
            VALUES ('11111111-1111-4111-8111-111111111111', 'done', 'first')
          `),
        ).rejects.toThrow();
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "preserves composite foreign key column order without duplicate referenced columns",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_composite_fk_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-composite-fk-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE SCHEMA "plugin_composite_fk";
          CREATE TABLE "plugin_composite_fk"."content_cases" (
            "id" uuid PRIMARY KEY,
            "company_id" uuid NOT NULL,
            "title" text NOT NULL,
            CONSTRAINT "content_cases_company_case_unique" UNIQUE ("company_id", "id")
          );
          CREATE TABLE "plugin_composite_fk"."content_case_signals" (
            "company_id" uuid NOT NULL,
            "case_id" uuid NOT NULL,
            "signal" text NOT NULL,
            "scopes" text[] NOT NULL,
            "warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
            CONSTRAINT "content_case_signals_company_case"
              FOREIGN KEY ("company_id", "case_id")
              REFERENCES "plugin_composite_fk"."content_cases" ("company_id", "id")
              ON DELETE CASCADE
          );
          INSERT INTO "plugin_composite_fk"."content_cases" ("company_id", "id", "title")
          VALUES (
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
            'case'
          );
          INSERT INTO "plugin_composite_fk"."content_case_signals" ("company_id", "case_id", "signal", "scopes", "warnings")
          VALUES (
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
            'signal',
            ARRAY['upstream_import:preview', 'scope with space', 'quoted "scope"', 'NULL', 'null'],
            jsonb_build_array('json warning', jsonb_build_object('code', 'quoted "value"'))
          );
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-composite-fk-test",
          backupEngine: "javascript",
        });

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const rows = await restoreSql.unsafe<{
          signal: string;
          title: string;
          scopes: string[];
          warnings: Array<string | { code: string }>;
        }[]>(`
          SELECT s."signal", c."title", s."scopes", s."warnings"
          FROM "plugin_composite_fk"."content_case_signals" s
          JOIN "plugin_composite_fk"."content_cases" c
            ON c."company_id" = s."company_id"
           AND c."id" = s."case_id"
        `);
        expect(rows).toEqual([
          {
            signal: "signal",
            title: "case",
            scopes: ["upstream_import:preview", "scope with space", 'quoted "scope"', "NULL", "null"],
            warnings: ["json warning", { code: 'quoted "value"' }],
          },
        ]);

        await expect(
          restoreSql.unsafe(`
            INSERT INTO "plugin_composite_fk"."content_case_signals" ("company_id", "case_id", "signal", "scopes")
            VALUES (
              '11111111-1111-4111-8111-111111111111',
              '33333333-3333-4333-8333-333333333333',
              'orphan',
              ARRAY[]::text[]
            )
          `),
        ).rejects.toThrow();
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "restores fallback COPY data when child tables are dumped before parent tables",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_copy_fk_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-copy-fk-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });
      const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
      const originalPsqlPath = process.env.PAPERCLIP_PSQL_PATH;
      process.env.PAPERCLIP_PG_DUMP_PATH = "/bin/false";
      process.env.PAPERCLIP_PSQL_PATH = "/bin/false";

      try {
        await sourceSql.unsafe(`
          CREATE TABLE "public"."zzz_parent_records" (
            "id" uuid PRIMARY KEY,
            "name" text NOT NULL
          );
          CREATE TABLE "public"."aaa_child_records" (
            "id" uuid PRIMARY KEY,
            "parent_id" uuid NOT NULL REFERENCES "public"."zzz_parent_records"("id") ON DELETE CASCADE,
            "note" text NOT NULL
          );
          INSERT INTO "public"."zzz_parent_records" ("id", "name")
          VALUES ('11111111-1111-4111-8111-111111111111', 'parent');
          INSERT INTO "public"."aaa_child_records" ("id", "parent_id", "note")
          VALUES (
            '22222222-2222-4222-8222-222222222222',
            '11111111-1111-4111-8111-111111111111',
            'child emitted before parent'
          );
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-copy-fk-test",
          backupEngine: "auto",
        });

        const backupSql = gunzipSync(await fs.promises.readFile(result.backupFile)).toString("utf8");
        expect(backupSql.indexOf("-- Data for: public.aaa_child_records")).toBeGreaterThan(-1);
        expect(backupSql.indexOf("-- Data for: public.aaa_child_records")).toBeLessThan(
          backupSql.indexOf("-- Data for: public.zzz_parent_records"),
        );
        expect(backupSql).not.toContain(" FROM stdin;");

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const rows = await restoreSql.unsafe<{ note: string; name: string }[]>(`
          SELECT child."note", parent."name"
          FROM "public"."aaa_child_records" child
          JOIN "public"."zzz_parent_records" parent ON parent."id" = child."parent_id"
        `);
        expect(rows).toEqual([{ note: "child emitted before parent", name: "parent" }]);
      } finally {
        if (originalPgDumpPath === undefined) {
          delete process.env.PAPERCLIP_PG_DUMP_PATH;
        } else {
          process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
        }
        if (originalPsqlPath === undefined) {
          delete process.env.PAPERCLIP_PSQL_PATH;
        } else {
          process.env.PAPERCLIP_PSQL_PATH = originalPsqlPath;
        }
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "restores legacy public-only backups without migration history",
    async () => {
      const restoreConnectionString = await createTempDatabase();
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });
      const backupDir = createTempDir("paperclip-db-restore-manual-");
      const backupFile = path.join(backupDir, "manual.sql");

      try {
        await fs.promises.writeFile(
          backupFile,
          [
            "-- Paperclip database backup",
            "-- Created: 2026-04-06T00:00:00.000Z",
            "",
            "BEGIN;",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "CREATE TABLE public.restore_stream_test (id integer primary key, payload text not null);",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "INSERT INTO public.restore_stream_test (id, payload)",
            "VALUES (1, 'hello');",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "COMMIT;",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
          ].join("\n"),
          "utf8",
        );

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile,
        });

        const rows = await restoreSql.unsafe<{ payload: string }[]>(`
          SELECT payload
          FROM public.restore_stream_test
        `);
        expect(rows).toEqual([{ payload: "hello" }]);
      } finally {
        await restoreSql.end();
      }
    },
    20_000,
  );

});

describe("runDatabaseBackup (local PostgreSQL)", () => {
  it.skipIf(process.platform === "win32").for([
    { backupEngine: "javascript", native: false },
    { backupEngine: "auto", native: false },
    { backupEngine: "auto", native: true },
    { backupEngine: "pg_dump", native: true },
  ] as const)(
    "backs up and restores over a Unix socket with $backupEngine (native tools: $native)",
    { timeout: 60_000 },
    async ({ backupEngine, native }, context) => {
      const nativeClientMajors: number[] = [];
      if (native) {
        for (const command of [process.env.PAPERCLIP_PG_DUMP_PATH || "pg_dump", process.env.PAPERCLIP_PSQL_PATH || "psql"]) {
          const result = spawnSync(command, ["--version"], { timeout: 5_000, encoding: "utf8" });
          if (result.status !== 0) {
            context.skip("Native socket round trip requires both pg_dump and psql");
          }
          const major = result.stdout.match(/\(PostgreSQL\)\s+(\d+)/)?.[1];
          if (!major) context.skip("Cannot determine native PostgreSQL client versions");
          nativeClientMajors.push(Number(major));
        }
      }
      const options = { localOnly: true };
      const support = await getEmbeddedPostgresTestSupport(options);
      if (!support.supported) context.skip(support.reason ?? "Embedded PostgreSQL is not supported");
      const db = await startEmbeddedPostgresTestDatabase("paperclip-db-backup-socket-", options);
      context.onTestFinished(db.cleanup);
      const tcpUrl = db.connectionString;
      const probe = postgres(tcpUrl, { max: 1 });
      let socketDir: string;
      try {
        const [row] = await probe`SHOW unix_socket_directories`;
        socketDir = row.unix_socket_directories.split(",")[0].trim();
        if (native) {
          const [version] = await probe`SHOW server_version_num`;
          const serverMajor = Math.floor(Number(version.server_version_num) / 10_000);
          const [pgDumpMajor] = nativeClientMajors;
          if (pgDumpMajor < serverMajor) {
            context.skip(`pg_dump ${pgDumpMajor} cannot dump PostgreSQL ${serverMajor}`);
          }
          if (serverMajor < 17 && pgDumpMajor >= 17) {
            context.skip(`PostgreSQL ${serverMajor} cannot restore pg_dump ${pgDumpMajor}'s SET transaction_timeout`);
          }
        }
      } finally {
        await probe.end();
      }
      expect(path.isAbsolute(socketDir)).toBe(true);
      const url = new URL(tcpUrl);
      url.hostname = "127.0.0.2";
      url.searchParams.set("host", socketDir);
      const sourceUrl = url.toString();
      const targetUrl = await createSiblingDatabase(sourceUrl, "socket_restore_target");
      const source = createDb(sourceUrl, { connectTimeoutSeconds: 2 }).$client;
      const target = createDb(targetUrl, { connectTimeoutSeconds: 2 }).$client;
      const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
      const originalPsqlPath = process.env.PAPERCLIP_PSQL_PATH;
      try {
        if (!native) {
          const missingTools = createTempDir("paperclip-no-native-tools-");
          process.env.PAPERCLIP_PG_DUMP_PATH = path.join(missingTools, "pg_dump");
          process.env.PAPERCLIP_PSQL_PATH = path.join(missingTools, "psql");
        }
        const [connection] = await source`SELECT inet_server_addr() AS address`;
        expect(connection.address).toBeNull();
        expect(await getPostgresDataDirectory(sourceUrl)).toBe(await getPostgresDataDirectory(tcpUrl));
        await source`CREATE TABLE socket_probe (value text NOT NULL)`;
        await source`INSERT INTO socket_probe VALUES ('socket-backup-fixture')`;
        const backup = await runDatabaseBackup({
          connectionString: sourceUrl,
          backupDir: createTempDir("paperclip-socket-backup-"),
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 2 },
          backupEngine,
        });
        const dump = gunzipSync(fs.readFileSync(backup.backupFile)).toString("utf8");
        expect(dump).toContain(native ? "-- PostgreSQL database dump" : "-- Paperclip database backup");
        await runDatabaseRestore({ connectionString: targetUrl, backupFile: backup.backupFile });
        const [restored] = await target`SELECT value FROM socket_probe`;
        expect(restored.value).toBe("socket-backup-fixture");
      } finally {
        if (originalPgDumpPath === undefined) {
          delete process.env.PAPERCLIP_PG_DUMP_PATH;
        } else {
          process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
        }
        if (originalPsqlPath === undefined) {
          delete process.env.PAPERCLIP_PSQL_PATH;
        } else {
          process.env.PAPERCLIP_PSQL_PATH = originalPsqlPath;
        }
        await closeRegisteredClients(sourceUrl);
      }
    },
  );
});
