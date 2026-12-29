import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { applicationNodePolicy, applicationNodeWorkflows } from "./application-node-policy.mjs";

const version = "24.24.0";
const workflow = options => `jobs:\n  tests:\n    steps:\n      - uses: actions/checkout@fixture\n      - uses: actions/setup-node@fixture\n        with:\n${Object.entries(options).map(([key, value]) => `          ${key}: ${value}`).join("\n")}\n`;
const fixture = () => ({ version, dockerfile: `FROM node:${version}-trixie-slim@sha256:${"a".repeat(64)} AS base`,
  workflows: { ".github/workflows/pr-trusted.yml": workflow({ "node-version-file": ".nvmrc" }) } });

test("the Node policy runs before dependencies are installed", () => {
  const root = new URL("../", import.meta.url);
  const directory = mkdtempSync(path.join(tmpdir(), "paperclip-node-policy-"));
  try {
    const checker = readFileSync(new URL("scripts/check-node-version-policy.mjs", root), "utf8");
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\0");
    const files = new Set([
      ...tracked.filter(file => path.basename(file) === "package.json" || path.basename(file).startsWith("Dockerfile")
        || /^\.github\/workflows\/.+\.ya?ml$/.test(file)),
      ...[...checker.matchAll(/^\s*\["([^"]+)",/gm)].map(match => match[1]),
      "scripts/check-node-version-policy.mjs", "scripts/application-node-policy.mjs", "scripts/node-image-policy.mjs",
      "scripts/__tests__/merge-queue-checks-workflow.test.mjs",
    ]);
    for (const file of files) {
      const target = path.join(directory, file);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(new URL(file, root), target);
    }
    const result = spawnSync(process.execPath, ["scripts/check-node-version-policy.mjs"], {
      cwd: directory, env: { ...process.env, NODE_PATH: "" }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Node version policy check passed/);
    const workflowTests = spawnSync(process.execPath, ["--test", "scripts/__tests__/merge-queue-checks-workflow.test.mjs"], {
      cwd: directory, env: { ...process.env, NODE_PATH: "" }, encoding: "utf8",
    });
    assert.equal(workflowTests.status, 0, workflowTests.stdout + workflowTests.stderr);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("application CI and Docker consume the exact reviewed Node release", () => {
  assert.deepEqual(applicationNodePolicy(fixture()), []);
  const read = file => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  assert.deepEqual(applicationNodePolicy({ version: read(".nvmrc").trim(), dockerfile: read("Dockerfile"),
    workflows: Object.fromEntries(applicationNodeWorkflows.map(file => [file, read(file)])) }), []);
});

test("floating, unsupported and mismatched Node versions fail closed", () => {
  for (const pin of ["24", "24.24", ">=24.11.0", "25.1.0", "24.10.0", "24.024.0", "24.24.0\n25"]) {
    assert.ok(applicationNodePolicy({ ...fixture(), version: pin }).length > 0, pin);
  }
  for (const base of ["node:24-trixie-slim", "node:24.24.0-trixie-slim", `node:24.22.3-trixie-slim@sha256:${"b".repeat(64)}`]) {
    assert.ok(applicationNodePolicy({ ...fixture(), dockerfile: `FROM ${base} AS base` }).length > 0, base);
  }
});

test("a cached-major setup or an override cannot silently replace the pin", () => {
  for (const options of [{ "node-version": 24 }, { "node-version": version },
    { "node-version-file": ".nvmrc", "node-version": 24 }, { "node-version-file": "package.json" }]) {
    assert.ok(applicationNodePolicy({ ...fixture(), workflows: { fixture: workflow(options) } }).length > 0);
  }
});

test("only the separate Runner producer retains its artifact toolchain", () => {
  const source = workflow({ "node-version": "24.21.0" }).replace("  tests:", "  runner_binaries:");
  assert.deepEqual(applicationNodePolicy({ ...fixture(), workflows: {
    ".github/workflows/release-verify.yml": source,
  } }), []);
  assert.ok(applicationNodePolicy({ ...fixture(), workflows: { other: source } }).length > 0);
});

test("pin readers require a checkout and valid workflow syntax", () => {
  const source = workflow({ "node-version-file": ".nvmrc" }).replace("      - uses: actions/checkout@fixture\n", "");
  assert.ok(applicationNodePolicy({ ...fixture(), workflows: { fixture: source } }).length > 0);
  assert.ok(applicationNodePolicy({ ...fixture(), workflows: { fixture: "jobs: [" } }).length > 0);
});

test("aliases, flow steps and ambiguous version fields cannot bypass the bootstrap policy", () => {
  const valid = workflow({ "node-version-file": ".nvmrc" });
  for (const source of [
    valid.replace("        with:", "        env:"),
    valid.replace("      - uses: actions/setup-node@fixture", "      - &node\n        uses: actions/setup-node@fixture"),
    valid.replace("      - uses: actions/setup-node@fixture", "      - { uses: actions/setup-node@fixture }"),
    valid.replace("          node-version-file: .nvmrc", '          node-version-file: .nvmrc\n          "node-version": 24'),
    valid.replace("          node-version-file: .nvmrc", "          node-version-file: .nvmrc\n          node-version-file: other"),
  ]) assert.ok(applicationNodePolicy({ ...fixture(), workflows: { fixture: source } }).length > 0);
});

test("sandbox-provider Dependabot config keeps compatible @types/node ranges intact", () => {
  const source = readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8");
  const withoutComments = source.replace(/^\s*#.*$/gm, "");
  const entries = withoutComments.split(/^(?=\s*-\s+package-ecosystem:)/m);
  const sandboxEntry = entries.find((entry) =>
    /^\s+directory:\s*["']?\/scripts\/typecheck-sandbox-providers["']?\s*$/m.test(entry),
  );
  assert.ok(sandboxEntry, "expected Dependabot entry for /scripts/typecheck-sandbox-providers");
  assert.match(
    sandboxEntry,
    /^\s+versioning-strategy:\s*["']?increase-if-necessary["']?\s*$/m,
    "expected /scripts/typecheck-sandbox-providers to set versioning-strategy: increase-if-necessary",
  );
});

test("root npm Dependabot config ignores pinned @github/copilot-* packages", () => {
  const source = readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8");
  const normalized = source.split(/\r?\n/).filter((line) => !/^\s*(?:#.*)?$/.test(line)).join("\n");
  const entries = normalized.split(/^(?=\s*-\s+package-ecosystem:)/m);
  const rootNpmEntry = entries.find((entry) =>
    /^\s*-\s+package-ecosystem:\s*["']?npm["']?\s*$/m.test(entry)
    && /^\s+directory:\s*["']?\/["']?\s*$/m.test(entry),
  );
  assert.ok(rootNpmEntry, "expected root npm Dependabot entry");
  const ignoreMatch = rootNpmEntry.match(/^ {4}ignore:\s*\n((?: {6,}.*(?:\n|$))+)/m);
  assert.ok(ignoreMatch, "expected root npm Dependabot entry to define ignore rules");
  const ignoreItems = ignoreMatch[1].split(/^(?= {6}-\s+dependency-name:)/m);
  const copilotIgnore = ignoreItems.find((item) =>
    /^ {6}-\s+dependency-name:\s*["']?@github\/copilot-\*["']?\s*$/m.test(item),
  );
  assert.ok(copilotIgnore, "expected root npm Dependabot entry to ignore @github/copilot-*");
  assert.doesNotMatch(copilotIgnore, /^\s+(?:update-types|versions):/m);
});
