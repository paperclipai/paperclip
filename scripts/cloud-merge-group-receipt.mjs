import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createActionsReader } from "./github-actions-reader.mjs";
import { isWorkflowJob } from "./cloud-release-admission.mjs";

const repository = "paperclipai/paperclip";
const repositoryId = 1170821064;
export const mergeQueueWorkflowFile = "merge-queue-checks.yml";
export const mergeQueueWorkflowPath = `.github/workflows/${mergeQueueWorkflowFile}`;
export const requiredMergeGroupJobs = [
  "ci / gate / Select trusted runner",
  "ci / verify",
  "ci / e2e",
];

function assertSha(sha) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? "")) throw new Error("Merge-queue receipt requires a full lowercase source SHA.");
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

async function listAttemptJobs(run, api) {
  const jobs = [];
  let total;
  for (let page = 1; page <= 10; page += 1) {
    const batch = await api(`/repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`);
    if (!Array.isArray(batch.jobs) || !Number.isSafeInteger(batch.total_count) || batch.total_count < 0) {
      throw new Error("Invalid merge-queue job listing.");
    }
    if ((total !== undefined && total !== batch.total_count) ||
        batch.jobs.length !== Math.min(100, Math.max(0, batch.total_count - (page - 1) * 100))) {
      throw new Error("Incomplete merge-queue job listing.");
    }
    total = batch.total_count;
    jobs.push(...batch.jobs);
    if (page * 100 >= total) return jobs;
  }
  throw new Error("Incomplete merge-queue job listing.");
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const requireReceipt = process.argv.includes("--require");
  try {
    const token = process.env.GITHUB_TOKEN;
    if (!token || process.env.GITHUB_REPOSITORY !== repository || process.env.GITHUB_REF !== "refs/heads/master") {
      throw new Error("Canonical master merge-queue receipt context required.");
    }
    let receipt;
    if (process.env.GITHUB_EVENT_NAME === "push") {
      const timeoutMs = 2 * 60_000;
      const deadline = Date.now() + timeoutMs;
      const api = createActionsReader({
        token,
        tokenSource: process.env.GITHUB_TOKEN_SOURCE,
        deadlineAt: () => deadline,
        maxRetryAfterMs: timeoutMs,
      });
      try {
        receipt = await readMergeGroupVerification(process.env.GITHUB_SHA, api);
      } catch (error) {
        if (requireReceipt) throw error;
        console.log(`::warning title=Merge-queue receipt unavailable::${error.message} Falling back to full release verification.`);
      }
    }
    if (requireReceipt && !receipt) {
      throw new Error(`No verified exact-SHA merge-queue receipt found for ${process.env.GITHUB_SHA}.`);
    }
    const verified = Boolean(receipt);
    if (verified) {
      const msg = `Verified exact-SHA merge-queue receipt for ${receipt.sha}: https://github.com/${repository}/actions/runs/${receipt.runId}/attempts/${receipt.attempt}`;
      console.log(msg);
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${msg}\n`);
    } else {
      console.log("No verified exact-SHA merge-queue receipt; running full release verification.");
    }
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `verified=${verified}\nrun_id=${receipt?.runId ?? ""}\nattempt=${receipt?.attempt ?? ""}\n`,
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
