import { useMemo } from "react";
import { useQueries, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { ActivityEvent, RoutineRevisionDiffResponse } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { routinesApi } from "@/api/routines";
import { queryKeys } from "@/lib/queryKeys";
import {
  buildRoutineEditCardData,
  coalesceRoutineEditReceipts,
  extractRoutineEditReceipts,
  type TaskChatRoutineEditItem,
} from "@/components/task-chat/routine-edit-items";

const MAX_HYDRATED_ROUTINE_EDITS = 20;

function revisionDiffResults(results: UseQueryResult<RoutineRevisionDiffResponse>[]) {
  return results.map(({ data, error, refetch }) => ({ data, error, refetch }));
}

/**
 * Hydrates routine revision diff cards for `routine.revision_created` and
 * `routine.revision_restored` activity events emitted during this task's runs.
 * Multi-step edits to the same routine in one run are coalesced into a single
 * net diff card, and 403/404 responses degrade to a quiet notice card.
 */
export function useRoutineEditItems(
  events: readonly ActivityEvent[],
  companyId?: string | null,
): TaskChatRoutineEditItem[] {
  const queryClient = useQueryClient();
  const groups = useMemo(() => {
    const receipts = extractRoutineEditReceipts(events);
    const coalesced = coalesceRoutineEditReceipts(receipts);
    return coalesced.length > MAX_HYDRATED_ROUTINE_EDITS
      ? coalesced.slice(-MAX_HYDRATED_ROUTINE_EDITS)
      : coalesced;
  }, [events]);

  const queries = useQueries({
    queries: groups.map((group) => {
      const requestedBaseRevisionId = group.kind === "created" ? "none" : group.fromRevisionId;
      const baseKeyPart = requestedBaseRevisionId ?? "__prev__";
      return {
        queryKey: queryKeys.routines.revisionDiff(
          group.routineId,
          group.toRevisionId,
          requestedBaseRevisionId,
        ),
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          routinesApi.getRevisionDiff(
            group.routineId,
            group.toRevisionId,
            requestedBaseRevisionId,
            { signal },
          ),
        enabled: Boolean(companyId),
        staleTime: 60_000,
        placeholderData: () => {
          const prefix = queryKeys.routines.revisionDiffPrefix(group.routineId);
          const allQueries = queryClient.getQueryCache().findAll({ queryKey: prefix });
          // Never surface an earlier cached diff if any revision for this routine
          // has already failed with 403/404 (access revoked or routine deleted).
          for (const entry of allQueries) {
            const err = entry.state.error;
            if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
              return undefined;
            }
          }
          let latest: { data: RoutineRevisionDiffResponse; updatedAt: number } | null = null;
          for (const entry of allQueries) {
            const data = entry.state.data as RoutineRevisionDiffResponse | undefined;
            if (!data || entry.queryKey[4] !== baseKeyPart) continue;
            if (entry.state.status !== "success") continue;
            if (!latest || entry.state.dataUpdatedAt > latest.updatedAt) {
              latest = { data, updatedAt: entry.state.dataUpdatedAt };
            }
          }
          return latest?.data;
        },
        retry: (failureCount: number, error: unknown) => {
          if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
            return false;
          }
          return failureCount < 1;
        },
      };
    }),
    combine: revisionDiffResults,
  });

  return useMemo(() => {
    const items: TaskChatRoutineEditItem[] = [];
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i]!;
      const query = queries[i];
      if (!query) continue;

      if (query.error instanceof ApiError && (query.error.status === 403 || query.error.status === 404)) {
        const isForbidden = query.error.status === 403;
        items.push({
          id: group.id,
          kind: "routine_edit",
          timestamp: group.timestamp,
          routineId: group.routineId,
          presentation: {
            variant: "notice",
            notice: {
              kind: isForbidden ? "restricted" : "deleted",
              routineTitle: group.routineTitle,
              revisionNumber: group.toRevisionNumber,
              message: isForbidden
                ? "You don't have access to view this routine's revision diff."
                : "This routine or revision is no longer available.",
            },
          },
        });
        continue;
      }

      if (query.data) {
        items.push({
          id: group.id,
          kind: "routine_edit",
          timestamp: group.timestamp,
          routineId: group.routineId,
          presentation: {
            variant: "diff",
            card: buildRoutineEditCardData(group, query.data),
          },
        });
        continue;
      }

      if (query.error) {
        items.push({
          id: group.id,
          kind: "routine_edit",
          timestamp: group.timestamp,
          routineId: group.routineId,
          presentation: {
            variant: "notice",
            notice: {
              kind: "error",
              routineTitle: group.routineTitle,
              revisionNumber: group.toRevisionNumber,
              message: "Couldn't load this routine edit diff.",
              onRetry: () => {
                void query.refetch();
              },
            },
          },
        });
      }
    }
    return items;
  }, [groups, queries]);
}
