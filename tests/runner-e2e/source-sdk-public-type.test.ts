import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { beforeAll, afterAll, expect, it } from "vitest";
import { prepareReviewedSdkReference } from "./source-sdk-reviewed-fixture.js";
import { committedSdkInputs, createSdkArtifactScanner, sdkPublicTypeSyntax, verifySdkPublicSource } from "./source-sdk-public-type.js";
import { findSecretLeakMatch, normalizedSecrets } from "./redaction.js";
import { diagnosticSecrets } from "./private-diagnostics.js";
const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const blob = (v: string | Buffer) => createHash("sha1").update(`blob ${Buffer.byteLength(v)}\0`).update(v).digest("hex");
const pins = committedSdkInputs();
const originalRoot = path.resolve(import.meta.dirname, "../.."), file = "packages/shared/dist/validators/synthetic-unit.d.ts", inputFile = file.replace("/dist/", "/src/").replace(/\.d\.ts$/, ".ts");
const source = 'import {z} from "zod";export const schema=z.object({daytona_api_key:z.string().min(1)});';
const declaration = 'import {z} from "zod";export declare const schema:{daytona_api_key:z.ZodOptional<z.ZodString>};';
let root: string; let reviewedRoot: string; let fixtureLockSha256: string;
const fixtureInputs: Record<string, string> = {};
beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "sdk-public-type-synthetic-")));
  await prepareReviewedSdkReference(originalRoot,root);
  reviewedRoot=await realpath(await mkdtemp(path.join(os.tmpdir(),"sdk-public-reviewed-reference-")));
  await prepareReviewedSdkReference(originalRoot,reviewedRoot);
  for(const relative of Object.keys(pins.inputs))fixtureInputs[relative]=blob(await readFile(path.join(root,relative)));
  fixtureLockSha256=hash(await readFile(path.join(root,"pnpm-lock.yaml")));

});
afterAll(async () => { for(const directory of [root,reviewedRoot])if(directory)await rm(directory,{recursive:true,force:true}); });
async function fixture(sourceText = source) {
  await mkdir(path.dirname(path.join(root, inputFile)), { recursive: true }); await writeFile(path.join(root, inputFile), sourceText);
  return { ...pins, lockSha256: fixtureLockSha256, inputs: { ...fixtureInputs, [inputFile]: blob(sourceText) } };
}
it("default public proof accepts the reviewed build lock and still rejects a changed lock", async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "sdk-reviewed-runtime-")));
  try {
    await prepareReviewedSdkReference(originalRoot,directory);
    const reviewed = JSON.parse(await readFile(path.join(originalRoot, "tests/runner-e2e/report-lock.json"), "utf8"));
    const lock = await readFile(path.join(directory, "pnpm-lock.yaml"));
    expect(hash(lock)).toBe(reviewed.outputSha256);
    // Use the real default registry, without injecting alternate expected pins.
    const proof = await verifySdkPublicSource(directory);
    expect(proof.identity.lockSha256).toBe(hash(lock));
    await writeFile(path.join(directory, "pnpm-lock.yaml"), Buffer.concat([lock, Buffer.from("\n# changed owning runtime input\n")]));
    await expect(verifySdkPublicSource(directory)).rejects.toThrow("SDK public source proof unavailable");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
it("rejects a shared or SDK source that differs from its commit, is missing, or is not committed", async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "sdk-committed-source-")));
  const refused = () => expect(verifySdkPublicSource(directory)).rejects.toThrow();
  try {
    await prepareReviewedSdkReference(originalRoot, directory);
    for (const relative of ["packages/shared/src/constants.ts", "packages/plugins/sdk/src/types.ts"]) {
      const target = path.join(directory, relative), committed = await readFile(target);
      await writeFile(target, Buffer.concat([committed, Buffer.from("\n")])); await refused();
      await rm(target); await refused();
      await writeFile(target, committed);
    }
    const extra = path.join(directory, "packages/shared/src/uncommitted-synthetic.ts");
    await writeFile(extra, "export {};\n"); await refused();
    await rm(extra);
    await expect(verifySdkPublicSource(directory)).resolves.toBeTruthy();
  } finally { await rm(directory, { recursive: true, force: true }); }
});
it("classifies varied genuinely public schema types while retaining the raw observation", async () => {
  for (const text of [declaration, declaration.replaceAll("z.", "schemaLibrary.").replace("{z}", "{z as schemaLibrary}"), declaration.replace("ZodString", "ZodNumber")]) {
    const scanner = createSdkArtifactScanner(root, [], await fixture()); expect(await scanner.scan(file, Buffer.from(text))).toBe(true);
    const audit = await scanner.audit(); expect(audit.suppressedFindings).toBe(0); expect(audit.observations).toHaveLength(1); expect(audit.observations[0]!.classification).toBe("public_schema_type");
  }
});
it("classifies the shipped agent env schema declaration and keeps a literal at that position strict", async () => {
  // Plugin cells retain packages/shared/dist/validators/agent.d.ts, whose
  // `OPENROUTER_API_KEY: z.ZodOptional<z.ZodString>` matches the OpenRouter key
  // shape. Stale default pins left it unresolved and blocked web-server startup.
  const repository = reviewedRoot, agentFile = "packages/shared/dist/validators/agent.d.ts";
  const shipped = 'import { z } from "zod";\nexport declare const env: z.ZodObject<{\n    OPENROUTER_API_KEY: z.ZodOptional<z.ZodString>;\n}>;\n';
  const scanner = createSdkArtifactScanner(repository, []); expect(await scanner.scan(agentFile, Buffer.from(shipped))).toBe(true);
  expect((await scanner.audit()).observations.map(row => row.classification)).toEqual(["public_schema_type"]);
  for (const value of ['"syntheticCredentialValue123456789"', "syntheticCredentialValue123456789", 'z.ZodOptional<z.ZodString> | "syntheticCredential1"']) {
    const strict = createSdkArtifactScanner(repository, []);
    expect(await strict.scan(agentFile, Buffer.from(shipped.replace("z.ZodOptional<z.ZodString>", value)))).toBe(false);
    expect((await strict.audit()).observations.map(row => row.classification)).toContain("unresolved_context");
  }
});
it("protects an exact private value even when equal to a public schema symbol", async () => {
  const scanner = createSdkArtifactScanner(root, ["ZodString"], await fixture()); expect(await scanner.scan(file, Buffer.from(declaration))).toBe(false);
  expect((await scanner.audit()).observations[0]!.classification).toBe("private_exact");
});
it("keeps direct token shapes unconditional inside declarations", async () => {
  const scanner = createSdkArtifactScanner(root, [], await fixture()); expect(await scanner.scan(file, Buffer.from(declaration+'declare const privateValue:"sk-ABCDEFGHIJKLMNOPQRSTUVWX123456789";'))).toBe(false);
  expect((await scanner.audit()).observations.some(row => row.classification === "direct_token")).toBe(true);
});
it.each([
  declaration.replace("z.ZodOptional<z.ZodString>", '"syntheticCredentialValue123456789"'),
  declaration.replace("z.ZodString", '"syntheticCredentialValue123456789"'),
  declaration.replace('from "zod"', 'from "unverified-library"'),
  declaration.replace("z.ZodString", "UnboundPrivateType"),
  declaration.replace("z.ZodString", "typeof privateValue"),
  declaration+'declare namespace z {}',
  declaration.replace("<z.ZodString>", "</* synthetic context */z.ZodString>"),
  'const daytona_api_key="syntheticCredentialValue123456789";',
  '// daytona_api_key: syntheticCredentialValue123456789',
  declaration.slice(0, -2),
])("keeps unknown/literal/initializer/comment/shadow/parse evidence strict", async text => {
  const scanner = createSdkArtifactScanner(root, [], await fixture()); expect(await scanner.scan(file, Buffer.from(text))).toBe(false);
});
it("does not classify unproven files or a forged proof object", async () => {
  const expectations = await fixture(), scanner = createSdkArtifactScanner(root, [], expectations);
  expect(await scanner.scan("arbitrary/credential.d.ts", Buffer.from(declaration))).toBe(false);
  expect(await sdkPublicTypeSyntax({} as never, file, declaration, { start: 0, end: 1 })).toBe(false);
});
it("preserves unknown credential roots/private enum-equal leaves and their encoded values", async () => {
  const raw = JSON.stringify({ unknown: { kind: "identity" }, token: "synthetic-private-value-71983521" });
  const scanner = createSdkArtifactScanner(root, normalizedSecrets([raw]), await fixture());
  for (const text of [declaration+'type PublicKind="identity";', declaration+'type Value="synthetic-private-value-71983521";']) expect(await scanner.scan(file, Buffer.from(text))).toBe(false);
});
it.each(["lockSha256", "compilerPackageSha256", "parserPackageSha256", "parserEntrySha256", "zodPackageSha256", "zodEntrySha256"] as const)("rejects mismatched %s without classifying syntax", async field => {
  const expectations = await fixture(), scanner = createSdkArtifactScanner(root, [], { ...expectations, [field]: "0".repeat(64) });
  expect(await scanner.scan(file, Buffer.from(declaration))).toBe(false); expect((await scanner.audit()).publicSource).toBeNull();
});
it("rejects changed source and unknown source initializers", async () => {
  const expectations = await fixture(); await writeFile(path.join(root, inputFile), source+'\n');
  const scanner = createSdkArtifactScanner(root, [], expectations); expect(await scanner.scan(file, Buffer.from(declaration))).toBe(false);
  const other = createSdkArtifactScanner(root, [], await fixture(source.replace("z.string().min(1)", "privateFactory()"))); expect(await other.scan(file, Buffer.from(declaration))).toBe(false);
});
it("keeps stale, missing and extra source graph inputs ineligible after pin synchronization", async () => {
  const expectations = await fixture();
  const missing = { ...expectations.inputs }; delete missing[inputFile];
  for (const inputs of [{ ...expectations.inputs, [inputFile]: "0".repeat(40) }, missing]) {
    const scanner = createSdkArtifactScanner(root, [], { ...expectations, inputs });
    expect(await scanner.scan(file, Buffer.from(declaration))).toBe(false);
    expect((await scanner.audit()).publicSource).toBeNull();
  }
  const extra = path.join(root, "packages/shared/src/unpinned-synthetic.ts");
  try {
    await writeFile(extra, "export const synthetic = true;");
    const scanner = createSdkArtifactScanner(root, [], expectations);
    expect(await scanner.scan(file, Buffer.from(declaration))).toBe(false);
    expect((await scanner.audit()).publicSource).toBeNull();
  } finally { await rm(extra, { force: true }); }
  const scanner = createSdkArtifactScanner(root, [], expectations);
  expect(await scanner.scan(file, Buffer.from(declaration))).toBe(true);
});
it("keeps shape overflow blocked with bounded retained observations", async () => {
  const scanner = createSdkArtifactScanner(root, [], await fixture()); expect(await scanner.scan(file, Buffer.from((declaration+'\n').repeat(40)))).toBe(false);
  const audit = await scanner.audit(); expect(audit.bounded).toBe(false); expect(audit.observations).toHaveLength(32);
});

it("requires the authenticated public type export graph", async () => {
  const expected = await fixture();
  const scanner = createSdkArtifactScanner(root, [], { ...expected, zodTypeFiles: { ...expected.zodTypeFiles, "v4/classic/schemas.d.cts": "0".repeat(64) } });
  expect(await scanner.scan(file, Buffer.from(declaration))).toBe(false);
  expect((await scanner.audit()).publicSource).toBeNull();
});
it("rejects non-exported source factories and declaration constructors independently", async () => {
  const unknownFactory = createSdkArtifactScanner(root, [], await fixture(source.replace("z.string()", "z.syntheticUnknownFactory()")));
  expect(await unknownFactory.scan(file, Buffer.from(declaration))).toBe(false);
  const unknownType = createSdkArtifactScanner(root, [], await fixture());
  expect(await unknownType.scan(file, Buffer.from(declaration.replace("ZodString", "syntheticUnknownType")))).toBe(false);
});
it("does not apply typed syntax classification to API, stream, JavaScript or ZIP-shaped content", async () => {
  for (const untyped of ["api-state.json", "persisted-run.ndjson", "entry.js", "blob.zip"]) {
    const scanner = createSdkArtifactScanner(root, [], await fixture());
    expect(await scanner.scan(untyped, Buffer.from(declaration))).toBe(false);
  }
  expect(findSecretLeakMatch(declaration, [])).toBeTruthy();
});
it("keeps raw and encoded credential leaves protected during a synthetic scan roundtrip", async () => {
  const roots = diagnosticSecrets([JSON.stringify({ private: { kind: "identity", value: "synthetic-private-value-71983521" } })]).values;
  for (const value of ["identity", "synthetic-private-value-71983521", Buffer.from("synthetic-private-value-71983521").toString("base64"), encodeURIComponent("synthetic-private-value-71983521")]) {
    const scanner = createSdkArtifactScanner(root, roots, await fixture());
    const bytes = Buffer.from(declaration+'type SyntheticPrivateValue="'+value+'";');
    expect(await scanner.scan(file, bytes)).toBe(false);
  }
});
