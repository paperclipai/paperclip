import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createActionsReader, listAttemptJobs as listRunAttemptJobs } from "./github-actions-reader.mjs";
import { isWorkflowJob } from "./cloud-release-admission.mjs";
import {
  readSourceVerification,
  SourceVerificationDeferred,
  SourceVerificationFailed,
} from "./cloud-source-verification.mjs";

const repository = "paperclipai/paperclip";
const repositoryId = 1170821064;
export const mergeQueueWorkflowFile = "merge-queue-checks.yml";
export const mergeQueueWorkflowPath = `.github/workflows/${mergeQueueWorkflowFile}`;
export const prWorkflowFile = "pr.yml";
export const prWorkflowPath = `.github/workflows/${prWorkflowFile}`;
export const requiredMergeGroupJobs = [
  "ci / gate / Select trusted runner",
  "ci / verify",
  "ci / e2e",
];
export const requiredPrJobs = [
  "ci / gate / Select trusted runner",
  "ci / policy",
  "ci / verify",
  "ci / e2e",
];
const prNonSuiteJobs = new Set([
  ...requiredPrJobs,
  "ci / Select Vitest files",
]);
const releaseNotePath = /^releases\/(beta\/)?v[^/]+\.md$/;
const historicalDocPath = /^doc\/(?:plans|logs)\/(?:[^/]+\/)*[^/]+\.md$/;

function isSha(sha) {
  return /^[a-f0-9]{40}$/.test(sha ?? "");
}

function assertSha(sha) {
  if (!isSha(sha)) throw new Error("Merge-queue receipt requires a full lowercase source SHA.");
}

function trustedMergeGroupRun(run, sha, workflow) {
  return run.workflow_id === workflow.id &&
    run.path === workflow.path &&
    run.head_sha === sha &&
    run.repository?.id === repositoryId &&
    run.head_repository?.id === repositoryId &&
    run.repository?.full_name === repository &&
    run.head_repository?.full_name === repository &&
    run.event === "merge_group" &&
    typeof run.head_branch === "string" &&
    run.head_branch.startsWith("gh-readonly-queue/master/") &&
    Number.isSafeInteger(run.id) && run.id > 0 &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}

function trustedPullRequestRun(run, prHeadSha, expectedBranch, workflow) {
  return run.workflow_id === workflow.id &&
    run.path === workflow.path &&
    run.head_sha === prHeadSha &&
    run.repository?.id === repositoryId &&
    run.head_repository?.id === repositoryId &&
    run.repository?.full_name === repository &&
    run.head_repository?.full_name === repository &&
    run.event === "pull_request" &&
    typeof run.head_branch === "string" &&
    run.head_branch.length > 0 &&
    (!expectedBranch || run.head_branch === expectedBranch) &&
    Number.isSafeInteger(run.id) && run.id > 0 &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}

async function listAttemptJobs(run, api, label = "merge-queue") {
  return listRunAttemptJobs({
    api,
    repository,
    runId: run.id,
    attempt: run.run_attempt,
    requireTotal: true,
    malformedMessage: `Invalid ${label} job listing.`,
    incompleteMessage: `Incomplete ${label} job listing.`,
  });
}

function isProseSkipOnlyComparison(comparison) {
  if (!Array.isArray(comparison?.files) || comparison.files.length === 0 || comparison.files.length >= 300) {
    return false;
  }
  return comparison.files.every(file => {
    const names = [file?.filename, file?.previous_filename].filter(v => v !== undefined && v !== null);
    return names.length > 0 && names.every(
      name => typeof name === "string" && !name.includes("..") &&
        (releaseNotePath.test(name) || historicalDocPath.test(name)),
    );
  });
}

async function inspectSourceVerificationStatus(sha, api) {
  try {
    const proof = await readSourceVerification(sha, api);
    return proof ? { state: "verified", proof } : { state: "pending" };
  } catch (error) {
    if (error instanceof SourceVerificationDeferred) return { state: "deferred" };
    if (error instanceof SourceVerificationFailed) return { state: "failed" };
    throw error;
  }
}

/**
 * Verify that GitHub's Merge Queue already ran merge-queue-checks.yml
 * (pr-trusted.yml@master) to completion on this exact commit SHA for master.
 * Fails closed (returns undefined) unless the latest canonical merge_group run
 * completed with success, every non-external workflow job passed or was
 * cleanly skipped, all required aggregator jobs passed uniquely, and a fresh
 * re-read confirms the run attempt did not change.
 */
export async function readMergeGroupVerification(sha, api) {
  assertSha(sha);
  const workflow = await api(`/repos/${repository}/actions/workflows/${mergeQueueWorkflowFile}`);
  if (workflow.path !== mergeQueueWorkflowPath || !Number.isSafeInteger(workflow.id) || workflow.id < 1) {
    throw new Error("Merge-queue workflow identity mismatch.");
  }
  const listing = await api(`/repos/${repository}/actions/workflows/${workflow.id}/runs?event=merge_group&head_sha=${sha}&per_page=100`);
  if (!Array.isArray(listing.workflow_runs) || !Number.isSafeInteger(listing.total_count) ||
      listing.total_count < 0 || listing.total_count > 100 || listing.workflow_runs.length !== listing.total_count) {
    throw new Error("Incomplete merge-queue workflow run listing.");
  }
  const run = listing.workflow_runs
    .filter(candidate => trustedMergeGroupRun(candidate, sha, workflow))
    .sort((a, b) => b.id - a.id)[0];
  if (!run || run.status !== "completed" || run.conclusion !== "success") return undefined;

  const jobs = (await listAttemptJobs(run, api)).filter(job => isWorkflowJob(job, run));
  if (jobs.length === 0) return undefined;
  if (!jobs.every(job =>
    job.run_id === run.id &&
    job.run_attempt === run.run_attempt &&
    job.head_sha === sha &&
    job.status === "completed" &&
    (job.conclusion === "success" || job.conclusion === "skipped")
  )) {
    return undefined;
  }
  for (const requiredName of requiredMergeGroupJobs) {
    const matches = jobs.filter(job => job.name === requiredName);
    if (matches.length !== 1 || matches[0].conclusion !== "success") return undefined;
  }

  const confirmed = await api(`/repos/${repository}/actions/runs/${run.id}`);
  if (confirmed.id !== run.id || !trustedMergeGroupRun(confirmed, sha, workflow) ||
      confirmed.run_attempt !== run.run_attempt ||
      confirmed.status !== "completed" || confirmed.conclusion !== "success") {
    return undefined;
  }
  return { sha, runId: run.id, attempt: run.run_attempt, workflowId: workflow.id };
}

/**
 * Verify that a canonical non-fork pull_request run of pr.yml
 * (pr-trusted.yml@master) in paperclipai/paperclip (repository.id === 1170821064)
 * already tested the exact Git tree SHA of this master commit on top of a
 * first-parent master commit that already passed Cloud source verified v1.
 * Fails closed (returns undefined) on fork PRs, tree drift from concurrent
 * master merges, unverified/deferred/failed parents, stack-middle full_ci=false
 * skips, missing/failed checks, or attempt races.
 */
export async function readTrustedPullRequestVerification(sha, api, { repoApi = api } = {}) {
  assertSha(sha);
  const masterCommit = await repoApi(`/repos/${repository}/commits/${sha}`);
  const treeSha = masterCommit?.commit?.tree?.sha;
  const parents = masterCommit?.parents;
  if (masterCommit?.sha !== sha || !isSha(treeSha) ||
      !Array.isArray(parents) || parents.length !== 1 ||
      !isSha(parents[0]?.sha) || parents[0].sha === sha) {
    return undefined;
  }
  const parentSha = parents[0].sha;

  const parentStatus = await inspectSourceVerificationStatus(parentSha, api);
  if (parentStatus.state !== "verified" || !parentStatus.proof) return undefined;
  const parentRun = await api(`/repos/${repository}/actions/runs/${parentStatus.proof.runId}`);
  const parentCreatedMs = Date.parse(parentRun?.created_at ?? "");
  if (parentRun?.id !== parentStatus.proof.runId || parentRun?.head_sha !== parentSha || !Number.isFinite(parentCreatedMs)) {
    return undefined;
  }

  const pulls = await repoApi(`/repos/${repository}/commits/${sha}/pulls?per_page=100`);
  if (!Array.isArray(pulls) || pulls.length >= 100) return undefined;
  const matchingPulls = pulls.filter(pr =>
    Number.isSafeInteger(pr?.number) && pr.number > 0 &&
    (pr.merge_commit_sha === sha || pr.head?.sha === sha) &&
    pr.base?.repo?.id === repositoryId &&
    pr.base?.repo?.full_name === repository &&
    pr.base?.ref === "master" &&
    pr.head?.repo?.id === repositoryId &&
    pr.head?.repo?.full_name === repository &&
    isSha(pr.head?.sha),
  );
  if (matchingPulls.length !== 1) return undefined;
  const pr = matchingPulls[0];
  const prHeadSha = pr.head.sha;

  const prHeadCommit = prHeadSha === sha
    ? masterCommit
    : await repoApi(`/repos/${repository}/commits/${prHeadSha}`);
  if (prHeadCommit?.sha !== prHeadSha || prHeadCommit?.commit?.tree?.sha !== treeSha) {
    return undefined;
  }

  const comparison = await repoApi(`/repos/${repository}/compare/${parentSha}...${prHeadSha}`);
  if (comparison?.merge_base_commit?.sha !== parentSha ||
      (comparison.status !== "ahead" && comparison.status !== "identical")) {
    return undefined;
  }

  const workflow = await api(`/repos/${repository}/actions/workflows/${prWorkflowFile}`);
  if (workflow.path !== prWorkflowPath || !Number.isSafeInteger(workflow.id) || workflow.id < 1) {
    throw new Error("Pull-request workflow identity mismatch.");
  }
  const listing = await api(`/repos/${repository}/actions/workflows/${workflow.id}/runs?event=pull_request&head_sha=${prHeadSha}&per_page=100`);
  if (!Array.isArray(listing.workflow_runs) || !Number.isSafeInteger(listing.total_count) ||
      listing.total_count < 0 || listing.total_count > 100 || listing.workflow_runs.length !== listing.total_count) {
    throw new Error("Incomplete pull-request workflow run listing.");
  }
  const run = listing.workflow_runs
    .filter(candidate => trustedPullRequestRun(candidate, prHeadSha, pr.head?.ref, workflow))
    .sort((a, b) => b.id - a.id)[0];
  if (!run || run.status !== "completed" || run.conclusion !== "success") return undefined;

  const runCreatedMs = Date.parse(run.created_at ?? "");
  if (pr.base?.sha !== parentSha && (!Number.isFinite(runCreatedMs) || runCreatedMs < parentCreatedMs)) {
    return undefined;
  }

  const jobs = (await listAttemptJobs(run, api, "pull-request")).filter(job => isWorkflowJob(job, run));
  if (jobs.length === 0) return undefined;
  if (!jobs.every(job =>
    job.run_id === run.id &&
    job.run_attempt === run.run_attempt &&
    job.head_sha === prHeadSha &&
    job.status === "completed" &&
    (job.conclusion === "success" || job.conclusion === "skipped")
  )) {
    return undefined;
  }
  for (const requiredName of requiredPrJobs) {
    const matches = jobs.filter(job => job.name === requiredName);
    if (matches.length !== 1 || matches[0].conclusion !== "success") return undefined;
  }
  const executedSuiteJob = jobs.some(job => !prNonSuiteJobs.has(job.name) && job.conclusion === "success");
  if (!executedSuiteJob && !isProseSkipOnlyComparison(comparison)) {
    return undefined;
  }

  const confirmed = await api(`/repos/${repository}/actions/runs/${run.id}`);
  if (confirmed.id !== run.id || !trustedPullRequestRun(confirmed, prHeadSha, pr.head?.ref, workflow) ||
      confirmed.run_attempt !== run.run_attempt ||
      confirmed.status !== "completed" || confirmed.conclusion !== "success") {
    return undefined;
  }
  return {
    kind: "pull_request",
    sha,
    prNumber: pr.number,
    prHeadSha,
    treeSha,
    parentSha,
    parentRunId: parentStatus.proof.runId,
    runId: run.id,
    attempt: run.run_attempt,
    workflowId: workflow.id,
  };
}

export async function readPreMergeVerification(sha, api, { repoApi = api } = {}) {
  const mergeGroup = await readMergeGroupVerification(sha, api);
  if (mergeGroup) return { kind: "merge_group", ...mergeGroup };
  return readTrustedPullRequestVerification(sha, api, { repoApi });
}

/**
 * Compute an affected-lane verification plan for release-verify.yml relative to
 * the nearest first-parent master ancestor (within maxAncestorDepth) that has
 * already passed Cloud source verified v1. Stops and fails closed (returns
 * undefined, forcing full release-verify.yml) if an intermediate commit failed
 * Cloud readiness, if no verified ancestor is within range, or if global
 * dependencies / unclassified paths require full verification.
 */
export async function planIncrementalReleaseVerify({
  sha,
  api,
  cwd = process.cwd(),
  maxAncestorDepth = 10,
  config,
  lanes,
} = {}) {
  assertSha(sha);
  const git = (...args) => execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }).trim();

  if (git("rev-parse", "HEAD") !== sha) return undefined;
  const chain = git("rev-list", "--first-parent", `--max-count=${maxAncestorDepth + 1}`, sha)
    .split("\n")
    .filter(Boolean);
  if (chain[0] !== sha || chain.length < 2) return undefined;

  let verifiedBaseSha;
  let baseProof;
  for (const candidateSha of chain.slice(1)) {
    if (!isSha(candidateSha)) return undefined;
    const status = await inspectSourceVerificationStatus(candidateSha, api);
    if (status.state === "failed") return undefined;
    if (status.state === "verified" && status.proof) {
      verifiedBaseSha = candidateSha;
      baseProof = status.proof;
      break;
    }
  }
  if (!verifiedBaseSha || !baseProof) return undefined;

  execFileSync("git", ["merge-base", "--is-ancestor", verifiedBaseSha, sha], { cwd, stdio: "ignore" });
  const changedPaths = execFileSync(
    "git",
    ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", verifiedBaseSha, sha, "--"],
    { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  ).split("\0").filter(Boolean);
  if (changedPaths.length === 0) return undefined;

  const { planTasks } = await import("../.github/scripts/ci-plan.mjs");
  const resolvedConfig = config ?? JSON.parse(readFileSync(join(cwd, "turbo.json"), "utf8"));
  const resolvedLanes = lanes ?? JSON.parse(readFileSync(join(cwd, ".github/ci-task-matrix.json"), "utf8"));
  const taskPlan = planTasks({
    config: resolvedConfig,
    lanes: resolvedLanes,
    paths: changedPaths,
    mode: "enabled",
  });
  if (taskPlan.forceReason !== null) return undefined;

  const affected = task => Array.isArray(taskPlan.reasons?.[task]) && taskPlan.reasons[task].length > 0;
  const generalGroups = [];
  if (affected("ci:server")) generalGroups.push("general-server-without-chat-or-native-runner");
  if (affected("ci:chat")) generalGroups.push("general-chat");
  if (affected("ci:workspaces-a")) generalGroups.push("general-workspaces-a");
  if (affected("ci:workspaces-b")) generalGroups.push("general-workspaces-b");
  if (affected("ci:db")) generalGroups.push("general-workspaces-c");

  const runnerRust = affected("ci:runner-rust");
  const runnerPackage = affected("ci:runner-package");
  const verifyPaperclipRunner =
    affected("ci:runner-static") || runnerRust || runnerPackage || affected("ci:runner-vitest");
  let typecheck = affected("ci:typecheck");
  const generalTests = generalGroups.length > 0;
  const serializedTests = affected("ci:serialized");
  const runnerWorkflowEvals = runnerPackage;
  const build = affected("ci:build");

  // Keep at least one job active whenever release-verify.yml executes so the
  // reusable workflow result is 'success' rather than all-skipped.
  if (!typecheck && !generalTests && !serializedTests && !runnerWorkflowEvals && !verifyPaperclipRunner && !build) {
    typecheck = true;
  }

  return {
    version: 1,
    baseSha: verifiedBaseSha,
    baseRunId: baseProof.runId,
    headSha: sha,
    changedCount: changedPaths.length,
    typecheck,
    general_tests: generalTests,
    general_groups: generalGroups.length > 0 ? `|${generalGroups.join("|")}|` : "",
    serialized_tests: serializedTests,
    runner_workflow_evals: runnerWorkflowEvals,
    verify_paperclip_runner: verifyPaperclipRunner,
    runner_rust: runnerRust,
    runner_package: runnerPackage,
    build,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const requireReceipt = process.argv.includes("--require");
  try {
    const token = process.env.GITHUB_TOKEN;
    const repoReadToken = process.env.GITHUB_REPO_READ_TOKEN || token;
    if (!token || process.env.GITHUB_REPOSITORY !== repository || process.env.GITHUB_REF !== "refs/heads/master") {
      throw new Error("Canonical master merge-queue receipt context required.");
    }
    let receipt;
    let incrementalPlan;
    if (process.env.GITHUB_EVENT_NAME === "push") {
      const timeoutMs = 2 * 60_000;
      const deadline = Date.now() + timeoutMs;
      const actionsApi = createActionsReader({
        token,
        tokenSource: process.env.GITHUB_TOKEN_SOURCE,
        fallbackToken: repoReadToken && repoReadToken !== token ? repoReadToken : undefined,
        fallbackTokenSource: "github.token",
        deadlineAt: () => deadline,
        maxRetryAfterMs: timeoutMs,
      });
      const repoApi = repoReadToken && repoReadToken !== token
        ? createActionsReader({
            token: repoReadToken,
            tokenSource: "github.token",
            deadlineAt: () => deadline,
            maxRetryAfterMs: timeoutMs,
          })
        : actionsApi;
      try {
        receipt = await readPreMergeVerification(process.env.GITHUB_SHA, actionsApi, { repoApi });
      } catch (error) {
        if (requireReceipt) throw error;
        console.log(`::warning title=Pre-merge receipt unavailable::${error.message} Falling back to release verification.`);
      }
      if (!receipt && !requireReceipt) {
        try {
          incrementalPlan = await planIncrementalReleaseVerify({
            sha: process.env.GITHUB_SHA,
            api: actionsApi,
          });
        } catch (error) {
          console.log(`::warning title=Incremental readiness scope unavailable::${error.message} Falling back to full release verification.`);
        }
      }
    }
    if (requireReceipt && !receipt) {
      throw new Error(`No verified pre-merge receipt found for ${process.env.GITHUB_SHA}.`);
    }
    const verified = Boolean(receipt);
    if (verified) {
      const detail = receipt.kind === "pull_request"
        ? `exact-tree pull_request receipt (PR #${receipt.prNumber}, tree ${receipt.treeSha}, verified base ${receipt.parentSha})`
        : "exact-SHA merge-queue receipt";
      const msg = `Verified ${detail} for ${receipt.sha}: https://github.com/${repository}/actions/runs/${receipt.runId}/attempts/${receipt.attempt}`;
      console.log(msg);
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${msg}\n`);
    } else if (incrementalPlan) {
      const msg = `Incremental Cloud readiness from verified ancestor ${incrementalPlan.baseSha} (${incrementalPlan.changedCount} changed file(s)): general=${incrementalPlan.general_groups || "none"}, serialized=${incrementalPlan.serialized_tests}, runner=${incrementalPlan.verify_paperclip_runner} (rust=${incrementalPlan.runner_rust}, pkg=${incrementalPlan.runner_package}), evals=${incrementalPlan.runner_workflow_evals}, typecheck=${incrementalPlan.typecheck}, build=${incrementalPlan.build}.`;
      console.log(msg);
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${msg}\n`);
    } else {
      console.log("No verified pre-merge receipt or incremental ancestor plan; running full release verification.");
    }
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `verified=${verified}\n` +
        `receipt_kind=${receipt?.kind ?? ""}\n` +
        `run_id=${receipt?.runId ?? ""}\n` +
        `attempt=${receipt?.attempt ?? ""}\n` +
        `incremental_active=${Boolean(incrementalPlan)}\n` +
        `incremental_base_sha=${incrementalPlan?.baseSha ?? ""}\n` +
        `incremental_plan=${incrementalPlan ? JSON.stringify(incrementalPlan) : ""}\n`,
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
