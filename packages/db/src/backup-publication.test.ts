import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createBufferedTextFileWriter, runDatabaseBackup } from "./backup-lib.js";

const require = createRequire(import.meta.url);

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
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import", require.resolve("tsx/esm"),
      fileURLToPath(new URL("../scripts/backup-publication.mts", import.meta.url)),
    ], { env: { ...process.env, PAPERCLIP_RUN_SCRATCH_DIR: scratch }, timeout: 60000, maxBuffer: 1024 * 1024 });
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({ fixtureOnly: true,
      verificationFailureAtomicity: "PASS", javascriptSnapshotAndRestore: "PASS",
      autoSnapshotAndRestore: "PASS", databaseTimeoutThenSuccess: "PASS",
      childTimeoutFailureThenSuccess: "PASS", uniquePublicationAndNoPruning: "PASS",
      pgDumpProtocolSuccess: "PASS", verifierTimeoutThenSuccess: "PASS" });
    expect(result.concurrentCommits).toBeGreaterThan(0);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}, 65000);
