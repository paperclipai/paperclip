import { memo, useMemo } from "react";
import {
  ArrowDown,
  ArrowUp,
  EyeOff,
  FileText,
  MoreHorizontal,
  PanelRightOpen,
} from "lucide-react";
import type {
  CompanyRecord,
  RecordColumn,
  RecordSortClause,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { RecordColumnIcon, RecordHorizontalScrollArea } from "./RecordPrimitives";
import { RecordPropertyCell } from "./RecordPropertyCell";
import {
  buildColumnOptionsIndex,
  type ColumnOptionsMap,
} from "./record-utils";

export interface RecordTableViewProps {
  records: readonly CompanyRecord[];
  columns: readonly RecordColumn[];
  companyId?: string;
  primaryTitleLabel?: string;
  wrapContent?: boolean;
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
          "max-w-80 min-w-56 border-r border-border/50 px-2.5 py-1.5 align-middle last:border-r-0",
          !wrapContent && "h-9 whitespace-nowrap",
        )}
      >
        <div className="flex items-center justify-between gap-2">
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
            className="h-6 shrink-0 gap-1 px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:text-foreground"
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
            "max-w-64 min-w-36 border-r border-border/50 px-2.5 py-1 align-middle last:border-r-0",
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
          />
        </td>
      ))}
    </tr>
  );
});

export function RecordTableView({
  records,
  columns,
  companyId,
  primaryTitleLabel = "Name",
  wrapContent = false,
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

  const primarySort = sorts[0] ?? null;

  const ariaSortFor = (field: string): "ascending" | "descending" | "none" => {
    if (!primarySort || primarySort.field !== field) return "none";
    return primarySort.direction === "asc" ? "ascending" : "descending";
  };

  const totalColSpan = activeColumns.length + 1;

  return (
    <RecordHorizontalScrollArea>
      <table className="w-full border-collapse border-t border-b border-border text-left text-sm">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th
              aria-sort={ariaSortFor("title")}
              className="max-w-80 min-w-56 border-r border-border/50 px-2.5 py-2 font-normal last:border-r-0"
            >
              {onSortColumn ? (
                <button
                  type="button"
                  onClick={() => onSortColumn("title")}
                  className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
                >
                  <RecordColumnIcon kind="title" />
                  <span className="capitalize">{primaryTitleLabel}</span>
                  {primarySort?.field === "title" ? (
                    primarySort.direction === "asc" ? (
                      <ArrowUp className="size-3" />
                    ) : (
                      <ArrowDown className="size-3" />
                    )
                  ) : null}
                </button>
              ) : (
                <span className="inline-flex items-center gap-1.5">
                  <RecordColumnIcon kind="title" />
                  <span className="capitalize">{primaryTitleLabel}</span>
                </span>
              )}
            </th>

            {activeColumns.map((col) => {
              const sortable =
                col.kind !== "relation" && col.kind !== "json" && col.kind !== "files";
              const isSorted =
                primarySort?.field === col.key || primarySort?.field === col.id;
              const hasMenu = Boolean(onHideColumn || (sortable && onSortColumn));

              return (
                <th
                  key={col.id}
                  aria-sort={sortable ? ariaSortFor(col.key) : undefined}
                  className="group/th max-w-64 min-w-36 border-r border-border/50 px-2.5 py-2 font-normal last:border-r-0"
                >
                  <div className="flex items-center justify-between gap-1">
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
                            className="shrink-0 opacity-0 transition-opacity group-hover/th:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                          >
                            <MoreHorizontal className="size-3.5" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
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
                </th>
              );
            })}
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
    </RecordHorizontalScrollArea>
  );
}
