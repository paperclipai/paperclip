const TRANSIENT_READ_STATUSES = new Set([408, 425, 500, 502, 503, 504]);
const rateResources = new Set(["core", "search", "code_search", "graphql", "integration_manifest", "actions_runner_registration"]);
const knownTokenSources = new Set(["github.token", "release-ci-reader"]);

function rateLimited(response) {
  return response.status === 429 || (response.status === 403 &&
    (response.headers?.get?.("retry-after") != null || response.headers?.get?.("x-ratelimit-remaining") === "0"));
}

function numericHeader(response, name) {
  const value = response.headers?.get?.(name);
  if (!/^\d+$/.test(value ?? "")) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function quota(response, tokenSource) {
  const seconds = numericHeader(response, "x-ratelimit-reset");
  const reset = seconds !== undefined && seconds <= 8_640_000_000_000 ? seconds * 1000 : undefined;
  const resource = response.headers?.get?.("x-ratelimit-resource");
  return { status: response.status, credential: knownTokenSources.has(tokenSource) ? tokenSource : "configured credential",
    ...(rateResources.has(resource) ? { resource } : {}),
    limit: numericHeader(response, "x-ratelimit-limit"), remaining: numericHeader(response, "x-ratelimit-remaining"), reset };
}

export class GitHubActionsRateLimitError extends Error {
  constructor(details) {
    const fields = [`HTTP ${details.status}`, `credential: ${details.credential}`];
    for (const name of ["resource", "limit", "remaining"]) if (details[name] !== undefined) fields.push(`${name}: ${details[name]}`);
    if (details.reset !== undefined) fields.push(`reset: ${new Date(details.reset).toISOString()}`);
    super(`GitHub API rate limited (${fields.join("; ")}).`);
    this.name = "GitHubActionsRateLimitError";
  }
}

function retryAfterMs(response, now) {
  const raw = response.headers?.get?.("retry-after");
  const parsed = raw == null || raw.trim() === "" ? NaN : /^\d+(?:\.\d+)?$/.test(raw) ? now + Number(raw) * 1000 : Date.parse(raw);
  return Number.isFinite(parsed) && parsed > now ? parsed - now : undefined;
}

function quotaWait(response, details, now, attempt) {
  const retryAfter = retryAfterMs(response, now);
  const resetWait = details.remaining === 0 && details.reset !== undefined && details.reset > now ? details.reset - now + 1000 : undefined;
  return Math.max(retryAfter ?? 0, resetWait ?? 0) || 60_000 * 2 ** (attempt - 1);
}

export function createActionsReader({
  token, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts = 4, backoffMs = 1_000, log = console.log,
  now = Date.now, deadlineAt = () => Infinity, maxRetryAfterMs = 15 * 60_000, tokenSource,
  fallbackToken, fallbackTokenSource = "github.token",
} = {}) {
  const cached = new Map();
  let activeToken = token;
  let activeTokenSource = tokenSource;
  let fellBack = false;
  return async (path, options = {}) => {
    const bypassCache = Boolean(options?.bypassCache);
    const deadline = Math.min(deadlineAt(), now() + maxRetryAfterMs);
    for (let attempt = 1; ; attempt += 1) {
      const waitMs = backoffMs * attempt;
      const retryable = delay => attempt < attempts && now() + delay < Math.min(deadline, deadlineAt());
      let response;
      try {
        const etag = bypassCache ? undefined : cached.get(path)?.etag;
        response = await fetchImpl(`https://api.github.com${path}`, {
          headers: {
            Authorization: `Bearer ${activeToken}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
            ...(etag ? { "If-None-Match": etag } : {}),
          },
          signal: AbortSignal.timeout(30_000), redirect: "error",
        });
      } catch (cause) {
        if (!retryable(waitMs)) throw new Error(`GitHub Actions read failed: ${cause.message}`);
        log(`GitHub Actions read failed (${cause.message}); retrying (${attempt}/${attempts - 1}).`);
        await sleep(waitMs);
        continue;
      }
      if (response.status === 304 && !bypassCache && cached.has(path)) return structuredClone(cached.get(path).body);
      if (response.ok) {
        try {
          const body = await response.json();
          const etag = response.headers?.get?.("etag");
          if (etag) cached.set(path, { etag, body: structuredClone(body) });
          else cached.delete(path);
          return body;
        } catch (cause) {
          if (!retryable(waitMs)) throw new Error(`GitHub Actions read failed: ${cause.message}`);
          log(`GitHub Actions read body failed (${cause.message}); retrying (${attempt}/${attempts - 1}).`);
          await sleep(waitMs);
          continue;
        }
      }
      void response.body?.cancel().catch(() => {});
      if (response.status === 401 && !fellBack && fallbackToken && fallbackToken !== activeToken) {
        fellBack = true;
        activeToken = fallbackToken;
        activeTokenSource = fallbackTokenSource;
        attempt -= 1;
        log("GitHub Actions read token expired (HTTP 401); falling back to job token.");
        continue;
      }
      if (rateLimited(response)) {
        const details = quota(response, activeTokenSource);
        const error = new GitHubActionsRateLimitError(details);
        const delay = quotaWait(response, details, now(), attempt);
        if (!retryable(delay)) throw error;
        log(`${error.message} Waiting ${Math.ceil(delay / 1000)}s before retry ${attempt}/${attempts - 1}.`);
        await sleep(delay);
        continue;
      }
      const delay = Math.max(waitMs, retryAfterMs(response, now()) ?? 0);
      if (!TRANSIENT_READ_STATUSES.has(response.status) || !retryable(delay)) {
        throw Object.assign(new Error(`GitHub Actions read failed (HTTP ${response.status}).`), { status: response.status });
      }
      log(`GitHub Actions read failed (HTTP ${response.status}); retrying (${attempt}/${attempts - 1}).`);
      await sleep(delay);
    }
  };
}

const DEFAULT_ATTEMPT_JOB_PER_PAGES = [25, 10, 5];

class AttemptJobsSnapshotSkewError extends Error {
  constructor(message) {
    super(message);
    this.snapshotSkew = true;
  }
}

function isGatewayTimeoutError(error) {
  return error?.status === 502 || error?.status === 504 ||
    /\bHTTP (?:502|504)\b/.test(error?.message ?? "");
}

/**
 * Paginate a workflow run attempt's jobs with bounded page sizes and automatic
 * step-down on HTTP 502/504 gateway timeouts. GitHub's jobs endpoint includes
 * all steps per job, so per_page=100 can exceed its upstream response timeout on
 * large runs. Also retries transient total_count / page-length snapshot skew
 * while GitHub Actions is materializing new jobs in an active run.
 */
export async function listAttemptJobs({
  api,
  repository,
  runId,
  attempt,
  perPages = DEFAULT_ATTEMPT_JOB_PER_PAGES,
  maxJobs = 1_000,
  requireTotal = false,
  malformedMessage = "Job listing is malformed.",
  incompleteMessage = "Job listing is incomplete.",
  snapshotRetries = 3,
  snapshotRetryDelayMs = 250,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  for (let sizeIndex = 0; sizeIndex < perPages.length; sizeIndex += 1) {
    const perPage = perPages[sizeIndex];
    const maxPages = Math.max(1, Math.ceil(maxJobs / perPage));
    for (let snapshotAttempt = 0; ; snapshotAttempt += 1) {
      const jobs = [];
      let total;
      const requestOptions = snapshotAttempt > 0 ? { bypassCache: true } : undefined;
      try {
        for (let page = 1; page <= maxPages; page += 1) {
          const path = `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=${perPage}&page=${page}`;
          const batch = requestOptions ? await api(path, requestOptions) : await api(path);
          if (!Array.isArray(batch?.jobs)) throw new Error(malformedMessage);
          if (requireTotal) {
            if (!Number.isSafeInteger(batch.total_count) || batch.total_count < 0) throw new Error(malformedMessage);
            if (batch.total_count > maxJobs) throw new Error(incompleteMessage);
            if ((total !== undefined && total !== batch.total_count) ||
                batch.jobs.length !== Math.min(perPage, Math.max(0, batch.total_count - (page - 1) * perPage))) {
              throw new AttemptJobsSnapshotSkewError(incompleteMessage);
            }
            total = batch.total_count;
            jobs.push(...batch.jobs);
            if (page * perPage >= total) return jobs;
          } else {
            jobs.push(...batch.jobs);
            if (batch.jobs.length < perPage) return jobs;
          }
        }
        throw new Error(incompleteMessage);
      } catch (error) {
        if (error instanceof AttemptJobsSnapshotSkewError && snapshotAttempt < snapshotRetries) {
          await sleep(snapshotRetryDelayMs * (snapshotAttempt + 1));
          continue;
        }
        if (isGatewayTimeoutError(error) && sizeIndex + 1 < perPages.length) break;
        throw error;
      }
    }
  }
  throw new Error(incompleteMessage);
}
