import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Palette, Plus, Search, Tag, X } from "lucide-react";
import {
  ASANA_LABEL_SWATCHES,
  buildUnifiedLabelCatalogIndex,
  effectiveLabelCatalogKey,
  isReservedKvLabelKey,
  isValidKvLabelKey,
  isValidKvLabelValue,
  mergeLegacyLabelsIntoKvLabels,
  normalizeLabelNameToKvKey,
  projectIssueTagLabelsFromCatalog,
  resolveUnifiedLabelVisualFromIndex,
  type AsanaLabelSwatchId,
  type Issue,
  type IssueLabel,
} from "@paperclipai/shared";
import { ApiError } from "../../api/client";
import { issuesApi } from "../../api/issues";
import { queryKeys } from "../../lib/queryKeys";
import { cn } from "../../lib/utils";
import { PropertyRow } from "../issue-properties/primitives";
import type { KvLabelMutationPayload } from "../issue-properties/structured-task-rows";
import { Button } from "../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { AsanaLabelSwatchPicker } from "./AsanaLabelSwatchPicker";
import { UnifiedLabelPill } from "./UnifiedLabelPill";

const EMPTY_CATALOG: readonly IssueLabel[] = [];

const TOUCH_SAFE_INPUT_CLASS =
  "min-w-0 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground/60 md:text-xs [@media(pointer:coarse)]:text-base";

interface ParsedDraftInput {
  mode: "empty" | "tag" | "key_prefix" | "kv";
  rawKey: string;
  normalizedKey: string;
  displayName?: string;
  value: string;
}

export function parseUnifiedPickerInput(raw: string): ParsedDraftInput {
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

export type SaveLabelColorHandler = (input: {
  existing?: IssueLabel;
  labelKey: string;
  labelValue: string | null;
  name: string;
  color: string;
}) => Promise<IssueLabel | void> | IssueLabel | void;

export function IssueUnifiedLabelsRow({
  issue,
  companyId,
  catalog = EMPTY_CATALOG,
  canEdit = true,
  onUpdateKvLabels,
  onUpdateLegacyIssue,
  onSaveLabelColor,
}: {
  issue: Pick<Issue, "id" | "kvLabels" | "labels" | "labelIds"> & {
    identifier?: string | null;
  };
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
  onSaveLabelColor?: SaveLabelColorHandler;
}) {
  const queryClient = useQueryClient();

  const resolvedCatalog = useMemo(() => {
    const byId = new Map<string, IssueLabel>();
    for (const item of catalog) byId.set(item.id, item);
    for (const item of issue.labels ?? EMPTY_CATALOG) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    return Array.from(byId.values());
  }, [catalog, issue.labels]);

  const catalogIndex = useMemo(
    () => buildUnifiedLabelCatalogIndex(resolvedCatalog),
    [resolvedCatalog],
  );

  const incomingMergedKv = useMemo(() => {
    const selectedIds = issue.labelIds ?? [];
    const attachedLegacy =
      selectedIds.length > 0
        ? resolvedCatalog.filter((l) => selectedIds.includes(l.id))
        : (issue.labels ?? EMPTY_CATALOG);
    return mergeLegacyLabelsIntoKvLabels(issue.kvLabels, attachedLegacy);
  }, [issue.kvLabels, issue.labelIds, issue.labels, resolvedCatalog]);

  const incomingMergedFingerprint = useMemo(
    () =>
      JSON.stringify(
        Object.entries(incomingMergedKv).sort(([a], [b]) => a.localeCompare(b)),
      ),
    [incomingMergedKv],
  );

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
    // Sync only when the issue or its incoming label entries actually change,
    // not when catalog metadata (e.g. a newly saved swatch) re-renders with a new array reference.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issue.id, incomingMergedFingerprint]);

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
    const patchCachedIssue = (cached: Issue | undefined): Issue | undefined =>
      cached
        ? {
            ...cached,
            kvLabels: nextKv,
            labels: projectedTags,
            labelIds: projectedIds,
          }
        : cached;

    const refs = new Set<string>([issue.id]);
    if (issue.identifier) refs.add(issue.identifier);
    for (const ref of refs) {
      const detailKey = queryKeys.issues.detail(ref);
      queryClient.setQueryData<Issue | undefined>(detailKey, patchCachedIssue);
      queryClient.setQueryData<Issue | undefined>(
        [...detailKey, "core"],
        patchCachedIssue,
      );
    }
    if (companyId) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.issues.list(companyId),
      });
    }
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
      } else if (onUpdateLegacyIssue) {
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
      } else {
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

  const updateCatalogCache = (saved: IssueLabel) => {
    if (!companyId) return;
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
  };

  const upsertCatalogSwatch = async (input: {
    key: string;
    value?: string;
    displayName?: string;
    swatchId: AsanaLabelSwatchId;
  }) => {
    if (!companyId && !onSaveLabelColor) return;
    setErrorMessage(null);
    const visual = resolveUnifiedLabelVisualFromIndex(
      catalogIndex,
      input.key,
      input.value ?? "",
    );
    const existingExact = visual.exactCatalogEntry;
    const nextColor =
      input.swatchId === "none"
        ? "none"
        : ASANA_LABEL_SWATCHES.find((s) => s.id === input.swatchId)?.hex;
    if (!nextColor) return;

    // Neutralizing a label without an existing catalog row needs no write unless
    // a key-level color would otherwise bleed through onto this valued option.
    if (
      nextColor === "none" &&
      !existingExact &&
      !(input.value && visual.keyCatalogEntry && visual.keyCatalogEntry.color !== "none")
    ) {
      return;
    }

    const name =
      existingExact?.name ??
      input.displayName ??
      (input.value ? `${input.key}=${input.value}` : input.key);

    try {
      let saved: IssueLabel | void = undefined;
      if (onSaveLabelColor) {
        saved = await onSaveLabelColor({
          existing: existingExact,
          labelKey: input.key,
          labelValue: input.value ?? null,
          name,
          color: nextColor,
        });
      } else if (companyId) {
        saved = existingExact
          ? await issuesApi.updateLabel(existingExact.id, { color: nextColor })
          : await issuesApi.createLabel(companyId, {
              name,
              labelKey: input.key,
              labelValue: input.value ?? null,
              color: nextColor,
            });
      }
      if (saved) {
        updateCatalogCache(saved);
      }
    } catch (err) {
      if (err instanceof Error && err.message) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage("Unable to save label color.");
      }
    }
  };

  const handleCommitDraft = async () => {
    if (parsedInput.mode === "empty" || parsedInput.mode === "key_prefix") return;
    const key = parsedInput.normalizedKey;
    const val = parsedInput.mode === "tag" ? "" : parsedInput.value;
    const ok = await setSingleLabel(key, val);
    if (ok) {
      const existingStyle = resolveUnifiedLabelVisualFromIndex(catalogIndex, key, val);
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
    ? resolveUnifiedLabelVisualFromIndex(
        catalogIndex,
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
              catalogIndex={catalogIndex}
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
                        onClick={() => {
                          setColorTarget(null);
                          setErrorMessage(null);
                        }}
                        className="text-xs text-muted-foreground hover:text-foreground"
                      >
                        ← Back to labels
                      </button>
                      <UnifiedLabelPill
                        labelKey={colorTarget.key}
                        value={colorTarget.value ?? ""}
                        catalogIndex={catalogIndex}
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
                    {errorMessage ? (
                      <p role="alert" className="text-xs text-destructive">
                        {errorMessage}
                      </p>
                    ) : null}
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

                    <div className="max-h-60 space-y-2 overflow-y-auto overscroll-contain p-1.5">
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
                            const visual = resolveUnifiedLabelVisualFromIndex(
                              catalogIndex,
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
                                    const optVisual = resolveUnifiedLabelVisualFromIndex(
                                      catalogIndex,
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
                      <div className="space-y-2 border-t border-border bg-muted/20 p-2">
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
        {!open && errorMessage ? (
          <p role="alert" className="text-xs text-destructive">
            {errorMessage}
          </p>
        ) : null}
      </div>
    </PropertyRow>
  );
}
