import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildTrace, normalizeChecks, pendingChecks, traceUrl } from "./trace.mjs";
import {
  associatedOwnerPr,
  associatedProfilePr,
  authorizedActors,
  exportMode,
  repository,
  repositoryId,
  sampleRate,
  trustedOwnerIds,
} from "./authorize.mjs";

const repoPath = `/repos/${repository}`;
const allowedPaginationPrefixes = [`${repoPath}/`, `/repositories/${repositoryId}/`];
const maxBytes = 32 * 1024 * 1024;
// Full-suite PR runs carry 85+ jobs with nested step payloads; 50- and 100-job
// pages can exceed GitHub's ~10s REST gateway timeout (HTTP 502) on multi-attempt
// runs, whereas 30-job per-page requests stay around 4.5-5s and retry individually.
export const runJobsPageSize = 30;
const transientGhPattern = /HTTP 50[0234]|HTTP 52[0-4]|Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error|ECONNRESET|ETIMEDOUT|TLS handshake|unexpected EOF|connection reset|timed out|temporary failure/i;
const syncSleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const defaultSyncSleep = (ms) => { Atomics.wait(syncSleepBuffer, 0, 0, Math.max(0, ms)); };

export function ghWithRetry(
  args,
  {
    run = (ghArgs) => execFileSync("gh", ["api", ...ghArgs], { maxBuffer: maxBytes, timeout: 60_000 }),
    sleep = defaultSyncSleep,
    maxRetries = 3,
    baseDelayMs = 1000,
  } = {},
) {
  let attempt = 0;
  while (true) {
    try {
      return run(args);
    } catch (error) {
      const stderrText = `${error?.stderr?.toString?.() ?? ""}\n${error?.message ?? ""}`;
      if (attempt >= maxRetries || error?.signal || error?.killed || !transientGhPattern.test(stderrText)) {
        throw error;
      }
      attempt += 1;
      sleep(Math.min(30_000, baseDelayMs * 2 ** (attempt - 1)));
    }
  }
}

const gh = (args) => ghWithRetry(args);
const get = (endpoint) => JSON.parse(gh([endpoint]).toString());
const pages = (endpoint, field) => JSON.parse(gh(["--paginate", "--slurp", endpoint]).toString())
  .flatMap((page) => field ? page[field] : page);

export function fetchAttemptJobs(runId, attempt, getPage = get, pageSize = runJobsPageSize) {
  const jobs = [];
  for (let page = 1; ; page += 1) {
    const response = getPage(`${repoPath}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=${pageSize}&page=${page}`);
    const batch = Array.isArray(response?.jobs) ? response.jobs : [];
    jobs.push(...batch);
    if (batch.length < pageSize) break;
  }
  return jobs;
}

function nextLink(header) {
  if (!header) return undefined;
  const match = header.match(/<([^>]+)>;\s*rel="next"/);
  if (!match?.[1]) return undefined;
  try {
    const parsed = new URL(match[1]);
    if (
      parsed.origin !== "https://api.github.com" ||
      !allowedPaginationPrefixes.some((prefix) => parsed.pathname.startsWith(prefix))
    ) {
      throw new Error(`Refusing unexpected pagination URL: ${parsed.origin}${parsed.pathname}`);
    }
    return parsed.toString();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Refusing unexpected pagination URL:")) throw error;
    throw new Error("Refusing malformed pagination URL");
  }
}

function rateLimitDelayMs(response, now, attempt, isRateLimited) {
  const rawRetryAfter = response.headers?.get?.("retry-after");
  const retryAfterTarget = rawRetryAfter == null || rawRetryAfter.trim() === ""
    ? NaN
    : /^\d+(?:\.\d+)?$/.test(rawRetryAfter) ? now + Number(rawRetryAfter) * 1000 : Date.parse(rawRetryAfter);
  const retryAfter = Number.isFinite(retryAfterTarget) && retryAfterTarget > now ? retryAfterTarget - now : undefined;
  const rawReset = response.headers?.get?.("x-ratelimit-reset");
  const resetSeconds = /^\d+$/.test(rawReset ?? "") ? Number(rawReset) : undefined;
  const resetWait = response.headers?.get?.("x-ratelimit-remaining") === "0" && resetSeconds !== undefined && resetSeconds * 1000 > now
    ? resetSeconds * 1000 - now + 1000
    : undefined;
  const headerWait = Math.max(retryAfter ?? 0, resetWait ?? 0);
  if (headerWait > 0) return headerWait;
  return isRateLimited ? 60_000 * 2 ** (attempt - 1) : Math.min(60_000, 1000 * 2 ** (attempt - 1));
}

export function createEtagPaginatedClient({
  token,
  fetchImpl = fetch,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  attempts = 4,
  maxPages = 100,
  maxWaitMs = 5 * 60_000,
  deadlineAt = () => Infinity,
} = {}) {
  const cached = new Map();
  const transient = new Set([408, 425, 500, 502, 503, 504]);

  async function fetchJson(url) {
    const requestDeadline = Math.min(deadlineAt(), now() + maxWaitMs);
    for (let attempt = 1; ; attempt += 1) {
      const entry = cached.get(url);
      const response = await fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(entry?.etag ? { "If-None-Match": entry.etag } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 304 && entry) {
        return { body: structuredClone(entry.body), next: entry.next };
      }
      if (response.ok) {
        const body = await response.json();
        const etag = response.headers?.get?.("etag");
        const next = nextLink(response.headers?.get?.("link"));
        if (etag) cached.set(url, { etag, body: structuredClone(body), next });
        else cached.delete(url);
        return { body, next };
      }
      void response.body?.cancel?.().catch(() => {});
      const isRateLimited = response.status === 429 || (response.status === 403 && (
        response.headers?.get?.("retry-after") != null ||
        response.headers?.get?.("x-ratelimit-remaining") === "0"
      ));
      if ((isRateLimited || transient.has(response.status)) && attempt < attempts) {
        const current = now();
        const waitMs = rateLimitDelayMs(response, current, attempt, isRateLimited);
        if (current + waitMs < Math.min(requestDeadline, deadlineAt())) {
          await pause(waitMs);
          continue;
        }
      }
      throw new Error(`GitHub API request failed (HTTP ${response.status}) for ${url}`);
    }
  }

  return async function fetchPages(endpoint, field) {
    const items = [];
    let url = `https://api.github.com${endpoint}`;
    for (let pages = 0; url; pages += 1) {
      if (pages >= maxPages) throw new Error(`Refusing excessive pagination (${maxPages} pages) for ${endpoint}`);
      const { body, next } = await fetchJson(url);
      const pageItems = field ? body[field] : body;
      if (Array.isArray(pageItems)) items.push(...pageItems);
      url = next;
    }
    return items;
  };
}

export function resolveHoneycombConfig(env = process.env, { dryRun = false } = {}) {
  const dataset = env.HONEYCOMB_CI_DATASET?.trim() || "";
  const team = env.HONEYCOMB_TEAM?.trim() || "";
  const environment = env.HONEYCOMB_ENVIRONMENT?.trim() || "";
  if (!dryRun && !dataset) throw new Error("HONEYCOMB_CI_DATASET is not configured");
  return { dataset, team, environment };
}

export async function sendEvents(events, apiKey, dataset, fetcher = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  if (!apiKey) throw new Error("HONEYCOMB_CI_API_KEY is not configured");
  if (!dataset) throw new Error("HONEYCOMB_CI_DATASET is not configured");
  const transient = new Set([429, 500, 502, 503, 504]);
  for (let offset = 0; offset < events.length; offset += 250) {
    let pending = events.slice(offset, offset + 250);
    for (let attempt = 0; pending.length; attempt += 1) {
      if (attempt >= 8) throw new Error(`Honeycomb did not accept ${pending.length} spans after retries`);
      const response = await fetcher(`https://api.honeycomb.io/1/batch/${encodeURIComponent(dataset)}`, {
        method: "POST", headers: { "X-Honeycomb-Team": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(pending), redirect: "error", signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        if (!transient.has(response.status)) throw new Error(`Honeycomb export failed (HTTP ${response.status})`);
        await pause(Math.min(30_000, 1000 * 2 ** attempt));
        continue;
      }
      const results = await response.json();
      if (!Array.isArray(results) || results.length !== pending.length) {
        throw new Error("Honeycomb returned an unexpected batch response");
      }
      const rejected = results.flatMap((result, index) => result.status === 202 ? [] : [{ event: pending[index], status: result.status }]);
      const permanent = rejected.find(({ status }) => !transient.has(status));
      if (permanent) throw new Error(`Honeycomb rejected ${rejected.length} spans (status ${permanent.status})`);
      pending = rejected.map(({ event }) => event);
      if (pending.length) await pause(Math.min(30_000, 1000 * 2 ** attempt));
    }
    // The full suite can exceed Honeycomb's burst allowance. Leave capacity
    // for the team's other telemetry rather than exhausting it in one export.
    if (offset + 250 < events.length) await pause(1000);
  }
}

// Reviews and scans from outside apps can outlast the workflow. Wait a bounded
// time so the trace records how long they took; whatever is still running
// after that is reported as pending instead of holding the export open.
export async function settledChecks(run, load, { waitMs = 15 * 60_000, intervalMs = 30_000,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now } = {}) {
  // The deadline is on the wall clock, so slow GitHub responses count against it.
  const deadline = now() + waitMs;
  let checks = await load();
  while (now() < deadline && pendingChecks(run, checks).length) {
    await pause(Math.min(intervalMs, deadline - now()));
    checks = await load();
  }
  return checks;
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name) => args.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
  const event = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) : null;
  const runId = event?.workflow_run?.id ?? arg("--run-id");
  const attempt = event?.workflow_run?.run_attempt ?? arg("--attempt");
  if (!/^\d+$/.test(String(runId)) || !/^[1-9]\d*$/.test(String(attempt))) {
    throw new Error("Provide --run-id and --attempt, or a workflow_run event");
  }
  const run = get(`${repoPath}/actions/runs/${runId}/attempts/${attempt}`);
  if (run.repository?.full_name !== repository || run.event !== "pull_request"
    || run.path !== ".github/workflows/pr.yml" || run.status !== "completed") {
    throw new Error("Only completed main PR workflow attempts can be profiled");
  }
  // GitHub often leaves workflow_run.pull_requests empty for fork PRs. Resolve
  // association through the head commit, then validate repo and exact head.
  const pulls = pages(`${repoPath}/commits/${run.head_sha}/pulls?per_page=100`);
  const historical = args.includes("--historical");
  if (historical && process.env.GITHUB_ACTIONS) throw new Error("Historical export is a local-only operation");
  const ownerIds = historical ? [] : trustedOwnerIds(get);
  if (process.env.GITHUB_ACTIONS) {
    const exporterId = process.env.GITHUB_RUN_ID;
    const exporterAttempt = process.env.GITHUB_RUN_ATTEMPT;
    if (!/^\d+$/.test(exporterId) || !/^[1-9]\d*$/.test(exporterAttempt)) throw new Error("Invalid exporter run identity");
    const exporter = get(`${repoPath}/actions/runs/${exporterId}/attempts/${exporterAttempt}`);
    if (!authorizedActors(exporter, ownerIds)) {
      console.log("Exporter actor is not a CI CODEOWNER; no data exported.");
      return;
    }
  }
  // The run name snapshots label selection at dispatch. A label added while
  // an ordinary run finishes must not retroactively select that earlier run;
  // such a run is exported only if its run number is in the sample.
  const mode = historical ? "historical" : exportMode(run);
  if (!mode) {
    console.log("This attempt was not selected for profiling; no data exported.");
    return;
  }
  const pr = mode === "label" ? associatedProfilePr(run, pulls, ownerIds)
    : mode === "sampled" ? associatedOwnerPr(run, pulls, ownerIds) : undefined;
  if (!pr && !historical) {
    console.log("No CODEOWNERS-authorized PR at this revision; no data exported.");
    return;
  }
  const jobs = fetchAttemptJobs(runId, attempt);
  // Sampled runs wrote no timing artifacts, so none are read.
  const artifacts = mode === "sampled" ? [] : pages(`${repoPath}/actions/runs/${runId}/artifacts?per_page=100`, "artifacts")
    .filter((artifact) => artifact.name.startsWith(`ci-profile-${attempt}-`));
  if (!/^[a-f\d]{40}$/.test(run.head_sha)) throw new Error("Invalid head commit");
  const settleWaitMs = args.includes("--dry-run") ? 0 : 15 * 60_000;
  const settleDeadline = Date.now() + (settleWaitMs || 60_000);
  const pollToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const pollPages = pollToken
    ? createEtagPaginatedClient({ token: pollToken, deadlineAt: () => settleDeadline })
    : (endpoint, field) => Promise.resolve(pages(endpoint, field));
  const loadChecks = async () => normalizeChecks(run, {
    checkRuns: await pollPages(`${repoPath}/commits/${run.head_sha}/check-runs?per_page=100`, "check_runs"),
    statuses: await pollPages(`${repoPath}/commits/${run.head_sha}/statuses?per_page=100`),
    workflowRuns: await pollPages(`${repoPath}/actions/runs?head_sha=${run.head_sha}&per_page=100`, "workflow_runs"),
  });
  const checks = await settledChecks(run, loadChecks, { waitMs: settleWaitMs });
  const directory = mkdtempSync(path.join(tmpdir(), "paperclip-ci-export-"));
  const records = [];
  let bytes = 0;
  try {
    for (const artifact of artifacts) {
      if (artifact.expired || artifact.size_in_bytes > maxBytes) throw new Error("Timing artifact is expired or too large");
      const archive = path.join(directory, `${artifact.id}.zip`);
      writeFileSync(archive, gh([`${repoPath}/actions/artifacts/${artifact.id}/zip`]));
      const decoded = execFileSync("python3", [fileURLToPath(new URL("./read-artifact.py", import.meta.url)), archive], {
        encoding: "utf8", maxBuffer: maxBytes, timeout: 30_000,
      });
      bytes += Buffer.byteLength(decoded);
      if (bytes > 128 * 1024 * 1024) throw new Error("Run timing artifacts exceed 128 MiB; refusing to truncate the trace");
      for (const line of decoded.trim().split("\n").filter(Boolean)) records.push(JSON.parse(line));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  const trace = buildTrace(run, jobs, records, {
    sampleRate: mode === "sampled" ? sampleRate : 1, checks, testDetail: mode !== "sampled",
  });
  trace.events[0].data["ci.profile_source"] = mode;
  if (pr) trace.events[0].data["ci.pr_number"] = pr.number;
  const dryRun = args.includes("--dry-run");
  const { dataset, team, environment } = resolveHoneycombConfig(process.env, { dryRun });
  const url = team && environment && dataset ? traceUrl(team, environment, dataset, trace) : null;
  if (arg("--output")) writeFileSync(arg("--output"), JSON.stringify(trace, null, 2));
  if (!dryRun) {
    // Publish the completed root only after every child has been accepted.
    // A failed partial export must not advertise complete coverage.
    await sendEvents(trace.events.slice(1), process.env.HONEYCOMB_CI_API_KEY, dataset);
    await sendEvents([trace.events[0]], process.env.HONEYCOMB_CI_API_KEY, dataset);
  }
  const summary = [
    `### CI profile${pr ? ` for PR #${pr.number}` : " (historical job/step baseline)"}`,
    ...(url ? ["", `[Open the full CI waterfall in Honeycomb](${url})`] : ["", `Trace ID: \`${trace.traceId}\``]),
    "", `${trace.jobCount} jobs · ${(trace.wallMs / 1000).toFixed(1)} seconds elapsed · ${trace.events.length} spans`,
    "", `${trace.checkCount} outside checks · ${(trace.windowMs / 1000).toFixed(1)} seconds until the last one finished`,
    ...(mode === "sampled" ? ["", `Sampled run (1 in ${sampleRate}): job and step timings, without per-test detail.`] : []),
    "", `GitHub run: ${run.html_url}/attempts/${attempt}`, "",
    ...trace.warnings.map((warning) => `- ${warning}`),
    "", "The workflow root measures elapsed time. Parallel job durations must not be summed as elapsed time.", "",
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
