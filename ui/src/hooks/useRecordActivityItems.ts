import { useEffect, useMemo, useRef } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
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
const MAX_HYDRATED_DATABASES = 50;

function isRedactedError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 403 || error.status === 404;
  }
  return false;
}

/**
 * Hydrates live, viewer-authorized record and database details for `record.*`
 * activity events emitted during this task's runs in a single batched request,
 * mirroring `useProjectCreatedItems`.
 * Never leaks restricted record fields: a 403/404 or redacted batch entry
 * resolves to a redacted card.
 */
export function useRecordActivityItems(
  events: readonly ActivityEvent[],
  companyId?: string | null,
): TaskChatRecordActivityItem[] {
  const queryClient = useQueryClient();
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
      if (r.databaseId && dbSet.size < MAX_HYDRATED_DATABASES) {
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

  const sortedRecordKey = useMemo(() => [...recordIds].sort().join(","), [recordIds]);
  const sortedDatabaseKey = useMemo(() => [...databaseIds].sort().join(","), [databaseIds]);

  const batchQueryKey = useMemo(
    () =>
      [
        ...queryKeys.records.all(companyId ?? ""),
        "activity-batch",
        sortedRecordKey,
        sortedDatabaseKey,
      ] as const,
    [companyId, sortedRecordKey, sortedDatabaseKey],
  );

  const hasTargets = recordIds.length > 0 || databaseIds.length > 0;

  const batchQuery = useQuery({
    queryKey: batchQueryKey,
    queryFn: async () => {
      const response = await recordsApi.batchHydrate(companyId!, {
        recordIds,
        databaseIds,
        includeArchived: true,
      });
      for (const record of response.records) {
        queryClient.setQueryData(queryKeys.records.detail(companyId!, record.id), record);
      }
      for (const database of response.databases) {
        queryClient.setQueryData(
          queryKeys.records.database(companyId!, database.id, false),
          database,
        );
      }
      return response;
    },
    enabled: Boolean(companyId) && hasTargets,
    staleTime: 30_000,
  });

  // Propagate per-record / per-database invalidations into the batch query so
  // revocations or external edits refresh the hydrated activity cards.
  useEffect(() => {
    if (!companyId || !hasTargets) return;
    const watchedRecordIds = new Set(recordIds);
    const watchedDatabaseIds = new Set(databaseIds);
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "invalidate") return;
      const key = event.query.queryKey;
      if (!Array.isArray(key) || key[0] !== "records" || key[1] !== companyId) return;
      const kind = key[2];
      const targetId = key[3];
      if (typeof targetId !== "string") return;
      if (
        (kind === "detail" && watchedRecordIds.has(targetId)) ||
        (kind === "database" && watchedDatabaseIds.has(targetId))
      ) {
        void queryClient.invalidateQueries({ queryKey: batchQueryKey });
      }
    });
  }, [batchQueryKey, companyId, databaseIds, hasTargets, queryClient, recordIds]);

  // Only when the batch request fails with a retryable server error (e.g. 503),
  // expose active per-record query entries so TaskChatRecordActivityCard's
  // per-record Retry (`refetchQueries(detail(companyId, recordId))`) re-runs
  // the single coalesced batch request immediately. Entries whose detail cache
  // is empty skip only their automatic initial-mount fetch; entries with a
  // prefilled detail cache do not auto-fetch on mount (`staleTime: Infinity` +
  // `refetchOnMount: false`), so their first explicit Retry calls `batchQuery.refetch()`.
  const isRetryableBatchError = Boolean(
    companyId && batchQuery.error && !isRedactedError(batchQuery.error),
  );
  const retryMountStateRef = useRef<{ errorAt: number; skipMountIds: Set<string> }>({
    errorAt: 0,
    skipMountIds: new Set(),
  });
  if (isRetryableBatchError && retryMountStateRef.current.errorAt !== batchQuery.errorUpdatedAt) {
    const skipMountIds = new Set<string>();
    for (const recordId of recordIds) {
      const existing = queryClient.getQueryState(queryKeys.records.detail(companyId!, recordId));
      // Only genuinely new detail queries (absent or still pending/idle) trigger
      // an automatic mount fetch; already-errored or data-populated queries do not.
      if (!existing || (existing.status === "pending" && existing.fetchStatus === "idle")) {
        skipMountIds.add(recordId);
      }
    }
    retryMountStateRef.current = {
      errorAt: batchQuery.errorUpdatedAt,
      skipMountIds,
    };
  }

  const retryQueries = useMemo(
    () =>
      isRetryableBatchError
        ? recordIds.map((recordId) => ({
            queryKey: queryKeys.records.detail(companyId!, recordId),
            queryFn: async () => {
              const state = retryMountStateRef.current;
              if (state.skipMountIds.delete(recordId)) {
                throw batchQuery.error;
              }
              const refetched = await batchQuery.refetch();
              if (refetched.error) throw refetched.error;
              const match = refetched.data?.records.find((r) => r.id === recordId);
              if (!match) {
                throw new ApiError("Record unavailable", 404, null);
              }
              return match;
            },
            retry: false, // query-error-ok: synthetic per-record retry bridge; batchQuery handles retries via QueryClient defaults
            staleTime: Infinity,
            refetchOnMount: false,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
          }))
        : [],
    [batchQuery, companyId, isRetryableBatchError, recordIds],
  );

  useQueries({ queries: retryQueries });

  const hydrated = useMemo(() => {
    const records = new Map<string, CompanyRecordDetail>();
    const redacted = new Set<string>(preRedactedIds);
    const failed = new Map<string, string>();
    const databases = new Map<string, RecordDatabaseDetail>();
    const redactedDatabases = new Set<string>();

    if (batchQuery.error && isRedactedError(batchQuery.error)) {
      // Redaction must take precedence over stale cached data if a background
      // refresh returns 403/404 after access is revoked.
      for (const id of recordIds) {
        redacted.add(id);
      }
      for (const id of databaseIds) {
        redactedDatabases.add(id);
      }
      return { records, redacted, failed, databases, redactedDatabases };
    }

    const data = batchQuery.data;
    if (data) {
      for (const rec of data.records) {
        records.set(rec.id, rec);
      }
      for (const id of data.redactedRecordIds) {
        redacted.add(id);
      }
      for (const id of data.missingRecordIds) {
        redacted.add(id);
      }
      for (const db of data.databases) {
        databases.set(db.id, db);
      }
      for (const id of data.redactedDatabaseIds) {
        redactedDatabases.add(id);
      }
      for (const id of data.missingDatabaseIds) {
        redactedDatabases.add(id);
      }
    } else if (batchQuery.error) {
      const errorBody = describeError(batchQuery.error, { action: "load record" }).body;
      for (const id of recordIds) {
        failed.set(id, errorBody);
      }
    }

    return { records, redacted, failed, databases, redactedDatabases };
  }, [batchQuery.data, batchQuery.error, databaseIds, preRedactedIds, recordIds]);

  return useMemo(
    () =>
      buildRecordActivityItems(
        events,
        hydrated.records,
        hydrated.databases,
        hydrated.redacted,
        hydrated.redactedDatabases,
        {
          failedRecordErrors: hydrated.failed,
          omittedRecordIds,
        },
      ),
    [
      events,
      hydrated.records,
      hydrated.databases,
      hydrated.redacted,
      hydrated.redactedDatabases,
      hydrated.failed,
      omittedRecordIds,
    ],
  );
}
