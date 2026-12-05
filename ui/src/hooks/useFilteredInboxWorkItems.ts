import { useMemo } from "react";
import type { InboxWorkItem } from "../lib/inbox";
import { filterInboxWorkItems } from "../lib/inbox-work-item-filters";
import type { IssueFilterState } from "../lib/issue-filters";
import { useIssueUpdatedFilterNow } from "./useIssueUpdatedFilterNow";

export function useFilteredInboxWorkItems(
  items: InboxWorkItem[],
  filters: IssueFilterState,
  dismissedAtByKey: ReadonlyMap<string, number>,
  includeApprovalHistory: boolean,
) {
  const datedRows = useMemo(
    () => items.filter((item) => item.kind !== "issue").map((item) => ({ updatedAt: new Date(item.timestamp) })),
    [items],
  );
  // Reuse the task filter's deadline scheduler so an idle page also ages out decisions.
  const now = useIssueUpdatedFilterNow(datedRows, filters.updatedWithin);
  return useMemo(
    () => filterInboxWorkItems(items, filters, dismissedAtByKey, includeApprovalHistory, now),
    [items, filters, dismissedAtByKey, includeApprovalHistory, now],
  );
}
