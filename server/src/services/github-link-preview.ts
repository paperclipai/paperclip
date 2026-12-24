import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "@paperclipai/db";
import type { LinkPreviewState } from "@paperclipai/shared";
import {
  createGitHubExternalObjectProvider,
  getSharedGitHubRateLimitBackoff,
  type GitHubExternalObjectProviderOptions,
  type PullRequestMergeQueueCacheEntry,
} from "./github-external-object-provider.js";
import {
  resolveGitHubApiCredential,
  resolveManagedGitHubCredential,
  type GitHubApiCredential,
} from "./git-credentials.js";
import { secretService } from "./secrets.js";
import type { LinkPreviewProvider, LinkPreviewScope } from "./link-previews.js";

const TERMINAL_PULL_REQUEST_MAX_AGE_MS = 30 * 60_000;
const ACTIVE_PULL_REQUEST_MAX_AGE_MS = 5 * 60_000;
const FALLBACK_PULL_REQUEST_MAX_AGE_MS = 60_000;
const FALLBACK_CREDENTIAL_CACHE_TTL_MS = 30_000;
const FALLBACK_CREDENTIAL_CACHE_MAX_ENTRIES = 512;
const PROBE_RESOLVER_WINDOW_MS = 5 * 60_000;
const PROBE_RESOLVER_MAX_LOOKUPS = 256;

type CachedFallbackCredentialEntry = {
  credential: GitHubApiCredential | null;
  expiresAt: number;
};

type CredentialCacheState = {
  /**
   * Caches only non-revocable fallback outcomes (`null` or `server_env`) so
   * companies without a `GITHUB_TOKEN`/`GH_TOKEN`/`GITHUB_PAT` secret skip the
   * 3x serial `company_secrets` scan on bursts. Database-backed tokens
   * (`managed_connection` and `company_secret`) are never stored here, so
   * grant revocations, connection disables, and secret rotations take effect
   * immediately on the next request.
   */
  fallbackEntries: Map<string, CachedFallbackCredentialEntry>;
  fallbackInFlight: Map<string, Promise<GitHubApiCredential | null>>;
  scopeInFlight: Map<string, Promise<GitHubApiCredential | null>>;
};

const credentialCaches = new WeakMap<object, CredentialCacheState>();

function getCredentialCacheState(host: object): CredentialCacheState {
  let state = credentialCaches.get(host);
  if (!state) {
    state = {
      fallbackEntries: new Map(),
      fallbackInFlight: new Map(),
      scopeInFlight: new Map(),
    };
    credentialCaches.set(host, state);
  }
  return state;
}

async function resolveFallbackCompanyCredential(
  state: CredentialCacheState,
  db: Db,
  companyId: string,
): Promise<GitHubApiCredential | null> {
  const now = Date.now();
  const cached = state.fallbackEntries.get(companyId);
  if (cached && cached.expiresAt > now) {
    state.fallbackEntries.delete(companyId);
    state.fallbackEntries.set(companyId, cached);
    return cached.credential;
  }
  if (cached) state.fallbackEntries.delete(companyId);

  const pending = state.fallbackInFlight.get(companyId);
  if (pending) return pending;

  const request = resolveGitHubApiCredential(db, companyId)
    .then((credential) => {
      if (credential === null || credential.source === "server_env") {
        state.fallbackEntries.delete(companyId);
        state.fallbackEntries.set(companyId, {
          credential,
          expiresAt: Date.now() + FALLBACK_CREDENTIAL_CACHE_TTL_MS,
        });
        while (state.fallbackEntries.size > FALLBACK_CREDENTIAL_CACHE_MAX_ENTRIES) {
          const oldest = state.fallbackEntries.keys().next().value;
          if (oldest !== undefined) state.fallbackEntries.delete(oldest);
        }
      }
      return credential;
    })
    .finally(() => {
      if (state.fallbackInFlight.get(companyId) === request) {
        state.fallbackInFlight.delete(companyId);
      }
    });

  state.fallbackInFlight.set(companyId, request);
  return request;
}

async function resolveLinkPreviewGitHubCredentialUncached(
  db: Db,
  scope: LinkPreviewScope,
  state?: CredentialCacheState,
): Promise<GitHubApiCredential | null> {
  if (scope.userId) {
    const managed = await resolveManagedGitHubCredential(db, secretService(db), scope.companyId, {
      responsibleUserId: scope.userId,
      allowStandingDelegation: false,
    });
    if (managed.configured) {
      if (!managed.credential) throw new Error("GitHub connection unavailable");
      return { token: managed.credential.token, source: "managed_connection" as const, secretName: null };
    }
  }
  return state
    ? resolveFallbackCompanyCredential(state, db, scope.companyId)
    : resolveGitHubApiCredential(db, scope.companyId);
}

async function resolveCoalescedCredential(
  cacheHost: object,
  db: Db,
  scope: LinkPreviewScope,
): Promise<GitHubApiCredential | null> {
  const state = getCredentialCacheState(cacheHost);
  const key = JSON.stringify([scope.companyId, scope.userId ?? null]);
  const pending = state.scopeInFlight.get(key);
  if (pending) return pending;

  const request = resolveLinkPreviewGitHubCredentialUncached(db, scope, state).finally(() => {
    if (state.scopeInFlight.get(key) === request) {
      state.scopeInFlight.delete(key);
    }
  });
  state.scopeInFlight.set(key, request);
  return request;
}

/** Only the viewer's own connection is eligible. Never borrow the task assignee's identity. */
export async function resolveLinkPreviewGitHubCredential(db: Db, scope: LinkPreviewScope) {
  if (db !== null && typeof db === "object") {
    return resolveCoalescedCredential(db, db, scope);
  }
  return resolveLinkPreviewGitHubCredentialUncached(db, scope);
}

function maxAgeForPullRequestState(state: LinkPreviewState): number {
  if (state === "merged" || state === "closed") return TERMINAL_PULL_REQUEST_MAX_AGE_MS;
  if (state === "open" || state === "draft" || state === "queued" || state === "conflicts") {
    return ACTIVE_PULL_REQUEST_MAX_AGE_MS;
  }
  return FALLBACK_PULL_REQUEST_MAX_AGE_MS;
}

export function createGitHubLinkPreviewProvider(db: Db, options?: GitHubExternalObjectProviderOptions): LinkPreviewProvider {
  const mergeQueueCache = options?.mergeQueueCache ?? new Map<string, PullRequestMergeQueueCacheEntry>();
  const rateLimitBackoff = options?.rateLimitBackoff ?? getSharedGitHubRateLimitBackoff(db);
  const cacheHost: object = db !== null && typeof db === "object" ? db : {};
  const scopeStorage = new AsyncLocalStorage<LinkPreviewScope>();
  const createPullRequestResolver = () =>
    createGitHubExternalObjectProvider(db, {
      ...options,
      mergeQueueCache,
      rateLimitBackoff,
      credentialProvider: options?.credentialProvider ?? ((companyId) => {
        const activeScope = scopeStorage.getStore() ?? { companyId, userId: null };
        return resolveCoalescedCredential(cacheHost, db, activeScope);
      }),
    }).resolvers.find((candidate) => candidate.objectType === "pull_request")!;

  let activeResolver: ReturnType<typeof createPullRequestResolver> | null = null;
  let resolverExpiresAt = 0;
  let resolverLookups = 0;

  function getBoundedPullRequestResolver() {
    const now = Date.now();
    if (!activeResolver || now >= resolverExpiresAt || resolverLookups >= PROBE_RESOLVER_MAX_LOOKUPS) {
      activeResolver = createPullRequestResolver();
      resolverExpiresAt = now + PROBE_RESOLVER_WINDOW_MS;
      resolverLookups = 0;
    }
    resolverLookups += 1;
    return activeResolver;
  }

  return {
    key: "github",
    async resolve(target, scope, signal) {
      const [, owner, repo, , number] = new URL(target.canonicalUrl).pathname.split("/");
      const pullRequestResolver = getBoundedPullRequestResolver();
      const result = await scopeStorage.run(scope, () =>
        pullRequestResolver.resolve({
          companyId: scope.companyId,
          signal,
          object: {
            externalId: `${owner}/${repo}#pull/${number}`,
            sanitizedCanonicalUrl: target.canonicalUrl,
          },
        }),
      );
      if (!result.ok) {
        return {
          preview: null,
          maxAgeMs: Math.max(FALLBACK_PULL_REQUEST_MAX_AGE_MS, (result.retryAfterSeconds ?? 60) * 1_000),
        };
      }
      const snapshot = result.snapshot;
      const data = snapshot.data;
      if (!data || typeof data.title !== "string" || !data.title.trim()) {
        return { preview: null, maxAgeMs: FALLBACK_PULL_REQUEST_MAX_AGE_MS };
      }
      const state: LinkPreviewState = data.merged === true ? "merged"
        : data.state === "closed" ? "closed"
        : data.state !== "open" ? "unknown"
        : data.draft === true ? "draft"
        : data.inMergeQueue === true ? "queued"
        : data.mergeable === false ? "conflicts" : "open";
      return {
        preview: {
          target,
          title: data.title,
          state,
          author: typeof data.authorLogin === "string" ? data.authorLogin : null,
          updatedAt: snapshot.remoteVersion ?? null,
        },
        maxAgeMs: maxAgeForPullRequestState(state),
      };
    },
  };
}
