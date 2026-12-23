import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { IssueWorkProduct } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { resolveCanonicalIssueId } from "@/lib/issue-alias-cache";
import { readFromIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { queryKeys } from "@/lib/queryKeys";
import { keepPreviousDataForSameQueryTail } from "@/lib/query-placeholder-data";

const WORK_PRODUCTS_STALE_TIME_MS = 30_000;

/** Saved rows stay authoritative while GitHub enriches matching PR versions. */
export function useIssueWorkProducts(
  issueId: string | null | undefined,
  options?: { enableProviderRefresh?: boolean },
) {
  const queryClient = useQueryClient();
  const canonicalIssueId = resolveCanonicalIssueId(queryClient, issueId);
  const storedKey = queryKeys.issues.workProducts(canonicalIssueId ?? "__none__");
  const stored = useQuery({
    queryKey: storedKey,
    queryFn: ({ signal }) =>
      readFromIssueChatBootstrap(
        queryClient,
        storedKey,
        canonicalIssueId!,
        (item) => item.issue.workProducts,
        () => issuesApi.listWorkProducts(canonicalIssueId!, { signal, fresh: true }),
      ),
    enabled: Boolean(canonicalIssueId),
    staleTime: WORK_PRODUCTS_STALE_TIME_MS,
    placeholderData: keepPreviousDataForSameQueryTail<IssueWorkProduct[]>(canonicalIssueId ?? "__none__"),
  });
  const pullRequests = useMemo(
    () => stored.data?.filter((product) => product.type === "pull_request") ?? [],
    [stored.data],
  );
  const pullRequestVersions = useMemo(
    () =>
      pullRequests.map((product) => {
        const updatedAt =
          product.updatedAt instanceof Date
            ? product.updatedAt.toISOString()
            : String(product.updatedAt ?? "");
        return `${product.id}:${updatedAt}`;
      }),
    [pullRequests],
  );
  const hasPullRequests = Boolean(canonicalIssueId) && pullRequests.length > 0;
  const providerEnabled = hasPullRequests && options?.enableProviderRefresh !== false;
  const provider = useQuery({
    // A saved PR change gets its own refresh; adding an artifact does not restart GitHub.
    queryKey: [...queryKeys.issues.workProductPullRequestRefresh(canonicalIssueId ?? "__none__"), pullRequestVersions],
    queryFn: ({ signal }) => issuesApi.listWorkProducts(canonicalIssueId!, { refreshPullRequests: true, signal, fresh: true }),
    enabled: providerEnabled,
    staleTime: WORK_PRODUCTS_STALE_TIME_MS,
    placeholderData: (previousData, previousQuery) => {
      const prevKey = previousQuery?.queryKey;
      if (
        Array.isArray(prevKey) &&
        prevKey[0] === "issues" &&
        prevKey[1] === "work-product-pr-refresh" &&
        prevKey[2] === canonicalIssueId
      ) {
        return previousData;
      }
      return undefined;
    },
  });
  const data = useMemo(() => {
    const refreshed = new Map(provider.data?.map((product) => [product.id, product]));
    return stored.data?.map((product) => {
      const enriched = refreshed.get(product.id);
      if (product.type !== "pull_request" || !enriched
        || new Date(enriched.updatedAt).getTime() !== new Date(product.updatedAt).getTime()) return product;
      // Never replace the saved list, its review flags, or its links with a provider snapshot.
      return { ...product, metadata: enriched.metadata };
    });
  }, [stored.data, provider.data]);
  return {
    ...stored,
    data,
    isFetching: stored.isFetching || provider.isFetching,
    isError: stored.isError || provider.isError,
    error: stored.error ?? provider.error,
    refetch: async () => {
      await Promise.all([stored.refetch(), ...(providerEnabled ? [provider.refetch()] : [])]);
    },
  };
}
