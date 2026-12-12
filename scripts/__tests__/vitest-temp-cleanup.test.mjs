import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { findRetainedPostgresDir, removeTestRoot, trackRunRoots } from "../vitest-temp-cleanup.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const vitest = path.join(root, "node_modules/vitest/vitest.mjs");
const api = fileURLToPath(new URL("../../node_modules/vitest/dist/index.js", import.meta.url));
const setup = path.join(root, "server/src/__tests__/setup-supertest.ts");
const RESIDUE = /^paperclip-(vitest-|workspace-baseline-|workspace-manifest-)/;

function removeTree(directory) {
  const makeWritable = (current) => {
    chmodSync(current, 0o700);
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) makeWritable(path.join(current, entry.name));
    }
  };
  try { if (lstatSync(directory).isDirectory()) makeWritable(directory); } catch {}
  rmSync(directory, { recursive: true, force: true });
}

function runVitestWithPrivateTmpdir(t, { cwd, args, timeout, tmp: sharedTmp, env: extraEnv = {} }) {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pc-temp-residue-")));
  t.after(() => removeTree(scratch));
  const tmp = sharedTmp ?? path.join(scratch, "tmp");
  if (!sharedTmp) mkdirSync(tmp);
  const env = { ...process.env, ...extraEnv, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  delete env.PAPERCLIP_TEST_POSTGRES_ADMIN_URL;
  delete env.CODEX_HOME;
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [vitest, "run", ...args(scratch)], { cwd, env, encoding: "utf8", timeout });
  const residue = readdirSync(tmp).filter((name) => RESIDUE.test(name)).sort();
  return { result, residue, tmp, output: `${result.error ?? ""}\n${result.stdout}\n${result.stderr}` };
}

test("server test setup removes its homes when files pass, fail, time out or fail to import", (t) => {
  const { result, residue, output } = runVitestWithPrivateTmpdir(t, {
    cwd: root,
    timeout: 120_000,
    args: (scratch) => {
      const directory = path.join(scratch, "suite");
      mkdirSync(directory);
      const files = {
        "pass.test.ts": `import { expect, it } from ${JSON.stringify(api)}; it("passes", () => expect(process.env.PAPERCLIP_HOME).toBeTruthy());`,
        "fail.test.ts": `import { expect, it } from ${JSON.stringify(api)}; it("fails", () => expect(1).toBe(2));`,
        "timeout.test.ts": `import { it } from ${JSON.stringify(api)}; it("times out", () => new Promise(() => {}), 200);`,
        "import-error.test.ts": `throw new Error("expected import failure");`,
      };
      for (const [name, source] of Object.entries(files)) writeFileSync(path.join(directory, name), source);
      const config = path.join(directory, "vitest.config.mjs");
      writeFileSync(config, `export default ${JSON.stringify({
        root: directory,
        test: { include: Object.keys(files), pool: "forks", isolate: true, maxWorkers: 1, setupFiles: [setup] },
      })};`);
      return ["--config", config];
    },
  });
  assert.equal(result.status, 1, output);
  assert.match(result.stdout + result.stderr, /expected import failure/);
  assert.deepEqual(residue, [], output);
});

function runEmbeddedPostgresSuite(t, name, { startMs, stopFails }) {
  const helper = path.join(root, "packages/db/src/test-embedded-postgres.ts");
  const client = path.join(root, "packages/db/src/client.ts");
  let markers;
  const run = runVitestWithPrivateTmpdir(t, {
    cwd: root,
    timeout: 120_000,
    env: { PAPERCLIP_TEST_POSTGRES_TEMPLATE: "0" },
    args: (scratch) => {
      const directory = path.join(scratch, `suite-${name}`);
      markers = path.join(scratch, "markers");
      mkdirSync(directory);
      mkdirSync(markers);
      writeFileSync(path.join(directory, `${name}.test.ts`), `
        import fs from "node:fs";
        import path from "node:path";
        import { beforeAll, it, vi } from ${JSON.stringify(api)};
        vi.doMock(${JSON.stringify(client)}, () => ({
          applyPendingMigrations: async () => {},
          closeRegisteredClients: async () => {},
          ensurePostgresDatabase: async () => {},
        }));
        const { __setEmbeddedPostgresCtorProviderForTests, startEmbeddedPostgresTestDatabase } = await import(${JSON.stringify(helper)});
        const mark = (file, text = "") => fs.writeFileSync(path.join(${JSON.stringify(markers)}, file), text);
        class FakePostgres {
          constructor(options) { mark("data-dir", options.databaseDir); }
          async initialise() {}
          async start() { await new Promise((resolve) => setTimeout(resolve, ${startMs})); mark("started"); }
          async stop() {
            mark("stop-called", fs.existsSync(path.join(${JSON.stringify(markers)}, "started")) ? "after-start" : "before-start");
            if (${stopFails}) throw new Error("injected stop failure");
          }
        }
        __setEmbeddedPostgresCtorProviderForTests(async () => FakePostgres);
        beforeAll(async () => { await startEmbeddedPostgresTestDatabase("paperclip-pg-${name}-"); }, ${startMs > 0 ? 50 : 10_000});
        it("runs", () => {});
      `);
      const config = path.join(directory, "vitest.config.mjs");
      writeFileSync(config, `export default ${JSON.stringify({
        root: directory,
        test: { include: [`${name}.test.ts`], pool: "forks", isolate: true, maxWorkers: 1 },
      })};`);
      return ["--config", config];
    },
  });
  const read = (file) => { try { return readFileSync(path.join(markers, file), "utf8"); } catch { return null; } };
  const clusters = readdirSync(run.tmp).filter((entry) => entry.startsWith(`paperclip-pg-${name}-`));
  return { ...run, read, clusters };
}

test("an embedded Postgres suite whose setup times out during startup still removes its cluster", (t) => {
  const run = runEmbeddedPostgresSuite(t, "hook-timeout", { startMs: 300, stopFails: false });
  assert.equal(run.result.status, 1, run.output);
  assert.match(run.output, /Hook timed out/);
  assert.equal(run.read("stop-called"), "after-start", run.output);
  assert.ok(run.read("data-dir"), run.output);
  assert.deepEqual(run.clusters, [], run.output);
});

test("an embedded Postgres cluster that fails to stop keeps its directory", (t) => {
  const run = runEmbeddedPostgresSuite(t, "stop-failure", { startMs: 0, stopFails: true });
  assert.equal(run.read("stop-called"), "after-start", run.output);
  assert.equal(run.clusters.length, 1, run.output);
});

test("sandbox runtime tests release the workspace snapshots they prepare", (t) => {
  const { result, residue, output } = runVitestWithPrivateTmpdir(t, {
    cwd: path.join(root, "packages/adapter-utils"),
    timeout: 300_000,
    args: () => [
      "src/sandbox-managed-runtime.test.ts",
      "--testTimeout", "60000",
      "-t", "handles an overlay source changed after the snapshot",
    ],
  });
  assert.equal(result.status, 0, output);
  assert.deepEqual(residue, [], output);
});

function runWrapperWithFakeVitest(t, { retainCluster }) {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pc-wrapper-root-")));
  t.after(() => removeTree(scratch));
  const bin = path.join(scratch, "bin");
  const marker = path.join(scratch, "tmpdir");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh
printf '%s' "$TMPDIR" > ${JSON.stringify(marker)}
if [ "$FAKE_RETAIN_CLUSTER" = 1 ]; then
  mkdir -p "$TMPDIR/paperclip-pg-retained/data"
  echo 4242 > "$TMPDIR/paperclip-pg-retained/data/postmaster.pid"
fi
`);
  chmodSync(path.join(bin, "pnpm"), 0o755);
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    FAKE_RETAIN_CLUSTER: retainCluster ? "1" : "0" };
  delete env.PAPERCLIP_CI_TEST_SELECTION;
  delete env.PAPERCLIP_CI_SELECTION_HASH;
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [path.join(root, "scripts/run-vitest-stable.mjs"),
    "--mode", "general", "--group", "general-workspaces-c"], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
  const tmpdir = readFileSync(marker, "utf8");
  const testRoot = path.dirname(tmpdir);
  t.after(() => removeTree(testRoot));
  return { result, tmpdir, testRoot, output: `${result.error ?? ""}\n${result.stdout}\n${result.stderr}` };
}

test("the wrapper keeps a run root that holds a retained Postgres data directory and removes others", (t) => {
  const retained = runWrapperWithFakeVitest(t, { retainCluster: true });
  assert.equal(retained.result.status, 0, retained.output);
  assert.ok(existsSync(path.join(retained.tmpdir, "paperclip-pg-retained/data/postmaster.pid")), retained.output);
  assert.match(retained.result.stderr, new RegExp(`keeping .*paperclip-pg-retained`), retained.output);

  const normal = runWrapperWithFakeVitest(t, { retainCluster: false });
  assert.equal(normal.result.status, 0, normal.output);
  assert.equal(existsSync(normal.testRoot), false, normal.output);
});

function scratchDir(t, prefix) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => removeTree(directory));
  return directory;
}

test("findRetainedPostgresDir finds a nested postmaster.pid and ignores missing directories", (t) => {
  const scratch = scratchDir(t, "pc-cleanup-find-");
  const data = path.join(scratch, "tmp", "paperclip-pg-x", "data");
  mkdirSync(data, { recursive: true });
  assert.equal(findRetainedPostgresDir(scratch), null);
  writeFileSync(path.join(data, "postmaster.pid"), "4242\n");
  assert.equal(findRetainedPostgresDir(scratch), data);
  assert.equal(findRetainedPostgresDir(path.join(scratch, "missing")), null);
});

test("removeTestRoot removes read-only trees, keeps symlink targets and keeps retained clusters", (t) => {
  const scratch = scratchDir(t, "pc-cleanup-remove-");
  const outside = path.join(scratch, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "keep.txt"), "keep");
  const testRoot = path.join(scratch, "root");
  const locked = path.join(testRoot, "tmp", "locked");
  mkdirSync(locked, { recursive: true });
  writeFileSync(path.join(locked, "file.txt"), "x");
  symlinkSync(outside, path.join(testRoot, "tmp", "link"), "dir");
  chmodSync(locked, 0o500);
  removeTestRoot(testRoot);
  assert.equal(existsSync(testRoot), false);
  assert.equal(readFileSync(path.join(outside, "keep.txt"), "utf8"), "keep");

  const retainedRoot = path.join(scratch, "retained");
  mkdirSync(path.join(retainedRoot, "data"), { recursive: true });
  writeFileSync(path.join(retainedRoot, "data", "postmaster.pid"), "4242\n");
  const warn = t.mock.method(console, "warn", () => {});
  removeTestRoot(retainedRoot);
  assert.ok(existsSync(path.join(retainedRoot, "data", "postmaster.pid")));
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /keeping .*retained/);
  removeTestRoot(path.join(scratch, "missing"));
  assert.equal(warn.mock.calls.length, 1);
});

function fakeProcess({ otherListeners = 0 } = {}) {
  const handlers = new Map();
  const kills = [];
  return {
    pid: 4242,
    handlers,
    kills,
    once(signal, handler) { handlers.set(signal, handler); },
    listenerCount() { return otherListeners; },
    kill(pid, signal) { kills.push([pid, signal]); },
  };
}

test("trackRunRoots forwards a stop signal to every active child", () => {
  const proc = fakeProcess();
  const tracker = trackRunRoots(proc);
  assert.deepEqual([...proc.handlers.keys()], ["SIGINT", "SIGTERM", "SIGHUP"]);
  const sent = [];
  const child = (name) => ({ kill: (signal) => sent.push([name, signal]) });
  tracker.activeRuns.add({ testRoot: "/nonexistent-a", child: child("a") });
  tracker.activeRuns.add({ testRoot: "/nonexistent-b", child: null });
  tracker.activeRuns.add({ testRoot: "/nonexistent-c", child: child("c") });
  proc.handlers.get("SIGTERM")();
  assert.equal(tracker.stopSignal, "SIGTERM");
  assert.deepEqual(sent, [["a", "SIGTERM"], ["c", "SIGTERM"]]);
  assert.deepEqual(proc.kills, []);
});

test("trackRunRoots removes active run roots and re-raises when no child is running", (t) => {
  const scratch = scratchDir(t, "pc-cleanup-signal-");
  const testRoot = path.join(scratch, "root");
  mkdirSync(path.join(testRoot, "tmp"), { recursive: true });
  const proc = fakeProcess();
  const tracker = trackRunRoots(proc);
  tracker.activeRuns.add({ testRoot, child: null });
  proc.handlers.get("SIGINT")();
  assert.equal(tracker.stopSignal, "SIGINT");
  assert.equal(existsSync(testRoot), false);
  assert.deepEqual(proc.kills, [[4242, "SIGINT"]]);
});

test("trackRunRoots leaves the stop to another signal listener when one is registered", (t) => {
  const scratch = scratchDir(t, "pc-cleanup-signal-owned-");
  const testRoot = path.join(scratch, "root");
  mkdirSync(path.join(testRoot, "tmp"), { recursive: true });
  const proc = fakeProcess({ otherListeners: 1 });
  const tracker = trackRunRoots(proc);
  tracker.activeRuns.add({ testRoot, child: null });
  proc.handlers.get("SIGTERM")();
  assert.equal(tracker.stopSignal, "SIGTERM");
  assert.equal(existsSync(testRoot), false);
  assert.deepEqual(proc.kills, []);
});
