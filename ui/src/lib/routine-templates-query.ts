import { queryOptions } from "@tanstack/react-query";
import {
  routineTemplatesApi,
  type ListRoutineTemplatesParams,
} from "@/api/routine-templates";
import { queryKeys } from "@/lib/queryKeys";

/** Routine template catalog reads stay fresh for 60s; installs and experimental-setting toggles invalidate immediately. */
export const ROUTINE_TEMPLATES_STALE_TIME_MS = 60_000;

export interface RoutineTemplatesQueryOptions {
  enabled?: boolean;
  retry?: boolean | number;
}

/**
 * Shared company routine template catalog list query so RoutinesDirectory and
 * the `/routines` starter shelf reuse one cache entry, `staleTime`,
 * `refetchOnWindowFocus`, and AbortSignal-forwarded fetch.
 */
export function routineTemplatesListQueryOptions(
  companyId: string | null | undefined,
  filters?: ListRoutineTemplatesParams,
  options?: RoutineTemplatesQueryOptions,
) {
  return queryOptions({
    queryKey: queryKeys.routineTemplates.list(companyId ?? "", filters),
    queryFn: ({ signal }) => routineTemplatesApi.list(companyId!, filters, { signal }),
    enabled: Boolean(companyId) && (options?.enabled ?? true),
    staleTime: ROUTINE_TEMPLATES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    ...(options?.retry !== undefined ? { retry: options.retry } : {}),
  });
}

/**
 * Shared company routine template detail query used by RoutinesDirectory,
 * RoutineTemplateStarterShelf, and ConnectedRoutineTemplateOfferCard so all
 * observers share one cache key, `staleTime`, and `refetchOnWindowFocus`.
 */
export function routineTemplateDetailQueryOptions(
  companyId: string | null | undefined,
  ref: string | null | undefined,
  options?: RoutineTemplatesQueryOptions,
) {
  const trimmedRef = ref?.trim() ?? "";
  return queryOptions({
    queryKey: queryKeys.routineTemplates.detail(companyId ?? "", trimmedRef),
    queryFn: ({ signal }) => routineTemplatesApi.get(companyId!, trimmedRef, { signal }),
    enabled: Boolean(companyId && trimmedRef) && (options?.enabled ?? true),
    staleTime: ROUTINE_TEMPLATES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    ...(options?.retry !== undefined ? { retry: options.retry } : {}),
  });
}
