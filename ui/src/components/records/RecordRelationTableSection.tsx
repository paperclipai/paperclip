import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Lock,
  Plus,
  Search,
} from "lucide-react";
import type {
  CompanyRecord,
  CompanyRecordDetail,
  RecordColumn,
  RecordHydratedRelationItem,
  RecordSortClause,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { recordsApi } from "@/api/records";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useNavigate } from "@/lib/router";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { recordDatabaseQueryOptions } from "@/pages/records/records-queries";
import { RecordColumnIcon, RecordHorizontalScrollArea } from "./RecordPrimitives";
import { RecordTableView } from "./RecordTableView";
import {
  buildRecordDatabaseHref,
  normalizeRecordViewSettings,
  resolveVisibleColumnsForView,
} from "./record-utils";
import {
  extractRelatedRecordImageCandidates,
  type RecordMarkdownImageCandidate,
} from "./record-markdown-images";

export interface RecordRelationTableSectionProps {
  companyId: string;
  record: CompanyRecordDetail;
  column: RecordColumn;
  items: readonly RecordHydratedRelationItem[];
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  disabled?: boolean;
  fullBleed?: boolean;
  onLink: (columnKey: string, targetRecordId: string) => void;
  onOpenRecord?: (recordId: string) => void;
  /** Surfaces image attachments from viewer-authorized 1-hop related records for markdown preview resolution. */
  onRelatedImageCandidatesChange?: (
    columnId: string,
    candidates: readonly RecordMarkdownImageCandidate[],
  ) => void;
  /** Optional deterministic instrumentation callbacks for render-cost testing. */
  onOptionIndexEntry?: () => void;
  onRowRender?: (recordId: string) => void;
}

function buildFallbackRecord(
  companyId: string,
  databaseId: string,
  item: RecordHydratedRelationItem,
  index: number,
): CompanyRecord {
  return {
    id: item.id,
    companyId,
    databaseId,
    recordKey: item.recordKey ?? null,
    naturalKeyHash: null,
    documentId: null,
    title: item.title,
    properties: {},
    rawValues: {},
    externalRef: null,
    generation: 1,
    position: index,
    createdByUserId: null,
    createdByAgentId: null,
    updatedByUserId: null,
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: "",
    updatedAt: "",
  };
}

export function RecordRelationTableSection({
  companyId,
  record,
  column,
  items,
  userLabels,
  agentLabels,
  disabled = false,
  fullBleed = false,
  onLink,
  onOpenRecord,
  onRelatedImageCandidatesChange,
  onOptionIndexEntry,
  onRowRender,
}: RecordRelationTableSectionProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [collapsed, setCollapsed] = useState(false);
  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false);
  const [linkSearch, setLinkSearch] = useState("");
  const [sortOverride, setSortOverride] = useState<RecordSortClause[] | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);

  const targetDbRef =
    column.relationTargetDatabaseId ?? column.relationTargetDatabasePath ?? "";
  const targetDbPath = column.relationTargetDatabasePath ?? null;
  const cardinality = column.config?.cardinality ?? "many";

  const visibleItems = useMemo(
    () => items.filter((item) => !item.redacted),
    [items],
  );
  const redactedCount = items.length - visibleItems.length;
  const hasOnlyRedactedItems = items.length > 0 && visibleItems.length === 0;
  const linkedIds = useMemo(() => new Set(items.map((item) => item.id)), [items]);
  const visibleIdSignature = useMemo(
    () => visibleItems.map((item) => item.id).join(","),
    [visibleItems],
  );

  const canAddMore = cardinality === "many" || items.length === 0;

  const targetDbQuery = useQuery(
    recordDatabaseQueryOptions(companyId, targetDbRef, {
      enabled: !hasOnlyRedactedItems && visibleItems.length > 0,
      staleTime: 5 * 60_000,
    }),
  );
  const targetDbQueryView = useQueryView(targetDbQuery);

  const targetDb = targetDbQuery.data ?? null;

  const targetActiveColumns = useMemo(
    () =>
      (targetDb?.columns ?? [])
        .filter((c) => c.archivedAt == null)
        .slice()
        .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key)),
    [targetDb?.columns],
  );

  const defaultTableView = useMemo(() => {
    const views = targetDb?.views ?? [];
    return (
      views.find((v) => v.isDefault && v.layout === "table") ??
      views.find((v) => v.layout === "table") ??
      null
    );
  }, [targetDb?.views]);

  const effectiveSorts = useMemo<RecordSortClause[]>(() => {
    if (sortOverride && sortOverride.length > 0) return sortOverride;
    if (defaultTableView?.sorts && defaultTableView.sorts.length > 0) {
      return defaultTableView.sorts;
    }
    return [{ field: "position", direction: "asc" }];
  }, [defaultTableView?.sorts, sortOverride]);

  const tableColumns = useMemo(() => {
    const resolved = resolveVisibleColumnsForView({
      activeColumns: targetActiveColumns,
      layout: "table",
      visibleColumnIds: defaultTableView?.visibleColumnIds,
    });
    // Omit the redundant back-link column pointing back to this parent record.
    if (column.pairedColumnId && column.pairedColumnId !== column.id) {
      return resolved.filter((col) => col.id !== column.pairedColumnId);
    }
    return resolved;
  }, [
    column.id,
    column.pairedColumnId,
    defaultTableView?.visibleColumnIds,
    targetActiveColumns,
  ]);

  const viewSettings = useMemo(
    () => normalizeRecordViewSettings(defaultTableView?.settings),
    [defaultTableView?.settings],
  );

  const pairedFilterField = column.pairedColumnId ?? column.pairedColumnKey ?? null;

  const linkedRecordsQuery = useInfiniteQuery({
    queryKey: queryKeys.records.query(companyId, targetDbRef, {
      relationParentRecordId: record.id,
      relationColumnId: column.id,
      visibleIdSignature,
      sorts: effectiveSorts,
    }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      if (pairedFilterField) {
        return recordsApi.queryRecords(
          companyId,
          targetDbRef,
          {
            filters: [
              {
                field: pairedFilterField,
                operator: "contains",
                value: record.id,
              },
            ],
            sorts: effectiveSorts,
            limit: 100,
            cursor: pageParam,
          },
          { signal },
        );
      }
      const list = await recordsApi.listRecords(companyId, targetDbRef, {
        limit: 100,
        cursor: pageParam,
        signal,
      });
      const idSet = new Set(visibleItems.map((i) => i.id));
      return {
        ...list,
        records: list.records.filter((r) => idSet.has(r.id)),
      };
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(
      companyId &&
        targetDbRef &&
        targetDb &&
        visibleItems.length > 0 &&
        !collapsed,
    ),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData, previousQuery) => {
      if (visibleItems.length === 0 || !previousData) return undefined;
      const prevKey = previousQuery?.queryKey;
      const prevParams =
        Array.isArray(prevKey) && typeof prevKey[4] === "object" && prevKey[4] !== null
          ? (prevKey[4] as Record<string, unknown>)
          : null;
      if (
        Array.isArray(prevKey) &&
        prevKey[0] === "records" &&
        prevKey[1] === companyId &&
        prevKey[2] === "query" &&
        prevKey[3] === targetDbRef &&
        prevParams?.relationParentRecordId === record.id &&
        prevParams?.relationColumnId === column.id
      ) {
        const readableIds = new Set(visibleItems.map((i) => i.id));
        return {
          ...previousData,
          pages: previousData.pages.map((page) => ({
            ...page,
            records: page.records.filter((r) => readableIds.has(r.id)),
          })),
        };
      }
      return undefined;
    },
  });
  const linkedRecordsQueryView = useQueryView(linkedRecordsQuery);

  const candidateRecordsQuery = useQuery({
    queryKey: queryKeys.records.query(companyId, targetDbRef, {
      q: linkSearch.trim(),
      picker: true,
    }),
    queryFn: ({ signal }) =>
      recordsApi.listRecords(companyId, targetDbRef, {
        q: linkSearch.trim() || undefined,
        limit: 25,
        signal,
      }),
    enabled: Boolean(linkPopoverOpen && companyId && targetDbRef),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData, previousQuery) => {
      const prevKey = previousQuery?.queryKey;
      const prevParams =
        Array.isArray(prevKey) && typeof prevKey[4] === "object" && prevKey[4] !== null
          ? (prevKey[4] as Record<string, unknown>)
          : null;
      if (
        Array.isArray(prevKey) &&
        prevKey[0] === "records" &&
        prevKey[1] === companyId &&
        prevKey[2] === "query" &&
        prevKey[3] === targetDbRef &&
        prevParams?.picker === true
      ) {
        return previousData;
      }
      return undefined;
    },
  });

  const candidates = useMemo(
    () =>
      (candidateRecordsQuery.data?.records ?? []).filter(
        (rec) => !linkedIds.has(rec.id),
      ),
    [candidateRecordsQuery.data?.records, linkedIds],
  );

  const invalidateRecords = useCallback(async () => {
    setMutationError(null);
    await queryClient.invalidateQueries({
      queryKey: queryKeys.records.all(companyId),
    });
  }, [companyId, queryClient]);

  const updatePropertyMutation = useMutation({
    mutationFn: ({
      targetRecord,
      columnKey,
      nextValue,
    }: {
      targetRecord: CompanyRecord;
      columnKey: string;
      nextValue: unknown;
    }) =>
      recordsApi.updateRecord(companyId, targetRecord.id, {
        properties: { [columnKey]: nextValue },
        expectedGeneration: targetRecord.generation,
      }),
    onSuccess: invalidateRecords,
    onError: (err) => setMutationError(describeError(err).body),
  });

  const linkNestedRelationMutation = useMutation({
    mutationFn: ({
      targetRecord,
      columnKey,
      targetRecordId,
    }: {
      targetRecord: CompanyRecord;
      columnKey: string;
      targetRecordId: string;
    }) =>
      recordsApi.linkRelations(companyId, targetRecord.id, {
        column: columnKey,
        targetRecords: [targetRecordId],
        expectedGeneration: targetRecord.generation,
      }),
    onSuccess: invalidateRecords,
    onError: (err) => setMutationError(describeError(err).body),
  });

  const unlinkNestedRelationMutation = useMutation({
    mutationFn: ({
      targetRecord,
      columnKey,
      targetRecordId,
    }: {
      targetRecord: CompanyRecord;
      columnKey: string;
      targetRecordId: string;
    }) =>
      recordsApi.unlinkRelations(companyId, targetRecord.id, {
        column: columnKey,
        targetRecords: [targetRecordId],
        expectedGeneration: targetRecord.generation,
      }),
    onSuccess: invalidateRecords,
    onError: (err) => setMutationError(describeError(err).body),
  });

  const uploadFilesMutation = useMutation({
    mutationFn: async ({
      targetRecord,
      columnKey,
      files,
    }: {
      targetRecord: CompanyRecord;
      columnKey: string;
      files: File[];
    }) => {
      let currentGen = targetRecord.generation;
      let uploadedAny = false;
      try {
        for (const file of files) {
          const res = await recordsApi.uploadAttachment(
            companyId,
            targetRecord.id,
            file,
            { column: columnKey, expectedGeneration: currentGen },
          );
          currentGen = res.record.generation;
          uploadedAny = true;
        }
      } catch (err) {
        if (uploadedAny) {
          await invalidateRecords();
        }
        throw err;
      }
    },
    onSuccess: invalidateRecords,
    onError: (err) => setMutationError(describeError(err).body),
  });

  const removeAttachmentMutation = useMutation({
    mutationFn: ({
      targetRecord,
      columnKey,
      assetId,
    }: {
      targetRecord: CompanyRecord;
      columnKey: string;
      assetId: string;
    }) =>
      recordsApi.removeAttachment(companyId, targetRecord.id, assetId, {
        column: columnKey,
        expectedGeneration: targetRecord.generation,
      }),
    onSuccess: invalidateRecords,
    onError: (err) => setMutationError(describeError(err).body),
  });

  const handleSortColumn = useCallback(
    (field: string, explicitDirection?: "asc" | "desc") => {
      setSortOverride((prev) => {
        const current = prev?.[0] ?? effectiveSorts[0] ?? null;
        const direction: "asc" | "desc" =
          explicitDirection ??
          (current && current.field === field && current.direction === "asc"
            ? "desc"
            : "asc");
        return [{ field, direction }];
      });
    },
    [effectiveSorts],
  );

  const handleOpenRecord = useCallback(
    (targetRecordId: string) => {
      if (onOpenRecord) {
        onOpenRecord(targetRecordId);
        return;
      }
      navigate(`/databases/item/${targetRecordId}`);
    },
    [navigate, onOpenRecord],
  );

  const { mutate: mutateUpdateProperty } = updatePropertyMutation;
  const { mutate: mutateLinkNestedRelation } = linkNestedRelationMutation;
  const { mutate: mutateUnlinkNestedRelation } = unlinkNestedRelationMutation;
  const { mutateAsync: mutateUploadFiles } = uploadFilesMutation;
  const { mutateAsync: mutateRemoveAttachment } = removeAttachmentMutation;

  const handleUpdateProperty = useCallback(
    (targetRecord: CompanyRecord, columnKey: string, nextValue: unknown) => {
      mutateUpdateProperty({ targetRecord, columnKey, nextValue });
    },
    [mutateUpdateProperty],
  );

  const handleLinkNestedRelation = useCallback(
    (targetRecord: CompanyRecord, columnKey: string, targetRecordId: string) => {
      mutateLinkNestedRelation({ targetRecord, columnKey, targetRecordId });
    },
    [mutateLinkNestedRelation],
  );

  const handleUnlinkNestedRelation = useCallback(
    (targetRecord: CompanyRecord, columnKey: string, targetRecordId: string) => {
      mutateUnlinkNestedRelation({ targetRecord, columnKey, targetRecordId });
    },
    [mutateUnlinkNestedRelation],
  );

  const handleUploadFiles = useCallback(
    (targetRecord: CompanyRecord, columnKey: string, files: File[]) =>
      mutateUploadFiles({ targetRecord, columnKey, files }),
    [mutateUploadFiles],
  );

  const handleRemoveAttachment = useCallback(
    (targetRecord: CompanyRecord, columnKey: string, assetId: string) =>
      mutateRemoveAttachment({ targetRecord, columnKey, assetId }).then(() => undefined),
    [mutateRemoveAttachment],
  );

  const fallbackRecords = useMemo(
    () =>
      visibleItems.map((item, idx) =>
        buildFallbackRecord(
          companyId,
          targetDb?.id ?? column.relationTargetDatabaseId ?? "",
          item,
          idx,
        ),
      ),
    [column.relationTargetDatabaseId, companyId, targetDb?.id, visibleItems],
  );

  const loadedRecords = useMemo(() => {
    if (visibleItems.length === 0) return [];
    const pages = linkedRecordsQuery.data?.pages ?? [];
    if (pages.length === 0) return [];
    const seen = new Set<string>();
    const flattened: CompanyRecord[] = [];
    for (const page of pages) {
      for (const rec of page.records) {
        if (seen.has(rec.id)) continue;
        seen.add(rec.id);
        flattened.push(rec);
      }
    }
    return flattened;
  }, [linkedRecordsQuery.data?.pages, visibleItems.length]);

  const hasLoadedRecords = loadedRecords.length > 0;
  const resolvedRecords = hasLoadedRecords ? loadedRecords : fallbackRecords;

  const relatedImageCandidates = useMemo(
    () => extractRelatedRecordImageCandidates(loadedRecords),
    [loadedRecords],
  );

  useEffect(() => {
    if (!onRelatedImageCandidatesChange) return;
    onRelatedImageCandidatesChange(column.id, relatedImageCandidates);
  }, [column.id, onRelatedImageCandidatesChange, relatedImageCandidates]);

  useEffect(() => {
    if (!onRelatedImageCandidatesChange) return;
    return () => {
      onRelatedImageCandidatesChange(column.id, []);
    };
  }, [column.id, onRelatedImageCandidatesChange]);

  const isTableLoading =
    visibleItems.length > 0 &&
    !hasOnlyRedactedItems &&
    (targetDbQuery.isLoading || (Boolean(targetDb) && linkedRecordsQuery.isLoading));

  const targetReadOnly =
    !targetDb ||
    !hasLoadedRecords ||
    targetDb.effectivePermissions?.update === false ||
    updatePropertyMutation.isPending;

  const readErrorView =
    targetDbQueryView.kind === "error"
      ? {
          error: targetDbQueryView.error,
          retry: targetDbQueryView.retry,
          retrying: targetDbQueryView.isFetching,
          action: `load ${column.name} schema`,
        }
      : linkedRecordsQueryView.kind === "error"
        ? {
            error: linkedRecordsQueryView.error,
            retry: linkedRecordsQueryView.retry,
            retrying: linkedRecordsQueryView.isFetching,
            action: `load linked ${column.name}`,
          }
        : null;

  const resolvedTargetPath = targetDb?.path ?? targetDbPath;
  const targetDbLabel =
    targetDb?.name ?? column.relationTargetDatabaseName ?? column.name;
  const pairedTargetColumn = column.pairedColumnId
    ? targetActiveColumns.find((c) => c.id === column.pairedColumnId)
    : null;
  const urlFilterField =
    column.pairedColumnKey ?? pairedTargetColumn?.key ?? column.pairedColumnId ?? null;
  const targetDatabaseHref = resolvedTargetPath
    ? buildRecordDatabaseHref(resolvedTargetPath, {
        filters: urlFilterField
          ? [{ field: urlFilterField, operator: "eq", value: record.id }]
          : undefined,
      })
    : null;
  const targetDatabaseLinkState = urlFilterField
    ? { filterValueLabels: { [record.id]: record.title } }
    : undefined;

  const tableView = (
    <RecordTableView
      databaseId={targetDb ? `rel:${record.databaseId}:${column.id}:${targetDb.id}` : undefined}
      companyId={companyId}
      records={resolvedRecords}
      columns={tableColumns}
      primaryTitleLabel={targetDb?.singularName || "Name"}
      wrapContent={viewSettings.wrapContent}
      scrollable={!fullBleed}
      sorts={effectiveSorts}
      readOnly={targetReadOnly}
      userLabels={userLabels}
      agentLabels={agentLabels}
      nextCursor={linkedRecordsQuery.hasNextPage ? "more" : null}
      loadingMore={linkedRecordsQuery.isFetchingNextPage}
      onLoadMore={
        linkedRecordsQuery.hasNextPage
          ? () => {
              void linkedRecordsQuery.fetchNextPage();
            }
          : undefined
      }
      uploadingFiles={uploadFilesMutation.isPending}
      onSortColumn={targetDb ? handleSortColumn : undefined}
      onOpenRecord={handleOpenRecord}
      onUpdateProperty={handleUpdateProperty}
      onLinkRelation={handleLinkNestedRelation}
      onUnlinkRelation={handleUnlinkNestedRelation}
      onUploadFiles={handleUploadFiles}
      onRemoveAttachment={handleRemoveAttachment}
      onOptionIndexEntry={onOptionIndexEntry}
      onRowRender={onRowRender}
    />
  );

  return (
    <div
      aria-label={`${column.name} related records`}
      className="space-y-1.5"
    >
      <div className="record-page-column flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {visibleItems.length > 0 ? (
            <button
              type="button"
              aria-expanded={!collapsed}
              aria-label={collapsed ? `Expand ${column.name}` : `Collapse ${column.name}`}
              onClick={() => setCollapsed((prev) => !prev)}
              className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              {collapsed ? (
                <ChevronRight className="size-3.5" />
              ) : (
                <ChevronDown className="size-3.5" />
              )}
            </button>
          ) : (
            <span className="inline-flex size-5 shrink-0 items-center justify-center">
              <RecordColumnIcon kind="relation" />
            </span>
          )}

          {visibleItems.length > 0 ? <RecordColumnIcon kind="relation" /> : null}

          <h3 className="min-w-0 truncate text-sm font-medium text-foreground">
            {targetDatabaseHref && !hasOnlyRedactedItems ? (
              <Link
                to={targetDatabaseHref}
                state={targetDatabaseLinkState}
                aria-label={
                  urlFilterField
                    ? `Open ${targetDbLabel} filtered by ${record.title}`
                    : `Open ${targetDbLabel} database`
                }
                className="truncate hover:underline underline-offset-4"
              >
                {column.name}
              </Link>
            ) : (
              column.name
            )}
          </h3>

          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
            {items.length}
          </span>
        </div>

        {!disabled && canAddMore && targetDbRef && !hasOnlyRedactedItems ? (
          <Popover open={linkPopoverOpen} onOpenChange={setLinkPopoverOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label={`Link record to ${column.name}`}
                className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <Plus className="size-3" />
                <span>Link</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              className={cn(
                "w-64 max-h-(--sz-record-popover-max-h) max-w-(--sz-record-popover-max-w) space-y-2 overflow-y-auto p-2",
                ANALYTICS_WORK_CONTENT_CLASS,
              )}
            >
              <div className="relative">
                <Search
                  className="pointer-events-none absolute top-2 left-2 size-3.5 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  value={linkSearch}
                  onChange={(e) => setLinkSearch(e.target.value)}
                  placeholder="Search…"
                  aria-label={`Search records for ${column.name}`}
                  className="h-7 pl-7 text-base md:text-xs"
                  autoFocus
                />
              </div>

              <div className="max-h-48 space-y-0.5 overflow-y-auto">
                {candidateRecordsQuery.isLoading ? (
                  <p className="px-2 py-2 text-xs text-muted-foreground">
                    Loading…
                  </p>
                ) : candidates.length === 0 ? (
                  <p className="px-2 py-2 text-xs text-muted-foreground">
                    No matching records
                  </p>
                ) : (
                  candidates.map((candidate) => (
                    <button
                      key={candidate.id}
                      type="button"
                      onClick={() => {
                        onLink(column.key, candidate.id);
                        if (cardinality === "one") {
                          setLinkPopoverOpen(false);
                        }
                      }}
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                    >
                      <FileText
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 truncate">{candidate.title}</span>
                    </button>
                  ))
                )}
              </div>
            </PopoverContent>
          </Popover>
        ) : null}
      </div>

      {mutationError ? (
        <div className="record-page-column rounded-md border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-xs text-destructive">
          {mutationError}
        </div>
      ) : null}

      {readErrorView ? (
        <div className="record-page-column">
          <QueryErrorState
            size="inline"
            error={readErrorView.error}
            action={readErrorView.action}
            onRetry={readErrorView.retry}
            retrying={readErrorView.retrying}
          />
        </div>
      ) : null}

      {hasOnlyRedactedItems ? (
        <div className="record-page-column flex items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground">
          <Lock className="size-3 shrink-0" aria-hidden="true" />
          <span>
            Private database · {items.length}{" "}
            {items.length === 1 ? "linked record" : "linked records"}
          </span>
        </div>
      ) : visibleItems.length === 0 ? (
        <p className="record-page-column px-2 text-xs text-muted-foreground/60">
          No linked {column.name.toLowerCase()}
        </p>
      ) : collapsed ? null : isTableLoading && fallbackRecords.length === 0 ? (
        <div className="record-page-column space-y-1.5 py-1">
          <Skeleton className="h-7 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : (
        <div className={cn(isTableLoading && "opacity-75 transition-opacity")}>
          {fullBleed ? (
            <RecordHorizontalScrollArea className="record-page-bleed">
              <div className="record-page-bleed-track">{tableView}</div>
            </RecordHorizontalScrollArea>
          ) : (
            tableView
          )}

          {redactedCount > 0 ? (
            <p className="record-page-column mt-1 flex items-center gap-1 px-1.5 text-xs text-muted-foreground">
              <Lock className="size-3 shrink-0" aria-hidden="true" />
              <span>
                +{redactedCount} private{" "}
                {redactedCount === 1 ? "record" : "records"} hidden
              </span>
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
