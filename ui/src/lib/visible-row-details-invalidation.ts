import type { QueryClient } from "@tanstack/react-query";

type VisibleRowDetailInvalidationListener = (companyId: string, issueId?: string | null) => void;

const visibleRowDetailListeners = new WeakMap<QueryClient, Set<VisibleRowDetailInvalidationListener>>();
let dispatchingVisibleRowDetailInvalidation = 0;

export function subscribeVisibleRowDetailInvalidations(
  queryClient: QueryClient,
  listener: VisibleRowDetailInvalidationListener,
): () => void {
  let listeners = visibleRowDetailListeners.get(queryClient);
  if (!listeners) {
    listeners = new Set();
    visibleRowDetailListeners.set(queryClient, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

export function isDispatchingVisibleRowDetailInvalidation(): boolean {
  return dispatchingVisibleRowDetailInvalidation > 0;
}

export function runWithVisibleRowDetailInvalidationDispatch(
  queryClient: QueryClient,
  companyId: string,
  issueId: string | null | undefined,
  invalidateCache: () => void,
): void {
  dispatchingVisibleRowDetailInvalidation += 1;
  try {
    invalidateCache();
  } finally {
    dispatchingVisibleRowDetailInvalidation -= 1;
  }
  const listeners = visibleRowDetailListeners.get(queryClient);
  if (listeners) {
    for (const listener of listeners) {
      listener(companyId, issueId);
    }
  }
}
