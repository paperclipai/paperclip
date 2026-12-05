import type { InboxWorkItem } from "./inbox";
import { getInboxWorkItemKey, isInboxEntityDismissed } from "./inbox";
import { issueUpdatedTimeRange, type IssueFilterState } from "./issue-filters";

/** Task rows have already passed applyIssueFilters. Filter the other row types before search and grouping. */
export function filterInboxWorkItems(
  items: InboxWorkItem[],
  filters: IssueFilterState,
  dismissedAtByKey: ReadonlyMap<string, number>,
  includeApprovalHistory = false,
  now: Date = new Date(),
): InboxWorkItem[] {
  // Decisions have no task status, assignment, project, labels, or execution metadata.
  // A task-specific constraint must exclude them instead of silently being ignored.
  const requiresTask = filters.statuses.length > 0
    || filters.priorities.length > 0
    || filters.assignees.length > 0
    || filters.creators.length > 0
    || filters.labels.length > 0
    || filters.projects.length > 0
    || filters.workspaces.length > 0
    || filters.externalObjectStatuses.length > 0
    || filters.liveOnly
    || filters.routineTasksOnly;
  const range = issueUpdatedTimeRange(filters, now);

  return items.filter((item) => {
    if (item.kind === "issue") return true;
    if (requiresTask) return false;
    if (range && (!Number.isFinite(item.timestamp)
      || (range.start != null && item.timestamp < range.start)
      || (range.end != null && item.timestamp >= range.end))) return false;

    // Explicit history includes dismissed decisions. Working views honor dismissal
    // until the source changes, using the same activity timestamp as Mine.
    if (item.kind === "approval" && includeApprovalHistory) return true;
    const activityAt = item.kind === "approval" ? item.approval.updatedAt
      : item.kind === "join_request" ? item.joinRequest.updatedAt ?? item.joinRequest.createdAt
        : item.run.createdAt;
    return !isInboxEntityDismissed(dismissedAtByKey, getInboxWorkItemKey(item), activityAt);
  });
}
