import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkoutSources, fingerprintContracts, packContractDigest } from "./contract-fingerprints.mjs";

const root = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const diskSources = checkoutSources(root);
const readCache = new Map();
const listCache = new Map();
const sources = {
  read: p => {
    if (!readCache.has(p)) readCache.set(p, diskSources.read(p));
    return readCache.get(p);
  },
  list: dir => {
    if (!listCache.has(dir)) listCache.set(dir, diskSources.list(dir));
    return listCache.get(dir);
  },
};
const R = "packages/paperclip-runner";
const RUST = `${R}/runner/crates/runner-core/src`;
const baseline = packContractDigest(root, sources);

/** Digest of the checkout with one file's text rewritten in memory. */
function digestWith(path, edit) {
  const original = sources.read(path);
  assert.ok(original, `${path} exists`);
  const edited = edit(original);
  assert.ok(edited !== original, `edit applies to ${path}`);
  return packContractDigest(root, { read: p => p === path ? edited : sources.read(p), list: sources.list });
}

test("the digest is a stable sha256 of the checkout", () => {
  assert.match(baseline, /^sha256:[a-f0-9]{64}$/);
  assert.equal(packContractDigest(root), baseline);
});

const SIDECAR_SCHEMA = `${R}/protocol/provider-schemas/acpx-sidecar.schema.json`;

test("incidental edits leave the digest unchanged", () => {
  const unchanged = [
    [SIDECAR_SCHEMA, s => s.replace(/"description": "/, "\"description\": \"Edited. ")],
    [SIDECAR_SCHEMA, s => s.replace(/\n {6}"/g, "\n        \"")],
    [`${R}/protocol/schemas/auth-credentials.schema.json`, s => s.replace(/"description": "/, "\"description\": \"Edited. ")],
    // TypeScript is generated from or enforced by the schemas; it is not read.
    [`${R}/src/cli/acpx-runtime-sidecar.ts`, s => s.replaceAll("parseOpenParams", "parseSessionOpenParams")],
    [`${RUST}/configured_environment.rs`, s => `// header\n${s.replace("const RESERVED", "/// doc\nconst RESERVED")}`],
    [`${RUST}/acpx_provider_checkpoint.rs`, s => s.replace("pub struct AcpxSuspensionCheckpoint {",
      "pub struct AcpxSuspensionCheckpoint {\n    #[serde(skip)]\n    pub cache: Option<String>,")],
    [`${RUST}/acpx_provider_checkpoint.rs`, s => `${s}\n#[cfg(test)]\nmod extra {\n    #[derive(Serialize)]\n    struct T { a: u8 }\n}\n`],
    // Rust type names never reach JSON; renaming a serde type keeps its shape.
    [`${RUST}/acpx_provider_checkpoint.rs`, s => s.replaceAll("AcpxSuspensionCheckpoint", "AcpxSavedSuspension")],
    // Renaming the Rust constant that carries an env key keeps the key itself.
    [`${RUST}/process_supervisor.rs`, s => s.replaceAll("VERIFIED_RUNTIME_EXECUTABLE_ENV", "RUNTIME_EXECUTABLE_HANDOFF_ENV")],
    // A file compiled only through `#[cfg(test)] #[path = ..] mod ..;`.
    [`${RUST}/tests/provider_api_validation.rs`, s => s.replaceAll("PRIVATE_FIELD", "PRIVATE_FIXTURE_FIELD")],
  ];
  for (const [path, edit] of unchanged) assert.equal(digestWith(path, edit), baseline, `${path} edit is incidental`);
});

test("contract edits change the digest", () => {
  const changed = [
    // A new session.open field, the change an older pack sidecar rejects.
    [SIDECAR_SCHEMA, s => s.replace("\"grokEffort\": true,", "\"grokEffort\": true,\n        \"newField\": true,")],
    // A property named `description` is a declaration, not an annotation.
    [`${R}/protocol/schemas/result.schema.json`, s => s.replace("\"description\": { \"type\": \"string\", \"minLength\": 1 }",
      "\"description\": { \"type\": \"string\", \"minLength\": 2 }")],
    // A nested runtime context field, which the pack's strict parser rejects.
    [`${R}/protocol/provider-schemas/runtime-context.schema.json`, s => s.replace("\"aggregateDigest\": { \"$ref\": \"#/$defs/sha256Hex\" }",
      "\"aggregateDigest\": { \"$ref\": \"#/$defs/sha256Hex\" },\n        \"newContextField\": true")],
    // The swarm route's credential facts: channel selection and the account comparison.
    [SIDECAR_SCHEMA, s => s.replace("\"swarmChannel\": { \"enum\": [\"provider_default\", \"stable\"] }",
      "\"swarmChannel\": { \"enum\": [\"provider_default\", \"stable\", \"daily\"] }")],
    [SIDECAR_SCHEMA, s => s.replace("\"accountSha256\": { \"type\": \"string\", \"pattern\": \"^[a-f0-9]{64}$\" }",
      "\"accountSha256\": { \"type\": \"string\", \"pattern\": \"^[a-f0-9]{40}$\" }")],
    // The Antigravity swarm turn's request field: an older pack reads the request elsewhere.
    [SIDECAR_SCHEMA, s => s.replace("\"swarmRequest\": { \"type\": \"string\", \"minLength\": 1, \"maxLength\": 16000 }",
      "\"swarmRequest\": { \"type\": \"string\", \"minLength\": 1, \"maxLength\": 8000 }")],
    [SIDECAR_SCHEMA, s => s.replace(/ {4}"toolResultImages": \{[\s\S]*?\n {4}\},\n/, "")],
    [SIDECAR_SCHEMA, s => s.replace("\"readOnly\": { \"type\": \"boolean\" }", "\"readOnly\": { \"type\": \"boolean\" },\n        \"newPolicyField\": { \"type\": \"boolean\" }")],
    [`${RUST}/configured_environment.rs`, s => s.replace("const RESERVED: &[&str] = &[", "const RESERVED: &[&str] = &[\"NEW_KEY\",")],
    [`${RUST}/acpx_provider_checkpoint.rs`, s => s.replace("pub struct AcpxSuspensionCheckpoint {",
      "pub struct AcpxSuspensionCheckpoint {\n    pub extra: Option<String>,")],
    [`${RUST}/acpx_sidecar_transport.rs`, s => s.replace(/keys\.push\("/, "keys.push(\"PAPERCLIP_NEW_SIDECAR_KEY\");\n        keys.push(\"")],
    // Field names serialize (here through rename_all = "camelCase").
    [`${RUST}/acpx_provider_checkpoint.rs`, s => s.replace("pub struct AcpxSuspensionCheckpoint {\n    schema: String,\n    run_id: String,",
      "pub struct AcpxSuspensionCheckpoint {\n    schema: String,\n    turn_run_id: String,")],
    // An env key passed through a constant: the verified executable handoff.
    [`${RUST}/process_supervisor.rs`, s => s.replace("\"PAPERCLIP_VERIFIED_RUNTIME_EXECUTABLE\"", "\"PAPERCLIP_RUNTIME_EXECUTABLE_PATH\"")],
  ];
  for (const [path, edit] of changed) assert.notEqual(digestWith(path, edit), baseline, `${path} edit changes a contract`);
});

test("variant names stay part of the shape even when they match a type name", () => {
  const path = `${RUST}/acpx_provider_checkpoint.rs`;
  const withEnum = original => `${original}\n#[derive(Serialize)]\nenum ProbeShape {\n    AcpxSuspensionCheckpoint(AcpxSuspensionCheckpoint),\n}\n`;
  const renamedVariant = original => `${original}\n#[derive(Serialize)]\nenum ProbeShape {\n    Checkpoint(AcpxSuspensionCheckpoint),\n}\n`;
  assert.notEqual(digestWith(path, withEnum), digestWith(path, renamedVariant));
});

test("a field that names a differently shaped type changes the digest", () => {
  const path = `${RUST}/acpx_provider_checkpoint.rs`;
  // AcpxProviderSessionIdentity, defined in another file, lets permissionMode be absent.
  assert.notEqual(digestWith(path, s => s.replace("    identity: PersistedAcpxProviderSessionIdentity,\n}",
    "    identity: AcpxProviderSessionIdentity,\n}")), baseline);
  // Renaming the referenced type keeps its shape and the digest.
  assert.equal(digestWith(path, s => s.replaceAll("PersistedAcpxProviderSessionIdentity", "SavedProviderSessionIdentity")), baseline);
  // A change inside the referenced type also reaches the field that names it.
  const nested = original => `${original}\n#[derive(Serialize)]\nstruct ProbeInner {\n    a: u8,\n}\n#[derive(Serialize)]\nstruct ProbeOuter {\n    inner: ProbeInner,\n}\n`;
  const fingerprints = edit => {
    const edited = edit(sources.read(path));
    return fingerprintContracts(p => p === path ? edited : sources.read(p), sources.list);
  };
  const before = fingerprints(nested), after = fingerprints(s => nested(s).replace("a: u8", "a: u16"));
  const outer = contracts => contracts.rust.value[0].find(shape => shape.includes("inner:"));
  assert.notEqual(outer(before), outer(after));
});

test("an env key handed to the sidecar in a key list is part of the contract", () => {
  const path = `${RUST}/acpx_sidecar_transport.rs`;
  assert.notEqual(digestWith(path, s => s.replace("\"PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT\",", "\"PAPERCLIP_ACPX_PACKAGE_ROOT\",")), baseline);
  // Lists outside compiled code are not contracts.
  assert.equal(digestWith(path, s => s.replace("\"LD_API_KEY\", \"DYLD_API_KEY\"", "\"LD_API_KEY\", \"DYLD_OTHER_KEY\"")), baseline);
});

test("moving Rust code to another file leaves the digest unchanged", () => {
  const from = `${RUST}/acpx_provider_checkpoint.rs`, to = `${RUST}/acpx_saved_suspension.rs`;
  const moved = packContractDigest(root, {
    read: p => p === from ? null : p === to ? sources.read(from) : sources.read(p),
    list: dir => sources.list(dir).map(p => p === from ? to : p),
  });
  assert.equal(moved, baseline);
});

test("a parser that reads another key changes the digest even when other code reads it", () => {
  const path = `${RUST}/acpx_provider_session.rs`;
  // provider_backend.rs already reads both `status` and `result`.
  assert.notEqual(digestWith(path, s => s.replace("|| !value.get(\"status\").is_some_and(Value::is_object)",
    "|| !value.get(\"result\").is_some_and(Value::is_object)")), baseline);
  // Renaming the function keeps its keys and the digest.
  assert.equal(digestWith(path, s => s.replaceAll("verify_open_response", "verify_session_open_response")), baseline);
});

test("the Runner's ACPX patch binds the pack for every ACPX harness; other patches do not", () => {
  const version = JSON.parse(sources.read(`${R}/package.json`)).dependencies.acpx;
  const runnerPatch = `patches/acpx@${version}.patch`;
  assert.notEqual(digestWith(runnerPatch, s => `${s}\n`), baseline);
  const others = sources.list("patches").filter(path => path.endsWith(".patch") && path !== runnerPatch);
  for (const path of others) assert.equal(digestWith(path, s => `${s}\n`), baseline, path);
  // A patch for another ACPX version (another package's pin) never binds the pack.
  const otherAcpx = "patches/acpx@0.0.0-other.patch";
  assert.equal(packContractDigest(root, {
    read: p => p === otherAcpx ? "--- a\n+++ b\n" : sources.read(p),
    list: dir => dir === "patches" ? [...sources.list(dir), otherAcpx] : sources.list(dir),
  }), baseline);
  // A build context without the Runner's patch fails instead of dropping the contract.
  assert.throws(() => packContractDigest(root, { read: p => p === runnerPatch ? null : sources.read(p),
    list: dir => sources.list(dir).filter(p => p !== runnerPatch) }), /Registered contract source is missing: acpx-patch/);
});

test("recursive serde types resolve", () => {
  const path = `${RUST}/acpx_provider_checkpoint.rs`;
  const recursive = name => original => `${original}\n#[derive(Serialize)]\nstruct ${name} {\n    children: Vec<${name}>,\n}\n`;
  assert.equal(digestWith(path, recursive("ProbeTree")), digestWith(path, recursive("ProbeNode")));
});

test("a build context without a registered source fails instead of producing another digest", () => {
  const empty = mkdtempSync(join(tmpdir(), "contract-fingerprints-"));
  try {
    assert.throws(() => packContractDigest(empty), /Registered contract (source|directory) is missing/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
