import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { workflowJobBlocks } from "../application-node-policy.mjs";

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const load = name => readFileSync(path.join(directory, name), "utf8");
const workflow = load("merge-queue-checks.yml");
const jobs = Object.fromEntries(workflowJobBlocks(workflow));
const needs = job => [...job.matchAll(/^      - ([\w_]+)$/gm)].map(match => match[1]);

test("stage-1 queue checks remain self-contained until pr-trusted merge_group support is on master", () => {
  for (const trigger of ["merge_group", "workflow_call", "workflow_dispatch"]) assert.ok(workflow.includes(`  ${trigger}: null`));
  const permissions = "permissions:\n  contents: read\n  actions: read\n";
  assert.ok(workflow.includes(permissions));
  assert.doesNotMatch(workflow, /^ +permissions:|secrets:|environment:|id-token:/m);
  assert.deepEqual(needs(jobs.source), ["policy"]);
  assert.doesNotMatch(jobs.policy, /pnpm\/action-setup|setup-ci-dependencies|pnpm install/);
  assert.match(jobs.policy, /if: github.event_name == 'merge_group'[\s\S]*merge-queue-health.mjs --candidate-only/);
  for (const [name, suite] of [["verify", "source"], ["e2e", "e2e_shards"]]) {
    const job = jobs[name];
    assert.ok(job.includes(`    name: ci / ${name}\n`));
    assert.ok(job.includes("    if: ${{ always() }}\n"));
    assert.deepEqual(needs(job), [suite, "master_health"]);
    const code = job.split("<<'NODE'\n")[1].split("\n          NODE")[0].replace(/^          /gm, "");
    const run = (event, result, master) => spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, GITHUB_EVENT_NAME: event, SUITE_RESULT: result, MASTER_RESULT: master }, encoding: "utf8",
    }).status;
    assert.equal(run("merge_group", "success", "success"), 0);
    assert.notEqual(run("merge_group", "failure", "success"), 0);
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
  const maintenance = load("merge-queue-maintenance.yml");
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
  const qualification = load("ci-release-qualification.yml");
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
