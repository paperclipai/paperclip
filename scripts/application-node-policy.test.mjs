import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import YAML from "yaml";
import { applicationNodePolicy, applicationNodeWorkflows } from "./application-node-policy.mjs";

const version = "24.24.0";
const workflow = options => YAML.stringify({ jobs: { tests: { steps: [
  { uses: "actions/checkout@fixture" }, { uses: "actions/setup-node@fixture", with: options },
] } } });
const fixture = () => ({ version, dockerfile: `FROM node:${version}-trixie-slim@sha256:${"a".repeat(64)} AS base`,
  workflows: { ".github/workflows/pr-trusted.yml": workflow({ "node-version-file": ".nvmrc" }) } });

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
  const source = YAML.parse(workflow({ "node-version": "24.21.0" }));
  source.jobs.runner_binaries = source.jobs.tests;
  delete source.jobs.tests;
  assert.deepEqual(applicationNodePolicy({ ...fixture(), workflows: {
    ".github/workflows/release-verify.yml": YAML.stringify(source),
  } }), []);
  assert.ok(applicationNodePolicy({ ...fixture(), workflows: { other: YAML.stringify(source) } }).length > 0);
});

test("pin readers require a checkout and valid workflow syntax", () => {
  const source = YAML.parse(workflow({ "node-version-file": ".nvmrc" }));
  source.jobs.tests.steps.shift();
  assert.ok(applicationNodePolicy({ ...fixture(), workflows: { fixture: YAML.stringify(source) } }).length > 0);
  assert.ok(applicationNodePolicy({ ...fixture(), workflows: { fixture: "jobs: [" } }).length > 0);
});
