import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  mergeQueueWorkflowPath,
  readMergeGroupVerification,
  requiredMergeGroupJobs,
} from "./cloud-merge-group-receipt.mjs";

const sha = "a".repeat(40);
const repository = { id: 1170821064, full_name: "paperclipai/paperclip" };
const workflow = { id: 555, path: mergeQueueWorkflowPath };

function baseRun(overrides = {}) {
  return {
    id: 9001,
    workflow_id: workflow.id,
    path: workflow.path,
    head_sha: sha,
    head_branch: `gh-readonly-queue/master/pr-24542-${"b".repeat(40)}`,
    event: "merge_group",
    repository,
    head_repository: repository,
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    ...overrides,
  };
}

function job(run, name, overrides = {}) {
  const id = overrides.id ?? 100;
  return {
    id,
    run_id: run.id,
    run_attempt: run.run_attempt,
    head_sha: run.head_sha,
    name,
    status: "completed",
    conclusion: "success",
    html_url: `https://github.com/paperclipai/paperclip/actions/runs/${run.id}/job/${id}`,
    labels: ["runs-on/fleet=paperclip-public-pr-x64"],
    runner_id: 42,
    steps: [{ name: "Run", status: "completed", conclusion: "success" }],
    ...overrides,
  };
}

function fixture({
  runs = [baseRun()],
  jobs,
  current,
  total,
  jobTotal,
  workflowRecord = workflow,
} = {}) {
  const defaultRun = runs[0] ?? baseRun();
  const resolvedJobs = jobs ?? [
    ...requiredMergeGroupJobs.map((name, idx) => job(defaultRun, name, { id: 100 + idx })),
    job(defaultRun, "ci / Build", { id: 200 }),
    job(defaultRun, "ci / Canary Dry Run", { id: 201, conclusion: "skipped" }),
  ];
  const calls = [];
  const api = async path => {
    calls.push(path);
    if (path.endsWith("/workflows/merge-queue-checks.yml")) return workflowRecord;
    if (path.includes(`/workflows/${workflow.id}/runs?`)) {
      return { workflow_runs: runs, total_count: total ?? runs.length };
    }
    const jobMatch = path.match(/\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?/);
    if (jobMatch) {
      const params = new URL(`https://api.github.com${path}`).searchParams;
      const page = Number(params.get("page") ?? "1");
      const perPage = Number(params.get("per_page") ?? "100");
      return {
        total_count: jobTotal ?? resolvedJobs.length,
        jobs: resolvedJobs.slice((page - 1) * perPage, page * perPage),
      };
    }
    const runMatch = path.match(/\/runs\/(\d+)$/);
    if (runMatch) {
      return current ?? runs.find(r => r.id === Number(runMatch[1]));
    }
    throw new Error(`Unexpected path: ${path}`);
  };
  return { api, calls };
}

describe("readMergeGroupVerification", () => {
  test("accepts a canonical completed exact-SHA merge_group run with all required jobs green", async () => {
    const { api } = fixture();
    assert.deepEqual(await readMergeGroupVerification(sha, api), {
      sha,
      runId: 9001,
      attempt: 1,
      workflowId: 555,
    });
  });

  test("ignores external Check Runs attached to the merge_group check suite", async () => {
    const run = baseRun();
    const { api } = fixture({
      runs: [run],
      jobs: [
        ...requiredMergeGroupJobs.map((name, idx) => job(run, name, { id: 100 + idx })),
        {
          id: 9999,
          run_id: run.id,
          run_attempt: run.run_attempt,
          head_sha: sha,
          name: "Core source verification",
          status: "in_progress",
          conclusion: null,
          labels: [],
          runner_id: null,
          steps: [],
          html_url: "https://github.com/paperclipai/paperclip/runs/9999",
        },
      ],
    });
    assert.deepEqual(await readMergeGroupVerification(sha, api), {
      sha,
      runId: 9001,
      attempt: 1,
      workflowId: 555,
    });
  });

  test("rejects non-canonical runs, other events, wrong branch, wrong SHA, or incomplete/failed runs", async () => {
    for (const overrides of [
      { workflow_id: 999 },
      { path: ".github/workflows/pr.yml" },
      { head_sha: "c".repeat(40) },
      { repository: { ...repository, id: 1 } },
      { head_repository: { ...repository, id: 1 } },
      { repository: { ...repository, full_name: "fork/paperclip" } },
      { head_repository: { ...repository, full_name: "fork/paperclip" } },
      { event: "push" },
      { event: "pull_request" },
      { head_branch: "master" },
      { head_branch: "gh-readonly-queue/release/pr-1-x" },
      { status: "in_progress", conclusion: null },
      { conclusion: "failure" },
      { conclusion: "cancelled" },
      { run_attempt: 0 },
    ]) {
      const { api } = fixture({ runs: [baseRun(overrides)] });
      assert.equal(await readMergeGroupVerification(sha, api), undefined, JSON.stringify(overrides));
    }
    assert.equal(await readMergeGroupVerification(sha, fixture({ runs: [] }).api), undefined);
  });

  test("does not fall back to an older successful run when a newer run for the same SHA failed or is running", async () => {
    const older = baseRun({ id: 9001 });
    const newerFailed = baseRun({ id: 9002, conclusion: "failure" });
    assert.equal(await readMergeGroupVerification(sha, fixture({ runs: [older, newerFailed] }).api), undefined);
    const newerPending = baseRun({ id: 9003, status: "in_progress", conclusion: null });
    assert.equal(await readMergeGroupVerification(sha, fixture({ runs: [older, newerPending] }).api), undefined);
  });

  test("fails closed when any required aggregator job is missing, skipped, failed, or duplicated", async () => {
    const run = baseRun();
    for (const missingName of requiredMergeGroupJobs) {
      const jobs = requiredMergeGroupJobs
        .filter(name => name !== missingName)
        .map((name, idx) => job(run, name, { id: 100 + idx }));
      assert.equal(await readMergeGroupVerification(sha, fixture({ runs: [run], jobs }).api), undefined, `missing ${missingName}`);
    }
    for (const badConclusion of ["skipped", "failure", "cancelled"]) {
      const jobs = requiredMergeGroupJobs.map((name, idx) =>
        job(run, name, { id: 100 + idx, conclusion: name === "ci / verify" ? badConclusion : "success" }),
      );
      assert.equal(await readMergeGroupVerification(sha, fixture({ runs: [run], jobs }).api), undefined, badConclusion);
    }
    const duplicated = [
      ...requiredMergeGroupJobs.map((name, idx) => job(run, name, { id: 100 + idx })),
      job(run, "ci / verify", { id: 999 }),
    ];
    assert.equal(await readMergeGroupVerification(sha, fixture({ runs: [run], jobs: duplicated }).api), undefined);
  });

  test("fails closed when any sibling workflow job failed, is still running, or has mismatched identity", async () => {
    const run = baseRun();
    const base = requiredMergeGroupJobs.map((name, idx) => job(run, name, { id: 100 + idx }));
    for (const badSibling of [
      job(run, "ci / Build", { conclusion: "failure" }),
      job(run, "ci / Build", { status: "in_progress", conclusion: null }),
      job(run, "ci / Build", { head_sha: "c".repeat(40) }),
      job(run, "ci / Build", { run_id: 9999 }),
      job(run, "ci / Build", { run_attempt: 2 }),
    ]) {
      assert.equal(await readMergeGroupVerification(sha, fixture({ runs: [run], jobs: [...base, badSibling] }).api), undefined);
    }
  });

  test("fails closed when the run attempt changes during job verification", async () => {
    const run = baseRun();
    const { api } = fixture({ runs: [run], current: { ...run, run_attempt: 2 } });
    assert.equal(await readMergeGroupVerification(sha, api), undefined);
  });

  test("rejects malformed SHAs, workflow mismatches, and incomplete listings", async () => {
    await assert.rejects(readMergeGroupVerification("master", () => assert.fail()), /full lowercase/);
    await assert.rejects(
      readMergeGroupVerification(sha, fixture({ workflowRecord: { id: 555, path: ".github/workflows/other.yml" } }).api),
      /identity mismatch/,
    );
    await assert.rejects(readMergeGroupVerification(sha, fixture({ total: 2 }).api), /Incomplete merge-queue workflow run listing/);
    await assert.rejects(readMergeGroupVerification(sha, fixture({ jobTotal: 99 }).api), /Incomplete merge-queue job listing/);
  });
});

describe("cloud-merge-group-receipt CLI", () => {
  function runCli({ event = "push", verified = true, requireFlag = false, apiFail = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), "merge-group-receipt-cli-"));
    try {
      const preload = join(root, "fixture.mjs");
      const installFixture = (verified, apiFail) => {
        const repo = { id: 1170821064, full_name: "paperclipai/paperclip" };
        const run = {
          id: 9001, workflow_id: 555, path: ".github/workflows/merge-queue-checks.yml",
          head_sha: "a".repeat(40), head_branch: "gh-readonly-queue/master/pr-1-x",
          event: "merge_group", repository: repo, head_repository: repo,
          run_attempt: 1, status: "completed", conclusion: "success",
        };
        const jobs = ["ci / gate / Select trusted runner", "ci / verify", "ci / e2e"].map((name, i) => ({
          id: 100 + i, run_id: run.id, run_attempt: 1, head_sha: run.head_sha,
          name, status: "completed", conclusion: "success",
        }));
        globalThis.fetch = async url => {
          if (apiFail) return new Response("boom", { status: 403 });
          const path = new URL(url).pathname;
          if (path.endsWith("/workflows/merge-queue-checks.yml")) return Response.json({ id: 555, path: run.path });
          if (path.endsWith("/workflows/555/runs")) return Response.json({ total_count: verified ? 1 : 0, workflow_runs: verified ? [run] : [] });
          if (path.endsWith("/runs/9001/attempts/1/jobs")) return Response.json({ total_count: jobs.length, jobs });
          if (path.endsWith("/runs/9001")) return Response.json(run);
          throw new Error(`Unexpected path ${path}`);
        };
      };
      writeFileSync(preload, `(${installFixture.toString()})(${JSON.stringify(verified)}, ${JSON.stringify(apiFail)});\n`);
      const output = join(root, "output");
      const result = spawnSync(
        process.execPath,
        ["--import", preload, fileURLToPath(new URL("./cloud-merge-group-receipt.mjs", import.meta.url)), ...(requireFlag ? ["--require"] : [])],
        {
          encoding: "utf8",
          timeout: 5_000,
          env: {
            ...process.env,
            GITHUB_REPOSITORY: "paperclipai/paperclip",
            GITHUB_REF: "refs/heads/master",
            GITHUB_SHA: sha,
            GITHUB_EVENT_NAME: event,
            GITHUB_TOKEN: "fixture",
            GITHUB_OUTPUT: output,
          },
        },
      );
      return { ...result, output: result.status === 0 ? readFileSync(output, "utf8") : "" };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("outputs verified=true on push when receipt matches, and verified=false on workflow_dispatch or missing receipt", () => {
    const ok = runCli({ event: "push", verified: true });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.output, /^verified=true\nrun_id=9001\nattempt=1\n$/);

    const dispatch = runCli({ event: "workflow_dispatch", verified: true });
    assert.equal(dispatch.status, 0, dispatch.stderr);
    assert.match(dispatch.output, /^verified=false\n/);

    const missing = runCli({ event: "push", verified: false });
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.output, /^verified=false\n/);

    const apiErr = runCli({ event: "push", apiFail: true });
    assert.equal(apiErr.status, 0, apiErr.stderr);
    assert.match(apiErr.output, /^verified=false\n/);
  });

  test("--require fails closed when receipt is missing, event is workflow_dispatch, or API fails", () => {
    assert.equal(runCli({ event: "push", verified: true, requireFlag: true }).status, 0);
    assert.equal(runCli({ event: "push", verified: false, requireFlag: true }).status, 1);
    assert.equal(runCli({ event: "workflow_dispatch", verified: true, requireFlag: true }).status, 1);
    assert.equal(runCli({ event: "push", apiFail: true, requireFlag: true }).status, 1);
  });
});
