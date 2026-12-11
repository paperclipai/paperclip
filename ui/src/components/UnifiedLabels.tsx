import { memo, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Ban,
  Check,
  ChevronRight,
  Lock,
  Palette,
  Plus,
  Search,
  Tag,
  X,
} from "lucide-react";
import {
  ASANA_LABEL_SWATCHES,
  effectiveLabelCatalogKey,
  isReservedKvLabelKey,
  isValidKvLabelKey,
  isValidKvLabelValue,
  mergeLegacyLabelsIntoKvLabels,
  normalizeLabelNameToKvKey,
  projectIssueTagLabelsFromCatalog,
  resolveUnifiedLabelVisual,
  type AsanaLabelSwatchId,
  type Issue,
  type IssueLabel,
} from "@paperclipai/shared";
import { ApiError } from "../api/client";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { PropertyRow } from "./issue-properties/primitives";
import type { KvLabelMutationPayload } from "./issue-properties/structured-task-rows";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

const TOUCH_SAFE_INPUT_CLASS =
  "min-w-0 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground/60 md:text-xs [@media(pointer:coarse)]:text-base";

export function AsanaLabelSwatchPicker({
  value,
  onChange,
  targetLabel,
  scopeHint,
}: {
  value: AsanaLabelSwatchId;
  onChange: (next: AsanaLabelSwatchId) => void;
  targetLabel?: string;
  scopeHint?: string;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="asana-swatch-picker">
      {targetLabel ? (
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-xs font-medium text-foreground">
            Color for <span className="font-mono">{targetLabel}</span>
          </span>
          {scopeHint ? (
            <span className="shrink-0 text-xs text-muted-foreground">{scopeHint}</span>
          ) : null}
        </div>
      ) : null}

      <div
        role="radiogroup"
        aria-label={targetLabel ? `Color for ${targetLabel}` : "Label color"}
        className="grid grid-cols-8 gap-1.5"
      >
        {ASANA_LABEL_SWATCHES.map((swatch) => {
          const selected = value === swatch.id;
          return (
            <button
              key={swatch.id}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={swatch.label}
              title={swatch.label}
              data-label-swatch={swatch.id}
              onClick={() => onChange(swatch.id)}
              className={cn(
                "unified-label-dot relative flex h-5 w-5 items-center justify-center rounded-sm transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover",
                selected && "ring-2 ring-foreground ring-offset-1 ring-offset-popover",
              )}
            >
              {selected ? (
                <Check
                  className="h-3 w-3 text-primary-foreground drop-shadow-xs"
                  aria-hidden="true"
                />
              ) : null}
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={() => onChange("none")}
        aria-pressed={value === "none"}
        className={cn(
          "flex items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground",
          value === "none" && "bg-accent/50 font-medium text-foreground",
        )}
      >
        <Ban className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>No color (neutral)</span>
        {value === "none" ? (
          <Check className="ml-auto h-3 w-3 shrink-0" aria-hidden="true" />
        ) : null}
      </button>
    </div>
  );
}

export const UnifiedLabelPill = memo(function UnifiedLabelPill({
  labelKey,
  value,
  catalog = [],
  size = "default",
  editable = false,
  onEditValue,
  onRemove,
  onOpenColorPicker,
}: {
  labelKey: string;
  value: string;
  catalog?: readonly IssueLabel[];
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
    () => resolveUnifiedLabelVisual(catalog, labelKey, value),
    [catalog, labelKey, value],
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
  catalog = [],
  maxVisible = 2,
}: {
  issue: Pick<Issue, "kvLabels" | "labels">;
  catalog?: readonly IssueLabel[];
  maxVisible?: number;
}) {
  const effectiveCatalog = useMemo(
    () => (catalog.length > 0 ? catalog : (issue.labels ?? [])),
    [catalog, issue.labels],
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
          catalog={effectiveCatalog}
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

interface ParsedDraftInput {
  mode: "empty" | "tag" | "key_prefix" | "kv";
  rawKey: string;
  normalizedKey: string;
  displayName?: string;
  value: string;
}

function parseUnifiedPickerInput(raw: string): ParsedDraftInput {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { mode: "empty", rawKey: "", normalizedKey: "", value: "" };
  }

  const eqIdx = trimmed.indexOf("=");
  const colonIdx = trimmed.indexOf(":");
  const sepIdx =
    eqIdx !== -1 && colonIdx !== -1
      ? Math.min(eqIdx, colonIdx)
      : eqIdx !== -1
        ? eqIdx
        : colonIdx;

  if (sepIdx === -1) {
    const normalizedKey = normalizeLabelNameToKvKey(trimmed);
    return {
      mode: "tag",
      rawKey: trimmed,
      normalizedKey,
      displayName: trimmed !== normalizedKey ? trimmed : undefined,
      value: "",
    };
  }

  const keyPart = trimmed.slice(0, sepIdx).trim();
  const valuePart = trimmed.slice(sepIdx + 1).trim();
  const normalizedKey = normalizeLabelNameToKvKey(keyPart);

  if (!valuePart) {
    return {
      mode: "key_prefix",
      rawKey: keyPart,
      normalizedKey,
      value: "",
    };
  }

  return {
    mode: "kv",
    rawKey: keyPart,
    normalizedKey,
    value: valuePart,
  };
}

export function IssueUnifiedLabelsRow({
  issue,
  companyId,
  catalog = [],
  canEdit = true,
  onUpdateKvLabels,
  onUpdateLegacyIssue,
}: {
  issue: Pick<Issue, "id" | "kvLabels" | "labels" | "labelIds">;
  companyId?: string | null;
  catalog?: readonly IssueLabel[];
  canEdit?: boolean;
  onUpdateKvLabels?: (
    payload: KvLabelMutationPayload,
  ) =>
    | Promise<{ kvLabels?: Record<string, string> } | void>
    | { kvLabels?: Record<string, string> }
    | void;
  onUpdateLegacyIssue?: (patch: Record<string, unknown>) => void;
}) {
  const queryClient = useQueryClient();

  const resolvedCatalog = useMemo(() => {
    const byId = new Map<string, IssueLabel>();
    for (const item of catalog) byId.set(item.id, item);
    for (const item of issue.labels ?? []) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    return Array.from(byId.values());
  }, [catalog, issue.labels]);

  const incomingMergedKv = useMemo(() => {
    const selectedIds = issue.labelIds ?? [];
    const attachedLegacy =
      selectedIds.length > 0
        ? resolvedCatalog.filter((l) => selectedIds.includes(l.id))
        : (issue.labels ?? []);
    return mergeLegacyLabelsIntoKvLabels(issue.kvLabels, attachedLegacy);
  }, [issue.kvLabels, issue.labelIds, issue.labels, resolvedCatalog]);

  const [labelsState, setLabelsState] = useState<Record<string, string>>(
    () => incomingMergedKv,
  );
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [draftSwatch, setDraftSwatch] = useState<AsanaLabelSwatchId>("indigo");
  const [draftPaletteOpen, setDraftPaletteOpen] = useState(false);
  const [colorTarget, setColorTarget] = useState<{
    key: string;
    value?: string;
    displayName?: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setLabelsState(incomingMergedKv);
  }, [issue.id, incomingMergedKv]);

  const entries = useMemo(() => {
    return Object.entries(labelsState)
      .filter(
        ([k, v]) => typeof k === "string" && k.length > 0 && typeof v === "string",
      )
      .sort(([ka, va], [kb, vb]) => {
        const ra = isReservedKvLabelKey(ka) ? 1 : 0;
        const rb = isReservedKvLabelKey(kb) ? 1 : 0;
        if (ra !== rb) return ra - rb;
        const ta = va === "" ? 0 : 1;
        const tb = vb === "" ? 0 : 1;
        if (ta !== tb) return ta - tb;
        return ka.localeCompare(kb);
      });
  }, [labelsState]);

  const parsedInput = useMemo(() => parseUnifiedPickerInput(query), [query]);

  const { catalogTags, catalogKvGroups } = useMemo(() => {
    const tags: IssueLabel[] = [];
    const kvMap = new Map<string, IssueLabel[]>();
    for (const item of resolvedCatalog) {
      const key = effectiveLabelCatalogKey(item);
      if (item.labelValue != null && item.labelValue !== "") {
        const list = kvMap.get(key) ?? [];
        list.push(item);
        kvMap.set(key, list);
      } else {
        tags.push(item);
      }
    }
    const pureTags = tags.filter((t) => !kvMap.has(effectiveLabelCatalogKey(t)));
    return {
      catalogTags: pureTags,
      catalogKvGroups: Array.from(kvMap.entries()),
    };
  }, [resolvedCatalog]);

  const filteredTags = useMemo(() => {
    if (parsedInput.mode === "key_prefix" || parsedInput.mode === "kv") return [];
    const q = query.trim().toLowerCase();
    if (!q) return catalogTags;
    return catalogTags.filter((t) => {
      const key = effectiveLabelCatalogKey(t);
      return key.includes(q) || t.name.toLowerCase().includes(q);
    });
  }, [catalogTags, parsedInput.mode, query]);

  const filteredKvGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return catalogKvGroups;
    if (parsedInput.mode === "key_prefix" || parsedInput.mode === "kv") {
      return catalogKvGroups
        .filter(([k]) => k.includes(parsedInput.normalizedKey))
        .map(
          ([k, opts]) =>
            [
              k,
              parsedInput.value
                ? opts.filter((o) =>
                    o.labelValue
                      ?.toLowerCase()
                      .includes(parsedInput.value.toLowerCase()),
                  )
                : opts,
            ] as const,
        )
        .filter(([, opts]) => opts.length > 0);
    }
    return catalogKvGroups
      .map(([k, opts]) => {
        if (k.toLowerCase().includes(q)) return [k, opts] as const;
        return [
          k,
          opts.filter(
            (o) =>
              (o.labelValue?.toLowerCase().includes(q) ?? false) ||
              o.name.toLowerCase().includes(q),
          ),
        ] as const;
      })
      .filter(([, opts]) => opts.length > 0);
  }, [catalogKvGroups, parsedInput, query]);

  const syncIssueCache = (nextKv: Record<string, string>) => {
    const projectedTags = projectIssueTagLabelsFromCatalog(nextKv, resolvedCatalog);
    const projectedIds = projectedTags.map((l) => l.id);
    queryClient.setQueryData<Issue | undefined>(
      queryKeys.issues.detail(issue.id),
      (cached) =>
        cached
          ? {
              ...cached,
              kvLabels: nextKv,
              labels: projectedTags,
              labelIds: projectedIds,
            }
          : cached,
    );
  };

  const applyMutation = async (
    payload: KvLabelMutationPayload,
    optimisticNext: Record<string, string>,
  ): Promise<boolean> => {
    setSaving(true);
    setErrorMessage(null);
    const previous = labelsState;
    setLabelsState(optimisticNext);

    try {
      if (onUpdateKvLabels) {
        const res = await onUpdateKvLabels(payload);
        const committed =
          res && typeof res === "object" && "kvLabels" in res && res.kvLabels
            ? res.kvLabels
            : optimisticNext;
        setLabelsState(committed);
        syncIssueCache(committed);
      } else {
        const res = await issuesApi.updateKvLabels(issue.id, payload);
        setLabelsState(res.kvLabels);
        syncIssueCache(res.kvLabels);
      }
      return true;
    } catch (err) {
      setLabelsState(previous);
      if (err instanceof ApiError && err.status === 409) {
        setErrorMessage("Labels changed concurrently. Refresh and retry.");
      } else if (err instanceof Error && err.message) {
        setErrorMessage(err.message);
      } else {
        // Fallback when running inside an unmocked legacy story/test that only provides `onUpdate`
        if (onUpdateLegacyIssue) {
          setLabelsState(optimisticNext);
          const projected = projectIssueTagLabelsFromCatalog(
            optimisticNext,
            resolvedCatalog,
          );
          onUpdateLegacyIssue({
            kvLabels: optimisticNext,
            labelIds: projected.map((l) => l.id),
          });
          return true;
        }
        setErrorMessage("Unable to update labels.");
      }
      return false;
    } finally {
      setSaving(false);
    }
  };

  const setSingleLabel = async (key: string, value: string): Promise<boolean> => {
    if (!isValidKvLabelKey(key)) {
      setErrorMessage("Key must use lowercase letters, numbers, '.', '_', or '-'.");
      return false;
    }
    if (isReservedKvLabelKey(key)) {
      setErrorMessage("Keys starting with 'paperclip.' are reserved.");
      return false;
    }
    if (!isValidKvLabelValue(value)) {
      setErrorMessage("Value must be at most 256 bytes with no control characters.");
      return false;
    }
    const existingValue = Object.prototype.hasOwnProperty.call(labelsState, key)
      ? labelsState[key]!
      : null;
    if (existingValue === value) return true;
    const next = { ...labelsState, [key]: value };
    return applyMutation(
      {
        set: { [key]: value },
        ifMatch: { [key]: existingValue },
      },
      next,
    );
  };

  const removeSingleLabel = async (key: string): Promise<boolean> => {
    const currentValue = labelsState[key];
    if (currentValue === undefined) return true;
    const next = { ...labelsState };
    delete next[key];
    return applyMutation(
      {
        delete: [key],
        ifMatch: { [key]: currentValue },
      },
      next,
    );
  };

  const upsertCatalogSwatch = async (input: {
    key: string;
    value?: string;
    displayName?: string;
    swatchId: AsanaLabelSwatchId;
  }) => {
    if (!companyId) return;
    const visual = resolveUnifiedLabelVisual(
      resolvedCatalog,
      input.key,
      input.value ?? "",
    );
    const existingExact = visual.exactCatalogEntry;

    if (input.swatchId === "none") {
      if (existingExact) {
        try {
          await issuesApi.deleteLabel(existingExact.id);
          queryClient.setQueryData<IssueLabel[] | undefined>(
            queryKeys.issues.labels(companyId),
            (prev) => prev?.filter((item) => item.id !== existingExact.id),
          );
        } catch {
          // ignore offline preview
        }
      }
      return;
    }

    const swatchDef = ASANA_LABEL_SWATCHES.find((s) => s.id === input.swatchId);
    if (!swatchDef) return;

    try {
      const saved = existingExact
        ? await issuesApi.updateLabel(existingExact.id, {
            color: swatchDef.hex,
          })
        : await issuesApi.createLabel(companyId, {
            name:
              input.displayName ??
              (input.value ? `${input.key}=${input.value}` : input.key),
            labelKey: input.key,
            labelValue: input.value ?? null,
            color: swatchDef.hex,
          });
      queryClient.setQueryData<IssueLabel[] | undefined>(
        queryKeys.issues.labels(companyId),
        (prev) => {
          const list = prev ?? [];
          const idx = list.findIndex((item) => item.id === saved.id);
          if (idx !== -1) {
            const copy = [...list];
            copy[idx] = saved;
            return copy;
          }
          return [...list, saved].sort((a, b) => a.name.localeCompare(b.name));
        },
      );
    } catch {
      // Optimistic local catalog update for fixture/Storybook isolation
      const synthetic: IssueLabel = {
        id: existingExact?.id ?? `local-${input.key}-${input.value ?? "tag"}`,
        companyId,
        name:
          existingExact?.name ??
          input.displayName ??
          (input.value ? `${input.key}=${input.value}` : input.key),
        labelKey: input.key,
        labelValue: input.value ?? null,
        color: swatchDef.hex,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      queryClient.setQueryData<IssueLabel[] | undefined>(
        queryKeys.issues.labels(companyId),
        (prev) => {
          const list = prev ?? [];
          const idx = list.findIndex((item) => item.id === synthetic.id);
          if (idx !== -1) {
            const copy = [...list];
            copy[idx] = synthetic;
            return copy;
          }
          return [...list, synthetic];
        },
      );
    }
  };

  const handleCommitDraft = async () => {
    if (parsedInput.mode === "empty" || parsedInput.mode === "key_prefix") return;
    const key = parsedInput.normalizedKey;
    const val = parsedInput.mode === "tag" ? "" : parsedInput.value;
    const ok = await setSingleLabel(key, val);
    if (ok) {
      const existingStyle = resolveUnifiedLabelVisual(resolvedCatalog, key, val);
      if (!existingStyle.exactCatalogEntry && draftSwatch !== "none") {
        await upsertCatalogSwatch({
          key,
          value: val === "" ? undefined : val,
          displayName: val === "" ? parsedInput.displayName : undefined,
          swatchId: draftSwatch,
        });
      }
      setQuery("");
      setDraftPaletteOpen(false);
    }
  };

  const activeColorTargetVisual = colorTarget
    ? resolveUnifiedLabelVisual(
        resolvedCatalog,
        colorTarget.key,
        colorTarget.value ?? "",
      )
    : null;

  return (
    <PropertyRow label="Labels" wrap={entries.length > 0}>
      <div
        className="flex w-full min-w-0 flex-col items-start gap-1.5"
        data-testid="issue-unified-labels-row"
      >
        <div className="flex w-full flex-wrap items-center gap-1">
          {entries.map(([key, val]) => (
            <UnifiedLabelPill
              key={key}
              labelKey={key}
              value={val}
              catalog={resolvedCatalog}
              editable={canEdit && !saving}
              onEditValue={(nextVal) => {
                void setSingleLabel(key, nextVal);
              }}
              onRemove={() => {
                void removeSingleLabel(key);
              }}
              onOpenColorPicker={
                canEdit
                  ? () => {
                      setColorTarget({
                        key,
                        value: val === "" ? undefined : val,
                      });
                      setOpen(true);
                    }
                  : undefined
              }
            />
          ))}

          {canEdit ? (
            <Popover
              open={open}
              onOpenChange={(nextOpen) => {
                setOpen(nextOpen);
                if (!nextOpen) {
                  setQuery("");
                  setColorTarget(null);
                  setDraftPaletteOpen(false);
                  setErrorMessage(null);
                }
              }}
            >
              <PopoverTrigger asChild>
                {entries.length === 0 ? (
                  <button
                    type="button"
                    aria-label="Add labels"
                    data-testid="issue-unified-labels-empty-trigger"
                    className="inline-flex items-center gap-1.5 rounded-sm px-1 py-0.5 text-sm text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                  >
                    <span>None</span>
                    <Plus className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label="Add or edit labels"
                    data-testid="issue-unified-labels-add-trigger"
                    className="inline-flex h-6 items-center gap-0.5 rounded-sm border border-dashed border-border px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                  >
                    <Plus className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Add</span>
                  </button>
                )}
              </PopoverTrigger>

              <PopoverContent
                align="start"
                className="w-72 p-0"
                data-testid="issue-unified-labels-popover"
              >
                {colorTarget && activeColorTargetVisual ? (
                  <div className="flex flex-col gap-3 p-3">
                    <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
                      <button
                        type="button"
                        onClick={() => setColorTarget(null)}
                        className="text-xs text-muted-foreground hover:text-foreground"
                      >
                        ← Back to labels
                      </button>
                      <UnifiedLabelPill
                        labelKey={colorTarget.key}
                        value={colorTarget.value ?? ""}
                        catalog={resolvedCatalog}
                      />
                    </div>
                    <AsanaLabelSwatchPicker
                      value={activeColorTargetVisual.swatchId}
                      targetLabel={
                        colorTarget.value
                          ? `${colorTarget.key}=${colorTarget.value}`
                          : colorTarget.key
                      }
                      scopeHint={colorTarget.value ? "Option color" : "Label color"}
                      onChange={(swatchId) => {
                        void upsertCatalogSwatch({
                          key: colorTarget.key,
                          value: colorTarget.value,
                          displayName: colorTarget.displayName,
                          swatchId,
                        });
                      }}
                    />
                  </div>
                ) : (
                  <div className="flex flex-col">
                    <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-2">
                      <Search
                        className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <input
                        type="text"
                        aria-label="Search labels or type key=value"
                        placeholder="Tag or key=value (e.g. stage=verified)"
                        value={query}
                        onChange={(e) => {
                          setQuery(e.target.value);
                          setErrorMessage(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleCommitDraft();
                          }
                        }}
                        autoFocus
                        className={cn("flex-1", TOUCH_SAFE_INPUT_CLASS)}
                      />
                      {query ? (
                        <button
                          type="button"
                          aria-label="Clear label search"
                          onClick={() => setQuery("")}
                          className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>

                    <div className="max-h-60 overflow-y-auto overscroll-contain p-1.5 space-y-2">
                      {filteredTags.length > 0 ? (
                        <div className="space-y-0.5">
                          <div className="px-1.5 py-0.5 text-(length:--text-nano) font-medium uppercase tracking-wide text-muted-foreground">
                            Tags
                          </div>
                          {filteredTags.map((tag) => {
                            const tagKey = effectiveLabelCatalogKey(tag);
                            const selected =
                              Object.prototype.hasOwnProperty.call(
                                labelsState,
                                tagKey,
                              ) && labelsState[tagKey] === "";
                            const overwrittenByVal =
                              Object.prototype.hasOwnProperty.call(
                                labelsState,
                                tagKey,
                              ) && labelsState[tagKey] !== "";
                            const visual = resolveUnifiedLabelVisual(
                              resolvedCatalog,
                              tagKey,
                              "",
                            );
                            return (
                              <div
                                key={tag.id}
                                className={cn(
                                  "group flex items-center gap-1.5 rounded-sm px-1.5 py-1 text-xs hover:bg-accent/50",
                                  selected && "bg-accent/70",
                                )}
                              >
                                <button
                                  type="button"
                                  aria-label={`Color for ${visual.displayName}`}
                                  title="Change color"
                                  data-label-swatch={visual.swatch?.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setColorTarget({
                                      key: tagKey,
                                      displayName: tag.name,
                                    });
                                  }}
                                  className={cn(
                                    "h-3 w-3 shrink-0 rounded-sm transition-transform hover:scale-125",
                                    visual.swatch
                                      ? "unified-label-dot"
                                      : "border border-border bg-muted",
                                  )}
                                />
                                <button
                                  type="button"
                                  disabled={saving}
                                  onClick={() => {
                                    if (selected) {
                                      void removeSingleLabel(tagKey);
                                    } else {
                                      void setSingleLabel(tagKey, "");
                                    }
                                  }}
                                  className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left disabled:opacity-50"
                                >
                                  <span className="truncate">{visual.displayName}</span>
                                  {overwrittenByVal ? (
                                    <span className="shrink-0 font-mono text-(length:--text-nano) text-muted-foreground">
                                      ={labelsState[tagKey]}
                                    </span>
                                  ) : selected ? (
                                    <Check
                                      className="h-3.5 w-3.5 shrink-0 text-foreground"
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      ) : null}

                      {filteredKvGroups.length > 0 ? (
                        <div className="space-y-1.5">
                          <div className="px-1.5 py-0.5 text-(length:--text-nano) font-medium uppercase tracking-wide text-muted-foreground">
                            Structured key-values
                          </div>
                          {filteredKvGroups.map(([key, options]) => {
                            const currentVal = labelsState[key];
                            return (
                              <div key={key} className="space-y-0.5">
                                <div className="flex items-center justify-between px-1.5 text-xs">
                                  <span className="font-mono text-muted-foreground">
                                    {key}
                                  </span>
                                  {currentVal !== undefined && currentVal !== "" ? (
                                    <button
                                      type="button"
                                      onClick={() => void removeSingleLabel(key)}
                                      className="text-(length:--text-nano) text-muted-foreground hover:text-foreground"
                                    >
                                      Clear
                                    </button>
                                  ) : null}
                                </div>
                                <div className="flex flex-wrap gap-1 px-1.5 py-0.5">
                                  {options.map((opt) => {
                                    const optVal = opt.labelValue ?? "";
                                    const active = currentVal === optVal;
                                    const optVisual = resolveUnifiedLabelVisual(
                                      resolvedCatalog,
                                      key,
                                      optVal,
                                    );
                                    return (
                                      <div
                                        key={opt.id}
                                        className="inline-flex items-center gap-0.5"
                                      >
                                        <button
                                          type="button"
                                          disabled={saving}
                                          data-label-swatch={optVisual.swatch?.id}
                                          onClick={() =>
                                            active
                                              ? void removeSingleLabel(key)
                                              : void setSingleLabel(key, optVal)
                                          }
                                          className={cn(
                                            "inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 font-mono text-xs transition-colors",
                                            optVisual.swatch
                                              ? "unified-label-tinted"
                                              : "border-border bg-muted/40 text-foreground",
                                            active && "ring-1 ring-foreground",
                                          )}
                                        >
                                          {optVisual.swatch ? (
                                            <span
                                              className="unified-label-dot h-1.5 w-1.5 rounded-full"
                                              aria-hidden="true"
                                            />
                                          ) : null}
                                          <span>{optVal}</span>
                                          {active ? (
                                            <Check
                                              className="h-2.5 w-2.5"
                                              aria-hidden="true"
                                            />
                                          ) : null}
                                        </button>
                                        <button
                                          type="button"
                                          aria-label={`Recolor ${key}=${optVal}`}
                                          title={`Color for ${key}=${optVal}`}
                                          onClick={() =>
                                            setColorTarget({ key, value: optVal })
                                          }
                                          className="rounded p-0.5 text-muted-foreground opacity-60 hover:bg-accent hover:text-foreground hover:opacity-100"
                                        >
                                          <Palette
                                            className="h-2.5 w-2.5"
                                            aria-hidden="true"
                                          />
                                        </button>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : null}

                      {filteredTags.length === 0 && filteredKvGroups.length === 0 ? (
                        <p className="px-2 py-2 text-xs text-muted-foreground">
                          {parsedInput.mode === "key_prefix"
                            ? `Type a value after "${parsedInput.normalizedKey}=" and press Enter.`
                            : query.trim()
                              ? "Press Enter below to apply this label."
                              : "Type a tag (e.g. urgent) or key=value (e.g. stage=verified)."}
                        </p>
                      ) : null}
                    </div>

                    {parsedInput.mode === "tag" || parsedInput.mode === "kv" ? (
                      <div className="border-t border-border bg-muted/20 p-2 space-y-2">
                        <div className="flex items-center justify-between gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={saving}
                            onClick={() => void handleCommitDraft()}
                            className="h-7 flex-1 justify-start gap-1.5 overflow-hidden px-2 text-xs"
                          >
                            <Tag className="h-3 w-3 shrink-0 text-muted-foreground" />
                            <span className="truncate">
                              {parsedInput.mode === "tag"
                                ? `Apply tag "${parsedInput.displayName ?? parsedInput.normalizedKey}"`
                                : `Set ${parsedInput.normalizedKey} = ${parsedInput.value}`}
                            </span>
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label="Pick swatch color"
                            aria-expanded={draftPaletteOpen}
                            onClick={() => setDraftPaletteOpen((v) => !v)}
                            className="h-7 px-2"
                          >
                            <span
                              data-label-swatch={
                                draftSwatch !== "none" ? draftSwatch : undefined
                              }
                              className={cn(
                                "h-3.5 w-3.5 rounded-sm",
                                draftSwatch !== "none"
                                  ? "unified-label-dot"
                                  : "border border-border bg-muted",
                              )}
                            />
                            <ChevronRight
                              className={cn(
                                "h-3 w-3 text-muted-foreground transition-transform",
                                draftPaletteOpen && "rotate-90",
                              )}
                            />
                          </Button>
                        </div>

                        {draftPaletteOpen ? (
                          <div className="rounded-sm border border-border bg-popover p-2">
                            <AsanaLabelSwatchPicker
                              value={draftSwatch}
                              onChange={setDraftSwatch}
                            />
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {errorMessage ? (
                      <p role="alert" className="px-2.5 pb-2 text-xs text-destructive">
                        {errorMessage}
                      </p>
                    ) : null}
                  </div>
                )}
              </PopoverContent>
            </Popover>
          ) : entries.length === 0 ? (
            <span className="text-sm text-muted-foreground">None</span>
          ) : null}
        </div>
      </div>
    </PropertyRow>
  );
}
