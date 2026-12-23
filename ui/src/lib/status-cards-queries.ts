import { queryOptions, type QueryKey } from "@tanstack/react-query";
import { statusCardsApi } from "@/api/statusCards";
import { queryKeys } from "@/lib/queryKeys";

export const STATUS_CARD_DETAIL_STALE_TIME_MS = 30_000;

export function isFreshOnlyStatusCardQueryKey(key: QueryKey): boolean {
  if (typeof key[2] !== "string") return false;
  const detailPrefix = queryKeys.statusCards.detail(key[2]);
  return key.length >= detailPrefix.length && detailPrefix.every((part, index) => Object.is(part, key[index]));
}

export function statusCardUpdatesQuery(cardId: string) {
  return queryOptions({
    queryKey: queryKeys.statusCards.updates(cardId),
    queryFn: () => statusCardsApi.updates(cardId),
    staleTime: STATUS_CARD_DETAIL_STALE_TIME_MS,
  });
}

export function statusCardSummaryRevisionsQuery(cardId: string) {
  return queryOptions({
    queryKey: queryKeys.statusCards.summaryRevisions(cardId),
    queryFn: () => statusCardsApi.summaryRevisions(cardId),
    staleTime: STATUS_CARD_DETAIL_STALE_TIME_MS,
  });
}

export function statusCardDryRunQuery(cardId: string) {
  return queryOptions({
    queryKey: queryKeys.statusCards.dryRun(cardId),
    queryFn: () => statusCardsApi.dryRun(cardId),
    staleTime: STATUS_CARD_DETAIL_STALE_TIME_MS,
  });
}
