import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createActionsReader, GitHubActionsRateLimitError } from "./github-actions-reader.mjs";
import { deferredProducer, isWorkflowJob, requestDeferredProducer, sourceAdmissionJob, createReleaseRerunner } from "./cloud-release-admission.mjs";
import { createRunnerLossRetry } from "./cloud-readiness-runner-loss.mjs";

const repository = "paperclipai/paperclip";
const workflowPath = ".github/workflows/cloud-readiness.yml";
export const sourceVerificationJob = "Cloud source verified v1";
// Owner decision (2026-11-12): the Runner chaos evals run in the same Cloud
// readiness run but are not a publication prerequisite. Their reusable-workflow
// jobs are named "<this> / <inner job>". Their failure still fails their own
// check and the run; it must not fail or cancel the source proof or the image.
export const runnerChaosEvalsJob = "Runner chaos evals (not a publication gate)";
const nonGating = job => typeof job.name === "string" && job.name.startsWith(`${runnerChaosEvalsJob} / `);
export class SourceVerificationFailed extends Error {
  constructor(message, run) {
    super(message);
    this.runId = run.id;
    this.attempt = run.run_attempt;
  }
}
export class SourceVerificationDeferred extends Error {}

function assertSha(sha) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? "")) throw new Error("A full lowercase source SHA is required.");
}

function trustedRun(run, sha, workflowId) {
  return run.workflow_id === workflowId && run.path === workflowPath &&
    run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
    run.head_sha === sha && run.head_branch === "master" && run.event === "push" &&
    Number.isSafeInteger(run.id) && run.id > 0 &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}

const workflowCache = new WeakMap();

async function resolveWorkflow(api) {
  let workflow = workflowCache.get(api);
  if (!workflow) {
    workflow = await api(`/repos/${repository}/actions/workflows/cloud-readiness.yml`);
    if (workflow.path !== workflowPath || !Number.isSafeInteger(workflow.id) || workflow.id < 1) {
      throw new Error("Cloud readiness workflow identity does not match.");
    }
    workflowCache.set(api, workflow);
  }
  return workflow;
}

async function readReadinessJobs(run, api) {
  const jobs = [];
  for (let page = 1; page <= 10; page += 1) {
    const batch = await api(`/repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`);
    if (!Array.isArray(batch.jobs)) throw new Error("Cloud readiness job listing is malformed.");
    jobs.push(...batch.jobs.filter((job) => isWorkflowJob(job, run)));
    if (batch.jobs.length < 100) break;
    if (page === 10) throw new Error("Cloud readiness job listing is incomplete.");
  }
  return jobs;
}

function findSourceVerificationJob(jobs) {
  const matches = jobs.filter((job) => job.name === sourceVerificationJob);
  if (matches.length > 1) throw new Error("Cloud source verification job is ambiguous.");
  return matches[0];
}

function verifiedProof(job, sha, run) {
  if (job?.status === "completed" && job.conclusion === "success" &&
      job.head_sha === sha && job.run_id === run.id && job.run_attempt === run.run_attempt) {
    return { sha, runId: run.id, attempt: run.run_attempt, jobId: job.id };
  }
  return undefined;
}

// Consume one versioned job, independent of image/migrator availability. A
// failed image build must not invalidate source checks that already passed.
export async function readSourceVerification(sha, api, { failFast = false, onJobs } = {}) {
  assertSha(sha);
  const workflow = await resolveWorkflow(api);
  const listing = await api(`/repos/${repository}/actions/workflows/${workflow.id}/runs?head_sha=${sha}&event=push&branch=master&per_page=100`);
  if (!Array.isArray(listing.workflow_runs) || !Number.isSafeInteger(listing.total_count) ||
      listing.total_count < 0 || listing.total_count > 100 || listing.workflow_runs.length !== listing.total_count) {
    throw new Error("Cloud readiness run listing is incomplete.");
  }
  const run = listing.workflow_runs.filter((candidate) => trustedRun(candidate, sha, workflow.id))
    .sort((a, b) => b.id - a.id)[0];
  if (!run) return undefined;

  // Attempt-specific jobs prevent an earlier successful attempt from blessing
  // a later rerun. Keep pagination even though today's matrix fits one page.
  const jobs = await readReadinessJobs(run, api);
  const job = findSourceVerificationJob(jobs);
  await onJobs?.(jobs.filter(entry => entry.head_sha === sha && entry.run_id === run.id && entry.run_attempt === run.run_attempt));
  if (failFast) {
    const failure = jobs.find((entry) => !nonGating(entry) && entry.status === "completed" &&
      ["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"].includes(entry.conclusion) &&
      entry.head_sha === sha && entry.run_id === run.id && entry.run_attempt === run.run_attempt);
    if (failure) {
      const current = await api(`/repos/${repository}/actions/runs/${run.id}`);
      if (!trustedRun(current, sha, workflow.id) || current.run_attempt !== run.run_attempt) return undefined;
      throw new SourceVerificationFailed(`Cloud source verification failed: ${failure.name} (${failure.conclusion}).`, run);
    }
  }
  const initialProof = verifiedProof(job, sha, run);
  if (initialProof) {
    // Re-read the run after its jobs: a rerun that started during polling must
    // not let the previous attempt through. Changes are retried next poll.
    const current = await api(`/repos/${repository}/actions/runs/${run.id}`);
    if (!trustedRun(current, sha, workflow.id) || current.run_attempt !== run.run_attempt) return undefined;
    return initialProof;
  }
  if (job?.status === "completed" || run.status === "completed") {
    const current = await api(`/repos/${repository}/actions/runs/${run.id}`);
    if (!trustedRun(current, sha, workflow.id) || current.run_attempt !== run.run_attempt) return undefined;
    if (job?.conclusion === "skipped" && current.status !== "completed") return undefined;
    if (deferredProducer(jobs, current, sourceAdmissionJob)) throw new SourceVerificationDeferred("Source checks are deferred until release admission.");
    if (current.status === "completed" && current.conclusion === "success" &&
        (run.status !== "completed" || jobs.some((entry) => entry.status !== "completed"))) {
      // `jobs` was read while the run was still finishing; re-read once
      // against the completed run so transitioning skipped jobs do not trigger
      // a false SourceVerificationFailed.
      const freshJobs = await readReadinessJobs(current, api);
      if (deferredProducer(freshJobs, current, sourceAdmissionJob)) {
        throw new SourceVerificationDeferred("Source checks are deferred until release admission.");
      }
      if (freshJobs.some((entry) => entry.status !== "completed")) return undefined;
      const freshJob = findSourceVerificationJob(freshJobs);
      const freshProof = verifiedProof(freshJob, sha, current);
      if (freshProof) {
        const confirmed = await api(`/repos/${repository}/actions/runs/${current.id}`);
        if (!trustedRun(confirmed, sha, workflow.id) || confirmed.run_attempt !== current.run_attempt) return undefined;
        return freshProof;
      }
    }
    throw new SourceVerificationFailed(`Cloud source verification did not pass for ${sha} (run ${run.id}, attempt ${run.run_attempt}). Rerun Cloud readiness before retrying the release.`, run);
  }
  return undefined;
}

export { createActionsReader };

export async function waitForSourceVerification(sha, {
  api, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMs = 90 * 60_000, intervalMs = 10_000, log = console.log, rerun, retryRunnerLoss,
} = {}) {
  assertSha(sha);
  const deadline = now() + timeoutMs;
  const requested = new Set();
  log(`Waiting for ${sourceVerificationJob} for ${sha}.`);
  while (now() < deadline) {
    try {
      const result = await readSourceVerification(sha, api);
      if (result) return result;
    } catch (error) {
      if (error instanceof SourceVerificationFailed && retryRunnerLoss) {
        // A reclaimed Spot worker is not a source failure: retry its jobs.
        if (await retryRunnerLoss({ sha, failure: error, api }) !== "retrying") throw error;
      } else {
        if (!(error instanceof SourceVerificationDeferred) || !rerun) throw error;
        await requestDeferredProducer({ file: "cloud-readiness.yml", sha, admissionJob: sourceAdmissionJob, api, rerun, requested });
      }
    }
    const remaining = deadline - now();
    if (remaining > 0) await sleep(Math.min(intervalMs, remaining));
  }
  throw new Error(`Cloud source verification timed out for ${sha}. Rerun Cloud readiness before retrying the release.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const writeToken = process.env.GITHUB_TOKEN;
    const readToken = process.env.GITHUB_READ_TOKEN || writeToken;
    if (!readToken) throw new Error("GITHUB_TOKEN with Actions read access is required.");
    // One deadline for both layers: the reader stops retrying when the poll it
    // serves is out of time, instead of extending the wait past its timeout.
    // Long enough for a deferred full run plus two runner-loss retries.
    const timeoutMs = 90 * 60_000;
    const deadline = Date.now() + timeoutMs;
    const api = createActionsReader({
      token: readToken,
      tokenSource: process.env.GITHUB_TOKEN_SOURCE,
      fallbackToken: writeToken && writeToken !== readToken ? writeToken : undefined,
      fallbackTokenSource: "github.token",
      deadlineAt: () => deadline,
      maxRetryAfterMs: timeoutMs,
    });
    const canonical = process.env.GITHUB_REPOSITORY === repository && process.env.GITHUB_REF === "refs/heads/master" && Boolean(writeToken);
    const rerun = canonical ? createReleaseRerunner(writeToken) : undefined;
    const retryRunnerLoss = canonical ? createRunnerLossRetry({ token: writeToken, readToken }) : undefined;
    const proof = await waitForSourceVerification(process.argv[2], { api, timeoutMs, rerun, retryRunnerLoss });
    const message = `Source verification passed for ${proof.sha}: https://github.com/${repository}/actions/runs/${proof.runId}/attempts/${proof.attempt} (job ${proof.jobId}).`;
    console.log(message);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
  } catch (error) {
    console.error(error instanceof GitHubActionsRateLimitError ? `::error title=GitHub API rate limited::${error.message}` : error.message);
    process.exitCode = 1;
  }
}
