import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createActionsReader, GitHubActionsRateLimitError } from "./github-actions-reader.mjs";
import { dockerMasterAdmitJob, isWorkflowJob } from "./cloud-release-admission.mjs";

const repository = "paperclipai/paperclip";
const repositoryId = 1170821064;
const workflowFile = "docker.yml";
const workflowPath = `.github/workflows/${workflowFile}`;
const activeRunStatusList = ["in_progress", "queued", "waiting", "requested"];
const activeRunStatuses = new Set(activeRunStatusList);

export const admitJobName = dockerMasterAdmitJob;

function parseTimestamp(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isCanonicalMasterDockerRun(run, workflow) {
  return Boolean(run) &&
    run.workflow_id === workflow.id &&
    run.path === workflow.path &&
    run.repository?.id === repositoryId &&
    run.head_repository?.id === repositoryId &&
    run.repository?.full_name === repository &&
    run.head_repository?.full_name === repository &&
    run.head_branch === "master" &&
    run.event === "push" &&
    activeRunStatuses.has(run.status) &&
    Number.isSafeInteger(run.id) && run.id > 0 &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}

function isFatalReadError(error) {
  if (error instanceof GitHubActionsRateLimitError) return false;
  const message = error?.message ?? "";
  return /identity mismatch|HTTP (401|403|404)\b/.test(message);
}

async function fetchRunJobs(run, api) {
  const jobs = [];
  let total;
  for (let page = 1; page <= 10; page += 1) {
    const batch = await api(`/repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`);
    if (!Array.isArray(batch?.jobs) || !Number.isSafeInteger(batch.total_count) || batch.total_count < 0) {
      throw new Error(`Invalid job list for docker.yml run ${run.id}.`);
    }
    if ((total !== undefined && total !== batch.total_count) ||
        batch.jobs.length !== Math.min(100, Math.max(0, batch.total_count - (page - 1) * 100))) {
      throw new Error(`Incomplete job list for docker.yml run ${run.id}.`);
    }
    total = batch.total_count;
    jobs.push(...batch.jobs);
    if (page * 100 >= total) return jobs;
  }
  throw new Error(`Incomplete job list for docker.yml run ${run.id}.`);
}

export function isAdmittedMasterRun(run, jobs) {
  if (!run || !Array.isArray(jobs)) return { admitted: false, admittedAt: null };
  const workflowJobs = jobs.filter(job =>
    isWorkflowJob(job, run) &&
    job.run_id === run.id &&
    job.run_attempt === run.run_attempt,
  );
  const admitJobs = workflowJobs.filter(job => job.name === admitJobName);
  const fallbackStartedAt = parseTimestamp(run.run_started_at) ?? parseTimestamp(run.created_at);

  if (admitJobs.length > 0) {
    const succeeded = admitJobs.filter(job => job.status === "completed" && job.conclusion === "success");
    if (succeeded.length === 0) return { admitted: false, admittedAt: null };
    const completedTimestamps = succeeded
      .map(job => parseTimestamp(job.completed_at))
      .filter(ts => ts !== null);
    const admittedAt = completedTimestamps.length > 0 ? Math.max(...completedTimestamps) : fallbackStartedAt;
    return { admitted: true, admittedAt };
  }

  // Backwards-compatible with in-flight runs started before the admit job existed.
  if (workflowJobs.some(job => job.status === "in_progress" || job.status === "completed")) {
    return { admitted: true, admittedAt: fallbackStartedAt };
  }
  return { admitted: false, admittedAt: null };
}

export async function admitMasterDockerBuild({
  runId,
  api,
  maxInFlight = 2,
  staggerMs = 270_000,
  pollMs = 15_000,
  waitMs = 50 * 60_000,
  now = Date.now,
  sleep = delay,
  log = console.log,
} = {}) {
  if (!Number.isSafeInteger(runId) || runId < 1) throw new Error("Invalid current run id.");
  if (typeof api !== "function") throw new Error("Actions API reader is required.");
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) throw new Error("DOCKER_MASTER_MAX_IN_FLIGHT must be a positive integer.");
  if (!Number.isFinite(staggerMs) || staggerMs < 0) throw new Error("DOCKER_MASTER_STAGGER_SECONDS must be a non-negative number.");
  if (!Number.isFinite(pollMs) || pollMs < 1) throw new Error("Invalid poll interval.");
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error("Invalid wait timeout.");

  const deadline = now() + waitMs;
  let workflow;
  let consecutiveErrors = 0;

  while (true) {
    try {
      if (!workflow) {
        const resolved = await api(`/repos/${repository}/actions/workflows/${workflowFile}`);
        if (resolved?.path !== workflowPath || !Number.isSafeInteger(resolved.id) || resolved.id < 1) {
          throw new Error("Docker workflow identity mismatch.");
        }
        workflow = resolved;
      }

      const seenRunIds = new Set();
      const otherRuns = [];
      const addActiveRun = (run) => {
        if (!run || run.id === runId || seenRunIds.has(run.id)) return;
        if (!isCanonicalMasterDockerRun(run, workflow)) return;
        seenRunIds.add(run.id);
        otherRuns.push(run);
      };

      const recent = await api(`/repos/${repository}/actions/workflows/${workflow.id}/runs?branch=master&event=push&per_page=100`);
      if (!Array.isArray(recent?.workflow_runs) || !Number.isSafeInteger(recent.total_count) ||
          recent.total_count < 0 ||
          recent.workflow_runs.length !== Math.min(100, recent.total_count)) {
        throw new Error(`Incomplete master docker.yml run listing (${recent?.workflow_runs?.length ?? 0} returned, ${recent?.total_count ?? "unknown"} expected).`);
      }
      for (const run of recent.workflow_runs) addActiveRun(run);

      if (recent.total_count > recent.workflow_runs.length) {
        for (const status of activeRunStatusList) {
          const list = await api(`/repos/${repository}/actions/workflows/${workflow.id}/runs?branch=master&event=push&status=${status}&per_page=100`);
          if (!Array.isArray(list?.workflow_runs) || !Number.isSafeInteger(list.total_count) ||
              list.total_count < 0 || list.total_count > 100 ||
              list.workflow_runs.length !== list.total_count) {
            throw new Error(`Incomplete master docker.yml ${status} run listing (${list?.workflow_runs?.length ?? 0} returned, ${list?.total_count ?? "unknown"} expected).`);
          }
          for (const run of list.workflow_runs) addActiveRun(run);
        }
      }
      const admittedRuns = [];
      for (const run of otherRuns) {
        const jobs = await fetchRunJobs(run, api);
        const status = isAdmittedMasterRun(run, jobs);
        if (status.admitted) {
          admittedRuns.push({ runId: run.id, admittedAt: status.admittedAt });
        }
      }

      consecutiveErrors = 0;
      const currentNow = now();

      if (admittedRuns.length === 0) {
        log("No active master docker.yml builds in flight; admitting immediately.");
        return { admitted: true, activeCount: 0, elapsedMs: null };
      }

      if (admittedRuns.length < maxInFlight) {
        const newestAdmittedAt = Math.max(...admittedRuns.map(run => run.admittedAt ?? currentNow));
        const elapsedMs = Math.max(0, currentNow - newestAdmittedAt);
        if (elapsedMs >= staggerMs) {
          log(`Admitting master docker.yml build (${admittedRuns.length}/${maxInFlight} active; newest admitted ${Math.floor(elapsedMs / 1000)}s ago >= ${Math.floor(staggerMs / 1000)}s stagger).`);
          return { admitted: true, activeCount: admittedRuns.length, elapsedMs };
        }
        log(`Waiting for stagger window (${admittedRuns.length}/${maxInFlight} active; newest admitted ${Math.floor(elapsedMs / 1000)}s ago, stagger ${Math.floor(staggerMs / 1000)}s).`);
      } else {
        log(`Waiting for master docker.yml build slot (${admittedRuns.length}/${maxInFlight} active builds in flight).`);
      }
    } catch (error) {
      if (isFatalReadError(error)) throw error;
      const remaining = deadline - now();
      if (remaining <= 0) throw error;
      consecutiveErrors += 1;
      const backoffMs = Math.min(pollMs * Math.min(4, consecutiveErrors), remaining);
      log(`Transient error checking master docker.yml admission (${error.message}); retrying in ${Math.ceil(backoffMs / 1000)}s.`);
      await sleep(backoffMs);
      continue;
    }

    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for a staggered master docker.yml build slot after ${Math.round(waitMs / 1000)}s.`);
    }
    await sleep(Math.min(pollMs, remaining));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (
    process.env.GITHUB_REPOSITORY !== repository ||
    process.env.GITHUB_REF !== "refs/heads/master" ||
    process.env.GITHUB_EVENT_NAME !== "push" ||
    !process.env.GITHUB_TOKEN
  ) {
    throw new Error("Canonical master push admission context required.");
  }
  const runId = Number(process.env.GITHUB_RUN_ID);
  const rawMax = (process.env.DOCKER_MASTER_MAX_IN_FLIGHT ?? "").trim();
  const rawStagger = (process.env.DOCKER_MASTER_STAGGER_SECONDS ?? "").trim();
  const maxInFlight = Number(rawMax || "2");
  const staggerSeconds = Number(rawStagger || "270");
  const waitMs = 50 * 60_000;
  const deadline = Date.now() + waitMs;
  const api = createActionsReader({
    token: process.env.GITHUB_TOKEN,
    tokenSource: process.env.GITHUB_TOKEN_SOURCE || "github.token",
    deadlineAt: () => deadline,
    maxRetryAfterMs: waitMs,
  });
  await admitMasterDockerBuild({
    runId,
    api,
    maxInFlight,
    staggerMs: staggerSeconds * 1000,
    waitMs,
  });
}
