import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import type { GitHubApiCredential } from "./git-credentials.js";
import { gitHubGraphqlUrl } from "./github-fetch.js";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type PullRequestMergeQueueStatus = {
  inMergeQueue: boolean;
  state: string | null;
};

export type PullRequestMergeQueueCacheEntry = {
  status: PullRequestMergeQueueStatus;
  expiresAt: number;
};

export type PullRequestMergeQueueOutcome = {
  ok: boolean;
  status: PullRequestMergeQueueStatus;
  rateLimitedRetryAfterSeconds?: number;
};

export const DEFAULT_MERGE_QUEUE_TIMEOUT_MS = 1_500;
export const MERGE_QUEUE_CACHE_MAX_ENTRIES = 500;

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

const sharedMergeQueueCaches = new WeakMap<object, Map<string, PullRequestMergeQueueCacheEntry>>();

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
    cachedData?._credentialSource === "company_secret" &&
    cachedData?._credentialFingerprint === gitHubCredentialFingerprint(token)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

export function isQueueablePullRequest(body: Record<string, unknown>): boolean {
  const state = asString(body.state);
  const draft = asBoolean(body.draft) ?? false;
  const merged = (asBoolean(body.merged) ?? false) || Boolean(asString(body.merged_at));
  return state === "open" && !draft && !merged;
}

export async function fetchPullRequestMergeQueueStatus(
  identity: { host: string; owner: string; repo: string; number: number },
  opts: {
    fetch: FetchLike;
    headers: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
    isRateLimitedForbidden: (response: Response) => boolean;
    retryAfterSeconds: (response: Response) => number;
  },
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
    if (response.status === 429 || (response.status === 403 && opts.isRateLimitedForbidden(response))) {
      return {
        ok: false,
        status: { inMergeQueue: false, state: null },
        rateLimitedRetryAfterSeconds: opts.retryAfterSeconds(response),
      };
    }
    if (!response.ok) return { ok: false, status: { inMergeQueue: false, state: null } };
    let payload: Record<string, unknown> | null = null;
    try {
      payload = asRecord(await response.json());
    } catch {
      payload = null;
    }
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
