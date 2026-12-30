import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { COPILOT_VERSION, COPILOT_DISTRIBUTIONS, materializePinnedCopilotBinary, resolveCopilotDistribution, writeCopilotMaterialization } from "./materialize-copilot-binary.mjs";
const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function fixture(version = "1.0.88") {
  const root = await mkdtemp(join(tmpdir(), "paperclip-copilot-materializer-")); directories.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "@github/copilot-linux-x64", version }));
  await writeFile(join(root, "copilot"), "#!/bin/sh\nexit 98\n", { mode: 0o755 });
  return fs.realpathSync(root);
}
test("pins every requested platform and rejects unqualified platforms", () => {
  assert.deepEqual(Object.keys(COPILOT_DISTRIBUTIONS), ["darwin-arm64", "darwin-x64", "linux-x64"]);
  for (const [key, value] of Object.entries(COPILOT_DISTRIBUTIONS)) {
    assert.match(value.executableDigest, /^[a-f0-9]{64}$/);
    assert.match(value.archiveIntegrity, /^sha512-/);
    assert.equal(resolveCopilotDistribution(...key.split("-")), value);
  }
  assert.throws(() => resolveCopilotDistribution("linux", "arm64"), /not pinned/);
});
test("refuses a different version before opening or executing the binary", async () => {
  const packageRoot = await fixture("1.0.89");
  assert.throws(() => materializePinnedCopilotBinary({ packageRoot, platform: "linux", architecture: "x64" }), /Expected/);
});
test("refuses executable tampering even when package metadata claims the right version", async () => {
  const packageRoot = await fixture();
  assert.throws(() => materializePinnedCopilotBinary({ packageRoot, platform: "linux", architecture: "x64" }), /digest/);
});
test("refuses to copy a 0775 executable owned by another user", {
  skip: typeof process.geteuid !== "function",
}, async t => {
  const packageRoot = await fixture();
  const binary = join(packageRoot, "copilot");
  await chmod(binary, 0o775);
  const owner = fs.statSync(binary).uid;
  t.mock.method(process, "geteuid", () => owner + 1);
  assert.throws(() => materializePinnedCopilotBinary({
    packageRoot, targetDirectory: packageRoot, platform: "linux", architecture: "x64",
  }), /unsafe permissions/);
});

test("refuses executable symlinks, directory entries and writable binaries", async () => {
  const packageRoot = await fixture(); const binary = join(packageRoot, "copilot");
  await chmod(binary, 0o775);
  assert.throws(() => materializePinnedCopilotBinary({ packageRoot, platform: "linux", architecture: "x64" }), /permissions/);
  await chmod(binary, 0o777);
  assert.throws(() => materializePinnedCopilotBinary({ packageRoot, targetDirectory: packageRoot, platform: "linux", architecture: "x64" }), /permissions/);
  assert.throws(() => materializePinnedCopilotBinary({ packageRoot, platform: "linux", architecture: "x64" }), /permissions/);
  await rm(binary); await symlink(join(packageRoot, "package.json"), binary);
  assert.throws(() => materializePinnedCopilotBinary({ packageRoot, platform: "linux", architecture: "x64" }));
  await rm(binary); await mkdir(binary);
  assert.throws(() => materializePinnedCopilotBinary({ packageRoot, platform: "linux", architecture: "x64" }), /regular file/);
});

const outputFiles = () => [
  { path: "copilot", bytes: Buffer.from("verified executable"), executable: true },
  { path: "distribution/nested/first.js", bytes: Buffer.from("verified first asset"), executable: false },
  { path: "distribution/nested/last.js", bytes: Buffer.from("verified last asset"), executable: false },
  { path: ".paperclip-copilot-closure.json", bytes: Buffer.from("verified closure"), executable: false },
];

test("partial inner writes roll back only owned entries and permit a clean retry", async t => {
  const root = await fixture(); const output = join(root, "output"); await mkdir(output);
  await writeFile(join(output, "caller-file"), "preserve");
  const originalWrite = fs.writeFileSync; let calls = 0;
  const mocked = t.mock.method(fs.default, "writeFileSync", (fd, bytes, ...args) => {
    if (++calls === 3) { originalWrite(fd, bytes.subarray(0, 3)); throw Object.assign(new Error("injected partial write"), { code: "ENOSPC" }); }
    return originalWrite(fd, bytes, ...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => writeCopilotMaterialization(output, outputFiles()), /injected partial write/); }
  finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await readdir(output), ["caller-file"]);
  assert.equal(await readFile(join(output, "caller-file"), "utf8"), "preserve");
  writeCopilotMaterialization(output, outputFiles());
  for (const file of outputFiles()) assert.deepEqual(await readFile(join(output, file.path)), file.bytes);
});

test("failure preserves preexisting binary, directories, assets and closure", async () => {
  for (const collision of outputFiles()) {
    const root = await fixture(); const output = join(root, "output"); await mkdir(output);
    await mkdir(join(output, "distribution/nested"), { recursive: true });
    await writeFile(join(output, collision.path), "preexisting");
    assert.throws(() => writeCopilotMaterialization(output, outputFiles()), /EEXIST/);
    assert.equal(await readFile(join(output, collision.path), "utf8"), "preexisting");
    const kept = (await readdir(join(output, "distribution/nested"))).sort();
    assert.deepEqual(kept, collision.path.startsWith("distribution/") ? [collision.path.split("/").at(-1)] : []);
    assert.equal(fs.statSync(join(output, "distribution")).isDirectory(), true);
  }
});

test("rollback refuses a replaced owned entry and never removes foreign files", async t => {
  const root = await fixture(); const output = join(root, "output"); await mkdir(output);
  const originalWrite = fs.writeFileSync; let calls = 0;
  const mocked = t.mock.method(fs.default, "writeFileSync", (fd, bytes, ...args) => {
    if (++calls === 3) {
      fs.renameSync(join(output, "copilot"), join(output, "caller-retained-copy"));
      originalWrite(join(output, "copilot"), "foreign replacement", { flag: "wx" });
      throw new Error("injected replacement race");
    }
    return originalWrite(fd, bytes, ...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => writeCopilotMaterialization(output, outputFiles()), error => error instanceof AggregateError && error.errors.some(e => /entry identity changed/.test(e.message))); }
  finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await readFile(join(output, "copilot"), "utf8"), "foreign replacement");
  assert.equal(await readFile(join(output, "caller-retained-copy"), "utf8"), "verified executable");
});

test("owned cleanup never follows a preexisting destination symlink", async () => {
  const root = await fixture(); const output = join(root, "output"); const outside = join(root, "outside");
  await mkdir(output); await mkdir(outside); await symlink(outside, join(output, "distribution"));
  assert.throws(() => writeCopilotMaterialization(output, outputFiles()), /redirects through links/);
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual(await readdir(output), ["distribution"]);
});

test("in-place failure leaves the pinned source executable untouched", async t => {
  const root = await fixture(); const before = await readFile(join(root, "copilot"));
  const originalWrite = fs.writeFileSync; let calls = 0;
  const mocked = t.mock.method(fs.default, "writeFileSync", (fd, bytes, ...args) => {
    if (++calls === 2) { originalWrite(fd, bytes.subarray(0, 2)); throw new Error("injected asset failure"); }
    return originalWrite(fd, bytes, ...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => writeCopilotMaterialization(root, outputFiles().slice(1)), /injected asset failure/); }
  finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual((await readdir(root)).sort(), ["copilot", "package.json"]);
  assert.deepEqual(await readFile(join(root, "copilot")), before);
  writeCopilotMaterialization(root, outputFiles().slice(1));
  assert.deepEqual(await readFile(join(root, "copilot")), before);
});

const target = "linux-x64";
const distribution = COPILOT_DISTRIBUTIONS[target];
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

for (const mode of [0o755, 0o775]) {
  test(`postinstall copies verified ${mode.toString(8)} Copilot input under umask 0002`, {
    skip: process.platform !== "linux",
  }, t => {
    const root = fs.mkdtempSync(join(tmpdir(), "copilot-permissions-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const native = join(root, "node_modules", distribution.packageName);
    const scripts = join(root, "scripts");
    const runtime = join(root, "dist/drivers/acpx");
    for (const dir of [native, scripts, runtime]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@paperclipai/paperclip-runner", type: "module" }));
    fs.writeFileSync(join(native, "package.json"), JSON.stringify({
      name: distribution.packageName, version: COPILOT_VERSION, exports: "./copilot",
    }));
    const source = join(native, "copilot");
    const bytes = Buffer.from("synthetic executable");
    fs.writeFileSync(source, bytes);
    const entries = [{ path: "copilot", sha256: digest(bytes), size: bytes.length, executable: true }];
    // Substitute only fixture pins, embedded archive parsing and the runtime verifier.
    fs.copyFileSync(new URL("./install-copilot-assets.mjs", import.meta.url), join(scripts, "install-copilot-assets.mjs"));
    const materializer = fs.readFileSync(new URL("./materialize-copilot-binary.mjs", import.meta.url), "utf8");
    fs.writeFileSync(join(scripts, "materialize-copilot-binary.mjs"), materializer.replace(distribution.executableDigest, digest(bytes)));
    fs.writeFileSync(join(scripts, "copilot-inner-distribution.mjs"), "export const readPinnedCopilotInnerDistribution = () => [];");
    fs.writeFileSync(join(runtime, "qualified-profiles.js"), "export const QUALIFIED_ACPX_PROFILES = { copilot: {} };");
    fs.writeFileSync(join(runtime, "copilot-installation.js"), `
      export const COPILOT_CLOSURE_SHA256 = { "linux-x64": "${digest(JSON.stringify(entries))}" };
      export function verifyCopilotInstallation() {}
    `);
    const run = () => spawnSync(process.execPath, ["--input-type=module", "-e", `
      process.umask(0o002);
      // Exercise Linux x64 package resolution on ARM hosts without executing native code.
      Object.defineProperty(process, "arch", { value: "x64" });
      const { installCopilotAssets } = await import("./scripts/install-copilot-assets.mjs");
      console.log((await installCopilotAssets()).status);
    `], { cwd: root, env: {}, encoding: "utf8" });
    const output = join(root, "provider-assets/copilot", target, "copilot");
    fs.chmodSync(source, mode);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "installed");
    assert.deepEqual(fs.readFileSync(output), bytes);
    assert.equal(fs.statSync(output).mode & 0o777, 0o755);
    assert.equal(fs.statSync(source).mode & 0o777, mode);
    fs.rmSync(join(root, "provider-assets"), { recursive: true });
    fs.writeFileSync(source, "altered");
    assert.match(run().stderr, /digest does not match/);
    assert.throws(() => fs.statSync(output), { code: "ENOENT" });
  });
}
