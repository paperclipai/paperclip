import { useMemo } from "react";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import type {
  ActivityEvent,
  CompanyRecordDetail,
  RecordDatabaseDetail,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { recordsApi } from "@/api/records";
import { queryKeys } from "@/lib/queryKeys";
import {
  buildRecordActivityItems,
  extractRecordActivityReceipts,
  type TaskChatRecordActivityItem,
} from "@/components/task-chat/record-activity-items";

const MAX_HYDRATED_RECORDS = 40;

function isRedactedError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 403 || error.status === 404;
  }
  return false;
}

/**
 * Hydrates live, viewer-authorized record and database details for `record.*`
 * activity events emitted during this task's runs, mirroring `useProjectCreatedItems`.
 * Never leaks restricted record fields: a 403/404 response resolves to a redacted card.
 */
export function useRecordActivityItems(
  events: readonly ActivityEvent[],
  companyId?: string | null,
): TaskChatRecordActivityItem[] {
  const receipts = useMemo(() => extractRecordActivityReceipts(events), [events]);

  const { recordIds, databaseIds, preRedactedIds } = useMemo(() => {
    const recSet = new Set<string>();
    const dbSet = new Set<string>();
    const redactedSet = new Set<string>();
    for (const r of receipts) {
      if (r.redacted) {
        redactedSet.add(r.recordId);
      }
    }
    // Keep the most recent non-redacted unique records if a thread ever touches > MAX_HYDRATED_RECORDS.
    for (let i = receipts.length - 1; i >= 0; i -= 1) {
      const r = receipts[i]!;
      if (r.redacted || redactedSet.has(r.recordId)) {
        continue;
      }
      if (recSet.size < MAX_HYDRATED_RECORDS) {
        recSet.add(r.recordId);
      }
      if (r.databaseId) {
        dbSet.add(r.databaseId);
      }
    }
    return {
      recordIds: Array.from(recSet),
      databaseIds: Array.from(dbSet),
      preRedactedIds: redactedSet,
    };
  }, [receipts]);

  const recordResults = useQueries({
    queries: recordIds.map((recordId) => ({
      queryKey: queryKeys.records.detail(companyId ?? "", recordId),
      queryFn: () => recordsApi.getRecord(companyId!, recordId, { includeArchived: true }),
      enabled: Boolean(companyId),
      staleTime: 30_000,
    })),
    combine: (results: UseQueryResult<CompanyRecordDetail>[]) => {
      const records = new Map<string, CompanyRecordDetail>();
      const redacted = new Set<string>(preRedactedIds);
      results.forEach((result, idx) => {
        const id = recordIds[idx];
        if (!id) return;
        // Redaction must take precedence over stale cached data if a background
        // refresh returns 403/404 after access is revoked or the record is removed.
        if (result.error && isRedactedError(result.error)) {
          redacted.add(id);
        } else if (result.data) {
          records.set(id, result.data);
        }
      });
      return { records, redacted };
    },
  });

  // Also include any databaseIds discovered from hydrated records.
  const allDatabaseIds = useMemo(() => {
    const set = new Set(databaseIds);
    for (const rec of recordResults.records.values()) {
      set.add(rec.databaseId);
    }
    return Array.from(set);
  }, [databaseIds, recordResults.records]);

  const databasesById = useQueries({
    queries: allDatabaseIds.map((dbId) => ({
      queryKey: queryKeys.records.database(companyId ?? "", dbId, false),
      queryFn: () => recordsApi.getDatabase(companyId!, dbId),
      enabled: Boolean(companyId),
      staleTime: 60_000,
    })),
    combine: (results: UseQueryResult<RecordDatabaseDetail>[]) => {
      const map = new Map<string, RecordDatabaseDetail>();
      results.forEach((result, idx) => {
        const id = allDatabaseIds[idx];
        if (id && result.isSuccess && result.data) {
          map.set(id, result.data);
        }
      });
      return map;
    },
  });

  return useMemo(
    () =>
      buildRecordActivityItems(
        events,
        recordResults.records,
        databasesById,
        recordResults.redacted,
      ),
    [events, recordResults.records, recordResults.redacted, databasesById],
  );
}
