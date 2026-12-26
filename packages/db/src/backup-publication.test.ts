import { execFile, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import fs from "node:fs";
import { runBackupQualification } from "./backup-qualification-fixture.js";
import { publishBackupArchive } from "./backup-persistence.js";
import { createBackupConnection, createBufferedTextFileWriter, runDatabaseBackup } from "./backup-lib.js";

const require = createRequire(import.meta.url);

it("keeps backup identity and cleanup limits authoritative over URL parameters", async () => {
  const url = "postgres://fixture:encoded%40password@localhost:55432/fixture"
    + "?application_name=configured&application_name=duplicate&statement_timeout=0"
    + "&statement_timeout=60000&connect_timeout=60&max=10&host=/fixture/socket&search_path=public";
  const source = createBackupConnection(url, "owned-source", 5);
  const cleanup = createBackupConnection(url, "paperclip-backup-cleanup", 2, 3000);
  try {
    // Read the real driver's parsed options without opening a network connection.
    expect(source.options.connection).toMatchObject({ application_name: "owned-source", statement_timeout: "60000", search_path: "public" });
    expect(cleanup.options.connection).toMatchObject({ application_name: "paperclip-backup-cleanup", statement_timeout: "3000", search_path: "public" });
    expect(source.options).toMatchObject({ max: 1, connect_timeout: 5, host: ["/fixture/socket"], port: [55432], database: "fixture", user: "fixture" });
    expect(cleanup.options).toMatchObject({ max: 1, connect_timeout: 2, host: ["/fixture/socket"], port: [55432], database: "fixture", user: "fixture" });
  } finally {
    await source.end({ timeout: 0 });
    await cleanup.end({ timeout: 0 });
  }
});

it("never truncates or removes a file it failed to create exclusively", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "backup-exclusive-"));
  const file = path.join(directory, "existing.sql");
  try {
    await writeFile(file, "historical");
    const writer = createBufferedTextFileWriter(file);
    writer.emit("replacement");
    await expect(writer.close()).rejects.toMatchObject({ code: "EEXIST" });
    await writer.abort();
    expect(await readFile(file, "utf8")).toBe("historical");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("rejects invalid deadlines before opening any database or file", async () => {
  for (const timeoutMs of [0, -1, NaN, Infinity, 2 ** 32]) {
    await expect(runDatabaseBackup({ connectionString: "unused", backupDir: "unused",
      retention: { dailyDays: 1, weeklyWeeks: 1, monthlyMonths: 1 }, timeoutMs })).rejects.toThrow("timeoutMs");
  }
});

// One cluster covers publication, snapshot/restore integrity, failure, and timeout
// recovery. This avoids replaying the application migration history per assertion.
it("qualifies publication and bounded cleanup against disposable PostgreSQL", async ({ skip }) => {
  if (process.platform === "win32" || process.getuid?.() === 0) skip("Fixture requires a non-root POSIX PostgreSQL host");
  const scratch = await mkdtemp(path.join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? os.tmpdir(), "backup-qualification-"));
  try {
    const result = await runBackupQualification({ scratchRoot: scratch });
    expect(result).toMatchObject({ fixtureOnly: true,
      verificationFailureAtomicity: "PASS", javascriptSnapshotAndRestore: "PASS",
      autoSnapshotAndRestore: "PASS", databaseTimeoutThenSuccess: "PASS",
      autoTemporalPrecisionRestore: "PASS", javascriptTemporalPrecisionRestore: "PASS",
      configuredApplicationNameJavascriptAndFallback: "PASS", unrelatedSessionSurvivesCancellation: "PASS",
      childTimeoutFailureThenSuccess: "PASS", uniquePublicationAndNoPruning: "PASS",
      pgDumpProtocolSuccess: "PASS", verifierTimeoutThenSuccess: "PASS" });
    expect(result.concurrentCommits).toBeGreaterThan(0);
  } finally {
    // A failed shutdown leaves its cluster available for operator cleanup.
    if (fs.readdirSync(scratch).length === 0) await rm(scratch, { recursive: true });
  }
}, 80000);

// Portable persistence coverage runs on Windows too; only the database fixture is POSIX.
it.each(["EPERM", "EACCES", "EINVAL", "EISDIR", "ENOTSUP"])("publishes on Windows when directory open is unsupported (%s)", async code => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "backup-persistence-"));
  const staged = path.join(directory, "staged");
  const published = path.join(directory, "archive.sql.gz");
  await writeFile(staged, "complete archive");
  const open = fs.openSync;
  const spy = vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    if (args[0] === directory) throw Object.assign(new Error(code), { code });
    return open(...args);
  });
  try {
    publishBackupArchive(staged, published, directory, () => {}, "win32");
    expect(await readFile(published, "utf8")).toBe("complete archive");
  } finally { spy.mockRestore(); await rm(directory, { recursive: true, force: true }); }
});

it.each([
  ["linux", "open", "EPERM"], ["darwin", "sync", "EINVAL"],
  ["win32", "open", "EIO"], ["win32", "sync", "EIO"],
  ["win32", "archive", "EPERM"], ["win32", "close", "EIO"],
] as const)("rejects persistence errors on %s at %s (%s)", async (platform, boundary, code) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "backup-persistence-"));
  const staged = path.join(directory, "staged");
  const published = path.join(directory, "archive.sql.gz");
  const historical = path.join(directory, "historical.sql.gz");
  await writeFile(staged, "complete archive");
  await writeFile(historical, "historical");
  const failure = Object.assign(new Error(code), { code });
  const open = fs.openSync, sync = fs.fsyncSync, close = fs.closeSync;
  let directoryFd: number | undefined;
  const openSpy = vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    if (args[0] === directory) {
      if (boundary === "open") throw failure;
      // A file descriptor lets the injected Windows sync path run on every host.
      return directoryFd = open(staged, "r+");
    }
    return open(...args);
  });
  const syncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if ((boundary === "archive" && fd !== directoryFd) || (boundary === "sync" && fd === directoryFd)) throw failure;
    sync(fd);
  });
  const closeSpy = vi.spyOn(fs, "closeSync").mockImplementation(fd => {
    close(fd);
    if (boundary === "close" && fd === directoryFd) throw failure;
  });
  try {
    expect(() => publishBackupArchive(staged, published, directory, () => {}, platform)).toThrow(failure);
    expect(fs.existsSync(published)).toBe(false);
    expect(await readFile(historical, "utf8")).toBe("historical");
  } finally { openSpy.mockRestore(); syncSpy.mockRestore(); closeSpy.mockRestore(); await rm(directory, { recursive: true, force: true }); }
});

it("closes unsupported Windows directory sync handles and preserves no-clobber publication", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "backup-persistence-"));
  const staged = path.join(directory, "staged"), published = path.join(directory, "archive.sql.gz");
  await writeFile(staged, "complete archive");
  const open = fs.openSync, sync = fs.fsyncSync;
  let directoryFd: number | undefined;
  const openSpy = vi.spyOn(fs, "openSync").mockImplementation((...args) =>
    args[0] === directory ? directoryFd = open(staged, "r+") : open(...args));
  const syncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (fd === directoryFd) throw Object.assign(new Error("unsupported"), { code: "EINVAL" });
    sync(fd);
  });
  const closeSpy = vi.spyOn(fs, "closeSync");
  try {
    publishBackupArchive(staged, published, directory, () => {}, "win32");
    expect(closeSpy).toHaveBeenCalledWith(directoryFd);
    expect(openSpy).toHaveBeenCalledWith(staged, "r+");
    // Restore injection so descriptor reuse cannot confuse the second attempt.
    openSpy.mockRestore(); syncSpy.mockRestore();
    await writeFile(staged, "original inode");
    const other = path.join(directory, "other");
    await writeFile(other, "replacement");
    expect(() => publishBackupArchive(other, published, directory, () => {}, "win32")).toThrow();
    expect(await readFile(published, "utf8")).toBe("original inode");
  } finally { vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["timeout", "startup failure"] as const)("stops PostgreSQL and reaps the fixture on %s", async mode => {
  const scratch = await mkdtemp(path.join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? os.tmpdir(), "backup-interruption-"));
  let postgresPid: number | undefined, workerPid: number | undefined;
  try {
    await expect(runBackupQualification({ scratchRoot: scratch, workerMode: "wait",
      workerTimeoutMs: 250,
      onStarted(cluster) {
        postgresPid = Number(fs.readFileSync(path.join(cluster.data, "postmaster.pid"), "utf8").split("\n")[0]);
        if (mode === "startup failure") throw new Error("injected startup confirmation failure");
      },
      onWorkerSpawn(pid) { workerPid = pid; },
    })).rejects.toThrow(mode === "timeout" ? /deadline/ : /startup confirmation/);
    expect(postgresPid).toBeGreaterThan(0);
    expect(() => process.kill(postgresPid!, 0)).toThrow();
    if (mode === "timeout") {
      expect(workerPid).toBeGreaterThan(0);
      expect(() => process.kill(workerPid!, 0)).toThrow();
    }
    expect(fs.readdirSync(scratch)).toEqual([]);
  } finally { if (fs.readdirSync(scratch).length === 0) await rm(scratch, { recursive: true }); }
}, 20000);

it("handles SIGTERM in the parent before deleting the owned cluster", async ({ skip }) => {
  if (process.platform === "win32" || process.getuid?.() === 0) skip("Requires a non-root POSIX PostgreSQL host");
  const scratch = await mkdtemp(path.join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? os.tmpdir(), "backup-signal-"));
  const child = spawn(process.execPath, ["--import", require.resolve("tsx/esm"),
    fileURLToPath(new URL("../scripts/backup-publication.mts", import.meta.url))], {
    env: { ...process.env, PAPERCLIP_RUN_SCRATCH_DIR: scratch, PAPERCLIP_BACKUP_FIXTURE_MODE: "wait" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let owned: { data: string; pgCtl: string; workerPid: number } | undefined;
  let postgresPid: number | undefined;
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += chunk; });
  child.stdout!.resume();
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 15000);
  try {
    child.once("message", message => {
      owned = message as typeof owned;
      postgresPid = Number(fs.readFileSync(path.join(owned!.data, "postmaster.pid"), "utf8").split("\n")[0]);
      child.kill("SIGTERM");
    });
    const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    expect(exit).toEqual({ code: 1, signal: null });
    expect(stderr).toContain("Fixture interrupted by signal");
    expect(owned).toBeDefined();
    expect(() => process.kill(postgresPid!, 0)).toThrow();
    expect(() => process.kill(owned!.workerPid, 0)).toThrow();
    expect(fs.readdirSync(scratch)).toEqual([]);
  } finally {
    clearTimeout(watchdog);
    // Rescue only this fixture if the regression fails; never delete a live cluster.
    if (owned && fs.existsSync(owned.data)) {
      try { process.kill(-owned.workerPid, "SIGKILL"); } catch {}
      await promisify(execFile)(owned.pgCtl, ["-D", owned.data, "-m", "immediate", "-t", "3", "-w", "stop"], { timeout: 5000 }).catch(() => {});
      const status = await promisify(execFile)(owned.pgCtl, ["-D", owned.data, "status"], { timeout: 2000 }).then(() => 0, error => error.code);
      if (status === 3) await rm(scratch, { recursive: true });
    } else if (fs.readdirSync(scratch).length === 0) await rm(scratch, { recursive: true });
  }
}, 25000);

it("publishes complete files with the host filesystem and keeps existing names", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "backup-host-persistence-"));
  const staged = path.join(directory, "staged"), published = path.join(directory, "archive.sql.gz");
  const other = path.join(directory, "other");
  try {
    await writeFile(staged, "complete archive", { mode: 0o600 });
    await writeFile(other, "replacement");
    publishBackupArchive(staged, published, directory, () => {});
    expect(await readFile(published, "utf8")).toBe("complete archive");
    expect(() => publishBackupArchive(other, published, directory, () => {})).toThrow();
    expect(await readFile(published, "utf8")).toBe("complete archive");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("retains cluster files when parent shutdown cannot be confirmed", async ({ skip }) => {
  if (process.platform === "win32" || process.getuid?.() === 0) skip("Requires a non-root POSIX PostgreSQL host");
  const scratch = await mkdtemp(path.join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? os.tmpdir(), "backup-retained-"));
  let owned: { data: string; pgCtl: string; work: string } | undefined;
  try {
    await expect(runBackupQualification({ scratchRoot: scratch, onStarted(cluster) {
      owned = { ...cluster };
      // Lose the control executable after a successful start, without modifying it.
      cluster.pgCtl = path.join(scratch, "missing-pg-ctl");
      throw new Error("injected startup failure");
    } })).rejects.toThrow(/cleanup failed; retained/);
    expect(owned).toBeDefined();
    expect(fs.existsSync(path.join(owned!.data, "postmaster.pid"))).toBe(true);
    await promisify(execFile)(owned!.pgCtl, ["-D", owned!.data, "status"], { timeout: 2000 });
    expect(fs.existsSync(owned!.work)).toBe(true);
  } finally {
    if (owned) {
      await promisify(execFile)(owned.pgCtl, ["-D", owned.data, "-m", "immediate", "-t", "3", "-w", "stop"], { timeout: 5000 });
      const status = await promisify(execFile)(owned.pgCtl, ["-D", owned.data, "status"], { timeout: 2000 }).then(() => 0, error => error.code);
      expect(status).toBe(3);
      if (status === 3) await rm(scratch, { recursive: true });
    } else if (fs.readdirSync(scratch).length === 0) await rm(scratch, { recursive: true });
  }
}, 20000);
