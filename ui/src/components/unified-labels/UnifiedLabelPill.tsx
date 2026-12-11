import { memo, useMemo, useState } from "react";
import { Check, Lock, X } from "lucide-react";
import {
  buildUnifiedLabelCatalogIndex,
  isReservedKvLabelKey,
  isValidKvLabelValue,
  mergeLegacyLabelsIntoKvLabels,
  resolveUnifiedLabelVisual,
  resolveUnifiedLabelVisualFromIndex,
  type Issue,
  type IssueLabel,
  type UnifiedLabelCatalogIndex,
} from "@paperclipai/shared";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";

const EMPTY_CATALOG: readonly IssueLabel[] = [];

const TOUCH_SAFE_INPUT_CLASS =
  "min-w-0 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground/60 md:text-xs [@media(pointer:coarse)]:text-base";

export const UnifiedLabelPill = memo(function UnifiedLabelPill({
  labelKey,
  value,
  catalog = EMPTY_CATALOG,
  catalogIndex,
  size = "default",
  editable = false,
  onEditValue,
  onRemove,
  onOpenColorPicker,
}: {
  labelKey: string;
  value: string;
  catalog?: readonly IssueLabel[];
  catalogIndex?: UnifiedLabelCatalogIndex;
  size?: "default" | "compact";
  editable?: boolean;
  onEditValue?: (nextValue: string) => void;
  onRemove?: () => void;
  onOpenColorPicker?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draftValue, setDraftValue] = useState(value);
  const reserved = isReservedKvLabelKey(labelKey);
  const canMutate = editable && !reserved;
  const isTag = value === "";
  const visual = useMemo(
    () =>
      catalogIndex
        ? resolveUnifiedLabelVisualFromIndex(catalogIndex, labelKey, value)
        : resolveUnifiedLabelVisual(catalog, labelKey, value),
    [catalog, catalogIndex, labelKey, value],
  );
  const isCompact = size === "compact";

  const commitEdit = () => {
    const trimmed = draftValue.trim();
    if (!isValidKvLabelValue(trimmed)) return;
    onEditValue?.(trimmed);
    setEditing(false);
  };

  if (editing && canMutate) {
    return (
      <span className="inline-flex max-w-full items-center gap-1 rounded-sm border border-ring bg-background px-1.5 py-0.5 font-mono text-xs">
        <span className="shrink-0 text-muted-foreground">{labelKey}:</span>
        <input
          type="text"
          aria-label={`Value for ${labelKey}`}
          placeholder="(empty = tag)"
          value={draftValue}
          onChange={(e) => setDraftValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitEdit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setDraftValue(value);
              setEditing(false);
            }
          }}
          autoFocus
          className={cn("w-24 font-mono", TOUCH_SAFE_INPUT_CLASS)}
        />
        <button
          type="button"
          aria-label={`Save ${labelKey}`}
          onClick={commitEdit}
          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Check className="h-3 w-3" aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label={`Cancel editing ${labelKey}`}
          onClick={() => {
            setDraftValue(value);
            setEditing(false);
          }}
          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      </span>
    );
  }

  if (reserved) {
    return (
      <span
        data-testid={`unified-pill-${labelKey}`}
        data-pill-kind="reserved"
        title={`${labelKey}${isTag ? "" : `=${value}`} (system-managed)`}
        className={cn(
          "inline-flex max-w-full items-center gap-1 rounded-sm border border-dashed border-border bg-muted/30 font-mono text-muted-foreground",
          isCompact ? "h-5 px-1.5 text-(length:--text-nano)" : "px-1.5 py-0.5 text-xs",
        )}
      >
        <Lock className="h-2.5 w-2.5 shrink-0 opacity-70" aria-hidden="true" />
        <span className="truncate">
          {labelKey}
          {isTag ? null : (
            <>
              <span className="sr-only">=</span>
              <span aria-hidden="true">:</span>
              {value}
            </>
          )}
        </span>
      </span>
    );
  }

  if (isTag) {
    const swatchId = visual.swatch?.id;
    return (
      <span
        data-testid={`unified-pill-${labelKey}`}
        data-pill-kind="tag"
        data-label-swatch={swatchId}
        title={
          visual.displayName !== labelKey
            ? `${visual.displayName} (${labelKey})`
            : labelKey
        }
        className={cn(
          "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-sm border font-normal transition-colors",
          isCompact ? "h-5 px-1.5 text-(length:--text-nano)" : "px-1.5 py-0.5 text-xs",
          swatchId
            ? "unified-label-tinted"
            : "border-border bg-muted/40 text-foreground",
        )}
      >
        {swatchId ? (
          <span
            className="unified-label-dot h-1.5 w-1.5 shrink-0 rounded-full"
            aria-hidden="true"
          />
        ) : null}
        {canMutate && onOpenColorPicker ? (
          <button
            type="button"
            onClick={onOpenColorPicker}
            className="min-w-0 truncate text-left hover:underline focus-visible:outline-none"
            aria-label={`Configure ${visual.displayName} label`}
          >
            {visual.displayName}
          </button>
        ) : (
          <span className="min-w-0 truncate">{visual.displayName}</span>
        )}
        {canMutate && onRemove ? (
          <button
            type="button"
            onClick={onRemove}
            aria-label={`Remove ${visual.displayName}`}
            className="ml-0.5 -mr-0.5 rounded p-0.5 opacity-70 transition-opacity hover:bg-foreground/10 hover:opacity-100"
          >
            <X className="h-2.5 w-2.5" aria-hidden="true" />
          </button>
        ) : null}
      </span>
    );
  }

  const swatchId = visual.swatch?.id;
  return (
    <span
      data-testid={`unified-pill-${labelKey}`}
      data-pill-kind="kv"
      data-label-swatch={swatchId}
      title={`${labelKey}=${value}`}
      className={cn(
        "inline-flex max-w-full min-w-0 items-stretch overflow-hidden rounded-sm border",
        isCompact ? "h-5 text-(length:--text-nano)" : "text-xs",
        swatchId ? "unified-label-kv-tinted" : "border-border",
      )}
    >
      <span
        className={cn(
          "inline-flex shrink-0 items-center bg-muted/55 font-mono text-muted-foreground",
          isCompact ? "px-1" : "px-1.5 py-0.5",
        )}
      >
        {labelKey}
      </span>
      <span className="sr-only">=</span>
      <span
        className={cn(
          "inline-flex min-w-0 items-center gap-1 border-l font-medium",
          isCompact ? "px-1.5" : "px-1.5 py-0.5",
          swatchId
            ? "unified-label-kv-value-tinted"
            : "border-l-border bg-background text-foreground",
        )}
      >
        {swatchId ? (
          <span
            className="unified-label-dot h-1.5 w-1.5 shrink-0 rounded-full"
            aria-hidden="true"
          />
        ) : null}
        {canMutate && onEditValue ? (
          <button
            type="button"
            onClick={() => {
              setDraftValue(value);
              setEditing(true);
            }}
            aria-label={`Edit ${labelKey} value`}
            className="min-w-0 truncate font-mono text-left hover:underline focus-visible:outline-none"
          >
            {visual.displayName}
          </button>
        ) : (
          <span className="min-w-0 truncate font-mono">{visual.displayName}</span>
        )}
        {canMutate && onRemove ? (
          <button
            type="button"
            onClick={onRemove}
            aria-label={`Remove ${labelKey}`}
            className="-mr-0.5 rounded p-0.5 opacity-70 transition-opacity hover:bg-foreground/10 hover:opacity-100"
          >
            <X className="h-2.5 w-2.5" aria-hidden="true" />
          </button>
        ) : null}
      </span>
    </span>
  );
});

export const UnifiedRowLabelsCell = memo(function UnifiedRowLabelsCell({
  issue,
  catalog = EMPTY_CATALOG,
  catalogIndex,
  maxVisible = 2,
}: {
  issue: Pick<Issue, "kvLabels" | "labels">;
  catalog?: readonly IssueLabel[];
  catalogIndex?: UnifiedLabelCatalogIndex;
  maxVisible?: number;
}) {
  const effectiveCatalog = useMemo(
    () => (catalog.length > 0 ? catalog : (issue.labels ?? EMPTY_CATALOG)),
    [catalog, issue.labels],
  );
  const resolvedCatalogIndex = useMemo(
    () => catalogIndex ?? buildUnifiedLabelCatalogIndex(effectiveCatalog),
    [catalogIndex, effectiveCatalog],
  );
  const entries = useMemo(() => {
    const merged = mergeLegacyLabelsIntoKvLabels(issue.kvLabels, issue.labels ?? []);
    return Object.entries(merged)
      .filter(([k]) => !isReservedKvLabelKey(k))
      .sort(([ka, va], [kb, vb]) => {
        const ta = va === "" ? 0 : 1;
        const tb = vb === "" ? 0 : 1;
        if (ta !== tb) return ta - tb;
        return ka.localeCompare(kb);
      });
  }, [issue.kvLabels, issue.labels]);

  if (entries.length === 0) return null;

  const visible = entries.slice(0, maxVisible);
  const hiddenCount = entries.length - visible.length;

  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 overflow-hidden">
      {visible.map(([k, v]) => (
        <UnifiedLabelPill
          key={k}
          labelKey={k}
          value={v}
          catalogIndex={resolvedCatalogIndex}
          size="compact"
        />
      ))}
      {hiddenCount > 0 ? (
        <Badge
          variant="outline"
          className="h-5 shrink-0 px-1 text-(length:--text-nano) font-normal text-muted-foreground"
          title={entries
            .slice(maxVisible)
            .map(([k, v]) => (v === "" ? k : `${k}=${v}`))
            .join(", ")}
        >
          +{hiddenCount}
        </Badge>
      ) : null}
    </span>
  );
});
