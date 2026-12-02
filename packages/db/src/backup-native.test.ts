import { mkdtemp, readFile, readdir, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDatabaseBackup, runDatabaseRestore } from "./backup-lib.js";
vi.mock("postgres", () => ({ default: () => Object.assign(async () => [], { end: async () => {} }) }));
const dirs: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const sql = "--\n-- PostgreSQL database dump\n\nCREATE TABLE public.fixture (id int);\n-- PostgreSQL database dump complete\n--\n";
async function fixture(output: string, code = 0) {
  const dir = await mkdtemp(join(tmpdir(), "backup-native-")); dirs.push(dir);
  const bin = join(dir, "libpq-fixture"); const passfilePath = join(dir, "passfile-path");
  await writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const url = new URL(process.argv.find(arg => arg.startsWith('--dbname=')).slice(9));
if (url.password || process.env.PGPASSWORD) process.exit(21);
const passfile = process.env.PGPASSFILE;
if (!passfile || !fs.existsSync(passfile)) process.exit(22);
if (fs.readFileSync(passfile, 'utf8') !== '*:*:*:*:fixture-password\\n') process.exit(23);
fs.writeFileSync(${JSON.stringify(passfilePath)}, passfile);
process.stdin.resume();
setTimeout(() => { process.stdout.write(${JSON.stringify(output)}); process.exit(${code}); }, 30);
`, { mode: 0o700 });
  vi.stubEnv("PGPASSWORD", "inherited-fixture"); vi.stubEnv("PGPASSFILE", "/unused/fixture");
  vi.stubEnv("PAPERCLIP_PG_DUMP_PATH", bin); vi.stubEnv("PAPERCLIP_PSQL_PATH", bin);
  return { dir, passfilePath };
}
async function expectRemoved(path: string) {
  const { stat } = await import("node:fs/promises");
  await expect(stat(await readFile(path, "utf8"))).rejects.toMatchObject({ code: "ENOENT" });
}
const connectionString = "postgres://test:fixture-password@localhost/fixture";
const retention = { dailyDays: 1, weeklyWeeks: 0, monthlyMonths: 0 };
describe("native backup and restore credentials", () => {
  it("uses private credentials for both native consumers", async () => {
    const { dir, passfilePath } = await fixture(sql);
    const backup = await runDatabaseBackup({ connectionString, backupDir: dir, backupEngine: "pg_dump", retention });
    await expectRemoved(passfilePath);
    await runDatabaseRestore({ connectionString, backupFile: backup.backupFile });
    await expectRemoved(passfilePath);
  });
  it("rejects an incomplete native dump before verification or pruning", async () => {
    const { dir, passfilePath } = await fixture("SELECT 'private SQL fixture';\n");
    const history = join(dir, "paperclip-2000-01-01T00-00-00.sql.gz");
    await writeFile(history, gzipSync(sql)); await utimes(history, new Date(0), new Date(0));
    const verifyBeforePrune = vi.fn();
    await expect(runDatabaseBackup({ connectionString, backupDir: dir, backupEngine: "auto", retention, verifyBeforePrune })).rejects.toThrow("Database backup");
    expect(verifyBeforePrune).not.toHaveBeenCalled();
    expect((await readdir(dir)).filter(name => name.endsWith(".gz"))).toEqual(["paperclip-2000-01-01T00-00-00.sql.gz"]);
    await expectRemoved(passfilePath);
  });
  it("retains the caller durability gate after structural validation", async () => {
    const { dir, passfilePath } = await fixture(sql);
    const verifyBeforePrune = vi.fn(async () => { throw new Error("fixture durability failure"); });
    await expect(runDatabaseBackup({ connectionString, backupDir: dir, backupEngine: "pg_dump", retention, verifyBeforePrune })).rejects.toThrow("fixture durability failure");
    expect(verifyBeforePrune).toHaveBeenCalledOnce(); await expectRemoved(passfilePath);
  });
  it("removes credentials on native process failure", async () => {
    const { dir, passfilePath } = await fixture("", 24);
    await expect(runDatabaseBackup({ connectionString, backupDir: dir, backupEngine: "pg_dump", retention })).rejects.toThrow("exit code 24");
    await expectRemoved(passfilePath);
  });
});
