import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { workflowJobBlocks } from "../application-node-policy.mjs";

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const load = name => readFileSync(path.join(directory, name), "utf8");
// Soatrix retires the merge-queue maintenance and release parity workflows too.
const loadRetired = name => readFileSync(path.join(directory, "..", "retired-workflows", name), "utf8");
// Soatrix retires the upstream merge queue: the snapshot is kept for contract
// tests and future reconciliation (see .github/retired-workflows/README.md).
const workflow = readFileSync(path.join(directory, "..", "retired-workflows", "merge-queue-checks.yml"), "utf8");

function assertValidQueueCallerWorkflow(source) {
  assert.match(source, /^on:\n  merge_group: null\n$/m);
  assert.ok(source.includes("permissions:\n  actions: read\n  contents: read\n  pull-requests: read\n"));
  assert.doesNotMatch(source, /^ +permissions:|secrets:|environment:|id-token:|workflow_dispatch:|workflow_call:/m);
  const parsedJobs = Object.fromEntries(workflowJobBlocks(source));
  assert.deepEqual(Object.keys(parsedJobs), ["ci"]);
  const activeJobLines = parsedJobs.ci
    .split("\n")
    .filter(line => line.trim() !== "" && !/^\s*#/.test(line));
  assert.deepEqual(activeJobLines, [
    "    uses: paperclipai/paperclip/.github/workflows/pr-trusted.yml@master",
  ]);
}

test("merge-queue-checks delegates ci to protected pr-trusted.yml@master without job overrides", () => {
  assertValidQueueCallerWorkflow(workflow);
  for (const override of [
    "    if: false\n",
    "    continue-on-error: true\n",
    "    with:\n      profile: true\n",
    "    secrets: inherit\n",
    "    permissions:\n      contents: write\n",
  ]) {
    assert.throws(
      () => assertValidQueueCallerWorkflow(`${workflow}${override}`),
      /AssertionError/,
      `must reject job override: ${override.trim()}`,
    );
  }
});

test("pr-trusted isolates parallel speculative merge groups and guards PR/queue diff steps by event", () => {
  const trusted = load("pr-trusted.yml");
  const concurrencyExpr = trusted.match(/^concurrency:\n  group: \$\{\{ (.+) \}\}$/m)?.[1];
  assert.ok(concurrencyExpr, "pr-trusted concurrency expression must be defined");
  const evalGroup = (github) => vm.runInNewContext(concurrencyExpr, {
    github,
    format: (template, ...args) => template.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])),
  });
  const refA = "refs/heads/gh-readonly-queue/master/pr-101-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const refB = "refs/heads/gh-readonly-queue/master/pr-102-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  assert.notEqual(
    evalGroup({ event_name: "merge_group", ref: refA, event: {} }),
    evalGroup({ event_name: "merge_group", ref: refB, event: {} }),
    "speculative merge groups must not share a cancel-in-progress concurrency group",
  );
  assert.equal(
    evalGroup({ event_name: "pull_request", ref: "refs/pull/42/merge", event: { pull_request: { number: 42 } } }),
    "pr-42",
  );

  const trustedJobs = Object.fromEntries(workflowJobBlocks(trusted));
  assert.match(trustedJobs.policy, /name: Block untrusted lockfile edits\n        id: lockfile_writer\n        if: github\.event_name == 'pull_request'/);
  assert.match(trustedJobs.policy, /if: github\.event_name == 'merge_group'[\s\S]*git archive origin\/master scripts \.github\/scripts[\s\S]*merge-queue-health\.mjs" --verify-master-anchor/);
  assert.match(trustedJobs.policy, /name: Validate migration ordering against target branch\n        if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/);
  assert.match(trustedJobs.policy, /name: Verify release package bootstrap for changed manifests\n        if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/);
  assert.match(trustedJobs.typecheck_release_registry, /typecheck-incremental-v1-.*github\.event\.merge_group\.base_sha/);
  assert.ok(trustedJobs.verify.includes("    name: verify\n"));
  assert.ok(trustedJobs.e2e.includes("    name: e2e\n"));
});

test("queue maintenance executes only protected master code with separate status-write permission", () => {
  const maintenance = loadRetired("merge-queue-maintenance.yml");
  assert.match(maintenance, /actions: write/);
  assert.match(maintenance, /checks: write/);
  assert.match(maintenance, /types: \[requested, completed\]/);
  assert.match(maintenance, /delete: null/);
  assert.doesNotMatch(maintenance, /pull_request_target|workflow_run.head_sha|secrets:|id-token:|environment:/);
  for (const job of workflowJobBlocks(maintenance).map(([, body]) => body)) {
    assert.match(job, /github.repository_id == '1170821064'/);
    assert.match(job, /ref: refs\/heads\/master\n          persist-credentials: false/);
    assert.match(job, /node-version-file: .nvmrc/);
  }
});

test("release parity qualification validates candidate runtime, routing, planning, and merge-queue contracts on hosted runners", () => {
  const qualification = loadRetired("ci-release-qualification.yml");
  assert.ok(qualification.includes("permissions:\n  contents: read\n  actions: read\n"));
  assert.doesNotMatch(qualification, /secrets:|environment:|id-token:|runs-on\/fleet=/);
  assert.ok(qualification.includes("      - .github/workflows/merge-queue-checks.yml"));
  assert.ok(qualification.includes("      - .github/workflows/ci-routing.yml"));
  const qualJobs = Object.fromEntries(workflowJobBlocks(qualification));
  assert.match(qualJobs.qualification, /^    runs-on: ubuntu-latest$/m);
  assert.match(qualJobs.qualification, /persist-credentials: false/);
  assert.match(qualJobs.qualification, /node-version-file: \.nvmrc/);
  assert.match(qualJobs.qualification, /node scripts\/check-node-version-policy\.mjs/);
  assert.match(qualJobs.qualification, /scripts\/__tests__\/merge-queue-checks-workflow\.test\.mjs/);
  assert.match(qualJobs.qualification, /\.github\/scripts\/tests\/ci-routing\.test\.mjs/);
  assert.match(qualJobs.qualification, /\.github\/scripts\/tests\/ci-plan\.test\.mjs/);
});
