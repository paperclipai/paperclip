import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronRight,
  Columns3,
  Download,
  Eye,
  EyeOff,
  FileText,
  Kanban,
  Link2,
  ListFilter,
  Search,
  SlidersHorizontal,
  Table2,
  Trash2,
  Users,
  X,
} from "lucide-react";
import type {
  RecordColumn,
  RecordViewCardLayout,
  RecordViewCardPreview,
  RecordViewCardSize,
  RecordViewLayout,
  RecordViewOpenMode,
  RecordViewSettings,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { copyTextToClipboard } from "@/lib/clipboard";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { RecordColumnIcon } from "./RecordPrimitives";
import type { NormalizedRecordViewSettings } from "./record-utils";

type SettingsPanel = "root" | "layout" | "properties" | "group";

export interface RecordViewSettingsPopoverProps {
  viewName: string;
  isSavedView: boolean;
  canDeleteView: boolean;
  layout: RecordViewLayout;
  primaryTitleLabel?: string;
  allColumns: readonly RecordColumn[];
  visibleColumns: readonly RecordColumn[];
  groupableColumns: readonly RecordColumn[];
  groupByColumn: RecordColumn | null;
  settings: NormalizedRecordViewSettings;
  filterCount: number;
  hasCustomSort: boolean;
  onRenameView?: (nextName: string) => void;
  onChangeLayout: (nextLayout: RecordViewLayout) => void;
  onChangeGroupByColumn: (columnId: string) => void;
  onChangeVisibleColumnIds: (nextColumnIds: string[]) => void;
  onUpdateSettings: (patch: Partial<RecordViewSettings>) => void;
  onOpenFilters: () => void;
  onOpenSorts: () => void;
  onOpenExport?: () => void;
  onOpenShare?: () => void;
  onToggleDetailsPanel?: () => void;
  onDeleteView?: () => void;
}

export function RecordViewSettingsPopover({
  viewName,
  isSavedView,
  canDeleteView,
  layout,
  primaryTitleLabel = "Name",
  allColumns,
  visibleColumns,
  groupableColumns,
  groupByColumn,
  settings,
  filterCount,
  hasCustomSort,
  onRenameView,
  onChangeLayout,
  onChangeGroupByColumn,
  onChangeVisibleColumnIds,
  onUpdateSettings,
  onOpenFilters,
  onOpenSorts,
  onOpenExport,
  onOpenShare,
  onToggleDetailsPanel,
  onDeleteView,
}: RecordViewSettingsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<SettingsPanel>("root");
  const [nameDraft, setNameDraft] = useState(viewName);
  const [propQuery, setPropQuery] = useState("");
  const [copiedLink, setCopiedLink] = useState(false);

  useEffect(() => {
    setNameDraft(viewName);
  }, [viewName]);

  useEffect(() => {
    if (!open) {
      setPanel("root");
      setPropQuery("");
      setCopiedLink(false);
    }
  }, [open]);

  const visibleIdSet = useMemo(
    () => new Set(visibleColumns.map((col) => col.id)),
    [visibleColumns],
  );

  const hiddenColumns = useMemo(
    () => allColumns.filter((col) => !visibleIdSet.has(col.id)),
    [allColumns, visibleIdSet],
  );

  const normalizedPropQuery = propQuery.trim().toLowerCase();

  const filteredVisibleColumns = useMemo(
    () =>
      normalizedPropQuery
        ? visibleColumns.filter((c) => c.name.toLowerCase().includes(normalizedPropQuery))
        : visibleColumns,
    [normalizedPropQuery, visibleColumns],
  );

  const filteredHiddenColumns = useMemo(
    () =>
      normalizedPropQuery
        ? hiddenColumns.filter((c) => c.name.toLowerCase().includes(normalizedPropQuery))
        : hiddenColumns,
    [hiddenColumns, normalizedPropQuery],
  );

  const commitViewName = () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === viewName || !onRenameView) {
      setNameDraft(viewName);
      return;
    }
    onRenameView(trimmed);
  };

  const hideColumn = (columnId: string) => {
    onChangeVisibleColumnIds(
      visibleColumns.filter((c) => c.id !== columnId).map((c) => c.id),
    );
  };

  const showColumn = (columnId: string) => {
    if (visibleIdSet.has(columnId)) return;
    onChangeVisibleColumnIds([...visibleColumns.map((c) => c.id), columnId]);
  };

  const moveVisibleColumn = (columnId: string, delta: -1 | 1) => {
    const ids = visibleColumns.map((c) => c.id);
    const idx = ids.indexOf(columnId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    const copy = [...ids];
    const [moved] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, moved!);
    onChangeVisibleColumnIds(copy);
  };

  const layoutLabel = layout === "board" ? "Board" : "Table";
  const surfaceNoun = layout === "board" ? "board" : "table";

  const panelTitle: Record<SettingsPanel, string> = {
    root: "View settings",
    layout: "Layout",
    properties: "Property visibility",
    group: "Group",
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="View settings"
          title="View settings"
          className={cn(
            "text-muted-foreground hover:text-foreground",
            open && "bg-accent text-foreground",
          )}
        >
          <SlidersHorizontal className="size-3.5" />
        </Button>
      </PopoverTrigger>

      <PopoverContent
        align="end"
        className={cn(
          "w-80 max-h-(--sz-record-popover-max-h) max-w-(--sz-record-popover-max-w) overflow-y-auto p-0 text-xs",
          ANALYTICS_WORK_CONTENT_CLASS,
        )}
      >
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <div className="flex items-center gap-1.5">
            {panel !== "root" ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Back to view settings"
                onClick={() => setPanel("root")}
              >
                <ArrowLeft className="size-3.5" />
              </Button>
            ) : null}
            <span className="text-xs font-semibold text-foreground">
              {panelTitle[panel]}
            </span>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close view settings"
            onClick={() => setOpen(false)}
          >
            <X className="size-3.5" />
          </Button>
        </div>

        {panel === "root" ? (
          <div className="space-y-1 p-1.5">
            {isSavedView && onRenameView ? (
              <div className="px-1.5 pt-1 pb-1.5">
                <Input
                  aria-label="View name"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onBlur={commitViewName}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitViewName();
                    }
                  }}
                  className="h-7 text-base font-medium md:text-xs"
                />
              </div>
            ) : null}

            <button
              type="button"
              onClick={() => setPanel("layout")}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
            >
              <span className="inline-flex items-center gap-2">
                {layout === "board" ? (
                  <Kanban className="size-3.5 text-muted-foreground" />
                ) : (
                  <Table2 className="size-3.5 text-muted-foreground" />
                )}
                <span>Layout</span>
              </span>
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <span>{layoutLabel}</span>
                <ChevronRight className="size-3.5" />
              </span>
            </button>

            <button
              type="button"
              onClick={() => setPanel("properties")}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
            >
              <span className="inline-flex items-center gap-2">
                <Eye className="size-3.5 text-muted-foreground" />
                <span>Property visibility</span>
              </span>
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <span className="font-mono">{visibleColumns.length}</span>
                <ChevronRight className="size-3.5" />
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenFilters();
              }}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
            >
              <span className="inline-flex items-center gap-2">
                <ListFilter className="size-3.5 text-muted-foreground" />
                <span>Filter</span>
              </span>
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                {filterCount > 0 ? <span className="count-badge font-mono">{filterCount}</span> : null}
                <ChevronRight className="size-3.5" />
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenSorts();
              }}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
            >
              <span className="inline-flex items-center gap-2">
                <ArrowUpDown className="size-3.5 text-muted-foreground" />
                <span>Sort</span>
              </span>
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                {hasCustomSort ? <span className="font-mono">1</span> : null}
                <ChevronRight className="size-3.5" />
              </span>
            </button>

            {layout === "board" ? (
              <button
                type="button"
                onClick={() => setPanel("group")}
                className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
              >
                <span className="inline-flex items-center gap-2">
                  <Columns3 className="size-3.5 text-muted-foreground" />
                  <span>Group</span>
                </span>
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <span className="max-w-28 truncate">{groupByColumn?.name ?? "None"}</span>
                  <ChevronRight className="size-3.5" />
                </span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => {
                void copyTextToClipboard(window.location.href).then(
                  () => setCopiedLink(true),
                  () => setCopiedLink(false),
                );
              }}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
            >
              <span className="inline-flex items-center gap-2">
                <Link2 className="size-3.5 text-muted-foreground" />
                <span>{copiedLink ? "Copied link" : "Copy link to view"}</span>
              </span>
              {copiedLink ? <Check className="size-3.5 text-foreground" /> : null}
            </button>

            {onOpenExport || onOpenShare || onToggleDetailsPanel ? (
              <>
                <div className="my-1 border-t border-border" />
                {onOpenExport ? (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onOpenExport();
                    }}
                    className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Download className="size-3.5 text-muted-foreground" />
                      <span>Export</span>
                    </span>
                    <ChevronRight className="size-3.5 text-muted-foreground" />
                  </button>
                ) : null}
                {onOpenShare ? (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onOpenShare();
                    }}
                    className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Users className="size-3.5 text-muted-foreground" />
                      <span>Share &amp; access</span>
                    </span>
                    <ChevronRight className="size-3.5 text-muted-foreground" />
                  </button>
                ) : null}
                {onToggleDetailsPanel ? (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onToggleDetailsPanel();
                    }}
                    className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
                  >
                    <span className="inline-flex items-center gap-2">
                      <FileText className="size-3.5 text-muted-foreground" />
                      <span>Edit database</span>
                    </span>
                    <ChevronRight className="size-3.5 text-muted-foreground" />
                  </button>
                ) : null}
              </>
            ) : null}

            {canDeleteView && onDeleteView ? (
              <>
                <div className="my-1 border-t border-border" />
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onDeleteView();
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-destructive transition-colors hover:bg-destructive/10"
                >
                  <Trash2 className="size-3.5" />
                  <span>Delete view</span>
                </button>
              </>
            ) : null}
          </div>
        ) : null}

        {panel === "layout" ? (
          <div className="space-y-3 p-3">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => onChangeLayout("table")}
                className={cn(
                  "flex flex-col items-center gap-1 rounded-md border p-2.5 transition-colors",
                  layout === "table"
                    ? "border-primary bg-accent/60 text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <Table2 className="size-4" />
                <span className="font-medium">Table</span>
              </button>

              <button
                type="button"
                onClick={() => onChangeLayout("board")}
                className={cn(
                  "flex flex-col items-center gap-1 rounded-md border p-2.5 transition-colors",
                  layout === "board"
                    ? "border-primary bg-accent/60 text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <Kanban className="size-4" />
                <span className="font-medium">Board</span>
              </button>
            </div>

            <div className="space-y-2.5 border-t border-border pt-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-foreground">Show database title</span>
                <ToggleSwitch
                  aria-label="Show database title"
                  checked={settings.showDatabaseTitle}
                  onCheckedChange={(checked) =>
                    onUpdateSettings({ showDatabaseTitle: checked })
                  }
                />
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-foreground">Wrap all content</span>
                <ToggleSwitch
                  aria-label="Wrap all content"
                  checked={settings.wrapContent}
                  onCheckedChange={(checked) =>
                    onUpdateSettings({ wrapContent: checked })
                  }
                />
              </div>

              {layout === "board" ? (
                <>
                  <button
                    type="button"
                    onClick={() => setPanel("group")}
                    className="flex w-full items-center justify-between text-left text-foreground hover:opacity-80"
                  >
                    <span>Group by</span>
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <span className="max-w-28 truncate">{groupByColumn?.name ?? "None"}</span>
                      <ChevronRight className="size-3.5" />
                    </span>
                  </button>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-foreground">Color columns</span>
                    <ToggleSwitch
                      aria-label="Color columns"
                      checked={settings.colorColumns}
                      onCheckedChange={(checked) =>
                        onUpdateSettings({ colorColumns: checked })
                      }
                    />
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-foreground">Hide empty groups</span>
                    <ToggleSwitch
                      aria-label="Hide empty groups"
                      checked={settings.hideEmptyGroups}
                      onCheckedChange={(checked) =>
                        onUpdateSettings({ hideEmptyGroups: checked })
                      }
                    />
                  </div>
                </>
              ) : null}

              <div className="space-y-1.5">
                <span className="block text-foreground">Open records in</span>
                <div
                  role="radiogroup"
                  aria-label="Open records in"
                  className="grid grid-cols-2 gap-1.5"
                >
                  {(
                    [
                      { value: "side_peek", label: "Side peek" },
                      { value: "full_page", label: "Full page" },
                    ] as const satisfies readonly { value: RecordViewOpenMode; label: string }[]
                  ).map((opt) => {
                    const active = settings.openMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => onUpdateSettings({ openMode: opt.value })}
                        className={cn(
                          "rounded-md border px-2 py-1.5 text-center text-xs font-medium transition-colors",
                          active
                            ? "border-primary bg-accent/60 text-foreground"
                            : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {layout === "board" ? (
              <div className="space-y-2.5 border-t border-border pt-2.5">
                <div className="space-y-1.5">
                  <span className="block text-foreground">Card preview</span>
                  <div
                    role="radiogroup"
                    aria-label="Card preview"
                    className="grid grid-cols-3 gap-1.5"
                  >
                    {(
                      [
                        { value: "none", label: "None" },
                        { value: "document", label: "Document" },
                        { value: "files", label: "Files" },
                      ] as const satisfies readonly { value: RecordViewCardPreview; label: string }[]
                    ).map((opt) => {
                      const active = settings.cardPreview === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => onUpdateSettings({ cardPreview: opt.value })}
                          className={cn(
                            "rounded-md border px-1.5 py-1.5 text-center text-xs font-medium transition-colors",
                            active
                              ? "border-primary bg-accent/60 text-foreground"
                              : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                          )}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <span className="block text-foreground">Card size</span>
                  <div
                    role="radiogroup"
                    aria-label="Card size"
                    className="grid grid-cols-3 gap-1.5"
                  >
                    {(
                      [
                        { value: "small", label: "Small" },
                        { value: "medium", label: "Medium" },
                        { value: "large", label: "Large" },
                      ] as const satisfies readonly { value: RecordViewCardSize; label: string }[]
                    ).map((opt) => {
                      const active = settings.cardSize === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => onUpdateSettings({ cardSize: opt.value })}
                          className={cn(
                            "rounded-md border px-1.5 py-1.5 text-center text-xs font-medium transition-colors",
                            active
                              ? "border-primary bg-accent/60 text-foreground"
                              : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                          )}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1.5 rounded-md bg-muted/30 p-2">
                  <div className="text-center text-xs font-medium text-muted-foreground">
                    Card layout
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {(["compact", "list"] as RecordViewCardLayout[]).map((mode) => {
                      const active = settings.cardLayout === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => onUpdateSettings({ cardLayout: mode })}
                          className={cn(
                            "flex flex-col items-center gap-1.5 rounded-md border p-2 transition-colors",
                            active
                              ? "border-primary bg-accent/60 text-foreground"
                              : "border-border bg-card text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {mode === "compact" ? (
                            <div className="w-full space-y-1 px-1">
                              <div className="h-1.5 w-3/4 rounded-full bg-foreground/60" />
                              <div className="flex gap-1">
                                <div className="h-1 w-4 rounded-full bg-muted-foreground/50" />
                                <div className="h-1 w-5 rounded-full bg-muted-foreground/50" />
                                <div className="h-1 w-4 rounded-full bg-muted-foreground/50" />
                              </div>
                            </div>
                          ) : (
                            <div className="w-full space-y-1 px-1">
                              <div className="h-1.5 w-3/4 rounded-full bg-foreground/60" />
                              <div className="h-1 w-1/2 rounded-full bg-muted-foreground/50" />
                              <div className="h-1 w-2/5 rounded-full bg-muted-foreground/50" />
                            </div>
                          )}
                          <span className="capitalize">{mode}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {panel === "properties" ? (
          <div className="max-h-96 space-y-2.5 overflow-y-auto p-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2 size-3.5 text-muted-foreground" />
              <Input
                aria-label="Search for a property"
                value={propQuery}
                onChange={(e) => setPropQuery(e.target.value)}
                placeholder="Search for a property…"
                className="h-7 pl-7 text-base md:text-xs"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between px-1">
                <span className="font-medium text-muted-foreground">
                  Shown in {surfaceNoun}
                </span>
                {visibleColumns.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => onChangeVisibleColumnIds([])}
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    Hide all
                  </button>
                ) : null}
              </div>

              {!normalizedPropQuery ||
              primaryTitleLabel.toLowerCase().includes(normalizedPropQuery) ? (
                <div className="flex items-center justify-between rounded px-1.5 py-1 text-foreground/80">
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <RecordColumnIcon kind="title" />
                    <span className="truncate capitalize">{primaryTitleLabel}</span>
                  </span>
                  <Eye className="size-3.5 text-muted-foreground/50" aria-label="Always shown" />
                </div>
              ) : null}

              {filteredVisibleColumns.map((col) => (
                <div
                  key={col.id}
                  className="group/prop flex items-center justify-between gap-1 rounded px-1.5 py-1 hover:bg-accent"
                >
                  <span className="inline-flex min-w-0 items-center gap-2 text-foreground">
                    <RecordColumnIcon kind={col.kind} />
                    <span className="truncate">{col.name}</span>
                  </span>

                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Move ${col.name} up`}
                      onClick={() => moveVisibleColumn(col.id, -1)}
                      className="opacity-100 sm:opacity-0 sm:group-hover/prop:opacity-100 focus-visible:opacity-100"
                    >
                      <ArrowUp className="size-3" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Move ${col.name} down`}
                      onClick={() => moveVisibleColumn(col.id, 1)}
                      className="opacity-100 sm:opacity-0 sm:group-hover/prop:opacity-100 focus-visible:opacity-100"
                    >
                      <ArrowDown className="size-3" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Hide ${col.name}`}
                      onClick={() => hideColumn(col.id)}
                    >
                      <Eye className="size-3.5 text-foreground" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>

            <div className="space-y-1 border-t border-border pt-2">
              <div className="flex items-center justify-between px-1">
                <span className="font-medium text-muted-foreground">
                  Hidden in {surfaceNoun}
                </span>
                {hiddenColumns.length > 0 ? (
                  <button
                    type="button"
                    onClick={() =>
                      onChangeVisibleColumnIds([
                        ...visibleColumns.map((c) => c.id),
                        ...hiddenColumns
                          .filter((c) => layout !== "board" || c.id !== groupByColumn?.id)
                          .map((c) => c.id),
                      ])
                    }
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    Show all
                  </button>
                ) : null}
              </div>

              {filteredHiddenColumns.length === 0 ? (
                <div className="px-1.5 py-1 text-muted-foreground">
                  No hidden properties
                </div>
              ) : (
                filteredHiddenColumns.map((col) => (
                  <div
                    key={col.id}
                    className="flex items-center justify-between gap-1 rounded px-1.5 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <RecordColumnIcon kind={col.kind} />
                      <span className="truncate">{col.name}</span>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Show ${col.name}`}
                      onClick={() => showColumn(col.id)}
                    >
                      <EyeOff className="size-3.5 text-muted-foreground" />
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}

        {panel === "group" ? (
          <div className="space-y-2.5 p-2.5">
            <div className="space-y-1">
              <div className="px-1 text-xs font-medium text-muted-foreground">
                Group board by
              </div>
              {groupableColumns.length === 0 ? (
                <div className="px-1.5 py-1 text-muted-foreground">
                  No Status or Select properties available.
                </div>
              ) : (
                groupableColumns.map((col) => {
                  const selected = groupByColumn?.id === col.id;
                  return (
                    <button
                      key={col.id}
                      type="button"
                      onClick={() => onChangeGroupByColumn(col.id)}
                      className={cn(
                        "flex w-full items-center justify-between rounded px-2 py-1.5 text-left hover:bg-accent",
                        selected ? "bg-accent/60 text-foreground" : "text-muted-foreground",
                      )}
                    >
                      <span className="inline-flex items-center gap-2">
                        <RecordColumnIcon kind={col.kind} />
                        <span>{col.name}</span>
                      </span>
                      {selected ? <Check className="size-3.5 text-foreground" /> : null}
                    </button>
                  );
                })
              )}
            </div>

            <div className="space-y-2 border-t border-border pt-2">
              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-foreground">Color columns</span>
                <ToggleSwitch
                  aria-label="Color columns"
                  checked={settings.colorColumns}
                  onCheckedChange={(checked) =>
                    onUpdateSettings({ colorColumns: checked })
                  }
                />
              </div>

              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-foreground">Hide empty groups</span>
                <ToggleSwitch
                  aria-label="Hide empty groups"
                  checked={settings.hideEmptyGroups}
                  onCheckedChange={(checked) =>
                    onUpdateSettings({ hideEmptyGroups: checked })
                  }
                />
              </div>
            </div>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
