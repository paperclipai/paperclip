// Disposable PostgreSQL qualification. Never accepts a source database URL.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { prepareEmbeddedPostgresNativeRuntime } from "../src/embedded-postgres-native.ts";
import { gunzipSync } from "node:zlib";
import { runDatabaseBackup, runDatabaseRestore } from "../src/backup-lib.ts";
const require = createRequire(new URL("../package.json", import.meta.url));
const postgres = require("postgres") as typeof import("postgres");
const run = promisify(execFile);
await prepareEmbeddedPostgresNativeRuntime();
const nativeRequire = createRequire(require.resolve("embedded-postgres"));
const nativeEntry = nativeRequire.resolve(`@embedded-postgres/${process.platform}-${process.arch}`);
const native = await import(pathToFileURL(nativeEntry).href);
const bin = process.env.PAPERCLIP_TEST_POSTGRES_BIN ?? path.dirname(native.pg_ctl);
const scratch = process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? process.env.PAPERCLIP_SCRATCH_DIR;
assert(bin && scratch, "Set PAPERCLIP_TEST_POSTGRES_BIN and run-owned scratch");
const work = fs.mkdtempSync(path.join(scratch, "backup-publication-"));
const data = path.join(work, "db");
const port = await new Promise<number>((resolve, reject) => {
  const server = net.createServer();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const port = (server.address() as net.AddressInfo).port;
    server.close(() => resolve(port));
  });
});
assert(![5432, 54329, 54330].includes(port));
const sourceUrl = `postgres://fixture@127.0.0.1:${port}/postgres`;
const clients: ReturnType<typeof postgres>[] = [];
const connect = (url = sourceUrl) => { const sql = postgres(url, { max: 1, onnotice: () => {} }); clients.push(sql); return sql; };
const results: Record<string, unknown> = { fixtureOnly: true, startedAt: new Date().toISOString() };
const previousDump = process.env.PAPERCLIP_PG_DUMP_PATH;
const previousPsql = process.env.PAPERCLIP_PSQL_PATH;
let started = false;
let changing = false;
let mutation: Promise<void> | undefined;
try {
  await run(path.join(bin, "initdb"), ["-D", data, "-U", "fixture", "-A", "trust", "--encoding=UTF8", "--locale=C"]);
  await run(path.join(bin, "pg_ctl"), ["-D", data, "-l", path.join(work, "postgres.log"), "-o", `-p ${port} -h 127.0.0.1 -c unix_socket_directories=''`, "-w", "start"]);
  started = true;
  const sql = connect();
  await sql.unsafe(`
    CREATE TABLE a_epoch (id integer PRIMARY KEY, epoch integer NOT NULL);
    CREATE TABLE m_filler (id integer PRIMARY KEY, payload text NOT NULL);
    CREATE TABLE z_epoch (id integer PRIMARY KEY REFERENCES a_epoch(id), epoch integer NOT NULL);
    INSERT INTO a_epoch VALUES (1,0); INSERT INTO z_epoch VALUES (1,0);
    INSERT INTO m_filler SELECT n, repeat('synthetic fixture ',32) FROM generate_series(1,4000) n;
    CREATE SCHEMA drizzle;
    CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL);
    INSERT INTO drizzle.__drizzle_migrations(hash) VALUES ('synthetic');
    CREATE UNIQUE INDEX filler_payload_id ON m_filler(id, payload);
  `);
  const backups = path.join(work, "backups");
  fs.mkdirSync(backups);
  const historical = path.join(backups, "fixture-20000101-000000.sql.gz");
  fs.writeFileSync(historical, "historical sentinel");
  fs.utimesSync(historical, new Date(0), new Date(0));
  const options = { connectionString: sourceUrl, backupDir: backups, filenamePrefix: "fixture",
    retention: { dailyDays: 0, weeklyWeeks: 0, monthlyMonths: 0 }, preserveExisting: true, timeoutMs: 10000 };
  const visible = () => fs.readdirSync(backups).filter(name => name.endsWith(".sql") || name.endsWith(".sql.gz"));
  const failure = new Error("forced verification failure");
  // Red on the original writer: the final pathname is visible inside this hook.
  await assert.rejects(runDatabaseBackup({ ...options, backupEngine: "javascript", verifyBeforePrune: async archive => {
    assert.deepEqual(visible(), [path.basename(historical)], "An incomplete/unverified backup must not be published");
    assert.equal(fs.statSync(archive).mode & 0o777, 0o600);
    throw failure;
  } }), error => error === failure);
  assert.deepEqual(fs.readdirSync(backups), [path.basename(historical)]);
  results.verificationFailureAtomicity = "PASS";
  const oldPartial = path.join(backups, ".fixture-partial-historical");
  fs.mkdirSync(oldPartial);
  fs.writeFileSync(path.join(oldPartial, "sentinel"), "historical partial");
  process.env.PAPERCLIP_PG_DUMP_PATH = path.join(work, "missing-pg-dump");
  process.env.PAPERCLIP_PSQL_PATH = path.join(work, "missing-psql");
  const mutator = connect();
  changing = true;
  let commits = 0;
  mutation = (async () => {
    while (changing) {
      await mutator.begin(async tx => {
        await tx.unsafe("UPDATE a_epoch SET epoch=epoch+1");
        await tx.unsafe("UPDATE z_epoch SET epoch=epoch+1");
      });
      commits++;
    }
  })();
  for (const engine of ["javascript", "auto"] as const) {
    const before = commits;
    const result = await runDatabaseBackup({ ...options, backupEngine: engine });
    assert.equal(result.prunedCount, 0);
    assert.equal(fs.statSync(result.backupFile).mode & 0o777, 0o600);
    assert(gunzipSync(fs.readFileSync(result.backupFile)).toString().includes("COMMIT;"));
    await sql.unsafe(`CREATE DATABASE restore_${engine}`);
    const url = sourceUrl.replace("/postgres", `/restore_${engine}`);
    await runDatabaseRestore({ connectionString: url, backupFile: result.backupFile });
    const target = connect(url);
    const [epochs] = await target.unsafe("SELECT a.epoch a,z.epoch z FROM a_epoch a JOIN z_epoch z USING(id)");
    assert.equal(epochs.a, epochs.z);
    assert.equal((await target.unsafe("SELECT count(*)::int n FROM m_filler"))[0].n, 4000);
    assert.equal((await target.unsafe("SELECT count(*)::int n FROM drizzle.__drizzle_migrations"))[0].n, 1);
    assert.equal((await target.unsafe("SELECT count(*)::int n FROM pg_indexes WHERE indexname='filler_payload_id'"))[0].n, 1);
    await assert.rejects(target.unsafe("INSERT INTO z_epoch VALUES(2,0)"), error => (error as any).code === "23503");
    assert(commits > before);
    results[`${engine}SnapshotAndRestore`] = "PASS";
  }
  changing = false;
  await mutation;
  results.concurrentCommits = commits;
  // URL startup parameters must not replace the invocation's owned identity.
  // Keep an unrelated session with exactly that configured name alive throughout.
  const configuredUrl = new URL(sourceUrl);
  configuredUrl.searchParams.set("application_name", "fixture-configured-name");
  configuredUrl.searchParams.append("application_name", "fixture-configured-name");
  configuredUrl.searchParams.set("statement_timeout", "0");
  configuredUrl.searchParams.set("connect_timeout", "60");
  const unrelated = connect(configuredUrl.toString());
  const [{ pid: unrelatedPid }] = await unrelated.unsafe("SELECT pg_backend_pid() AS pid");
  const locker = connect();
  const cancellationFailures: unknown[] = [];
  for (const engine of ["javascript", "auto"] as const) {
    await locker.unsafe("BEGIN");
    await locker.unsafe("LOCK TABLE m_filler IN ACCESS EXCLUSIVE MODE");
    const beforeTimeout = visible();
    const timeoutStarted = Date.now();
    try {
      await assert.rejects(runDatabaseBackup({ ...options, connectionString: configuredUrl.toString(),
        backupEngine: engine, timeoutMs: 300 }), /deadline/);
      assert(Date.now() - timeoutStarted < 3000);
      // Inspect immediately after rejection, before releasing the blocking lock.
      await sql.unsafe("SELECT pg_stat_clear_snapshot()");
      const waiting = await sql.unsafe("SELECT count(*)::int n FROM pg_stat_activity WHERE datname='postgres' AND wait_event_type='Lock'");
      assert.equal(waiting[0].n, 0, `${engine}: timed-out source must stop before the lock is released`);
      const owned = await sql.unsafe("SELECT count(*)::int n FROM pg_stat_activity WHERE application_name LIKE 'paperclip-backup-%'");
      assert.equal(owned[0].n, 0, `${engine}: no owned backend may outlive the backup promise`);
      assert.equal((await unrelated.unsafe("SELECT pg_backend_pid() AS pid"))[0].pid, unrelatedPid,
        "Cancellation must not terminate an unrelated session with the configured application name");
    } catch (error) {
      cancellationFailures.push(error);
    } finally {
      await locker.unsafe("ROLLBACK");
    }
    assert.deepEqual(visible(), beforeTimeout);
    assert(!fs.readdirSync(backups).some(name => name.includes("-partial-") && name !== path.basename(oldPartial)));
    await runDatabaseBackup({ ...options, connectionString: configuredUrl.toString(), backupEngine: engine });
  }
  if (cancellationFailures.length) throw new AggregateError(cancellationFailures, "Configured application name cancellation failed");
  results.configuredApplicationNameJavascriptAndFallback = "PASS";
  results.unrelatedSessionSurvivesCancellation = "PASS";
  results.databaseTimeoutThenSuccess = "PASS";
  // Use a real child that ignores TERM. The writer must reap it on deadline.
  const pidFile = path.join(work, "dump.pid");
  const fakeDump = path.join(work, "pg-dump-fixture");
  fs.writeFileSync(fakeDump, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM',()=>{}); process.stdout.write('SELECT 1;'); setInterval(()=>{},1000);\n`, { mode: 0o700 });
  process.env.PAPERCLIP_PG_DUMP_PATH = fakeDump;
  const beforeChild = visible();
  await assert.rejects(runDatabaseBackup({ ...options, backupEngine: "auto", timeoutMs: 500 }), /deadline/);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(pid, 0), error => (error as any).code === "ESRCH");
  assert.deepEqual(visible(), beforeChild);
  process.env.PAPERCLIP_PG_DUMP_PATH = path.join(work, "missing-pg-dump");
  await assert.rejects(runDatabaseBackup({ ...options, backupEngine: "pg_dump" }));
  await runDatabaseBackup({ ...options, backupEngine: "auto" });
  results.childTimeoutFailureThenSuccess = "PASS";
  const parallel = await Promise.all([0, 1].map(() => runDatabaseBackup({ ...options, backupEngine: "javascript" })));
  assert.notEqual(parallel[0].backupFile, parallel[1].backupFile);
  assert.equal(fs.readFileSync(historical, "utf8"), "historical sentinel");
  assert(!fs.readdirSync(backups).some(name => name.includes("-partial-") && name !== path.basename(oldPartial)));
  assert.equal(fs.readFileSync(path.join(oldPartial, "sentinel"), "utf8"), "historical partial");
  results.uniquePublicationAndNoPruning = "PASS";
  // A real pg_dump success must also publish only after gzip closes.
  fs.writeFileSync(fakeDump, `#!${process.execPath}\nprocess.stdout.write('SELECT 1;\\n');\n`, { mode: 0o700 });
  process.env.PAPERCLIP_PG_DUMP_PATH = fakeDump;
  const pgResult = await runDatabaseBackup({ ...options, backupEngine: "pg_dump" });
  assert.equal(gunzipSync(fs.readFileSync(pgResult.backupFile)).toString(), "SELECT 1;\n");
  results.pgDumpProtocolSuccess = "PASS";
  const beforeVerifier = visible();
  let verifierStopped = false;
  await assert.rejects(runDatabaseBackup({ ...options, backupEngine: "pg_dump", timeoutMs: 500,
    verifyBeforePrune: async (_archive, signal) => {
      assert(signal);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => { verifierStopped = true; resolve(); }, { once: true }));
    },
  }), /deadline/);
  assert(verifierStopped);
  assert.deepEqual(visible(), beforeVerifier);
  await runDatabaseBackup({ ...options, backupEngine: "pg_dump" });
  results.verifierTimeoutThenSuccess = "PASS";
} finally {
  changing = false;
  await mutation?.catch(() => {});
  for (const client of clients) await client.end({ timeout: 0 });
  if (started) await run(path.join(bin, "pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"]);
  if (previousDump === undefined) delete process.env.PAPERCLIP_PG_DUMP_PATH; else process.env.PAPERCLIP_PG_DUMP_PATH = previousDump;
  if (previousPsql === undefined) delete process.env.PAPERCLIP_PSQL_PATH; else process.env.PAPERCLIP_PSQL_PATH = previousPsql;
  results.endedAt = new Date().toISOString();
  fs.writeFileSync(path.join(work, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ ...results, evidence: path.join(work, "results.json") }, null, 2));
}
