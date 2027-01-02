import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { comparison, FUSE_SUPER_MAGIC, isFuseFilesystem, snapshot } from "../local-verify/inputs.mjs";
import { planVerification } from "../local-verify/plan.mjs";
import { fixture, repository } from "./local-verify-fixture.mjs";

test("real selected execution reuses passes and invalidates source, environment, untracked tests and broad inputs", { timeout: 180_000 }, async t => {
  const f = fixture(t);
  const first = f.run();
  assert.equal(first.status, 0, first.text);
  assert.match(first.text, /Test Files\s+1 passed/);
  assert.match(first.text, /1\/3 Vitest test files selected/);
  assert.doesNotMatch(first.text, /unrelated full-suite control/);
  const reused = f.run();
  assert.equal(reused.status, 0, reused.text);
  assert.match(reused.text, /reusing a passing local result/);
  assert.doesNotMatch(reused.text, /Test Files/);
  const last = JSON.parse(readFileSync(path.join(f.root, ".turbo/local-verify/last-run.json"), "utf8"));
  const passFile = path.join(f.root, ".turbo/local-verify", `${last.key}.json`);
  const corrupt = JSON.parse(readFileSync(passFile, "utf8"));
  corrupt.plan.selectedFiles = [];
  writeFileSync(passFile, JSON.stringify(corrupt));
  const recovered = f.run();
  assert.equal(recovered.status, 0, recovered.text);
  assert.doesNotMatch(recovered.text, /reusing a passing local result/);
  assert.match(recovered.text, /Reusing passed general-workspaces-a-reusable/);
  f.write("ui/src/leaf.ts", "export const value = 3;\n");
  const edited = f.run();
  assert.equal(edited.status, 0, edited.text);
  assert.match(edited.text, /Test Files\s+1 passed/);
  const environment = f.run([], { LOCAL_VERIFY_FLAVOR: "different" });
  assert.equal(environment.status, 0, environment.text);
  assert.match(environment.text, /Test Files\s+1 passed/);
  const environmentFailure = f.run([], { LOCAL_VERIFY_FLAVOR: "fail" });
  assert.equal(environmentFailure.status, 1, environmentFailure.text);
  assert.match(environmentFailure.text, /affected consumer/);
  const installed = readFileSync(path.join(f.root, "node_modules/.modules.yaml"), "utf8");
  f.write("node_modules/.modules.yaml", `${installed}\n# changed installation\n`);
  const dependencies = f.run();
  assert.equal(dependencies.status, 0, dependencies.text);
  assert.match(dependencies.text, /Test Files\s+1 passed/);
  rmSync(path.join(f.root, "node_modules/vitest"));
  const brokenInstall = f.run();
  assert.equal(brokenInstall.status, 2, brokenInstall.text);
  assert.doesNotMatch(brokenInstall.text, /reusing a passing local result/);
  symlinkSync(path.join(repository, "node_modules/vitest"), path.join(f.root, "node_modules/vitest"), "dir");
  f.write("ui/src/new.test.ts", 'import {test,expect} from "vitest"; test("new untracked regression",()=>expect(false).toBe(true));');
  const untracked = f.run();
  assert.equal(untracked.status, 1, untracked.text);
  assert.match(untracked.text, /new untracked regression/);
  const failedAgain = f.run();
  assert.equal(failedAgain.status, 1, failedAgain.text);
  assert.doesNotMatch(failedAgain.text, /reusing a passing local result/);
  rmSync(path.join(f.root, "ui/src/new.test.ts"));
  f.write("ui/vitest.config.mjs", 'export default {test:{name:"@paperclipai/ui",include:["src/**/*.test.ts"],testTimeout:10000}};');
  const config = f.run();
  assert.equal(config.status, 2, config.text);
  assert.match(config.text, /Broader verification required/);
  assert.doesNotMatch(config.text, /Test Files/);
  assert.match(config.text, /vitest.config.mjs/);
});

test("throwaway repositories disable automatic Git maintenance locally", t => {
  const f = fixture(t);
  assert.equal(f.git("config", "--local", "--bool", "maintenance.auto"), "false");
  assert.equal(f.git("config", "--local", "--int", "gc.auto"), "0");
});

test("working tree comparison includes commits, staging, deletion, rename and untracked files", t => {
  const f = fixture(t);
  f.git("add", "ui/src/leaf.ts");
  f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "committed change");
  f.git("mv", "ui/src/other.ts", "ui/src/renamed.ts");
  rmSync(path.join(f.root, "cli/src/independent.test.ts"));
  f.write("ui/src/added.ts", "export const added = true;");
  assert.deepEqual(comparison(f.root, f.base).changed, ["cli/src/independent.test.ts", "ui/src/added.ts", "ui/src/leaf.ts", "ui/src/other.ts", "ui/src/renamed.ts"]);
  assert.throws(() => comparison(f.root, "missing-ref"), /Cannot resolve a base/);
});

test("dependency installation, ignored dotenv and child environment enter the cache fingerprint", t => {
  const f = fixture(t), before = snapshot(f.root, f.env).hash;
  f.write(".env", "FEATURE=true\n");
  assert.notEqual(snapshot(f.root, f.env).hash, before);
  rmSync(path.join(f.root, ".env"));
  assert.equal(snapshot(f.root, f.env).hash, before);
  f.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  assert.notEqual(snapshot(f.root, f.env).hash, before);
  assert.notEqual(snapshot(f.root, { ...f.env, NEW_TEST_FLAG: "1" }).hash, before);
  assert.equal(snapshot(f.root, { ...f.env, PAPERCLIP_TEST_POSTGRES_ADMIN_URL: "postgres://external.invalid/test" }).cacheable, false);
});

test("repository skill directory links preserve reuse while target edits invalidate it", t => {
  const f = fixture(t);
  mkdirSync(path.join(f.root, ".claude/skills"), { recursive: true });
  symlinkSync("../../ui", path.join(f.root, ".claude/skills/local"), "dir");
  f.git("add", ".claude/skills/local");
  const before = snapshot(f.root, f.env);
  assert.equal(before.cacheable, true);
  f.write("ui/src/leaf.ts", "export const value = 3;\n");
  assert.notEqual(snapshot(f.root, f.env).hash, before.hash);
});

test("local chat selection schedules affected split chat suites through general-chat", { timeout: 120_000 }, async t => {
  const f = fixture(t);
  f.write("ui/src/leaf.ts", "export const value = 1;\n");
  f.write("vitest.config.mjs", 'export default {test:{projects:["server"]}};');
  f.write("server/vitest.config.mjs", 'export default {test:{name:"@paperclipai/server",include:["src/**/*.test.ts"]}};');
  f.write("server/src/leaf.ts", "export const value = 1;\n");
  f.write("server/src/__tests__/chat-channels/sample.integration.test.ts", 'import {test,expect} from "vitest"; import {value} from "../../leaf"; test("chat selection",()=>expect(value).toBeGreaterThan(0));');
  f.write("server/src/__tests__/chat-channels/unrelated.integration.test.ts", 'import {test,expect} from "vitest"; test("unrelated chat",()=>expect(1).toBe(1));');
  f.write(".github/ci-task-matrix.json", JSON.stringify({ general_tests: [
    { task: "ci:server", group: "general-server-without-chat" }, { task: "ci:chat", group: "general-chat" },
  ] }));
  f.git("add", "."); f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "chat baseline");
  const base = f.git("rev-parse", "HEAD");
  f.write("server/src/leaf.ts", "export const value = 2;\n");
  const plan = await planVerification({ root: f.root, env: f.env, diff: comparison(f.root, base) });
  assert.equal(plan.kind, "selected", plan.reason);
  assert.deepEqual(plan.selectedFiles, ["server/src/__tests__/chat-channels/sample.integration.test.ts"]);
  assert.deepEqual(plan.manifest.lanes["general-chat"].shards, [
    { "@paperclipai/server": ["server/src/__tests__/chat-channels/sample.integration.test.ts"] },
  ]);
});

test("fingerprints preserve file boundaries when content resembles another input record", t => {
  const f = fixture(t), a = "ui/src/hash-a.ts", b = "ui/src/hash-b.ts";
  f.write(a, ""); f.write(b, "tail");
  const boundary = JSON.stringify(b) + String(lstatSync(path.join(f.root, b)).mode);
  f.write(a, `${boundary}payload`);
  const first = snapshot(f.root, f.env).hash;
  f.write(a, ""); f.write(b, `payload${boundary}tail`);
  assert.notEqual(snapshot(f.root, f.env).hash, first);
});

test("documentation-only changes and empty diffs do not start a full suite", async t => {
  const f = fixture(t);
  f.write("ui/src/leaf.ts", "export const value = 1;\n");
  f.write("doc/DEVELOPING.md", "Guidance only\n");
  const result = f.run(["--explain"]);
  assert.equal(result.status, 0, result.text);
  assert.match(result.text, /0 Vitest test files selected/);
  assert.doesNotMatch(result.text, /Test Files/);
  const plan = await planVerification({ root: f.root, env: f.env,
    diff: { ...comparison(f.root, f.base), changed: [] } });
  assert.deepEqual(plan.jobs, []);
});

test("snapshot skips installedInputs walk and disables pass reuse on FUSE filesystems while tracking source and lockfiles", t => {
  const f = fixture(t);
  const installed = "node_modules/.pnpm/pkg@1.0.0/node_modules/pkg";
  f.write(`${installed}/package.json`, '{"name":"pkg","version":"1.0.0"}');
  f.write(`${installed}/index.mjs`, "export const ok = true;\n");
  symlinkSync(path.join(f.root, installed), path.join(f.root, "node_modules/pkg"), "dir");

  assert.equal(isFuseFilesystem(f.root, { platform: "linux", statfs: () => ({ type: FUSE_SUPER_MAGIC }) }), true);
  assert.equal(isFuseFilesystem(f.root, { platform: "linux", statfs: () => ({ type: 0xef53 }) }), false);
  assert.equal(isFuseFilesystem(f.root, { platform: "darwin", statfs: () => ({ type: FUSE_SUPER_MAGIC }) }), false);

  const fuseSnap = snapshot(f.root, f.env, { isFuseFilesystem: () => true });
  assert.equal(fuseSnap.cacheable, false);
  assert.equal(existsSync(path.join(f.root, ".turbo/local-verify/installed-digests.json")), false);

  f.write("ui/src/leaf.ts", "export const value = 99;\n");
  const afterSource = snapshot(f.root, f.env, { isFuseFilesystem: () => true });
  assert.notEqual(afterSource.hash, fuseSnap.hash);

  const modulesYaml = readFileSync(path.join(f.root, "node_modules/.modules.yaml"), "utf8");
  f.write("node_modules/.modules.yaml", `${modulesYaml}\n# updated\n`);
  const afterModules = snapshot(f.root, f.env, { isFuseFilesystem: () => true });
  assert.notEqual(afterModules.hash, afterSource.hash);
  assert.equal(existsSync(path.join(f.root, ".turbo/local-verify/installed-digests.json")), false);
});

test("snapshot skipInstalledInputs option disables caching while keeping non-FUSE installedInputs intact", t => {
  const f = fixture(t);
  const installed = "node_modules/.pnpm/pkg@1.0.0/node_modules/pkg";
  f.write(`${installed}/package.json`, '{"name":"pkg","version":"1.0.0"}');
  f.write(`${installed}/index.mjs`, "export const ok = true;\n");
  symlinkSync(path.join(f.root, installed), path.join(f.root, "node_modules/pkg"), "dir");

  const skipped = snapshot(f.root, f.env, { skipInstalledInputs: true });
  assert.equal(skipped.cacheable, false);
  assert.equal(existsSync(path.join(f.root, ".turbo/local-verify/installed-digests.json")), false);

  const scanned = snapshot(f.root, f.env, { skipInstalledInputs: false });
  assert.equal(scanned.cacheable, true);
  assert.equal(existsSync(path.join(f.root, ".turbo/local-verify/installed-digests.json")), true);
});

test("snapshot detects tracked, staged, unstaged, deleted, untracked, and mode changes", t => {
  const f = fixture(t);
  f.write("ui/src/leaf.ts", "export const value = 1;\n");
  const clean = snapshot(f.root, f.env).hash;

  f.write("ui/src/leaf.ts", "export const value = 2;\n");
  const unstaged = snapshot(f.root, f.env).hash;
  assert.notEqual(unstaged, clean);

  f.git("add", "ui/src/leaf.ts");
  const staged = snapshot(f.root, f.env).hash;
  assert.notEqual(staged, clean);

  f.write("ui/src/leaf.ts", "export const value = 1;\n");
  f.git("add", "ui/src/leaf.ts");
  assert.equal(snapshot(f.root, f.env).hash, clean);

  if (process.platform !== "win32") {
    chmodSync(path.join(f.root, "ui/src/leaf.ts"), 0o755);
    assert.notEqual(snapshot(f.root, f.env).hash, clean);
    chmodSync(path.join(f.root, "ui/src/leaf.ts"), 0o644);
    assert.equal(snapshot(f.root, f.env).hash, clean);
  }

  f.write("ui/src/new-untracked.ts", "export const added = 1;\n");
  assert.notEqual(snapshot(f.root, f.env).hash, clean);
  rmSync(path.join(f.root, "ui/src/new-untracked.ts"));

  rmSync(path.join(f.root, "ui/src/other.ts"));
  assert.notEqual(snapshot(f.root, f.env).hash, clean);
});

test("snapshot detects edits and deletions on assume-unchanged and skip-worktree files", t => {
  const f = fixture(t);
  f.write("ui/src/leaf.ts", "export const value = 1;\n");
  f.git("add", "ui/src/leaf.ts");
  const clean = snapshot(f.root, f.env).hash;

  f.git("update-index", "--assume-unchanged", "ui/src/leaf.ts");
  f.write("ui/src/leaf.ts", "export const value = 99;\n");
  assert.notEqual(snapshot(f.root, f.env).hash, clean);
  f.git("update-index", "--no-assume-unchanged", "ui/src/leaf.ts");
  f.write("ui/src/leaf.ts", "export const value = 1;\n");
  assert.equal(snapshot(f.root, f.env).hash, clean);

  f.git("update-index", "--skip-worktree", "ui/src/leaf.ts");
  f.write("ui/src/leaf.ts", "export const value = 100;\n");
  assert.notEqual(snapshot(f.root, f.env).hash, clean);
  rmSync(path.join(f.root, "ui/src/leaf.ts"));
  const missing = snapshot(f.root, f.env).hash;
  assert.notEqual(missing, clean);
  f.git("update-index", "--no-skip-worktree", "ui/src/leaf.ts");
});

test("snapshot hashes raw working-tree bytes when core.autocrlf or .gitattributes eol/crlf applies", t => {
  const f = fixture(t);
  f.write(".gitattributes", "*.txt eol=crlf\n*.legacy crlf\n");
  f.write("ui/src/fixture.txt", "line1\r\nline2\r\n");
  f.write("ui/src/legacy.legacy", "line1\r\nline2\r\n");
  f.git("add", ".gitattributes", "ui/src/fixture.txt", "ui/src/legacy.legacy");
  f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "crlf fixture");
  const crlfClean = snapshot(f.root, f.env).hash;

  // Stat-only touch must not change the fingerprint.
  const future = new Date(Date.now() + 60_000);
  utimesSync(path.join(f.root, "ui/src/fixture.txt"), future, future);
  utimesSync(path.join(f.root, "ui/src/legacy.legacy"), future, future);
  assert.equal(snapshot(f.root, f.env).hash, crlfClean);

  // Changing CRLF to LF must change the fingerprint (both eol=crlf and legacy crlf).
  f.write("ui/src/legacy.legacy", "line1\nline2\n");
  assert.notEqual(snapshot(f.root, f.env).hash, crlfClean);
  f.write("ui/src/legacy.legacy", "line1\r\nline2\r\n");
  assert.equal(snapshot(f.root, f.env).hash, crlfClean);
  f.write("ui/src/fixture.txt", "line1\nline2\n");
  const lfHash = snapshot(f.root, f.env).hash;
  assert.notEqual(lfHash, crlfClean);

  // core.autocrlf=true: LF vs CRLF working trees must not share a fingerprint.
  f.git("config", "core.autocrlf", "true");
  f.write("ui/src/leaf.ts", "export const value = 1;\n");
  f.git("add", "ui/src/leaf.ts");
  const autoLf = snapshot(f.root, f.env).hash;
  f.write("ui/src/leaf.ts", "export const value = 1;\r\n");
  const autoCrlf = snapshot(f.root, f.env).hash;
  assert.notEqual(autoCrlf, autoLf);
  f.git("add", "ui/src/leaf.ts");
  assert.equal(snapshot(f.root, f.env).hash, autoCrlf);
});

test("snapshot uses owner execute bit (0o100) matching Git index mode", { skip: process.platform === "win32" }, t => {
  const f = fixture(t);
  f.write("ui/src/leaf.ts", "export const value = 1;\n");
  chmodSync(path.join(f.root, "ui/src/leaf.ts"), 0o644);
  f.git("add", "ui/src/leaf.ts");
  const clean = snapshot(f.root, f.env).hash;

  // Group/other execute bits (0o655) are indexed as 100644 by Git; touching must not flip mode to 100755.
  chmodSync(path.join(f.root, "ui/src/leaf.ts"), 0o655);
  const future = new Date(Date.now() + 60_000);
  utimesSync(path.join(f.root, "ui/src/leaf.ts"), future, future);
  assert.equal(snapshot(f.root, f.env).hash, clean);

  // Owner execute bit (0o755) changes mode to 100755.
  chmodSync(path.join(f.root, "ui/src/leaf.ts"), 0o755);
  assert.notEqual(snapshot(f.root, f.env).hash, clean);
});
