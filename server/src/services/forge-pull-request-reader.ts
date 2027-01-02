import type {
  IssueExecutionMonitorForge,
  IssueExecutionMonitorTarget,
  MonitorTargetFingerprint,
} from "@paperclipai/shared";

export type ForgeFetch = (
  url: string,
  init: { headers: Record<string, string>; redirect: "error"; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface ForgePullRequestReader {
  fingerprint(target: IssueExecutionMonitorTarget, options?: { signal?: AbortSignal }): Promise<MonitorTargetFingerprint>;
}

type Json = Record<string, any>;

const DEFAULT_BASE_URLS: Record<IssueExecutionMonitorForge, string | null> = {
  github: "https://api.github.com",
  gitlab: "https://gitlab.com",
  forgejo: null,
};

const TOKEN_ENV: Record<IssueExecutionMonitorForge, string> = {
  github: "PAPERCLIP_MONITOR_GITHUB_TOKEN",
  gitlab: "PAPERCLIP_MONITOR_GITLAB_TOKEN",
  forgejo: "PAPERCLIP_MONITOR_FORGEJO_TOKEN",
};

const BASE_URL_ENV: Record<IssueExecutionMonitorForge, string> = {
  github: "PAPERCLIP_MONITOR_GITHUB_BASE_URL",
  gitlab: "PAPERCLIP_MONITOR_GITLAB_BASE_URL",
  forgejo: "PAPERCLIP_MONITOR_FORGEJO_BASE_URL",
};

const REPOS_ENV: Record<IssueExecutionMonitorForge, string> = {
  github: "PAPERCLIP_MONITOR_GITHUB_REPOS",
  gitlab: "PAPERCLIP_MONITOR_GITLAB_REPOS",
  forgejo: "PAPERCLIP_MONITOR_FORGEJO_REPOS",
};

const FAILING_CI_STATES = new Set(["failure", "error", "cancelled", "timed_out", "action_required"]);
const PENDING_CI_STATES = new Set(["pending", "running", "in_progress", "queued", "waiting", "created"]);

const GITLAB_CI_STATES: Record<string, string> = {
  failed: "failure",
  canceled: "cancelled",
  waiting_for_resource: "pending",
  preparing: "pending",
  scheduled: "pending",
};

const GITHUB_PAGE_SIZE = 100;
const FORGEJO_PAGE_SIZE = 50;
const MAX_PAGES = 10;
const REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;

export function combineForgeCiStates(states: Array<string | null>): MonitorTargetFingerprint["ci"] {
  if (states.length === 0) return "none";
  if (states.some((state) => state !== null && FAILING_CI_STATES.has(state))) return "failure";
  if (states.some((state) => state === null || PENDING_CI_STATES.has(state))) return "pending";
  return "success";
}

function configuredBaseUrl(env: Record<string, string | undefined>, forge: IssueExecutionMonitorForge): string | null {
  const raw = env[BASE_URL_ENV[forge]]?.trim() || DEFAULT_BASE_URLS[forge];
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${BASE_URL_ENV[forge]} is not a URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${BASE_URL_ENV[forge]} must be an http(s) URL`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${BASE_URL_ENV[forge]} must not carry credentials, a query or a fragment`);
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

function configuredRepos(env: Record<string, string | undefined>, forge: IssueExecutionMonitorForge): string[] {
  return (env[REPOS_ENV[forge]] ?? "")
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

function repoAllowed(allowed: string[], repo: string): boolean {
  const wanted = repo.toLowerCase();
  return allowed.some((entry) =>
    entry.endsWith("/*") ? wanted.startsWith(entry.slice(0, -1)) : entry === wanted);
}

function encodePath(ref: string) {
  return ref.split("/").map(encodeURIComponent).join("/");
}

function withQuery(url: string, query: Record<string, string | number>) {
  const params = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]));
  return `${url}${url.includes("?") ? "&" : "?"}${params.toString()}`;
}

function prState(pr: Json): MonitorTargetFingerprint["state"] {
  return pr.merged ? "merged" : pr.state === "open" ? "open" : "closed";
}

export function createForgePullRequestReader(
  env: Record<string, string | undefined>,
  fetchImpl: ForgeFetch = fetch as unknown as ForgeFetch,
  requestTimeoutMs = 10_000,
): ForgePullRequestReader {
  const baseUrls = Object.fromEntries(
    (Object.keys(DEFAULT_BASE_URLS) as IssueExecutionMonitorForge[]).map((forge) => {
      try {
        return [forge, { url: configuredBaseUrl(env, forge) }];
      } catch (error) {
        return [forge, { error: error instanceof Error ? error.message : String(error) }];
      }
    }),
  ) as Record<IssueExecutionMonitorForge, { url?: string | null; error?: string }>;

  const allowedRepos = Object.fromEntries(
    (Object.keys(DEFAULT_BASE_URLS) as IssueExecutionMonitorForge[]).map((forge) => [forge, configuredRepos(env, forge)]),
  ) as Record<IssueExecutionMonitorForge, string[]>;

  function baseUrlFor(forge: IssueExecutionMonitorForge): string {
    const configured = baseUrls[forge];
    if (configured.error) throw new Error(configured.error);
    if (!configured.url) throw new Error(`${forge} monitor targets need ${BASE_URL_ENV[forge]} on the server`);
    return configured.url;
  }

  function headersFor(forge: IssueExecutionMonitorForge): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const token = env[TOKEN_ENV[forge]]?.trim();
    if (!token) return headers;
    if (forge === "github") headers.Authorization = `Bearer ${token}`;
    else if (forge === "forgejo") headers.Authorization = `token ${token}`;
    else headers["PRIVATE-TOKEN"] = token;
    return headers;
  }

  function createGetJson(headers: Record<string, string>, signal: AbortSignal | undefined) {
    return async function getJson(url: string): Promise<any> {
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      const response = await fetchImpl(url, {
        headers,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) throw new Error(`GET ${url} returned HTTP ${response.status}`);
      return response.json();
    };
  }

  async function readPages<T>(input: {
    getJson: (url: string) => Promise<any>;
    url: (page: number) => string;
    items: (body: any) => T[];
    total?: (body: any) => number | null;
    pageSize: number;
  }): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const body = await input.getJson(input.url(page));
      const items = input.items(body);
      all.push(...items);
      const total = input.total?.(body) ?? null;
      if (items.length < input.pageSize || (total !== null && all.length >= total)) return all;
    }
    throw new Error(`${input.url(1)} has more than ${MAX_PAGES} pages`);
  }

  async function forgejo(target: IssueExecutionMonitorTarget, signal?: AbortSignal): Promise<MonitorTargetFingerprint> {
    const getJson = createGetJson(headersFor("forgejo"), signal);
    const api = `${baseUrlFor("forgejo")}/api/v1/repos/${target.repo}`;
    const pr: Json = await getJson(`${api}/pulls/${target.pr}`);
    const head: string | null = pr.head?.sha ?? null;
    const [statuses, reviews, branch] = await Promise.all([
      head
        ? readPages<Json>({
          getJson,
          url: (page) => withQuery(`${api}/commits/${encodeURIComponent(head)}/status`, { page, limit: FORGEJO_PAGE_SIZE }),
          items: (body) => (Array.isArray(body?.statuses) ? body.statuses : []),
          total: (body) => (typeof body?.total_count === "number" ? body.total_count : null),
          pageSize: FORGEJO_PAGE_SIZE,
        })
        : [],
      readPages<Json>({
        getJson,
        url: (page) => withQuery(`${api}/pulls/${target.pr}/reviews`, { page, limit: FORGEJO_PAGE_SIZE }),
        items: (body) => (Array.isArray(body) ? body : []),
        pageSize: FORGEJO_PAGE_SIZE,
      }),
      getJson(`${api}/branches/${encodePath(String(pr.base?.ref ?? ""))}`),
    ]);
    return {
      head,
      state: prState(pr),
      ci: combineForgeCiStates(statuses.map((entry) => entry.status ?? null)),
      reviews: reviews.length + Number(pr.comments ?? 0),
      base: branch?.commit?.id ?? null,
    };
  }

  async function github(target: IssueExecutionMonitorTarget, signal?: AbortSignal): Promise<MonitorTargetFingerprint> {
    const getJson = createGetJson(headersFor("github"), signal);
    const api = `${baseUrlFor("github")}/repos/${target.repo}`;
    const pr: Json = await getJson(`${api}/pulls/${target.pr}`);
    const head: string | null = pr.head?.sha ?? null;
    const commit = head ? `${api}/commits/${encodeURIComponent(head)}` : null;
    const [checkRuns, statuses, reviews, branch] = await Promise.all([
      commit
        ? readPages<Json>({
          getJson,
          url: (page) => withQuery(`${commit}/check-runs`, { per_page: GITHUB_PAGE_SIZE, page }),
          items: (body) => (Array.isArray(body?.check_runs) ? body.check_runs : []),
          total: (body) => (typeof body?.total_count === "number" ? body.total_count : null),
          pageSize: GITHUB_PAGE_SIZE,
        })
        : [],
      commit
        ? readPages<Json>({
          getJson,
          url: (page) => withQuery(`${commit}/status`, { per_page: GITHUB_PAGE_SIZE, page }),
          items: (body) => (Array.isArray(body?.statuses) ? body.statuses : []),
          total: (body) => (typeof body?.total_count === "number" ? body.total_count : null),
          pageSize: GITHUB_PAGE_SIZE,
        })
        : [],
      readPages<Json>({
        getJson,
        url: (page) => withQuery(`${api}/pulls/${target.pr}/reviews`, { per_page: GITHUB_PAGE_SIZE, page }),
        items: (body) => (Array.isArray(body) ? body : []),
        pageSize: GITHUB_PAGE_SIZE,
      }),
      getJson(`${api}/branches/${encodePath(String(pr.base?.ref ?? ""))}`),
    ]);
    const states = [
      ...checkRuns
        .filter((run) => run.conclusion !== "skipped")
        .map((run) => (run.status === "completed" ? run.conclusion ?? null : "pending")),
      ...statuses.map((status) => status.state ?? null),
    ];
    return {
      head,
      state: prState(pr),
      ci: combineForgeCiStates(states),
      reviews: Number(pr.comments ?? 0) + Number(pr.review_comments ?? 0) + reviews.length,
      base: branch?.commit?.sha ?? null,
    };
  }

  async function gitlab(target: IssueExecutionMonitorTarget, signal?: AbortSignal): Promise<MonitorTargetFingerprint> {
    const getJson = createGetJson(headersFor("gitlab"), signal);
    const api = `${baseUrlFor("gitlab")}/api/v4/projects/${encodeURIComponent(target.repo)}`;
    const mr: Json = await getJson(`${api}/merge_requests/${target.pr}`);
    const branch: Json = await getJson(`${api}/repository/branches/${encodeURIComponent(String(mr.target_branch ?? ""))}`);
    const pipelineStatus: string | undefined = mr.head_pipeline?.status;
    return {
      head: mr.sha ?? null,
      state: mr.state === "opened" ? "open" : mr.state === "merged" ? "merged" : "closed",
      ci: pipelineStatus ? combineForgeCiStates([GITLAB_CI_STATES[pipelineStatus] ?? pipelineStatus]) : "none",
      reviews: Number(mr.user_notes_count ?? 0),
      base: branch.commit?.id ?? null,
    };
  }

  return {
    async fingerprint(target, options) {
      const segments = target.repo.split("/");
      if (
        segments.length < 2
        || !segments.every((segment) => REPO_SEGMENT.test(segment) && segment !== "." && segment !== "..")
        || !Number.isInteger(target.pr)
        || target.pr < 1
      ) {
        throw new Error(`invalid ${target.forge} target ${target.repo}#${target.pr}`);
      }
      if (!repoAllowed(allowedRepos[target.forge], target.repo)) {
        throw new Error(`${target.forge} target ${target.repo} is not listed in ${REPOS_ENV[target.forge]} on the server`);
      }
      if (target.forge === "forgejo") return forgejo(target, options?.signal);
      if (target.forge === "github") return github(target, options?.signal);
      return gitlab(target, options?.signal);
    },
  };
}
