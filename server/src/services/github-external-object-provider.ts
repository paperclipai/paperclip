import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import type { ExternalObjectCanonicalUrl } from "@paperclipai/shared";
import { DEFAULT_GITHUB_TOKEN_SECRET_NAMES, resolveGitHubApiCredential, type GitHubApiCredential } from "./git-credentials.js";
import { ghFetch, gitHubApiBase, gitHubGraphqlUrl } from "./github-fetch.js";
import type {
  ExternalObjectDetection,
  ExternalObjectDetector,
  ExternalObjectResolver,
  ExternalObjectResolverSnapshot,
  ExternalObjectResolveResult,
} from "./external-objects.js";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

type GitHubObjectResolver = Omit<ExternalObjectResolver, "resolve"> & {
  resolve(input: {
    companyId: string;
    object: {
      externalId: string;
      sanitizedCanonicalUrl: string | null;
      etag?: string | null;
      lastResolvedAt?: Date | null;
      statusKey?: string | null;
    };
    signal?: AbortSignal;
  }): Promise<ExternalObjectResolveResult>;
};

export type PullRequestMergeQueueCacheEntry = {
  status: PullRequestMergeQueueStatus;
  expiresAt: number;
};

export interface GitHubExternalObjectProviderOptions {
  fetch?: FetchLike;
  requestTimeoutMs?: number;
  mergeQueueTimeoutMs?: number;
  mergeQueueCacheTtlMs?: number;
  mergeQueueCache?: Map<string, PullRequestMergeQueueCacheEntry>;
  rateLimitBackoff?: Map<string, number>;
  tokenProvider?: (companyId: string) => Promise<string | null> | string | null;
  /**
   * Resolve the credential and its source. Prefer this over `tokenProvider` when the
   * caller must treat a server-environment token differently from a company credential.
   */
  credentialProvider?: (companyId: string) => Promise<GitHubApiCredential | null> | GitHubApiCredential | null;
  secretNames?: readonly string[];
}

interface GitHubObjectIdentity {
  host: string;
  owner: string;
  repo: string;
  number: number;
  objectType: "pull_request" | "issue";
  pathKind: "pull" | "issues";
}

const GITHUB_OBJECT_TTL_SECONDS = 300;
const MAX_RATE_LIMIT_BACKOFF_SECONDS = 3_600;
const PROBE_CACHE_MAX_ENTRIES = 500;
const RATE_LIMIT_BACKOFF_MAX_ENTRIES = 500;

const sharedRateLimitBackoffs = new WeakMap<object, Map<string, number>>();
const sharedMergeQueueCaches = new WeakMap<object, Map<string, PullRequestMergeQueueCacheEntry>>();

export function getSharedGitHubRateLimitBackoff(db: Db): Map<string, number> {
  if (db === null || typeof db !== "object") {
    return new Map<string, number>();
  }
  let map = sharedRateLimitBackoffs.get(db);
  if (!map) {
    map = new Map<string, number>();
    sharedRateLimitBackoffs.set(db, map);
  }
  return map;
}

export function getSharedGitHubMergeQueueCache(db: Db): Map<string, PullRequestMergeQueueCacheEntry> {
  if (db === null || typeof db !== "object") {
    return new Map<string, PullRequestMergeQueueCacheEntry>();
  }
  let map = sharedMergeQueueCaches.get(db);
  if (!map) {
    map = new Map<string, PullRequestMergeQueueCacheEntry>();
    sharedMergeQueueCaches.set(db, map);
  }
  return map;
}

export function gitHubCredentialFingerprint(token: string): string {
  return createHash("sha256").update(token.trim()).digest("hex");
}

export function matchesCompanySecretGitHubCache(
  cachedData: Record<string, unknown> | null,
  credential: GitHubApiCredential | null,
): boolean {
  if (!credential || credential.source !== "company_secret") return false;
  const token = credential.token.trim();
  if (!token) return false;
  return (
    cachedData?.credentialSource === "company_secret" &&
    cachedData?.credentialFingerprint === gitHubCredentialFingerprint(token)
  );
}

function isTerminalGitHubStatusKey(
  objectType: GitHubObjectIdentity["objectType"],
  statusKey: string | null | undefined,
): boolean {
  if (!statusKey) return false;
  if (statusKey === "not_found") return true;
  if (objectType === "pull_request") {
    return statusKey === "merged" || statusKey === "closed";
  }
  return statusKey === "closed" || statusKey.startsWith("closed_");
}

function isGitHubHost(host: string) {
  const h = host.toLowerCase();
  return h === "github.com" || h === "www.github.com";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function asString(value: unknown) {
  return typeof value === "string" ? value : null;
}

function asBoolean(value: unknown) {
  return typeof value === "boolean" ? value : null;
}

function asNonNegativeInteger(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asNestedString(record: Record<string, unknown>, key: string, nestedKey: string) {
  const nested = asRecord(record[key]);
  return nested ? asString(nested[nestedKey]) : null;
}

function normalizeCredential(credential: GitHubApiCredential | null | undefined): GitHubApiCredential | null {
  const token = credential?.token?.trim();
  if (!token) return null;
  return { token, source: credential!.source, secretName: credential!.secretName ?? null };
}

function parseGitHubCanonicalUrl(canonical: ExternalObjectCanonicalUrl): GitHubObjectIdentity | null {
  if (canonical.canonicalIdentity.scheme !== "https") return null;
  const host = canonical.canonicalIdentity.host.toLowerCase();
  if (!isGitHubHost(host)) return null;

  const parts = canonical.canonicalIdentity.path.split("/").filter(Boolean);
  if (parts.length !== 4) return null;
  const [owner, repo, kind, rawNumber] = parts;
  if (!owner || !repo || !kind || !rawNumber) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  if (!/^[1-9][0-9]*$/.test(rawNumber)) return null;
  if (kind !== "pull" && kind !== "issues") return null;

  return {
    host: host === "www.github.com" ? "github.com" : host,
    owner,
    repo,
    number: Number(rawNumber),
    pathKind: kind,
    objectType: kind === "pull" ? "pull_request" : "issue",
  };
}

function parseGitHubObject(object: { externalId: string; sanitizedCanonicalUrl: string | null }): GitHubObjectIdentity | null {
  const match = /^([^/]+)\/([^/]+)#(pull|issues)\/([1-9][0-9]*)$/.exec(object.externalId);
  if (!match) return null;
  let host = "github.com";
  if (object.sanitizedCanonicalUrl) {
    try {
      const url = new URL(object.sanitizedCanonicalUrl);
      if (isGitHubHost(url.hostname)) host = url.hostname === "www.github.com" ? "github.com" : url.hostname;
    } catch {
      return null;
    }
  }
  return {
    host,
    owner: match[1]!,
    repo: match[2]!,
    pathKind: match[3] as "pull" | "issues",
    number: Number(match[4]),
    objectType: match[3] === "pull" ? "pull_request" : "issue",
  };
}

function externalIdFor(identity: GitHubObjectIdentity) {
  return `${identity.owner.toLowerCase()}/${identity.repo.toLowerCase()}#${identity.pathKind}/${identity.number}`;
}

function displayTitleFor(identity: GitHubObjectIdentity) {
  return `${identity.owner}/${identity.repo}#${identity.number}`;
}

function displayKeyFor(identity: Pick<GitHubObjectIdentity, "objectType">) {
  return identity.objectType === "pull_request" ? "GitHub Pull Request" : "GitHub Issue";
}

function clampRetryAfterSeconds(seconds: number): number {
  return Math.max(1, Math.min(MAX_RATE_LIMIT_BACKOFF_SECONDS, Math.ceil(seconds)));
}

function retryAfterSeconds(response: Response) {
  const retryAfter = response.headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^[0-9]+$/.test(retryAfter)) return clampRetryAfterSeconds(Number(retryAfter));
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      return clampRetryAfterSeconds((parsedDate - Date.now()) / 1000);
    }
  }

  const reset = response.headers.get("x-ratelimit-reset")?.trim();
  if (reset && /^[0-9]+$/.test(reset)) {
    return clampRetryAfterSeconds(Number(reset) - Math.floor(Date.now() / 1000));
  }

  return GITHUB_OBJECT_TTL_SECONDS;
}

function isRateLimitedForbiddenResponse(response: Response): boolean {
  if (response.headers.get("x-ratelimit-remaining") === "0") return true;
  const retryAfter = response.headers.get("retry-after")?.trim();
  return Boolean(retryAfter);
}

function rateLimitedResult(authenticated: boolean, retryAfterSeconds: number): ExternalObjectResolveResult {
  return {
    ok: false,
    liveness: "rate_limited",
    errorCode: "github_rate_limited",
    errorMessage: authenticated
      ? "GitHub rate limit reached while refreshing this object. It will retry after the limit resets."
      : "GitHub rate limit reached while refreshing this object because no GitHub credential is configured, so requests are anonymous. Add a GitHub token to raise the limit.",
    retryAfterSeconds,
  };
}

function repoNotAccessibleResult(identity: GitHubObjectIdentity): ExternalObjectResolveResult {
  return {
    ok: false,
    liveness: "auth_required",
    errorCode: "github_repo_not_accessible",
    errorMessage: `GitHub returned not-found for ${identity.owner}/${identity.repo}. The repository may be private, deleted, or the configured GitHub credentials may lack access to it.`,
    retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
  };
}

function failureFromGitHubResponse(response: Response, authenticated: boolean): ExternalObjectResolveResult | null {
  if (response.status === 401) {
    return {
      ok: false,
      liveness: "auth_required",
      errorCode: "github_auth_required",
      errorMessage: "GitHub authentication is required to refresh this object.",
      retryAfterSeconds: retryAfterSeconds(response),
    };
  }

  if (response.status === 403) {
    if (isRateLimitedForbiddenResponse(response)) {
      return rateLimitedResult(authenticated, retryAfterSeconds(response));
    }
    return {
      ok: false,
      liveness: "auth_required",
      errorCode: "github_forbidden",
      errorMessage: "GitHub rejected the configured credentials for this object.",
      retryAfterSeconds: retryAfterSeconds(response),
    };
  }

  if (response.status === 429) {
    return rateLimitedResult(authenticated, retryAfterSeconds(response));
  }

  if (response.status >= 500) {
    return {
      ok: false,
      liveness: "unreachable",
      errorCode: "github_unreachable",
      errorMessage: `GitHub returned HTTP ${response.status} while refreshing this object.`,
      retryAfterSeconds: retryAfterSeconds(response),
    };
  }

  return null;
}

function notFoundSnapshot(identity: GitHubObjectIdentity, etag: string | null): ExternalObjectResolverSnapshot {
  return {
    displayKey: displayKeyFor(identity),
    iconKey: "github",
    displayTitle: displayTitleFor(identity),
    statusKey: "not_found",
    statusLabel: "Not found",
    statusIconKey: "archive",
    statusCategory: "archived",
    statusTone: "muted",
    isTerminal: true,
    etag,
    ttlSeconds: GITHUB_OBJECT_TTL_SECONDS,
    data: {
      provider: "github",
      owner: identity.owner,
      repo: identity.repo,
      number: identity.number,
      notFound: true,
      // The repository was probed with the configured credentials and found
      // to be visible, so this not-found verdict is definitive, not a stale
      // guess from a time when credentials could not see the repo. The due
      // sweep uses this flag to avoid re-polling a confirmed-deleted object
      // forever and exhausting the company's GitHub API budget.
      probeVerified: true,
    },
  };
}

/**
 * Probe `/repos/{owner}/{repo}` to classify a 404 on a pull request or issue, and to
 * learn whether the repository is private.
 *
 * GitHub returns 404 both when the object does not exist and when the repository
 * exists but the credentials cannot see it (private repos are deliberately hidden
 * behind 404). This probes the repo metadata with the same credentials to tell the
 * two apart:
 *
 * - "visible": the repo returns 2xx — the referenced object really is gone. The
 *   response also carries the repo's `private` flag.
 * - "hidden": the repo returns 404/403 — the credentials lack access to the repo,
 *   so the object status cannot be determined and should not be frozen as "Not found".
 * - "rate_limited": the probe was rejected by a GitHub rate limit — retry later, with a
 *   distinct state so a quota problem is not reported as a network failure.
 * - "uncertain": the probe itself failed (network/other) — retry later.
 */
type RepoProbeOutcome = {
  visibility: "visible" | "hidden" | "rate_limited" | "uncertain";
  isPrivate: boolean | null;
  retryAfterSeconds?: number;
};

async function probeRepoVisibility(
  identity: GitHubObjectIdentity,
  opts: { fetch: FetchLike; headers?: Record<string, string> | undefined; signal?: AbortSignal },
): Promise<RepoProbeOutcome> {
  try {
    const probe = await opts.fetch(
      `${gitHubApiBase(identity.host)}/repos/${encodeURIComponent(identity.owner)}/${encodeURIComponent(identity.repo)}`,
      { headers: opts.headers, signal: opts.signal },
    );
    if (probe.ok) {
      const body = await safeJson(probe);
      return { visibility: "visible", isPrivate: typeof body?.private === "boolean" ? body.private : null };
    }
    if (probe.status === 404) return { visibility: "hidden", isPrivate: null };
    if (probe.status === 429) {
      return { visibility: "rate_limited", isPrivate: null, retryAfterSeconds: retryAfterSeconds(probe) };
    }
    if (probe.status === 403) {
      if (isRateLimitedForbiddenResponse(probe)) {
        return { visibility: "rate_limited", isPrivate: null, retryAfterSeconds: retryAfterSeconds(probe) };
      }
      return { visibility: "hidden", isPrivate: null };
    }
    return { visibility: "uncertain", isPrivate: null };
  } catch {
    return { visibility: "uncertain", isPrivate: null };
  }
}

const PULL_REQUEST_MERGE_QUEUE_QUERY = `
query ($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      mergeQueueEntry {
        state
      }
    }
  }
}
`.trim();

export type PullRequestMergeQueueStatus = {
  inMergeQueue: boolean;
  state: string | null;
};

type PullRequestMergeQueueOutcome = {
  ok: boolean;
  status: PullRequestMergeQueueStatus;
  rateLimitedRetryAfterSeconds?: number;
};

const DEFAULT_MERGE_QUEUE_TIMEOUT_MS = 1_500;
const DEFAULT_MERGE_QUEUE_CACHE_TTL_MS = GITHUB_OBJECT_TTL_SECONDS * 1_000;
const MERGE_QUEUE_CACHE_MAX_ENTRIES = 500;

function isQueueablePullRequest(body: Record<string, unknown>): boolean {
  const state = asString(body.state);
  const draft = asBoolean(body.draft) ?? false;
  const merged = (asBoolean(body.merged) ?? false) || Boolean(asString(body.merged_at));
  return state === "open" && !draft && !merged;
}

async function fetchPullRequestMergeQueueStatus(
  identity: GitHubObjectIdentity,
  opts: { fetch: FetchLike; headers: Record<string, string>; signal?: AbortSignal; timeoutMs: number },
): Promise<PullRequestMergeQueueOutcome> {
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  try {
    const response = await opts.fetch(gitHubGraphqlUrl(identity.host), {
      method: "POST",
      headers: {
        ...opts.headers,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query: PULL_REQUEST_MERGE_QUEUE_QUERY,
        variables: {
          owner: identity.owner,
          repo: identity.repo,
          number: identity.number,
        },
      }),
      signal,
    });
    if (response.status === 429 || (response.status === 403 && isRateLimitedForbiddenResponse(response))) {
      return {
        ok: false,
        status: { inMergeQueue: false, state: null },
        rateLimitedRetryAfterSeconds: retryAfterSeconds(response),
      };
    }
    if (!response.ok) return { ok: false, status: { inMergeQueue: false, state: null } };
    const payload = await safeJson(response);
    const data = asRecord(payload?.data);
    const repository = asRecord(data?.repository);
    const pullRequest = asRecord(repository?.pullRequest);
    if (!pullRequest) return { ok: false, status: { inMergeQueue: false, state: null } };
    const entry = asRecord(pullRequest.mergeQueueEntry);
    if (!entry) return { ok: true, status: { inMergeQueue: false, state: null } };
    return { ok: true, status: { inMergeQueue: true, state: asString(entry.state) } };
  } catch {
    return { ok: false, status: { inMergeQueue: false, state: null } };
  }
}

function pullRequestSnapshot(
  identity: GitHubObjectIdentity,
  body: Record<string, unknown>,
  etag: string | null,
  mergeQueue: PullRequestMergeQueueStatus = { inMergeQueue: false, state: null },
  verifiedPublic = false,
  credential: GitHubApiCredential | null = null,
): ExternalObjectResolverSnapshot {
  const title = asString(body.title);
  const state = asString(body.state) ?? "unknown";
  const draft = asBoolean(body.draft) ?? false;
  const merged = (asBoolean(body.merged) ?? false) || Boolean(asString(body.merged_at));
  const inMergeQueue = mergeQueue.inMergeQueue;
  const authorLogin = asNestedString(body, "user", "login");
  const headRef = asNestedString(body, "head", "ref");
  const headSha = asNestedString(body, "head", "sha");
  const baseRef = asNestedString(body, "base", "ref");
  const baseRepo = asRecord(asRecord(body.base)?.repo);
  const repoPrivate = asBoolean(baseRepo?.private) ?? (verifiedPublic ? false : null);
  const reviewDecision = asString(body.review_decision);
  const additions = asNonNegativeInteger(body.additions);
  const deletions = asNonNegativeInteger(body.deletions);
  const changedFiles = asNonNegativeInteger(body.changed_files);

  let statusKey = state;
  let statusLabel = state === "open" ? "Open" : state === "closed" ? "Closed" : "Unknown";
  let statusCategory: ExternalObjectResolverSnapshot["statusCategory"] = state === "open" ? "open" : "unknown";
  let statusTone: ExternalObjectResolverSnapshot["statusTone"] = state === "open" ? "info" : "neutral";
  let isTerminal = false;

  if (merged) {
    statusKey = "merged";
    statusLabel = "Merged";
    statusCategory = "succeeded";
    statusTone = "success";
    isTerminal = true;
  } else if (state === "closed") {
    statusKey = "closed";
    statusLabel = "Closed";
    statusCategory = "closed";
    statusTone = "muted";
    isTerminal = true;
  } else if (draft) {
    statusKey = "draft";
    statusLabel = "Draft";
    statusCategory = "waiting";
    statusTone = "warning";
  } else if (inMergeQueue) {
    statusKey = "queued";
    statusLabel = "Queued";
    statusCategory = "waiting";
    statusTone = "warning";
  }

  return {
    displayKey: displayKeyFor(identity),
    iconKey: "github",
    displayTitle: title ? `${displayTitleFor(identity)}: ${title}` : displayTitleFor(identity),
    statusKey,
    statusLabel,
    statusIconKey: merged
      ? "git-merge"
      : state === "closed"
      ? "x-circle"
      : draft
      ? "clock"
      : inMergeQueue
      ? "git-merge-queue"
      : "git-pull-request",
    statusCategory,
    statusTone,
    isTerminal,
    remoteVersion: asString(body.updated_at),
    etag,
    ttlSeconds: GITHUB_OBJECT_TTL_SECONDS,
    data: {
      provider: "github",
      owner: identity.owner,
      repo: identity.repo,
      number: identity.number,
      state,
      merged,
      draft,
      title,
      mergeable: asBoolean(body.mergeable),
      ...(repoPrivate !== null ? { repoPrivate } : {}),
      ...(credential?.source === "company_secret" && credential.token.trim()
        ? {
            credentialSource: "company_secret",
            credentialFingerprint: gitHubCredentialFingerprint(credential.token),
          }
        : {}),
      ...(inMergeQueue ? { inMergeQueue: true, ...(mergeQueue.state ? { mergeQueueState: mergeQueue.state } : {}) } : {}),
      ...(authorLogin ? { authorLogin } : {}),
      ...(headRef ? { headRef } : {}),
      ...(headSha ? { headSha } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(reviewDecision ? { reviewDecision } : {}),
      ...(additions !== null ? { additions } : {}),
      ...(deletions !== null ? { deletions } : {}),
      ...(changedFiles !== null ? { changedFiles } : {}),
    },
  };
}

function issueSnapshot(identity: GitHubObjectIdentity, body: Record<string, unknown>, etag: string | null): ExternalObjectResolverSnapshot {
  const title = asString(body.title);
  const state = asString(body.state) ?? "unknown";
  const stateReason = asString(body.state_reason);
  const authorLogin = asNestedString(body, "user", "login");
  const statusKey = state === "closed" && stateReason ? `closed_${stateReason}` : state;
  const statusLabel = state === "closed"
    ? stateReason
      ? `Closed: ${stateReason.replace(/_/g, " ")}`
      : "Closed"
    : state === "open"
    ? "Open"
    : "Unknown";

  return {
    displayKey: displayKeyFor(identity),
    iconKey: "github",
    displayTitle: title ? `${displayTitleFor(identity)}: ${title}` : displayTitleFor(identity),
    statusKey,
    statusLabel,
    statusIconKey: state === "closed" ? "circle" : "circle-dot",
    statusCategory: state === "open" ? "open" : state === "closed" ? "closed" : "unknown",
    statusTone: state === "open" ? "info" : state === "closed" ? "muted" : "neutral",
    isTerminal: state === "closed",
    remoteVersion: asString(body.updated_at),
    etag,
    ttlSeconds: GITHUB_OBJECT_TTL_SECONDS,
    data: {
      provider: "github",
      owner: identity.owner,
      repo: identity.repo,
      number: identity.number,
      state,
      ...(stateReason ? { stateReason } : {}),
      ...(authorLogin ? { authorLogin } : {}),
    },
  };
}

async function safeJson(response: Response) {
  try {
    return asRecord(await response.json());
  } catch {
    return null;
  }
}

export function createGitHubExternalObjectProvider(
  db: Db,
  opts: GitHubExternalObjectProviderOptions = {},
): { detector: ExternalObjectDetector; resolvers: GitHubObjectResolver[] } {
  const fetchImpl = opts.fetch ?? ghFetch;
  const secretNames = opts.secretNames ?? DEFAULT_GITHUB_TOKEN_SECRET_NAMES;
  // `credentialProvider` is the preferred seam; `tokenProvider` stays for callers that
  // only care about the token string. A token from `tokenProvider` is treated as
  // company-scoped, because the caller supplied it explicitly.
  const credentialProvider: (companyId: string) => Promise<GitHubApiCredential | null> =
    opts.credentialProvider
      ? async (companyId: string) => normalizeCredential(await opts.credentialProvider!(companyId))
      : Object.prototype.hasOwnProperty.call(opts, "tokenProvider") && opts.tokenProvider !== undefined
        ? async (companyId: string) => {
            const raw = typeof opts.tokenProvider === "function" ? await opts.tokenProvider(companyId) : opts.tokenProvider;
            const token = raw?.trim();
            return token ? { token, source: "company_secret", secretName: null } : null;
          }
        : (companyId: string) => resolveGitHubApiCredential(db, companyId, { secretNames });
// Cache repository-visibility probe results so many objects in the same repo
  // share a single probe instead of each issuing its own request every refresh
  // cycle. Only determined outcomes ("visible"/"hidden") are cached; uncertain
  // probes are retried on the next cycle. The cache is keyed per company+repo+
  // credential fingerprint so a verdict obtained under one token is never
  // reused after the company rotates its credentials — that would freeze a
  // reference as "probe-verified not-found" using an out-of-date result.

  const probeCache = new Map<string, { outcome: RepoProbeOutcome; expiresAt: number }>();
  const rateLimitBackoff = opts.rateLimitBackoff ?? getSharedGitHubRateLimitBackoff(db);

  function credentialFingerprintFor(headers: Record<string, string>): string {
    return createHash("sha256").update(headers.authorization ?? "anonymous").digest("hex");
  }

  function probeCacheKey(companyId: string, identity: GitHubObjectIdentity, headers: Record<string, string>): string {
    return `${companyId}\u0000${credentialFingerprintFor(headers)}\u0000${identity.host.toLowerCase()}\u0000${identity.owner.toLowerCase()}\u0000${identity.repo.toLowerCase()}`;
  }

  function readCachedRepoVisibility(
    companyId: string,
    identity: GitHubObjectIdentity,
    headers: Record<string, string>,
  ): RepoProbeOutcome | null {
    const key = probeCacheKey(companyId, identity, headers);
    const cached = probeCache.get(key);
    if (!cached) return null;
    if (cached.expiresAt > Date.now()) return cached.outcome;
    probeCache.delete(key);
    return null;
  }

  function writeCachedRepoVisibility(
    companyId: string,
    identity: GitHubObjectIdentity,
    headers: Record<string, string>,
    outcome: RepoProbeOutcome,
  ): void {
    if (outcome.visibility !== "visible" && outcome.visibility !== "hidden") return;
    const key = probeCacheKey(companyId, identity, headers);
    probeCache.delete(key);
    while (probeCache.size >= PROBE_CACHE_MAX_ENTRIES) {
      const oldestKey = probeCache.keys().next().value;
      if (oldestKey === undefined) break;
      probeCache.delete(oldestKey);
    }
    probeCache.set(key, { outcome, expiresAt: Date.now() + GITHUB_OBJECT_TTL_SECONDS * 1000 });
  }

  function rateLimitKeyFor(identity: GitHubObjectIdentity, headers: Record<string, string>): string {
    return `${identity.host.toLowerCase()}\u0000${credentialFingerprintFor(headers)}`;
  }

  function readRateLimitBackoffSeconds(key: string): number | null {
    const expiresAt = rateLimitBackoff.get(key);
    if (expiresAt === undefined) return null;
    const remainingMs = expiresAt - Date.now();
    if (remainingMs > 0) return Math.max(1, Math.ceil(remainingMs / 1000));
    rateLimitBackoff.delete(key);
    return null;
  }

  function recordRateLimitBackoff(key: string, seconds: number): void {
    const clampedSeconds = clampRetryAfterSeconds(seconds);
    const candidateExpiresAt = Date.now() + clampedSeconds * 1000;
    const existingExpiresAt = rateLimitBackoff.get(key);
    const expiresAt = existingExpiresAt !== undefined && existingExpiresAt > candidateExpiresAt
      ? existingExpiresAt
      : candidateExpiresAt;
    rateLimitBackoff.delete(key);
    while (rateLimitBackoff.size >= RATE_LIMIT_BACKOFF_MAX_ENTRIES) {
      const oldestKey = rateLimitBackoff.keys().next().value;
      if (oldestKey === undefined) break;
      rateLimitBackoff.delete(oldestKey);
    }
    rateLimitBackoff.set(key, expiresAt);
  }

  async function cachedProbeRepoVisibility(
    companyId: string,
    identity: GitHubObjectIdentity,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<RepoProbeOutcome> {
    const cached = readCachedRepoVisibility(companyId, identity, headers);
    if (cached) return cached;
    const outcome = await probeRepoVisibility(identity, { fetch: fetchImpl, headers, signal });
    writeCachedRepoVisibility(companyId, identity, headers, outcome);
    return outcome;
  }

  const mergeQueueTimeoutMs = opts.mergeQueueTimeoutMs ?? DEFAULT_MERGE_QUEUE_TIMEOUT_MS;
  const mergeQueueCacheTtlMs = opts.mergeQueueCacheTtlMs ?? DEFAULT_MERGE_QUEUE_CACHE_TTL_MS;
  const mergeQueueCache = opts.mergeQueueCache ?? getSharedGitHubMergeQueueCache(db);
  async function cachedFetchPullRequestMergeQueueStatus(
    companyId: string,
    identity: GitHubObjectIdentity,
    headers: Record<string, string>,
    signal: AbortSignal,
    rateLimitKey: string,
  ): Promise<PullRequestMergeQueueStatus> {
    const credentialFingerprint = createHash("sha256").update(headers.authorization ?? "anonymous").digest("hex");
    const key = `${companyId}\u0000${credentialFingerprint}\u0000${identity.host.toLowerCase()}\u0000${identity.owner.toLowerCase()}\u0000${identity.repo.toLowerCase()}\u0000${identity.number}`;
    const now = Date.now();
    const cached = mergeQueueCache.get(key);
    if (cached && cached.expiresAt > now) return cached.status;
    if (cached) mergeQueueCache.delete(key);
    const graphqlRateLimitKey = `${rateLimitKey}\u0000graphql`;
    if (readRateLimitBackoffSeconds(graphqlRateLimitKey) !== null) {
      return { inMergeQueue: false, state: null };
    }
    const outcome = await fetchPullRequestMergeQueueStatus(identity, {
      fetch: fetchImpl,
      headers,
      signal,
      timeoutMs: mergeQueueTimeoutMs,
    });
    if (outcome.rateLimitedRetryAfterSeconds !== undefined) {
      recordRateLimitBackoff(graphqlRateLimitKey, outcome.rateLimitedRetryAfterSeconds);
    }
    if (outcome.ok && mergeQueueCacheTtlMs > 0) {
      while (mergeQueueCache.size >= MERGE_QUEUE_CACHE_MAX_ENTRIES) {
        const oldestKey = mergeQueueCache.keys().next().value;
        if (oldestKey === undefined) break;
        mergeQueueCache.delete(oldestKey);
      }
      mergeQueueCache.set(key, { status: outcome.status, expiresAt: Date.now() + mergeQueueCacheTtlMs });
    }
    return outcome.status;
  }

  const detector: ExternalObjectDetector = {
    key: "github",
    detect({ urls }): ExternalObjectDetection[] {
      return urls.flatMap((canonical) => {
        const identity = parseGitHubCanonicalUrl(canonical);
        if (!identity) return [];
        return [{
          canonical,
          detectorKey: "github",
          providerKey: "github",
          objectType: identity.objectType,
          externalId: externalIdFor(identity),
          displayKey: displayKeyFor(identity),
          iconKey: "github",
          displayTitle: displayTitleFor(identity),
          confidence: "exact",
        }];
      });
    },
  };

  function resolver(objectType: GitHubObjectIdentity["objectType"]): GitHubObjectResolver {
    return {
      providerKey: "github",
      objectType,
      async resolve({ companyId, object, signal: ownerSignal }) {
        const deadline = AbortSignal.timeout(opts.requestTimeoutMs ?? 10_000);
        const signal = ownerSignal ? AbortSignal.any([ownerSignal, deadline]) : deadline;
        const identity = parseGitHubObject(object);
        if (!identity || identity.objectType !== objectType) {
          return {
            ok: false,
            liveness: "unreachable",
            errorCode: "github_invalid_identity",
            errorMessage: "GitHub object identity is invalid.",
            retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
          };
        }

        let credential: GitHubApiCredential | null = null;
        try {
          credential = await credentialProvider(companyId);
        } catch {
          return {
            ok: false,
            liveness: "auth_required",
            errorCode: "github_token_unavailable",
            errorMessage: "Configured GitHub credentials could not be resolved.",
            retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
          };
        }
        const token = credential?.token?.trim() || null;
        const authenticated = Boolean(token);
        // A server-environment token is instance-wide, so it can see repositories this
        // company cannot. Only a company-scoped credential may resolve a private
        // repository for company display; a server token is limited to public repos.
        const companyScoped = credential?.source !== "server_env";
        const headers: Record<string, string> = {
          accept: "application/vnd.github+json",
          "user-agent": "paperclip-external-object-resolver",
          "x-github-api-version": "2022-11-28",
        };
        if (token) headers.authorization = `Bearer ${token}`;

        const rateLimitKey = rateLimitKeyFor(identity, headers);
        const activeBackoffSeconds = readRateLimitBackoffSeconds(rateLimitKey);
        if (activeBackoffSeconds !== null) {
          return rateLimitedResult(authenticated, activeBackoffSeconds);
        }

        const cachedVisibility = readCachedRepoVisibility(companyId, identity, headers);
        if (cachedVisibility?.visibility === "hidden") {
          return repoNotAccessibleResult(identity);
        }

        if (!companyScoped) {
          if (cachedVisibility?.isPrivate === true) {
            return {
              ok: false,
              liveness: "auth_required",
              errorCode: "github_repo_requires_company_token",
              errorMessage: `The ${identity.owner}/${identity.repo} repository is private. Add a GitHub token for this company to refresh this object.`,
              retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
            };
          }
          // A server-environment token is instance-wide, so it can read repositories
          // this company cannot. Before reading with it, verify that the repository is
          // public RIGHT NOW. Never serve this authorization decision from the probe
          // cache: a repository can become private inside the cache TTL, and a cached
          // "public" verdict must not authorize a later read of its private contents.
          // The cache is still used below to classify a 404, where a stale verdict can
          // only make the object look deleted — it can never expose private data.
          const probe = await probeRepoVisibility(identity, { fetch: fetchImpl, headers, signal });
          if (probe.visibility === "hidden") {
            writeCachedRepoVisibility(companyId, identity, headers, probe);
            return repoNotAccessibleResult(identity);
          }
          if (probe.visibility === "rate_limited") {
            const retryAfter = probe.retryAfterSeconds ?? GITHUB_OBJECT_TTL_SECONDS;
            recordRateLimitBackoff(rateLimitKey, retryAfter);
            return rateLimitedResult(authenticated, retryAfter);
          }
          if (probe.visibility === "uncertain") {
            return {
              ok: false,
              liveness: "unreachable",
              errorCode: "github_repo_probe_failed",
              errorMessage: "GitHub could not verify this repository while checking this object.",
              retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
            };
          }
          // Require positive proof that the repository is public before reading
          // with the instance-wide server token. A private verdict and a probe
          // response that does not confirm public visibility both fail closed, so
          // the server token can never fetch private details for a company that
          // did not authorize it.
          if (probe.isPrivate !== false) {
            if (probe.isPrivate === true) {
              writeCachedRepoVisibility(companyId, identity, headers, probe);
            }
            return {
              ok: false,
              liveness: "auth_required",
              errorCode: "github_repo_requires_company_token",
              errorMessage: probe.isPrivate === true
                ? `The ${identity.owner}/${identity.repo} repository is private. Add a GitHub token for this company to refresh this object.`
                : `The ${identity.owner}/${identity.repo} repository visibility could not be confirmed as public. Add a GitHub token for this company to refresh this object.`,
              retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
            };
          }
        }

        const apiKind = objectType === "pull_request" ? "pulls" : "issues";
        const url = `${gitHubApiBase(identity.host)}/repos/${encodeURIComponent(identity.owner)}/${encodeURIComponent(identity.repo)}/${apiKind}/${identity.number}`;
        const conditionalEtag = object.etag?.trim();
        const requestHeaders = conditionalEtag && object.lastResolvedAt && object.statusKey !== "not_found"
          ? { ...headers, "if-none-match": conditionalEtag }
          : headers;

        let response: Response;
        try {
          response = await fetchImpl(url, { headers: requestHeaders, signal });
        } catch {
          return {
            ok: false,
            liveness: "unreachable",
            errorCode: "github_fetch_failed",
            errorMessage: "GitHub could not be reached while refreshing this object.",
            retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
          };
        }

        const etag = response.headers.get("etag");
        if (response.status === 304 && conditionalEtag) {
          return {
            ok: true,
            notModified: true,
            etag: etag ?? conditionalEtag,
            ttlSeconds: GITHUB_OBJECT_TTL_SECONDS,
            isTerminal: isTerminalGitHubStatusKey(objectType, object.statusKey),
          };
        }
        if (response.status === 404) {
          // GitHub deliberately returns 404 for repositories the credentials cannot
          // see, to avoid leaking that a private repo exists. A 404 therefore means
          // either "object deleted/never existed" or "repo private / no access".
          // Probe the repository metadata to classify: if the repo itself is visible
          // the object truly is gone; if it is not, surface credentials-needed
          // instead of permanently freezing a reference as "Not found".
          const probe = await cachedProbeRepoVisibility(companyId, identity, headers, signal);
          if (probe.visibility === "visible") {
            return { ok: true, snapshot: notFoundSnapshot(identity, etag) };
          }
          if (probe.visibility === "hidden") {
            return repoNotAccessibleResult(identity);
          }
          if (probe.visibility === "rate_limited") {
            const retryAfter = probe.retryAfterSeconds ?? GITHUB_OBJECT_TTL_SECONDS;
            recordRateLimitBackoff(rateLimitKey, retryAfter);
            return rateLimitedResult(authenticated, retryAfter);
          }
          return {
            ok: false,
            liveness: "unreachable",
            errorCode: "github_repo_probe_failed",
            errorMessage: "GitHub could not verify this repository while checking this object.",
            retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
          };
        }

        const failure = failureFromGitHubResponse(response, authenticated);
        if (failure) {
          if (!failure.ok && failure.liveness === "rate_limited") {
            recordRateLimitBackoff(rateLimitKey, failure.retryAfterSeconds ?? GITHUB_OBJECT_TTL_SECONDS);
          }
          return failure;
        }
        if (!response.ok) {
          return {
            ok: false,
            liveness: "unreachable",
            errorCode: "github_unexpected_response",
            errorMessage: `GitHub returned HTTP ${response.status} while refreshing this object.`,
            retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
          };
        }

        const body = await safeJson(response);
        if (!body) {
          return {
            ok: false,
            liveness: "unreachable",
            errorCode: "github_invalid_response",
            errorMessage: "GitHub returned an invalid object response.",
            retryAfterSeconds: GITHUB_OBJECT_TTL_SECONDS,
          };
        }

        if (objectType === "pull_request") {
          const mergeQueue = authenticated && isQueueablePullRequest(body)
            ? await cachedFetchPullRequestMergeQueueStatus(companyId, identity, headers, signal, rateLimitKey)
            : { inMergeQueue: false, state: null };
          return {
            ok: true,
            snapshot: pullRequestSnapshot(identity, body, etag, mergeQueue, !companyScoped, credential),
          };
        }

        return {
          ok: true,
          snapshot: issueSnapshot(identity, body, etag),
        };
      },
    };
  }

  return {
    detector,
    resolvers: [resolver("pull_request"), resolver("issue")],
  };
}
