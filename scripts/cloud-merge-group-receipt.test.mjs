import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  mergeQueueWorkflowPath,
  prWorkflowPath,
  readMergeGroupVerification,
  readPreMergeVerification,
  readTrustedPullRequestVerification,
  requiredMergeGroupJobs,
  requiredPrJobs,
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
          return new Response("not found", { status: 404 });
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
    assert.match(ok.output, /^verified=true\nreceipt_kind=merge_group\nrun_id=9001\nattempt=1\nincremental_active=false\nincremental_base_sha=\nincremental_plan=\nincremental_skip_tokens=\n$/);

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

describe("readTrustedPullRequestVerification and readPreMergeVerification", () => {
  const parentSha = "b".repeat(40);
  const prHeadSha = "c".repeat(40);
  const treeSha = "d".repeat(40);
  const prWorkflow = { id: 777, path: prWorkflowPath };
  const readinessWorkflow = { id: 123, path: ".github/workflows/cloud-readiness.yml" };

  function prFixture({
    masterCommit = {
      sha,
      commit: { tree: { sha: treeSha } },
      parents: [{ sha: parentSha }],
    },
    prHeadCommit = {
      sha: prHeadSha,
      commit: { tree: { sha: treeSha } },
      parents: [{ sha: parentSha }],
    },
    pulls = [
      {
        number: 26799,
        merge_commit_sha: sha,
        base: { ref: "master", sha: parentSha, repo: repository },
        head: { ref: "feat/fast-readiness", sha: prHeadSha, repo: repository },
      },
    ],
    comparison = {
      status: "ahead",
      merge_base_commit: { sha: parentSha },
      files: [{ filename: "ui/src/components/Toast.tsx", status: "modified" }],
    },
    parentVerified = true,
    parentRunCreatedAt = "2026-12-22T14:00:00Z",
    issueEvents = [],
    prRuns,
    prJobs,
    prRunCurrent,
    mergeGroupRuns = [],
  } = {}) {
    const defaultPrRun = {
      id: 9500,
      workflow_id: prWorkflow.id,
      path: prWorkflow.path,
      head_sha: prHeadSha,
      head_branch: "feat/fast-readiness",
      event: "pull_request",
      repository,
      head_repository: repository,
      run_attempt: 1,
      status: "completed",
      conclusion: "success",
      created_at: "2026-12-22T14:05:00Z",
    };
    const resolvedPrRuns = prRuns ?? [defaultPrRun];
    const targetRun = resolvedPrRuns[0] ?? defaultPrRun;
    const resolvedPrJobs = prJobs ?? [
      ...requiredPrJobs.map((name, idx) => job(targetRun, name, { id: 300 + idx, head_sha: targetRun.head_sha })),
      job(targetRun, "ci / Typecheck + Release Registry", { id: 400, head_sha: targetRun.head_sha }),
      job(targetRun, "ci / Build", { id: 401, head_sha: targetRun.head_sha }),
      job(targetRun, "ci / Canary Dry Run", { id: 402, head_sha: targetRun.head_sha, conclusion: "skipped" }),
    ];
    const parentReadinessRun = {
      id: 8100,
      workflow_id: readinessWorkflow.id,
      path: readinessWorkflow.path,
      head_sha: parentSha,
      head_branch: "master",
      event: "push",
      repository,
      head_repository: repository,
      run_attempt: 1,
      status: "completed",
      conclusion: parentVerified === "failed" ? "failure" : "success",
      created_at: parentRunCreatedAt,
    };
    const parentJobs = parentVerified === true
      ? [job(parentReadinessRun, "Cloud source verified v1", { id: 811 })]
      : parentVerified === "deferred"
        ? [
            job(parentReadinessRun, "Cloud candidate admission v1", { id: 810, conclusion: "success" }),
            job(parentReadinessRun, "Cloud source verified v1", { id: 811, conclusion: "skipped" }),
          ]
        : [job(parentReadinessRun, "Cloud source verified v1", { id: 811, conclusion: "failure" })];

    const api = async path => {
      if (path.endsWith("/workflows/merge-queue-checks.yml")) return workflow;
      if (path.includes(`/workflows/${workflow.id}/runs?`)) {
        return { total_count: mergeGroupRuns.length, workflow_runs: mergeGroupRuns };
      }
      if (path.endsWith("/workflows/pr.yml")) return prWorkflow;
      if (path.includes(`/workflows/${prWorkflow.id}/runs?`)) {
        return { total_count: resolvedPrRuns.length, workflow_runs: resolvedPrRuns };
      }
      if (path.endsWith("/workflows/cloud-readiness.yml")) return readinessWorkflow;
      if (path.includes(`/workflows/${readinessWorkflow.id}/runs?`)) {
        const runs = parentVerified === false ? [] : [parentReadinessRun];
        return { total_count: runs.length, workflow_runs: runs };
      }
      if (path.includes(`/runs/${parentReadinessRun.id}/attempts/1/jobs?`)) {
        return { total_count: parentJobs.length, jobs: parentJobs };
      }
      if (path.endsWith(`/runs/${parentReadinessRun.id}`)) return parentReadinessRun;
      const prJobMatch = path.match(/\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?/);
      if (prJobMatch) {
        return { total_count: resolvedPrJobs.length, jobs: resolvedPrJobs };
      }
      const runMatch = path.match(/\/runs\/(\d+)$/);
      if (runMatch) {
        const id = Number(runMatch[1]);
        if (prRunCurrent && id === targetRun.id) return prRunCurrent;
        return resolvedPrRuns.find(r => r.id === id) ?? mergeGroupRuns.find(r => r.id === id);
      }
      if (path === `/repos/paperclipai/paperclip/commits/${sha}`) return masterCommit;
      if (path === `/repos/paperclipai/paperclip/commits/${prHeadSha}`) return prHeadCommit;
      if (path.startsWith(`/repos/paperclipai/paperclip/commits/${sha}/pulls`)) return pulls;
      if (path.startsWith(`/repos/paperclipai/paperclip/compare/${parentSha}...${prHeadSha}`)) return comparison;
      if (path.startsWith("/repos/paperclipai/paperclip/issues/26799/events")) return issueEvents;
      throw new Error(`Unexpected PR fixture path: ${path}`);
    };
    return { api, defaultPrRun };
  }

  test("accepts an exact-tree canonical non-fork pull_request run whose master parent passed Cloud source verified v1", async () => {
    const { api } = prFixture();
    const receipt = await readTrustedPullRequestVerification(sha, api);
    assert.deepEqual(receipt, {
      kind: "pull_request",
      sha,
      prNumber: 26799,
      prHeadSha,
      treeSha,
      parentSha,
      parentRunId: 8100,
      runId: 9500,
      attempt: 1,
      workflowId: 777,
    });
    assert.deepEqual(await readPreMergeVerification(sha, api), receipt);
  });

  test("prefers merge_group receipt when available without reading commits or PRs", async () => {
    const mgRun = baseRun({ id: 9001 });
    const mgJobs = requiredMergeGroupJobs.map((name, idx) => job(mgRun, name, { id: 100 + idx }));
    const calls = [];
    const api = async path => {
      calls.push(path);
      if (path.endsWith("/workflows/merge-queue-checks.yml")) return workflow;
      if (path.includes(`/workflows/${workflow.id}/runs?`)) return { total_count: 1, workflow_runs: [mgRun] };
      if (path.includes("/runs/9001/attempts/1/jobs?")) return { total_count: mgJobs.length, jobs: mgJobs };
      if (path.endsWith("/runs/9001")) return mgRun;
      throw new Error(`Should not query ${path}`);
    };
    const receipt = await readPreMergeVerification(sha, api);
    assert.equal(receipt?.kind, "merge_group");
    assert.equal(receipt?.runId, 9001);
    assert.ok(!calls.some(c => c.includes("/commits/")));
  });

  test("fails closed on fork PRs, mismatched Git tree SHA, unverified/deferred/failed master parent, or merge commits", async () => {
    // Fork PR (head repo != 1170821064)
    assert.equal(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          pulls: [{
            number: 26799,
            merge_commit_sha: sha,
            base: { ref: "master", sha: parentSha, repo: repository },
            head: { ref: "feat/fork", sha: prHeadSha, repo: { id: 999999, full_name: "attacker/paperclip" } },
          }],
        }).api,
      ),
      undefined,
    );

    // Fork workflow run head_repository
    assert.equal(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          prRuns: [{
            id: 9500, workflow_id: prWorkflow.id, path: prWorkflow.path,
            head_sha: prHeadSha, head_branch: "feat/fast-readiness", event: "pull_request",
            repository, head_repository: { id: 999999, full_name: "attacker/paperclip" },
            run_attempt: 1, status: "completed", conclusion: "success", created_at: "2026-12-22T14:05:00Z",
          }],
        }).api,
      ),
      undefined,
    );

    // Mismatched Git tree SHA (master advanced between PR test and squash merge)
    assert.equal(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          prHeadCommit: { sha: prHeadSha, commit: { tree: { sha: "e".repeat(40) } }, parents: [{ sha: parentSha }] },
        }).api,
      ),
      undefined,
    );

    // Unverified, deferred, or failed master parent
    for (const parentVerified of [false, "deferred", "failed"]) {
      assert.equal(
        await readTrustedPullRequestVerification(sha, prFixture({ parentVerified }).api),
        undefined,
        `parentVerified=${parentVerified}`,
      );
    }

    // Multi-parent merge commit on master
    assert.equal(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          masterCommit: { sha, commit: { tree: { sha: treeSha } }, parents: [{ sha: parentSha }, { sha: prHeadSha }] },
        }).api,
      ),
      undefined,
    );

    // PR head does not descend from master parent
    assert.equal(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          comparison: { status: "diverged", merge_base_commit: { sha: "f".repeat(40) }, files: [] },
        }).api,
      ),
      undefined,
    );

    // PR run predates master parent push when pr.base.sha lagged
    assert.equal(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          pulls: [{
            number: 26799,
            merge_commit_sha: sha,
            base: { ref: "master", sha: "f".repeat(40), repo: repository },
            head: { ref: "feat/fast-readiness", sha: prHeadSha, repo: repository },
          }],
          parentRunCreatedAt: "2026-12-22T14:10:00Z",
        }).api,
      ),
      undefined,
    );
  });

  test("fails closed on stack-middle full_ci=false PR skips, missing required PR jobs, newer failed PR runs, or TOCTOU attempt changes", async () => {
    const { defaultPrRun } = prFixture();
    // Stack-middle full_ci=false where all execution suites were skipped on code changes
    const allSuitesSkipped = [
      ...requiredPrJobs.map((name, idx) => job(defaultPrRun, name, { id: 300 + idx, head_sha: prHeadSha })),
      job(defaultPrRun, "ci / Typecheck + Release Registry", { id: 400, head_sha: prHeadSha, conclusion: "skipped" }),
      job(defaultPrRun, "ci / Build", { id: 401, head_sha: prHeadSha, conclusion: "skipped" }),
    ];
    assert.equal(
      await readTrustedPullRequestVerification(sha, prFixture({ prJobs: allSuitesSkipped }).api),
      undefined,
    );

    // Release-notes-only PR legitimately skips execution suites while passing gate + policy + verify + e2e
    assert.ok(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          prJobs: allSuitesSkipped,
          comparison: {
            status: "ahead",
            merge_base_commit: { sha: parentSha },
            files: [{ filename: "releases/v2026.1222.0.md", status: "added" }],
          },
        }).api,
      ),
    );

    // Missing required job
    for (const missing of requiredPrJobs) {
      const jobs = [
        ...requiredPrJobs.filter(n => n !== missing).map((name, idx) => job(defaultPrRun, name, { id: 300 + idx, head_sha: prHeadSha })),
        job(defaultPrRun, "ci / Build", { id: 401, head_sha: prHeadSha }),
      ];
      assert.equal(await readTrustedPullRequestVerification(sha, prFixture({ prJobs: jobs }).api), undefined, missing);
    }

    // Newer failed PR run supersedes older green PR run
    const newerFailed = { ...defaultPrRun, id: 9501, conclusion: "failure" };
    assert.equal(
      await readTrustedPullRequestVerification(sha, prFixture({ prRuns: [defaultPrRun, newerFailed] }).api),
      undefined,
    );

    // TOCTOU run_attempt changed
    assert.equal(
      await readTrustedPullRequestVerification(sha, prFixture({ prRunCurrent: { ...defaultPrRun, run_attempt: 2 } }).api),
      undefined,
    );
  });

  test("rejects server/shared PRs without full-ci so nightly-only suites are never skipped, and accepts verified full-ci PR runs", async () => {
    const { defaultPrRun } = prFixture();
    for (const filename of [
      "packages/shared/src/validators/search.ts",
      "server/src/routes/health.ts",
      "ui/src/lib/shared-helper.ts",
      "ui/src/components/MarkdownBody.tsx",
      "turbo.json",
    ]) {
      assert.equal(
        await readTrustedPullRequestVerification(
          sha,
          prFixture({
            comparison: {
              status: "ahead",
              merge_base_commit: { sha: parentSha },
              files: [{ filename, status: "modified" }],
            },
          }).api,
        ),
        undefined,
        `ordinary PR touching ${filename} must not fast-pass over nightly server suites`,
      );
    }

    const fullCiJobs = [
      ...requiredPrJobs.map((name, idx) => job(defaultPrRun, name, { id: 300 + idx, head_sha: prHeadSha })),
      job(defaultPrRun, "ci / Select Vitest files", { id: 350, head_sha: prHeadSha, conclusion: "skipped" }),
      job(defaultPrRun, "ci / Typecheck + Release Registry", { id: 400, head_sha: prHeadSha }),
      job(defaultPrRun, "ci / Build", { id: 401, head_sha: prHeadSha }),
      job(defaultPrRun, "ci / Docker context integrity", { id: 402, head_sha: prHeadSha }),
      job(defaultPrRun, "ci / Sandbox provider tests", { id: 403, head_sha: prHeadSha }),
      job(defaultPrRun, "ci / Canary Dry Run", { id: 404, head_sha: prHeadSha }),
      job(defaultPrRun, "ci / General tests (server (1/20))", { id: 405, head_sha: prHeadSha }),
      job(defaultPrRun, "ci / Verify Paperclip Runner (rust)", { id: 406, head_sha: prHeadSha }),
      job(defaultPrRun, "ci / Verify serialized server suites (1/9)", { id: 407, head_sha: prHeadSha }),
      job(defaultPrRun, "ci / Runner support suite (1/4)", { id: 408, head_sha: prHeadSha }),
      job(defaultPrRun, "ci / e2e shard (1/16)", { id: 409, head_sha: prHeadSha }),
    ];
    const fullCiPulls = [{
      number: 26799,
      merge_commit_sha: sha,
      labels: [{ name: "full-ci" }],
      base: { ref: "master", sha: parentSha, repo: repository },
      head: { ref: "feat/fast-readiness", sha: prHeadSha, repo: repository },
    }];
    const sharedComparison = {
      status: "ahead",
      merge_base_commit: { sha: parentSha },
      files: [{ filename: "packages/shared/src/validators/search.ts", status: "modified" }],
    };

    // Valid full-ci label active BEFORE run.created_at (14:05:00Z)
    const verifiedReceipt = await readTrustedPullRequestVerification(
      sha,
      prFixture({
        pulls: fullCiPulls,
        comparison: sharedComparison,
        prJobs: fullCiJobs,
        issueEvents: [{ event: "labeled", label: { name: "full-ci" }, created_at: "2026-12-22T14:04:00Z" }],
      }).api,
    );
    assert.equal(verifiedReceipt?.kind, "pull_request");
    assert.equal(verifiedReceipt?.runId, 9500);

    // Label added AFTER run.created_at must fail closed
    assert.equal(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          pulls: fullCiPulls,
          comparison: sharedComparison,
          prJobs: fullCiJobs,
          issueEvents: [{ event: "labeled", label: { name: "full-ci" }, created_at: "2026-12-22T14:06:00Z" }],
        }).api,
      ),
      undefined,
    );

    // Label removed before run.created_at must fail closed
    assert.equal(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          pulls: fullCiPulls,
          comparison: sharedComparison,
          prJobs: fullCiJobs,
          issueEvents: [
            { event: "labeled", label: { name: "full-ci" }, created_at: "2026-12-22T14:01:00Z" },
            { event: "unlabeled", label: { name: "full-ci" }, created_at: "2026-12-22T14:03:00Z" },
          ],
        }).api,
      ),
      undefined,
    );

    // Select Vitest files running instead of skipped indicates non-full-ci run
    assert.equal(
      await readTrustedPullRequestVerification(
        sha,
        prFixture({
          pulls: fullCiPulls,
          comparison: sharedComparison,
          prJobs: fullCiJobs.map(j => j.name === "ci / Select Vitest files" ? { ...j, conclusion: "success" } : j),
          issueEvents: [{ event: "labeled", label: { name: "full-ci" }, created_at: "2026-12-22T14:04:00Z" }],
        }).api,
      ),
      undefined,
    );

    // Even with full-ci active, modifying .github/workflows/pr.yml (or any .github/** or control file)
    // must fail closed so a PR cannot alter pr.yml and self-certify post-merge readiness.
    for (const untrustedPath of [
      ".github/workflows/pr.yml",
      ".github/workflows/ci-routing.yml",
      "turbo.json",
      "scripts/cloud-merge-group-receipt.mjs",
    ]) {
      assert.equal(
        await readTrustedPullRequestVerification(
          sha,
          prFixture({
            pulls: fullCiPulls,
            comparison: {
              status: "ahead",
              merge_base_commit: { sha: parentSha },
              files: [{ filename: untrustedPath, status: "modified" }],
            },
            prJobs: fullCiJobs,
            issueEvents: [{ event: "labeled", label: { name: "full-ci" }, created_at: "2026-12-22T14:04:00Z" }],
          }).api,
        ),
        undefined,
        `full-ci PR modifying ${untrustedPath} must fall back to protected master release-verify`,
      );
    }
  });
});

import "../.github/scripts/tests/cloud-readiness-incremental-plan.test.mjs";
