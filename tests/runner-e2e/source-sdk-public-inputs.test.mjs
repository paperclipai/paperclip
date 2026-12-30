import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import { fileURLToPath } from "node:url";
import { committedSdkPublicInputs, isSdkPublicInput, staleSdkPublicInputs, staleSdkPublicInputsInWorkingTree, staleSdkPublicInputsMessage, synchronizeSdkPublicInputs } from "./source-sdk-public-inputs.mjs";

const registry = "tests/runner-e2e/source-sdk-public-inputs.json";
const pendingDependabotLock = process.env.PAPERCLIP_CI_PR_AUTHOR === "dependabot[bot]";
const reportLock = "tests/runner-e2e/report-lock.json";
const reportPolicy = (inputSha256, outputSha256) => `${JSON.stringify({ inputSha256, outputSha256, patchSha256: "0".repeat(64), basis: "synthetic" }, null, 2)}\n`;
const commit = (root, message) => { git(root, "add", "-A"); git(root, "-c", "user.name=Synthetic unit", "-c", "user.email=synthetic@example.invalid", "commit", "-qm", message); return git(root, "rev-parse", "HEAD").trim(); };
const roots = [];
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const blob = bytes => createHash("sha1").update(`blob ${Buffer.byteLength(bytes)}\0`).update(bytes).digest("hex");
const git = (root, ...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
async function put(root, file, bytes) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), bytes); }
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "sdk-input-sync-"))); roots.push(root);
  const files = ["package.json", "packages/plugins/sdk/package.json", "packages/plugins/sdk/tsconfig.json",
    "packages/shared/package.json", "packages/shared/tsconfig.json", "pnpm-lock.yaml", "scripts/ensure-plugin-build-deps.mjs",
    "tsconfig.base.json", "tsconfig.json", "packages/shared/src/schema.ts", "packages/plugins/sdk/src/types.ts"];
  for (const file of files) await put(root, file, `synthetic original ${file}\n`);
  const baseline = { inputs: Object.fromEntries(files.slice(0, 9).map(file => [file, blob(`synthetic stale ${file}\n`)])),
    lockSha256: digest("synthetic authenticated restored lock"), compilerPackageSha256: "a".repeat(64),
    parserPackageSha256: "b".repeat(64), parserEntrySha256: "c".repeat(64),
    zodPackageSha256: "d".repeat(64), zodEntrySha256: "e".repeat(64), zodTypeFiles: { "index.d.cts": "f".repeat(64) } };
  await put(root, registry, `${JSON.stringify(baseline, null, 2)}\n`);
  // The reviewed report-lock policy: committed lock in, authenticated restored lock out.
  await put(root, reportLock, reportPolicy(digest("synthetic original pnpm-lock.yaml\n"), baseline.lockSha256));
  git(root, "init", "-q"); git(root, "add", ".");
  git(root, "-c", "user.name=Synthetic unit", "-c", "user.email=synthetic@example.invalid", "commit", "-qm", "synthetic source");
  return { root, baseline, revision: git(root, "rev-parse", "HEAD").trim() };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

test("synchronizes the committed build inputs, preserves every runtime pin and is idempotent", async () => {
  const { root, baseline } = await fixture();
  await put(root, "packages/shared/src/added.ts", "synthetic added source\n");
  git(root, "add", "."); git(root, "-c", "user.name=Synthetic unit", "-c", "user.email=synthetic@example.invalid", "commit", "-qm", "additional source");
  const revision = git(root, "rev-parse", "HEAD").trim();
  assert.equal((await synchronizeSdkPublicInputs(root, revision)).changed, true);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, registry), "utf8")), baseline, "check does not write");
  const changed = await synchronizeSdkPublicInputs(root, revision, { write: true });
  const updated = JSON.parse(await readFile(path.join(root, registry), "utf8"));
  assert.deepEqual(Object.keys(updated.inputs).filter(file => file.includes("/src/")), []);
  for (const [file, pin] of Object.entries(updated.inputs)) assert.equal(pin, git(root, "rev-parse", `${revision}:${file}`).trim());
  const { inputs: oldInputs, ...runtime } = baseline, { inputs: newInputs, ...afterRuntime } = updated;
  assert.deepEqual(afterRuntime, runtime); assert.equal(changed.runtimePinsChanged, false);
  assert.equal(changed.registrySha256, digest(await readFile(path.join(root, registry))));
  assert.equal((await synchronizeSdkPublicInputs(root, revision)).changed, false);
});
test("takes every shared and SDK source hash from the commit, never from the working tree", async () => {
  const { root, revision } = await fixture();
  await synchronizeSdkPublicInputs(root, revision, { write: true });
  await put(root, "packages/shared/src/added.ts", "synthetic added source\n"); const head = commit(root, "additional source");
  const pins = JSON.parse(await readFile(path.join(root, registry), "utf8"));
  await writeFile(path.join(root, "packages/shared/src/schema.ts"), "uncommitted synthetic source");
  await put(root, "packages/shared/src/uncommitted.ts", "uncommitted");
  const { inputs } = committedSdkPublicInputs(root, pins);
  const committed = ["packages/plugins/sdk/src/types.ts", "packages/shared/src/added.ts", "packages/shared/src/schema.ts"];
  assert.deepEqual(Object.keys(inputs), [...Object.keys(pins.inputs), ...committed].sort());
  for (const file of committed) assert.equal(inputs[file], git(root, "rev-parse", `${head}:${file}`).trim());
  for (const [file, pin] of Object.entries(pins.inputs)) assert.equal(inputs[file], pin, "build inputs keep their reviewed pin");
});
test("refuses a committed source link, an empty source root, a source hash in the registry and a missing repository", async () => {
  const { root, baseline } = await fixture();
  assert.throws(() => committedSdkPublicInputs(root, { ...baseline, inputs: { ...baseline.inputs, "packages/shared/src/schema.ts": "0".repeat(40) } }));
  const { "pnpm-lock.yaml": _lock, ...incomplete } = baseline.inputs;
  assert.throws(() => committedSdkPublicInputs(root, { ...baseline, inputs: incomplete }));
  assert.throws(() => committedSdkPublicInputs(path.join(root, "absent"), baseline));
  await symlink("schema.ts", path.join(root, "packages/shared/src/link.ts")); commit(root, "source link");
  assert.throws(() => committedSdkPublicInputs(root, baseline));
  await rm(path.join(root, "packages/shared/src"), { recursive: true }); commit(root, "no shared source");
  assert.throws(() => committedSdkPublicInputs(root, baseline));
});
for (const mutation of ["dirty", "missing", "extra", "symlink", "registry", "revision"]) {
  test(`refuses ${mutation} source custody without writing the registry`, async () => {
    const { root, revision } = await fixture();
    const target = path.join(root, "packages/shared/src/schema.ts");
    if (mutation === "dirty") await writeFile(target, "uncommitted synthetic source");
    if (mutation === "missing") await rm(target);
    if (mutation === "extra") await put(root, "packages/shared/src/uncommitted.ts", "uncommitted");
    if (mutation === "symlink") { await rm(target); await symlink("../package.json", target); }
    if (mutation === "registry") { const current = JSON.parse(await readFile(path.join(root, registry), "utf8")); current.parserEntrySha256 = "0".repeat(64); await writeFile(path.join(root, registry), JSON.stringify(current)); }
    const before = await readFile(path.join(root, registry));
    await assert.rejects(synchronizeSdkPublicInputs(root, mutation === "revision" ? "0".repeat(40) : revision, { write: true }));
    assert.deepEqual(await readFile(path.join(root, registry)), before);
  });
}
test("admits only the separately pinned restored lock overlay without changing its identities", async () => {
  const { root, baseline, revision } = await fixture();
  await writeFile(path.join(root, "pnpm-lock.yaml"), "synthetic authenticated restored lock");
  await synchronizeSdkPublicInputs(root, revision, { write: true });
  const updated = JSON.parse(await readFile(path.join(root, registry), "utf8"));
  assert.equal(updated.lockSha256, baseline.lockSha256);
  assert.equal(updated.inputs["pnpm-lock.yaml"], git(root, "rev-parse", `${revision}:pnpm-lock.yaml`).trim());
  await writeFile(path.join(root, "pnpm-lock.yaml"), "unknown lock overlay");
  await assert.rejects(synchronizeSdkPublicInputs(root, revision));
});

// A lockfile refresh rewrites the lock and report-lock.json together (#20615).
// The sync carries the new reviewed output hash into lockSha256; nothing else.
test("a lockfile refresh moves lockSha256 to the committed reviewed report-lock output", async () => {
  const { root, baseline, revision: first } = await fixture();
  await synchronizeSdkPublicInputs(root, first, { write: true });
  commit(root, "synced");
  const refreshed = "synthetic refreshed pnpm-lock.yaml\n";
  await put(root, "pnpm-lock.yaml", refreshed);
  await put(root, reportLock, reportPolicy(baseline.lockSha256, digest(refreshed)));
  const revision = commit(root, "lockfile refresh");
  assert.deepEqual(await staleSdkPublicInputs(root), [
    { file: "pnpm-lock.yaml", change: "changed" },
    { file: `${reportLock} outputSha256`, change: "lockSha256 changed" },
  ]);
  const result = await synchronizeSdkPublicInputs(root, revision, { write: true });
  assert.equal(result.lockPinChanged, true); assert.equal(result.runtimePinsChanged, false);
  const updated = JSON.parse(await readFile(path.join(root, registry), "utf8"));
  assert.equal(updated.lockSha256, digest(refreshed));
  assert.equal(updated.inputs["pnpm-lock.yaml"], blob(refreshed));
  const { inputs: _old, lockSha256: _oldLock, ...runtime } = baseline, { inputs: _new, lockSha256: _newLock, ...afterRuntime } = updated;
  assert.deepEqual(afterRuntime, runtime);
  assert.deepEqual(await staleSdkPublicInputs(root), []);
});
test("refuses a committed lock that the report-lock policy does not review", async () => {
  const { root } = await fixture();
  await put(root, "pnpm-lock.yaml", "synthetic unreviewed lock\n");
  const revision = commit(root, "unreviewed lock");
  const before = await readFile(path.join(root, registry));
  await assert.rejects(synchronizeSdkPublicInputs(root, revision, { write: true }), /not reviewed by tests\/runner-e2e\/report-lock\.json/);
  assert.deepEqual(await readFile(path.join(root, registry)), before);
});

// The pins only prove the SDK public types while they match the committed
// build inputs. A PR that edits a pinned build input without refreshing them breaks every SDK-dependent Runner cell before its server
// starts, so fail here, cheaply, with the inputs and the fix command.
test.skipIf(pendingDependabotLock)("the committed SDK public source pins match this checkout's committed tree", async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const stale = await staleSdkPublicInputs(root);
  assert.deepEqual(stale, [], staleSdkPublicInputsMessage(stale));
});
// pnpm verify reads the working tree, so an uncommitted or unpushed edit to a
// pinned input is reported locally instead of failing the Runner support suite in CI.
test("the working-tree drift guard sees uncommitted pinned inputs", async () => {
  const { root, revision } = await fixture();
  await synchronizeSdkPublicInputs(root, revision, { write: true }); commit(root, "resync");
  assert.deepEqual(await staleSdkPublicInputsInWorkingTree(root), []);
  await put(root, "packages/shared/src/schema.ts", "uncommitted synthetic edit\n");
  assert.deepEqual(await staleSdkPublicInputsInWorkingTree(root), [], "sources have no committed pin to refresh");
  await put(root, "tsconfig.json", "uncommitted synthetic edit\n");
  const stale = await staleSdkPublicInputsInWorkingTree(root);
  assert.deepEqual(stale, [{ file: "tsconfig.json", change: "changed" }]);
  assert.match(staleSdkPublicInputsMessage(stale), /tsconfig\.json \(changed\).*source-sdk-public-inputs\.mjs \$\(git rev-parse HEAD\) --write/);
  assert.deepEqual(await staleSdkPublicInputs(root), [], "the committed-tree guard is unaffected by uncommitted edits");
  git(root, "checkout", "--", "packages/shared/src/schema.ts", "tsconfig.json");
  // The reviewed restored lock overlay in the working tree is not drift; any other lock edit is.
  await writeFile(path.join(root, "pnpm-lock.yaml"), "synthetic authenticated restored lock");
  assert.deepEqual(await staleSdkPublicInputsInWorkingTree(root), []);
  await writeFile(path.join(root, "pnpm-lock.yaml"), "synthetic unreviewed lock edit\n");
  assert.deepEqual(await staleSdkPublicInputsInWorkingTree(root), [{ file: "pnpm-lock.yaml", change: "changed" }]);
  // Committing the reviewed output lock without a registry refresh is drift: CI's committed-tree guard reports it, so must this one.
  await writeFile(path.join(root, "pnpm-lock.yaml"), "synthetic authenticated restored lock"); commit(root, "commit reviewed output lock");
  assert.deepEqual(await staleSdkPublicInputs(root), [{ file: "pnpm-lock.yaml", change: "changed" }]);
  assert.deepEqual(await staleSdkPublicInputsInWorkingTree(root), [{ file: "pnpm-lock.yaml", change: "changed" }]);
  assert.equal(isSdkPublicInput("packages/shared/src/types/heartbeat.ts"), false);
  assert.equal(isSdkPublicInput("pnpm-lock.yaml"), true);
  assert.equal(isSdkPublicInput("server/src/index.ts"), false);
});
test("the drift guard names changed, unpinned and removed build inputs and clears after a resync", async () => {
  const { root, revision } = await fixture();
  assert.deepEqual((await staleSdkPublicInputs(root)).map(row => row.change), Array(9).fill("changed"));
  await synchronizeSdkPublicInputs(root, revision, { write: true });
  assert.deepEqual(await staleSdkPublicInputs(root), []);
  const pins = JSON.parse(await readFile(path.join(root, registry), "utf8"));
  delete pins.inputs["package.json"]; pins.inputs["packages/shared/src/schema.ts"] = "0".repeat(40);
  await put(root, registry, JSON.stringify(pins)); await rm(path.join(root, "tsconfig.json"));
  commit(root, "drift");
  assert.deepEqual(await staleSdkPublicInputs(root), [{ file: "package.json", change: "unpinned" },
    { file: "packages/shared/src/schema.ts", change: "removed" }, { file: "tsconfig.json", change: "removed" }]);
});
