import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "@paperclipai/db";
import type { LinkPreviewState } from "@paperclipai/shared";
import {
  createGitHubExternalObjectProvider,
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
const CREDENTIAL_CACHE_TTL_MS = 30_000;
const CREDENTIAL_CACHE_MAX_ENTRIES = 512;

type CachedCredentialEntry = {
  credential: GitHubApiCredential | null;
  expiresAt: number;
};

type CredentialCacheState = {
  entries: Map<string, CachedCredentialEntry>;
  inFlight: Map<string, Promise<GitHubApiCredential | null>>;
};

const credentialCaches = new WeakMap<object, CredentialCacheState>();

function getCredentialCacheState(host: object): CredentialCacheState {
  let state = credentialCaches.get(host);
  if (!state) {
    state = { entries: new Map(), inFlight: new Map() };
    credentialCaches.set(host, state);
  }
  return state;
}

async function resolveLinkPreviewGitHubCredentialUncached(
  db: Db,
  scope: LinkPreviewScope,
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
  return resolveGitHubApiCredential(db, scope.companyId);
}

async function resolveCachedCredential(
  cacheHost: object,
  db: Db,
  scope: LinkPreviewScope,
): Promise<GitHubApiCredential | null> {
  const state = getCredentialCacheState(cacheHost);
  const key = JSON.stringify([scope.companyId, scope.userId ?? null]);
  const now = Date.now();
  const cached = state.entries.get(key);
  if (cached && cached.expiresAt > now) {
    state.entries.delete(key);
    state.entries.set(key, cached);
    return cached.credential;
  }
  if (cached) state.entries.delete(key);

  const pending = state.inFlight.get(key);
  if (pending) return pending;

  const request = resolveLinkPreviewGitHubCredentialUncached(db, scope)
    .then((credential) => {
      state.entries.delete(key);
      state.entries.set(key, { credential, expiresAt: Date.now() + CREDENTIAL_CACHE_TTL_MS });
      while (state.entries.size > CREDENTIAL_CACHE_MAX_ENTRIES) {
        const oldest = state.entries.keys().next().value;
        if (oldest !== undefined) state.entries.delete(oldest);
      }
      return credential;
    })
    .finally(() => {
      if (state.inFlight.get(key) === request) {
        state.inFlight.delete(key);
      }
    });

  state.inFlight.set(key, request);
  return request;
}

/** Only the viewer's own connection is eligible. Never borrow the task assignee's identity. */
export async function resolveLinkPreviewGitHubCredential(db: Db, scope: LinkPreviewScope) {
  if (db !== null && typeof db === "object") {
    return resolveCachedCredential(db, db, scope);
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
  const cacheHost: object = db !== null && typeof db === "object" ? db : {};
  const scopeStorage = new AsyncLocalStorage<LinkPreviewScope>();
  const pullRequestResolver = createGitHubExternalObjectProvider(db, {
    ...options,
    mergeQueueCache,
    credentialProvider: options?.credentialProvider ?? ((companyId) => {
      const activeScope = scopeStorage.getStore() ?? { companyId, userId: null };
      return resolveCachedCredential(cacheHost, db, activeScope);
    }),
  }).resolvers.find((candidate) => candidate.objectType === "pull_request")!;

  return {
    key: "github",
    async resolve(target, scope, signal) {
      const [, owner, repo, , number] = new URL(target.canonicalUrl).pathname.split("/");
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
