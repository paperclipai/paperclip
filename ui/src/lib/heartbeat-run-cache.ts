import type { QueryClient } from "@tanstack/react-query";

export const TERMINAL_RUN_READ_GC_TIME_MS = 10 * 60_000;

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
]);

export function isTerminalRunStatus(status: string | undefined): boolean {
  return Boolean(status && TERMINAL_RUN_STATUSES.has(status));
}

export function runEventsQueryKey(runId: string, afterSeq: number, limit: number) {
  return ["run-events", runId, afterSeq, limit] as const;
}

export function runLogPagesQueryKeyPrefix(runId: string) {
  return ["run-log-page", runId] as const;
}

export function runLogPageQueryKey(
  runId: string,
  logRef: string | null | undefined,
  logBytes: number | null | undefined,
  offset: number,
  limitBytes: number,
) {
  return ["run-log-page", runId, logRef ?? null, logBytes ?? null, offset, limitBytes] as const;
}

export async function fetchCachedTerminalRunRead<T>(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal.aborted) {
    throw new DOMException("History read cancelled", "AbortError");
  }
  const onAbort = () => {
    void queryClient.cancelQueries({ queryKey, exact: true });
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await queryClient.fetchQuery({
      queryKey,
      queryFn: ({ signal: querySignal }) => read(querySignal),
      staleTime: Infinity,
      gcTime: TERMINAL_RUN_READ_GC_TIME_MS,
      retry: false, // query-error-ok: caller (useResilientFetch / events loop) owns retries
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

const liveObservedRunsByClient = new WeakMap<QueryClient, Set<string>>();

function liveObservedRunKey(scope: string, runId: string) {
  return `${scope}:${runId}`;
}

export function markRunObservedLive(queryClient: QueryClient, scope: string, runId: string) {
  let set = liveObservedRunsByClient.get(queryClient);
  if (!set) {
    set = new Set();
    liveObservedRunsByClient.set(queryClient, set);
  }
  set.add(liveObservedRunKey(scope, runId));
}

export function consumeRunObservedLive(queryClient: QueryClient, scope: string, runId: string): boolean {
  const set = liveObservedRunsByClient.get(queryClient);
  if (!set) return false;
  return set.delete(liveObservedRunKey(scope, runId));
}
