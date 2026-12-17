import { useCallback, useMemo } from "react";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import type {
  ActivityEvent,
  CompanyRecordDetail,
  RecordDatabaseDetail,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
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

  const { recordIds, databaseIds, preRedactedIds, omittedRecordIds } = useMemo(() => {
    const recSet = new Set<string>();
    const dbSet = new Set<string>();
    const redactedSet = new Set<string>();
    const omittedSet = new Set<string>();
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
      } else if (!recSet.has(r.recordId)) {
        omittedSet.add(r.recordId);
      }
      if (r.databaseId) {
        dbSet.add(r.databaseId);
      }
    }
    return {
      recordIds: Array.from(recSet),
      databaseIds: Array.from(dbSet),
      preRedactedIds: redactedSet,
      omittedRecordIds: omittedSet,
    };
  }, [receipts]);

  const recordQueries = useMemo(
    () =>
      recordIds.map((recordId) => ({
        queryKey: queryKeys.records.detail(companyId ?? "", recordId),
        queryFn: () => recordsApi.getRecord(companyId!, recordId, { includeArchived: true }),
        enabled: Boolean(companyId),
        staleTime: 30_000,
      })),
    [companyId, recordIds],
  );

  const combineRecordResults = useCallback(
    (results: UseQueryResult<CompanyRecordDetail>[]) => {
      const records = new Map<string, CompanyRecordDetail>();
      const redacted = new Set<string>(preRedactedIds);
      const failed = new Map<string, string>();
      results.forEach((result, idx) => {
        const id = recordIds[idx];
        if (!id) return;
        // Redaction must take precedence over stale cached data if a background
        // refresh returns 403/404 after access is revoked or the record is removed.
        if (result.error && isRedactedError(result.error)) {
          redacted.add(id);
        } else if (result.data) {
          records.set(id, result.data);
        } else if (result.error) {
          failed.set(id, describeError(result.error, { action: "load record" }).body);
        }
      });
      return { records, redacted, failed };
    },
    [recordIds, preRedactedIds],
  );

  const recordResults = useQueries({
    queries: recordQueries,
    combine: combineRecordResults,
  });

  // Also include any databaseIds discovered from hydrated records.
  const allDatabaseIds = useMemo(() => {
    const set = new Set(databaseIds);
    for (const rec of recordResults.records.values()) {
      set.add(rec.databaseId);
    }
    return Array.from(set);
  }, [databaseIds, recordResults.records]);

  const databaseQueries = useMemo(
    () =>
      allDatabaseIds.map((dbId) => ({
        queryKey: queryKeys.records.database(companyId ?? "", dbId, false),
        queryFn: () => recordsApi.getDatabase(companyId!, dbId),
        enabled: Boolean(companyId),
        staleTime: 60_000,
      })),
    [allDatabaseIds, companyId],
  );

  const combineDatabaseResults = useCallback(
    (results: UseQueryResult<RecordDatabaseDetail>[]) => {
      const databases = new Map<string, RecordDatabaseDetail>();
      const redactedDatabases = new Set<string>();
      results.forEach((result, idx) => {
        const id = allDatabaseIds[idx];
        if (!id) return;
        if (result.error && isRedactedError(result.error)) {
          redactedDatabases.add(id);
        } else if (result.data) {
          databases.set(id, result.data);
        }
      });
      return { databases, redactedDatabases };
    },
    [allDatabaseIds],
  );

  const databaseResults = useQueries({
    queries: databaseQueries,
    combine: combineDatabaseResults,
  });

  return useMemo(
    () =>
      buildRecordActivityItems(
        events,
        recordResults.records,
        databaseResults.databases,
        recordResults.redacted,
        databaseResults.redactedDatabases,
        {
          failedRecordErrors: recordResults.failed,
          omittedRecordIds,
        },
      ),
    [
      events,
      recordResults.records,
      recordResults.redacted,
      recordResults.failed,
      databaseResults.databases,
      databaseResults.redactedDatabases,
      omittedRecordIds,
    ],
  );
}
