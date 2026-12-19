import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Issue, IssueSummary } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Keep sidebar rows in sync with both the fast header and full task cache.
 * The sidebar query alone establishes membership and viewer-specific fields.
 * Reading the cache directly avoids mounting a detail query per row.
 */
export function useLiveSidebarTasks<T extends Issue | IssueSummary>(
  companyId: string | null | undefined,
  confirmedRows: readonly T[] | undefined,
) {
  const queryClient = useQueryClient();
  const confirmed = useMemo(() => new Map((confirmedRows ?? []).filter((issue) => issue.companyId === companyId)
    .map((issue) => [issue.id, issue])), [confirmedRows, companyId]);
  const [live, setLive] = useState({ confirmed, rows: confirmed });

  useEffect(() => {
    if (!companyId || !confirmed.size) return;
    let rows = confirmed;
    const mergeCached = (value: unknown, source: "core" | "detail", fresh = false) => {
      if (!value || typeof value !== "object") return;
      const issue = value as Issue;
      const summary = rows.get(issue.id);
      if (!summary || issue.companyId !== companyId || issue.hiddenAt
        || typeof issue.title !== "string" || typeof issue.status !== "string"
        || !issue.updatedAt || !Object.hasOwn(issue, "projectId")) return;
      const version = new Date(issue.updatedAt).getTime();
      const previous = new Date(summary.updatedAt).getTime();
      // Preserve the summary's independently computed readiness on a tie
      // unless the task has just received a live update.
      if (!Number.isFinite(version) || version < previous || (version === previous && !fresh)) return;
      const next = {
        ...summary,
        status: issue.status,
        displayStatus: issue.displayStatus,
        externalConversationState: issue.externalConversationState === undefined
          ? summary.externalConversationState : issue.externalConversationState,
        // Core prefetches omit coverage. A full detail read can clear it.
        blockerAttention: source === "core" && issue.status === "blocked" && issue.blockerAttention === undefined
          ? summary.blockerAttention : issue.blockerAttention,
        updatedAt: issue.updatedAt,
        title: issue.title,
        identifier: issue.identifier,
      };
      if (rows === confirmed || fresh) rows = new Map(rows);
      rows.set(issue.id, next);
      return true;
    };
    for (const { id, identifier } of confirmed.values()) {
      for (const ref of identifier ? [id, identifier] : [id]) {
        const key = queryKeys.issues.detail(ref);
        mergeCached(queryClient.getQueryData(key), "detail");
        mergeCached(queryClient.getQueryData([...key, "core"]), "core");
      }
    }
    if (rows !== confirmed) setLive({ confirmed, rows });
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      const key = event.query.queryKey;
      if (key[0] !== "issues" || key[1] !== "detail" ||
        !(key.length === 3 || (key.length === 4 && key[3] === "core"))) return;
      if (mergeCached(event.query.state.data, key[3] === "core" ? "core" : "detail", true)) {
        setLive({ confirmed, rows });
      }
    });
  }, [companyId, queryClient, confirmed]);

  return live.confirmed === confirmed ? live.rows : confirmed;
}
