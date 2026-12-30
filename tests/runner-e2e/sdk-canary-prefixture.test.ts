import { expect, it, vi } from "vitest";
import { readFile, writeFile, mkdir, mkdtemp, realpath, symlink, rm } from "node:fs/promises";
import path from "node:path"; import os from "node:os"; import { createHash } from "node:crypto";
import { assertSdkCanaryBuild, sdkCanaryOutputManifest, withSdkCanaryPreFixture, assertSdkCanaryFingerprintMatches, SDK_CANARY, SDK_CANARY_TARGETS, type SdkCanaryBuildObservation } from "./sdk-canary-prefixture.js";
import type { MatrixExecution } from "./types.js";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const revision = "a".repeat(40);
const build = (): SdkCanaryBuildObservation => ({ sourceRevision: revision, inputFiles: 501, gitInputFiles: 500, compiledFiles: 1611,
  frozenInputManifestSha256: hash("inputs"), copiedInputManifestSha256: hash("copied"), publicInputsFileSha256: hash("public"), helperSha256: hash("helper"), lockSha256: hash("lock"),
  compilerPackageSha256: hash("compiler"), compiledManifestSha256: hash("compiled"), retainedManifestSha256: hash("compiled"),
  certificates: SDK_CANARY_TARGETS.map(target => ({ target, sources: hash(`${target} sources`), outputs: hash(`${target} outputs`), markerSha256: hash(`${target} marker`) })) });
const execution = () => ({ id: SDK_CANARY, profile: { id: "runner-opencode", provider: "opencode", adapterType: "paperclip_runner", credential: "OPENROUTER_API_KEY", generation: "native", model: "openrouter/deepseek/deepseek-v4.1-flash-1017" }, suite: { id: "chat-features" }, environment: { id: "local" }, task: { id: "plugins.use-plugin-tool", flow: "agent_chat", turnTimeoutMs: 0, expectedRunCount: 2, attemptTimeoutMs: { local: 480_000 } } }) as MatrixExecution;
type Fingerprint = Parameters<typeof assertSdkCanaryFingerprintMatches>[1];
// A synthetic value for lifecycle controls only; never computed or reported as an actual case fingerprint.
const fingerprint = () => ({ fingerprintKind: "complete-execution-and-oracle-closure", digest: "b".repeat(64), definitionDigest: "b".repeat(64), graderDigest: "b".repeat(64), sources: [{ file: "packages/plugins/sdk/dist/index.js", sha256: "c".repeat(64) }] }) as unknown as Fingerprint;
it("accepts any commit's own build, so a change to shared source does not block the case", () => {
  expect(() => assertSdkCanaryBuild(build())).not.toThrow();
  expect(() => assertSdkCanaryBuild({ ...build(), inputFiles: 512, gitInputFiles: 511, compiledFiles: 1650, copiedInputManifestSha256: hash("next commit") })).not.toThrow();
});
it("rejects a build that retained other files than it compiled, or that misses a package", () => {
  expect(() => assertSdkCanaryBuild({ ...build(), retainedManifestSha256: hash("another build") })).toThrow();
  expect(() => assertSdkCanaryBuild({ ...build(), certificates: build().certificates.slice(1) })).toThrow();
  expect(() => assertSdkCanaryBuild({ ...build(), certificates: build().certificates.map(row => ({ ...row, outputs: "missing" })) })).toThrow();
});
it.each(["inputFiles", "gitInputFiles", "frozenInputManifestSha256", "copiedInputManifestSha256", "publicInputsFileSha256", "helperSha256", "lockSha256", "compilerPackageSha256", "compiledFiles", "compiledManifestSha256", "retainedManifestSha256", "sourceRevision", "certificates"] as const)("blocks mismatched %s", field => {
  const wrong = build(); Object.assign(wrong, { [field]: typeof wrong[field] === "number" ? 0 : field === "certificates" ? [] : "mismatch" });
  expect(() => assertSdkCanaryBuild(wrong)).toThrow();
});
it("captures and privately retains the non-null complete fingerprint before allowing fixtures once", async () => {
  const order: string[] = [], selected = execution(), fp = fingerprint();
  const run = () => withSdkCanaryPreFixture({ execution: selected, sourceRevision: revision,
    capture: async () => { order.push("capture-after-existing-startup-build-retention"); return { build: build(), fingerprint: fp }; },
    retain: async () => { order.push("private-proof"); }, fixtures: async () => { order.push("fixtures-and-possible-hello"); return 7; } });
  expect(await run()).toBe(7); expect(order).toEqual(["capture-after-existing-startup-build-retention", "private-proof", "fixtures-and-possible-hello"]);
  expect(() => assertSdkCanaryFingerprintMatches(selected, structuredClone(fp))).not.toThrow();
  await expect(run()).rejects.toThrow(); expect(order).toHaveLength(3);
  expect(() => assertSdkCanaryFingerprintMatches(selected, { ...fp, digest: "d".repeat(64) } as never)).toThrow();
});
it.each(["startup-build-or-retention", "missing-output", "missing-fingerprint", "deferred-fingerprint", "private-retention", "wrong-source"])("never admits fixtures when %s fails", async reason => {
  const fixtures = vi.fn(), fp = fingerprint();
  await expect(withSdkCanaryPreFixture({ execution: execution(), sourceRevision: revision,
    capture: async () => {
      if (["startup-build-or-retention", "missing-output"].includes(reason)) throw new Error("Synthetic startup prerequisite failed");
      return { build: { ...build(), ...(reason === "wrong-source" ? { sourceRevision: "e".repeat(40) } : {}) },
        fingerprint: reason === "missing-fingerprint" ? null as never : reason === "deferred-fingerprint" ? { ...fp, digest: null } as never : fp };
    }, retain: async () => { if (reason === "private-retention") throw new Error("Synthetic private custody failure"); }, fixtures })).rejects.toThrow();
  expect(fixtures).not.toHaveBeenCalled();
});
it("rejects a later fingerprint without pre-fixture custody and leaves nonselected cases unchanged", async () => {
  expect(() => assertSdkCanaryFingerprintMatches(execution(), fingerprint())).toThrow();
  const other = { ...execution(), id: "chat-features.runner-opencode.local.plugins.install-plugin" }, capture = vi.fn(), retain = vi.fn(), fixtures = vi.fn(async () => 3);
  expect(await withSdkCanaryPreFixture({ execution: other, sourceRevision: null, capture, retain, fixtures })).toBe(3);
  expect(capture).not.toHaveBeenCalled(); expect(retain).not.toHaveBeenCalled(); expect(fixtures).toHaveBeenCalledOnce();
});
it("reads owned synthetic compiled manifests, detects missing output and rejects symlinks without a compiler", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "sdk-canary-synthetic-")));
  try {
    const rows = [];
    for (const target of SDK_CANARY_TARGETS) {
      await mkdir(path.join(root, target), { recursive: true });
      for (const [file, text] of [["index.js", "export const syntheticUnit=true;\n"], [".paperclip-build-complete", JSON.stringify({ sources: "a".repeat(64), outputs: "b".repeat(64) })+'\n']]) {
        await writeFile(path.join(root, target, file!), text!);
        rows.push({ file: `${target}/${file}`, size: Buffer.byteLength(text!), sha256: hash(text!) });
      }
    }
    rows.sort((a, b) => a.file.localeCompare(b.file));
    expect(await sdkCanaryOutputManifest(root)).toEqual(rows);
    const synthetic = { ...build(), compiledFiles: rows.length, compiledManifestSha256: hash(JSON.stringify(rows)), retainedManifestSha256: hash(JSON.stringify(rows)) };
    expect(() => assertSdkCanaryBuild(synthetic)).not.toThrow();
    await writeFile(path.join(root, SDK_CANARY_TARGETS[0], "index.js"), "synthetic mutation");
    expect(hash(JSON.stringify(await sdkCanaryOutputManifest(root)))).not.toBe(synthetic.compiledManifestSha256);
    await rm(path.join(root, SDK_CANARY_TARGETS[0]), { recursive: true }); await expect(sdkCanaryOutputManifest(root)).rejects.toThrow();
    await symlink(path.join(root, SDK_CANARY_TARGETS[1]), path.join(root, SDK_CANARY_TARGETS[0])); await expect(sdkCanaryOutputManifest(root)).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(["model", "credential", "generation", "suite", "environment", "flow", "turn-clock", "count", "overall-clock"])("rejects changed selected %s before capture or fixtures", async field => {
  const selected = execution(), capture = vi.fn(), fixtures = vi.fn();
  if (field === "model") selected.profile.model = "foreign/model";
  if (field === "credential") selected.profile.credential = "OPENAI_API_KEY";
  if (field === "generation") selected.profile.generation = "legacy";
  if (field === "suite") selected.suite.id = "another-suite";
  if (field === "environment") selected.environment.id = "daytona";
  if (field === "flow") selected.task.flow = "first_task";
  if (field === "turn-clock") selected.task.turnTimeoutMs = 120000;
  if (field === "count") selected.task.expectedRunCount = 3;
  if (field === "overall-clock") selected.task.attemptTimeoutMs = { ...selected.task.attemptTimeoutMs, local: 960000 };
  await expect(withSdkCanaryPreFixture({ execution: selected, sourceRevision: revision, capture, retain: vi.fn(), fixtures })).rejects.toThrow();
  expect(capture).not.toHaveBeenCalled(); expect(fixtures).not.toHaveBeenCalled();
});
