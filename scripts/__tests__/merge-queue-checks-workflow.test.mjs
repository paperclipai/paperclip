import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { workflowJobBlocks } from "../application-node-policy.mjs";

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const load = name => readFileSync(path.join(directory, name), "utf8");
const workflow = load("merge-queue-checks.yml");
const jobs = Object.fromEntries(workflowJobBlocks(workflow));
const needs = job => [...job.matchAll(/^      - ([\w_]+)$/gm)].map(match => match[1]);

test("queue checks run full exact-source verification and all E2E shards without retrying", () => {
  for (const trigger of ["merge_group", "workflow_call", "workflow_dispatch"]) assert.ok(workflow.includes(`  ${trigger}: null`));
  assert.match(workflow, /env:\n  PAPERCLIP_VITEST_RETRY: "0"\n  PAPERCLIP_CI_FULL: "1"/);
  assert.deepEqual(needs(jobs.source), ["policy"]);
  assert.match(jobs.source, /uses: \.\/\.github\/workflows\/release-verify\.yml\n    with:\n      ref: \$\{\{ github.sha \}\}\n      runner_chaos_evals: false/);
  assert.match(load("release-verify.yml"), /env:\n  PAPERCLIP_VITEST_RETRY: "0"\n  PAPERCLIP_CI_FULL: "1"/);
  const shards = jobs.e2e_shards;
  assert.doesNotMatch(shards, /^    if:|CI_PLAN/m);
  assert.deepEqual(needs(shards), ["policy"]);
  assert.deepEqual([...shards.matchAll(/- shard_index: (\d+)\n            shard_count: (\d+)/g)].map(match => match.slice(1)),
    Array.from({ length: 16 }, (_, index) => [String(index), "16"]));
  assert.match(shards, /e2e-shard\.mjs --shard-index/);
  assert.match(shards, /pnpm run test:e2e/);
  assert.match(shards, /PAPERCLIP_E2E_SKIP_LLM: "true"/);
});

test("queue policy has no dependency install and checks candidate freshness before fan-out", () => {
  assert.doesNotMatch(jobs.policy, /pnpm\/action-setup|setup-ci-dependencies|pnpm install/);
  assert.match(jobs.policy, /node scripts\/check-node-version-policy.mjs/);
  assert.match(jobs.policy, /if: github.event_name == 'merge_group'[\s\S]*merge-queue-health.mjs --candidate-only/);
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

test("only read-only GitHub-hosted jobs execute candidate code", () => {
  const permissions = "permissions:\n  contents: read\n  actions: read\n";
  assert.ok(workflow.includes(permissions));
  assert.doesNotMatch(workflow, /^ +permissions:|secrets:|environment:|id-token:/m);
  for (const job of Object.values(jobs)) {
    if (!/^    uses:/m.test(job)) assert.match(job, /^    runs-on: ubuntu-latest$/m);
    const checkouts = job.match(/uses: actions\/checkout@[^\n]+\n(?:[^\n]+\n)*?          persist-credentials: false/g) ?? [];
    assert.equal(checkouts.length, [...job.matchAll(/uses: actions\/checkout@/g)].length);
  }
  const qualification = load("ci-release-qualification.yml");
  assert.ok(qualification.includes(permissions));
  assert.match(qualification, /jobs:\n  qualification:\n    uses: \.\/\.github\/workflows\/merge-queue-checks\.yml/);
  assert.ok(qualification.includes("      - .github/workflows/merge-queue-checks.yml"));
});

test("master health is checked after all candidate suites using protected base code", () => {
  const job = jobs.master_health;
  assert.deepEqual(needs(job), ["source", "e2e_shards"]);
  assert.match(job, /^    if: github.event_name == 'merge_group'$/m);
  assert.match(job, /ref: \$\{\{ github.event.merge_group.base_sha \}\}/);
  assert.match(job, /GITHUB_TOKEN: \$\{\{ github.token \}\}\n        run: node scripts\/ci\/merge-queue-health.mjs/);
});

test("required check names preserve the PR contract and reject every unsuccessful prerequisite", () => {
  const trusted = Object.fromEntries(workflowJobBlocks(load("pr-trusted.yml")));
  for (const [name, suite] of [["verify", "source"], ["e2e", "e2e_shards"]]) {
    assert.ok(trusted[name].includes(`    name: ${name}\n`));
    const job = jobs[name];
    assert.ok(job.includes(`    name: ci / ${name}\n`));
    assert.ok(job.includes("    if: ${{ always() }}\n"));
    assert.deepEqual(needs(job), [suite, "master_health"]);
    assert.ok(job.includes(`SUITE_RESULT: \${{ needs.${suite}.result }}`));
    assert.ok(job.includes("MASTER_RESULT: ${{ needs.master_health.result }}"));
    const code = job.split("<<'NODE'\n")[1].split("\n          NODE")[0].replace(/^          /gm, "");
    const run = (event, result, master) => spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, GITHUB_EVENT_NAME: event, SUITE_RESULT: result, MASTER_RESULT: master }, encoding: "utf8",
    }).status;
    assert.equal(run("merge_group", "success", "success"), 0);
    for (const event of ["pull_request", "workflow_dispatch"]) assert.equal(run(event, "success", "skipped"), 0);
    for (const result of ["failure", "cancelled", "skipped", "timed_out", ""]) {
      assert.notEqual(run("merge_group", result, "success"), 0);
      assert.notEqual(run("merge_group", "success", result), 0);
    }
    assert.notEqual(run("push", "success", "skipped"), 0);
    assert.notEqual(run("pull_request", "success", "failure"), 0);
  }
});
