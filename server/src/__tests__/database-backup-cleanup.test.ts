import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ backup: vi.fn(), finish: vi.fn() }));
vi.mock("@paperclipai/db", () => ({ runDatabaseBackup: mocks.backup, formatDatabaseBackupResult: () => "complete" }));
vi.mock("../services/task-admission.js", () => ({ beginIdleTrackedWork: () => mocks.finish }));
import { createDatabaseBackupOwner } from "../services/database-backup-owner.js";

it("holds exclusion until timeout cleanup settles, then permits the next run", async () => {
  const directory = await mkdtemp(path.join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? os.tmpdir(), "backup-owner-cleanup-"));
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  let cleaned!: () => void;
  const cleanup = new Promise<void>(resolve => { cleaned = resolve; });
  mocks.backup.mockImplementationOnce(async () => {
    started();
    await cleanup;
    throw new Error("Database backup deadline exceeded");
  }).mockResolvedValueOnce({ backupFile: "complete.sql.gz", sizeBytes: 100, prunedCount: 0 });
  const run = createDatabaseBackupOwner({ connectionString: "unused", backupDir: directory,
    getRetention: async () => ({ dailyDays: 1, weeklyWeeks: 1, monthlyMonths: 1 }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
  try {
    const first = run("manual");
    const rejected = expect(first).rejects.toThrow("deadline");
    await entered;
    await expect(run("scheduled")).resolves.toBeNull();
    await expect(run("manual")).rejects.toMatchObject({ status: 409 });
    expect(mocks.finish).not.toHaveBeenCalled();
    cleaned();
    await rejected;
    expect(mocks.finish).toHaveBeenCalledTimes(1);
    await expect(run("manual")).resolves.toMatchObject({ sizeBytes: 100 });
    expect(mocks.finish).toHaveBeenCalledTimes(2);
  } finally { cleaned(); await rm(directory, { recursive: true, force: true }); }
});
