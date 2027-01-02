import { CHAT_OPENCODE_MODEL } from "./chat-runtime-profile.js";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { assertChatCatalogFingerprintLane, chatCatalogCaseFingerprint, chatCatalogSpawnedSourceEntries, fingerprintChatDependencyClosure, normalizedChatCatalogExecution } from "./chat-catalog-fingerprint.js";
import { findChatCatalogCase, loadChatCatalogImplementation, type ChatCatalogDescriptor } from "./chat-catalog-registry.js";
const directories: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "chat-fingerprint-")); directories.push(root);
  const write = (file: string, body: string) => writeFileSync(path.join(root, file), body);
  write("shared.ts", 'export { value } from "./transitive.js";');
  write("selected.ts", 'import { value } from "./shared.js"; export const result = value;');
  write("transitive.ts", "export const value = 1;");
  write("unselected.ts", 'throw new Error("Unselected module must never execute");');
  return { root, write, fingerprint: () => fingerprintChatDependencyClosure({ root, entries: ["selected.ts"], selected: { id: "selected", query: "Exact request" } }).digest };
}
it("invalidates shared, selected and transitive dependencies while ignoring an unloaded domain", () => {
  for (const target of ["shared.ts", "selected.ts", "transitive.ts"]) {
    const f = fixture(); const before = f.fingerprint();
    f.write("unselected.ts", "export const changed = true;"); expect(f.fingerprint()).toBe(before);
    f.write(target, "export const changed = true;"); expect(f.fingerprint()).not.toBe(before);
  }
});
it("binds the file behind an import with a bundler query, and still rejects a missing file", () => {
  const f = fixture(); f.write("tokens.css", ":root { --speed: 1s; }");
  f.write("selected.ts", 'import tokens from "./tokens.css?raw"; export const result = tokens;');
  const before = f.fingerprint();
  f.write("tokens.css", ":root { --speed: 2s; }"); expect(f.fingerprint()).not.toBe(before);
  f.write("selected.ts", 'import tokens from "./absent.css?raw"; export const result = tokens;');
  expect(f.fingerprint).toThrow("Unresolved fingerprint dependency: ./absent.css?raw");
});
it("binds actual spawned supervisor, entry and sandbox bytes even when launch refers to them only by path", () => {
  expect(chatCatalogSpawnedSourceEntries).toEqual(["tests/runner-e2e/server.ts", "tests/runner-e2e/server-entry.ts", "tests/runner-e2e/agent-filesystem-sandbox.py"]);
  for (const changed of chatCatalogSpawnedSourceEntries) {
    const f = fixture(); mkdirSync(path.join(f.root, "tests/runner-e2e"), { recursive: true });
    for (const file of chatCatalogSpawnedSourceEntries) f.write(file, "export const behavior = 'original';");
    const fingerprint = () => fingerprintChatDependencyClosure({ root: f.root, entries: ["selected.ts", ...chatCatalogSpawnedSourceEntries], selected: {} });
    const before = fingerprint();
    expect(before.sources.map(row => row.file)).toEqual(expect.arrayContaining([...chatCatalogSpawnedSourceEntries]));
    f.write(changed, "export const behavior = 'changed executable';"); expect(fingerprint().digest).not.toBe(before.digest);
  }
});
it("conservatively binds unknown dynamic imports", () => {
  const f = fixture(); f.write("selected.ts", "export const load = (name: string) => import(name);");
  const before = f.fingerprint(); f.write("unselected.ts", "export const changed = true;");
  expect(f.fingerprint()).not.toBe(before);
});
it("executes only the selected domain and rejects metadata drift", async () => {
  const f = fixture();
  const descriptor: ChatCatalogDescriptor = { scenarioId: "selected", modulePath: "./chat-catalog-domains/selected.js", exportName: "cases",
    sourceFiles: ["selected.ts"], oracleVersion: "v1", expectedRunCount: 1, turnTimeoutMs: 100, attemptTimeoutMs: 1000 };
  f.write("selected.mjs", `globalThis.__selectedChatLoads = (globalThis.__selectedChatLoads ?? 0) + 1; export const cases = [{...${JSON.stringify(descriptor)}, setup(){}, observe(){}, grade(){}, verifyResult(){}}];`);
  f.write("unselected.mjs", 'throw new Error("Unselected domain executed");');
  const requested: string[] = [];
  const loaded = await loadChatCatalogImplementation(descriptor, async specifier => {
    requested.push(specifier);
    return import(pathToFileURL(path.join(f.root, "selected.mjs")).href);
  });
  expect(loaded.scenarioId).toBe("selected"); expect(requested).toHaveLength(1);
  expect(requested[0]).toContain("/chat-catalog-domains/selected.js");
  await expect(loadChatCatalogImplementation({ ...descriptor, expectedRunCount: 2 }, async () => ({ cases: [loaded] }))).rejects.toThrow("Runtime descriptor drift");
});

it("refuses formerly inactive launch targets and source drift falls back conservatively", () => {
  const lane = { suiteId: "chat-features", flow: "agent_chat", environment: "local" };
  expect(assertChatCatalogFingerprintLane(lane, {}, [])).toMatchObject({ installedLane: false });
  for (const changed of [{ ...lane, environment: "daytona" }, { ...lane, flow: "github_review_journey" }])
    expect(() => assertChatCatalogFingerprintLane(changed, {}, [])).toThrow();
  expect(() => assertChatCatalogFingerprintLane(lane, { PAPERCLIP_RUNNER_E2E_INSTALLED_CLI: "/candidate" }, [])).toThrow();
  expect(() => assertChatCatalogFingerprintLane(lane, {}, ["--target-config"])).toThrow();
  const f = fixture(); f.write("selected.ts", "export const load=(name:string)=>import(name);");
  const before = fingerprintChatDependencyClosure({ root: f.root, entries: ["selected.ts"], selected: lane,
    reviewedDynamicResolutions: { "selected.ts": { sourceSha256: "outdated", resolution: "reviewed-inactive", dependencies: [] } } });
  expect(before.unknownDynamicImports).toEqual(["selected.ts"]);
  f.write("unselected.ts", "export const changed=true;");
  expect(fingerprintChatDependencyClosure({ root: f.root, entries: ["selected.ts"], selected: lane }).digest).not.toBe(before.digest);
});

it("binds selected and spawned code, conservatively closing unresolved CLI and production loaders", () => {
  const descriptor = findChatCatalogCase("projects.create-project")!;
  const result = chatCatalogCaseFingerprint(descriptor, { suiteId: "chat-features", flow: "agent_chat", environment: "local" });
  const files = result.sources.map(source => source.file);
  expect(files).toContain("tests/runner-e2e/chat-catalog-domains/internal-projects.ts");
  expect(files).toContain("tests/runner-e2e/chat-catalog-domains/internal-support.ts");
  expect(files).toContain("packages/adapter-utils/src/workspace-snapshot-thread-worker.ts");
  expect(files).toEqual(expect.arrayContaining([...chatCatalogSpawnedSourceEntries, "tests/runner-e2e/chat-catalog-domains/internal-goals.ts"]));
  expect(files).toContain("tests/runner-e2e/chat-catalog-domains/identity-auth.ts");
  expect(result.unknownDynamicImports).toEqual(expect.arrayContaining(["cli/src/commands/run.ts", "server/src/adapters/plugin-loader.ts"]));
});
it("fails closed when preserved prerequisites or a rejected query lack their independent verifier", async () => {
  const base: ChatCatalogDescriptor = { scenarioId: "selected", modulePath: "./chat-catalog-domains/selected.js", exportName: "cases",
    sourceFiles: ["selected.ts"], oracleVersion: "v1", expectedRunCount: 1, turnTimeoutMs: 100, attemptTimeoutMs: 1000 };
  const callbacks = { setup() {}, observe() {}, grade() {}, verifyResult() {} };
  const setup = { ...base, setupPolicy: { funding: "preserve-scenario" as const, invariantCheckIds: ["saved-budget"] } };
  await expect(loadChatCatalogImplementation(setup, async () => ({ cases: [{ ...setup, ...callbacks }] }))).rejects.toThrow("independent prerequisite assertions");
  const rejected = { ...base, queryOutcome: "rejected" as const };
  await expect(loadChatCatalogImplementation(rejected, async () => ({ cases: [{ ...rejected, ...callbacks }] }))).rejects.toThrow("independent rejection evidence");
});

it("replays the retained public name-only identity after raw selected inputs have been removed", () => {
  const descriptor = findChatCatalogCase("projects.create-project")!;
  const execution = { executionId: "offline-selected", suiteId: "chat-features", flow: "agent_chat", environment: "local" };
  const names = { credentialNames: ["OPENAI_API_KEY"], referenceNames: [], externalRequirements: [] };
  const before = chatCatalogCaseFingerprint(descriptor, execution, names).digest;
  vi.stubEnv("PAPERCLIP_CHAT_PRIVATE_INPUTS", "/removed/owned-secret-file.json");
  expect(chatCatalogCaseFingerprint(descriptor, execution, names).digest).toBe(before);
  expect(() => chatCatalogCaseFingerprint(descriptor, execution)).toThrow();
});

it("binds extensionless TSX components and directory TSX entries", () => {
  const f = fixture(); mkdirSync(path.join(f.root, "nested"));
  f.write("selected.ts", 'export { value } from "./Component";');
  f.write("Component.tsx", 'export { value } from "./nested";');
  f.write("nested/index.tsx", 'export const value = "actual component";');
  const before = f.fingerprint();
  f.write("nested/index.tsx", 'export const value = "changed component";');
  expect(f.fingerprint()).not.toBe(before);
  expect(fingerprintChatDependencyClosure({ root: f.root, entries: ["selected.ts"], selected: {} }).sources.map(row => row.file))
    .toEqual(expect.arrayContaining(["Component.tsx", "nested/index.tsx"]));
});
it("rejects a missing extensionless component instead of binding an unrelated TSX file", () => {
  const f = fixture();
  f.write("selected.ts", 'export { value } from "./MissingComponent";');
  f.write("OtherComponent.tsx", 'export const value = "unrelated";');
  expect(f.fingerprint).toThrow("Unresolved fingerprint dependency: ./MissingComponent");
});

it("keeps the reviewed adapter in the normalized execution an installed OpenCode case is admitted from", async () => {
  const { runnerMatrix } = await import("./catalog.js");
  const execution = runnerMatrix.find(row => row.id === "chat-features.runner-opencode.local.instance-operations.update-instance");
  expect(execution).toBeDefined();
  const normalized = normalizedChatCatalogExecution(execution!);
  expect(normalized.profile.adapterType).toBe("paperclip_runner");
  expect(assertChatCatalogFingerprintLane({ ...normalized, scenarioId: "instance-operations.update-instance", installedSource: "published-global-npm" }, {}, []).installedLane).toBe(true);
});
it("admits installed OpenCode only for its exact reviewed model, case and source-local lane", () => {
  const lane = { suiteId: "chat-features", flow: "agent_chat", environment: "local", scenarioId: "instance-operations.update-instance", installedSource: "published-global-npm",
    profile: { id: "runner-opencode", provider: "opencode", model: CHAT_OPENCODE_MODEL, adapterType: "paperclip_runner", credential: "OPENROUTER_API_KEY" } };
  expect(assertChatCatalogFingerprintLane(lane, {}, []).installedLane).toBe(true);
  expect(() => assertChatCatalogFingerprintLane({ ...lane, profile: { ...lane.profile, provider: "codex" } }, {}, [])).toThrow();
  expect(() => assertChatCatalogFingerprintLane({ ...lane, scenarioId: "tasks.create-backlog" }, { PAPERCLIP_RUNNER_E2E_INSTALLED_CLI: "/candidate" }, [])).toThrow();
});

it("ignores nearby JSX compiler settings when binding executable imports", () => {
  const f = fixture();
  f.write("selected.ts", 'export { value } from "./View.js";');
  f.write("View.tsx", 'export const value = <div />;');
  f.write("tsconfig.json", JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "alternate-ui" } }));
  const result = fingerprintChatDependencyClosure({ root: f.root, entries: ["selected.ts"], selected: {} });
  expect(result.sources.map(source => source.file)).toEqual(["selected.ts", "View.tsx"]);
});

it("keeps JS parsing for typed MTS dependencies and recovers after a failed batch", () => {
  const f = fixture();
  f.write("selected.ts", 'export { value } from "./typed.mts";');
  f.write("typed.mts", "export const value: number = 1;");
  expect(f.fingerprint).toThrow();
  f.write("typed.mts", "export const value = 1;");
  const first = f.fingerprint();
  f.write("typed.mts", "export const value = 2;");
  expect(f.fingerprint()).not.toBe(first);
});

it("preserves depth-first reviewed resolution order across batched discovery", async () => {
  const { createHash } = await import("node:crypto");
  const f = fixture();
  const body = "export const load = (name: string) => import(name);";
  for (const name of ["first.ts", "second.ts", "nested.ts"]) f.write(name, body);
  f.write("selected.ts", 'export { load as first } from "./first.js"; export { load as second } from "./second.js";');
  const sourceSha256 = createHash("sha256").update(body).digest("hex");
  const result = fingerprintChatDependencyClosure({ root: f.root, entries: ["selected.ts"], selected: {},
    reviewedDynamicResolutions: {
      "first.ts": { sourceSha256, resolution: "first", dependencies: ["nested.ts"] },
      "nested.ts": { sourceSha256, resolution: "nested", dependencies: [] },
      "second.ts": { sourceSha256, resolution: "second", dependencies: [] },
    } });
  expect(result.resolvedDynamicImports.map(row => row.resolution)).toEqual(["first", "nested", "second"]);
  expect(result.unknownDynamicImports).toEqual([]);
});
