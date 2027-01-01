import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  ExportRecordDatabaseDto,
  RecordDatabase,
  RecordDatabaseExportContentMode,
  RecordDatabaseExportFormat,
  RecordDatabaseExportViewScope,
  RecordFilterClause,
  RecordSortClause,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { recordsApi } from "@/api/records";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/select";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useOptionalToastActions } from "@/context/ToastContext";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { RecordDialogFooter } from "./RecordPrimitives";

export interface ExportDatabaseViewContext {
  viewName: string;
  search: string;
  filters: readonly RecordFilterClause[];
  sorts: readonly RecordSortClause[];
  visibleColumnIds: readonly string[];
  totalColumnCount: number;
}

export interface ExportDatabaseDialogProps {
  companyId: string;
  database: Pick<RecordDatabase, "id" | "name" | "path"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Provided when opened from a database view; omitted from the databases list. */
  viewContext?: ExportDatabaseViewContext | null;
}

function triggerBrowserDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

const FORMAT_DESCRIPTIONS: Record<RecordDatabaseExportFormat, string> = {
  markdown_csv:
    "ZIP archive with a CSV table, one Markdown page per record, and optional attachments.",
  csv: "Single UTF-8 CSV file ready for Excel, Google Sheets, or Numbers.",
  json: "Structured JSON file with schema columns, formatted values, and record pages.",
};

export function ExportDatabaseDialog({
  companyId,
  database,
  open,
  onOpenChange,
  viewContext = null,
}: ExportDatabaseDialogProps) {
  const toastActions = useOptionalToastActions();
  const [format, setFormat] = useState<RecordDatabaseExportFormat>("markdown_csv");
  const [includeContent, setIncludeContent] =
    useState<RecordDatabaseExportContentMode>("everything");
  const [viewScope, setViewScope] = useState<RecordDatabaseExportViewScope>(
    viewContext ? "current_view" : "all",
  );
  const [includeArchived, setIncludeArchived] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const databaseId = database?.id ?? null;
  const hasViewContext = Boolean(viewContext);
  const wasOpenRef = useRef(false);
  const prevDatabaseIdRef = useRef<string | null>(null);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const switchedDatabase = open && databaseId !== prevDatabaseIdRef.current;
    wasOpenRef.current = open;
    prevDatabaseIdRef.current = databaseId;

    if (justOpened || switchedDatabase) {
      setFormat("markdown_csv");
      setIncludeContent("everything");
      setViewScope(hasViewContext ? "current_view" : "all");
      setIncludeArchived(false);
      setError(null);
    } else if (!open && abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, [open, databaseId, hasViewContext]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!database || !companyId || pending) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setPending(true);
    setError(null);

    try {
      const effectiveViewScope: RecordDatabaseExportViewScope = viewContext
        ? viewScope
        : "all";
      const dto: ExportRecordDatabaseDto = {
        format,
        includeContent: format === "markdown_csv" ? includeContent : "no_files",
        viewScope: effectiveViewScope,
        includeArchived,
        ...(effectiveViewScope === "current_view" && viewContext
          ? {
              search: viewContext.search.trim() || undefined,
              filters: [...viewContext.filters],
              sorts: [...viewContext.sorts],
              visibleColumnIds: [...viewContext.visibleColumnIds],
            }
          : {}),
      };

      const result = await recordsApi.exportDatabase(companyId, database.id, dto, {
        signal: controller.signal,
      });
      triggerBrowserDownload(result.blob, result.filename);

      if (result.skippedAttachments > 0) {
        toastActions?.pushToast({
          title: `Exported ${result.filename}`,
          body: `${result.skippedAttachments} attachment${result.skippedAttachments === 1 ? "" : "s"} skipped (see _export_notes.txt).`,
          tone: "info",
        });
      } else {
        toastActions?.pushToast({
          title: `Exported ${result.filename}`,
          body:
            result.recordCount !== null
              ? `${result.recordCount} record${result.recordCount === 1 ? "" : "s"} downloaded.`
              : undefined,
          tone: "success",
        });
      }

      onOpenChange(false);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      const described = describeError(err, { action: "export database" });
      setError(described.body || described.title);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setPending(false);
    }
  };

  const showContentSelector = format === "markdown_csv";

  const activeViewSummary = viewContext
    ? [
        viewContext.viewName,
        viewContext.filters.length > 0
          ? `${viewContext.filters.length} filter${viewContext.filters.length === 1 ? "" : "s"}`
          : null,
        viewContext.visibleColumnIds.length < viewContext.totalColumnCount
          ? `${viewContext.visibleColumnIds.length} of ${viewContext.totalColumnCount} columns`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn("sm:max-w-md", ANALYTICS_WORK_CONTENT_CLASS)}
      >
        <DialogHeader>
          <DialogTitle>Export</DialogTitle>
          {database ? (
            <DialogDescription>
              Download <span className="font-medium text-foreground">{database.name}</span> to your computer.
            </DialogDescription>
          ) : null}
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-4">
              <Label htmlFor="export-db-format" className="text-sm font-normal text-foreground">
                Export format
              </Label>
              <NativeSelect
                id="export-db-format"
                aria-label="Export format"
                value={format}
                disabled={pending}
                onChange={(e) => setFormat(e.target.value as RecordDatabaseExportFormat)}
                className="w-48"
              >
                <option value="markdown_csv">Markdown &amp; CSV</option>
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
              </NativeSelect>
            </div>

            <p className="text-xs text-muted-foreground">
              {FORMAT_DESCRIPTIONS[format]}
            </p>

            {showContentSelector ? (
              <div className="flex items-center justify-between gap-4 pt-1">
                <Label htmlFor="export-db-content" className="text-sm font-normal text-foreground">
                  Include content
                </Label>
                <NativeSelect
                  id="export-db-content"
                  aria-label="Include content"
                  value={includeContent}
                  disabled={pending}
                  onChange={(e) =>
                    setIncludeContent(e.target.value as RecordDatabaseExportContentMode)
                  }
                  className="w-48"
                >
                  <option value="everything">Everything</option>
                  <option value="no_files">No files or images</option>
                </NativeSelect>
              </div>
            ) : null}

            {viewContext ? (
              <div className="space-y-1 pt-1">
                <div className="flex items-center justify-between gap-4">
                  <Label htmlFor="export-db-view" className="text-sm font-normal text-foreground">
                    Include database view
                  </Label>
                  <NativeSelect
                    id="export-db-view"
                    aria-label="Include database view"
                    value={viewScope}
                    disabled={pending}
                    onChange={(e) =>
                      setViewScope(e.target.value as RecordDatabaseExportViewScope)
                    }
                    className="w-48"
                  >
                    <option value="current_view">Current view</option>
                    <option value="all">Default view</option>
                  </NativeSelect>
                </div>
                {viewScope === "current_view" && activeViewSummary ? (
                  <p className="text-xs text-muted-foreground">{activeViewSummary}</p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Exports all records and columns, ignoring view filters.
                  </p>
                )}
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-4 border-t border-border pt-3">
              <div className="space-y-0.5">
                <span className="text-sm text-foreground">Include archived records</span>
                <p className="text-xs text-muted-foreground">
                  Include records that have been archived in this database.
                </p>
              </div>
              <ToggleSwitch
                aria-label="Include archived records"
                checked={includeArchived}
                disabled={pending}
                onCheckedChange={setIncludeArchived}
              />
            </div>
          </div>

          {error ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          <RecordDialogFooter
            onCancel={() => onOpenChange(false)}
            submitLabel="Export"
            pendingLabel="Exporting…"
            pending={pending}
            disabled={!database || !companyId}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}
