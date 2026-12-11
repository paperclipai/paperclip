import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseArguments, PLUGIN_SDK_BUILD_MARKERS, pluginSdkBuildStep, preflight } from "../agent-preflight.mjs";

// Stand-in for `pnpm install`: records its arguments, then writes the
// .modules.yaml and virtual store lockfile pnpm leaves behind, honoring a
// relocated virtual store the way pnpm does.
const FAKE_PNPM_INSTALL = `echo "$*" > pnpm-args; "$NODE" -e '
const fs = require("node:fs"); const path = require("node:path");
const store = path.resolve(process.env.npm_config_virtual_store_dir || "node_modules/.pnpm");
fs.mkdirSync(store, { recursive: true }); fs.writeFileSync(path.join(store, "lock.yaml"), "");
fs.writeFileSync("node_modules/.modules.yaml", "layoutVersion: 5\\nvirtualStoreDir: " + path.relative("node_modules", store) + "\\n");'`;

// The test environment without a developer's own virtual store location, so
// FAKE_PNPM_INSTALL never writes outside the temporary worktree.
function testEnv(overrides) {
  const env = { ...process.env, ...overrides };
  delete env.npm_config_virtual_store_dir;
  delete env.pnpm_config_virtual_store_dir;
  return env;
}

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
  const pnpm = `case "$*" in --version) echo 9.15.4;; "install --frozen-lockfile --prefer-offline --config.confirm-modules-purge=false")
  ${FAKE_PNPM_INSTALL};; *) exit 2;; esac`;
  const env = testEnv({ PATH: bin, PROBE: path.join(root, "rust-probe"), MANAGED: managed, NODE: process.execPath });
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
  assert.equal(readFileSync(path.join(root, "pnpm-args"), "utf8").trim(),
    "install --frozen-lockfile --prefer-offline --config.confirm-modules-purge=false");
  assert.equal(existsSync(env.PROBE), false);
  assert.equal(existsSync(path.join(root, "packages/paperclip-runner/runner/target")), false);
});

test("a missing or relocated pnpm virtual store reinstalls", { skip: process.platform === "win32" }, t => {
  const { root } = worktree(t);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@9.15.4" }));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh
set -eu
case "$*" in --version) echo 9.15.4;; "install --frozen-lockfile --prefer-offline --config.confirm-modules-purge=false")
  ${FAKE_PNPM_INSTALL};; *) exit 2;; esac
`, { mode: 0o755 });
  const base = testEnv({ PATH: bin, NODE: process.execPath });
  const run = env => preflight({ root, options: parseArguments(["--deps-only"]), env }).results[0].action;

  const local = path.join(root, "local-disk/virtual-store");
  const relocated = { ...base, npm_config_virtual_store_dir: local };
  assert.equal(run(relocated), "ran");
  assert.equal(existsSync(path.join(local, "lock.yaml")), true);
  assert.equal(run(relocated), "skipped");

  // A task that moves to another computer keeps node_modules but not a
  // virtual store kept on that computer's local disk.
  rmSync(path.join(root, "local-disk"), { recursive: true });
  assert.equal(run(relocated), "ran");
  assert.equal(run(relocated), "skipped");

  // Moving the virtual store back into the worktree relinks it.
  assert.equal(run(base), "ran");
  assert.equal(existsSync(path.join(root, "node_modules/.pnpm/lock.yaml")), true);
  assert.equal(run(base), "skipped");
});
