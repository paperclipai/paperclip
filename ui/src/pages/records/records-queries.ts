import type { QueryClient, QueryFunctionContext } from "@tanstack/react-query";
import type { RecordDatabaseDetail } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { recordsApi } from "@/api/records";
import { queryKeys } from "@/lib/queryKeys";

export const RECORDS_METADATA_STALE_TIME_MS = 60_000;
export const RECORD_DETAIL_STALE_TIME_MS = 30_000;
export const EXPERIMENTAL_SETTINGS_STALE_TIME_MS = 60_000;

export function canonicalizeRecordDatabaseRef(dbRef: string): string {
  const trimmed = dbRef.trim();
  if (!trimmed) return "";
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    decoded = trimmed;
  }
  return decoded.replace(/^\/+|\/+$/g, "").trim().toLowerCase();
}

export function seedRecordDatabaseCacheAliases(
  queryClient: QueryClient,
  companyId: string,
  database: RecordDatabaseDetail,
  fetchedRef?: string,
): void {
  const canonicalFetchedRef = fetchedRef ? canonicalizeRecordDatabaseRef(fetchedRef) : "";
  const aliases = new Set<string>();
  const canonicalId = canonicalizeRecordDatabaseRef(database.id);
  const canonicalPath = canonicalizeRecordDatabaseRef(database.path);
  if (canonicalId) aliases.add(canonicalId);
  if (canonicalPath) aliases.add(canonicalPath);

  for (const alias of aliases) {
    if (alias === canonicalFetchedRef) continue;
    queryClient.setQueryData(queryKeys.records.database(companyId, alias), database);
  }
}

export function recordsDatabasesQueryOptions(
  companyId: string | null | undefined,
  options?: { enabled?: boolean },
) {
  return {
    queryKey: queryKeys.records.databases(companyId ?? ""),
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      recordsApi.listDatabases(companyId!, { signal }),
    enabled: Boolean(companyId) && (options?.enabled ?? true),
    staleTime: RECORDS_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function recordDatabaseQueryOptions(
  companyId: string | null | undefined,
  dbRef: string,
  options?: { enabled?: boolean; staleTime?: number; queryClient?: QueryClient },
) {
  const canonicalRef = canonicalizeRecordDatabaseRef(dbRef);
  return {
    queryKey: queryKeys.records.database(companyId ?? "", canonicalRef),
    queryFn: async ({
      signal,
      client,
    }: Pick<QueryFunctionContext, "signal"> & { client?: QueryClient }) => {
      const database = await recordsApi.getDatabase(companyId!, canonicalRef, { signal });
      const cacheClient = options?.queryClient ?? client;
      if (cacheClient && companyId && database) {
        seedRecordDatabaseCacheAliases(cacheClient, companyId, database, canonicalRef);
      }
      return database;
    },
    enabled: Boolean(companyId && canonicalRef) && (options?.enabled ?? true),
    staleTime: options?.staleTime ?? RECORDS_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function recordDetailQueryOptions(
  companyId: string | null | undefined,
  recordId: string | null | undefined,
) {
  return {
    queryKey: queryKeys.records.detail(companyId ?? "", recordId ?? ""),
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      recordsApi.getRecord(companyId!, recordId!, { signal }),
    enabled: Boolean(companyId && recordId),
    staleTime: RECORD_DETAIL_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function recordAgentsDirectoryQueryOptions(
  companyId: string | null | undefined,
) {
  return {
    queryKey: queryKeys.agents.list(companyId ?? "__none__"),
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      agentsApi.list(companyId!, { signal }),
    enabled: Boolean(companyId),
    staleTime: RECORDS_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function recordMembersDirectoryQueryOptions(
  companyId: string | null | undefined,
) {
  return {
    queryKey: queryKeys.access.companyUserDirectory(companyId ?? "__none__"),
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      accessApi.listUserDirectory(companyId!, { signal }),
    enabled: Boolean(companyId),
    staleTime: RECORDS_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function experimentalSettingsQueryOptions() {
  return {
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      instanceSettingsApi.getExperimental({ signal }),
    staleTime: EXPERIMENTAL_SETTINGS_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}
