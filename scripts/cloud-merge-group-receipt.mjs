import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
const fullCiRequiredSuitePrefixes = [
  "ci / Typecheck + Release Registry",
  "ci / Build",
  "ci / Docker context integrity",
  "ci / Sandbox provider tests",
  "ci / Canary Dry Run",
  "ci / General tests (",
  "ci / Verify Paperclip Runner (",
  "ci / Verify serialized server suites (",
  "ci / Runner support suite (",
  "ci / e2e shard (",
];
const prNonSuiteJobs = new Set([
  ...requiredPrJobs,
  "ci / Select Vitest files",
]);
const releaseNotePath = /^releases\/(beta\/)?v[^/]+\.md$/;
const historicalDocPath = /^doc\/(?:plans|logs)\/(?:[^/]+\/)*[^/]+\.md$/;
const guidanceRootDocs = new Set([
  "doc/CLI.md",
  "doc/DATABASE.md",
  "doc/DEVELOPING.md",
  "doc/GOAL.md",
  "doc/PRODUCT.md",
  "doc/PUBLISHING.md",
  "doc/RELEASING.md",
]);
const guidanceDocDirPath =
  /^doc\/(?:architecture|connections|design|experimental|memory|performance|plugins|pr|spec|testing)\/(?:[^/]+\/)*[^/]+\.md$/;
const guidanceDocsDirPath =
  /^docs\/(?:adapters|cli|companies|deploy|guides|performance|plans|specs|start)\/(?:[^/]+\/)*[^/]+\.md$/;

// UI files imported by server/runner suites in turbo.json must still run full
// post-merge server nightly suites unless the PR ran PAPERCLIP_CI_FULL=1.
const serverSharedUiExact = new Set([
  "ui/src/index.css",
  "ui/src/bootstrapSetup.ts",
  "ui/src/pages/CompanyExport.tsx",
  "ui/src/components/MarkdownBody.tsx",
]);
const serverSharedUiPrefixes = [
  "ui/src/lib/",
  "ui/src/api/",
  "ui/src/types/",
];

const PLANNING_CONTROL_FILES = new Set([
  "turbo.json",
  ".github/ci-task-matrix.json",
  ".github/scripts/ci-plan.mjs",
  ".github/scripts/ci-inputs.mjs",
  ".github/scripts/ci-diff.mjs",
  ".github/CODEOWNERS",
  "scripts/ci/nightly-only-suites.json",
  "scripts/ci/nightly-only-suites.mjs",
  "scripts/cloud-merge-group-receipt.mjs",
  "scripts/cloud-source-verification.mjs",
  "scripts/cloud-release-admission.mjs",
  ".github/workflows/cloud-readiness.yml",
  ".github/workflows/release-verify.yml",
  ".github/workflows/pr.yml",
  ".github/workflows/pr-trusted.yml",
  ".github/workflows/ci-routing.yml",
]);

const TRUSTED_PLANNER_BLOBS = [
  ["turbo.json", "turbo.json"],
  [".github/ci-task-matrix.json", "ci-task-matrix.json"],
  [".github/scripts/ci-plan.mjs", "ci-plan.mjs"],
  [".github/scripts/ci-inputs.mjs", "ci-inputs.mjs"],
  [".github/scripts/ci-diff.mjs", "ci-diff.mjs"],
];

export const RELEASE_VERIFY_SKIPPABLE_JOBS = Object.freeze([
  "general_tests",
  "serialized_tests",
  "runner_workflow_evals",
  "verify_paperclip_runner",
  "build",
]);

export const RELEASE_VERIFY_JOBS = Object.freeze([
  "typecheck",
  ...RELEASE_VERIFY_SKIPPABLE_JOBS,
]);

export const RELEASE_VERIFY_GENERAL_GROUP_TASKS = Object.freeze({
  "general-server-without-chat-or-native-runner": Object.freeze(["ci:server"]),
  "general-chat": Object.freeze(["ci:chat"]),
  "general-workspaces-a": Object.freeze(["ci:workspaces-a"]),
  "general-workspaces-b": Object.freeze(["ci:workspaces-b"]),
  "general-workspaces-c": Object.freeze(["ci:db"]),
});

export const RELEASE_VERIFY_RUNNER_CATEGORY_TASKS = Object.freeze({
  "protocol-static": Object.freeze(["ci:runner-static"]),
  // Runner package Vitest suites read cross-workspace contract files in server/**
  // and packages/** (e.g. server/src/onboarding-assets/default/AGENTS.md), which
  // ci:runner-static tracks while ci:runner-rust stays scoped to packages/paperclip-runner/**.
  protocol: Object.freeze(["ci:runner-package", "ci:runner-static"]),
  rust: Object.freeze(["ci:runner-rust"]),
  "api-authority": Object.freeze(["ci:runner-static"]),
  "server-integration": Object.freeze(["ci:runner-vitest"]),
});

export const RELEASE_VERIFY_JOB_TASKS = Object.freeze({
  typecheck: null, // always runs as anchor, cache keeper, and skip-token verifier
  general_tests: Object.freeze([...new Set(Object.values(RELEASE_VERIFY_GENERAL_GROUP_TASKS).flat())]),
  serialized_tests: Object.freeze(["ci:serialized"]),
  runner_workflow_evals: Object.freeze(["ci:runner-package", "ci:runner-e2e-support", "ci:runner-static"]),
  verify_paperclip_runner: Object.freeze([...new Set(Object.values(RELEASE_VERIFY_RUNNER_CATEGORY_TASKS).flat())]),
  build: Object.freeze(["ci:build"]),
});

export function classifyReleaseVerifyRunnerLane({ lane = "", vitest_lane = "" } = {}) {
  if (lane === "rust") return "rust";
  if (vitest_lane) return "protocol";
  if (lane === "protocol-static") return "protocol-static";
  if (lane === "api-authority") return "api-authority";
  if (typeof lane === "string" && lane.startsWith("server-integration")) return "server-integration";
  return null;
}

export function validateIncrementalReleaseVerifyPlan(rawPlan, expectedHeadSha) {
  if (!isSha(expectedHeadSha) || rawPlan === null || rawPlan === undefined || rawPlan === "") {
    return null;
  }
  let parsed = rawPlan;
  if (typeof rawPlan === "string") {
    try {
      parsed = JSON.parse(rawPlan);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.version !== 1 || parsed.headSha !== expectedHeadSha || !isSha(parsed.baseSha)) {
    return null;
  }
  if (!Number.isSafeInteger(parsed.baseRunId) || parsed.baseRunId < 1) return null;
  if (!Number.isSafeInteger(parsed.changedCount) || parsed.changedCount < 1) return null;
  for (const jobName of RELEASE_VERIFY_JOBS) {
    if (typeof parsed[jobName] !== "boolean") return null;
  }
  if (parsed.typecheck !== true) return null;
  if (typeof parsed.runner_rust !== "boolean" || typeof parsed.runner_package !== "boolean") {
    return null;
  }
  if ((parsed.runner_rust || parsed.runner_package) && !parsed.verify_paperclip_runner) {
    return null;
  }
  if (typeof parsed.general_groups !== "string") return null;
  let groups = [];
  if (parsed.general_groups !== "") {
    if (!parsed.general_groups.startsWith("|") || !parsed.general_groups.endsWith("|")) return null;
    groups = parsed.general_groups.slice(1, -1).split("|");
    if (groups.length === 0 || new Set(groups).size !== groups.length) return null;
    if (groups.some(group => !Object.hasOwn(RELEASE_VERIFY_GENERAL_GROUP_TASKS, group))) return null;
  }
  if (parsed.general_tests !== (groups.length > 0)) return null;

  return {
    version: 1,
    baseSha: parsed.baseSha,
    baseRunId: parsed.baseRunId,
    headSha: parsed.headSha,
    changedCount: parsed.changedCount,
    typecheck: true,
    general_tests: parsed.general_tests,
    general_groups: groups.length > 0 ? `|${groups.join("|")}|` : "",
    serialized_tests: parsed.serialized_tests,
    runner_workflow_evals: parsed.runner_workflow_evals,
    verify_paperclip_runner: parsed.verify_paperclip_runner,
    runner_rust: parsed.runner_rust,
    runner_package: parsed.runner_package,
    build: parsed.build,
  };
}

export function encodeIncrementalSkipTokens(rawPlan, expectedHeadSha) {
  const valid = validateIncrementalReleaseVerifyPlan(rawPlan, expectedHeadSha);
  if (!valid) return "";
  const tokens = ["v1", `head:${valid.headSha}`];
  for (const jobName of RELEASE_VERIFY_SKIPPABLE_JOBS) {
    if (valid[jobName] === false) tokens.push(`skip-job:${jobName}`);
  }
  const activeGroups = new Set(
    valid.general_groups ? valid.general_groups.slice(1, -1).split("|") : [],
  );
  for (const group of Object.keys(RELEASE_VERIFY_GENERAL_GROUP_TASKS)) {
    if (!activeGroups.has(group)) tokens.push(`skip-general:${group}`);
  }
  if (valid.runner_rust === false) tokens.push("skip-runner:rust");
  if (valid.runner_package === false) tokens.push("skip-runner:protocol");
  return `|${tokens.join("|")}|`;
}

export function verifyIncrementalWorkflowInputs({
  enabled,
  rawPlan = "",
  skipTokens = "",
  expectedHeadSha = "",
  inputRef = "",
} = {}) {
  if (!enabled) {
    if (skipTokens !== "") {
      throw new Error("Incremental skip tokens must be empty when incremental_from_verified_parent is disabled.");
    }
    return { active: false };
  }
  if (!isSha(expectedHeadSha) || inputRef !== expectedHeadSha) {
    throw new Error("Incremental release verification requires an exact 40-char HEAD SHA.");
  }
  if (rawPlan === "" && skipTokens === "") {
    return { active: false };
  }
  const valid = validateIncrementalReleaseVerifyPlan(rawPlan, expectedHeadSha);
  if (!valid) {
    if (skipTokens !== "") {
      throw new Error("Incremental skip tokens were supplied with an invalid incremental_plan.");
    }
    return { active: false };
  }
  const expectedTokens = encodeIncrementalSkipTokens(valid, expectedHeadSha);
  if (skipTokens !== expectedTokens) {
    throw new Error("Incremental skip tokens do not match the validated incremental_plan.");
  }
  return { active: true, plan: valid, skipTokens: expectedTokens };
}

function isSha(sha) {
  return /^[a-f0-9]{40}$/.test(sha ?? "");
}

function assertSha(sha) {
  if (!isSha(sha)) throw new Error("Merge-queue receipt requires a full lowercase source SHA.");
}

function isSafeRepoPath(name) {
  return typeof name === "string" && name.length > 0 &&
    !name.startsWith("/") && !name.split("/").includes("..") && !name.includes("\0");
}

function isAuditedDocOrReleaseNote(name) {
  return releaseNotePath.test(name) ||
    historicalDocPath.test(name) ||
    guidanceRootDocs.has(name) ||
    guidanceDocDirPath.test(name) ||
    guidanceDocsDirPath.test(name);
}

function hasSafeNonWorkflowComparisonFiles(comparison) {
  if (!Array.isArray(comparison?.files) || comparison.files.length === 0 || comparison.files.length >= 300) {
    return false;
  }
  return comparison.files.every(file => {
    const names = [file?.filename, file?.previous_filename].filter(v => v !== undefined && v !== null);
    return names.length > 0 && names.every(
      name => isSafeRepoPath(name) && !name.startsWith(".github/") && !PLANNING_CONTROL_FILES.has(name),
    );
  });
}

/**
 * Every suite in scripts/ci/nightly-only-suites.json lives in server/src/**
 * (plus packages/db if added later). Return true only when every changed file
 * in the comparison is guaranteed disjoint from all server/db/runner nightly
 * lanes in turbo.json so ordinary PR CI omitted zero nightly suites.
 */
function isDisjointFromNightlyServerSuites(comparison) {
  if (!hasSafeNonWorkflowComparisonFiles(comparison)) {
    return false;
  }
  return comparison.files.every(file => {
    const names = [file?.filename, file?.previous_filename].filter(v => v !== undefined && v !== null);
    return names.every(name => {
      if (isAuditedDocOrReleaseNote(name)) return true;
      if (name.startsWith("tests/e2e/") || name.startsWith("tests/release-smoke/")) return true;
      if (name.startsWith("ui/public/")) return true;
      if (name.startsWith("ui/src/")) {
        if (serverSharedUiExact.has(name)) return false;
        if (serverSharedUiPrefixes.some(prefix => name.startsWith(prefix))) return false;
        return true;
      }
      return false;
    });
  });
}

function isProseSkipOnlyComparison(comparison) {
  if (!Array.isArray(comparison?.files) || comparison.files.length === 0 || comparison.files.length >= 300) {
    return false;
  }
  return comparison.files.every(file => {
    const names = [file?.filename, file?.previous_filename].filter(v => v !== undefined && v !== null);
    return names.length > 0 && names.every(
      name => isSafeRepoPath(name) && (releaseNotePath.test(name) || historicalDocPath.test(name)),
    );
  });
}

async function hasVerifiedFullCiPrCoverage(pr, run, jobs, repoApi) {
  if (!Array.isArray(pr?.labels) || !pr.labels.some(label => label?.name === "full-ci")) {
    return false;
  }
  const runCreatedMs = Date.parse(run?.created_at ?? "");
  if (!Number.isFinite(runCreatedMs)) return false;

  // Verify the full-ci label was active BEFORE this workflow run started.
  const events = await repoApi(`/repos/${repository}/issues/${pr.number}/events?per_page=100`);
  if (!Array.isArray(events) || events.length >= 100) return false;
  let activeBeforeRun = false;
  const relevant = events
    .filter(ev => (ev?.event === "labeled" || ev?.event === "unlabeled") && ev?.label?.name === "full-ci")
    .map(ev => ({ event: ev.event, at: Date.parse(ev.created_at ?? "") }));
  if (relevant.length === 0 || relevant.some(ev => !Number.isFinite(ev.at))) return false;
  relevant.sort((a, b) => a.at - b.at);
  for (const ev of relevant) {
    if (ev.at > runCreatedMs) break;
    activeBeforeRun = ev.event === "labeled";
  }
  if (!activeBeforeRun) return false;

  // When full-ci is active, Select Vitest files is skipped and every suite runs.
  const selectJob = jobs.find(job => job.name === "ci / Select Vitest files");
  if (selectJob && selectJob.conclusion !== "skipped") return false;
  return fullCiRequiredSuitePrefixes.every(prefix =>
    jobs.some(job =>
      (prefix.endsWith("(") ? job.name.startsWith(prefix) : job.name === prefix) &&
      job.conclusion === "success",
    ),
  );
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
 * Verify that a canonical non-fork pull_request run of pr.yml in
 * paperclipai/paperclip (repository.id === 1170821064) already tested the exact
 * Git tree SHA of this master commit on top of a first-parent master commit
 * that already passed Cloud source verified v1, without modifying .github/** or
 * planning control files (so pr.yml could not be altered by the PR) and without
 * omitting any release-only nightly server suites.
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
      (comparison.status !== "ahead" && comparison.status !== "identical") ||
      !hasSafeNonWorkflowComparisonFiles(comparison)) {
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

  // Ordinary PR CI excludes nightly-only server suites unless PAPERCLIP_CI_FULL=1
  // (the full-ci label). Only fast-pass when either no server nightly lane is
  // affected by the diff or the PR run executed full-ci.
  if (!isDisjointFromNightlyServerSuites(comparison) &&
      !(await hasVerifiedFullCiPrCoverage(pr, run, jobs, repoApi))) {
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

async function loadTrustedPlannerFromBase({ verifiedBaseSha, cwd, config, lanes }) {
  if (config && lanes) {
    const { planTasks } = await import("../.github/scripts/ci-plan.mjs");
    const { productInputs } = await import("../.github/scripts/ci-inputs.mjs");
    return { config, lanes, planTasks, productInputs, cleanup: () => {} };
  }
  const tempDir = mkdtempSync(join(tmpdir(), "cloud-readiness-trusted-plan-"));
  let transferred = false;
  try {
    for (const [repoFile, localName] of TRUSTED_PLANNER_BLOBS) {
      const entries = execFileSync("git", ["--no-replace-objects", "ls-tree", "-z", verifiedBaseSha, "--", repoFile], {
        cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024,
      }).split("\0").filter(Boolean);
      if (entries.length !== 1 || !entries[0].startsWith("100644 blob ") || !entries[0].endsWith(`\t${repoFile}`)) {
        throw new Error(`Missing trusted planner definition ${repoFile} at ${verifiedBaseSha}.`);
      }
      const contents = execFileSync("git", ["--no-replace-objects", "show", `${verifiedBaseSha}:${repoFile}`], {
        cwd,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      });
      writeFileSync(join(tempDir, localName), contents);
    }
    const { planTasks } = await import(pathToFileURL(join(tempDir, "ci-plan.mjs")).href);
    const { productInputs } = await import(pathToFileURL(join(tempDir, "ci-inputs.mjs")).href);
    const parsedConfig = JSON.parse(
      execFileSync("git", ["--no-replace-objects", "show", `${verifiedBaseSha}:turbo.json`], {
        cwd,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      }),
    );
    const parsedLanes = JSON.parse(
      execFileSync("git", ["--no-replace-objects", "show", `${verifiedBaseSha}:.github/ci-task-matrix.json`], {
        cwd,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      }),
    );
    transferred = true;
    return {
      config: parsedConfig,
      lanes: parsedLanes,
      planTasks,
      productInputs,
      cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
    };
  } finally {
    if (!transferred) rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Compute an affected-lane verification plan for release-verify.yml relative to
 * the nearest first-parent master ancestor (within maxAncestorDepth) that has
 * already passed Cloud source verified v1. Always reads planner definitions
 * from the certified base commit (never from the pushed HEAD checkout) and
 * fails closed to full release-verify.yml whenever planning/workflow files
 * changed, an intermediate commit failed Cloud readiness, or global
 * dependencies require full verification.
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
  const git = (...args) => execFileSync("git", ["--no-replace-objects", ...args], {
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

  execFileSync("git", ["--no-replace-objects", "merge-base", "--is-ancestor", verifiedBaseSha, sha], {
    cwd,
    stdio: "ignore",
  });
  const changedPaths = execFileSync(
    "git",
    ["--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", verifiedBaseSha, sha, "--"],
    { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  ).split("\0").filter(Boolean);
  if (changedPaths.length === 0) return undefined;
  if (changedPaths.some(file => !isSafeRepoPath(file) || PLANNING_CONTROL_FILES.has(file))) {
    return undefined;
  }

  const planner = await loadTrustedPlannerFromBase({ verifiedBaseSha, cwd, config, lanes });
  try {
    const taskPlan = planner.planTasks({
      config: planner.config,
      lanes: planner.lanes,
      paths: changedPaths,
      mode: "enabled",
    });
    if (taskPlan.forceReason !== null) return undefined;

    const affected = task => Array.isArray(taskPlan.reasons?.[task]) && taskPlan.reasons[task].length > 0;
    const anyAffected = tasks => tasks === null ? true : tasks.some(affected);
    const nonDocProductChanges = planner.productInputs(changedPaths).filter(file => !releaseNotePath.test(file));
    // Every non-doc product path must individually lie inside ci:typecheck's
    // modeled workspace inputs; unmapped paths (e.g. announcements/examples/animated/**,
    // evals/**, Dockerfile) fail closed to full release-verify even in mixed commits.
    for (const productPath of nonDocProductChanges) {
      const singlePlan = planner.planTasks({
        config: planner.config,
        lanes: planner.lanes,
        paths: [productPath],
        mode: "enabled",
      });
      if (singlePlan.forceReason !== null || !(singlePlan.reasons?.["ci:typecheck"]?.length > 0)) {
        return undefined;
      }
    }

    const generalGroups = Object.entries(RELEASE_VERIFY_GENERAL_GROUP_TASKS)
      .filter(([, tasks]) => anyAffected(tasks))
      .map(([group]) => group);

    const runnerRust = anyAffected(RELEASE_VERIFY_RUNNER_CATEGORY_TASKS.rust);
    const runnerPackage = anyAffected(RELEASE_VERIFY_RUNNER_CATEGORY_TASKS.protocol);
    const verifyPaperclipRunner = anyAffected(RELEASE_VERIFY_JOB_TASKS.verify_paperclip_runner);
    // Always run the single typecheck job so package manifests, cross-workspace
    // types, skip-token verification, and PR incremental typecheck caches stay warm.
    const candidatePlan = {
      version: 1,
      baseSha: verifiedBaseSha,
      baseRunId: baseProof.runId,
      headSha: sha,
      changedCount: changedPaths.length,
      typecheck: true,
      general_tests: generalGroups.length > 0,
      general_groups: generalGroups.length > 0 ? `|${generalGroups.join("|")}|` : "",
      serialized_tests: anyAffected(RELEASE_VERIFY_JOB_TASKS.serialized_tests),
      runner_workflow_evals: anyAffected(RELEASE_VERIFY_JOB_TASKS.runner_workflow_evals),
      verify_paperclip_runner: verifyPaperclipRunner,
      runner_rust: runnerRust,
      runner_package: runnerPackage,
      build: anyAffected(RELEASE_VERIFY_JOB_TASKS.build),
    };
    return validateIncrementalReleaseVerifyPlan(candidatePlan, sha) ?? undefined;
  } finally {
    planner.cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--verify-incremental-inputs")) {
    try {
      verifyIncrementalWorkflowInputs({
        enabled: process.env.INCREMENTAL_ENABLED === "true",
        rawPlan: process.env.INCREMENTAL_PLAN ?? "",
        skipTokens: process.env.INCREMENTAL_SKIP_TOKENS ?? "",
        expectedHeadSha: process.env.GITHUB_SHA ?? "",
        inputRef: process.env.INPUT_REF ?? "",
      });
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  } else {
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
      const incrementalSkipTokens = incrementalPlan
        ? encodeIncrementalSkipTokens(incrementalPlan, process.env.GITHUB_SHA)
        : "";
      const incrementalActive = Boolean(incrementalPlan && incrementalSkipTokens);
      if (verified) {
        const detail = receipt.kind === "pull_request"
          ? `exact-tree pull_request receipt (PR #${receipt.prNumber}, tree ${receipt.treeSha}, verified base ${receipt.parentSha})`
          : "exact-SHA merge-queue receipt";
        const msg = `Verified ${detail} for ${receipt.sha}: https://github.com/${repository}/actions/runs/${receipt.runId}/attempts/${receipt.attempt}`;
        console.log(msg);
        if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${msg}\n`);
      } else if (incrementalActive) {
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
          `incremental_active=${incrementalActive}\n` +
          `incremental_base_sha=${incrementalActive ? incrementalPlan.baseSha : ""}\n` +
          `incremental_plan=${incrementalActive ? JSON.stringify(incrementalPlan) : ""}\n` +
          `incremental_skip_tokens=${incrementalActive ? incrementalSkipTokens : ""}\n`,
        );
      }
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
