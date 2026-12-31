import { useRef, useState, type ReactNode } from "react";
import { Plus, Tag, X } from "lucide-react";
import type {
  RecordAttachmentMetadata,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { parseAttachmentMetadata } from "./record-utils";

interface CustomFieldRow {
  id: number;
  key: string;
  value: string;
  originalType?: "number" | "boolean" | "string";
}

export interface RecordAttachmentMetadataPopoverProps {
  attachment: RecordHydratedAttachment;
  draftGeneration?: number;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSave: (
    metadata: RecordAttachmentMetadata,
    expectedGeneration?: number,
  ) => void | Promise<void>;
  trigger?: ReactNode;
  align?: "start" | "center" | "end";
}

const RESERVED_KEYS = new Set(["role", "label", "notes", "__proto__", "constructor", "prototype"]);

function coerceCustomValue(raw: string, originalType?: "number" | "boolean" | "string"): string | number | boolean {
  const trimmed = raw.trim();
  if (originalType === "boolean") {
    if (trimmed.toLowerCase() === "true") return true;
    if (trimmed.toLowerCase() === "false") return false;
  }
  if (originalType === "number" && trimmed.length > 0) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return trimmed;
}

export function RecordAttachmentMetadataPopover({
  attachment,
  draftGeneration,
  disabled = false,
  onOpenChange,
  onSave,
  trigger,
  align = "end",
}: RecordAttachmentMetadataPopoverProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [role, setRole] = useState("");
  const [label, setLabel] = useState("");
  const [notes, setNotes] = useState("");
  const [customRows, setCustomRows] = useState<CustomFieldRow[]>([]);
  const [nextRowId, setNextRowId] = useState(1);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [invalidRowIds, setInvalidRowIds] = useState<ReadonlySet<number>>(new Set());
  const openedGenerationRef = useRef<number | undefined>(draftGeneration);

  const syncFromAttachment = () => {
    openedGenerationRef.current = draftGeneration;
    const parsed = parseAttachmentMetadata(attachment.metadata);
    setRole(parsed.role ?? "");
    setLabel(parsed.label ?? "");
    setNotes(parsed.notes ?? "");
    const rows: CustomFieldRow[] = parsed.customEntries.map(([key, value], idx) => ({
      id: idx + 1,
      key,
      value: String(value),
      originalType:
        typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "string",
    }));
    setCustomRows(rows);
    setNextRowId(rows.length + 1);
    setValidationError(null);
    setInvalidRowIds(new Set());
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen && disabled) return;
    if (nextOpen) {
      syncFromAttachment();
    }
    setOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  const clearValidation = () => {
    if (validationError) setValidationError(null);
    if (invalidRowIds.size > 0) setInvalidRowIds(new Set());
  };

  const handleAddCustomRow = () => {
    clearValidation();
    setCustomRows((prev) => [...prev, { id: nextRowId, key: "", value: "" }]);
    setNextRowId((prev) => prev + 1);
  };

  const handleRemoveCustomRow = (id: number) => {
    clearValidation();
    setCustomRows((prev) => prev.filter((row) => row.id !== id));
  };

  const handleSubmit = async () => {
    const next: RecordAttachmentMetadata = {};
    const trimmedRole = role.trim();
    const trimmedLabel = label.trim();
    const trimmedNotes = notes.trim();
    if (trimmedRole) next.role = trimmedRole;
    if (trimmedLabel) next.label = trimmedLabel;
    if (trimmedNotes) next.notes = trimmedNotes;

    const seenKeyToRowId = new Map<string, number>();
    const badRowIds = new Set<number>();
    let firstError: string | null = null;

    for (let i = 0; i < customRows.length; i += 1) {
      const row = customRows[i]!;
      const k = row.key.trim();
      const v = row.value.trim();
      if (!k && !v) continue;
      if (!k) {
        badRowIds.add(row.id);
        firstError ??= `Custom field row ${i + 1} needs a key.`;
        continue;
      }
      if (RESERVED_KEYS.has(k)) {
        badRowIds.add(row.id);
        firstError ??= `Custom key "${k}" is reserved (row ${i + 1}).`;
        continue;
      }
      const existingRowId = seenKeyToRowId.get(k);
      if (existingRowId !== undefined) {
        badRowIds.add(existingRowId);
        badRowIds.add(row.id);
        firstError ??= `Duplicate custom key "${k}" on row ${i + 1}. Rename or remove the duplicate before saving.`;
        continue;
      }
      seenKeyToRowId.set(k, row.id);
      if (!v) continue;
      next[k] = coerceCustomValue(v, row.originalType);
    }

    if (firstError) {
      setValidationError(firstError);
      setInvalidRowIds(badRowIds);
      return;
    }

    setValidationError(null);
    setInvalidRowIds(new Set());
    setSaving(true);
    try {
      await onSave(next, openedGenerationRef.current);
      setOpen(false);
      onOpenChange?.(false);
    } catch {
      // Upstream mutation reports the error; keep the popover open so the user's draft is preserved.
    } finally {
      setSaving(false);
    }
  };

  const parsedCurrent = parseAttachmentMetadata(attachment.metadata);
  const controlsDisabled = saving || disabled;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        {trigger ?? (
          <button
            type="button"
            disabled={controlsDisabled}
            aria-label={`Edit metadata for ${attachment.filename}`}
            title={parsedCurrent.hasAny ? "Edit file metadata" : "Add file metadata"}
            onClick={(e) => e.stopPropagation()}
            className={cn(
              "inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50",
              parsedCurrent.hasAny && "text-foreground/80",
            )}
          >
            <Tag className="size-3" />
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent
        align={align}
        onClick={(e) => e.stopPropagation()}
        className={cn("w-80 space-y-3 p-3", ANALYTICS_WORK_CONTENT_CLASS)}
      >
        <div className="space-y-0.5">
          <p className="text-xs font-semibold text-foreground">File metadata</p>
          <p className="truncate font-mono text-xs text-muted-foreground" title={attachment.filename}>
            {attachment.filename}
          </p>
        </div>

        <div className="space-y-2">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">Role</span>
            <Input
              value={role}
              disabled={controlsDisabled}
              onChange={(e) => setRole(e.target.value)}
              placeholder="e.g. voiceover, captions, thumbnail"
              aria-label="File role"
              maxLength={80}
              className="h-8 text-xs"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">Label</span>
            <Input
              value={label}
              disabled={controlsDisabled}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Optional display label"
              aria-label="File label"
              maxLength={200}
              className="h-8 text-xs"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">Notes</span>
            <Textarea
              value={notes}
              disabled={controlsDisabled}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Take info, timecode range, or notes…"
              aria-label="File notes"
              rows={2}
              maxLength={2000}
              className="min-h-14 resize-none text-xs"
            />
          </label>

          <div className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">Custom attributes</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={controlsDisabled}
                onClick={handleAddCustomRow}
                className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <Plus className="size-3" />
                <span>Add field</span>
              </Button>
            </div>
            {customRows.length > 0 ? (
              <div className="max-h-32 space-y-1.5 overflow-y-auto pr-0.5">
                {customRows.map((row) => {
                  const hasError = invalidRowIds.has(row.id);
                  return (
                    <div key={row.id} className="flex items-center gap-1.5">
                      <Input
                        value={row.key}
                        disabled={controlsDisabled}
                        aria-invalid={hasError || undefined}
                        onChange={(e) => {
                          clearValidation();
                          setCustomRows((prev) =>
                            prev.map((item) =>
                              item.id === row.id ? { ...item, key: e.target.value } : item,
                            ),
                          );
                        }}
                        placeholder="Key"
                        aria-label="Custom metadata key"
                        maxLength={64}
                        className={cn(
                          "h-7 w-28 shrink-0 font-mono text-xs",
                          hasError && "border-destructive focus-visible:ring-destructive",
                        )}
                      />
                      <Input
                        value={row.value}
                        disabled={controlsDisabled}
                        onChange={(e) => {
                          clearValidation();
                          setCustomRows((prev) =>
                            prev.map((item) =>
                              item.id === row.id ? { ...item, value: e.target.value } : item,
                            ),
                          );
                        }}
                        placeholder="Value"
                        aria-label="Custom metadata value"
                        maxLength={500}
                        className="h-7 min-w-0 flex-1 text-xs"
                      />
                      <button
                        type="button"
                        disabled={controlsDisabled}
                        aria-label="Remove custom field"
                        onClick={() => handleRemoveCustomRow(row.id)}
                        className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>

        {validationError ? (
          <p role="alert" className="text-xs text-destructive">
            {validationError}
          </p>
        ) : null}

        <div className="flex items-center justify-between border-t border-border pt-2.5">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={saving}
            onClick={() => handleOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="xs"
            disabled={controlsDisabled}
            onClick={() => void handleSubmit()}
          >
            {saving ? "Saving…" : "Save metadata"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
