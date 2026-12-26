import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  AlignLeft,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  Bot,
  Braces,
  Calendar,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  CircleChevronDown,
  CircleDashed,
  Clock,
  Database,
  Folder,
  FolderOpen,
  Hash,
  Link2,
  List,
  ListFilter,
  Mail,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Search,
  Type,
  Users,
  X,
} from "lucide-react";
import {
  isRecordIdFilterField,
  type RecordColumn,
  type RecordColumnKind,
  type RecordDatabaseFolderNode,
  type RecordFilterClause,
  type RecordFilterOperator,
  type RecordSortClause,
} from "@paperclipai/shared";
import type { Breadcrumb } from "@/context/BreadcrumbContext";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { selectTriggerClassName } from "@/components/ui/select";
import { Link } from "@/lib/router";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import {
  isRecordUuidLike,
  recordOptionChipStyle,
  type IndexedRecordOption,
} from "./record-utils";

export function RecordColumnIcon({
  kind,
  className,
}: {
  kind: RecordColumnKind | "title";
  className?: string;
}) {
  const cls = cn("size-3.5 shrink-0 text-muted-foreground", className);
  switch (kind) {
    case "title":
      return <Type className={cls} aria-hidden="true" />;
    case "text":
      return <AlignLeft className={cls} aria-hidden="true" />;
    case "number":
      return <Hash className={cls} aria-hidden="true" />;
    case "boolean":
      return <CheckSquare className={cls} aria-hidden="true" />;
    case "select":
      return <CircleChevronDown className={cls} aria-hidden="true" />;
    case "multi_select":
      return <List className={cls} aria-hidden="true" />;
    case "status":
      return <CircleDashed className={cls} aria-hidden="true" />;
    case "date":
      return <Calendar className={cls} aria-hidden="true" />;
    case "url":
      return <Link2 className={cls} aria-hidden="true" />;
    case "email":
      return <Mail className={cls} aria-hidden="true" />;
    case "user":
      return <Users className={cls} aria-hidden="true" />;
    case "agent":
      return <Bot className={cls} aria-hidden="true" />;
    case "relation":
      return <ArrowUpRight className={cls} aria-hidden="true" />;
    case "files":
      return <Paperclip className={cls} aria-hidden="true" />;
    case "json":
      return <Braces className={cls} aria-hidden="true" />;
  }
}

export function RecordOptionBadge({
  option,
  className,
}: {
  option: IndexedRecordOption;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "status-chip inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium leading-none whitespace-nowrap shrink-0",
        option.group === "cancelled" && "line-through",
        className,
      )}
      style={recordOptionChipStyle(option)}
    >
      {option.label}
    </span>
  );
}

/**
 * Shared dialog/form footer obeying `DESIGN.md` ("Form and wizard footers"):
 * subdued Cancel/Back action on the left, primary action on the right in one
 * shared vertically-centered row.
 */
export function RecordDialogFooter({
  cancelLabel = "Cancel",
  onCancel,
  submitLabel,
  onSubmit,
  submitType = "submit",
  disabled = false,
  pending = false,
  pendingLabel,
  destructive = false,
}: {
  cancelLabel?: string;
  onCancel: () => void;
  submitLabel: string;
  onSubmit?: () => void;
  submitType?: "submit" | "button";
  disabled?: boolean;
  pending?: boolean;
  pendingLabel?: string;
  destructive?: boolean;
}) {
  return (
    <DialogFooter className="flex-row items-center justify-between gap-3 border-t border-border pt-4 sm:flex-row sm:justify-between">
      <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
        {cancelLabel}
      </Button>
      <Button
        type={submitType}
        variant={destructive ? "destructive" : "default"}
        onClick={onSubmit}
        disabled={disabled || pending}
      >
        {pending ? (pendingLabel ?? submitLabel) : submitLabel}
      </Button>
    </DialogFooter>
  );
}

export function RecordBreadcrumbsNav({
  crumbs,
  trailing,
}: {
  crumbs: readonly Breadcrumb[];
  trailing?: ReactNode;
}) {
  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-2", ANALYTICS_WORK_CONTENT_CLASS)}>
      <nav aria-label="Database breadcrumb" className="flex flex-wrap items-center gap-1.5 text-sm">
        {crumbs.map((crumb, idx) => {
          const isLast = idx === crumbs.length - 1;
          const isFolderSegment = idx > 0 && crumb.href?.startsWith("/records/") && !isLast;
          return (
            <span key={`${crumb.label}-${idx}`} className="inline-flex items-center gap-1.5">
              {idx > 0 ? (
                <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
              ) : null}
              {crumb.href && !isLast ? (
                <Link
                  to={crumb.href}
                  className={cn(
                    "text-muted-foreground transition-colors hover:text-foreground",
                    isFolderSegment && "font-mono text-xs",
                  )}
                >
                  {crumb.label}
                </Link>
              ) : (
                <span
                  className={cn(
                    "font-medium text-foreground",
                    idx > 0 && !crumb.href && crumb.label === crumb.label.toLowerCase() && crumb.label.includes("-") && "font-mono",
                  )}
                >
                  {crumb.label}
                </span>
              )}
            </span>
          );
        })}
      </nav>
      {trailing ? <div className="flex items-center gap-2">{trailing}</div> : null}
    </div>
  );
}

/**
 * Horizontal scroll container that keeps the scrollbar completely hidden at rest
 * and on hover, revealing the thumb only while actively scrolling horizontally.
 */
export function RecordHorizontalScrollArea({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const lastScrollLeftRef = useRef(0);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleScroll = () => {
    const el = ref.current;
    if (!el) return;
    if (el.scrollLeft === lastScrollLeftRef.current) return;
    lastScrollLeftRef.current = el.scrollLeft;
    if (el.scrollWidth <= el.clientWidth) return;

    el.dataset.scrollActive = "true";
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      if (ref.current) {
        delete ref.current.dataset.scrollActive;
      }
      timerRef.current = null;
    }, 600);
  };

  return (
    <div
      ref={ref}
      onScroll={handleScroll}
      className={cn("scrollbar-while-scrolling overflow-x-auto overscroll-x-contain", className)}
    >
      {children}
    </div>
  );
}

const DEPTH_PADDING: Record<number, string> = {
  1: "pl-2",
  2: "pl-5",
  3: "pl-8",
  4: "pl-10",
};

interface RecordFolderTreeRailProps {
  folders: readonly RecordDatabaseFolderNode[];
  activeFolderPrefix: string | null;
  onSelectFolder?: (folderPrefix: string | null) => void;
  onRenameFolder?: (folderPrefix: string) => void;
}

export function RecordFolderTreeRail({
  folders,
  activeFolderPrefix,
  onSelectFolder,
  onRenameFolder,
}: RecordFolderTreeRailProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const root of folders) {
      initial.add(root.path);
    }
    if (activeFolderPrefix) {
      const parts = activeFolderPrefix.split("/");
      for (let i = 0; i < parts.length; i += 1) {
        initial.add(parts.slice(0, i + 1).join("/"));
      }
    }
    return initial;
  });

  useEffect(() => {
    if (!activeFolderPrefix) return;
    setExpanded((prev) => {
      const parts = activeFolderPrefix.split("/");
      let changed = false;
      const next = new Set(prev);
      for (let i = 0; i < parts.length; i += 1) {
        const prefix = parts.slice(0, i + 1).join("/");
        if (!next.has(prefix)) {
          next.add(prefix);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeFolderPrefix]);

  const toggleExpanded = (folderPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) next.delete(folderPath);
      else next.add(folderPath);
      return next;
    });
  };

  const renderFolderNode = (node: RecordDatabaseFolderNode) => {
    const isActive = activeFolderPrefix?.toLowerCase() === node.path.toLowerCase();
    const hasChildren = node.children.length > 0;
    const isOpen = expanded.has(node.path);
    const padClass = DEPTH_PADDING[node.depth] ?? "pl-8";

    return (
      <li key={node.path} className="space-y-0.5">
        <div
          className={cn(
            "group flex h-8 items-center justify-between gap-1 rounded-md pr-1.5 text-sm transition-colors",
            padClass,
            isActive
              ? "bg-accent font-medium text-accent-foreground"
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {hasChildren ? (
              <button
                type="button"
                aria-label={isOpen ? `Collapse folder ${node.name}` : `Expand folder ${node.name}`}
                onClick={() => toggleExpanded(node.path)}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {isOpen ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
              </button>
            ) : (
              <span className="inline-block size-5 shrink-0" aria-hidden="true" />
            )}

            <Link
              to={`/records/${node.path}`}
              onClick={() => onSelectFolder?.(node.path)}
              className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5"
            >
              {isActive || isOpen ? (
                <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              ) : (
                <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
              <span className="truncate font-mono text-xs">{node.name}</span>
            </Link>
          </div>

          {onRenameFolder ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Actions for folder ${node.path}`}
                  className="shrink-0 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                >
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={ANALYTICS_WORK_CONTENT_CLASS}>
                <DropdownMenuItem onClick={() => onRenameFolder(node.path)}>
                  <Pencil className="size-3.5" />
                  Rename
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>

        {hasChildren && isOpen ? (
          <ul className="space-y-0.5">{node.children.map(renderFolderNode)}</ul>
        ) : null}
      </li>
    );
  };

  const isAllActive = !activeFolderPrefix;

  return (
    <aside
      aria-label="Database folders"
      className={cn("w-full shrink-0 md:w-(--sz-folder-rail)", ANALYTICS_WORK_CONTENT_CLASS)}
    >
      <ul className="space-y-0.5">
        <li>
          <Link
            to="/records"
            onClick={() => onSelectFolder?.(null)}
            className={cn(
              "flex h-9 items-center gap-2 rounded-md px-2.5 text-sm transition-colors",
              isAllActive
                ? "bg-accent font-medium text-accent-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <Database className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">All databases</span>
          </Link>
        </li>
        {folders.map(renderFolderNode)}
      </ul>
    </aside>
  );
}

const FILTER_OPERATOR_LABELS: Record<RecordFilterOperator, string> = {
  eq: "equals",
  neq: "not equals",
  contains: "contains",
  not_contains: "does not contain",
  in: "in list",
  not_in: "not in list",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  is_empty: "is empty",
  is_not_empty: "is not empty",
};

const INTERACTIVE_OPERATORS: RecordFilterOperator[] = [
  "eq",
  "neq",
  "contains",
  "gt",
  "gte",
  "lt",
  "lte",
  "is_empty",
  "is_not_empty",
];

export interface RecordFilterSortToolbarProps {
  columns: readonly RecordColumn[];
  search: string;
  onSearchChange: (value: string) => void;
  filters: readonly RecordFilterClause[];
  onFiltersChange: (next: RecordFilterClause[]) => void;
  sorts: readonly RecordSortClause[];
  onSortsChange: (next: RecordSortClause[]) => void;
  filterOpen?: boolean;
  onFilterOpenChange?: (open: boolean) => void;
  sortOpen?: boolean;
  onSortOpenChange?: (open: boolean) => void;
}

interface InlinePopoverSelectOption {
  value: string;
  label: string;
}

/**
 * In-flow expandable option picker for use inside Radix PopoverContent.
 * Avoids native <select> (whose iOS Safari picker dismisses the parent Popover)
 * and avoids portaled nested popovers (which trigger outside-interaction dismissal).
 */
function InlinePopoverSelect({
  id,
  ariaLabel,
  value,
  options,
  open,
  onOpenChange,
  onChange,
}: {
  id: string;
  ariaLabel: string;
  value: string;
  options: readonly InlinePopoverSelectOption[];
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onChange: (nextValue: string) => void;
}) {
  const selected = options.find((opt) => opt.value === value) ?? options[0];

  return (
    <div className="space-y-1">
      <button
        id={id}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            onOpenChange(true);
          } else if (e.key === "Escape" && open) {
            e.preventDefault();
            e.stopPropagation();
            onOpenChange(false);
          }
        }}
        className={cn(
          selectTriggerClassName,
          "h-9 w-full min-w-0 px-2.5 py-1 text-base md:h-8 md:text-xs",
        )}
      >
        <span className="min-w-0 truncate text-left">{selected?.label ?? value}</span>
        <ChevronDown
          className={cn("size-3.5 shrink-0 opacity-60 transition-transform", open && "rotate-180")}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <div
          role="listbox"
          aria-label={ariaLabel}
          className="max-h-44 space-y-0.5 overflow-y-auto rounded-md border border-border bg-background p-1"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onOpenChange(false);
            }
          }}
        >
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => {
                  onChange(opt.value);
                  onOpenChange(false);
                }}
                className={cn(
                  "flex min-h-8 w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs transition-colors hover:bg-accent sm:min-h-7",
                  isSelected ? "bg-accent/60 font-medium text-foreground" : "text-foreground",
                )}
              >
                <span className="min-w-0 truncate">{opt.label}</span>
                {isSelected ? <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function RecordViewToolbarActions({
  columns,
  search,
  onSearchChange,
  filters,
  onFiltersChange,
  sorts,
  onSortsChange,
  filterOpen: controlledFilterOpen,
  onFilterOpenChange,
  sortOpen: controlledSortOpen,
  onSortOpenChange,
}: RecordFilterSortToolbarProps) {
  const [uncontrolledFilterOpen, setUncontrolledFilterOpen] = useState(false);
  const [uncontrolledSortOpen, setUncontrolledSortOpen] = useState(false);
  const [searchExpanded, setSearchExpanded] = useState(Boolean(search));
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const filterOpen = controlledFilterOpen ?? uncontrolledFilterOpen;
  const setFilterOpen = onFilterOpenChange ?? setUncontrolledFilterOpen;
  const sortOpen = controlledSortOpen ?? uncontrolledSortOpen;
  const setSortOpen = onSortOpenChange ?? setUncontrolledSortOpen;

  const [draftField, setDraftField] = useState("title");
  const [draftOperator, setDraftOperator] = useState<RecordFilterOperator>("contains");
  const [draftValue, setDraftValue] = useState("");
  const [openFilterPicker, setOpenFilterPicker] = useState<"field" | "op" | "val" | null>(null);

  useEffect(() => {
    if (search) setSearchExpanded(true);
  }, [search]);

  useEffect(() => {
    if (!filterOpen) setOpenFilterPicker(null);
  }, [filterOpen]);

  const activeSort = sorts[0] ?? { field: "position", direction: "asc" as const };
  const hasCustomSort =
    activeSort.field !== "position" || activeSort.direction !== "asc";
  const selectedColumn = columns.find((c) => c.key === draftField || c.id === draftField);
  const isUnary = draftOperator === "is_empty" || draftOperator === "is_not_empty";

  const sortableColumns = columns.filter(
    (c) => c.kind !== "relation" && c.kind !== "json" && c.kind !== "files",
  );

  const isDateLikeSortField = (() => {
    const field = activeSort.field;
    if (field === "updatedAt" || field === "createdAt") return true;
    const col = sortableColumns.find((c) => c.key === field || c.id === field);
    return col?.kind === "date";
  })();

  const filterFieldOptions: InlinePopoverSelectOption[] = [
    { value: "title", label: "Title" },
    { value: "hasLinkedTasks", label: "Has linked tasks" },
    ...columns.map((col) => ({ value: col.key, label: col.name })),
  ];

  const filterOperatorOptions: InlinePopoverSelectOption[] = INTERACTIVE_OPERATORS.map((op) => ({
    value: op,
    label: FILTER_OPERATOR_LABELS[op],
  }));

  const handleSelectFilterField = (next: string) => {
    setDraftField(next);
    const col = columns.find((c) => c.key === next);
    if (next === "hasLinkedTasks" || col?.kind === "boolean") {
      setDraftOperator("eq");
      setDraftValue("true");
    } else if (col?.kind === "select" || col?.kind === "status") {
      setDraftOperator("eq");
      setDraftValue(col.config?.options?.[0]?.key ?? "");
    } else if (col?.kind === "files") {
      setDraftOperator("is_not_empty");
      setDraftValue("");
    } else {
      setDraftOperator("contains");
      setDraftValue("");
    }
  };

  const handleSelectSortField = (field: string, defaultDirection: "asc" | "desc") => {
    const isSameField =
      activeSort.field === field ||
      sortableColumns.some(
        (col) =>
          (col.key === field || col.id === field) &&
          (activeSort.field === col.key || activeSort.field === col.id),
      );
    if (isSameField) {
      if (field === "position") return;
      onSortsChange([
        { field, direction: activeSort.direction === "asc" ? "desc" : "asc" },
      ]);
      return;
    }
    onSortsChange([{ field, direction: defaultDirection }]);
  };

  const handleAddFilter = (event: FormEvent) => {
    event.preventDefault();
    if (!isUnary && !draftValue.trim() && draftField !== "hasLinkedTasks") return;

    let coercedValue: unknown = draftValue.trim();
    if (isUnary) {
      coercedValue = undefined;
    } else if (draftField === "hasLinkedTasks") {
      coercedValue = draftValue !== "false";
    } else if (selectedColumn?.kind === "number") {
      const num = Number(draftValue);
      if (!Number.isFinite(num)) return;
      coercedValue = num;
    } else if (selectedColumn?.kind === "boolean") {
      coercedValue = draftValue === "true";
    }

    const nextClause: RecordFilterClause = isUnary
      ? { field: draftField, operator: draftOperator }
      : { field: draftField, operator: draftOperator, value: coercedValue };

    onFiltersChange([...filters, nextClause]);
    setDraftValue("");
    setFilterOpen(false);
  };

  return (
    <div className="flex items-center gap-1">
      <Popover open={filterOpen} onOpenChange={setFilterOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Filter records"
            title="Filter"
            className={cn(
              "text-muted-foreground hover:text-foreground",
              (filterOpen || filters.length > 0) && "text-primary",
            )}
          >
            <ListFilter className="size-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className={cn(
            "w-72 max-h-(--sz-record-popover-max-h) max-w-(--sz-record-popover-max-w) space-y-3 overflow-y-auto p-3",
            ANALYTICS_WORK_CONTENT_CLASS,
          )}
        >
          <form onSubmit={handleAddFilter} className="space-y-2.5">
            <div className="space-y-1">
              <Label htmlFor="record-filter-field" className="text-xs">
                Property
              </Label>
              <InlinePopoverSelect
                id="record-filter-field"
                ariaLabel="Filter property"
                value={draftField}
                options={filterFieldOptions}
                open={openFilterPicker === "field"}
                onOpenChange={(next) => setOpenFilterPicker(next ? "field" : null)}
                onChange={handleSelectFilterField}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="record-filter-op" className="text-xs">
                Condition
              </Label>
              <InlinePopoverSelect
                id="record-filter-op"
                ariaLabel="Filter condition"
                value={draftOperator}
                options={filterOperatorOptions}
                open={openFilterPicker === "op"}
                onOpenChange={(next) => setOpenFilterPicker(next ? "op" : null)}
                onChange={(next) => setDraftOperator(next as RecordFilterOperator)}
              />
            </div>

            {!isUnary ? (
              <div className="space-y-1">
                <Label htmlFor="record-filter-val" className="text-xs">
                  Value
                </Label>
                {draftField === "hasLinkedTasks" || selectedColumn?.kind === "boolean" ? (
                  <InlinePopoverSelect
                    id="record-filter-val"
                    ariaLabel="Filter value"
                    value={draftValue || "true"}
                    options={[
                      { value: "true", label: "True" },
                      { value: "false", label: "False" },
                    ]}
                    open={openFilterPicker === "val"}
                    onOpenChange={(next) => setOpenFilterPicker(next ? "val" : null)}
                    onChange={setDraftValue}
                  />
                ) : selectedColumn?.kind === "select" || selectedColumn?.kind === "status" ? (
                  <InlinePopoverSelect
                    id="record-filter-val"
                    ariaLabel="Filter value"
                    value={draftValue}
                    options={(selectedColumn.config?.options ?? []).map((opt) => ({
                      value: opt.key,
                      label: opt.label,
                    }))}
                    open={openFilterPicker === "val"}
                    onOpenChange={(next) => setOpenFilterPicker(next ? "val" : null)}
                    onChange={setDraftValue}
                  />
                ) : (
                  <Input
                    id="record-filter-val"
                    type={selectedColumn?.kind === "number" ? "number" : "text"}
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    placeholder="Value…"
                    className="h-9 text-base md:h-8 md:text-xs"
                  />
                )}
              </div>
            ) : null}

            <div className="flex items-center justify-between pt-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setFilterOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" size="xs">
                Add filter
              </Button>
            </div>
          </form>
        </PopoverContent>
      </Popover>

      <Popover open={sortOpen} onOpenChange={setSortOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Sort records"
            title="Sort"
            className={cn(
              "text-muted-foreground hover:text-foreground",
              (sortOpen || hasCustomSort) && "text-primary",
            )}
          >
            <ArrowUpDown className="size-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className={cn(
            "w-64 max-h-(--sz-record-popover-max-h) max-w-(--sz-record-popover-max-w) space-y-2 overflow-y-auto p-2.5",
            ANALYTICS_WORK_CONTENT_CLASS,
          )}
        >
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-xs font-medium text-foreground">Sort by</span>
            <div className="inline-flex items-center rounded-md border border-border p-0.5">
              <button
                type="button"
                aria-label="Sort descending"
                aria-pressed={activeSort.direction === "desc"}
                onClick={() =>
                  onSortsChange([{ field: activeSort.field, direction: "desc" }])
                }
                className={cn(
                  "inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs transition-colors",
                  activeSort.direction === "desc"
                    ? "bg-selected font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <ArrowDown className="size-3" aria-hidden="true" />
                <span>{isDateLikeSortField ? "Newest" : "Desc"}</span>
              </button>
              <button
                type="button"
                aria-label="Sort ascending"
                aria-pressed={activeSort.direction === "asc"}
                onClick={() =>
                  onSortsChange([{ field: activeSort.field, direction: "asc" }])
                }
                className={cn(
                  "inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs transition-colors",
                  activeSort.direction === "asc"
                    ? "bg-selected font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <ArrowUp className="size-3" aria-hidden="true" />
                <span>{isDateLikeSortField ? "Oldest" : "Asc"}</span>
              </button>
            </div>
          </div>

          <div
            role="listbox"
            aria-label="Sort records by"
            className="space-y-0.5"
          >
            {[
              {
                value: "position",
                label: "Manual order",
                defaultDirection: "asc" as const,
                icon: <ArrowUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />,
              },
              {
                value: "updatedAt",
                label: "Recently updated",
                defaultDirection: "desc" as const,
                icon: <Clock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />,
              },
              {
                value: "createdAt",
                label: "Recently created",
                defaultDirection: "desc" as const,
                icon: <Calendar className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />,
              },
              {
                value: "title",
                label: "Title",
                defaultDirection: "asc" as const,
                icon: <RecordColumnIcon kind="title" />,
              },
            ].map((opt) => {
              const isSelected = activeSort.field === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => handleSelectSortField(opt.value, opt.defaultDirection)}
                  className={cn(
                    "flex min-h-9 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent sm:min-h-7",
                    isSelected ? "bg-selected font-medium text-foreground" : "text-foreground",
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    {opt.icon}
                    <span className="truncate">{opt.label}</span>
                  </span>
                  {isSelected ? (
                    <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}

            {sortableColumns.length > 0 ? (
              <div className="my-1 border-t border-border" />
            ) : null}

            {sortableColumns.map((col) => {
              const isSelected =
                activeSort.field === col.key || activeSort.field === col.id;
              const defaultDirection = col.kind === "date" ? "desc" : "asc";
              return (
                <button
                  key={col.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => handleSelectSortField(col.key, defaultDirection)}
                  className={cn(
                    "flex min-h-9 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent sm:min-h-7",
                    isSelected ? "bg-selected font-medium text-foreground" : "text-foreground",
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <RecordColumnIcon kind={col.kind} />
                    <span className="truncate">{col.name}</span>
                  </span>
                  {isSelected ? (
                    <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>

          {hasCustomSort ? (
            <div className="flex justify-end border-t border-border pt-1.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  onSortsChange([{ field: "position", direction: "asc" }]);
                  setSortOpen(false);
                }}
              >
                Reset sort
              </Button>
            </div>
          ) : null}
        </PopoverContent>
      </Popover>

      {searchExpanded ? (
        <div className="relative flex items-center">
          <Search
            className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            ref={searchInputRef}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            onBlur={() => {
              if (!search.trim()) setSearchExpanded(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                onSearchChange("");
                setSearchExpanded(false);
              }
            }}
            placeholder="Type to search…"
            aria-label="Search records"
            className="h-7 w-36 pr-6 pl-7 text-base sm:w-44 md:text-xs"
          />
          {search ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                onSearchChange("");
                searchInputRef.current?.focus();
              }}
              className="absolute right-1.5 inline-flex size-4 items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          ) : null}
        </div>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Toggle search records"
          title="Search"
          onClick={() => {
            setSearchExpanded(true);
            requestAnimationFrame(() => searchInputRef.current?.focus());
          }}
          className="text-muted-foreground hover:text-foreground"
        >
          <Search className="size-3.5" />
        </Button>
      )}
    </div>
  );
}

export function RecordActiveFiltersRow({
  columns,
  filters,
  onFiltersChange,
  userLabels,
  agentLabels,
  relationLabels,
  recordLabels,
}: {
  columns: readonly RecordColumn[];
  filters: readonly RecordFilterClause[];
  onFiltersChange: (next: RecordFilterClause[]) => void;
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  relationLabels?: ReadonlyMap<string, string>;
  recordLabels?: ReadonlyMap<string, string>;
}) {
  if (filters.length === 0) return null;

  const findColumn = (field: string): RecordColumn | undefined =>
    columns.find((c) => c.key === field || c.id === field);

  const fieldLabel = (clause: RecordFilterClause): string => {
    const field = clause.field;
    if (isRecordIdFilterField(field, columns)) {
      return Array.isArray(clause.value) && clause.value.length > 1 ? "Records" : "Record";
    }
    if (field === "title") return "Title";
    if (field === "recordKey") return "Key";
    if (field === "hasLinkedTasks") return "Has linked tasks";
    if (field === "updatedAt") return "Updated";
    if (field === "createdAt") return "Created";
    return findColumn(field)?.name ?? field;
  };

  const formatSingleValue = (
    raw: unknown,
    col: RecordColumn | undefined,
  ): { text: string; humanLabel: boolean } => {
    const str = String(raw);
    if (!col) return { text: str, humanLabel: false };
    if (col.kind === "relation") {
      const resolved = relationLabels?.get(str);
      if (resolved) return { text: resolved, humanLabel: true };
      if (isRecordUuidLike(str)) return { text: "Linked record", humanLabel: true };
      return { text: str, humanLabel: false };
    }
    if (col.kind === "select" || col.kind === "status" || col.kind === "multi_select") {
      const opt = col.config?.options?.find(
        (o) => o.id === str || o.key === str || o.key.toLowerCase() === str.toLowerCase(),
      );
      if (opt) return { text: opt.label, humanLabel: true };
    }
    if (col.kind === "user") {
      const resolved = userLabels?.get(str);
      if (resolved) return { text: resolved, humanLabel: true };
    }
    if (col.kind === "agent") {
      const resolved = agentLabels?.get(str);
      if (resolved) return { text: resolved, humanLabel: true };
    }
    return { text: str, humanLabel: false };
  };

  const formatClauseValue = (
    clause: RecordFilterClause,
  ): { text: string; humanLabel: boolean } | null => {
    if (clause.value === undefined) return null;
    if (isRecordIdFilterField(clause.field, columns)) {
      if (Array.isArray(clause.value)) {
        if (clause.value.length === 1) {
          const id = String(clause.value[0]);
          return { text: recordLabels?.get(id) ?? "1 selected record", humanLabel: true };
        }
        return { text: `${clause.value.length} selected records`, humanLabel: true };
      }
      const id = String(clause.value);
      return { text: recordLabels?.get(id) ?? "1 selected record", humanLabel: true };
    }
    const col = findColumn(clause.field);
    if (Array.isArray(clause.value)) {
      const parts = clause.value.map((item) => formatSingleValue(item, col));
      return {
        text: parts.map((p) => p.text).join(", "),
        humanLabel: parts.every((p) => p.humanLabel),
      };
    }
    return formatSingleValue(clause.value, col);
  };

  return (
    <div className={cn("flex flex-wrap items-center gap-1.5", ANALYTICS_WORK_CONTENT_CLASS)}>
      {filters.map((clause, idx) => {
        const formattedValue = formatClauseValue(clause);
        const label = fieldLabel(clause);
        return (
          <Badge
            key={`${clause.field}-${clause.operator}-${idx}`}
            variant="secondary"
            className="gap-1.5 pr-1 text-xs font-normal"
          >
            <span>{label}</span>
            <span className="text-muted-foreground">
              {FILTER_OPERATOR_LABELS[clause.operator]}
            </span>
            {formattedValue ? (
              <span
                className={
                  formattedValue.humanLabel
                    ? "font-medium text-foreground"
                    : "font-mono text-xs"
                }
              >
                {formattedValue.text}
              </span>
            ) : null}
            <button
              type="button"
              aria-label={`Remove filter on ${label}`}
              onClick={() => onFiltersChange(filters.filter((_, i) => i !== idx))}
              className="inline-flex size-4 items-center justify-center rounded-full hover:bg-accent"
            >
              <X className="size-3" />
            </button>
          </Badge>
        );
      })}
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => onFiltersChange([])}
      >
        Reset
      </Button>
    </div>
  );
}

/** Combined filter + sort toolbar wrapper. */
export function RecordFilterSortBar(props: RecordFilterSortToolbarProps) {
  return (
    <div className="space-y-2">
      <RecordViewToolbarActions {...props} />
      <RecordActiveFiltersRow
        columns={props.columns}
        filters={props.filters}
        onFiltersChange={props.onFiltersChange}
      />
    </div>
  );
}
