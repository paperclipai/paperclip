import { memo, useMemo, useState, type DragEvent } from "react";
import {
  ArrowUpRight,
  CheckSquare,
  FileText,
  Film,
  Lock,
  Paperclip,
  Play,
  Square,
} from "lucide-react";
import type {
  CompanyRecord,
  RecordColumn,
  RecordHydratedAttachment,
  RecordViewSettings,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Link } from "@/lib/router";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn, formatDate } from "@/lib/utils";
import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import {
  RecordColumnIcon,
  RecordHorizontalScrollArea,
  RecordOptionBadge,
} from "./RecordPrimitives";
import {
  buildColumnOptionsIndex,
  formatRecordNumber,
  getFirstRecordPreviewAttachment,
  getRecordAttachmentItems,
  getRecordRelationItems,
  getRecordScalarValue,
  normalizeRecordViewSettings,
  recordBoardGroupPillStyle,
  recordBoardLaneSurfaceStyle,
  recordOptionCssVar,
  resolveDefaultBoardCardPreview,
  resolveIndexedOption,
  type ColumnOptionsMap,
  type IndexedRecordOption,
  type NormalizedRecordViewSettings,
} from "./record-utils";

const UNSET_LANE_ID = "__unset__";

export interface RecordBoardViewProps {
  records: readonly CompanyRecord[];
  /** Ordered visible properties configured for this Board view via Property visibility. */
  columns: readonly RecordColumn[];
  /** All active columns on the database (used by Card preview -> Files & media even when hidden from card chips). */
  allColumns?: readonly RecordColumn[];
  groupByColumn: RecordColumn;
  viewSettings?: RecordViewSettings | null;
  readOnly?: boolean;
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  nextCursor?: string | null;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onOpenRecord: (recordId: string) => void;
  onMoveRecord: (record: CompanyRecord, nextOptionKey: string | null) => void;
}

interface BoardCardProps {
  record: CompanyRecord;
  visibleColumns: readonly RecordColumn[];
  previewColumns: readonly RecordColumn[];
  optionsByColumnId: ColumnOptionsMap;
  settings: NormalizedRecordViewSettings;
  readOnly: boolean;
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  onOpenRecord: (recordId: string) => void;
  onDragStartRecord: (event: DragEvent<HTMLElement>, recordId: string) => void;
}

function renderCardPropertyValue(params: {
  record: CompanyRecord;
  col: RecordColumn;
  optionsByColumnId: ColumnOptionsMap;
  wrapContent: boolean;
  coverAttachment?: RecordHydratedAttachment | null;
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
}) {
  const {
    record,
    col,
    optionsByColumnId,
    wrapContent,
    coverAttachment,
    userLabels,
    agentLabels,
  } = params;

  if (col.kind === "files") {
    const rawAttachments = getRecordAttachmentItems(record, col);
    const attachments = coverAttachment
      ? rawAttachments.filter((att) => att.assetId !== coverAttachment.assetId)
      : rawAttachments;
    if (attachments.length === 0) return null;
    const shown = wrapContent ? attachments : attachments.slice(0, 2);
    const overflow = attachments.length - shown.length;
    return (
      <div
        key={col.id}
        className={cn(
          "flex min-w-0 max-w-full items-center gap-1.5 text-xs text-muted-foreground",
          wrapContent ? "flex-wrap" : "overflow-hidden whitespace-nowrap",
        )}
      >
        {shown.map((att) => (
          <span
            key={`${col.id}-${att.assetId}`}
            className="inline-flex min-w-0 max-w-full items-center gap-1 truncate rounded border border-border/60 bg-muted/35 px-1.5 py-0.5 text-xs text-foreground/90"
          >
            {att.mediaKind === "image" ? (
              <img
                src={withArtifactThumbnailSize(att.contentPath, 32) ?? att.contentPath}
                alt=""
                loading="lazy"
                decoding="async"
                className="size-3.5 shrink-0 rounded-xs object-cover"
              />
            ) : att.mediaKind === "video" ? (
              <Film className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : att.mediaKind === "document" ? (
              <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <Paperclip className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="truncate">{att.filename}</span>
          </span>
        ))}
        {overflow > 0 ? (
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            +{overflow}
          </span>
        ) : null}
      </div>
    );
  }

  if (col.kind === "relation") {
    const items = getRecordRelationItems(record, col);
    if (items.length === 0) return null;
    const shown = wrapContent ? items : items.slice(0, 2);
    const overflow = items.length - shown.length;
    return (
      <div
        key={col.id}
        className={cn(
          "flex min-w-0 max-w-full items-center gap-1.5 text-xs text-muted-foreground",
          wrapContent ? "flex-wrap" : "overflow-hidden whitespace-nowrap",
        )}
      >
        {shown.map((item) =>
          item.redacted ? (
            <span
              key={`${col.id}-${item.id}`}
              className="inline-flex min-w-0 max-w-full items-center gap-1 truncate rounded px-1 py-0.5 text-xs text-muted-foreground"
            >
              <Lock className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">Private record</span>
            </span>
          ) : (
            <Link
              key={`${col.id}-${item.id}`}
              to={`/databases/item/${item.id}`}
              onClick={(e) => e.stopPropagation()}
              className="inline-flex min-w-0 max-w-full items-center gap-1 truncate rounded px-1 py-0.5 text-xs text-foreground/90 transition-colors hover:bg-accent"
            >
              <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{item.title}</span>
            </Link>
          ),
        )}
        {overflow > 0 ? (
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            +{overflow}
          </span>
        ) : null}
      </div>
    );
  }

  const val = getRecordScalarValue(record, col);
  if (val === null || val === undefined || val === "") return null;

  if (col.kind === "select" || col.kind === "status") {
    const opt = resolveIndexedOption(optionsByColumnId.get(col.id), val);
    return opt ? <RecordOptionBadge key={col.id} option={opt} /> : null;
  }

  if (col.kind === "multi_select" && Array.isArray(val)) {
    const opts = val
      .map((item) => resolveIndexedOption(optionsByColumnId.get(col.id), item))
      .filter((o): o is IndexedRecordOption => o !== null);
    if (opts.length === 0) return null;
    return (
      <div
        key={col.id}
        className={cn(
          "flex items-center gap-1",
          wrapContent ? "flex-wrap" : "overflow-hidden whitespace-nowrap",
        )}
      >
        {opts.map((opt) => (
          <RecordOptionBadge key={`${col.id}-${opt.id}`} option={opt} />
        ))}
      </div>
    );
  }

  if (col.kind === "boolean") {
    return (
      <span
        key={col.id}
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
      >
        {val === true ? (
          <CheckSquare className="size-3.5 text-foreground" aria-hidden="true" />
        ) : (
          <Square className="size-3.5 text-muted-foreground" aria-hidden="true" />
        )}
        <span className="truncate">{col.name}</span>
      </span>
    );
  }

  if (col.kind === "number" && typeof val === "number") {
    return (
      <span key={col.id} className="font-mono text-xs text-muted-foreground">
        {formatRecordNumber(val, col.config)}
      </span>
    );
  }

  if (col.kind === "date" && typeof val === "string") {
    const parsed = new Date(val);
    return (
      <span key={col.id} className="text-xs text-muted-foreground">
        {Number.isNaN(parsed.getTime()) ? val : formatDate(parsed)}
      </span>
    );
  }

  if (col.kind === "user" || col.kind === "agent") {
    const labelMap = col.kind === "user" ? userLabels : agentLabels;
    const ids = Array.isArray(val)
      ? val.filter((v): v is string => typeof v === "string")
      : typeof val === "string" && val
        ? [val]
        : [];
    if (ids.length === 0) return null;
    const resolved = ids.map((id) => labelMap?.get(id) ?? id).join(", ");
    return (
      <span
        key={col.id}
        className="inline-flex max-w-full items-center gap-1 truncate text-xs text-muted-foreground"
      >
        <RecordColumnIcon kind={col.kind} className="size-3" />
        <span className="truncate">{resolved}</span>
      </span>
    );
  }

  if (typeof val === "string") {
    return (
      <span
        key={col.id}
        className={cn(
          "text-xs text-muted-foreground",
          wrapContent ? "whitespace-normal" : "block max-w-full truncate",
        )}
      >
        {val}
      </span>
    );
  }

  return null;
}

function BoardCardMediaCover({ attachment }: { attachment: RecordHydratedAttachment }) {
  if (attachment.mediaKind === "image") {
    return (
      <div className="overflow-hidden rounded-md border border-border/60 bg-muted/30">
        <img
          src={withArtifactThumbnailSize(attachment.contentPath, 512) ?? attachment.contentPath}
          alt={attachment.filename}
          loading="lazy"
          decoding="async"
          className="aspect-video w-full object-cover"
        />
      </div>
    );
  }

  if (attachment.mediaKind === "video") {
    return (
      <div className="relative overflow-hidden rounded-md border border-border/60 bg-muted/40">
        <video
          src={attachment.contentPath}
          muted
          playsInline
          preload="auto"
          onLoadedMetadata={(e) => {
            try {
              if (e.currentTarget.currentTime === 0) {
                e.currentTarget.currentTime = 0.25;
              }
            } catch {
              // Ignore seek errors on synthetic test streams.
            }
          }}
          aria-label={`Video preview for ${attachment.filename}`}
          className="aspect-video w-full object-cover"
        />
        <span className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-full border border-border/70 bg-background/85 px-2 py-0.5 text-xs font-medium text-foreground">
          <Play className="size-3" aria-hidden="true" />
          <span>Video</span>
        </span>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/35 px-2.5 py-2 text-xs text-muted-foreground">
      <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="truncate font-medium text-foreground">{attachment.filename}</span>
    </div>
  );
}

const RecordBoardCard = memo(function RecordBoardCard({
  record,
  visibleColumns,
  previewColumns,
  optionsByColumnId,
  settings,
  readOnly,
  userLabels,
  agentLabels,
  onOpenRecord,
  onDragStartRecord,
}: BoardCardProps) {
  const hasDoc = Boolean(record.hasBody || record.documentId);
  const bodySnippet =
    settings.cardPreview === "document" && typeof record.body === "string" && record.body.trim()
      ? record.body.replace(/^#+\s*/gm, "").trim()
      : null;
  const coverAttachment =
    settings.cardPreview === "files"
      ? getFirstRecordPreviewAttachment(record, previewColumns)
      : null;

  const renderedProperties = visibleColumns
    .map((col) =>
      renderCardPropertyValue({
        record,
        col,
        optionsByColumnId,
        wrapContent: settings.wrapContent,
        coverAttachment,
        userLabels,
        agentLabels,
      }),
    )
    .filter((node) => node !== null);

  return (
    <Card
      draggable={!readOnly}
      onDragStart={readOnly ? undefined : (e) => onDragStartRecord(e, record.id)}
      onClick={() => onOpenRecord(record.id)}
      className={cn(
        "min-w-0 overflow-hidden cursor-pointer border-border/80 bg-card transition-colors hover:bg-accent/30",
        settings.cardSize === "small"
          ? "space-y-1.5 p-2"
          : settings.cardSize === "large"
            ? "space-y-2.5 p-3.5"
            : "space-y-2 p-2.5",
      )}
    >
      {coverAttachment ? <BoardCardMediaCover attachment={coverAttachment} /> : null}

      {bodySnippet ? (
        <div className="line-clamp-3 rounded bg-muted/40 p-2 text-xs text-muted-foreground">
          {bodySnippet}
        </div>
      ) : null}

      <div className="flex items-start gap-1.5">
        {hasDoc ? (
          <FileText
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
            aria-label="Has document body"
          />
        ) : null}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenRecord(record.id);
          }}
          className={cn(
            "min-w-0 flex-1 text-left text-sm font-medium text-foreground",
            !settings.wrapContent && "line-clamp-2",
          )}
        >
          {record.title}
        </button>
      </div>

      {renderedProperties.length > 0 ? (
        <div
          className={cn(
            "min-w-0 w-full",
            settings.cardLayout === "compact"
              ? "flex flex-wrap items-center gap-1.5 pt-0.5"
              : "flex flex-col items-start gap-1 pt-0.5",
          )}
        >
          {renderedProperties}
        </div>
      ) : null}
    </Card>
  );
});

export function RecordBoardView({
  records,
  columns,
  allColumns,
  groupByColumn,
  viewSettings,
  readOnly = false,
  userLabels,
  agentLabels,
  nextCursor,
  loadingMore = false,
  onLoadMore,
  onOpenRecord,
  onMoveRecord,
}: RecordBoardViewProps) {
  const [dragOverLaneId, setDragOverLaneId] = useState<string | null>(null);

  const visibleColumns = useMemo(
    () => columns.filter((c) => c.archivedAt == null),
    [columns],
  );

  const previewColumns = useMemo(() => {
    const activeAll = (allColumns ?? columns).filter((c) => c.archivedAt == null);
    const seen = new Set(visibleColumns.map((c) => c.id));
    return [...visibleColumns, ...activeAll.filter((c) => !seen.has(c.id))];
  }, [allColumns, columns, visibleColumns]);

  const defaultCardPreview = useMemo(
    () =>
      viewSettings?.cardPreview !== undefined
        ? viewSettings.cardPreview
        : resolveDefaultBoardCardPreview({ columns: previewColumns, records }),
    [previewColumns, records, viewSettings?.cardPreview],
  );

  const settings = useMemo(
    () => normalizeRecordViewSettings(viewSettings, { defaultCardPreview }),
    [defaultCardPreview, viewSettings],
  );

  const allColumnsForIndex = useMemo(
    () =>
      visibleColumns.some((c) => c.id === groupByColumn.id)
        ? visibleColumns
        : [groupByColumn, ...visibleColumns],
    [groupByColumn, visibleColumns],
  );

  const optionsByColumnId = useMemo(
    () => buildColumnOptionsIndex(allColumnsForIndex),
    [allColumnsForIndex],
  );

  const groupOptions = useMemo(
    () => (groupByColumn.config?.options ?? []) as IndexedRecordOption[],
    [groupByColumn.config?.options],
  );

  const recordById = useMemo(
    () => new Map(records.map((r) => [r.id, r])),
    [records],
  );

  const lanes = useMemo(() => {
    const groupOptionMap = optionsByColumnId.get(groupByColumn.id);
    const buckets = new Map<string, CompanyRecord[]>();
    for (const opt of groupOptions) {
      buckets.set(opt.id, []);
    }
    const unsetRecords: CompanyRecord[] = [];

    for (const rec of records) {
      const raw = getRecordScalarValue(rec, groupByColumn);
      const matched = resolveIndexedOption(groupOptionMap, raw);
      if (matched && buckets.has(matched.id)) {
        buckets.get(matched.id)!.push(rec);
      } else {
        unsetRecords.push(rec);
      }
    }

    const result: Array<{
      id: string;
      option: IndexedRecordOption | null;
      optionKey: string | null;
      label: string;
      records: CompanyRecord[];
    }> = [];

    if (unsetRecords.length > 0) {
      result.push({
        id: UNSET_LANE_ID,
        option: null,
        optionKey: null,
        label: `No ${groupByColumn.name}`,
        records: unsetRecords,
      });
    }

    for (const opt of groupOptions) {
      const laneRecords = buckets.get(opt.id) ?? [];
      if (settings.hideEmptyGroups && laneRecords.length === 0) {
        continue;
      }
      result.push({
        id: opt.id,
        option: opt,
        optionKey: opt.key,
        label: opt.label,
        records: laneRecords,
      });
    }

    return result;
  }, [groupByColumn, groupOptions, optionsByColumnId, records, settings.hideEmptyGroups]);

  const laneWidthClass =
    settings.cardSize === "small"
      ? "w-60"
      : settings.cardSize === "large"
        ? "w-80"
        : "w-68";

  const handleDragStartRecord = (event: DragEvent<HTMLElement>, recordId: string) => {
    event.dataTransfer.setData("text/plain", recordId);
    event.dataTransfer.effectAllowed = "move";
  };

  const handleDropOnLane = (
    event: DragEvent<HTMLElement>,
    targetOptionKey: string | null,
  ) => {
    event.preventDefault();
    setDragOverLaneId(null);
    const draggedId = event.dataTransfer.getData("text/plain");
    if (!draggedId) return;
    const rec = recordById.get(draggedId);
    if (!rec) return;
    onMoveRecord(rec, targetOptionKey);
  };

  return (
    <div className={cn("flex flex-auto flex-col gap-2", ANALYTICS_WORK_CONTENT_CLASS)}>
      <RecordHorizontalScrollArea className="flex flex-auto snap-x snap-mandatory items-stretch gap-3 pb-2 sm:snap-none">
      {lanes.map((lane) => {
        const dotVar = lane.option
          ? recordOptionCssVar(lane.option)
          : "--status-task-backlog";
        const isDragTarget = dragOverLaneId === lane.id;

        return (
          <section
            key={lane.id}
            aria-label={`${lane.label} column`}
            onDragOver={
              readOnly
                ? undefined
                : (e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dragOverLaneId !== lane.id) setDragOverLaneId(lane.id);
                  }
            }
            onDragLeave={
              readOnly
                ? undefined
                : () => {
                    if (dragOverLaneId === lane.id) setDragOverLaneId(null);
                  }
            }
            onDrop={readOnly ? undefined : (e) => handleDropOnLane(e, lane.optionKey)}
            style={recordBoardLaneSurfaceStyle(lane.option, settings.colorColumns)}
            className={cn(
              "flex max-w-full shrink-0 snap-start flex-col gap-2 rounded-lg border p-2 transition-colors",
              laneWidthClass,
              settings.colorColumns ? "border-border" : "border-transparent bg-muted/20",
              isDragTarget && "ring-2 ring-ring/50",
            )}
          >
            <header className="flex items-center px-1 py-0.5">
              <span
                style={recordBoardGroupPillStyle(lane.option)}
                className="inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium text-foreground"
              >
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: `var(${dotVar})` }}
                  aria-hidden="true"
                />
                <span className="truncate text-foreground">{lane.label}</span>
              </span>
            </header>

            <div className="flex flex-col gap-1.5">
              {lane.records.map((record) => (
                <RecordBoardCard
                  key={record.id}
                  record={record}
                  visibleColumns={visibleColumns}
                  previewColumns={previewColumns}
                  optionsByColumnId={optionsByColumnId}
                  settings={settings}
                  readOnly={readOnly}
                  userLabels={userLabels}
                  agentLabels={agentLabels}
                  onOpenRecord={onOpenRecord}
                  onDragStartRecord={handleDragStartRecord}
                />
              ))}
            </div>
          </section>
        );
      })}
      </RecordHorizontalScrollArea>

      {nextCursor && onLoadMore ? (
        <div className="flex justify-end px-1">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={loadingMore}
            onClick={onLoadMore}
          >
            {loadingMore ? "Loading…" : "Load more"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
