import type { IssueExecutionMonitorTarget, MonitorTargetFingerprint } from "@paperclipai/shared";

/**
 * Monitor change gate: on a scheduled monitor tick, read the watched pull or
 * merge requests and skip the agent wake while nothing it cares about moved.
 * Any read failure wakes the agent (fail open).
 */

export type MonitorFingerprintSnapshot = Record<string, MonitorTargetFingerprint>;

export type MonitorGateReason =
  | "first_check"
  | "last_attempt"
  | "timeout"
  | "head_changed"
  | "state_changed"
  | "ci_changed"
  | "reviews_changed"
  | "ci_failing"
  | "base_changed"
  | "unchanged";

export interface MonitorGateDecision {
  action: "wake" | "skip";
  reason: MonitorGateReason;
}

export interface MonitorFingerprintProvider {
  fingerprint(target: IssueExecutionMonitorTarget): Promise<MonitorTargetFingerprint>;
}

const DEFAULT_BASE_URLS: Record<IssueExecutionMonitorTarget["forge"], string | null> = {
  github: "https://api.github.com",
  gitlab: "https://gitlab.com",
  forgejo: null,
};

function trimSlash(url: string) {
  return url.replace(/\/+$/, "");
}

function targetBaseUrl(target: IssueExecutionMonitorTarget): string {
  const baseUrl = target.baseUrl ?? DEFAULT_BASE_URLS[target.forge];
  if (!baseUrl) throw new Error(`${target.forge} target ${target.repo}#${target.pr} needs a baseUrl`);
  return trimSlash(baseUrl);
}

/** Stable snapshot key for a target. */
export function monitorTargetKey(target: IssueExecutionMonitorTarget): string {
  const baseUrl = target.baseUrl ?? DEFAULT_BASE_URLS[target.forge] ?? "";
  return `${target.forge}|${trimSlash(baseUrl)}|${target.repo}|${target.pr}`;
}

const FAILING_CI_STATES = new Set(["failure", "error", "cancelled", "timed_out", "action_required"]);
const PENDING_CI_STATES = new Set(["pending", "running", "in_progress", "queued", "waiting", "created"]);

/** Combine individual check states into one CI verdict. */
export function combineMonitorCiStates(states: Array<string | null>): MonitorTargetFingerprint["ci"] {
  if (states.length === 0) return "none";
  if (states.some((state) => state !== null && FAILING_CI_STATES.has(state))) return "failure";
  if (states.some((state) => state === null || PENDING_CI_STATES.has(state))) return "pending";
  return "success";
}

export function decideMonitorGate(input: {
  targets: IssueExecutionMonitorTarget[];
  current: MonitorFingerprintSnapshot;
  previous: MonitorFingerprintSnapshot | null | undefined;
  nextAttemptCount: number;
  maxAttempts: number | null | undefined;
  timeoutAt: string | null | undefined;
  now: Date;
}): MonitorGateDecision {
  const keys = input.targets.map(monitorTargetKey);
  if (!input.previous || keys.some((key) => !input.previous![key])) return { action: "wake", reason: "first_check" };
  // nextAttemptCount is the current attempt + 1: this would be the final allowed wake.
  if (input.maxAttempts != null && input.nextAttemptCount >= input.maxAttempts) {
    return { action: "wake", reason: "last_attempt" };
  }
  if (input.timeoutAt && Date.parse(input.timeoutAt) <= input.now.getTime()) return { action: "wake", reason: "timeout" };

  for (const key of keys) {
    const previous = input.previous[key]!;
    const current = input.current[key];
    if (!current) return { action: "wake", reason: "first_check" };
    if (current.head !== previous.head) return { action: "wake", reason: "head_changed" };
    if (current.state !== previous.state) return { action: "wake", reason: "state_changed" };
    if (current.ci !== previous.ci) return { action: "wake", reason: "ci_changed" };
    if (current.reviews !== previous.reviews) return { action: "wake", reason: "reviews_changed" };
    if (current.state === "open" && current.ci === "failure") return { action: "wake", reason: "ci_failing" };
    if (current.base !== previous.base && current.ci !== "pending") return { action: "wake", reason: "base_changed" };
  }
  return { action: "skip", reason: "unchanged" };
}

/** Fingerprint every target; any failure fails the whole read. */
export async function fingerprintMonitorTargets(
  provider: MonitorFingerprintProvider,
  targets: IssueExecutionMonitorTarget[],
): Promise<{ ok: true; snapshot: MonitorFingerprintSnapshot } | { ok: false; error: string }> {
  try {
    const fingerprints = await Promise.all(targets.map((target) => provider.fingerprint(target)));
    const snapshot: MonitorFingerprintSnapshot = {};
    targets.forEach((target, index) => {
      snapshot[monitorTargetKey(target)] = fingerprints[index]!;
    });
    return { ok: true, snapshot };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export type MonitorFetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

type Json = Record<string, any>;

const TOKEN_ENV: Record<IssueExecutionMonitorTarget["forge"], string> = {
  github: "PAPERCLIP_MONITOR_GITHUB_TOKEN",
  gitlab: "PAPERCLIP_MONITOR_GITLAB_TOKEN",
  forgejo: "PAPERCLIP_MONITOR_FORGEJO_TOKEN",
};

const BASE_URL_ENV: Record<IssueExecutionMonitorTarget["forge"], string> = {
  github: "PAPERCLIP_MONITOR_GITHUB_BASE_URL",
  gitlab: "PAPERCLIP_MONITOR_GITLAB_BASE_URL",
  forgejo: "PAPERCLIP_MONITOR_FORGEJO_BASE_URL",
};

function urlOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function encodePath(ref: string) {
  return ref.split("/").map(encodeURIComponent).join("/");
}

const GITLAB_CI_STATES: Record<string, string> = {
  failed: "failure",
  canceled: "cancelled",
  waiting_for_resource: "pending",
  preparing: "pending",
  scheduled: "pending",
};

/**
 * Reads pull/merge requests from Forgejo, GitHub and GitLab. A forge token is
 * only sent to that forge's trusted origin (its `*_BASE_URL` env, or the public
 * default), so an agent-supplied baseUrl cannot collect it. Without a token the
 * request goes out unauthenticated.
 */
export function createForgeMonitorFingerprintProvider(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  fetchImpl: MonitorFetch = fetch as unknown as MonitorFetch,
  timeoutMs = 20_000,
): MonitorFingerprintProvider {
  function headersFor(target: IssueExecutionMonitorTarget, baseUrl: string): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const token = env[TOKEN_ENV[target.forge]]?.trim();
    const trustedOrigin = urlOrigin(env[BASE_URL_ENV[target.forge]]?.trim() || DEFAULT_BASE_URLS[target.forge]);
    if (!token || !trustedOrigin || urlOrigin(baseUrl) !== trustedOrigin) return headers;
    if (target.forge === "github") headers.Authorization = `Bearer ${token}`;
    else if (target.forge === "forgejo") headers.Authorization = `token ${token}`;
    else headers["PRIVATE-TOKEN"] = token;
    return headers;
  }

  async function getJson(url: string, headers: Record<string, string>): Promise<any> {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`GET ${url} returned HTTP ${response.status}`);
    return response.json();
  }

  async function forgejo(target: IssueExecutionMonitorTarget, baseUrl: string): Promise<MonitorTargetFingerprint> {
    const headers = headersFor(target, baseUrl);
    const api = `${baseUrl}/api/v1/repos/${target.repo}`;
    const pr: Json = await getJson(`${api}/pulls/${target.pr}`, headers);
    const head: string | null = pr.head?.sha ?? null;
    const [status, reviews, branch] = await Promise.all([
      head ? getJson(`${api}/commits/${encodeURIComponent(head)}/status`, headers) : null,
      getJson(`${api}/pulls/${target.pr}/reviews`, headers),
      getJson(`${api}/branches/${encodePath(String(pr.base?.ref ?? ""))}`, headers),
    ]);
    const statuses: Json[] = Array.isArray(status?.statuses) ? status.statuses : [];
    return {
      head,
      state: pr.merged ? "merged" : pr.state === "open" ? "open" : "closed",
      ci: combineMonitorCiStates(statuses.map((entry) => entry.status ?? null)),
      reviews: (Array.isArray(reviews) ? reviews.length : 0) + Number(pr.comments ?? 0),
      base: branch?.commit?.id ?? null,
    };
  }

  async function github(target: IssueExecutionMonitorTarget, baseUrl: string): Promise<MonitorTargetFingerprint> {
    const headers = headersFor(target, baseUrl);
    const api = `${baseUrl}/repos/${target.repo}`;
    const pr: Json = await getJson(`${api}/pulls/${target.pr}`, headers);
    const head: string | null = pr.head?.sha ?? null;
    const [checks, reviews, branch] = await Promise.all([
      head ? getJson(`${api}/commits/${encodeURIComponent(head)}/check-runs?per_page=100`, headers) : null,
      getJson(`${api}/pulls/${target.pr}/reviews?per_page=100`, headers),
      getJson(`${api}/branches/${encodePath(String(pr.base?.ref ?? ""))}`, headers),
    ]);
    const runs: Json[] = Array.isArray(checks?.check_runs) ? checks.check_runs : [];
    const states = runs
      .filter((run) => run.conclusion !== "skipped")
      .map((run) => (run.status === "completed" ? run.conclusion ?? null : "pending"));
    return {
      head,
      state: pr.merged ? "merged" : pr.state === "open" ? "open" : "closed",
      ci: combineMonitorCiStates(states),
      reviews:
        Number(pr.comments ?? 0) + Number(pr.review_comments ?? 0) + (Array.isArray(reviews) ? reviews.length : 0),
      base: branch?.commit?.sha ?? null,
    };
  }

  async function gitlab(target: IssueExecutionMonitorTarget, baseUrl: string): Promise<MonitorTargetFingerprint> {
    const headers = headersFor(target, baseUrl);
    const api = `${baseUrl}/api/v4/projects/${encodeURIComponent(target.repo)}`;
    const mr: Json = await getJson(`${api}/merge_requests/${target.pr}`, headers);
    const branch: Json = await getJson(
      `${api}/repository/branches/${encodeURIComponent(String(mr.target_branch ?? ""))}`,
      headers,
    );
    const pipelineStatus: string | undefined = mr.head_pipeline?.status;
    return {
      head: mr.sha ?? null,
      state: mr.state === "opened" ? "open" : mr.state === "merged" ? "merged" : "closed",
      ci: pipelineStatus
        ? combineMonitorCiStates([GITLAB_CI_STATES[pipelineStatus] ?? pipelineStatus])
        : "none",
      reviews: Number(mr.user_notes_count ?? 0),
      base: branch.commit?.id ?? null,
    };
  }

  return {
    async fingerprint(target) {
      const baseUrl = targetBaseUrl(target);
      if (target.forge === "forgejo") return forgejo(target, baseUrl);
      if (target.forge === "github") return github(target, baseUrl);
      return gitlab(target, baseUrl);
    },
  };
}
