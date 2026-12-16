import { useCallback, useContext, useSyncExternalStore } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import type { IssueLabel } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";

const EMPTY_CATALOG: readonly IssueLabel[] = [];

/**
 * Reads a company's cached label catalog from React Query without requiring a
 * QueryClientProvider (safe in isolated unit tests and Storybook fixtures).
 */
export function useOptionalCompanyLabelCatalog(
  companyId?: string | null,
  explicitCatalog?: readonly IssueLabel[],
): readonly IssueLabel[] {
  const queryClient = useContext(QueryClientContext);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!queryClient || !companyId || explicitCatalog) return () => {};
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event?.query?.queryKey;
        const target = queryKeys.issues.labels(companyId);
        if (
          Array.isArray(key) &&
          key.length === target.length &&
          key.every((part, index) => part === target[index])
        ) {
          onStoreChange();
        }
      });
    },
    [queryClient, companyId, explicitCatalog],
  );

  const getSnapshot = useCallback((): readonly IssueLabel[] => {
    if (explicitCatalog) return explicitCatalog;
    if (!queryClient || !companyId) return EMPTY_CATALOG;
    return (
      queryClient.getQueryData<IssueLabel[]>(queryKeys.issues.labels(companyId)) ??
      EMPTY_CATALOG
    );
  }, [queryClient, companyId, explicitCatalog]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
