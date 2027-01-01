import {
  memo,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  EyeOff,
  FileText,
  Film,
  MoreHorizontal,
  Music,
  PanelRightOpen,
  Paperclip,
  Play,
  Plus,
  Upload,
  X,
} from "lucide-react";
import type {
  CompanyRecord,
  RecordAttachmentMetadata,
  RecordColumn,
  RecordHydratedAttachment,
  RecordSortClause,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { RecordAttachmentMetadataPopover } from "./RecordAttachmentMetadataPopover";
import { RecordMediaPreviewDialog } from "./RecordMediaPreviewDialog";
import { RecordColumnIcon, RecordHorizontalScrollArea } from "./RecordPrimitives";
import { RecordPropertyCell } from "./RecordPropertyCell";
import {
  acceptAttributeForFilesColumn,
  buildColumnOptionsIndex,
  formatAttachmentMetadataTooltip,
  formatRecordByteSize,
  getRecordAttachmentItems,
  parseAttachmentMetadata,
  type ColumnOptionsMap,
} from "./record-utils";
import {
  RECORD_TABLE_TITLE_COLUMN_KEY,
  useRecordTableColumnWidths,
} from "./useRecordTableColumnWidths";

export interface RecordTableViewProps {
  databaseId?: string;
  records: readonly CompanyRecord[];
  columns: readonly RecordColumn[];
  companyId?: string;
  primaryTitleLabel?: string;
  wrapContent?: boolean;
  scrollable?: boolean;
  sorts?: readonly RecordSortClause[];
  selectedRecordId?: string | null;
  readOnly?: boolean;
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  nextCursor?: string | null;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onSortColumn?: (field: string, direction?: "asc" | "desc") => void;
  onHideColumn?: (column: RecordColumn) => void;
  onOpenRecord: (recordId: string) => void;
  onUpdateProperty: (record: CompanyRecord, columnKey: string, nextValue: unknown) => void;
  onLinkRelation?: (
    record: CompanyRecord,
    columnKey: string,
    targetRecordId: string,
  ) => void;
  onUnlinkRelation?: (
    record: CompanyRecord,
    columnKey: string,
    targetRecordId: string,
  ) => void;
  uploadingFiles?: boolean;
  onUploadFiles?: (
    record: CompanyRecord,
    columnKey: string,
    files: File[],
  ) => void | Promise<void>;
  onRemoveAttachment?: (
    record: CompanyRecord,
    columnKey: string,
    assetId: string,
  ) => void | Promise<void>;
  onUpdateAttachmentMetadata?: (
    record: CompanyRecord,
    columnKey: string,
    attachmentId: string,
    metadata: RecordAttachmentMetadata,
    expectedGeneration?: number,
  ) => void | Promise<void>;
  /** Optional deterministic instrumentation callbacks for render-cost testing. */
  onOptionIndexEntry?: () => void;
  onRowRender?: (recordId: string) => void;
}

interface RecordTableRowProps {
  record: CompanyRecord;
  columns: readonly RecordColumn[];
  companyId?: string;
  optionsByColumnId: ColumnOptionsMap;
  wrapContent: boolean;
  isSelected: boolean;
  readOnly: boolean;
  uploadingFiles: boolean;
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  onOpenRecord: (recordId: string) => void;
  onUpdateProperty: (record: CompanyRecord, columnKey: string, nextValue: unknown) => void;
  onLinkRelation?: (
    record: CompanyRecord,
    columnKey: string,
    targetRecordId: string,
  ) => void;
  onUnlinkRelation?: (
    record: CompanyRecord,
    columnKey: string,
    targetRecordId: string,
  ) => void;
  onUploadFiles?: (
    record: CompanyRecord,
    columnKey: string,
    files: File[],
  ) => void | Promise<void>;
  onRemoveAttachment?: (
    record: CompanyRecord,
    columnKey: string,
    assetId: string,
  ) => void | Promise<void>;
  onUpdateAttachmentMetadata?: (
    record: CompanyRecord,
    columnKey: string,
    attachmentId: string,
    metadata: RecordAttachmentMetadata,
    expectedGeneration?: number,
  ) => void | Promise<void>;
  onRowRender?: (recordId: string) => void;
}

const RecordTableRow = memo(function RecordTableRow({
  record,
  columns,
  companyId,
  optionsByColumnId,
  wrapContent,
  isSelected,
  readOnly,
  uploadingFiles,
  userLabels,
  agentLabels,
  onOpenRecord,
  onUpdateProperty,
  onLinkRelation,
  onUnlinkRelation,
  onUploadFiles,
  onRemoveAttachment,
  onUpdateAttachmentMetadata,
  onRowRender,
}: RecordTableRowProps) {
  onRowRender?.(record.id);
  const hasDoc = Boolean(record.hasBody || record.documentId);

  return (
    <tr
      className={cn(
        "group transition-colors hover:bg-muted/30",
        isSelected && "bg-accent/35",
      )}
    >
      <td
        className={cn(
          "border-r border-border/50 px-2.5 py-1.5 align-middle",
          !wrapContent && "h-9 overflow-hidden whitespace-nowrap",
        )}
      >
        <div className="relative flex items-center">
          <button
            type="button"
            onClick={() => onOpenRecord(record.id)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            {hasDoc ? (
              <FileText
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-label="Has document body"
              />
            ) : null}
            <span
              className={cn(
                "text-sm font-medium text-foreground",
                wrapContent ? "whitespace-normal" : "truncate",
              )}
            >
              {record.title}
            </span>
          </button>

          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label={`Open ${record.title}`}
            onClick={() => onOpenRecord(record.id)}
            className="pointer-events-none absolute top-1/2 right-0 z-10 hidden h-6 -translate-y-1/2 gap-1 bg-background px-1.5 text-xs text-muted-foreground opacity-0 shadow-xs transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 hover:bg-accent hover:text-foreground dark:bg-background dark:hover:bg-accent sm:inline-flex"
          >
            <PanelRightOpen className="size-3" />
            <span>Open</span>
          </Button>
        </div>
      </td>

      {columns.map((col) => (
        <td
          key={col.id}
          className={cn(
            "border-r border-border/50 px-2.5 py-1 align-middle",
            !wrapContent && "h-9 overflow-hidden whitespace-nowrap",
            col.kind === "number" && "text-right",
          )}
        >
          <RecordPropertyCell
            record={record}
            column={col}
            companyId={companyId}
            wrapContent={wrapContent}
            columnOptions={optionsByColumnId.get(col.id)}
            userLabels={userLabels}
            agentLabels={agentLabels}
            disabled={readOnly}
            uploading={uploadingFiles}
            onCommit={onUpdateProperty}
            onLinkRelation={onLinkRelation}
            onUnlinkRelation={onUnlinkRelation}
            onUploadFiles={onUploadFiles}
            onRemoveAttachment={onRemoveAttachment}
            onUpdateAttachmentMetadata={onUpdateAttachmentMetadata}
          />
        </td>
      ))}
      <td aria-hidden="true" className="p-0" />
    </tr>
  );
});

function ColumnResizeHandle({
  handleProps,
  isLast,
}: {
  handleProps: ReturnType<ReturnType<typeof useRecordTableColumnWidths>["getResizeHandleProps"]>;
  isLast: boolean;
}) {
  const { isDragging, ...divProps } = handleProps;
  return (
    <div
      {...divProps}
      className={cn(
        "pane-resize-handle group/resize absolute inset-y-0 z-10 w-2 cursor-col-resize touch-none outline-none pointer-coarse:hidden",
        isLast ? "right-0" : "-right-1",
      )}
    >
      <div
        className={cn(
          "mx-auto h-full w-0.5 transition-colors",
          isDragging
            ? "bg-ring"
            : "bg-transparent group-hover/resize:bg-ring group-focus-visible/resize:bg-ring",
        )}
      />
    </div>
  );
}

export function RecordTableView({
  databaseId,
  records,
  columns,
  companyId,
  primaryTitleLabel = "Name",
  wrapContent = false,
  scrollable = true,
  sorts = [],
  selectedRecordId,
  readOnly = false,
  userLabels,
  agentLabels,
  nextCursor,
  loadingMore = false,
  onLoadMore,
  onSortColumn,
  onHideColumn,
  onOpenRecord,
  onUpdateProperty,
  onLinkRelation,
  onUnlinkRelation,
  uploadingFiles = false,
  onUploadFiles,
  onRemoveAttachment,
  onUpdateAttachmentMetadata,
  onOptionIndexEntry,
  onRowRender,
}: RecordTableViewProps) {
  const activeColumns = useMemo(
    () => columns.filter((c) => c.archivedAt == null),
    [columns],
  );

  const optionsByColumnId = useMemo(
    () => buildColumnOptionsIndex(activeColumns, onOptionIndexEntry),
    [activeColumns, onOptionIndexEntry],
  );

  const { getColumnWidth, getResizeHandleProps } = useRecordTableColumnWidths(databaseId);

  const primarySort = sorts[0] ?? null;

  const ariaSortFor = (field: string): "ascending" | "descending" | "none" => {
    if (!primarySort || primarySort.field !== field) return "none";
    return primarySort.direction === "asc" ? "ascending" : "descending";
  };

  // Title column + active property columns + trailing unsized spacer column.
  const totalColSpan = activeColumns.length + 2;
  const titleWidth = getColumnWidth(RECORD_TABLE_TITLE_COLUMN_KEY);
  const totalTableWidth =
    titleWidth + activeColumns.reduce((sum, col) => sum + getColumnWidth(col.id), 0);

  const tableElement = (
    <table
      className={cn(
        "table-fixed border-collapse border-t border-b border-border text-left text-sm",
        ANALYTICS_WORK_CONTENT_CLASS,
      )}
      style={{ width: `${totalTableWidth}px`, minWidth: "100%" }}
    >
        <colgroup>
          <col
            data-column-key={RECORD_TABLE_TITLE_COLUMN_KEY}
            style={{ width: `${titleWidth}px` }}
          />
          {activeColumns.map((col) => (
            <col
              key={col.id}
              data-column-key={col.id}
              style={{ width: `${getColumnWidth(col.id)}px` }}
            />
          ))}
          <col aria-hidden="true" data-column-spacer="true" />
        </colgroup>
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th
              aria-sort={ariaSortFor("title")}
              className="relative border-r border-border/50 px-2.5 py-2 font-normal"
            >
              <div className="flex min-w-0 items-center overflow-hidden">
                {onSortColumn ? (
                  <button
                    type="button"
                    onClick={() => onSortColumn("title")}
                    className="inline-flex min-w-0 items-center gap-1.5 truncate text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <RecordColumnIcon kind="title" />
                    <span className="truncate capitalize">{primaryTitleLabel}</span>
                    {primarySort?.field === "title" ? (
                      primarySort.direction === "asc" ? (
                        <ArrowUp className="size-3 shrink-0" />
                      ) : (
                        <ArrowDown className="size-3 shrink-0" />
                      )
                    ) : null}
                  </button>
                ) : (
                  <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                    <RecordColumnIcon kind="title" />
                    <span className="truncate capitalize">{primaryTitleLabel}</span>
                  </span>
                )}
              </div>
              <ColumnResizeHandle
                handleProps={getResizeHandleProps(
                  RECORD_TABLE_TITLE_COLUMN_KEY,
                  primaryTitleLabel,
                )}
                isLast={activeColumns.length === 0}
              />
            </th>

            {activeColumns.map((col, colIndex) => {
              const sortable =
                col.kind !== "relation" && col.kind !== "json" && col.kind !== "files";
              const isSorted =
                primarySort?.field === col.key || primarySort?.field === col.id;
              const hasMenu = Boolean(onHideColumn || (sortable && onSortColumn));

              return (
                <th
                  key={col.id}
                  aria-sort={sortable ? ariaSortFor(col.key) : undefined}
                  className="group/th relative border-r border-border/50 px-2.5 py-2 font-normal"
                >
                  <div className="flex min-w-0 items-center justify-between gap-1 overflow-hidden">
                    {sortable && onSortColumn ? (
                      <button
                        type="button"
                        onClick={() => onSortColumn(col.key)}
                        className={cn(
                          "inline-flex min-w-0 flex-1 items-center gap-1.5 truncate text-muted-foreground transition-colors hover:text-foreground",
                          col.kind === "number" && "justify-end",
                        )}
                      >
                        <RecordColumnIcon kind={col.kind} />
                        <span className="truncate">{col.name}</span>
                        {isSorted ? (
                          primarySort?.direction === "asc" ? (
                            <ArrowUp className="size-3 shrink-0" />
                          ) : (
                            <ArrowDown className="size-3 shrink-0" />
                          )
                        ) : null}
                      </button>
                    ) : (
                      <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 truncate text-muted-foreground">
                        <RecordColumnIcon kind={col.kind} />
                        <span className="truncate">{col.name}</span>
                      </span>
                    )}

                    {hasMenu ? (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Column menu for ${col.name}`}
                            className="shrink-0 opacity-100 transition-opacity sm:opacity-0 sm:group-hover/th:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                          >
                            <MoreHorizontal className="size-3.5" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className={ANALYTICS_WORK_CONTENT_CLASS}>
                          {sortable && onSortColumn ? (
                            <>
                              <DropdownMenuItem onClick={() => onSortColumn(col.key, "asc")}>
                                <ArrowUp className="size-3.5" />
                                Sort ascending
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => onSortColumn(col.key, "desc")}>
                                <ArrowDown className="size-3.5" />
                                Sort descending
                              </DropdownMenuItem>
                            </>
                          ) : null}
                          {onHideColumn ? (
                            <DropdownMenuItem onClick={() => onHideColumn(col)}>
                              <EyeOff className="size-3.5" />
                              Hide in view
                            </DropdownMenuItem>
                          ) : null}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    ) : null}
                  </div>
                  <ColumnResizeHandle
                    handleProps={getResizeHandleProps(col.id, col.name)}
                    isLast={colIndex === activeColumns.length - 1}
                  />
                </th>
              );
            })}
            <th aria-hidden="true" className="p-0" />
          </tr>
        </thead>

        <tbody className="divide-y divide-border/60">
          {records.map((record) => (
            <RecordTableRow
              key={record.id}
              record={record}
              columns={activeColumns}
              companyId={companyId}
              optionsByColumnId={optionsByColumnId}
              wrapContent={wrapContent}
              isSelected={selectedRecordId === record.id}
              readOnly={readOnly}
              uploadingFiles={uploadingFiles}
              userLabels={userLabels}
              agentLabels={agentLabels}
              onOpenRecord={onOpenRecord}
              onUpdateProperty={onUpdateProperty}
              onLinkRelation={onLinkRelation}
              onUnlinkRelation={onUnlinkRelation}
              onUploadFiles={onUploadFiles}
              onRemoveAttachment={onRemoveAttachment}
              onUpdateAttachmentMetadata={onUpdateAttachmentMetadata}
              onRowRender={onRowRender}
            />
          ))}
        </tbody>

        {nextCursor && onLoadMore ? (
          <tfoot>
            <tr className="border-t border-border/60">
              <td colSpan={totalColSpan} className="px-2.5 py-1.5 text-right">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={loadingMore}
                  onClick={onLoadMore}
                >
                  {loadingMore ? "Loading…" : "Load more"}
                </Button>
              </td>
            </tr>
          </tfoot>
        ) : null}
      </table>
  );

  return scrollable ? (
    <RecordHorizontalScrollArea>{tableElement}</RecordHorizontalScrollArea>
  ) : (
    tableElement
  );
}

export { RecordMediaPreviewDialog } from "./RecordMediaPreviewDialog";

function AttachmentMediaGlyph({
  attachment,
  className,
}: {
  attachment: RecordHydratedAttachment;
  className?: string;
}) {
  const cls = cn("size-3.5 shrink-0 text-muted-foreground", className);
  switch (attachment.mediaKind) {
    case "video":
      return <Film className={cls} aria-hidden="true" />;
    case "audio":
      return <Music className={cls} aria-hidden="true" />;
    case "document":
      return <FileText className={cls} aria-hidden="true" />;
    default:
      return <Paperclip className={cls} aria-hidden="true" />;
  }
}

export interface RecordFilesCellProps {
  record: CompanyRecord;
  column: RecordColumn;
  variant?: "table" | "detail";
  wrapContent?: boolean;
  showEmptyPlaceholder?: boolean;
  disabled?: boolean;
  uploading?: boolean;
  onUploadFiles?: (
    record: CompanyRecord,
    columnKey: string,
    files: File[],
  ) => void | Promise<void>;
  onRemoveAttachment?: (
    record: CompanyRecord,
    columnKey: string,
    assetId: string,
  ) => void | Promise<void>;
  onUpdateAttachmentMetadata?: (
    record: CompanyRecord,
    columnKey: string,
    attachmentId: string,
    metadata: RecordAttachmentMetadata,
    expectedGeneration?: number,
  ) => void | Promise<void>;
}

export function RecordFilesCell({
  record,
  column,
  variant = "table",
  wrapContent = false,
  showEmptyPlaceholder = false,
  disabled = false,
  uploading = false,
  onUploadFiles,
  onRemoveAttachment,
  onUpdateAttachmentMetadata,
}: RecordFilesCellProps) {
  const items = getRecordAttachmentItems(record, column);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  const allowMultiple = column.config?.multiple !== false;
  const acceptAttr = acceptAttributeForFilesColumn(column.config?.accept);
  const canUpload = !disabled && Boolean(onUploadFiles);
  const canRemove = !disabled && Boolean(onRemoveAttachment);
  const hasMetadataEditor = Boolean(onUpdateAttachmentMetadata);

  const runUpload = async (filesToSend: File[]) => {
    if (!onUploadFiles || filesToSend.length === 0) return;
    try {
      await onUploadFiles(record, column.key, filesToSend);
    } catch {
      // Upstream mutation handles error display and query resync.
    }
  };

  const openFilePicker = () => {
    if (!canUpload) return;
    inputRef.current?.click();
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (selected.length === 0 || !onUploadFiles) return;
    const filesToSend = allowMultiple ? selected : selected.slice(0, 1);
    void runUpload(filesToSend);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canUpload) return;
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragActive) setDragActive(true);
  };

  const handleDragLeave = () => {
    if (dragActive) setDragActive(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!canUpload) return;
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    setDragActive(false);
    const dropped = Array.from(event.dataTransfer.files ?? []);
    if (dropped.length === 0 || !onUploadFiles) return;
    const filesToSend = allowMultiple ? dropped : dropped.slice(0, 1);
    void runUpload(filesToSend);
  };

  if (variant === "detail") {
    return (
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={cn(
          "space-y-1.5 rounded-md px-1.5 py-0.5 transition-colors",
          dragActive && "bg-accent/40 ring-1 ring-ring",
        )}
      >
        <input
          ref={inputRef}
          type="file"
          multiple={allowMultiple}
          accept={acceptAttr}
          aria-label={`Upload files to ${column.name} for ${record.title}`}
          onChange={handleFileInputChange}
          className="sr-only"
        />

        {items.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            {items.map((item, idx) => {
              const sizeText = formatRecordByteSize(item.byteSize);
              const parsedMeta = parseAttachmentMetadata(item.metadata);
              const tooltipText = formatAttachmentMetadataTooltip(item);
              const subtitleParts = [
                parsedMeta.label && parsedMeta.label !== item.filename ? parsedMeta.label : null,
                parsedMeta.notes,
                ...parsedMeta.customEntries.slice(0, 2).map(([k, v]) => `${k}: ${String(v)}`),
              ].filter((part): part is string => Boolean(part));
              return (
                <div
                  key={`${column.id}-${item.assetId}`}
                  title={tooltipText}
                  className="group/file inline-flex max-w-full items-center gap-2 rounded-md border border-border bg-card p-1.5 pr-2 text-xs transition-colors hover:bg-accent/30"
                >
                  <button
                    type="button"
                    aria-label={`Preview ${item.filename}`}
                    onClick={() => setPreviewIndex(idx)}
                    className="inline-flex min-w-0 items-center gap-2 text-left"
                  >
                    {item.mediaKind === "image" ? (
                      <img
                        src={withArtifactThumbnailSize(item.contentPath, 96) ?? item.contentPath}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="h-9 w-12 shrink-0 rounded border border-border/60 bg-muted/30 object-cover"
                      />
                    ) : item.mediaKind === "video" ? (
                      <span className="flex h-9 w-12 shrink-0 items-center justify-center rounded border border-border/60 bg-muted/40 text-foreground">
                        <Play className="size-3.5" aria-hidden="true" />
                      </span>
                    ) : (
                      <span className="flex size-8 shrink-0 items-center justify-center rounded border border-border/60 bg-muted/30">
                        <AttachmentMediaGlyph attachment={item} className="size-4" />
                      </span>
                    )}
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5">
                        <span className="max-w-52 truncate font-medium text-foreground">
                          {item.filename}
                        </span>
                        {parsedMeta.role ? (
                          <span
                            data-attachment-role
                            className="shrink-0 rounded border border-border/70 bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground/90"
                          >
                            {parsedMeta.role}
                          </span>
                        ) : null}
                      </span>
                      {subtitleParts.length > 0 ? (
                        <span
                          data-attachment-meta-note
                          className="block max-w-64 truncate text-xs text-muted-foreground"
                        >
                          {subtitleParts.join(" · ")}
                        </span>
                      ) : null}
                      {sizeText ? (
                        <span className="block font-mono text-xs text-muted-foreground">
                          {sizeText}
                        </span>
                      ) : null}
                    </span>
                  </button>

                  {hasMetadataEditor ? (
                    <RecordAttachmentMetadataPopover
                      attachment={item}
                      draftGeneration={record.generation}
                      disabled={disabled}
                      onSave={(nextMetadata, expectedGeneration) =>
                        onUpdateAttachmentMetadata?.(
                          record,
                          column.key,
                          item.id || item.assetId,
                          nextMetadata,
                          expectedGeneration,
                        )
                      }
                    />
                  ) : null}

                  {canRemove ? (
                    <button
                      type="button"
                      aria-label={`Remove ${item.filename}`}
                      onClick={() =>
                        void onRemoveAttachment?.(record, column.key, item.assetId)
                      }
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {canUpload ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={uploading}
              aria-label={`Upload file to ${column.name}`}
              onClick={openFilePicker}
              className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <Upload className="size-3" />
              <span>{uploading ? "Uploading…" : items.length === 0 ? "Upload file" : "Add file"}</span>
            </Button>
          </div>
        ) : items.length === 0 && showEmptyPlaceholder ? (
          <span className="text-xs text-muted-foreground/50">Empty</span>
        ) : null}

        <RecordMediaPreviewDialog
          attachments={items}
          initialIndex={previewIndex ?? 0}
          open={previewIndex !== null && items.length > 0}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPreviewIndex(null);
          }}
          contextLabel={column.name}
          onRemove={
            canRemove
              ? (att) => void onRemoveAttachment?.(record, column.key, att.assetId)
              : undefined
          }
          removeDisabled={disabled}
          onUpdateMetadata={
            hasMetadataEditor
              ? (att, nextMetadata, expectedGeneration) =>
                  onUpdateAttachmentMetadata?.(
                    record,
                    column.key,
                    att.id || att.assetId,
                    nextMetadata,
                    expectedGeneration,
                  )
              : undefined
          }
          editMetadataDisabled={disabled}
          draftGeneration={record.generation}
        />
      </div>
    );
  }

  const shown = wrapContent ? items : items.slice(0, 2);
  const overflow = items.length - shown.length;

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        "group/files flex min-h-6 w-full items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors",
        wrapContent ? "flex-wrap" : "flex-nowrap overflow-hidden whitespace-nowrap",
        canUpload && items.length === 0 && "hover:bg-muted/50",
        dragActive && "bg-accent/40 ring-1 ring-ring",
      )}
    >
      <input
        ref={inputRef}
        type="file"
        multiple={allowMultiple}
        accept={acceptAttr}
        aria-label={`Upload files to ${column.name} for ${record.title}`}
        onChange={handleFileInputChange}
        className="sr-only"
      />

      {items.length === 0 ? (
        canUpload ? (
          <button
            type="button"
            disabled={uploading}
            aria-label={`Add file to ${column.name} for ${record.title}`}
            onClick={openFilePicker}
            className="flex min-h-5 w-full items-center gap-1 text-left text-xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-hover/files:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          >
            <Plus className="size-3 shrink-0" />
            <span>{uploading ? "Uploading…" : "Upload"}</span>
          </button>
        ) : showEmptyPlaceholder ? (
          <span className="text-xs text-muted-foreground/50">Empty</span>
        ) : null
      ) : (
        <>
          {shown.map((item, idx) => {
            const parsedMeta = parseAttachmentMetadata(item.metadata);
            return (
              <span
                key={`${column.id}-${item.assetId}`}
                title={formatAttachmentMetadataTooltip(item)}
                className="group/chip inline-flex max-w-52 items-center gap-1 rounded border border-border/70 bg-muted/35 px-1.5 py-0.5 text-xs text-foreground transition-colors hover:bg-accent/60"
              >
                <button
                  type="button"
                  aria-label={`Preview ${item.filename}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPreviewIndex(idx);
                  }}
                  className="inline-flex min-w-0 items-center gap-1.5 text-left"
                >
                  {item.mediaKind === "image" ? (
                    <img
                      src={withArtifactThumbnailSize(item.contentPath, 32) ?? item.contentPath}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="size-4 shrink-0 rounded-xs object-cover"
                    />
                  ) : (
                    <AttachmentMediaGlyph attachment={item} className="size-3" />
                  )}
                  <span className="truncate">{item.filename}</span>
                  {parsedMeta.role ? (
                    <span
                      data-attachment-role
                      className="shrink-0 rounded bg-muted px-1 text-xs text-muted-foreground"
                    >
                      {parsedMeta.role}
                    </span>
                  ) : null}
                </button>

                {canRemove ? (
                  <button
                    type="button"
                    aria-label={`Remove ${item.filename}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void onRemoveAttachment?.(record, column.key, item.assetId);
                    }}
                    className="hidden size-3.5 shrink-0 items-center justify-center rounded-xs text-muted-foreground group-hover/chip:inline-flex hover:text-foreground focus-visible:inline-flex pointer-coarse:inline-flex"
                  >
                    <X className="size-2.5" />
                  </button>
                ) : null}
              </span>
            );
          })}

          {overflow > 0 ? (
            <span className="shrink-0 font-mono text-xs text-muted-foreground">
              +{overflow}
            </span>
          ) : null}

          {canUpload && (allowMultiple || items.length === 0) ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={uploading}
              aria-label={`Add file to ${column.name} for ${record.title}`}
              onClick={(e) => {
                e.stopPropagation();
                openFilePicker();
              }}
              className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-hover/files:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
            >
              <Plus className="size-3" />
            </Button>
          ) : null}
        </>
      )}

      <RecordMediaPreviewDialog
        attachments={items}
        initialIndex={previewIndex ?? 0}
        open={previewIndex !== null && items.length > 0}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPreviewIndex(null);
        }}
        contextLabel={column.name}
        onRemove={
          canRemove
            ? (att) => void onRemoveAttachment?.(record, column.key, att.assetId)
            : undefined
        }
        removeDisabled={disabled}
        onUpdateMetadata={
          hasMetadataEditor
            ? (att, nextMetadata, expectedGeneration) =>
                onUpdateAttachmentMetadata?.(
                  record,
                  column.key,
                  att.id || att.assetId,
                  nextMetadata,
                  expectedGeneration,
                )
            : undefined
        }
        editMetadataDisabled={disabled}
        draftGeneration={record.generation}
      />
    </div>
  );
}
