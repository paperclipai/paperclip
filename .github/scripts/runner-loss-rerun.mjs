#!/usr/bin/env node
/**
 * runner-loss-rerun.mjs
 *
 * Re-runs the failed jobs of a first PR CI attempt once, re-enqueues a
 * merge-queue PR evicted after runner loss (capped at 2 auto-retries per head
 * commit), or re-runs failed jobs of a first scheduled Release (nightly)
 * attempt once when every failed or cancelled job hit runner loss or a GitHub
 * Actions internal error (and before `Publish nightly` started). Runs from
 * .github/workflows/ci-runner-loss-rerun.yml on workflow_run. It reads GitHub
 * API metadata only and never touches workflow code or artifacts.
 *
 * Local dry run against a real run (no mutation is requested):
 *   GITHUB_TOKEN=$(gh auth token) node .github/scripts/runner-loss-rerun.mjs --run-id <id> --dry-run
 */
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPOSITORY = "paperclipai/paperclip";
export const REPOSITORY_ID = 1170821064;
export const PR_WORKFLOW_PATH = ".github/workflows/pr.yml";
export const MERGE_QUEUE_WORKFLOW_PATH = ".github/workflows/merge-queue-checks.yml";
export const RELEASE_WORKFLOW_PATH = ".github/workflows/release.yml";
export const PUBLISH_NIGHTLY_JOB_NAME = "publish_nightly";
export const PUBLISH_NIGHTLY_STEP_NAME = "Publish nightly";
const POST_PUBLISH_STEP_NAMES = new Set([
  PUBLISH_NIGHTLY_STEP_NAME,
  "Push nightly tag",
  "Build Docker images for the nightly tag",
]);
export const MERGE_QUEUE_BRANCH_PATTERN = /^gh-readonly-queue\/master\/pr-([1-9]\d*)-[a-f0-9]{40}$/;
export const MAX_QUEUE_AUTO_REENQUEUES = 2;
const AUTO_REENQUEUE_ACTORS = new Set(["github-actions", "github-actions[bot]"]);

// The runner's own messages when an AWS instance disappears mid-job.
export const RUNNER_LOSS_PATTERN = /lost communication with the server|received a shutdown signal/;
// GitHub Actions platform errors when a job fails due to GitHub infrastructure.
export const GITHUB_PLATFORM_INTERNAL_ERROR_PATTERN = /GitHub Actions has encountered an internal error/i;
export const GITHUB_INTERNAL_ERROR_PATTERN = /GitHub Actions has encountered an internal error|\bInternal server error\b/i;
// `verify` and `e2e` in pr-trusted.yml only assert their `needs` results. They
// fail whenever a dependency failed and re-run with it.
export const AGGREGATE_JOBS = new Set(["ci / verify", "ci / e2e"]);
// ci-routing.yml checks the attempt's triggering actor. A bot-triggered attempt
// would move the whole run to GitHub-hosted runners, so leave it to a human.
export const GATE_JOB_PREFIX = "ci / gate / ";
export const RERUN_CONCLUSIONS = new Set(["failure", "cancelled"]);
const NIGHTLY_FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "startup_failure"]);
// A shutdown signal often reaches the check run only as one of these
// annotations; the signal itself is logged as an error line in the job log.
const CANCELLED_MESSAGES = new Set(["The operation was canceled.", "A task was canceled."]);
const isCancellation = (annotation) => CANCELLED_MESSAGES.has(annotation.message);

const QUEUE_PR_STATE_QUERY = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        id
        number
        state
        isDraft
        baseRefName
        headRefOid
        mergeQueueEntry { id state }
        autoMergeRequest { enabledAt }
        timelineItems(last: 100, itemTypes: [
          ADDED_TO_MERGE_QUEUE_EVENT,
          REMOVED_FROM_MERGE_QUEUE_EVENT,
          HEAD_REF_FORCE_PUSHED_EVENT,
          PULL_REQUEST_COMMIT
        ]) {
          pageInfo { hasPreviousPage }
          nodes {
            __typename
            ... on AddedToMergeQueueEvent { createdAt actor { login } }
            ... on RemovedFromMergeQueueEvent { createdAt reason }
            ... on HeadRefForcePushedEvent { createdAt }
            ... on PullRequestCommit { commit { oid committedDate } }
          }
        }
      }
    }
  }
`;

const ENABLE_AUTO_MERGE_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    enablePullRequestAutoMerge(input: {
      pullRequestId: $pullRequestId
      mergeMethod: SQUASH
      expectedHeadOid: $expectedHeadOid
    }) {
      pullRequest {
        number
        mergeQueueEntry { id }
        autoMergeRequest { enabledAt }
      }
    }
  }
`;

export function createGithubClient({ token, fetcher = fetch, apiUrl = "https://api.github.com" }) {
  if (!token) throw new Error("GITHUB_TOKEN is required");
  const origin = new URL(apiUrl).origin;
  const request = async (target, { method = "GET", body } = {}) => {
    const url = new URL(target, apiUrl);
    if (url.origin !== origin) throw new Error(`Refusing to call ${url.origin}`);
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetcher(url.href, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw Object.assign(
        new Error(`GitHub API ${method} ${url.pathname} failed (HTTP ${response.status})`),
        { status: response.status },
      );
    }
    return response;
  };
  return {
    json: async (target) => (await request(target)).json(),
    // Follows Link rel="next" until the last page. `field` selects the array
    // in wrapped responses such as { total_count, jobs }.
    paginate: async (target, field) => {
      const items = [];
      let totalCount;
      for (let next = target, pages = 0; next; pages += 1) {
        if (pages >= 100) throw new Error(`Too many pages for ${target}`);
        const response = await request(next);
        const body = await response.json();
        const page = field ? body[field] : body;
        if (!Array.isArray(page)) throw new Error(`Unexpected page shape for ${target}`);
        items.push(...page);
        if (field && Number.isInteger(body.total_count)) totalCount = body.total_count;
        next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
      }
      if (totalCount !== undefined && items.length !== totalCount) {
        throw new Error(`Incomplete listing for ${target}: ${items.length} of ${totalCount}`);
      }
      return items;
    },
    // Job logs answer with a redirect to a signed download URL.
    text: async (target) => (await request(target)).text(),
    post: async (target) => { await request(target, { method: "POST" }); },
    graphql: async (query, variables = {}) => {
      const response = await request("/graphql", { method: "POST", body: { query, variables } });
      const payload = await response.json();
      if (Array.isArray(payload.errors) && payload.errors.length > 0) {
        const message = payload.errors.map((error) => error.message ?? "GraphQL error").join("; ");
        throw new Error(`GitHub GraphQL failed: ${message}`);
      }
      return payload.data;
    },
  };
}

export function logShowsRunnerLoss(log) {
  return log.split("\n").some((line) => line.includes("##[error]") && RUNNER_LOSS_PATTERN.test(line));
}

export function logShowsInternalError(log) {
  return log.split("\n").some((line) => line.includes("##[error]") && GITHUB_INTERNAL_ERROR_PATTERN.test(line));
}

/**
 * Returns a refusal reason if we cannot prove `publish_nightly` has not
 * started its `Publish nightly` (or subsequent) step. Fails closed when step
 * metadata is missing, when a non-empty step list omits `Publish nightly`, or
 * when an empty step list belongs to a job that started and produced logs.
 */
export async function publishNightlyUnsafeReason(job, { readLog } = {}) {
  if (!Array.isArray(job?.steps)) {
    return "Publish nightly step metadata is unavailable; refusing automatic re-run";
  }
  if (job.steps.length === 0) {
    if (!job.started_at) return undefined;
    if (!readLog) {
      return "Publish nightly step list is empty and job logs were not checked; refusing automatic re-run";
    }
    let log;
    try {
      log = await readLog(job);
    } catch (error) {
      if (error?.status === 404 || error?.status === 410) return undefined;
      throw error;
    }
    if (log.trim() === "") return undefined;
    return "Publish nightly produced logs with an empty steps list; cannot prove Publish nightly did not start";
  }
  const hasPublishStep = job.steps.some((step) => step?.name === PUBLISH_NIGHTLY_STEP_NAME);
  if (!hasPublishStep) {
    return "Publish nightly step is missing from job steps; refusing automatic re-run";
  }
  for (const step of job.steps) {
    if (!POST_PUBLISH_STEP_NAMES.has(step?.name)) continue;
    const notStarted = step.conclusion === "skipped" || (step.status === "queued" && step.conclusion == null);
    if (!notStarted) {
      return "Publish nightly step already started; refusing automatic re-run";
    }
  }
  return undefined;
}

function isInternalErrorAnnotation(annotation) {
  const message = annotation.message ?? "";
  if (GITHUB_PLATFORM_INTERNAL_ERROR_PATTERN.test(message)) return true;
  if (!GITHUB_INTERNAL_ERROR_PATTERN.test(message)) return false;
  // Ignore `Internal server error` annotations tied to a repository source/test file.
  return !annotation.path || annotation.path === ".github";
}

/** Classifies one failed job. Logs are read only when annotations are inconclusive. */
export async function classifyJob(job, { annotations, readLog, allowInternalError = false }) {
  const failures = annotations.filter((annotation) => annotation.annotation_level === "failure");
  const isRunnerLoss = (annotation) => RUNNER_LOSS_PATTERN.test(annotation.message ?? "");
  const match = failures.find(isRunnerLoss);
  if (match) return { lost: true, evidence: firstLine(match.message) };
  if (allowInternalError) {
    const internalMatch = failures.find(isInternalErrorAnnotation);
    if (internalMatch) return { lost: true, evidence: firstLine(internalMatch.message) };
  }
  if (failures.some(isCancellation)) {
    const log = await readLog(job);
    if (logShowsRunnerLoss(log)) {
      return { lost: true, evidence: "job log: runner received a shutdown signal or lost communication" };
    }
    if (allowInternalError && logShowsInternalError(log)) {
      return { lost: true, evidence: "job log: GitHub Actions internal error" };
    }
  }
  const real = failures.find((annotation) => !isCancellation(annotation));
  if (real) return { lost: false, evidence: firstLine(real.message) };
  if (failures.length > 0) return { lost: false, evidence: `${firstLine(failures[0].message)} (no runner-loss error in the job log)` };
  if (allowInternalError && job?.conclusion === "failure") {
    let log;
    try {
      log = await readLog(job);
    } catch (error) {
      if (error?.status === 404 || error?.status === 410) {
        return { lost: true, evidence: "job failed with no annotations and no logs (GitHub Actions infrastructure abort)" };
      }
      throw error;
    }
    if (log.trim() === "") {
      return { lost: true, evidence: "job failed with no annotations and empty log (GitHub Actions infrastructure abort)" };
    }
    if (logShowsRunnerLoss(log)) {
      return { lost: true, evidence: "job log: runner received a shutdown signal or lost communication" };
    }
    if (logShowsInternalError(log)) {
      return { lost: true, evidence: "job log: GitHub Actions internal error" };
    }
  }
  return { lost: false, evidence: "no failure annotation" };
}

function firstLine(message) {
  const line = String(message).split("\n")[0];
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

export function mergeQueuePrNumber(headBranch) {
  const match = MERGE_QUEUE_BRANCH_PATTERN.exec(headBranch ?? "");
  return match ? Number(match[1]) : undefined;
}

export function eligibleRun(run) {
  if (run.repository?.full_name !== REPOSITORY || run.repository?.id !== REPOSITORY_ID) return "run is not in the canonical repository";
  if (run.event === "merge_group") {
    if (run.path !== MERGE_QUEUE_WORKFLOW_PATH) return `workflow is ${run.path}, not ${MERGE_QUEUE_WORKFLOW_PATH}`;
    if (run.status !== "completed" || run.conclusion !== "failure") {
      return `run is ${run.status}/${run.conclusion}, not completed/failure`;
    }
    if (run.run_attempt !== 1) return `run is on attempt ${run.run_attempt}; only attempt 1 is eligible`;
    if (!mergeQueuePrNumber(run.head_branch)) return `head branch ${run.head_branch} is not a canonical master merge-queue ref`;
    return undefined;
  }
  if (run.path === RELEASE_WORKFLOW_PATH) {
    if (run.event !== "schedule") return `event is ${run.event}, not schedule`;
    if (run.head_branch !== "master") return `head branch ${run.head_branch} is not master`;
    if (run.status !== "completed" || !RERUN_CONCLUSIONS.has(run.conclusion)) {
      return `run is ${run.status}/${run.conclusion}, not completed/failure or completed/cancelled`;
    }
    if (run.run_attempt !== 1) return `run is on attempt ${run.run_attempt}; only attempt 1 is re-run automatically`;
    return undefined;
  }
  if (run.path !== PR_WORKFLOW_PATH) return `workflow is ${run.path}, not ${PR_WORKFLOW_PATH}`;
  if (run.event !== "pull_request") return `event is ${run.event}, not pull_request, merge_group, or schedule`;
  if (run.status !== "completed" || !RERUN_CONCLUSIONS.has(run.conclusion)) {
    return `run is ${run.status}/${run.conclusion}, not completed/failure or completed/cancelled`;
  }
  // One automatic re-run only. A higher attempt also means someone re-ran it.
  if (run.run_attempt !== 1) return `run is on attempt ${run.run_attempt}; only attempt 1 is re-run automatically`;
  return undefined;
}

export async function nightlyStaleReason(client, run) {
  const page = await client.json(
    `/repos/${REPOSITORY}/actions/workflows/release.yml/runs?event=schedule&per_page=20`,
  );
  const runs = Array.isArray(page?.workflow_runs) ? page.workflow_runs : [];
  const newer = runs.find((candidate) => candidate.id > run.id && candidate.conclusion !== "skipped");
  if (newer) return `a newer scheduled Release run (${newer.id}) exists`;
  return undefined;
}

/**
 * Re-running an older run joins the PR's `cancel-in-progress` concurrency
 * group and would cancel newer CI. Require the run to be the latest CI for the
 * PR's current head.
 */
export async function staleReason(client, run) {
  const pulls = await client.paginate(`/repos/${REPOSITORY}/commits/${run.head_sha}/pulls?per_page=100`);
  const open = pulls.filter((pr) => pr.state === "open" && pr.base?.repo?.id === REPOSITORY_ID
    && pr.head?.repo?.id === run.head_repository?.id && pr.head?.sha === run.head_sha);
  if (open.length === 0) return "no open pull request still has this run's head commit";
  const runs = await client.paginate(
    `/repos/${REPOSITORY}/actions/workflows/pr.yml/runs?event=pull_request&head_sha=${run.head_sha}&per_page=100`,
    "workflow_runs",
  );
  const newer = runs.find((candidate) => candidate.id > run.id && candidate.conclusion !== "skipped");
  if (newer) return `a newer PR run (${newer.id}) exists for this head commit`;
  return undefined;
}

export async function queueStaleReason(client, run, prNumber, {
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  settleAttempts = 3,
  settleDelayMs = 5_000,
} = {}) {
  const [owner, name] = REPOSITORY.split("/");
  let pr;
  for (let attempt = 0; attempt < settleAttempts; attempt += 1) {
    const data = await client.graphql(QUEUE_PR_STATE_QUERY, { owner, name, number: prNumber });
    pr = data?.repository?.pullRequest;
    if (!pr) return { stale: `pull request #${prNumber} was not found` };
    // GitHub can take a couple of seconds after workflow_run completion to evict
    // an UNMERGEABLE queue entry; wait briefly only in that transitional state.
    if (pr.mergeQueueEntry?.state === "UNMERGEABLE" && attempt + 1 < settleAttempts) {
      await sleep(settleDelayMs);
      continue;
    }
    break;
  }

  if (pr.state !== "OPEN") return { stale: `PR #${prNumber} is ${pr.state}, not OPEN` };
  if (pr.isDraft) return { stale: `PR #${prNumber} is a draft` };
  if (pr.baseRefName !== "master") return { stale: `PR #${prNumber} targets ${pr.baseRefName}, not master` };
  if (!/^[a-f0-9]{40}$/.test(pr.headRefOid ?? "")) return { stale: `PR #${prNumber} has an unreadable head SHA` };
  if (pr.mergeQueueEntry) return { stale: `PR #${prNumber} is already in the merge queue (${pr.mergeQueueEntry.state})` };
  if (pr.autoMergeRequest) return { stale: `PR #${prNumber} already has auto-merge enabled` };

  const nodes = pr.timelineItems?.nodes ?? [];
  const hasPreviousPage = pr.timelineItems?.pageInfo?.hasPreviousPage === true;
  let lastResetIndex = -1;
  for (let index = 0; index < nodes.length; index += 1) {
    const type = nodes[index]?.__typename;
    if (type === "PullRequestCommit" || type === "HeadRefForcePushedEvent") {
      lastResetIndex = index;
    }
  }
  if (lastResetIndex === -1 && hasPreviousPage) {
    return { stale: `PR #${prNumber} timeline history is incomplete before the latest head change` };
  }

  const runCreatedAt = Date.parse(run.created_at ?? "");
  if (!Number.isFinite(runCreatedAt)) {
    return { stale: `run ${run.id} has an unreadable created_at timestamp` };
  }

  if (lastResetIndex >= 0) {
    const resetNode = nodes[lastResetIndex];
    const resetTime = Date.parse(
      resetNode.__typename === "PullRequestCommit" ? (resetNode.commit?.committedDate ?? "") : (resetNode.createdAt ?? ""),
    );
    if (Number.isFinite(resetTime) && resetTime > runCreatedAt) {
      return { stale: `PR #${prNumber} received a newer commit or force-push after run ${run.id} started` };
    }
  }

  const sinceLatestCommit = nodes.slice(lastResetIndex + 1);
  const queueEvents = sinceLatestCommit.filter((node) =>
    node?.__typename === "AddedToMergeQueueEvent" || node?.__typename === "RemovedFromMergeQueueEvent");
  if (queueEvents.length < 2) {
    return { stale: `PR #${prNumber} has no completed merge-queue attempt for its current head commit` };
  }
  const lastQueueEvent = queueEvents[queueEvents.length - 1];
  const lastAddedEvent = queueEvents[queueEvents.length - 2];
  if (lastQueueEvent.__typename !== "RemovedFromMergeQueueEvent" || lastAddedEvent.__typename !== "AddedToMergeQueueEvent") {
    return { stale: `PR #${prNumber}'s latest queue events are not a matching enqueue/eviction pair` };
  }
  if (lastQueueEvent.reason !== "failed_checks") {
    return { stale: `PR #${prNumber} left the merge queue with reason ${lastQueueEvent.reason}, not failed_checks` };
  }
  const addedAt = Date.parse(lastAddedEvent.createdAt ?? "");
  const removedAt = Date.parse(lastQueueEvent.createdAt ?? "");
  if (!Number.isFinite(addedAt) || !Number.isFinite(removedAt)) {
    return { stale: `PR #${prNumber} has unreadable merge-queue event timestamps` };
  }
  if (removedAt < runCreatedAt) {
    return { stale: `PR #${prNumber}'s latest queue eviction predates run ${run.id}` };
  }
  if (addedAt > runCreatedAt) {
    return { stale: `PR #${prNumber} was re-enqueued after run ${run.id} started` };
  }

  // Also ensure no newer Merge queue checks run exists for this PR.
  const queueRunsPage = await client.json(
    `/repos/${REPOSITORY}/actions/workflows/merge-queue-checks.yml/runs?event=merge_group&per_page=100`,
  );
  const queueRuns = Array.isArray(queueRunsPage?.workflow_runs) ? queueRunsPage.workflow_runs : [];
  const newerQueueRun = queueRuns.find((candidate) =>
    candidate.id > run.id && candidate.conclusion !== "skipped" && mergeQueuePrNumber(candidate.head_branch) === prNumber);
  if (newerQueueRun) {
    return { stale: `a newer merge-queue run (${newerQueueRun.id}) exists for PR #${prNumber}` };
  }

  const autoReenqueues = queueEvents.filter((event) =>
    event.__typename === "AddedToMergeQueueEvent" && AUTO_REENQUEUE_ACTORS.has(event.actor?.login)).length;
  if (autoReenqueues >= MAX_QUEUE_AUTO_REENQUEUES) {
    return { stale: `PR #${prNumber} already reached the ${MAX_QUEUE_AUTO_REENQUEUES} automatic merge-queue re-enqueue limit for this head commit` };
  }

  return { stale: undefined, pr: { id: pr.id, number: pr.number, headRefOid: pr.headRefOid } };
}

export async function decide(client, run, options = {}) {
  const mode = run.event === "merge_group"
    ? "requeue"
    : run.path === RELEASE_WORKFLOW_PATH
      ? "rerun_nightly"
      : "rerun";
  const decision = { runId: run.id, attempt: run.run_attempt, mode, rerun: false, requeue: false, jobs: [] };
  const ineligible = eligibleRun(run);
  if (ineligible) return { ...decision, reason: ineligible };

  const jobs = await client.paginate(`/repos/${REPOSITORY}/actions/runs/${run.id}/attempts/1/jobs?per_page=100`, "jobs");
  const failedConclusions = mode === "rerun_nightly" ? NIGHTLY_FAILED_CONCLUSIONS : RERUN_CONCLUSIONS;
  const allFailed = jobs.filter((job) => failedConclusions.has(job.conclusion));
  const failedSuites = allFailed.filter((job) => !AGGREGATE_JOBS.has(job.name));
  const failed = failedSuites.length > 0 ? failedSuites : allFailed;
  if (failed.length === 0) {
    return {
      ...decision,
      reason: "no failed jobs found",
    };
  }

  let prNumber;
  if (mode === "requeue") {
    prNumber = mergeQueuePrNumber(run.head_branch);
    const before = await queueStaleReason(client, run, prNumber, options);
    if (before.stale) return { ...decision, reason: before.stale };
  } else if (mode === "rerun_nightly") {
    const staleBefore = await nightlyStaleReason(client, run);
    if (staleBefore) return { ...decision, reason: staleBefore };
  } else {
    const staleBefore = await staleReason(client, run);
    if (staleBefore) return { ...decision, reason: staleBefore };
  }

  for (const job of failed) {
    let cachedLogPromise;
    const readLog = (entry) => {
      cachedLogPromise ??= client.text(`/repos/${REPOSITORY}/actions/jobs/${entry.id}/logs`);
      return cachedLogPromise;
    };
    if (mode === "rerun_nightly") {
      if (job.conclusion === "timed_out") {
        decision.jobs.push({ id: job.id, name: job.name, lost: false, evidence: "job timed out" });
        continue;
      }
      if (job.name === PUBLISH_NIGHTLY_JOB_NAME) {
        const unsafeReason = await publishNightlyUnsafeReason(job, { readLog });
        if (unsafeReason) {
          decision.jobs.push({ id: job.id, name: job.name, lost: false, evidence: unsafeReason });
          continue;
        }
      }
    }
    if (job.name.startsWith(GATE_JOB_PREFIX)) {
      decision.jobs.push({ id: job.id, name: job.name, lost: false, evidence: "routing gate failed; a bot re-run would lose AWS routing" });
      continue;
    }
    const annotations = await client.paginate(`/repos/${REPOSITORY}/check-runs/${job.id}/annotations?per_page=100`);
    decision.jobs.push({
      id: job.id,
      name: job.name,
      ...(await classifyJob(job, { annotations, readLog, allowInternalError: mode === "rerun_nightly" })),
    });
  }

  const real = decision.jobs.filter((job) => !job.lost);
  if (real.length) {
    return {
      ...decision,
      reason: mode === "rerun_nightly"
        ? `${real.length} of ${failed.length} failed jobs did not fail from runner loss or a GitHub Actions infrastructure error`
        : `${real.length} of ${failed.length} failed jobs did not lose their runner`,
    };
  }

  if (mode === "requeue") {
    const after = await queueStaleReason(client, run, prNumber, options);
    if (after.stale) return { ...decision, reason: after.stale };
    return {
      ...decision,
      requeue: true,
      pr: after.pr,
      reason: `all ${failed.length} failed jobs lost their runner; re-enqueuing PR #${after.pr.number}`,
    };
  }

  if (mode === "rerun_nightly") {
    const stale = await nightlyStaleReason(client, run);
    if (stale) return { ...decision, reason: stale };
    return {
      ...decision,
      rerun: true,
      reason: `all ${failed.length} failed jobs failed from runner loss or a GitHub Actions infrastructure error`,
    };
  }

  const stale = await staleReason(client, run);
  if (stale) return { ...decision, reason: stale };
  return { ...decision, rerun: true, reason: `all ${failed.length} failed jobs lost their runner` };
}

export function renderSummary(decision, { dryRun = false } = {}) {
  let action = "No automatic re-run";
  if (decision.mode === "requeue") {
    action = decision.requeue
      ? (dryRun ? `Would re-enqueue PR #${decision.pr?.number} (dry run)` : `Re-enqueued PR #${decision.pr?.number}`)
      : "No automatic re-enqueue";
  } else if (decision.rerun) {
    action = dryRun ? "Would re-run failed jobs (dry run)" : "Re-ran failed jobs";
  }
  const lines = [
    "### CI runner-loss re-run", "",
    `**${action}** for run ${decision.runId} attempt ${decision.attempt}: ${decision.reason}.`, "",
  ];
  if (decision.jobs.length) {
    const statusHeader = decision.mode === "rerun_nightly" ? "Infra fault" : "Runner lost";
    lines.push(`| Job | ${statusHeader} | Evidence |`, "| --- | --- | --- |");
    for (const job of decision.jobs) {
      lines.push(`| ${escapeCell(job.name)} | ${job.lost ? "yes" : "no"} | ${escapeCell(job.evidence)} |`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

const escapeCell = (value) => String(value).replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");

export async function main({ env = process.env, argv = process.argv.slice(2), fetcher = fetch, log = console.log, settleDelayMs } = {}) {
  const dryRun = argv.includes("--dry-run");
  const argRunId = argv[argv.indexOf("--run-id") + 1];
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : undefined;
  const runId = argv.includes("--run-id") ? argRunId : event?.workflow_run?.id;
  if (!/^[1-9]\d*$/.test(String(runId))) throw new Error("Provide --run-id or a workflow_run event");
  const client = createGithubClient({ token: env.GITHUB_TOKEN, fetcher });

  // Read the run's current state rather than the event snapshot: its attempt
  // number is above 1 if anyone re-ran it after this event was queued.
  const run = await client.json(`/repos/${REPOSITORY}/actions/runs/${runId}`);
  const decision = await decide(client, run, settleDelayMs === undefined ? undefined : { settleDelayMs });
  if (decision.rerun && !dryRun) {
    await client.post(`/repos/${REPOSITORY}/actions/runs/${run.id}/rerun-failed-jobs`);
  } else if (decision.requeue && !dryRun) {
    await client.graphql(ENABLE_AUTO_MERGE_MUTATION, {
      pullRequestId: decision.pr.id,
      expectedHeadOid: decision.pr.headRefOid,
    });
  }
  const summary = renderSummary(decision, { dryRun });
  log(summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  return decision;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
