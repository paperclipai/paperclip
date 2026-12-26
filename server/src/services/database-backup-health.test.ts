import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectDatabaseBackupHealth } from "./database-backup-health.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir), stat: vi.fn(actual.stat) };
});

const NOW = new Date("2026-09-30T12:00:00Z");
let directory: string;
const inspect = () => inspectDatabaseBackupHealth({ enabled: true, backupDir: directory, maxAgeHours: 24, now: NOW });

async function backup(name: string, ageHours: number, contents: string | Buffer = "backup") {
  const file = path.join(directory, name);
  await fs.writeFile(file, contents);
  const date = new Date(NOW.getTime() - ageHours * 3_600_000);
  await fs.utimes(file, date, date);
  return file;
}

beforeEach(async () => { vi.resetAllMocks(); directory = await fs.mkdtemp(path.join(os.tmpdir(), "backup-health-")); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(directory, { recursive: true, force: true }); });

describe("database backup health", () => {
  it("selects the newest backup by modification time", async () => {
    await backup("a.sql.gz", 1);
    await backup("z.sql.gz", 2);
    expect(await inspect()).toMatchObject({ status: "ok", latestBackup: { name: "a.sql.gz", ageHours: 1, sizeBytes: 6 }, warnings: [] });
  });

  it("reports an old backup as stale", async () => {
    await backup("old.sql.gz", 25);
    expect((await inspect()).warnings[0].code).toBe("database_backup_stale");
  });

  it("reports a missing directory as missing, without a check failure", async () => {
    await fs.rm(directory, { recursive: true });
    expect((await inspect()).warnings.map((warning) => warning.code)).toEqual(["database_backup_missing"]);
  });

  it("reports the first line of a failure marker", async () => {
    await backup("recent.sql.gz", 1);
    await fs.writeFile(path.join(directory, "db-backup-to-s3.failure"), "Backup upload failed\nprivate diagnostic\n");
    expect((await inspect()).lastFailure?.message).toBe("Backup upload failed");
  });

  it("reports an unreadable directory as a failed check", async () => {
    vi.mocked(fs.readdir).mockRejectedValueOnce(Object.assign(new Error("permission denied"), { code: "EACCES" }));
    expect((await inspect()).warnings.map((warning) => warning.code)).toEqual(["database_backup_check_failed"]);
  });

  it("ignores a backup removed by retention after the directory listing", async () => {
    await backup("removed.sql.gz", 1);
    vi.mocked(fs.stat).mockRejectedValueOnce(Object.assign(new Error("removed"), { code: "ENOENT" }));
    expect((await inspect()).warnings.map((warning) => warning.code)).toEqual(["database_backup_missing"]);
  });

  it("bounds metadata reads while scanning retained backups", async () => {
    for (let index = 0; index < 12; index++) await backup(`${index}.sql.gz`, index + 1);
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let active = 0;
    let peak = 0;
    vi.mocked(fs.stat).mockImplementation((async (...args: Parameters<typeof fs.stat>) => {
      const isArchive = String(args[0]).endsWith(".sql.gz");
      if (isArchive) {
        active++;
        peak = Math.max(peak, active);
      }
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return await actual.stat(...args);
      } finally {
        if (isArchive) active--;
      }
    }) as typeof fs.stat);
    expect((await inspect()).latestBackup?.name).toBe("0.sql.gz");
    // Count archive I/O only; parallel marker reads must not make a fully
    // sequential archive scan satisfy the lower bound.
    const archiveReads = vi.mocked(fs.stat).mock.calls.filter(([file]) => String(file).endsWith(".sql.gz"));
    expect(archiveReads).toHaveLength(12);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("lets a timer run while the filesystem observation is pending", async () => {
    let release!: () => void;
    const held = new Promise<string[]>((resolve) => { release = () => resolve([]); });
    vi.mocked(fs.readdir).mockImplementationOnce(() => held as unknown as ReturnType<typeof fs.readdir>);
    let finished = false;
    const pending = inspect().then((result) => { finished = true; return result; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(finished).toBe(false);
    } finally {
      release();
    }
    expect((await pending).warnings[0].code).toBe("database_backup_missing");
  });

  // Regression for REVIP-8079: an aborted backup run left a valid but
  // empty .sql.gz (gzip of zero bytes) that passed every existing check.
  it("warns and reports non-ok status for an empty .sql.gz", async () => {
    await backup("paperclip-20260911-135047.sql.gz", 1, gzipSync(Buffer.from("")));
    const result = await inspect();
    expect(result.status).toBe("warning");
    expect(result.warnings.map((w) => w.code)).toContain("database_backup_empty");
    expect(result.latestBackup?.empty).toBe(true);
  });

  it("reports ok for a complete, non-empty archive", async () => {
    await backup("paperclip-20260911-125024.sql.gz", 1, gzipSync(Buffer.from("CREATE TABLE example (id integer);")));
    const result = await inspect();
    expect(result.status).toBe("ok");
    expect(result.warnings).toEqual([]);
    expect(result.latestBackup?.empty).toBe(false);
  });

  it("does not trust a zero ISIZE trailer when the archive contains data", async () => {
    await backup(
      "paperclip-20260911-125024.sql.gz",
      1,
      Buffer.concat([
        gzipSync(Buffer.from("CREATE TABLE example (id integer);")),
        gzipSync(Buffer.from("")),
      ]),
    );
    const result = await inspect();
    expect(result.status).toBe("ok");
    expect(result.warnings).toEqual([]);
    expect(result.latestBackup?.empty).toBe(false);
  });
});
