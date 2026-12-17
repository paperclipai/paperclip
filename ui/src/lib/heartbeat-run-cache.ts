import type { QueryClient } from "@tanstack/react-query";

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
