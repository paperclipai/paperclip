import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./queryKeys";

export function refreshRecentTaskSummaries(
  client: QueryClient, companyId: string, issueId: string | null,
  parentIds: readonly string[] | undefined,
) {
  // Non-task events (such as `heartbeat.run.queued` without an issueId) carry
  // neither an issueId nor parent hints and cannot affect task summaries.
  if (!issueId && !parentIds) return;
  // Old servers have no parent hints. Keep their summary fallback when an
  // issueId is present, while current servers identify new children even
  // outside every cached page.
  if (!parentIds) {
    void client.invalidateQueries({ queryKey: queryKeys.issues.summaries(companyId) });
    return;
  }
  const affected = new Set(parentIds);
  if (issueId) affected.add(issueId);
  const batches = client.getQueryCache().findAll({ queryKey: queryKeys.issues.summaries(companyId) });
  for (const batch of batches) {
    const rows = batch.state.data;
    if (Array.isArray(rows)) for (const row of rows) {
      if (row.companyId === companyId && row.id === issueId && typeof row.parentId === "string") affected.add(row.parentId);
    }
  }
  for (const batch of batches) {
    const ids = batch.queryKey[4];
    const rows = batch.state.data;
    if ((Array.isArray(ids) && ids.some(id => affected.has(id)))
      || (Array.isArray(rows) && rows.some(row => affected.has(row?.id)))) {
      void client.invalidateQueries({ queryKey: batch.queryKey, exact: true });
    }
  }
}
