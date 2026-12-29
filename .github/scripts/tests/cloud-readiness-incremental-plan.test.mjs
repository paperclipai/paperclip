import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  RELEASE_VERIFY_GENERAL_GROUP_TASKS,
  RELEASE_VERIFY_JOBS,
  RELEASE_VERIFY_JOB_TASKS,
  RELEASE_VERIFY_RUNNER_CATEGORY_TASKS,
  classifyReleaseVerifyRunnerLane,
  encodeIncrementalSkipTokens,
  planIncrementalReleaseVerify,
  validateIncrementalReleaseVerifyPlan,
  verifyIncrementalWorkflowInputs,
} from "../../../scripts/cloud-merge-group-receipt.mjs";

const sha = "a".repeat(40);
const repository = { id: 1170821064, full_name: "paperclipai/paperclip" };

describe("planIncrementalReleaseVerify", () => {
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const turboConfig = JSON.parse(readFileSync(join(repoRoot, "turbo.json"), "utf8"));
  const ciTaskMatrix = JSON.parse(readFileSync(join(repoRoot, ".github/ci-task-matrix.json"), "utf8"));

  async function withGitCommits(commitSpecs, fn) {
    const dir = mkdtempSync(join(tmpdir(), "incremental-readiness-git-"));
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    try {
      git("init", "--initial-branch=master");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@paperclip.local");
      git("config", "commit.gpgsign", "false");
      const shas = [];
      for (const [idx, files] of commitSpecs.entries()) {
        for (const [relPath, content] of Object.entries(files)) {
          const full = join(dir, relPath);
          mkdirSync(join(full, ".."), { recursive: true });
          writeFileSync(full, content);
          git("add", relPath);
        }
        git("commit", "-m", `commit ${idx}`);
        shas.push(git("rev-parse", "HEAD"));
      }
      return await fn({ dir, shas });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function readinessApiForStatuses(statusBySha) {
    const wf = { id: 123, path: ".github/workflows/cloud-readiness.yml" };
    return async path => {
      if (path.endsWith("/workflows/cloud-readiness.yml")) return wf;
      const runListMatch = path.match(/head_sha=([a-f0-9]{40})/);
      if (runListMatch) {
        const target = runListMatch[1];
        const state = statusBySha[target];
        if (!state || state === "missing") return { total_count: 0, workflow_runs: [] };
        const id = parseInt(target.slice(0, 6), 16) + 1000;
        const run = {
          id,
          workflow_id: wf.id,
          path: wf.path,
          head_sha: target,
          head_branch: "master",
          event: "push",
          repository,
          head_repository: repository,
          run_attempt: 1,
          status: state === "pending" ? "in_progress" : "completed",
          conclusion: state === "pending" ? null : state === "failed" ? "failure" : "success",
        };
        return { total_count: 1, workflow_runs: [run] };
      }
      const jobMatch = path.match(/\/runs\/(\d+)\/attempts\/1\/jobs\?/);
      if (jobMatch) {
        const runId = Number(jobMatch[1]);
        const entry = Object.entries(statusBySha).find(([s]) => parseInt(s.slice(0, 6), 16) + 1000 === runId);
        const [target, state] = entry;
        if (state === "verified") {
          return {
            total_count: 1,
            jobs: [{ id: 1, run_id: runId, run_attempt: 1, head_sha: target, name: "Cloud source verified v1", status: "completed", conclusion: "success" }],
          };
        }
        if (state === "deferred") {
          return {
            total_count: 2,
            jobs: [
              { id: 1, run_id: runId, run_attempt: 1, head_sha: target, name: "Cloud candidate admission v1", status: "completed", conclusion: "success" },
              { id: 2, run_id: runId, run_attempt: 1, head_sha: target, name: "Cloud source verified v1", status: "completed", conclusion: "skipped" },
            ],
          };
        }
        if (state === "pending") {
          return {
            total_count: 1,
            jobs: [{ id: 1, run_id: runId, run_attempt: 1, head_sha: target, name: "Cloud source verified v1", status: "in_progress", conclusion: null }],
          };
        }
        return {
          total_count: 1,
          jobs: [{ id: 1, run_id: runId, run_attempt: 1, head_sha: target, name: "Cloud source verified v1", status: "completed", conclusion: "failure" }],
        };
      }
      const runMatch = path.match(/\/runs\/(\d+)$/);
      if (runMatch) {
        const runId = Number(runMatch[1]);
        const [target, state] = Object.entries(statusBySha).find(([s]) => parseInt(s.slice(0, 6), 16) + 1000 === runId);
        return {
          id: runId,
          workflow_id: wf.id,
          path: wf.path,
          head_sha: target,
          head_branch: "master",
          event: "push",
          repository,
          head_repository: repository,
          run_attempt: 1,
          status: state === "pending" ? "in_progress" : "completed",
          conclusion: state === "pending" ? null : state === "failed" ? "failure" : "success",
        };
      }
      throw new Error(`Unexpected readiness API path: ${path}`);
    };
  }

  test("skips serialized, runner, and server lanes on a UI-only commit with a verified parent", async () => {
    await withGitCommits(
      [
        { "ui/src/components/Toast.tsx": "export const v = 1;\n" },
        { "ui/src/components/Toast.tsx": "export const v = 2;\n" },
      ],
      async ({ dir, shas }) => {
        const [base, head] = shas;
        const plan = await planIncrementalReleaseVerify({
          sha: head,
          api: readinessApiForStatuses({ [base]: "verified" }),
          cwd: dir,
          config: turboConfig,
          lanes: ciTaskMatrix,
        });
        assert.ok(plan);
        assert.equal(plan.baseSha, base);
        assert.equal(plan.headSha, head);
        assert.equal(plan.typecheck, true);
        assert.equal(plan.build, true);
        assert.equal(plan.general_tests, true);
        assert.equal(plan.general_groups, "|general-workspaces-a|");
        assert.equal(plan.serialized_tests, false);
        assert.equal(plan.runner_workflow_evals, false);
        assert.equal(plan.verify_paperclip_runner, false);
        assert.equal(plan.runner_rust, false);
        assert.equal(plan.runner_package, false);
      },
    );
  });

  test("walks past pending and deferred master commits to the nearest verified ancestor and unions all diffs", async () => {
    await withGitCommits(
      [
        { "README.md": "init\n" },
        { "ui/src/components/Toast.tsx": "export const toast = 1;\n" }, // deferred
        { "server/src/routes/health.ts": "export const ok = true;\n" }, // pending
        { "ui/src/components/Button.tsx": "export const btn = 1;\n" }, // head
      ],
      async ({ dir, shas }) => {
        const [c0, c1, c2, head] = shas;
        const plan = await planIncrementalReleaseVerify({
          sha: head,
          api: readinessApiForStatuses({
            [c0]: "verified",
            [c1]: "deferred",
            [c2]: "pending",
          }),
          cwd: dir,
          config: turboConfig,
          lanes: ciTaskMatrix,
        });
        assert.ok(plan);
        assert.equal(plan.baseSha, c0);
        assert.equal(plan.headSha, head);
        assert.equal(plan.serialized_tests, true, "server diff from c2 must be included");
        assert.equal(plan.verify_paperclip_runner, true, "server integration and cross-workspace runner contracts must be included");
        assert.equal(plan.runner_rust, false, "packages/paperclip-runner untouched across c0..head");
        assert.equal(plan.runner_package, true, "server/** changes must run Runner package contract tests");
        assert.equal(plan.runner_workflow_evals, true);
        assert.ok(plan.general_groups.includes("|general-workspaces-a|"));
        assert.ok(plan.general_groups.includes("|general-server-without-chat-or-native-runner|"));
      },
    );
  });

  test("reruns Runner package Vitest lanes when server onboarding assets read by Runner tests change while still skipping Rust", async () => {
    await withGitCommits(
      [
        { "server/src/onboarding-assets/default/AGENTS.md": "# v1\n" },
        { "server/src/onboarding-assets/default/AGENTS.md": "# v2\n" },
      ],
      async ({ dir, shas }) => {
        const [base, head] = shas;
        const plan = await planIncrementalReleaseVerify({
          sha: head,
          api: readinessApiForStatuses({ [base]: "verified" }),
          cwd: dir,
          config: turboConfig,
          lanes: ciTaskMatrix,
        });
        assert.ok(plan);
        assert.equal(plan.verify_paperclip_runner, true);
        assert.equal(plan.runner_package, true, "Runner package Vitest lanes must run when server onboarding assets change");
        assert.equal(plan.runner_rust, false, "Runner Rust lane remains skipped when packages/paperclip-runner is untouched");
      },
    );
  });

  test("fails closed when an intermediate commit failed Cloud readiness or when global dependencies changed", async () => {
    await withGitCommits(
      [
        { "ui/src/components/A.tsx": "1\n" },
        { "ui/src/components/B.tsx": "2\n" }, // failed
        { "ui/src/components/C.tsx": "3\n" }, // head
      ],
      async ({ dir, shas }) => {
        const [c0, c1, head] = shas;
        const plan = await planIncrementalReleaseVerify({
          sha: head,
          api: readinessApiForStatuses({ [c0]: "verified", [c1]: "failed" }),
          cwd: dir,
          config: turboConfig,
          lanes: ciTaskMatrix,
        });
        assert.equal(plan, undefined, "must not skip past a failed intermediate master commit");
      },
    );

    await withGitCommits(
      [
        { "package.json": "{\"name\":\"x\"}\n" },
        { "package.json": "{\"name\":\"y\"}\n" },
      ],
      async ({ dir, shas }) => {
        const [base, head] = shas;
        const plan = await planIncrementalReleaseVerify({
          sha: head,
          api: readinessApiForStatuses({ [base]: "verified" }),
          cwd: dir,
          config: turboConfig,
          lanes: ciTaskMatrix,
        });
        assert.equal(plan, undefined, "global dependency change must fall back to full release-verify");
      },
    );
  });

  test("retains typecheck anchor on historical-doc-only changes so release-verify never completes with zero jobs", async () => {
    await withGitCommits(
      [
        { "doc/plans/2026-12-22-note.md": "# v1\n" },
        { "doc/plans/2026-12-22-note.md": "# v2\n" },
      ],
      async ({ dir, shas }) => {
        const [base, head] = shas;
        const plan = await planIncrementalReleaseVerify({
          sha: head,
          api: readinessApiForStatuses({ [base]: "verified" }),
          cwd: dir,
          config: turboConfig,
          lanes: ciTaskMatrix,
        });
        assert.ok(plan);
        assert.equal(plan.typecheck, true);
        assert.equal(plan.general_tests, false);
        assert.equal(plan.serialized_tests, false);
        assert.equal(plan.verify_paperclip_runner, false);
        assert.equal(plan.build, false);
      },
    );
  });

  test("loads planner blobs from verifiedBaseSha via git show and fails closed on planner/control-file or unmapped product changes", async () => {
    const trustedPlannerFiles = {
      "turbo.json": readFileSync(join(repoRoot, "turbo.json"), "utf8"),
      ".github/ci-task-matrix.json": readFileSync(join(repoRoot, ".github/ci-task-matrix.json"), "utf8"),
      ".github/scripts/ci-plan.mjs": readFileSync(join(repoRoot, ".github/scripts/ci-plan.mjs"), "utf8"),
      ".github/scripts/ci-inputs.mjs": readFileSync(join(repoRoot, ".github/scripts/ci-inputs.mjs"), "utf8"),
      ".github/scripts/ci-diff.mjs": readFileSync(join(repoRoot, ".github/scripts/ci-diff.mjs"), "utf8"),
    };

    // 1. Real git-show path without injected config/lanes, even with tampered working-tree turbo.json
    await withGitCommits(
      [
        { ...trustedPlannerFiles, "ui/src/components/Toast.tsx": "export const v = 1;\n" },
        { "ui/src/components/Toast.tsx": "export const v = 2;\n" },
      ],
      async ({ dir, shas }) => {
        const [base, head] = shas;
        writeFileSync(join(dir, "turbo.json"), "{ invalid json in working tree");
        const plan = await planIncrementalReleaseVerify({
          sha: head,
          api: readinessApiForStatuses({ [base]: "verified" }),
          cwd: dir,
        });
        assert.ok(plan);
        assert.equal(plan.baseSha, base);
        assert.equal(plan.typecheck, true);
        assert.equal(plan.general_groups, "|general-workspaces-a|");
        assert.equal(plan.serialized_tests, false);
        assert.equal(plan.verify_paperclip_runner, false);
      },
    );

    // 2. Commit modifying turbo.json or planner scripts fails closed
    await withGitCommits(
      [
        trustedPlannerFiles,
        { "turbo.json": JSON.stringify({ ...turboConfig, tasks: {} }) },
      ],
      async ({ dir, shas }) => {
        const [base, head] = shas;
        const plan = await planIncrementalReleaseVerify({
          sha: head,
          api: readinessApiForStatuses({ [base]: "verified" }),
          cwd: dir,
        });
        assert.equal(plan, undefined, "turbo.json edits must fail closed to full release-verify");
      },
    );

    // 3. Product path outside ci:typecheck (announcements/examples/animated/**) fails closed even in a mixed commit
    await withGitCommits(
      [
        {
          ...trustedPlannerFiles,
          "ui/src/components/Toast.tsx": "export const v = 1;\n",
          "announcements/examples/animated/current.json": "{\"v\":1}\n",
        },
        {
          "ui/src/components/Toast.tsx": "export const v = 2;\n",
          "announcements/examples/animated/current.json": "{\"v\":2}\n",
        },
      ],
      async ({ dir, shas }) => {
        const [base, head] = shas;
        const plan = await planIncrementalReleaseVerify({
          sha: head,
          api: readinessApiForStatuses({ [base]: "verified" }),
          cwd: dir,
        });
        assert.equal(plan, undefined, "animated announcement changes must run full release-verify incl. cli-invocation-safety");
      },
    );
  });

  test("validates incremental plan schema strictly and fails closed on missing fields, null fields, or malformed JSON", () => {
    const validPlan = {
      version: 1,
      baseSha: "b".repeat(40),
      baseRunId: 8100,
      headSha: sha,
      changedCount: 2,
      typecheck: true,
      general_tests: true,
      general_groups: "|general-workspaces-a|",
      serialized_tests: false,
      runner_workflow_evals: false,
      verify_paperclip_runner: false,
      runner_rust: false,
      runner_package: false,
      build: true,
    };

    const validated = validateIncrementalReleaseVerifyPlan(JSON.stringify(validPlan), sha);
    assert.deepEqual(validated, validPlan);
    const tokens = encodeIncrementalSkipTokens(validPlan, sha);
    assert.equal(
      tokens,
      `|v1|head:${sha}|skip-job:serialized_tests|skip-job:runner_workflow_evals|skip-job:verify_paperclip_runner|skip-general:general-server-without-chat-or-native-runner|skip-general:general-chat|skip-general:general-workspaces-b|skip-general:general-workspaces-c|skip-runner:rust|skip-runner:protocol|`,
    );
    assert.equal(
      verifyIncrementalWorkflowInputs({
        enabled: true,
        rawPlan: JSON.stringify(validPlan),
        skipTokens: tokens,
        expectedHeadSha: sha,
        inputRef: sha,
      }).active,
      true,
    );

    // Malformed JSON
    for (const malformed of ["", "{broken", "null", "[]", "123", "\"str\""]) {
      assert.equal(validateIncrementalReleaseVerifyPlan(malformed, sha), null, malformed);
      assert.equal(encodeIncrementalSkipTokens(malformed, sha), "", malformed);
    }

    // Missing or null fields on every boolean/string key must fail closed (never coerce null -> false)
    for (const key of [...RELEASE_VERIFY_JOBS, "runner_rust", "runner_package", "general_groups", "baseSha", "headSha", "version", "baseRunId", "changedCount"]) {
      const missing = { ...validPlan };
      delete missing[key];
      assert.equal(validateIncrementalReleaseVerifyPlan(missing, sha), null, `missing ${key}`);
      assert.equal(encodeIncrementalSkipTokens(missing, sha), "", `missing ${key}`);

      const nulled = { ...validPlan, [key]: null };
      assert.equal(validateIncrementalReleaseVerifyPlan(nulled, sha), null, `null ${key}`);
      assert.equal(encodeIncrementalSkipTokens(nulled, sha), "", `null ${key}`);
    }

    // Coercible non-booleans, typecheck=false, unknown groups, and inconsistent flags must fail closed
    for (const bad of [
      { ...validPlan, serialized_tests: 0 },
      { ...validPlan, serialized_tests: "false" },
      { ...validPlan, typecheck: false },
      { ...validPlan, general_tests: true, general_groups: "" },
      { ...validPlan, general_tests: false, general_groups: "|general-chat|" },
      { ...validPlan, general_groups: "|unknown-group|" },
      { ...validPlan, general_groups: "general-chat" },
      { ...validPlan, verify_paperclip_runner: false, runner_rust: true },
      { ...validPlan, verify_paperclip_runner: false, runner_package: true },
    ]) {
      assert.equal(validateIncrementalReleaseVerifyPlan(bad, sha), null, JSON.stringify(bad));
      assert.equal(encodeIncrementalSkipTokens(bad, sha), "", JSON.stringify(bad));
    }

    // Workflow input verification rejects tampered or orphaned skip tokens
    assert.throws(
      () => verifyIncrementalWorkflowInputs({ enabled: false, skipTokens: tokens, expectedHeadSha: sha, inputRef: sha }),
      /must be empty/,
    );
    assert.throws(
      () => verifyIncrementalWorkflowInputs({ enabled: true, rawPlan: "{broken", skipTokens: tokens, expectedHeadSha: sha, inputRef: sha }),
      /invalid incremental_plan/,
    );
    assert.throws(
      () => verifyIncrementalWorkflowInputs({
        enabled: true,
        rawPlan: JSON.stringify(validPlan),
        skipTokens: `${tokens}skip-job:build|`,
        expectedHeadSha: sha,
        inputRef: sha,
      }),
      /do not match/,
    );
  });

  test("shared lane contract covers every release-verify.yml matrix group and lane and maps to existing turbo.json tasks", () => {
    const releaseVerify = readFileSync(join(repoRoot, ".github/workflows/release-verify.yml"), "utf8");
    const generalSection = releaseVerify.split("  general_tests:\n")[1].split("\n  serialized_tests:")[0];
    const generalMatrixBlock = generalSection.split("      matrix:\n        include:\n")[1].split("\n    steps:")[0];
    const workflowGeneralGroups = new Set(
      [...generalMatrixBlock.matchAll(/^\s*-\s*group:\s*(.+?)\s*$/gm)].map(m => m[1]),
    );
    assert.deepEqual(
      [...workflowGeneralGroups].sort(),
      Object.keys(RELEASE_VERIFY_GENERAL_GROUP_TASKS).sort(),
      "every release-verify.yml general_tests group must be registered in RELEASE_VERIFY_GENERAL_GROUP_TASKS",
    );

    const runnerSection = releaseVerify.split("  verify_paperclip_runner:\n")[1].split("\n  build:")[0];
    const runnerMatrixBlock = runnerSection.split("      matrix:\n        include:\n")[1].split("\n    steps:")[0];
    const seenRunnerCategories = new Set();
    for (const entry of runnerMatrixBlock.split(/^          - /m).slice(1)) {
      const row = {};
      for (const line of entry.trim().split("\n")) {
        const m = /^\s*([a-z_]+):\s*(.+?)\s*$/.exec(line);
        assert.ok(m, `unexpected runner matrix line: ${line}`);
        row[m[1]] = m[2];
      }
      const category = classifyReleaseVerifyRunnerLane(row);
      assert.ok(
        category && Object.hasOwn(RELEASE_VERIFY_RUNNER_CATEGORY_TASKS, category),
        `unclassified release-verify.yml runner lane: ${JSON.stringify(row)}`,
      );
      seenRunnerCategories.add(category);
    }
    assert.deepEqual(
      [...seenRunnerCategories].sort(),
      Object.keys(RELEASE_VERIFY_RUNNER_CATEGORY_TASKS).sort(),
      "every runner category in RELEASE_VERIFY_RUNNER_CATEGORY_TASKS must correspond to a release-verify.yml matrix lane",
    );

    for (const [jobName, tasks] of Object.entries(RELEASE_VERIFY_JOB_TASKS)) {
      if (tasks === null) continue;
      assert.ok(tasks.length > 0, `${jobName} must map to at least one turbo task`);
      for (const task of tasks) {
        assert.ok(
          Object.hasOwn(turboConfig.tasks, `//#${task}`),
          `${jobName} references missing turbo.json task //#${task}`,
        );
      }
    }
  });
});
