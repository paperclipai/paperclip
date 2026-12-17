import type { QueryFunctionContext } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { recordsApi } from "@/api/records";
import { queryKeys } from "@/lib/queryKeys";

export const RECORDS_METADATA_STALE_TIME_MS = 60_000;
export const RECORD_DETAIL_STALE_TIME_MS = 30_000;
export const EXPERIMENTAL_SETTINGS_STALE_TIME_MS = 60_000;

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
  options?: { enabled?: boolean; staleTime?: number },
) {
  return {
    queryKey: queryKeys.records.database(companyId ?? "", dbRef),
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      recordsApi.getDatabase(companyId!, dbRef, { signal }),
    enabled: Boolean(companyId && dbRef) && (options?.enabled ?? true),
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
