import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Database, Kanban, Lock } from "lucide-react";
import {
  deriveRecordDatabaseFolders,
  flattenRecordDatabaseFolders,
  type CompanyRecord,
  type CreateRecordViewDto,
  type RecordFilterClause,
  type RecordSortClause,
  type RecordViewLayout,
  type RecordViewSettings,
  type UpdateRecordDatabaseDto,
  type UpdateRecordViewDto,
} from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { recordsApi } from "@/api/records";
import { EmptyState } from "@/components/EmptyState";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import {
  buildCompanyUserLabelMap,
  buildMarkdownMentionOptions,
} from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate, useSearchParams } from "@/lib/router";
import { DatabaseShareDialog } from "@/components/records/DatabaseShareDialog";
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
  buildRecordBreadcrumbs,
  normalizeRecordViewSettings,
  persistLastRecordDatabaseView,
  readLastRecordDatabaseView,
  resolveRecordDatabaseView,
  resolveVisibleColumnsForView,
  type ResolvedRecordDatabaseView,
} from "@/components/records/record-utils";

const RECORD_SEARCH_DEBOUNCE_MS = 180;

export interface RecordDatabaseDetailProps {
  databasePath: string;
}

export function RecordDatabaseDetail({ databasePath }: RecordDatabaseDetailProps) {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const selectedRecordId = searchParams.get("record");
  const urlViewParam = searchParams.get("view");
  const lastAppliedViewRef = useRef<{ databaseId: string; viewToken: string } | null>(null);
  const [appliedView, setAppliedView] = useState<{ databaseId: string; viewToken: string } | null>(
    null,
  );

  const [activeViewId, setActiveViewId] = useState<string>("__default__");
  const [fallbackLayout, setFallbackLayout] = useState<RecordViewLayout>("table");
  const [boardGroupColOverride, setBoardGroupColOverride] = useState<string>("");
  const [localVisibleColumnIds, setLocalVisibleColumnIds] = useState<
    string[] | null | undefined
  >(undefined);
  const [localViewSettings, setLocalViewSettings] = useState<RecordViewSettings>({});

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [filters, setFilters] = useState<RecordFilterClause[]>([]);
  const [sorts, setSorts] = useState<RecordSortClause[]>([
    { field: "position", direction: "asc" },
  ]);
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [sortPopoverOpen, setSortPopoverOpen] = useState(false);

  const [editDatabaseOpen, setEditDatabaseOpen] = useState(false);
  const [shareDatabaseOpen, setShareDatabaseOpen] = useState(false);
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

  const databaseQuery = useQuery({
    queryKey: queryKeys.records.database(selectedCompanyId ?? "", databasePath),
    queryFn: () => recordsApi.getDatabase(selectedCompanyId!, databasePath),
    enabled: Boolean(selectedCompanyId && databasePath),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const dbQueryView = useQueryView(databaseQuery);

  const allDatabasesQuery = useQuery({
    queryKey: queryKeys.records.databases(selectedCompanyId ?? ""),
    queryFn: () => recordsApi.listDatabases(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId && editDatabaseOpen),
  });

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? "__none__"),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

  const membersQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(selectedCompanyId ?? "__none__"),
    queryFn: () => accessApi.listUserDirectory(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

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
    (viewToken: string, replace: boolean) => {
      setSearchParams(
        (prev) => {
          if (prev.get("view") === viewToken) return prev;
          const next = new URLSearchParams(prev);
          next.set("view", viewToken);
          return next;
        },
        { replace },
      );
    },
    [setSearchParams],
  );

  const commitAppliedView = useCallback((databaseId: string, viewToken: string) => {
    const nextAppliedView = { databaseId, viewToken };
    lastAppliedViewRef.current = nextAppliedView;
    setAppliedView(nextAppliedView);
  }, []);

  const applyResolvedView = useCallback(
    (
      databaseId: string,
      resolved: ResolvedRecordDatabaseView,
      options?: { replaceUrl?: boolean; skipUrlSync?: boolean },
    ) => {
      commitAppliedView(databaseId, resolved.token);
      if (resolved.kind === "saved") {
        const { view } = resolved;
        setActiveViewId(view.id);
        setFallbackLayout(view.layout);
        setFilters(view.filters ?? []);
        setSorts(
          view.sorts && view.sorts.length > 0
            ? view.sorts
            : [{ field: "position", direction: "asc" }],
        );
        setBoardGroupColOverride(view.groupByColumnId ?? "");
        setLocalVisibleColumnIds(view.visibleColumnIds);
        setLocalViewSettings(view.settings ?? {});
      } else {
        setActiveViewId(`__${resolved.layout}__`);
        setFallbackLayout(resolved.layout);
        setFilters([]);
        setSorts([{ field: "position", direction: "asc" }]);
        setBoardGroupColOverride("");
        setLocalVisibleColumnIds(null);
        setLocalViewSettings({});
      }
      persistLastRecordDatabaseView(databaseId, resolved.token);
      if (!options?.skipUrlSync) {
        syncViewInUrl(resolved.token, options?.replaceUrl ?? true);
      }
    },
    [commitAppliedView, syncViewInUrl],
  );

  const resolvedView = useMemo(() => {
    if (!database) return null;
    return resolveRecordDatabaseView({
      urlViewParam,
      storedViewToken: readLastRecordDatabaseView(database.id),
      savedViews,
    });
  }, [database, savedViews, urlViewParam]);

  useEffect(() => {
    if (!database || !resolvedView) return;
    const last = lastAppliedViewRef.current;
    if (last && last.databaseId === database.id && last.viewToken === resolvedView.token) {
      if (urlViewParam !== resolvedView.token) {
        syncViewInUrl(resolvedView.token, true);
      }
      return;
    }
    applyResolvedView(database.id, resolvedView, {
      replaceUrl: true,
      skipUrlSync: urlViewParam === resolvedView.token,
    });
  }, [applyResolvedView, database, resolvedView, syncViewInUrl, urlViewParam]);

  const activeSavedView = useMemo(
    () => savedViews.find((v) => v.id === activeViewId) ?? null,
    [activeViewId, savedViews],
  );

  const currentLayout: RecordViewLayout = fallbackLayout;

  const effectiveViewSettings = useMemo(
    () =>
      normalizeRecordViewSettings({
        ...(activeSavedView?.settings ?? {}),
        ...localViewSettings,
      }),
    [activeSavedView?.settings, localViewSettings],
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
    localVisibleColumnIds !== undefined
      ? localVisibleColumnIds
      : activeSavedView?.visibleColumnIds;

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
    currentLayout === "board" && effectiveViewSettings.cardPreview === "document";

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

  const isViewReady = Boolean(
    database &&
      resolvedView &&
      appliedView !== null &&
      appliedView.databaseId === database.id &&
      appliedView.viewToken === resolvedView.token,
  );

  const recordsQuery = useInfiniteQuery({
    queryKey: queryKeys.records.query(
      selectedCompanyId ?? "",
      databasePath,
      queryPayload,
    ),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      recordsApi.queryRecords(selectedCompanyId!, databasePath, {
        ...queryPayload,
        cursor: pageParam,
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(selectedCompanyId && isViewReady),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const recordsQueryView = useQueryView(recordsQuery);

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
        navigate(`/records/item/${recordId}`);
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
        navigate(`/records/${updated.path}${qs ? `?${qs}` : ""}`);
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
        applyResolvedView(
          database.id,
          { kind: "saved", view, token: view.id },
          { replaceUrl: true },
        );
      } else {
        setActiveViewId(view.id);
        setFallbackLayout(view.layout);
        setLocalVisibleColumnIds(view.visibleColumnIds);
        setLocalViewSettings(view.settings ?? {});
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
        applyResolvedView(database.id, fallbackView, { replaceUrl: true });
      } else {
        setActiveViewId("__table__");
        setFallbackLayout("table");
        setLocalVisibleColumnIds(null);
        setLocalViewSettings({});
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
      setFilters(nextFilters);
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { filters: nextFilters },
        });
      }
    },
    [activeSavedView, canManageSchema, updateViewMutation],
  );

  const handleSortsChange = useCallback(
    (nextSorts: RecordSortClause[]) => {
      setSorts(nextSorts);
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { sorts: nextSorts },
        });
      }
    },
    [activeSavedView, canManageSchema, updateViewMutation],
  );

  const handleSortColumn = useCallback(
    (field: string, explicitDirection?: "asc" | "desc") => {
      setSorts((prev) => {
        const nextSorts: RecordSortClause[] = explicitDirection
          ? [{ field, direction: explicitDirection }]
          : prev[0]?.field === field
            ? [{ field, direction: prev[0].direction === "asc" ? "desc" : "asc" }]
            : [{ field, direction: "asc" }];
        if (activeSavedView && canManageSchema) {
          updateViewMutation.mutate({
            viewId: activeSavedView.id,
            dto: { sorts: nextSorts },
          });
        }
        return nextSorts;
      });
    },
    [activeSavedView, canManageSchema, updateViewMutation],
  );

  const handleChangeLayout = useCallback(
    (nextLayout: RecordViewLayout) => {
      const groupId =
        nextLayout === "board"
          ? (activeBoardGroupColumn?.id ?? groupableColumns[0]?.id ?? null)
          : null;
      if (activeSavedView) {
        setFallbackLayout(nextLayout);
        if (nextLayout === "board" && groupId) {
          setBoardGroupColOverride(groupId);
        }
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
      setActiveViewId(`__${nextLayout}__`);
      setFallbackLayout(nextLayout);
      if (nextLayout === "board" && groupId) {
        setBoardGroupColOverride(groupId);
      }
      if (database) {
        commitAppliedView(database.id, nextLayout);
        persistLastRecordDatabaseView(database.id, nextLayout);
        syncViewInUrl(nextLayout, false);
      }
    },
    [
      activeBoardGroupColumn?.id,
      activeSavedView,
      canManageSchema,
      commitAppliedView,
      database,
      groupableColumns,
      syncViewInUrl,
      updateViewMutation,
    ],
  );

  const handleChangeGroupByColumn = useCallback(
    (columnId: string) => {
      setBoardGroupColOverride(columnId);
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { groupByColumnId: columnId },
        });
      }
    },
    [activeSavedView, canManageSchema, updateViewMutation],
  );

  const handleChangeVisibleColumnIds = useCallback(
    (nextColumnIds: string[]) => {
      setLocalVisibleColumnIds(nextColumnIds);
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { visibleColumnIds: nextColumnIds },
        });
      }
    },
    [activeSavedView, canManageSchema, updateViewMutation],
  );

  const handleUpdateViewSettings = useCallback(
    (patch: Partial<RecordViewSettings>) => {
      const merged = { ...(activeSavedView?.settings ?? {}), ...localViewSettings, ...patch };
      setLocalViewSettings(merged);
      if (activeSavedView && canManageSchema) {
        updateViewMutation.mutate({
          viewId: activeSavedView.id,
          dto: { settings: merged },
        });
      }
    },
    [activeSavedView, canManageSchema, localViewSettings, updateViewMutation],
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
        error={databaseQuery.error}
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

  return (
    <div className="space-y-2.5 pb-16 md:pb-8">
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
            applyResolvedView(
              database.id,
              { kind: "saved", view, token: view.id },
              { replaceUrl: false },
            );
          }}
          onSelectFallbackLayout={(layout) => {
            applyResolvedView(
              database.id,
              { kind: "fallback", layout, token: layout },
              { replaceUrl: false },
            );
          }}
          onAddView={() => {
            setMutationError(null);
            setAddViewOpen(true);
          }}
        />

        <div className="flex flex-wrap items-center gap-1">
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
      />

      {!isViewReady || recordsQuery.isLoading ? (
        <Skeleton className="h-64 w-full" />
      ) : recordsQueryView.kind === "error" ? (
        <QueryErrorState
          size="panel"
          error={recordsQuery.error}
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
