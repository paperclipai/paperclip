import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  FUSE_SUPER_MAGIC, parseArguments, PLUGIN_SDK_BUILD_MARKERS, pluginSdkBuildStep, preflight, shouldAttemptDiskLease,
} from "../agent-preflight.mjs";

// A worktree with the real ensure-plugin-build-deps script and a stand-in
// compiler that emits dist/index.js next to the tsconfig it is given.
function worktree(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "agent-preflight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "scripts"));
  copyFileSync(new URL("../ensure-plugin-build-deps.mjs", import.meta.url), path.join(root, "scripts/ensure-plugin-build-deps.mjs"));
  const compiler = path.join(root, "node_modules/typescript/bin/tsc");
  mkdirSync(path.dirname(compiler), { recursive: true });
  writeFileSync(compiler, `
const fs = require("node:fs");
const path = require("node:path");
const target = path.dirname(process.argv[3]);
if (fs.existsSync("fail")) process.exit(2);
fs.appendFileSync("builds", path.relative(process.cwd(), target) + "\\n");
fs.mkdirSync(path.join(target, "dist"), { recursive: true });
fs.writeFileSync(path.join(target, "dist/index.js"), "export {};\\n");
`);
  for (const target of ["packages/shared", "packages/plugins/sdk"]) {
    mkdirSync(path.join(root, target, "src"), { recursive: true });
    writeFileSync(path.join(root, target, "src/index.ts"), "export {};\n");
    writeFileSync(path.join(root, target, "tsconfig.json"), "{}");
  }
  const builds = () => existsSync(path.join(root, "builds"))
    ? readFileSync(path.join(root, "builds"), "utf8").trim().split("\n") : [];
  return { root, builds };
}

test("a fresh worktree gets the plugin SDK and its shared dependency built", t => {
  const { root, builds } = worktree(t);
  const result = pluginSdkBuildStep(root);
  assert.equal(result.step, "plugin-sdk");
  assert.equal(result.action, "built");
  assert.deepEqual(builds(), ["packages/shared", "packages/plugins/sdk"]);
  for (const marker of PLUGIN_SDK_BUILD_MARKERS) assert.ok(existsSync(path.join(root, marker)), marker);
  assert.ok(existsSync(path.join(root, "packages/plugins/sdk/dist/index.js")));
});

test("unchanged sources skip the build and a source change rebuilds", t => {
  const { root, builds } = worktree(t);
  pluginSdkBuildStep(root);
  assert.equal(pluginSdkBuildStep(root).action, "skipped");
  assert.equal(builds().length, 2);

  writeFileSync(path.join(root, "packages/plugins/sdk/src/index.ts"), "export const changed = true;\n");
  assert.equal(pluginSdkBuildStep(root).action, "built");
  assert.deepEqual(builds().slice(2), ["packages/plugins/sdk"]);
});

test("a missing SDK dist is rebuilt even when the shared build is current", t => {
  const { root, builds } = worktree(t);
  pluginSdkBuildStep(root);
  rmSync(path.join(root, "packages/plugins/sdk/dist"), { recursive: true, force: true });
  assert.equal(pluginSdkBuildStep(root).action, "built");
  assert.deepEqual(builds().slice(2), ["packages/plugins/sdk"]);
});

test("a failed build fails the preflight", t => {
  const { root } = worktree(t);
  writeFileSync(path.join(root, "fail"), "");
  assert.throws(() => pluginSdkBuildStep(root), /ensure-plugin-build-deps\.mjs failed/);
});

test("a build that reports success without its outputs fails the preflight", t => {
  const { root } = worktree(t);
  assert.throws(() => pluginSdkBuildStep(root, () => 0), /no completion marker/);
});

test("dependency-only setup uses PATH or the pinned mise pnpm and never probes Rust", { skip: process.platform === "win32" }, t => {
  const { root } = worktree(t);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@9.15.4" }));
  mkdirSync(path.join(root, "packages/paperclip-runner"));
  const bin = path.join(root, "bin");
  const managed = path.join(root, "managed");
  mkdirSync(bin);
  mkdirSync(managed);
  const script = (dir, name, body) => writeFileSync(path.join(dir, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  for (const tool of ["rustc", "cargo"]) script(bin, tool, 'echo probed > "$PROBE"');
  const pnpm = 'case "$*" in --version) echo 9.15.4;; "install --frozen-lockfile --prefer-offline") echo installed > node_modules/.modules.yaml;; *) exit 2;; esac';
  const env = { ...process.env, PATH: bin, PROBE: path.join(root, "rust-probe"), MANAGED: managed };
  const run = () => preflight({ root, options: parseArguments(["--deps-only"]), env }).results;
  assert.throws(run, /Install pnpm@9.15.4 or make mise available/);

  script(bin, "pnpm", pnpm);
  script(bin, "mise", "exit 2");
  assert.deepEqual(run().map(step => step.step), ["install", "plugin-sdk"]);
  assert.equal(run()[0].action, "skipped");

  // A generated shim can remain on PATH without an active pnpm version.
  script(bin, "pnpm", "exit 127");
  script(managed, "pnpm", pnpm);
  script(bin, "mise", `test "$MISE_SAFE" = 1
case "$*" in
  "install pnpm@9.15.4") ;;
  "which pnpm --tool pnpm@9.15.4") echo "$MANAGED/pnpm";;
  *) exit 2;;
esac`);
  assert.equal(run()[0].action, "skipped");
  rmSync(path.join(root, "node_modules/.modules.yaml"));
  assert.equal(run()[0].action, "ran");
  assert.equal(existsSync(env.PROBE), false);
  assert.equal(existsSync(path.join(root, "packages/paperclip-runner/runner/target")), false);
});

test("install seeds node_modules/.pnpm on a cold worktree and takes a single disk lease without replacing the leased inode", { skip: process.platform === "win32" }, t => {
  const { root } = worktree(t);
  const tscBody = readFileSync(path.join(root, "node_modules/typescript/bin/tsc"), "utf8");
  // Start from a genuinely cold worktree with no node_modules directory at all.
  rmSync(path.join(root, "node_modules"), { recursive: true, force: true });
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@9.15.4" }));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const socketFile = path.join(root, "disk.sock");
  writeFileSync(socketFile, "");
  const leaseLog = path.join(root, "lease.log");
  const inoLog = path.join(root, "ino.log");
  const script = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  // Match real pnpm@9.15.4: if node_modules exists but lacks .pnpm, pnpm prunes and recreates node_modules at a new inode.
  script("pnpm", `case "$*" in
  --version) echo 9.15.4;;
  "install --frozen-lockfile --prefer-offline")
    if [ -d node_modules ] && [ ! -d node_modules/.pnpm ]; then
      mv node_modules node_modules.replaced
      mkdir -p node_modules/.pnpm
      rm -rf node_modules.replaced
    else
      mkdir -p node_modules/.pnpm
    fi
    mkdir -p node_modules/typescript/bin
    cp "$TSC_FIXTURE" node_modules/typescript/bin/tsc
    echo installed > node_modules/.modules.yaml
    node -e 'const fs = require("node:fs"); fs.appendFileSync(process.env.INO_LOG, "after=" + fs.statSync("node_modules").ino + "\\n");'
    ;;
  *) exit 2;;
esac`);
  script("disk", `echo "$*" >> "$LEASE_LOG"
test "$1" = "lease"
test "$2" = "node_modules"
test "$3" = "--"
mkdir -p "$2"
node -e 'const fs = require("node:fs"); fs.appendFileSync(process.env.INO_LOG, "leased=" + fs.statSync("node_modules").ino + "\\n");'
shift 3
exec "$@"`);
  const tscFixture = path.join(root, "tsc-fixture.js");
  writeFileSync(tscFixture, tscBody);
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    PAPERCLIP_DISK_LEASE_SOCKET: socketFile,
    LEASE_LOG: leaseLog,
    INO_LOG: inoLog,
    TSC_FIXTURE: tscFixture,
  };
  const results = preflight({ root, options: parseArguments(["--deps-only"]), env }).results;
  assert.equal(results[0].step, "install");
  assert.equal(results[0].action, "ran");
  const calls = readFileSync(leaseLog, "utf8").trim().split("\n");
  assert.equal(calls.length, 1, `expected a single disk lease checkout (no preliminary probe checkout), got:\n${calls.join("\n")}`);
  assert.match(calls[0], /^lease node_modules -- .*pnpm install --frozen-lockfile --prefer-offline$/);
  const inodes = Object.fromEntries(
    readFileSync(inoLog, "utf8").trim().split("\n").map(line => line.split("=")),
  );
  assert.ok(inodes.leased, "expected leased inode to be recorded");
  assert.equal(inodes.after, inodes.leased, "expected leased node_modules inode to be preserved across pnpm install");
  // Second run skips install because the stamp and .modules.yaml persisted after lease release.
  const second = preflight({ root, options: parseArguments(["--deps-only"]), env }).results;
  assert.equal(second[0].action, "skipped");
});

test("install falls back to direct pnpm when disk lease refuses the path, skips non-pnpm node_modules trees, and does not retry pnpm unleased when pnpm itself fails under lease", { skip: process.platform === "win32" }, t => {
  const { root } = worktree(t);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@9.15.4" }));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const socketFile = path.join(root, "disk.sock");
  writeFileSync(socketFile, "");
  const pnpmCalls = path.join(root, "pnpm-calls.log");
  const leaseCalls = path.join(root, "lease-calls.log");
  const script = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  script("pnpm", `case "$*" in
  --version) echo 9.15.4;;
  "install --frozen-lockfile --prefer-offline")
    echo install >> "$PNPM_CALLS"
    test ! -f "$FAIL_PNPM"
    echo installed > node_modules/.modules.yaml
    ;;
  *) exit 2;;
esac`);
  script("disk", 'echo "$*" >> "$LEASE_CALLS"; if [ -f "$ALLOW_LEASE" ]; then shift 3; exec "$@"; fi; echo "disk lease: lease needs a subdirectory of a writable project or task worktree mount" >&2; exit 1');
  const failMarker = path.join(root, "fail-pnpm");
  const allowLease = path.join(root, "allow-lease");
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    PAPERCLIP_DISK_LEASE_SOCKET: socketFile,
    FAIL_PNPM: failMarker,
    ALLOW_LEASE: allowLease,
    PNPM_CALLS: pnpmCalls,
    LEASE_CALLS: leaseCalls,
  };

  // Existing non-empty node_modules without .pnpm (e.g. hoisted/npm layout) skips disk lease so pnpm can purge it without EBUSY.
  const hoisted = preflight({ root, options: parseArguments(["--deps-only"]), env }).results;
  assert.equal(hoisted[0].action, "ran");
  assert.equal(existsSync(leaseCalls), false, "expected non-pnpm node_modules tree to skip disk lease");

  // With .pnpm present, path refusal from disk lease falls back cleanly to direct pnpm once.
  mkdirSync(path.join(root, "node_modules/.pnpm"), { recursive: true });
  rmSync(pnpmCalls, { force: true });
  const results = preflight({ root, options: parseArguments(["--deps-only", "--force-install"]), env }).results;
  assert.equal(results[0].action, "ran");
  assert.equal(readFileSync(pnpmCalls, "utf8").trim().split("\n").length, 1);

  // When disk lease refuses, pnpm failure still surfaces.
  writeFileSync(failMarker, "");
  assert.throws(
    () => preflight({ root, options: parseArguments(["--deps-only", "--force-install"]), env }),
    /pnpm install --frozen-lockfile --prefer-offline failed/,
  );

  // When disk lease succeeds and pnpm itself fails (e.g. stale lockfile), pnpm runs once and is NOT retried unleased.
  rmSync(pnpmCalls, { force: true });
  writeFileSync(allowLease, "");
  assert.throws(
    () => preflight({ root, options: parseArguments(["--deps-only", "--force-install"]), env }),
    /pnpm install --frozen-lockfile --prefer-offline failed/,
  );
  assert.equal(readFileSync(pnpmCalls, "utf8").trim().split("\n").length, 1,
    "expected failed leased pnpm install not to retry a second time without a lease");
});

test("shouldAttemptDiskLease checks Linux FUSE statfs magic when PAPERCLIP_DISK_LEASE_SOCKET is unset", () => {
  const socketPresent = p => p === "/run/paperclip-disk/socket";
  assert.equal(
    shouldAttemptDiskLease("/workspaces/task", {}, {
      platform: "linux",
      exists: socketPresent,
      statfs: () => ({ type: FUSE_SUPER_MAGIC }),
    }),
    true,
  );
  assert.equal(
    shouldAttemptDiskLease("/tmp/work", {}, {
      platform: "linux",
      exists: socketPresent,
      statfs: () => ({ type: 0x01021994 }), // tmpfs
    }),
    false,
  );
  assert.equal(
    shouldAttemptDiskLease("/workspaces/task", {}, {
      platform: "linux",
      exists: socketPresent,
      statfs: () => { throw new Error("ENOENT"); },
    }),
    false,
  );
  assert.equal(
    shouldAttemptDiskLease("/workspaces/task", {}, {
      platform: "linux",
      exists: () => false,
      statfs: () => ({ type: FUSE_SUPER_MAGIC }),
    }),
    false,
  );
});

test("resolvePnpm falls back to npm install -g when mise install fails transiently and prepends npm global bin ahead of broken shims", { skip: process.platform === "win32" }, t => {
  const { root } = worktree(t);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@9.15.4" }));
  const bin = path.join(root, "bin");
  const npmPrefix = path.join(root, "npm-global");
  const npmBin = path.join(npmPrefix, "bin");
  const marker = path.join(root, "npm-installed-pnpm");
  mkdirSync(bin);
  mkdirSync(npmBin, { recursive: true });
  const script = (dir, name, body) => writeFileSync(path.join(dir, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  // Broken mise shim stays on PATH ahead of npm's global bin directory.
  script(bin, "pnpm", "exit 127");
  script(npmBin, "pnpm", `test -f "$MARKER" || exit 127
case "$*" in
  --version) echo 9.15.4;;
  "install --frozen-lockfile --prefer-offline") echo installed > node_modules/.modules.yaml;;
  *) exit 2;;
esac`);
  script(bin, "mise", 'echo "mise ERROR Failed to install aqua:pnpm/pnpm@9.15.4: http2 error" >&2; exit 1');
  script(bin, "npm", `case "$*" in
  "install -g pnpm@9.15.4") : > "$MARKER";;
  "prefix -g") echo "$NPM_PREFIX";;
  *) exit 2;;
esac`);
  const env = { ...process.env, PATH: bin, NPM_PREFIX: npmPrefix, MARKER: marker };
  const results = preflight({ root, options: parseArguments(["--deps-only"]), env }).results;
  assert.equal(results[0].step, "install");
  assert.equal(results[0].action, "ran");
  assert.equal(existsSync(marker), true);
});
