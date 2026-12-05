import { startsWithQueryKey } from "./live-reconcile";
import { getPageVisibility } from "./page-visibility";
import type { InvalidateOptions, InvalidateQueryFilters, QueryClient } from "@tanstack/react-query";

/**
 * Coalesces React Query invalidations triggered by the live-events stream.
 *
 * `LiveUpdatesProvider` used to call `queryClient.invalidateQueries(...)`
 * synchronously for every websocket event. During an active agent run these
 * fire many times per second, and each invalidation cascades into refetches
 * and re-renders — the dominant source of steady-state CPU churn (and, over a
 * long-lived tab, off-heap allocation growth).
 *
 * The batcher collects invalidation filters over a short window, de-duplicates
 * identical ones, and flushes them in a single pass at most once per interval.
 * A trailing-throttle (not a pure debounce) is used deliberately: during a
 * continuous event stream a pure debounce would never flush, so UI updates
 * would stall; throttling guarantees the buffered invalidations flush every
 * `intervalMs`.
 */
export interface InvalidationBatcher {
  /** Schedule an invalidation; resolves once the batched flush has run. */
  schedule: (filters: InvalidateQueryFilters, options?: InvalidateOptions) => Promise<void>;
  /** Flush any buffered invalidations immediately (e.g. before teardown). */
  flush: () => Promise<void>;
  /**
   * Record a fresh baseline time for spaced lanes (for example right after an
   * initial boot load) so the first live event does not trigger an immediate
   * duplicate refetch wave on top of data that just loaded.
   */
  markBaseline?: (at?: number) => void;
  /** Drop queued entries and cancel any armed timer without disturbing in-flight flushes. */
  clearPending?: () => void;
  dispose: () => void;
}

export const DEFAULT_INVALIDATION_INTERVAL_MS = 300;

type Deferred = { promise: Promise<void>; resolve: () => void };

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type PendingInvalidation = {
  filters: InvalidateQueryFilters;
  options?: InvalidateOptions;
};

function normalizeInvalidateOptions(options?: InvalidateOptions): InvalidateOptions | undefined {
  if (!options) return undefined;
  const normalized: InvalidateOptions = {};
  if (options.cancelRefetch !== undefined) normalized.cancelRefetch = options.cancelRefetch;
  if (options.throwOnError !== undefined) normalized.throwOnError = options.throwOnError;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function mergeInvalidateOptions(
  previous?: InvalidateOptions,
  next?: InvalidateOptions,
): InvalidateOptions | undefined {
  const prevCancel = previous?.cancelRefetch ?? true;
  const nextCancel = next?.cancelRefetch ?? true;
  const throwOnError = Boolean(previous?.throwOnError || next?.throwOnError);
  const merged: InvalidateOptions = {};
  // Only preserve cancelRefetch: false if every coalesced schedule opted out
  // of cancelling in-flight refetches.
  if (prevCancel === false && nextCancel === false) merged.cancelRefetch = false;
  if (throwOnError) merged.throwOnError = true;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Minimum time between two flushes of the ambient lane. Company-wide lists and
 * projections (sidebar task summaries, the agent list, issue lists, badges)
 * change on almost every run or task event in a busy company. After the lane
 * has been quiet for this interval, an event refreshes them within one normal
 * batch. An event inside the interval waits until the interval ends, so the
 * lane flushes at most once per interval instead of on every batch.
 */
export const AMBIENT_INVALIDATION_SPACING_MS = 10_000;

/**
 * Minimum time between two off-surface ambient refreshes of the sidebar
 * attention summary (`GET /attention/summary`) triggered by indirect run or
 * task events while the user is not viewing `/decisions` or
 * `/issues?view=needs_attention`. Direct attention events (`attention.*`,
 * approvals, interactions, join requests, decisions, budget incidents) and
 * on-surface views continue to use the fast lane.
 */
export const OFF_SURFACE_ATTENTION_SPACING_MS = 45_000;

export function createInvalidationBatcher(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  intervalMs: number = DEFAULT_INVALIDATION_INTERVAL_MS,
  options: { minSpacingMs?: number } = {},
): InvalidationBatcher {
  const minSpacingMs = options.minSpacingMs ?? 0;
  // End of the last flush that sent invalidations; spacing counts from it.
  let lastFlushAt = Number.NEGATIVE_INFINITY;
  let inFlightFlushes = 0;
  // Incremented on dispose() so in-flight flushes from before a tab hide never
  // re-arm timers or skew spacing, while the batcher remains reusable when the
  // tab returns.
  let generation = 0;
  // Keyed by a stable serialization of the filters so repeated invalidations of
  // the same key (the common case) collapse to one entry.
  const pending = new Map<string, PendingInvalidation>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Resolves when the currently-buffered window has been flushed. `schedule`
  // hands this back so callers that await it observe the real invalidation.
  let windowDeferred: Deferred | null = null;

  const armTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size === 0) return;
    if (minSpacingMs > 0 && inFlightFlushes > 0) return;
    // Leading edge: a quiet lane flushes after the normal batch interval.
    // Trailing edge: a busy lane waits until its spacing has elapsed since
    // the previous flush completed.
    const delay = Math.max(intervalMs, lastFlushAt + minSpacingMs - Date.now());
    const armedGeneration = generation;
    timer = setTimeout(() => {
      timer = null;
      if (armedGeneration !== generation || pending.size === 0) return;
      if (minSpacingMs > 0 && inFlightFlushes > 0) return;
      if (minSpacingMs > 0 && lastFlushAt + minSpacingMs - Date.now() > 0) {
        armTimer();
        return;
      }
      void flush();
    }, delay);
  };

  const flush = async (): Promise<void> => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const deferred = windowDeferred;
    windowDeferred = null;
    if (pending.size === 0) {
      deferred?.resolve();
      return;
    }
    const entries = removeCoveredFilters([...pending.values()]);
    pending.clear();
    const flushGeneration = generation;
    lastFlushAt = Date.now();
    inFlightFlushes += 1;
    try {
      await Promise.all(entries.map(({ filters, options: invalidateOptions }) => {
        const effective = getPageVisibility().visible ? filters : { ...filters, refetchType: "none" as const };
        return invalidateOptions
          ? queryClient.invalidateQueries(effective, invalidateOptions)
          : queryClient.invalidateQueries(effective);
      }));
    } finally {
      deferred?.resolve();
      if (flushGeneration === generation) {
        inFlightFlushes -= 1;
        lastFlushAt = Math.max(lastFlushAt, Date.now());
        // Re-arm from completion time if invalidations arrived while this spaced
        // flush was in flight so slow reads never overlap or cancel each other.
        if (minSpacingMs > 0 && inFlightFlushes === 0 && pending.size > 0) {
          armTimer();
        }
      }
    }
  };

  const schedule = (filters: InvalidateQueryFilters, invalidateOptions?: InvalidateOptions): Promise<void> => {
    const key = serializeFilters(filters);
    const normalizedOptions = normalizeInvalidateOptions(invalidateOptions);
    const existing = pending.get(key);
    pending.set(key, {
      filters,
      options: existing ? mergeInvalidateOptions(existing.options, normalizedOptions) : normalizedOptions,
    });
    if (windowDeferred === null) {
      windowDeferred = createDeferred();
    }
    if (timer === null && (minSpacingMs === 0 || inFlightFlushes === 0)) {
      armTimer();
    }
    return windowDeferred.promise;
  };

  const markBaseline = (at: number = Date.now()) => {
    if (minSpacingMs <= 0) return;
    lastFlushAt = Math.max(lastFlushAt, at);
    if (timer !== null && inFlightFlushes === 0 && pending.size > 0) {
      armTimer();
    }
  };

  const clearPending = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending.clear();
    // Release any awaiters so callers do not hang when a faster lane supersedes this entry.
    windowDeferred?.resolve();
    windowDeferred = null;
  };

  const dispose = () => {
    generation += 1;
    inFlightFlushes = 0;
    clearPending();
  };

  return { schedule, flush, markBaseline, clearPending, dispose };
}

let uniqueFilterCounter = 0;

const EXCLUDED_QUERY_KEYS = Symbol("excludedQueryKeys");
type QueryKeyPrefix = readonly unknown[];
type ExclusionPredicate = ((query: { queryKey: readonly unknown[] }) => boolean) & {
  [EXCLUDED_QUERY_KEYS]: readonly QueryKeyPrefix[];
};

/**
 * A `predicate` that skips queries under the given key prefixes. Unlike an
 * arbitrary predicate, the batcher can read its exclusions, so repeated
 * invalidations with the same key and exclusions still coalesce into one, and
 * the filter still covers its non-excluded children in the same batch.
 */
export function excludingQueryKeys(...excluded: QueryKeyPrefix[]): ExclusionPredicate {
  const predicate = ((query: { queryKey: readonly unknown[] }) =>
    !excluded.some((prefix) => startsWithQueryKey(query.queryKey, prefix))) as ExclusionPredicate;
  predicate[EXCLUDED_QUERY_KEYS] = excluded;
  return predicate;
}

function readExclusions(filters: InvalidateQueryFilters): readonly QueryKeyPrefix[] | null {
  const predicate = filters.predicate as Partial<ExclusionPredicate> | undefined;
  if (typeof predicate !== "function") return [];
  return predicate[EXCLUDED_QUERY_KEYS] ?? null;
}

function filterBehaviorKey(filters: InvalidateQueryFilters, options?: InvalidateOptions): string {
  return JSON.stringify([
    filters.type ?? "all",
    filters.refetchType ?? filters.type ?? "active",
    filters.stale ?? null,
    filters.fetchStatus ?? null,
    options?.cancelRefetch ?? true,
  ]);
}

/** A collection prefix already refreshes its children in the same batch. */
function removeCoveredFilters(entries: PendingInvalidation[]): PendingInvalidation[] {
  // Each prefix keeps the exclusions of every filter that names it; a plain
  // prefix has none.
  const prefixesByBehavior = new Map<string, Map<string, Array<readonly QueryKeyPrefix[]>>>();
  const isScalar = (value: unknown) => value === null || typeof value === "string"
    || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value);
  for (const { filters: filter, options } of entries) {
    const exclusions = readExclusions(filter);
    if (!exclusions || filter.exact || !filter.queryKey?.every(isScalar)) continue;
    const behavior = filterBehaviorKey(filter, options);
    const prefixes = prefixesByBehavior.get(behavior) ?? new Map<string, Array<readonly QueryKeyPrefix[]>>();
    const keyJson = JSON.stringify(filter.queryKey);
    prefixes.set(keyJson, [...(prefixes.get(keyJson) ?? []), exclusions]);
    prefixesByBehavior.set(behavior, prefixes);
  }
  return entries.filter(({ filters: filter, options }) => {
    const ownExclusions = readExclusions(filter);
    if (!ownExclusions || !filter.queryKey) return true;
    const prefixes = prefixesByBehavior.get(filterBehaviorKey(filter, options));
    if (!prefixes) return true;
    const key = filter.queryKey;
    // An excluded subtree overlapping this filter's subtree is not refreshed by
    // the covering prefix, so that prefix does not cover this filter.
    const coveredBy = (exclusions: readonly QueryKeyPrefix[]) =>
      !exclusions.some((excluded) => startsWithQueryKey(key, excluded) || (!filter.exact && startsWithQueryKey(excluded, key)));
    // A non-exact filter covers itself, so only check its shorter prefixes.
    // A filter with exclusions is also covered by a plain filter on its own key.
    const hasExclusions = ownExclusions.length > 0;
    const last = filter.exact || hasExclusions ? key.length : key.length - 1;
    for (let length = 0; length <= last; length += 1) {
      if (length > 0 && !isScalar(key[length - 1])) break;
      const prefixEntries = prefixes.get(JSON.stringify(key.slice(0, length)));
      const sameKeyNonExact = length === key.length && !filter.exact;
      if (prefixEntries?.some((exclusions) => sameKeyNonExact ? exclusions.length === 0 : coveredBy(exclusions))) return false;
    }
    return true;
  });
}

function serializeFilters(filters: InvalidateQueryFilters): string {
  // A predicate is an opaque function — two predicate-based filters can never be
  // proven equal, so never coalesce them (that would silently drop one). Give
  // each its own key.
  const exclusions = readExclusions(filters);
  if (exclusions === null) {
    return `__predicate__:${(uniqueFilterCounter += 1)}`;
  }
  // Query selection and refetch behavior both belong to the identity. In
  // particular, dropping an idle/fresh filter in favor of a paused/stale one
  // can lose the only refresh that actually matches a cached query.
  try {
    return JSON.stringify([
      filters.queryKey ?? null,
      filterBehaviorKey(filters),
      filters.exact ?? false,
      ...(exclusions.length > 0 ? [{ excluding: exclusions }] : []),
    ]);
  } catch {
    // Non-serializable filter (shouldn't happen for our query keys) — fall back
    // to a unique key so it is never dropped.
    return `__nonserializable__:${(uniqueFilterCounter += 1)}`;
  }
}

/**
 * Wrap a QueryClient so `invalidateQueries` is routed through `batcher` while
 * every other method (reads, `setQueryData`, …) passes straight through to the
 * real client. Returned value is a `QueryClient` and can be used anywhere one
 * is expected. Private class fields keep working because methods are bound to
 * the real client via `Reflect.get(target, prop, target)`.
 *
 * The batched `invalidateQueries` returns a promise that resolves only after the
 * flush actually runs, so callers that await it still observe completion.
 */
export function createCoalescingQueryClient(
  queryClient: QueryClient,
  batcher: InvalidationBatcher,
): QueryClient {
  return new Proxy(queryClient, {
    get(target, prop) {
      if (prop === "invalidateQueries") {
        return (filters?: InvalidateQueryFilters, options?: InvalidateOptions) =>
          batcher.schedule(filters ?? {}, options);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Route invalidations to one of two batchers by query key. `isAmbient` selects
 * the slower lane (see `AMBIENT_INVALIDATION_SPACING_MS`). Every other filter,
 * including one without a query key, uses the fast lane.
 */
export function createLaneRoutingBatcher(
  fast: InvalidationBatcher,
  ambient: InvalidationBatcher,
  isAmbient: (queryKey: readonly unknown[]) => boolean,
): InvalidationBatcher {
  return {
    schedule: (filters, options) =>
      (filters.queryKey && isAmbient(filters.queryKey) ? ambient : fast).schedule(filters, options),
    flush: async () => {
      await Promise.all([fast.flush(), ambient.flush()]);
    },
    markBaseline: (at?: number) => {
      fast.markBaseline?.(at);
      ambient.markBaseline?.(at);
    },
    dispose: () => {
      fast.dispose();
      ambient.dispose();
    },
  };
}

export interface MultiLaneInvalidationBatcher<Lane extends string> extends InvalidationBatcher {
  flushLane: (lane: Lane) => Promise<void>;
  markBaseline: (at?: number) => void;
}

/**
 * Route invalidations across named lanes (e.g. fast, ambient, calmAttention).
 */
export function createMultiLaneBatcher<Lane extends string>(
  lanes: Record<Lane, InvalidationBatcher>,
  selectLane: (filters: InvalidateQueryFilters) => Lane,
): MultiLaneInvalidationBatcher<Lane> {
  const allLanes = Object.values(lanes) as InvalidationBatcher[];
  return {
    schedule: (filters, options) => lanes[selectLane(filters)].schedule(filters, options),
    flush: async () => {
      await Promise.all(allLanes.map((lane) => lane.flush()));
    },
    flushLane: async (lane) => {
      await lanes[lane].flush();
    },
    markBaseline: (at?: number) => {
      for (const lane of allLanes) lane.markBaseline?.(at);
    },
    dispose: () => {
      for (const lane of allLanes) lane.dispose();
    },
  };
}
