import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

// Execute the complete exported backup function, using a database with no
// objects. SQL transport is stubbed; filesystem, gzip, writer and child process
// are real. These tests do not claim database, scheduler or installation QA.
const state = vi.hoisted(() => ({ fault: "none", verified: false, queries: 0 }));
vi.mock("postgres", () => ({ default: () => {
  const sql = Object.assign(async () => { state.queries++; return []; }, {
    unsafe: () => [], end: async () => {},
  });
  return sql;
} }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const cleanup = (file: fs.PathLike, remove: () => unknown) => {
    if (String(file).endsWith(".sql")) {
      if (state.fault === "missing-raw") actual.rmSync(file, { force: true });
      if (state.fault === "cleanup-denied") {
        throw Object.assign(new Error("fixture raw cleanup denied"), { code: "EACCES" });
      }
    }
    return remove();
  };
  return {
    ...actual,
    unlinkSync: (file: fs.PathLike) => cleanup(file, () => actual.unlinkSync(file)),
    rmSync: (file: fs.PathLike, options: fs.RmOptions) => cleanup(file, () => actual.rmSync(file, options)),
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      if (state.fault === "prune-denied" && state.verified) {
        throw Object.assign(new Error("fixture retention scan denied"), { code: "EACCES" });
      }
      return actual.readdirSync(...args);
    },
  };
});
import { runDatabaseBackup } from "./backup-lib.js";

const fixtures: string[] = [];
const savedDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
afterEach(() => {
  state.fault = "none";
  state.verified = false;
  state.queries = 0;
  if (savedDumpPath === undefined) delete process.env.PAPERCLIP_PG_DUMP_PATH;
  else process.env.PAPERCLIP_PG_DUMP_PATH = savedDumpPath;
  for (const dir of fixtures.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(dir)).toBe(false);
  }
});

describe("verified recovery point survives later housekeeping errors", () => {
  const cases = [
    ["javascript", "none"], ["javascript", "missing-raw"],
    ["javascript", "cleanup-denied"], ["javascript", "prune-denied"],
    ["javascript", "verify-denied"], ["pg_dump", "none"],
    ["pg_dump", "prune-denied"], ["pg_dump", "verify-denied"],
  ] as const;
  it.each(cases)("%s / %s", async (engine, fault) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hom4074-module-"));
    fixtures.push(dir);
    const history = path.join(dir, "paperclip-20000101-000000.sql.gz");
    const historyBytes = gzipSync("SELECT 'retained prior recovery point';");
    fs.writeFileSync(history, historyBytes);
    const dump = path.join(dir, "pg-dump-fixture");
    fs.writeFileSync(dump, "#!/bin/sh\nprintf 'SELECT 1;\\n'\n", { mode: 0o700 });
    process.env.PAPERCLIP_PG_DUMP_PATH = dump;
    const verificationError = new Error("fixture durability verification denied");
    let archive = "";
    state.fault = fault;
    const operation = runDatabaseBackup({
      connectionString: "postgres://fixture:fixture@127.0.0.1:1/fixture",
      backupDir: dir, backupEngine: engine,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      verifyBeforePrune: async file => {
        archive = file;
        const sql = gunzipSync(fs.readFileSync(file)).toString();
        expect(sql).toContain(engine === "pg_dump" ? "SELECT 1;" : "COMMIT;");
        if (fault === "verify-denied") throw verificationError;
        state.verified = true;
      },
    });
    if (fault === "verify-denied") await expect(operation).rejects.toBe(verificationError);
    else if (fault.endsWith("denied")) await expect(operation).rejects.toMatchObject({ code: "EACCES" });
    else {
      const result = await operation;
      expect(result.backupFile).toBe(archive);
      expect(result.sizeBytes).toBeGreaterThan(0);
      expect(result.prunedCount).toBe(0);
    }
    expect(archive).not.toBe("");
    expect(fs.existsSync(archive)).toBe(fault !== "verify-denied");
    if (fault !== "verify-denied") expect(gunzipSync(fs.readFileSync(archive)).length).toBeGreaterThan(0);
    expect(fs.readFileSync(history)).toEqual(historyBytes);
    expect(state.queries).toBeGreaterThan(0);
  });
});
