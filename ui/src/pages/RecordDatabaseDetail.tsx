import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Database, Kanban, Lock } from "lucide-react";
import {
  deriveRecordDatabaseFolders,
  flattenRecordDatabaseFolders,
  isRecordIdFilterField,
  type CompanyRecord,
  type CreateRecordViewDto,
  type RecordFilterClause,
  type RecordSortClause,
  type RecordViewLayout,
  type RecordViewSettings,
  type UpdateRecordDatabaseDto,
  type UpdateRecordViewDto,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { recordsApi } from "@/api/records";
import { recordAgentsDirectoryQueryOptions, recordDatabaseQueryOptions, recordMembersDirectoryQueryOptions, recordsDatabasesQueryOptions } from "./records/records-queries";
import { EmptyState } from "@/components/EmptyState";
import { isQueryViewSettled, QueryErrorState, useQueryView } from "@/components/QueryView";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import {
  buildCompanyUserLabelMap,
  buildMarkdownMentionOptions,
} from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { useLocation, useNavigate, useSearchParams } from "@/lib/router";
import { MinichatTrigger } from "@/components/minichat/MinichatTrigger";
import { cn } from "@/lib/utils";
import { DatabaseShareDialog } from "@/components/records/DatabaseShareDialog";
import { ExportDatabaseDialog } from "@/components/records/ExportDatabaseDialog";
import { RecordBoardView } from "@/components/records/RecordBoardView";
import {
  AddViewDialog,
  EditDatabaseDialog,
  RecordDatabaseViewTabs,
} from "@/components/records/RecordDatabaseDialogs";
import { RecordDetailDrawer } from "@/components/records/RecordDetailContent";
import {
  RecordActiveFiltersRow,
  RecordViewToolbarActions,
} from "@/components/records/RecordPrimitives";
import { RecordTableView } from "@/components/records/RecordTableView";
import { RecordViewSettingsPopover } from "@/components/records/RecordViewSettingsPopover";
import {
  RECORD_URL_FILTER_OVERRIDE_PARAM,
  RECORD_URL_FILTER_PARAM,
  RECORD_URL_ID_PARAM,
  RECORD_URL_IDS_PARAM,
  buildRecordBreadcrumbs,
  getRecordRelationItems,
  isRecordUuidLike,
  mergeRecordFilterClauses,
  normalizeRecordViewSettings,
  normalizeUrlRecordIds,
  parseRecordFiltersFromSearchParams,
  persistLastRecordDatabaseView,
  readLastRecordDatabaseView,
  recordFilterClauseKey,
  resolveDefaultBoardCardPreview,
  resolveRecordDatabaseView,
  resolveVisibleColumnsForView,
  serializeRecordFilterClause,
} from "@/components/records/record-utils";

const RECORD_SEARCH_DEBOUNCE_MS = 180;
const EMPTY_FILTERS: RecordFilterClause[] = [];
const DEFAULT_SORTS: RecordSortClause[] = [{ field: "position", direction: "asc" }];

interface LocalViewOverrides {
  scopeKey: string;
  layout?: RecordViewLayout;
  filters?: RecordFilterClause[];
  sorts?: RecordSortClause[];
  boardGroupColOverride?: string;
  visibleColumnIds?: string[] | null;
  settings?: RecordViewSettings;
}

export interface RecordDatabaseDetailProps {
  databasePath: string;
}

export function RecordDatabaseDetail({ databasePath }: RecordDatabaseDetailProps) {
  const { selectedCompanyId, loading: companiesLoading } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const selectedRecordId = searchParams.get("record");
  const urlViewParam = searchParams.get("view");
  const [pendingUrlView, setPendingUrlView] = useState<{
    databaseId: string;
    viewToken: string;
  } | null>(null);
  const [localOverrides, setLocalOverrides] = useState<LocalViewOverrides | null>(null);

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [sortPopoverOpen, setSortPopoverOpen] = useState(false);

  const [editDatabaseOpen, setEditDatabaseOpen] = useState(false);
  const [shareDatabaseOpen, setShareDatabaseOpen] = useState(false);
  const [exportDatabaseOpen, setExportDatabaseOpen] = useState(false);
  const [addViewOpen, setAddViewOpen] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);

  useEffect(() => {
    const trimmed = search.trim();
    if (!trimmed) {
      setDebouncedSearch("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, RECORD_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [search]);

  const databaseQuery = useQuery(recordDatabaseQueryOptions(selectedCompanyId, databasePath));
  const dbQueryView = useQueryView(databaseQuery);
  const allDatabasesQuery = useQuery(recordsDatabasesQueryOptions(selectedCompanyId, { enabled: editDatabaseOpen }));
  const agentsQuery = useQuery(recordAgentsDirectoryQueryOptions(selectedCompanyId));
  const membersQuery = useQuery(recordMembersDirectoryQueryOptions(selectedCompanyId));

  const agentLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agentsQuery.data ?? []) {
      map.set(agent.id, agent.name);
    }
    return map;
  }, [agentsQuery.data]);

  const userLabels = useMemo(
    () => buildCompanyUserLabelMap(membersQuery.data?.users ?? []),
    [membersQuery.data?.users],
  );

  const mentions = useMemo(
    () =>
      buildMarkdownMentionOptions({
        agents: agentsQuery.data,
        members: membersQuery.data?.users,
      }),
    [agentsQuery.data, membersQuery.data?.users],
  );

  const database = databaseQuery.data;

  const activeColumns = useMemo(
    () =>
      (database?.columns ?? [])
        .filter((col) => col.archivedAt == null)
        .slice()
        .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key)),
    [database?.columns],
  );

  const groupableColumns = useMemo(
    () =>
      activeColumns.filter(
        (col) => col.kind === "status" || col.kind === "select",
      ),
    [activeColumns],
  );

  const savedViews = database?.views ?? [];

  const syncViewInUrl = useCallback(
    (viewToken: string, replace: boolean, clearFilterOverride = false) => {
      setSearchParams(
        (prev) => {
          const hasOverrideToClear =
            clearFilterOverride && prev.has(RECORD_URL_FILTER_OVERRIDE_PARAM);
          if (prev.get("view") === viewToken && !hasOverrideToClear) return prev;
          const next = new URLSearchParams(prev);
          next.set("view", viewToken);
          if (clearFilterOverride) {
            next.delete(RECORD_URL_FILTER_OVERRIDE_PARAM);
          }
          return next;
        },
        { replace },
      );
    },
    [setSearchParams],
  );

  const selectViewToken = useCallback(
    (
      databaseId: string,
      viewToken: string,
      options?: { replaceUrl?: boolean; nextOverrides?: LocalViewOverrides | null },
    ) => {
      setLocalOverrides(options?.nextOverrides ?? null);
      if (urlViewParam !== viewToken) {
        setPendingUrlView({ databaseId, viewToken });
      } else {
        setPendingUrlView(null);
      }
      persistLastRecordDatabaseView(databaseId, viewToken);
      syncViewInUrl(viewToken, options?.replaceUrl ?? false, true);
    },
    [syncViewInUrl, urlViewParam],
  );

  const isPendingUrlViewForDatabase = Boolean(
    database &&
      pendingUrlView &&
      pendingUrlView.databaseId === database.id &&
      urlViewParam !== pendingUrlView.viewToken,
  );
  const effectiveUrlViewParam = isPendingUrlViewForDatabase
    ? pendingUrlView!.viewToken
    : urlViewParam;

  const resolvedView = useMemo(() => {
    if (!database) return null;
    return resolveRecordDatabaseView({
      urlViewParam: effectiveUrlViewParam,
      storedViewToken: readLastRecordDatabaseView(database.id),
      savedViews,
    });
  }, [database, effectiveUrlViewParam, savedViews]);

  useEffect(() => {
    if (!database) return;
    if (pendingUrlView) {
      if (pendingUrlView.databaseId !== database.id || urlViewParam === pendingUrlView.viewToken) {
        setPendingUrlView(null);
      }
      return;
    }
    if (!resolvedView) return;
    persistLastRecordDatabaseView(database.id, resolvedView.token);
    if (urlViewParam !== resolvedView.token) {
      syncViewInUrl(resolvedView.token, true);
    }
  }, [database, pendingUrlView, resolvedView, syncViewInUrl, urlViewParam]);

  const currentViewScopeKey =
    database && resolvedView ? `${database.id}:${resolvedView.token}` : null;
  const activeOverrides =
    localOverrides && localOverrides.scopeKey === currentViewScopeKey
      ? localOverrides
      : null;

  const patchLocalOverrides = useCallback(
    (patch: Partial<Omit<LocalViewOverrides, "scopeKey">>) => {
      if (!currentViewScopeKey) return;
      setLocalOverrides((prev) => {
        const current = prev && prev.scopeKey === currentViewScopeKey ? prev : null;
        return {
          ...(current ?? { scopeKey: currentViewScopeKey }),
          ...patch,
          scopeKey: currentViewScopeKey,
        };
      });
    },
    [currentViewScopeKey],
  );

  const activeSavedView = resolvedView?.kind === "saved" ? resolvedView.view : null;

  const currentLayout: RecordViewLayout =
    activeOverrides?.layout ??
    (resolvedView?.kind === "saved"
      ? resolvedView.view.layout
      : (resolvedView?.layout ?? "table"));

  const baseFilters = useMemo(
    () =>
      activeOverrides?.filters ??
      (activeSavedView?.filters && activeSavedView.filters.length > 0
        ? activeSavedView.filters
        : EMPTY_FILTERS),
    [activeOverrides?.filters, activeSavedView?.filters],
  );

  const urlFilterOverride =
    !isPendingUrlViewForDatabase &&
    searchParams.get(RECORD_URL_FILTER_OVERRIDE_PARAM) === "1";

  const urlFilters = useMemo(
    () =>
      parseRecordFiltersFromSearchParams(
        searchParams,
        database ? activeColumns : undefined,
      ),
    [activeColumns, database, searchParams],
  );

  const filters = useMemo(
    () =>
      urlFilterOverride
        ? urlFilters
        : mergeRecordFilterClauses(baseFilters, urlFilters, activeColumns),
    [activeColumns, baseFilters, urlFilterOverride, urlFilters],
  );

  const syncFiltersInUrl = useCallback(
    (
      nextUrlFilters: readonly RecordFilterClause[],
      options?: { replace?: boolean; overrideBaseFilters?: boolean },
    ) => {
      const replace = options?.replace ?? false;
      const overrideBaseFilters = options?.overrideBaseFilters ?? false;
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete(RECORD_URL_FILTER_PARAM);
          next.delete(RECORD_URL_IDS_PARAM);
          next.delete(RECORD_URL_ID_PARAM);
          let wroteIdsParam = false;
          for (const clause of nextUrlFilters) {
            if (
              !wroteIdsParam &&
              isRecordIdFilterField(clause.field, activeColumns) &&
              (clause.operator === "eq" || clause.operator === "in")
            ) {
              const ids = normalizeUrlRecordIds(
                Array.isArray(clause.value)
                  ? clause.value.map((v) => String(v))
                  : clause.value !== undefined && clause.value !== null
                    ? [String(clause.value)]
                    : [],
              );
              if (ids.length > 0) {
                next.set(RECORD_URL_IDS_PARAM, ids.join(","));
                wroteIdsParam = true;
                continue;
              }
            }
            next.append(
              RECORD_URL_FILTER_PARAM,
              serializeRecordFilterClause(clause),
            );
          }
          if (overrideBaseFilters) {
            next.set(RECORD_URL_FILTER_OVERRIDE_PARAM, "1");
          } else {
            next.delete(RECORD_URL_FILTER_OVERRIDE_PARAM);
          }
          return next.toString() === prev.toString() ? prev : next;
        },
        { replace },
      );
    },
    [activeColumns, setSearchParams],
  );

  const sorts = useMemo(
    () =>
      activeOverrides?.sorts ??
      (activeSavedView?.sorts && activeSavedView.sorts.length > 0
        ? activeSavedView.sorts
        : DEFAULT_SORTS),
    [activeOverrides?.sorts, activeSavedView?.sorts],
  );

  const boardGroupColOverride =
    activeOverrides?.boardGroupColOverride ?? (activeSavedView?.groupByColumnId ?? "");

  const rawViewSettings = useMemo<RecordViewSettings>(
    () => ({
      ...(activeSavedView?.settings ?? {}),
      ...(activeOverrides?.settings ?? {}),
    }),
    [activeOverrides?.settings, activeSavedView?.settings],
  );

  const activeBoardGroupColumn = useMemo(() => {
    if (boardGroupColOverride) {
      const found = groupableColumns.find((c) => c.id === boardGroupColOverride);
      if (found) return found;
    }
    if (activeSavedView?.groupByColumnId) {
      const found = groupableColumns.find(
        (c) => c.id === activeSavedView.groupByColumnId,
      );
      if (found) return found;
    }
    return (
      groupableColumns.find((c) => c.kind === "status") ??
      groupableColumns[0] ??
      null
    );
  }, [activeSavedView?.groupByColumnId, boardGroupColOverride, groupableColumns]);

  const effectiveVisibleColumnIds =
    activeOverrides?.visibleColumnIds !== undefined
      ? activeOverrides.visibleColumnIds
      : (activeSavedView?.visibleColumnIds ?? null);

  const visibleColumns = useMemo(
    () =>
      resolveVisibleColumnsForView({
        activeColumns,
        layout: currentLayout,
        visibleColumnIds: effectiveVisibleColumnIds,
        groupByColumnId: activeBoardGroupColumn?.id ?? null,
      }),
    [
      activeBoardGroupColumn?.id,
      activeColumns,
      currentLayout,
      effectiveVisibleColumnIds,
    ],
  );

  const includeBodyForPreview =
    currentLayout === "board" && rawViewSettings.cardPreview === "document";

  const queryPayload = useMemo(
    () => ({
      search: debouncedSearch || undefined,
      filters: [...filters],
      sorts: [...sorts],
      includeBody: includeBodyForPreview || undefined,
      limit: 100,
    }),
    [debouncedSearch, filters, includeBodyForPreview, sorts],
  );

  const isViewReady = Boolean(database && resolvedView);

  const recordsQuery = useInfiniteQuery({
    queryKey: queryKeys.records.query(
      selectedCompanyId ?? "",
      databasePath,
      queryPayload,
    ),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      recordsApi.queryRecords(
        selectedCompanyId!,
        databasePath,
        {
          ...queryPayload,
          cursor: pageParam,
        },
        { signal },
      ),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(selectedCompanyId && isViewReady),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const recordsQueryView = useQueryView(recordsQuery);
  usePageContentReady(
    selectedCompanyId
      ? dbQueryView.kind === "error" || (isQueryViewSettled(dbQueryView.kind) && (!isViewReady || isQueryViewSettled(recordsQueryView.kind)))
      : !companiesLoading,
  );

  const combinedRecords = useMemo(() => {
    const pages = recordsQuery.data?.pages ?? [];
    if (pages.length === 0) return [];
    const seen = new Set<string>();
    const out: CompanyRecord[] = [];
    for (const page of pages) {
      for (const rec of page.records) {
        if (!seen.has(rec.id)) {
          seen.add(rec.id);
          out.push(rec);
        }
      }
    }
    return out;
  }, [recordsQuery.data?.pages]);

  const effectiveViewSettings = useMemo(
    () =>
      normalizeRecordViewSettings(rawViewSettings, {
        defaultCardPreview:
          currentLayout === "board" && rawViewSettings.cardPreview === undefined
            ? resolveDefaultBoardCardPreview({
                columns: activeColumns,
                records: combinedRecords,
              })
            : "none",
      }),
    [activeColumns, combinedRecords, currentLayout, rawViewSettings],
  );

  const recordLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const rec of combinedRecords) {
      if (rec.id && rec.title) map.set(rec.id, rec.title);
    }
    return map;
  }, [combinedRecords]);

  const routeFilterValueLabels = (
    location.state as { filterValueLabels?: Record<string, string> } | null
  )?.filterValueLabels;

  const relationFilterIds = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const clause of filters) {
      const col = activeColumns.find(
        (c) =>
          c.id === clause.field ||
          c.key.toLowerCase() === clause.field.toLowerCase(),
      );
      if (col?.kind !== "relation") continue;
      const values = Array.isArray(clause.value)
        ? clause.value
        : clause.value !== undefined && clause.value !== null
          ? [clause.value]
          : [];
      for (const raw of values) {
        const str = String(raw).trim();
        if (!str || seen.has(str) || !isRecordUuidLike(str)) continue;
        seen.add(str);
        ids.push(str);
      }
    }
    return ids;
  }, [activeColumns, filters]);

  const hydratedRelationLabels = useMemo(() => {
    const map = new Map<string, string>();
    if (routeFilterValueLabels) {
      for (const [id, label] of Object.entries(routeFilterValueLabels)) {
        if (label) map.set(id, label);
      }
    }
    if (relationFilterIds.length === 0) return map;
    const relationCols = activeColumns.filter((c) => c.kind === "relation");
    for (const rec of combinedRecords) {
      for (const col of relationCols) {
        for (const item of getRecordRelationItems(rec, col)) {
          if (item.id && item.title && !item.redacted && !map.has(item.id)) {
            map.set(item.id, item.title);
          }
        }
      }
    }
    return map;
  }, [activeColumns, combinedRecords, relationFilterIds.length, routeFilterValueLabels]);

  const unresolvedRelationIds = useMemo(
    () => relationFilterIds.filter((id) => !hydratedRelationLabels.has(id)),
    [hydratedRelationLabels, relationFilterIds],
  );

  const fetchedRelationLabelSignature = useQueries({
    queries: unresolvedRelationIds.map((id) => ({
      queryKey: queryKeys.records.detail(selectedCompanyId ?? "", id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        recordsApi.getRecord(selectedCompanyId!, id, { signal }),
      enabled: Boolean(selectedCompanyId && isViewReady && !recordsQuery.isLoading),
      staleTime: 5 * 60_000,
    })),
    combine: (results) => {
      const pairs: [string, string][] = [];
      for (let i = 0; i < unresolvedRelationIds.length; i += 1) {
        const title = results[i]?.data?.title;
        if (title) pairs.push([unresolvedRelationIds[i]!, title]);
      }
      return pairs.length === 0 ? "" : JSON.stringify(pairs);
    },
  });

  const relationFilterLabels = useMemo(() => {
    if (!fetchedRelationLabelSignature) return hydratedRelationLabels;
    const map = new Map(hydratedRelationLabels);
    for (const [id, title] of JSON.parse(fetchedRelationLabelSignature) as [string, string][]) {
      map.set(id, title);
    }
    return map;
  }, [fetchedRelationLabelSignature, hydratedRelationLabels]);

  const breadcrumbs = useMemo(
    () =>
      buildRecordBreadcrumbs({
        database: database
          ? { path: database.path, name: database.name }
          : { path: databasePath, name: databasePath },
      }),
    [database, databasePath],
  );

  useEffect(() => {
    setBreadcrumbs(breadcrumbs);
  }, [breadcrumbs, setBreadcrumbs]);

  const invalidateDatabaseAndRecords = useCallback(async () => {
    if (!selectedCompanyId) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.records.all(selectedCompanyId),
    });
  }, [queryClient, selectedCompanyId]);

  const handleOpenRecord = useCallback(
    (recordId: string) => {
      if (effectiveViewSettings.openMode === "full_page") {
        navigate(`/databases/item/${recordId}`);
        return;
      }
      const next = new URLSearchParams(searchParams);
      next.set("record", recordId);
      setSearchParams(next);
    },
    [effectiveViewSettings.openMode, navigate, searchParams, setSearchParams],
  );

  const handleCloseDrawer = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete("record");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const updateMetaMutation = useMutation({
    mutationFn: (dto: UpdateRecordDatabaseDto) =>
      recordsApi.updateDatabase(selectedCompanyId!, database?.id ?? databasePath, dto),
    onSuccess: async (updated) => {
      setMutationError(null);
      setEditDatabaseOpen(false);
      await invalidateDatabaseAndRecords();
      if (updated.path !== databasePath) {
        const qs = searchParams.toString();
        navigate(`/databases/${updated.path}${qs ? `?${qs}` : ""}`);
      }
    },
    onError: (err) => setMutationError(describeError(err).body),
  });

  const createViewMutation = useMutation({
    mutationFn: (dto: CreateRecordViewDto) =>
      recordsApi.createView(selectedCompanyId!, databasePath, dto),
    onSuccess: async (view) => {
      setMutationError(null);
      setAddViewOpen(false);
      await invalidateDatabaseAndRecords();
      if (database) {
        selectViewToken(database.id, view.id, { replaceUrl: true });
      }
    },
    onError: (err) => setMutationError(describeError(err).body),
  });

  const updateViewMutation = useMutation({
    mutationFn: ({ viewId, dto }: { viewId: string; dto: UpdateRecordViewDto }) =>
      recordsApi.updateView(selectedCompanyId!, databasePath, viewId, dto),
    onSuccess: async () => {
      setMutationError(null);
      await invalidateDatabaseAndRecords();
    },
    onError: (err) => setMutationError(describeError(err).body),
  });

  const deleteViewMutation = useMutation({
    mutationFn: (viewId: string) =>
      recordsApi.deleteView(selectedCompanyId!, databasePath, viewId),
    onSuccess: async (_data, deletedViewId) => {
      setMutationError(null);
      if (database) {
        const remainingViews = savedViews.filter((v) => v.id !== deletedViewId);
        const fallbackView = resolveRecordDatabaseView({
          urlViewParam: null,
          storedViewToken: null,
          savedViews: remainingViews,
        });
        selectViewToken(database.id, fallbackView.token, { replaceUrl: true });
      }
      await invalidateDatabaseAndRecords();
    },
    onError: (err) => setMutationError(describeError(err).body),
  });

  const updatePropertyMutation = useMutation({
    mutationFn: ({
      record,
      columnKey,
      nextValue,
    }: {
      record: CompanyRecord;
      columnKey: string;
      nextValue: unknown;
    }) =>
      recordsApi.updateRecord(selectedCompanyId!, record.id, {
        properties: { [columnKey]: nextValue },
        expectedGeneration: record.generation,
      }),
    onSuccess: async () => {
      setMutationError(null);
      await invalidateDatabaseAndRecords();
    },
    onError: (err) => setMutationError(describeError(err).body),
  });

  const handleUpdateProperty = useCallback(
    (record: CompanyRecord, columnKey: string, nextValue: unknown) => {
      updatePropertyMutation.mutate({ record, columnKey, nextValue });
    },
    [updatePropertyMutation],
  );

  const uploadTableFilesMutation = useMutation({
    mutationFn: async ({
      record,
      columnKey,
      files,
    }: {
      record: CompanyRecord;
      columnKey: string;
      files: File[];
    }) => {
      let currentGen = record.generation;
      let uploadedAny = false;
      try {
        for (const file of files) {
          const res = await recordsApi.uploadAttachment(selectedCompanyId!, record.id, file, {
            column: columnKey,
            expectedGeneration: currentGen,
          });
          currentGen = res.record.generation;
          uploadedAny = true;
        }
      } catch (err) {
        if (uploadedAny) {
          await invalidateDatabaseAndRecords();
        }
        throw err;
      }
    },
    onSuccess: async () => {
      setMutationError(null);
      await invalidateDatabaseAndRecords();
    },
    onError: (err) => setMutationError(describeError(err).body),
  });

  const removeTableAttachmentMutation = useMutation({
    mutationFn: ({
      record,
      columnKey,
      assetId,
    }: {
      record: CompanyRecord;
      columnKey: string;
      assetId: string;
    }) =>
      recordsApi.removeAttachment(selectedCompanyId!, record.id, assetId, {
        column: columnKey,
        expectedGeneration: record.generation,
      }),
    onSuccess: async () => {
      setMutationError(null);
      await invalidateDatabaseAndRecords();
    },
    onError: (err) => setMutationError(describeError(err).body),
  });

  const handleUploadTableFiles = useCallback(
    (record: CompanyRecord, columnKey: string, files: File[]) =>
      uploadTableFilesMutation.mutateAsync({ record, columnKey, files }),
    [uploadTableFilesMutation],
  );

  const handleRemoveTableAttachment = useCallback(
    (record: CompanyRecord, columnKey: string, assetId: string) =>
      removeTableAttachmentMutation.mutateAsync({ record, columnKey, assetId }).then(() => undefined),
    [removeTableAttachmentMutation],
  );

  const updateTableAttachmentMetadataMutation = useMutation({
    mutationFn: ({
      record,
      columnKey,
      attachmentId,
      metadata,
      expectedGeneration,
    }: {
      record: CompanyRecord;
      columnKey: string;
      attachmentId: string;
      metadata: import("@paperclipai/shared").RecordAttachmentMetadata;
      expectedGeneration?: number;
    }) =>
      recordsApi.updateAttachmentMetadata(selectedCompanyId!, record.id, attachmentId, {
        metadata,
        column: columnKey,
        expectedGeneration: expectedGeneration ?? record.generation,
      }),
    onSuccess: async () => {
      setMutationError(null);
      await invalidateDatabaseAndRecords();
    },
    onError: (err) => setMutationError(describeError(err).body),
  });

  const handleUpdateTableAttachmentMetadata = useCallback(
    (
      record: CompanyRecord,
      columnKey: string,
      attachmentId: string,
      metadata: import("@paperclipai/shared").RecordAttachmentMetadata,
      expectedGeneration?: number,
    ) =>
      updateTableAttachmentMetadataMutation
        .mutateAsync({ record, columnKey, attachmentId, metadata, expectedGeneration })
        .then(() => undefined),
    [updateTableAttachmentMetadataMutation],
  );

  const modifyTableRelationMutation = useMutation({
    mutationFn: ({
      mode,
      record,
      columnKey,
      targetRecordId,
    }: {
      mode: "add" | "remove";
      record: CompanyRecord;
      columnKey: string;
      targetRecordId: string;
    }) =>
      mode === "add"
        ? recordsApi.linkRelations(selectedCompanyId!, record.id, {
            column: columnKey,
            targetRecords: [targetRecordId],
            expectedGeneration: record.generation,
          })
        : recordsApi.unlinkRelations(selectedCompanyId!, record.id, {
            column: columnKey,
            targetRecords: [targetRecordId],
            expectedGeneration: record.generation,
          }),
    onSuccess: async () => {
      setMutationError(null);
      await invalidateDatabaseAndRecords();
    },
    onError: (err) => setMutationError(describeError(err).body),
  });

  const handleLinkTableRelation = useCallback(
    (record: CompanyRecord, columnKey: string, targetRecordId: string) => {
      modifyTableRelationMutation.mutate({
        mode: "add",
        record,
        columnKey,
        targetRecordId,
      });
    },
    [modifyTableRelationMutation],
  );

  const handleUnlinkTableRelation = useCallback(
    (record: CompanyRecord, columnKey: string, targetRecordId: string) => {
      modifyTableRelationMutation.mutate({
        mode: "remove",
        record,
        columnKey,
        targetRecordId,
      });
    },
    [modifyTableRelationMutation],
  );

  const handleMoveBoardRecord = useCallback(
    (record: CompanyRecord, nextOptionKey: string | null) => {
      if (!activeBoardGroupColumn) return;
      updatePropertyMutation.mutate({
        record,
        columnKey: activeBoardGroupColumn.key,
        nextValue: nextOptionKey,
      });
    },
    [activeBoardGroupColumn, updatePropertyMutation],
  );

  const canManageSchema = database?.effectivePermissions?.manage_schema !== false;

  const handleFiltersChange = useCallback(
    (nextFilters: RecordFilterClause[]) => {
      if (urlFilters.length > 0 || urlFilterOverride) {
        const nextKeys = new Set(
          nextFilters.map((clause) => recordFilterClauseKey(clause, activeColumns)),
        );
        const allBasePresent = baseFilters.every((clause) =>
          nextKeys.has(recordFilterClauseKey(clause, activeColumns)),
        );
        if (!allBasePresent && baseFilters.length > 0) {
          syncFiltersInUrl(nextFilters, { overrideBaseFilters: true });
          return;
        }
        const baseKeys = new Set(
          baseFilters.map((clause) => recordFilterClauseKey(clause, activeColumns)),
        );
        const nextUrlFilters = nextFilters.filter(
          (clause) => !baseKeys.has(recordFilterClauseKey(clause, activeColumns)),
        );
        syncFiltersInUrl(nextUrlFilters, { overrideBaseFilters: false });
        return;
      }

      patchLocalOverrides({ filters: nextFilters });
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { filters: nextFilters },
        });
      }
    },
    [
      activeColumns,
      activeSavedView,
      baseFilters,
      canManageSchema,
      patchLocalOverrides,
      syncFiltersInUrl,
      updateViewMutation,
      urlFilterOverride,
      urlFilters.length,
    ],
  );

  const handleSortsChange = useCallback(
    (nextSorts: RecordSortClause[]) => {
      patchLocalOverrides({ sorts: nextSorts });
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { sorts: nextSorts },
        });
      }
    },
    [activeSavedView, canManageSchema, patchLocalOverrides, updateViewMutation],
  );

  const handleSortColumn = useCallback(
    (field: string, explicitDirection?: "asc" | "desc") => {
      const nextSorts: RecordSortClause[] = explicitDirection
        ? [{ field, direction: explicitDirection }]
        : sorts[0]?.field === field
          ? [{ field, direction: sorts[0].direction === "asc" ? "desc" : "asc" }]
          : [{ field, direction: "asc" }];
      patchLocalOverrides({ sorts: nextSorts });
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { sorts: nextSorts },
        });
      }
    },
    [activeSavedView, canManageSchema, patchLocalOverrides, sorts, updateViewMutation],
  );

  const handleChangeLayout = useCallback(
    (nextLayout: RecordViewLayout) => {
      const groupId =
        nextLayout === "board"
          ? (activeBoardGroupColumn?.id ?? groupableColumns[0]?.id ?? null)
          : null;
      if (activeSavedView) {
        patchLocalOverrides({
          layout: nextLayout,
          ...(nextLayout === "board" && groupId ? { boardGroupColOverride: groupId } : {}),
        });
        if (canManageSchema) {
          updateViewMutation.mutate({
            viewId: activeSavedView.id,
            dto: {
              layout: nextLayout,
              ...(nextLayout === "board" && groupId ? { groupByColumnId: groupId } : {}),
            },
          });
        }
        return;
      }
      if (database) {
        const nextScopeKey = `${database.id}:${nextLayout}`;
        const carriedOverrides: LocalViewOverrides | null =
          activeOverrides || (nextLayout === "board" && groupId)
            ? {
                ...(activeOverrides ?? {}),
                scopeKey: nextScopeKey,
                layout: undefined,
                ...(nextLayout === "board" && groupId ? { boardGroupColOverride: groupId } : {}),
              }
            : null;
        selectViewToken(database.id, nextLayout, {
          replaceUrl: false,
          nextOverrides: carriedOverrides,
        });
      }
    },
    [
      activeBoardGroupColumn?.id,
      activeOverrides,
      activeSavedView,
      canManageSchema,
      database,
      groupableColumns,
      patchLocalOverrides,
      selectViewToken,
      updateViewMutation,
    ],
  );

  const handleChangeGroupByColumn = useCallback(
    (columnId: string) => {
      patchLocalOverrides({ boardGroupColOverride: columnId });
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { groupByColumnId: columnId },
        });
      }
    },
    [activeSavedView, canManageSchema, patchLocalOverrides, updateViewMutation],
  );

  const handleChangeVisibleColumnIds = useCallback(
    (nextColumnIds: string[]) => {
      patchLocalOverrides({ visibleColumnIds: nextColumnIds });
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { visibleColumnIds: nextColumnIds },
        });
      }
    },
    [activeSavedView, canManageSchema, patchLocalOverrides, updateViewMutation],
  );

  const handleUpdateViewSettings = useCallback(
    (patch: Partial<RecordViewSettings>) => {
      const merged = {
        ...(activeSavedView?.settings ?? {}),
        ...(activeOverrides?.settings ?? {}),
        ...patch,
      };
      patchLocalOverrides({ settings: merged });
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { settings: merged },
        });
      }
    },
    [activeOverrides?.settings, activeSavedView, canManageSchema, patchLocalOverrides, updateViewMutation],
  );

  if (databaseQuery.isLoading || dbQueryView.kind === "reconnecting") {
    return (
      <div className="space-y-3">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (dbQueryView.kind === "error" || !database) {
    return (
      <QueryErrorState
        size="page"
        error={dbQueryView.error}
        action="load record database"
        onRetry={dbQueryView.retry}
        retrying={dbQueryView.isFetching}
      />
    );
  }

  const singularLabel = database.singularName?.trim() || "record";
  const isPrivateDatabase = database.accessMode === "restricted";
  const canUpdateRecords = database.effectivePermissions?.update !== false;
  const activeSort = sorts[0] ?? { field: "position", direction: "asc" as const };
  const hasCustomSort =
    activeSort.field !== "position" || activeSort.direction !== "asc";

  const allKnownDatabases = allDatabasesQuery.data?.databases ?? [database];
  const existingPaths = allKnownDatabases.map((d) => d.path);
  const flatFolders = flattenRecordDatabaseFolders(
    (allDatabasesQuery.data?.folders?.length ?? 0) > 0
      ? allDatabasesQuery.data!.folders
      : deriveRecordDatabaseFolders(allKnownDatabases),
  );

  const isBoardLayout = currentLayout === "board";

  return (
    <div
      className={cn(
        isBoardLayout
          ? "flex min-h-(--sz-calc-38) flex-col gap-2.5 md:min-h-full"
          : "space-y-2.5 pb-16 md:pb-8",
        ANALYTICS_WORK_CONTENT_CLASS,
      )}
    >
      {effectiveViewSettings.showDatabaseTitle ? (
        <div className="space-y-1">
          <h1 className="inline-flex items-center gap-2 text-2xl font-semibold tracking-tight text-foreground">
            <span>{database.name}</span>
            {isPrivateDatabase ? (
              <Lock
                role="img"
                className="size-4 shrink-0 text-muted-foreground"
                aria-label="Private database"
              />
            ) : null}
          </h1>
          {database.description ? (
            <p className="max-w-3xl text-sm text-muted-foreground">
              {database.description}
            </p>
          ) : null}
        </div>
      ) : null}

      {mutationError && !addViewOpen && !editDatabaseOpen ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {mutationError}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
        <RecordDatabaseViewTabs
          savedViews={savedViews}
          activeSavedView={activeSavedView}
          currentLayout={currentLayout}
          canManageSchema={canManageSchema}
          onSelectSavedView={(view) => {
            selectViewToken(database.id, view.id, { replaceUrl: false });
          }}
          onSelectFallbackLayout={(layout) => {
            selectViewToken(database.id, layout, { replaceUrl: false });
          }}
          onAddView={() => {
            setMutationError(null);
            setAddViewOpen(true);
          }}
        />

        <div className="flex flex-wrap items-center gap-1">
          <MinichatTrigger
            context={{
              kind: "database",
              kindLabel: "Database",
              entityTitle: database.name,
              entityId: database.path,
              pageUrl: `${location.pathname}${location.search}`,
              params: [
                { label: "Database", value: database.path, mono: true },
                {
                  label: "View",
                  value: activeSavedView
                    ? `${activeSavedView.name} (${currentLayout})`
                    : currentLayout,
                },
                ...(filters.length > 0
                  ? [{ label: "Active Filters", value: `${filters.length} active` }]
                  : []),
                ...(search.trim()
                  ? [{ label: "Search", value: search.trim() }]
                  : []),
              ],
            }}
          />
          <RecordViewToolbarActions
            columns={activeColumns}
            search={search}
            onSearchChange={setSearch}
            filters={filters}
            onFiltersChange={handleFiltersChange}
            sorts={sorts}
            onSortsChange={handleSortsChange}
            filterOpen={filterPopoverOpen}
            onFilterOpenChange={setFilterPopoverOpen}
            sortOpen={sortPopoverOpen}
            onSortOpenChange={setSortPopoverOpen}
          />

          {isPrivateDatabase ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label={canManageSchema ? "Share database" : "View database access"}
              onClick={() => setShareDatabaseOpen(true)}
            >
              <Lock className="size-3" aria-hidden="true" />
              <span>{canManageSchema ? "Share" : "Access"}</span>
            </Button>
          ) : canManageSchema ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label="Share database"
              onClick={() => setShareDatabaseOpen(true)}
              className="text-muted-foreground hover:text-foreground"
            >
              Share
            </Button>
          ) : null}

          <RecordViewSettingsPopover
            viewName={
              activeSavedView?.name ??
              (currentLayout === "board" ? "Board" : "Default view")
            }
            isSavedView={Boolean(activeSavedView)}
            canDeleteView={Boolean(
              canManageSchema && activeSavedView && savedViews.length > 1,
            )}
            layout={currentLayout}
            primaryTitleLabel={singularLabel}
            allColumns={activeColumns}
            visibleColumns={visibleColumns}
            groupableColumns={groupableColumns}
            groupByColumn={activeBoardGroupColumn}
            settings={effectiveViewSettings}
            filterCount={filters.length}
            hasCustomSort={hasCustomSort}
            onRenameView={
              canManageSchema && activeSavedView
                ? (nextName) =>
                    updateViewMutation.mutate({
                      viewId: activeSavedView.id,
                      dto: { name: nextName },
                    })
                : undefined
            }
            onChangeLayout={handleChangeLayout}
            onChangeGroupByColumn={handleChangeGroupByColumn}
            onChangeVisibleColumnIds={handleChangeVisibleColumnIds}
            onUpdateSettings={handleUpdateViewSettings}
            onOpenFilters={() => setFilterPopoverOpen(true)}
            onOpenSorts={() => setSortPopoverOpen(true)}
            onOpenExport={() => setExportDatabaseOpen(true)}
            onOpenShare={
              isPrivateDatabase || canManageSchema
                ? () => setShareDatabaseOpen(true)
                : undefined
            }
            onToggleDetailsPanel={
              canManageSchema
                ? () => {
                    setMutationError(null);
                    setEditDatabaseOpen(true);
                  }
                : undefined
            }
            onDeleteView={
              canManageSchema && activeSavedView
                ? () => deleteViewMutation.mutate(activeSavedView.id)
                : undefined
            }
          />
        </div>
      </div>

      <RecordActiveFiltersRow
        columns={activeColumns}
        filters={filters}
        onFiltersChange={handleFiltersChange}
        userLabels={userLabels}
        agentLabels={agentLabels}
        relationLabels={relationFilterLabels}
        recordLabels={recordLabels}
      />

      {!isViewReady || !isQueryViewSettled(recordsQueryView.kind) ? (
        <Skeleton className="h-64 w-full" />
      ) : recordsQueryView.kind === "error" ? (
        <QueryErrorState
          size="panel"
          error={recordsQueryView.error}
          action="load records"
          onRetry={recordsQueryView.retry}
          retrying={recordsQueryView.isFetching}
        />
      ) : currentLayout === "board" ? (
        activeBoardGroupColumn ? (
          <RecordBoardView
            records={combinedRecords}
            columns={visibleColumns}
            allColumns={activeColumns}
            groupByColumn={activeBoardGroupColumn}
            viewSettings={effectiveViewSettings}
            readOnly={!canUpdateRecords}
            userLabels={userLabels}
            agentLabels={agentLabels}
            nextCursor={recordsQuery.hasNextPage ? "more" : null}
            loadingMore={recordsQuery.isFetchingNextPage}
            onLoadMore={() => {
              void recordsQuery.fetchNextPage();
            }}
            onOpenRecord={handleOpenRecord}
            onMoveRecord={handleMoveBoardRecord}
          />
        ) : (
          <div className="rounded-lg border border-border bg-card py-8">
            <EmptyState
              icon={Kanban}
              title="No Status or Select property"
              message="This database has no Status or Select property to group a board."
              action="Switch to Table view"
              hideActionIcon
              onAction={() => handleChangeLayout("table")}
            />
          </div>
        )
      ) : combinedRecords.length === 0 ? (
        <div className="rounded-lg border border-border bg-card py-8">
          {debouncedSearch || filters.length > 0 ? (
            <EmptyState
              icon={Database}
              title="No matching records"
              message="Adjust your search or clear active filters to see records."
              action="Clear search & filters"
              hideActionIcon
              onAction={() => {
                setSearch("");
                handleFiltersChange([]);
              }}
            />
          ) : (
            <EmptyState
              icon={Database}
              title="No records yet"
              message="Records appear here as agents add them."
            />
          )}
        </div>
      ) : (
        <RecordTableView
          databaseId={database.id}
          records={combinedRecords}
          columns={visibleColumns}
          companyId={selectedCompanyId!}
          primaryTitleLabel={singularLabel}
          wrapContent={effectiveViewSettings.wrapContent}
          sorts={sorts}
          selectedRecordId={selectedRecordId}
          readOnly={!canUpdateRecords}
          userLabels={userLabels}
          agentLabels={agentLabels}
          nextCursor={recordsQuery.hasNextPage ? "more" : null}
          loadingMore={recordsQuery.isFetchingNextPage}
          onLoadMore={() => {
            void recordsQuery.fetchNextPage();
          }}
          onSortColumn={handleSortColumn}
          onHideColumn={(col) =>
            handleChangeVisibleColumnIds(
              visibleColumns.filter((c) => c.id !== col.id).map((c) => c.id),
            )
          }
          onOpenRecord={handleOpenRecord}
          onUpdateProperty={handleUpdateProperty}
          onLinkRelation={handleLinkTableRelation}
          onUnlinkRelation={handleUnlinkTableRelation}
          uploadingFiles={uploadTableFilesMutation.isPending}
          onUploadFiles={handleUploadTableFiles}
          onRemoveAttachment={handleRemoveTableAttachment}
          onUpdateAttachmentMetadata={handleUpdateTableAttachmentMetadata}
        />
      )}

      <EditDatabaseDialog
        database={database}
        open={editDatabaseOpen}
        onOpenChange={(open) => {
          setEditDatabaseOpen(open);
          if (!open) setMutationError(null);
        }}
        existingPaths={existingPaths}
        flatFolders={flatFolders}
        pending={updateMetaMutation.isPending}
        error={editDatabaseOpen ? mutationError : null}
        onSubmit={(_db, dto) => updateMetaMutation.mutate(dto)}
      />

      <AddViewDialog
        open={addViewOpen}
        onOpenChange={(open) => {
          setAddViewOpen(open);
          if (!open) setMutationError(null);
        }}
        groupableColumns={groupableColumns}
        pending={createViewMutation.isPending}
        error={addViewOpen ? mutationError : null}
        onSubmit={(dto) => createViewMutation.mutate(dto)}
      />

      <DatabaseShareDialog
        companyId={selectedCompanyId!}
        database={database}
        open={shareDatabaseOpen}
        onOpenChange={setShareDatabaseOpen}
      />

      <ExportDatabaseDialog
        companyId={selectedCompanyId!}
        database={database}
        open={exportDatabaseOpen}
        onOpenChange={setExportDatabaseOpen}
        viewContext={{
          viewName:
            activeSavedView?.name ??
            (currentLayout === "board" ? "Board" : "Default view"),
          search: debouncedSearch,
          filters,
          sorts,
          visibleColumnIds: visibleColumns.map((col) => col.id),
          totalColumnCount: activeColumns.length,
        }}
      />

      <RecordDetailDrawer
        companyId={selectedCompanyId!}
        recordId={selectedRecordId}
        database={database}
        columns={activeColumns}
        userLabels={userLabels}
        agentLabels={agentLabels}
        mentions={mentions}
        onClose={handleCloseDrawer}
      />
    </div>
  );
}
