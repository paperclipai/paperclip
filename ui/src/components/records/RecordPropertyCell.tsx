import { memo, useEffect, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  ExternalLink,
  FileText,
  Lock,
  Mail,
  Pencil,
  Plus,
  Search,
  X,
} from "lucide-react";
import type {
  CompanyRecord,
  RecordAttachmentMetadata,
  RecordColumn,
  RecordHydratedRelationItem,
} from "@paperclipai/shared";
import { recordsApi } from "@/api/records";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn, formatDate, formatDateTime } from "@/lib/utils";
import { RecordFilesCell } from "./RecordTableView";
import { RecordOptionBadge } from "./RecordPrimitives";
import {
  formatRecordNumber,
  getRecordRelationItems,
  getRecordScalarValue,
  resolveIndexedOption,
  safeExternalHref,
  type IndexedRecordOption,
} from "./record-utils";

interface RecordRelationPickerProps {
  companyId: string;
  column: RecordColumn;
  items: readonly RecordHydratedRelationItem[];
  variant?: "detail" | "table";
  wrapContent?: boolean;
  recordTitle?: string;
  disabled?: boolean;
  onLink: (columnKey: string, targetRecordId: string) => void;
  onUnlink: (columnKey: string, targetRecordId: string) => void;
}

export function RecordRelationPicker({
  companyId,
  column,
  items,
  variant = "detail",
  wrapContent = true,
  recordTitle,
  disabled = false,
  onLink,
  onUnlink,
}: RecordRelationPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const targetDbRef =
    column.relationTargetDatabaseId ?? column.relationTargetDatabasePath ?? "";
  const cardinality = column.config?.cardinality ?? "many";
  const linkedIds = new Set(items.map((item) => item.id));

  const targetRecordsQuery = useQuery({
    queryKey: queryKeys.records.query(companyId, targetDbRef, {
      q: search.trim(),
      picker: true,
    }),
    queryFn: () =>
      recordsApi.listRecords(companyId, targetDbRef, {
        q: search.trim() || undefined,
        limit: 25,
      }),
    enabled: Boolean(open && companyId && targetDbRef),
  });

  const candidates: CompanyRecord[] = (targetRecordsQuery.data?.records ?? []).filter(
    (rec) => !linkedIds.has(rec.id),
  );

  const canAddMore = cardinality === "many" || items.length === 0;
  const isTable = variant === "table";
  const shown = isTable && !wrapContent ? items.slice(0, 2) : items;
  const overflow = items.length - shown.length;
  const triggerAriaLabel =
    isTable && recordTitle
      ? `Link record to ${column.name} for ${recordTitle}`
      : `Link record to ${column.name}`;

  return (
    <div
      className={cn(
        "flex min-h-7 items-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5",
        isTable
          ? cn(
              "w-full transition-colors",
              wrapContent ? "flex-wrap" : "flex-nowrap overflow-hidden whitespace-nowrap",
              !disabled && items.length === 0 && "hover:bg-muted/50",
            )
          : "flex-wrap",
      )}
    >
      {shown.map((item) => (
        <span
          key={item.id}
          className={cn(
            "group/rel inline-flex items-center gap-1 rounded px-1 py-0.5 text-xs transition-colors hover:bg-muted/60",
            isTable ? "max-w-48 min-w-0" : "max-w-full",
          )}
        >
          {item.redacted ? (
            <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
              <Lock className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">Private record</span>
            </span>
          ) : (
            <Link
              to={`/databases/item/${item.id}`}
              className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground"
            >
              <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{item.title}</span>
            </Link>
          )}
          {!disabled && !item.redacted ? (
            <button
              type="button"
              aria-label={`Unlink ${item.title} from ${column.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onUnlink(column.key, item.id);
              }}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity group-hover/rel:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 hover:bg-accent hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          ) : null}
        </span>
      ))}

      {overflow > 0 ? (
        <span className="shrink-0 font-mono text-xs text-muted-foreground">
          +{overflow}
        </span>
      ) : null}

      {!disabled && canAddMore && targetDbRef ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            {items.length === 0 ? (
              isTable ? (
                <button
                  type="button"
                  aria-label={triggerAriaLabel}
                  className={cn(
                    "flex min-h-5 w-full items-center gap-1 text-left text-xs text-muted-foreground transition-opacity group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
                    open ? "opacity-100" : "opacity-0",
                  )}
                >
                  <Plus className="size-3 shrink-0" />
                  <span>Link</span>
                </button>
              ) : (
                <button
                  type="button"
                  aria-label={triggerAriaLabel}
                  className="flex min-h-6 flex-1 items-center rounded px-0.5 text-left text-xs text-muted-foreground/50 transition-colors hover:text-muted-foreground"
                >
                  Empty
                </button>
              )
            ) : (
              <button
                type="button"
                aria-label={triggerAriaLabel}
                className={cn(
                  "inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground",
                  isTable &&
                    cn(
                      "transition-opacity group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
                      open ? "opacity-100" : "opacity-0",
                    ),
                )}
              >
                <Plus className="size-3.5" />
              </button>
            )}
          </PopoverTrigger>
          <PopoverContent
            align="start"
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
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search…"
                aria-label={`Search records for ${column.name}`}
                className="h-7 pl-7 text-base md:text-xs"
                autoFocus
              />
            </div>

            <div className="max-h-48 space-y-0.5 overflow-y-auto">
              {targetRecordsQuery.isLoading ? (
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
                        setOpen(false);
                      }
                    }}
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                  >
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{candidate.title}</span>
                  </button>
                ))
              )}
            </div>
          </PopoverContent>
        </Popover>
      ) : items.length === 0 && !isTable ? (
        <span className="text-xs text-muted-foreground/50">Empty</span>
      ) : null}
    </div>
  );
}

export interface RecordPropertyCellProps {
  record: CompanyRecord;
  column: RecordColumn;
  companyId?: string;
  wrapContent?: boolean;
  alignNumbersStart?: boolean;
  showEmptyPlaceholder?: boolean;
  columnOptions?: Map<string, IndexedRecordOption>;
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  disabled?: boolean;
  uploading?: boolean;
  filesVariant?: "table" | "detail";
  onCommit: (record: CompanyRecord, columnKey: string, nextValue: unknown) => void;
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
}

function formatDateValueForInput(raw: unknown, includeTime: boolean): string {
  if (raw == null || raw === "") return "";
  const str = String(raw).trim();
  if (!str) return "";
  if (!includeTime) {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(str);
    if (match) return match[1]!;
    const parsed = new Date(str);
    if (Number.isNaN(parsed.getTime())) return str;
    const yyyy = parsed.getUTCFullYear();
    const mm = String(parsed.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(parsed.getUTCDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(str)) {
    return str;
  }
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) return str;
  const yyyy = parsed.getFullYear();
  const mm = String(parsed.getMonth() + 1).padStart(2, "0");
  const dd = String(parsed.getDate()).padStart(2, "0");
  const hh = String(parsed.getHours()).padStart(2, "0");
  const min = String(parsed.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
}

export const RecordPropertyCell = memo(function RecordPropertyCell({
  record,
  column,
  companyId,
  wrapContent = false,
  alignNumbersStart = false,
  showEmptyPlaceholder = false,
  columnOptions,
  userLabels,
  agentLabels,
  disabled = false,
  uploading = false,
  filesVariant = "table",
  onCommit,
  onLinkRelation,
  onUnlinkRelation,
  onUploadFiles,
  onRemoveAttachment,
  onUpdateAttachmentMetadata,
}: RecordPropertyCellProps) {
  const rawValue = getRecordScalarValue(record, column);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [popoverOpen, setPopoverOpen] = useState(false);

  useEffect(() => {
    if (!editing) return;
    if (column.kind === "json") {
      setDraft(rawValue != null ? JSON.stringify(rawValue, null, 2) : "");
    } else if (column.kind === "date") {
      setDraft(formatDateValueForInput(rawValue, Boolean(column.config?.includeTime)));
    } else if (rawValue == null) {
      setDraft("");
    } else {
      setDraft(String(rawValue));
    }
  }, [column.config?.includeTime, column.kind, editing, rawValue]);

  const emptyNode = showEmptyPlaceholder ? (
    <span className="text-xs text-muted-foreground/50">Empty</span>
  ) : null;

  if (column.kind === "boolean") {
    const checked = rawValue === true;
    return (
      <div className="flex min-h-7 items-center border border-transparent px-1.5">
        <Checkbox
          checked={checked}
          disabled={disabled}
          aria-label={`${column.name} for ${record.title}`}
          onCheckedChange={(next) => onCommit(record, column.key, next === true)}
        />
      </div>
    );
  }

  if (column.kind === "select" || column.kind === "status") {
    const selectedOpt = resolveIndexedOption(columnOptions, rawValue);
    const options = (column.config?.options ?? []) as IndexedRecordOption[];

    return (
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Edit ${column.name} for ${record.title}`}
            className={cn(
              "inline-flex min-h-7 max-w-full items-center rounded-md border border-transparent px-1.5 py-0.5 text-left transition-colors hover:bg-muted/50 disabled:opacity-50",
              showEmptyPlaceholder && "w-full",
            )}
          >
            {selectedOpt ? <RecordOptionBadge option={selectedOpt} /> : emptyNode}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className={cn(
            "w-48 max-h-(--sz-record-popover-max-h) max-w-(--sz-record-popover-max-w) space-y-0.5 overflow-y-auto p-1",
            ANALYTICS_WORK_CONTENT_CLASS,
          )}
        >
          {!column.required && selectedOpt ? (
            <button
              type="button"
              onClick={() => {
                onCommit(record, column.key, null);
                setPopoverOpen(false);
              }}
              className="flex w-full items-center rounded px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              Clear
            </button>
          ) : null}
          {options.map((opt) => {
            const isSelected = selectedOpt?.id === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  onCommit(record, column.key, opt.key);
                  setPopoverOpen(false);
                }}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent",
                  isSelected && "bg-accent/60",
                )}
              >
                <RecordOptionBadge option={opt} />
                {isSelected ? <Check className="size-3.5 text-foreground" /> : null}
              </button>
            );
          })}
        </PopoverContent>
      </Popover>
    );
  }

  if (column.kind === "multi_select") {
    const rawArray = Array.isArray(rawValue)
      ? rawValue.filter((v): v is string => typeof v === "string")
      : [];
    const selectedOptions = rawArray
      .map((item) => resolveIndexedOption(columnOptions, item))
      .filter((opt): opt is IndexedRecordOption => opt !== null);
    const selectedIds = new Set(selectedOptions.map((o) => o.id));
    const options = (column.config?.options ?? []) as IndexedRecordOption[];

    const toggleMultiOption = (opt: IndexedRecordOption) => {
      const nextKeys = selectedIds.has(opt.id)
        ? selectedOptions.filter((o) => o.id !== opt.id).map((o) => o.key)
        : [...selectedOptions.map((o) => o.key), opt.key];
      onCommit(record, column.key, nextKeys);
    };

    return (
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Edit ${column.name} for ${record.title}`}
            className={cn(
              "flex min-h-7 w-full items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 text-left transition-colors hover:bg-muted/50 disabled:opacity-50",
              wrapContent ? "flex-wrap" : "flex-nowrap overflow-hidden whitespace-nowrap",
            )}
          >
            {selectedOptions.length > 0
              ? selectedOptions.map((opt) => (
                  <RecordOptionBadge key={opt.id} option={opt} />
                ))
              : emptyNode}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className={cn(
            "w-52 max-h-(--sz-record-popover-max-h) max-w-(--sz-record-popover-max-w) space-y-0.5 overflow-y-auto p-1",
            ANALYTICS_WORK_CONTENT_CLASS,
          )}
        >
          {options.map((opt) => {
            const isSelected = selectedIds.has(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => toggleMultiOption(opt)}
                className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent"
              >
                <RecordOptionBadge option={opt} />
                {isSelected ? <Check className="size-3.5 text-foreground" /> : null}
              </button>
            );
          })}
        </PopoverContent>
      </Popover>
    );
  }

  if (column.kind === "files") {
    return (
      <RecordFilesCell
        record={record}
        column={column}
        variant={filesVariant}
        wrapContent={wrapContent}
        showEmptyPlaceholder={showEmptyPlaceholder}
        disabled={disabled}
        uploading={uploading}
        onUploadFiles={onUploadFiles}
        onRemoveAttachment={onRemoveAttachment}
        onUpdateAttachmentMetadata={onUpdateAttachmentMetadata}
      />
    );
  }

  if (column.kind === "relation") {
    const items = getRecordRelationItems(record, column);
    if (companyId && onLinkRelation && onUnlinkRelation) {
      return (
        <RecordRelationPicker
          companyId={companyId}
          column={column}
          items={items}
          variant="table"
          wrapContent={wrapContent}
          recordTitle={record.title}
          disabled={disabled}
          onLink={(colKey, targetId) => onLinkRelation(record, colKey, targetId)}
          onUnlink={(colKey, targetId) => onUnlinkRelation(record, colKey, targetId)}
        />
      );
    }
    if (items.length === 0) {
      return emptyNode;
    }
    const shown = wrapContent ? items : items.slice(0, 2);
    const overflow = items.length - shown.length;
    return (
      <div
        className={cn(
          "flex items-center gap-2",
          wrapContent ? "flex-wrap" : "flex-nowrap overflow-hidden whitespace-nowrap",
        )}
      >
        {shown.map((item) =>
          item.redacted ? (
            <span
              key={item.id}
              className="inline-flex max-w-48 items-center gap-1 truncate text-xs text-muted-foreground"
            >
              <Lock className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">Private record</span>
            </span>
          ) : (
            <Link
              key={item.id}
              to={`/databases/item/${item.id}`}
              className="inline-flex max-w-48 items-center gap-1 truncate text-xs font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground"
            >
              <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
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

  const commitInlineText = () => {
    setEditing(false);
    const trimmed = draft.trim();
    if (!trimmed) {
      if (rawValue != null && rawValue !== "" && !column.required) {
        onCommit(record, column.key, null);
      }
      return;
    }

    if (column.kind === "number") {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed === rawValue) return;
      onCommit(record, column.key, parsed);
      return;
    }

    if (column.kind === "json") {
      try {
        const parsed = JSON.parse(trimmed);
        onCommit(record, column.key, parsed);
      } catch {
        // Invalid JSON leaves cell unchanged.
      }
      return;
    }

    if ((column.kind === "user" || column.kind === "agent") && column.config?.multiple) {
      const list = trimmed
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      onCommit(record, column.key, list);
      return;
    }

    if (column.kind === "date") {
      if (column.config?.includeTime) {
        const parsed = new Date(trimmed);
        if (Number.isNaN(parsed.getTime())) return;
        const iso = parsed.toISOString();
        if (iso === String(rawValue ?? "")) return;
        onCommit(record, column.key, iso);
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return;
      const prevDate = formatDateValueForInput(rawValue, false);
      if (trimmed === prevDate) return;
      onCommit(record, column.key, trimmed);
      return;
    }

    if (trimmed === String(rawValue ?? "")) return;
    onCommit(record, column.key, trimmed);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setEditing(false);
    } else if (event.key === "Enter" && column.kind !== "json" && !column.config?.multiline) {
      event.preventDefault();
      commitInlineText();
    }
  };

  const rightAlignNumber = column.kind === "number" && !alignNumbersStart;

  if (editing) {
    if (column.kind === "json" || column.config?.multiline) {
      return (
        <Textarea
          aria-label={`Edit ${column.name} for ${record.title}`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitInlineText}
          onKeyDown={handleKeyDown}
          rows={1}
          autoFocus
          className={cn("min-h-7 px-1.5 py-0.5 text-base md:text-xs", column.kind === "json" && "font-mono")}
        />
      );
    }

    return (
      <Input
        aria-label={`Edit ${column.name} for ${record.title}`}
        type={
          column.kind === "number"
            ? "number"
            : column.kind === "date"
              ? column.config?.includeTime
                ? "datetime-local"
                : "date"
              : "text"
        }
        step={column.kind === "number" ? "any" : undefined}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commitInlineText}
        onKeyDown={handleKeyDown}
        autoFocus
        className={cn(
          "h-7 px-1.5 py-0.5 text-base md:text-xs",
          (column.kind === "number" || column.kind === "date") && "font-mono",
          rightAlignNumber && "text-right",
        )}
      />
    );
  }

  if (column.kind === "url") {
    const href = typeof rawValue === "string" ? safeExternalHref(rawValue) : null;
    if (href) {
      return (
        <div className="group/cell flex h-7 items-center gap-1 overflow-hidden rounded-md border border-transparent px-1.5 py-0.5">
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-w-0 max-w-full items-center gap-1 truncate text-xs text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground"
          >
            <span className="truncate">{rawValue as string}</span>
            <ExternalLink className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          </a>
          {!disabled ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`Edit ${column.name} for ${record.title}`}
              onClick={() => setEditing(true)}
              className="size-5 shrink-0 opacity-0 group-hover/cell:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
            >
              <Pencil className="size-3" />
            </Button>
          ) : null}
        </div>
      );
    }
  }

  if (column.kind === "email" && typeof rawValue === "string" && rawValue.trim()) {
    return (
      <div className="group/cell flex h-7 items-center gap-1 overflow-hidden rounded-md border border-transparent px-1.5 py-0.5">
        <a
          href={`mailto:${rawValue.trim()}`}
          className="inline-flex min-w-0 max-w-full items-center gap-1 truncate text-xs text-foreground underline decoration-border underline-offset-4"
        >
          <Mail className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">{rawValue}</span>
        </a>
        {!disabled ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={`Edit ${column.name} for ${record.title}`}
            onClick={() => setEditing(true)}
            className="size-5 shrink-0 opacity-0 group-hover/cell:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          >
            <Pencil className="size-3" />
          </Button>
        ) : null}
      </div>
    );
  }

  let displayNode: React.ReactNode = null;

  if (column.kind === "number" && typeof rawValue === "number") {
    displayNode = (
      <span className="font-mono text-xs text-foreground">
        {formatRecordNumber(rawValue, column.config)}
      </span>
    );
  } else if (column.kind === "date" && typeof rawValue === "string" && rawValue) {
    const parsed = new Date(rawValue);
    const formatted = Number.isNaN(parsed.getTime())
      ? rawValue
      : column.config?.includeTime
        ? formatDateTime(parsed)
        : formatDate(rawValue);
    displayNode = <span className="text-xs text-foreground">{formatted}</span>;
  } else if (column.kind === "user" || column.kind === "agent") {
    const labelMap = column.kind === "user" ? userLabels : agentLabels;
    const ids = Array.isArray(rawValue)
      ? rawValue.filter((v): v is string => typeof v === "string")
      : typeof rawValue === "string" && rawValue
        ? [rawValue]
        : [];
    if (ids.length > 0) {
      const names = ids.map((id) => labelMap?.get(id) ?? id).join(", ");
      displayNode = (
        <span className={cn("text-xs text-foreground", !wrapContent && "truncate")}>
          {names}
        </span>
      );
    }
  } else if (column.kind === "json" && rawValue != null) {
    displayNode = (
      <span className="truncate font-mono text-xs text-muted-foreground">
        {JSON.stringify(rawValue)}
      </span>
    );
  } else if (typeof rawValue === "string" && rawValue.length > 0) {
    displayNode = (
      <span
        className={cn(
          "text-xs text-foreground",
          wrapContent ? "whitespace-normal" : "truncate",
        )}
      >
        {rawValue}
      </span>
    );
  }

  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={`Edit ${column.name} for ${record.title}`}
      onClick={() => setEditing(true)}
      className={cn(
        "flex min-h-7 w-full items-center overflow-hidden rounded-md border border-transparent px-1.5 py-0.5 text-left transition-colors hover:bg-muted/50 disabled:opacity-50",
        rightAlignNumber && "justify-end text-right",
      )}
    >
      {displayNode ?? emptyNode}
    </button>
  );
});
