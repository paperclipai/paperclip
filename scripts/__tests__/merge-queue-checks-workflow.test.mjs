import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import YAML from "yaml";

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const load = name => YAML.parse(readFileSync(path.join(directory, name), "utf8"));
const workflow = load("merge-queue-checks.yml");

test("queue checks run full exact-source verification and all E2E shards without retrying", () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ["merge_group", "workflow_call", "workflow_dispatch"]);
  assert.deepEqual(workflow.env, { PAPERCLIP_VITEST_RETRY: "0", PAPERCLIP_CI_FULL: "1" });
  assert.deepEqual(workflow.jobs.source, { needs: ["policy"], uses: "./.github/workflows/release-verify.yml",
    with: { ref: "${{ github.sha }}", runner_chaos_evals: false } });
  assert.equal(load("release-verify.yml").env.PAPERCLIP_VITEST_RETRY, "0");
  assert.equal(load("release-verify.yml").env.PAPERCLIP_CI_FULL, "1");
  const shards = workflow.jobs.e2e_shards;
  assert.equal(shards.if, undefined);
  assert.deepEqual(shards.needs, ["policy"]);
  assert.equal(shards.strategy.matrix.include.length, 4);
  assert.deepEqual(shards.strategy.matrix.include.map(s => [s.shard_index, s.shard_count]), [[0, 4], [1, 4], [2, 4], [3, 4]]);
  const run = shards.steps.find(step => step.name === "Run e2e tests");
  assert.match(run.run, /e2e-shard\.mjs --shard-index/);
  assert.match(run.run, /pnpm run test:e2e/);
  assert.equal(run.env.CI_PLAN, undefined);
  assert.equal(run.env.PAPERCLIP_E2E_SKIP_LLM, "true");
});

test("only read-only GitHub-hosted jobs execute candidate code", () => {
  assert.deepEqual(workflow.permissions, { contents: "read", actions: "read" });
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job.permissions, undefined);
    assert.equal(job.secrets, undefined);
    assert.equal(job.environment, undefined);
    if (!job.uses) assert.equal(job["runs-on"], "ubuntu-latest");
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("actions/checkout@")) assert.equal(step.with["persist-credentials"], false);
    }
  }
  const qualification = load("ci-release-qualification.yml");
  assert.deepEqual(qualification.permissions, workflow.permissions);
  assert.deepEqual(qualification.jobs.qualification, { uses: "./.github/workflows/merge-queue-checks.yml" });
  assert.ok(qualification.on.pull_request.paths.includes(".github/workflows/merge-queue-checks.yml"));
});

test("master health is checked after all candidate suites using protected base code", () => {
  const job = workflow.jobs.master_health;
  assert.deepEqual(job.needs, ["source", "e2e_shards"]);
  assert.equal(job.if, "github.event_name == 'merge_group'");
  assert.equal(job.steps[0].with.ref, "${{ github.event.merge_group.base_sha }}");
  const admission = job.steps.find(step => step.run === "node scripts/ci/merge-queue-health.mjs");
  assert.deepEqual(admission.env, { GITHUB_TOKEN: "${{ github.token }}" });
});

test("required check names preserve the PR contract and reject every unsuccessful prerequisite", () => {
  const trusted = load("pr-trusted.yml");
  for (const [name, suite] of [["verify", "source"], ["e2e", "e2e_shards"]]) {
    assert.equal(trusted.jobs[name].name, name);
    const job = workflow.jobs[name];
    assert.equal(job.name, `ci / ${name}`);
    assert.equal(job.if, "${{ always() }}");
    assert.deepEqual(job.needs, [suite, "master_health"]);
    const step = job.steps[0];
    assert.equal(step.env.SUITE_RESULT, `\${{ needs.${suite}.result }}`);
    assert.equal(step.env.MASTER_RESULT, "${{ needs.master_health.result }}");
    const code = step.run.split("<<'NODE'\n")[1].split("\nNODE")[0];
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
