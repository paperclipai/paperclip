import { and, eq, isNull, ne, or } from "drizzle-orm";
import { externalObjects, type Db } from "@paperclipai/db";
import {
  createGitHubExternalObjectProvider,
  matchesCompanySecretGitHubCache,
  type GitHubExternalObjectProviderOptions,
} from "./github-external-object-provider.js";
import {
  DEFAULT_GITHUB_TOKEN_SECRET_NAMES,
  resolveGitHubApiCredential,
  type GitHubApiCredential,
} from "./git-credentials.js";
import { computeResolvedTtlSeconds, type ExternalObjectResolverSnapshot } from "./external-objects.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";

const MERGED_PR_CACHE_TTL_MS = 24 * 60 * 60_000;
const CLOSED_PR_CACHE_TTL_MS = 2 * 60 * 60_000;

export type PullRequestMergeResolverOptions = GitHubExternalObjectProviderOptions;

export type GitHubPullRequestReference = {
  host: "github.com";
  owner: string;
  repo: string;
  number: number;
};

export type PullRequestMergeState = "merged" | "open" | "unknown";

export type PullRequestMergeDetails = {
  state: PullRequestMergeState;
  headRef: string | null;
  headSha: string | null;
  retryAtMs?: number;
  workProductState?: "open" | "draft" | "merged" | "closed";
  draft?: boolean;
  baseRef?: string | null;
  additions?: number | null;
  deletions?: number | null;
  changedFiles?: number | null;
};

export type PullRequestMergeStateResolver = (
  companyId: string,
  reference: GitHubPullRequestReference,
  signal?: AbortSignal,
) => Promise<PullRequestMergeState>;

export type PullRequestMergeDetailsResolver = (
  companyId: string,
  reference: GitHubPullRequestReference,
  signal?: AbortSignal,
) => Promise<PullRequestMergeDetails>;

export class MergeConfirmationProviderUnavailableError extends Error {
  constructor(readonly retryAtMs?: number) {
    super("Merge confirmation provider state is unavailable");
    this.name = "MergeConfirmationProviderUnavailableError";
  }
}

export const PULL_REQUEST_CACHE_MAX_ENTRIES = 1_000;

export function setBoundedPullRequestCacheEntry<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
) {
  cache.delete(key);
  while (cache.size >= PULL_REQUEST_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(key, value);
}

const GITHUB_PULL_REQUEST_URL_PATTERN = /https:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)/gi;
const GITHUB_PULL_REQUEST_SHORTHAND_PATTERN = /(^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9][0-9]*)\b/g;

function addPullRequestReference(
  references: Map<string, GitHubPullRequestReference>,
  owner: string,
  repo: string,
  rawNumber: string,
) {
  const number = Number(rawNumber);
  if (!Number.isSafeInteger(number) || number <= 0) return;
  const reference = { host: "github.com", owner, repo, number } as const;
  const key = `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
  if (!references.has(key)) references.set(key, reference);
}

export function extractGitHubPullRequestReferences(values: readonly unknown[]) {
  const references = new Map<string, GitHubPullRequestReference>();
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0) continue;
    GITHUB_PULL_REQUEST_URL_PATTERN.lastIndex = 0;
    for (const match of value.matchAll(GITHUB_PULL_REQUEST_URL_PATTERN)) {
      addPullRequestReference(references, match[1]!, match[2]!, match[3]!);
    }
    GITHUB_PULL_REQUEST_SHORTHAND_PATTERN.lastIndex = 0;
    for (const match of value.matchAll(GITHUB_PULL_REQUEST_SHORTHAND_PATTERN)) {
      addPullRequestReference(references, match[2]!, match[3]!, match[4]!);
    }
  }
  return [...references.values()];
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const sharedPullRequestDetailsInFlight = new WeakMap<object, Map<string, Promise<PullRequestMergeDetails>>>();

function getSharedPullRequestDetailsInFlight(db: Db): Map<string, Promise<PullRequestMergeDetails>> | null {
  if (db === null || typeof db !== "object") return null;
  let map = sharedPullRequestDetailsInFlight.get(db);
  if (!map) {
    map = new Map<string, Promise<PullRequestMergeDetails>>();
    sharedPullRequestDetailsInFlight.set(db, map);
  }
  return map;
}

function canQueryExternalObjects(db: Db): boolean {
  try {
    return db !== null
      && typeof db === "object"
      && typeof (db as { select?: unknown }).select === "function"
      && typeof (db as { insert?: unknown }).insert === "function";
  } catch {
    return false;
  }
}

function pullRequestExternalId(reference: GitHubPullRequestReference): string {
  return `${reference.owner.toLowerCase()}/${reference.repo.toLowerCase()}#pull/${reference.number}`;
}

function detailsFromStatusAndData(
  statusKey: string | null | undefined,
  data: Record<string, unknown> | null,
): PullRequestMergeDetails {
  const workProductState = statusKey === "open" || statusKey === "draft" || statusKey === "merged" || statusKey === "closed"
    ? statusKey
    : statusKey === "queued"
      ? "open"
      : undefined;
  return {
    state: statusKey === "merged" || data?.merged === true
      ? "merged"
      : statusKey === "open" || statusKey === "draft" || statusKey === "closed" || statusKey === "queued"
        ? "open"
        : "unknown",
    headRef: typeof data?.headRef === "string" ? data.headRef : null,
    headSha: typeof data?.headSha === "string" ? data.headSha : null,
    ...(workProductState ? { workProductState } : {}),
    draft: data?.draft === true,
    baseRef: typeof data?.baseRef === "string" ? data.baseRef : null,
    additions: typeof data?.additions === "number" ? data.additions : null,
    deletions: typeof data?.deletions === "number" ? data.deletions : null,
    changedFiles: typeof data?.changedFiles === "number" ? data.changedFiles : null,
  };
}

async function readCachedPullRequestObject(db: Db, companyId: string, externalId: string) {
  try {
    const rows = await db
      .select()
      .from(externalObjects)
      .where(and(
        eq(externalObjects.companyId, companyId),
        eq(externalObjects.providerKey, "github"),
        eq(externalObjects.objectType, "pull_request"),
        eq(externalObjects.externalId, externalId),
      ))
      .limit(1);
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

async function writeBackPullRequestSnapshot(
  db: Db,
  companyId: string,
  externalId: string,
  canonicalUrl: string,
  snapshot: ExternalObjectResolverSnapshot,
  cached: typeof externalObjects.$inferSelect | null,
  now: Date,
): Promise<void> {
  const isTerminal = snapshot.isTerminal ?? false;
  const nextStatusKey = snapshot.statusKey ?? null;
  const changed =
    !cached ||
    cached.statusKey !== nextStatusKey ||
    cached.isTerminal !== isTerminal ||
    (snapshot.remoteVersion != null && snapshot.remoteVersion !== cached.remoteVersion);
  const ttlSeconds = cached
    ? computeResolvedTtlSeconds(cached, snapshot.ttlSeconds ?? 300, changed, now)
    : Math.max(1, snapshot.ttlSeconds ?? 300);
  const nextRefreshAt = isTerminal ? null : new Date(now.getTime() + ttlSeconds * 1000);
  try {
    await db.transaction(async (tx) => {
      if (cached) {
        await notifyExternalObjectRefresh(tx, companyId, cached.id);
        await tx
          .update(externalObjects)
          .set({
            sanitizedCanonicalUrl: canonicalUrl,
            displayKey: snapshot.displayKey ?? null,
            iconKey: snapshot.iconKey ?? "github",
            displayTitle: snapshot.displayTitle ?? null,
            statusKey: nextStatusKey,
            statusLabel: snapshot.statusLabel ?? null,
            statusIconKey: snapshot.statusIconKey ?? null,
            statusCategory: snapshot.statusCategory,
            statusTone: snapshot.statusTone,
            liveness: "fresh",
            isTerminal,
            data: snapshot.data ?? {},
            remoteVersion: snapshot.remoteVersion ?? null,
            etag: snapshot.etag ?? null,
            lastResolvedAt: now,
            lastChangedAt: changed ? now : cached.lastChangedAt,
            lastErrorAt: null,
            lastErrorCode: null,
            lastErrorMessage: null,
            nextRefreshAt,
            updatedAt: now,
          })
          .where(and(
            eq(externalObjects.id, cached.id),
            eq(externalObjects.companyId, companyId),
            eq(externalObjects.updatedAt, cached.updatedAt),
            isNull(externalObjects.refreshToken),
            nextStatusKey === "merged"
              ? undefined
              : or(isNull(externalObjects.statusKey), ne(externalObjects.statusKey, "merged")),
          ));
        return;
      }

      await notifyExternalObjectRefresh(tx, companyId, {
        providerKey: "github",
        objectType: "pull_request",
        externalId,
      });
      await tx
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "github",
          objectType: "pull_request",
          externalId,
          sanitizedCanonicalUrl: canonicalUrl,
          displayKey: snapshot.displayKey ?? null,
          iconKey: snapshot.iconKey ?? "github",
          displayTitle: snapshot.displayTitle ?? null,
          statusKey: nextStatusKey,
          statusLabel: snapshot.statusLabel ?? null,
          statusIconKey: snapshot.statusIconKey ?? null,
          statusCategory: snapshot.statusCategory,
          statusTone: snapshot.statusTone,
          liveness: "fresh",
          isTerminal,
          data: snapshot.data ?? {},
          remoteVersion: snapshot.remoteVersion ?? null,
          etag: snapshot.etag ?? null,
          lastResolvedAt: now,
          lastChangedAt: now,
          lastErrorAt: null,
          lastErrorCode: null,
          lastErrorMessage: null,
          nextRefreshAt,
          refreshStartedAt: null,
          refreshToken: null,
          updatedAt: now,
        })
        .onConflictDoNothing({
          target: [
            externalObjects.companyId,
            externalObjects.providerKey,
            externalObjects.objectType,
            externalObjects.externalId,
          ],
        });
    });
  } catch {
    // Cache write-back is best-effort and must not fail the caller's read.
  }
}

async function touchNotModifiedPullRequestObject(
  db: Db,
  cached: typeof externalObjects.$inferSelect,
  companyId: string,
  etag: string | null | undefined,
  resultTtlSeconds: number | undefined,
  resultIsTerminal: boolean | undefined,
  now: Date,
): Promise<void> {
  const restoredTerminal = resultIsTerminal ?? cached.isTerminal;
  const ttlSeconds = computeResolvedTtlSeconds(cached, resultTtlSeconds ?? 300, false, now);
  const nextRefreshAt = restoredTerminal ? null : new Date(now.getTime() + ttlSeconds * 1000);
  try {
    await db.transaction(async (tx) => {
      await notifyExternalObjectRefresh(tx, companyId, cached.id);
      await tx
        .update(externalObjects)
        .set({
          ...(etag !== undefined ? { etag } : {}),
          liveness: "fresh",
          isTerminal: restoredTerminal,
          lastResolvedAt: now,
          lastErrorAt: null,
          lastErrorCode: null,
          lastErrorMessage: null,
          nextRefreshAt,
          updatedAt: now,
        })
        .where(and(
          eq(externalObjects.id, cached.id),
          eq(externalObjects.companyId, companyId),
          eq(externalObjects.updatedAt, cached.updatedAt),
          isNull(externalObjects.refreshToken),
        ));
    });
  } catch {
    // Best-effort cache touch.
  }
}

function awaitWithAbortFallback(
  promise: Promise<PullRequestMergeDetails>,
  signal?: AbortSignal,
): Promise<PullRequestMergeDetails> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve({ state: "unknown", headRef: null, headSha: null });
  return new Promise<PullRequestMergeDetails>((resolve, reject) => {
    const onAbort = () => resolve({ state: "unknown", headRef: null, headSha: null });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function createPullRequestMergeDetailsResolver(db: Db, options?: PullRequestMergeResolverOptions): PullRequestMergeDetailsResolver {
  const resolver = createGitHubExternalObjectProvider(db, options).resolvers
    .find((candidate) => candidate.objectType === "pull_request") ?? null;
  const hasCustomCredentials = Boolean(options?.credentialProvider || options?.tokenProvider);
  const secretNames = options?.secretNames ?? DEFAULT_GITHUB_TOKEN_SECRET_NAMES;
  const inFlight = !hasCustomCredentials
    ? (options?.fetch ? new Map<string, Promise<PullRequestMergeDetails>>() : getSharedPullRequestDetailsInFlight(db))
    : null;

  async function resolveUncoalesced(
    companyId: string,
    reference: GitHubPullRequestReference,
    signal?: AbortSignal,
  ): Promise<PullRequestMergeDetails> {
    if (!resolver) return { state: "unknown", headRef: null, headSha: null };
    const canUseDbCache = !hasCustomCredentials && canQueryExternalObjects(db);
    const canWriteBack = canUseDbCache;
    const externalId = pullRequestExternalId(reference);
    const canonicalUrl = `https://github.com/${reference.owner}/${reference.repo}/pull/${reference.number}`;
    const now = new Date();

    const cached = canUseDbCache ? await readCachedPullRequestObject(db, companyId, externalId) : null;
    const cachedData = cached ? readRecord(cached.data) : null;
    let cacheMatchesCurrentCredential = false;
    if (
      cached &&
      cachedData?._credentialSource === "company_secret" &&
      typeof cachedData?._credentialFingerprint === "string"
    ) {
      let currentCredential: GitHubApiCredential | null = null;
      try {
        currentCredential = await resolveGitHubApiCredential(db, companyId, { secretNames });
      } catch {
        currentCredential = null;
      }
      cacheMatchesCurrentCredential = matchesCompanySecretGitHubCache(cachedData, currentCredential);
      if (cacheMatchesCurrentCredential) {
        const isFreshMerged =
          (cached.statusKey === "merged" || cachedData?.merged === true) &&
          cached.liveness === "fresh" &&
          cached.lastResolvedAt !== null &&
          now.getTime() - cached.lastResolvedAt.getTime() < MERGED_PR_CACHE_TTL_MS;
        const isFreshClosed =
          cached.statusKey === "closed" &&
          cached.liveness === "fresh" &&
          cached.lastResolvedAt !== null &&
          now.getTime() - cached.lastResolvedAt.getTime() < CLOSED_PR_CACHE_TTL_MS;
        const isFresh = cached.liveness === "fresh" && cached.nextRefreshAt !== null && cached.nextRefreshAt > now;
        if (isFreshMerged || isFreshClosed || isFresh) {
          return detailsFromStatusAndData(cached.statusKey, cachedData);
        }
      }
    }

    const result = await resolver.resolve({
      companyId,
      signal,
      object: {
        externalId: `${reference.owner}/${reference.repo}#pull/${reference.number}`,
        sanitizedCanonicalUrl: canonicalUrl,
        ...(cached && cacheMatchesCurrentCredential && !hasCustomCredentials ? {
          etag: cached.etag,
          lastResolvedAt: cached.lastResolvedAt,
          statusKey: cached.statusKey,
        } : {}),
      },
    });
    if (!result.ok) {
      const retryAfter = result.retryAfterSeconds;
      const retry = result.errorCode === "github_rate_limited" &&
        typeof retryAfter === "number" && Number.isSafeInteger(retryAfter * 1000)
        ? { retryAtMs: Date.now() + Math.max(1000, retryAfter * 1000) }
        : {};
      if (
        cached &&
        cacheMatchesCurrentCredential &&
        !hasCustomCredentials &&
        (result.liveness === "rate_limited" || result.liveness === "unreachable")
      ) {
        if (cached.statusKey && cached.statusKey !== "not_found") {
          return { ...detailsFromStatusAndData(cached.statusKey, cachedData), ...retry };
        }
      }
      return { state: "unknown", headRef: null, headSha: null, ...retry };
    }
    if ("notModified" in result && result.notModified) {
      if (cached) {
        if (canWriteBack) {
          await touchNotModifiedPullRequestObject(db, cached, companyId, result.etag, result.ttlSeconds, result.isTerminal, now);
        }
        return detailsFromStatusAndData(cached.statusKey, cachedData);
      }
      return { state: "unknown", headRef: null, headSha: null };
    }

    if (canWriteBack && result.snapshot.statusKey !== "not_found") {
      await writeBackPullRequestSnapshot(db, companyId, externalId, canonicalUrl, result.snapshot, cached, now);
    }
    return detailsFromStatusAndData(result.snapshot.statusKey, readRecord(result.snapshot.data));
  }

  return async (companyId, reference, signal) => {
    if (!inFlight) return resolveUncoalesced(companyId, reference, signal);
    if (signal?.aborted) return { state: "unknown", headRef: null, headSha: null };
    const key = `${companyId}\u0000${pullRequestExternalId(reference)}`;
    let promise = inFlight.get(key);
    if (!promise) {
      promise = resolveUncoalesced(companyId, reference, undefined).finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
      inFlight.set(key, promise);
    }
    return awaitWithAbortFallback(promise, signal);
  };
}

export function createPullRequestMergeStateResolver(db: Db, options?: PullRequestMergeResolverOptions): PullRequestMergeStateResolver {
  const resolveDetails = createPullRequestMergeDetailsResolver(db, options);
  return async (companyId, reference, signal) => (await resolveDetails(companyId, reference, signal)).state;
}
