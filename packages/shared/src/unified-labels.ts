import {
  isReservedKvLabelKey,
  isValidKvLabelKey,
  parseLabelFilterExpr,
} from "./headless/labels.js";
import type { IssueLabel } from "./types/issue.js";

export type AsanaLabelSwatchId =
  | "none"
  | "coral"
  | "orange"
  | "amber"
  | "yellow"
  | "lime"
  | "emerald"
  | "teal"
  | "cyan"
  | "blue"
  | "indigo"
  | "violet"
  | "purple"
  | "fuchsia"
  | "pink"
  | "brown"
  | "slate";

export interface AsanaLabelSwatch {
  id: Exclude<AsanaLabelSwatchId, "none">;
  label: string;
  hex: string;
  dot: string;
  lightBg: string;
  lightBorder: string;
  lightText: string;
  darkBg: string;
  darkBorder: string;
  darkText: string;
}

export const ASANA_LABEL_SWATCHES: readonly AsanaLabelSwatch[] = [
  {
    id: "coral",
    label: "Coral",
    hex: "#e8554e",
    dot: "oklch(0.63 0.21 25)",
    lightBg: "oklch(0.95 0.03 25)",
    lightBorder: "oklch(0.86 0.08 25)",
    lightText: "oklch(0.42 0.17 25)",
    darkBg: "oklch(0.27 0.07 25)",
    darkBorder: "oklch(0.40 0.12 25)",
    darkText: "oklch(0.84 0.11 25)",
  },
  {
    id: "orange",
    label: "Orange",
    hex: "#ed7833",
    dot: "oklch(0.69 0.18 48)",
    lightBg: "oklch(0.95 0.035 50)",
    lightBorder: "oklch(0.87 0.08 50)",
    lightText: "oklch(0.45 0.15 46)",
    darkBg: "oklch(0.28 0.065 48)",
    darkBorder: "oklch(0.42 0.11 48)",
    darkText: "oklch(0.85 0.11 52)",
  },
  {
    id: "amber",
    label: "Gold",
    hex: "#e2a026",
    dot: "oklch(0.75 0.16 78)",
    lightBg: "oklch(0.96 0.04 82)",
    lightBorder: "oklch(0.87 0.09 80)",
    lightText: "oklch(0.46 0.13 74)",
    darkBg: "oklch(0.28 0.06 78)",
    darkBorder: "oklch(0.43 0.10 78)",
    darkText: "oklch(0.87 0.11 82)",
  },
  {
    id: "yellow",
    label: "Yellow",
    hex: "#d2b525",
    dot: "oklch(0.80 0.15 98)",
    lightBg: "oklch(0.96 0.04 98)",
    lightBorder: "oklch(0.88 0.09 98)",
    lightText: "oklch(0.46 0.11 94)",
    darkBg: "oklch(0.28 0.055 98)",
    darkBorder: "oklch(0.43 0.09 98)",
    darkText: "oklch(0.88 0.11 98)",
  },
  {
    id: "lime",
    label: "Lime",
    hex: "#78b833",
    dot: "oklch(0.72 0.17 132)",
    lightBg: "oklch(0.95 0.04 132)",
    lightBorder: "oklch(0.86 0.09 132)",
    lightText: "oklch(0.43 0.13 132)",
    darkBg: "oklch(0.27 0.06 132)",
    darkBorder: "oklch(0.41 0.10 132)",
    darkText: "oklch(0.86 0.12 132)",
  },
  {
    id: "emerald",
    label: "Emerald",
    hex: "#2aa876",
    dot: "oklch(0.67 0.15 162)",
    lightBg: "oklch(0.95 0.035 162)",
    lightBorder: "oklch(0.85 0.08 162)",
    lightText: "oklch(0.41 0.12 162)",
    darkBg: "oklch(0.27 0.055 162)",
    darkBorder: "oklch(0.40 0.095 162)",
    darkText: "oklch(0.85 0.11 162)",
  },
  {
    id: "teal",
    label: "Teal",
    hex: "#209ca3",
    dot: "oklch(0.66 0.12 196)",
    lightBg: "oklch(0.95 0.03 196)",
    lightBorder: "oklch(0.85 0.07 196)",
    lightText: "oklch(0.41 0.10 196)",
    darkBg: "oklch(0.27 0.05 196)",
    darkBorder: "oklch(0.40 0.08 196)",
    darkText: "oklch(0.85 0.09 196)",
  },
  {
    id: "cyan",
    label: "Aqua",
    hex: "#2596d4",
    dot: "oklch(0.66 0.14 232)",
    lightBg: "oklch(0.95 0.03 232)",
    lightBorder: "oklch(0.86 0.075 232)",
    lightText: "oklch(0.42 0.12 232)",
    darkBg: "oklch(0.27 0.055 232)",
    darkBorder: "oklch(0.41 0.09 232)",
    darkText: "oklch(0.85 0.10 232)",
  },
  {
    id: "blue",
    label: "Blue",
    hex: "#3d75e6",
    dot: "oklch(0.60 0.19 260)",
    lightBg: "oklch(0.95 0.03 260)",
    lightBorder: "oklch(0.86 0.08 260)",
    lightText: "oklch(0.42 0.16 260)",
    darkBg: "oklch(0.27 0.07 260)",
    darkBorder: "oklch(0.41 0.12 260)",
    darkText: "oklch(0.84 0.11 260)",
  },
  {
    id: "indigo",
    label: "Indigo",
    hex: "#6366f1",
    dot: "oklch(0.59 0.20 277)",
    lightBg: "oklch(0.95 0.03 277)",
    lightBorder: "oklch(0.86 0.08 277)",
    lightText: "oklch(0.42 0.17 277)",
    darkBg: "oklch(0.27 0.07 277)",
    darkBorder: "oklch(0.41 0.12 277)",
    darkText: "oklch(0.84 0.11 277)",
  },
  {
    id: "violet",
    label: "Lavender",
    hex: "#8b5cf6",
    dot: "oklch(0.61 0.21 293)",
    lightBg: "oklch(0.95 0.03 293)",
    lightBorder: "oklch(0.86 0.08 293)",
    lightText: "oklch(0.42 0.17 293)",
    darkBg: "oklch(0.27 0.07 293)",
    darkBorder: "oklch(0.41 0.12 293)",
    darkText: "oklch(0.84 0.11 293)",
  },
  {
    id: "purple",
    label: "Purple",
    hex: "#a855f7",
    dot: "oklch(0.63 0.22 308)",
    lightBg: "oklch(0.95 0.035 308)",
    lightBorder: "oklch(0.86 0.085 308)",
    lightText: "oklch(0.43 0.18 308)",
    darkBg: "oklch(0.27 0.075 308)",
    darkBorder: "oklch(0.41 0.125 308)",
    darkText: "oklch(0.85 0.115 308)",
  },
  {
    id: "fuchsia",
    label: "Magenta",
    hex: "#d648b8",
    dot: "oklch(0.63 0.22 336)",
    lightBg: "oklch(0.95 0.035 336)",
    lightBorder: "oklch(0.86 0.085 336)",
    lightText: "oklch(0.43 0.17 336)",
    darkBg: "oklch(0.27 0.075 336)",
    darkBorder: "oklch(0.41 0.12 336)",
    darkText: "oklch(0.85 0.11 336)",
  },
  {
    id: "pink",
    label: "Hot Pink",
    hex: "#e64980",
    dot: "oklch(0.64 0.21 358)",
    lightBg: "oklch(0.95 0.03 358)",
    lightBorder: "oklch(0.86 0.08 358)",
    lightText: "oklch(0.43 0.17 358)",
    darkBg: "oklch(0.27 0.07 358)",
    darkBorder: "oklch(0.41 0.12 358)",
    darkText: "oklch(0.85 0.11 358)",
  },
  {
    id: "brown",
    label: "Terracotta",
    hex: "#a66b46",
    dot: "oklch(0.58 0.09 55)",
    lightBg: "oklch(0.95 0.02 55)",
    lightBorder: "oklch(0.86 0.045 55)",
    lightText: "oklch(0.40 0.075 55)",
    darkBg: "oklch(0.27 0.035 55)",
    darkBorder: "oklch(0.40 0.055 55)",
    darkText: "oklch(0.83 0.055 55)",
  },
  {
    id: "slate",
    label: "Cool Gray",
    hex: "#64748b",
    dot: "oklch(0.56 0.03 256)",
    lightBg: "oklch(0.95 0.008 256)",
    lightBorder: "oklch(0.86 0.015 256)",
    lightText: "oklch(0.40 0.025 256)",
    darkBg: "oklch(0.27 0.015 256)",
    darkBorder: "oklch(0.39 0.02 256)",
    darkText: "oklch(0.83 0.02 256)",
  },
] as const;

const SWATCH_MAP = new Map<string, AsanaLabelSwatch>(
  ASANA_LABEL_SWATCHES.map((swatch) => [swatch.id, swatch]),
);

function parseHex6(hex: string): [number, number, number] | null {
  const cleaned = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) return null;
  return [
    Number.parseInt(cleaned.slice(0, 2), 16),
    Number.parseInt(cleaned.slice(2, 4), 16),
    Number.parseInt(cleaned.slice(4, 6), 16),
  ];
}

export function resolveAsanaLabelSwatch(
  colorOrId?: string | null,
): AsanaLabelSwatch | null {
  if (!colorOrId || colorOrId === "none") return null;
  const direct = SWATCH_MAP.get(colorOrId.trim().toLowerCase());
  if (direct) return direct;

  const rgb = parseHex6(colorOrId);
  if (!rgb) return null;

  let best: AsanaLabelSwatch | null = null;
  let bestDist = Infinity;
  for (const swatch of ASANA_LABEL_SWATCHES) {
    const target = parseHex6(swatch.hex);
    if (!target) continue;
    const dr = rgb[0] - target[0];
    const dg = rgb[1] - target[1];
    const db = rgb[2] - target[2];
    const dist = dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
    if (dist < bestDist) {
      bestDist = dist;
      best = swatch;
    }
  }
  return best;
}

export function resolveLabelColorHex(colorOrId: string): string | null {
  const trimmed = colorOrId.trim();
  if (trimmed.toLowerCase() === "none") {
    return "none";
  }
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const swatch = SWATCH_MAP.get(trimmed.toLowerCase());
  return swatch ? swatch.hex : null;
}

export function normalizeLabelNameToKvKey(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/g, "");
  let candidate = (cleaned || "label").slice(0, 64);
  if (isReservedKvLabelKey(candidate)) {
    candidate = `tag-${candidate.slice("paperclip.".length)}`.slice(0, 64);
  }
  if (!isValidKvLabelKey(candidate)) {
    return "label";
  }
  return candidate;
}

export function effectiveLabelCatalogKey(
  label: Pick<IssueLabel, "name"> & { labelKey?: string | null },
): string {
  if (label.labelKey && isValidKvLabelKey(label.labelKey)) {
    return label.labelKey;
  }
  return normalizeLabelNameToKvKey(label.name);
}

/**
 * Merges legacy relational `issue_labels` into `issues.kv_labels`.
 * Rule: if an issue has both a legacy tag and a `kv_labels` entry for the same key,
 * any existing non-empty `kv_labels` value wins over the empty-string tag (`""`).
 */
export function mergeLegacyLabelsIntoKvLabels(
  kvLabels: Record<string, string> | null | undefined,
  legacyLabels: ReadonlyArray<
    Pick<IssueLabel, "name"> & { labelKey?: string | null; labelValue?: string | null }
  >,
): Record<string, string> {
  const base = kvLabels ?? {};
  if (legacyLabels.length === 0) return { ...base };

  const merged: Record<string, string> = {};
  for (const label of legacyLabels) {
    if (label.labelValue != null && label.labelValue !== "") continue;
    const key = effectiveLabelCatalogKey(label);
    const existingVal = Object.prototype.hasOwnProperty.call(base, key)
      ? base[key]
      : undefined;
    if (existingVal !== undefined && existingVal !== "") {
      continue;
    }
    merged[key] = "";
  }
  for (const [k, v] of Object.entries(base)) {
    merged[k] = v;
  }
  return merged;
}

/**
 * Extracts headless/CLI `tagLabels` (`value === ""` non-reserved keys) from unified `kvLabels`.
 */
export function extractTagLabelsFromKvLabels(
  kvLabels: Record<string, string> | null | undefined,
  legacyTagNames?: readonly string[],
): string[] {
  const merged = legacyTagNames?.length
    ? mergeLegacyLabelsIntoKvLabels(
        kvLabels,
        legacyTagNames.map((name) => ({ name })),
      )
    : (kvLabels ?? {});

  const out: string[] = [];
  for (const [key, value] of Object.entries(merged)) {
    if (!isReservedKvLabelKey(key) && value === "") {
      out.push(key);
    }
  }
  return out.sort();
}

/**
 * Projects REST `issue.labels` and `issue.labelIds` (tag catalog rows matching empty-string keys
 * in `kvLabels`, merged with any direct legacy `issue_labels` rows not overridden by a valued KV entry).
 */
export function projectIssueTagLabelsFromCatalog<T extends IssueLabel>(
  kvLabels: Record<string, string> | null | undefined,
  companyCatalog: readonly T[],
  legacyAttachedLabels: readonly T[] = [],
): T[] {
  const effectiveKv = mergeLegacyLabelsIntoKvLabels(kvLabels, legacyAttachedLabels);
  const byId = new Map<string, T>();

  // Preserve direct legacy label rows first when their key still resolves to a tag (`""`).
  for (const legacy of legacyAttachedLabels) {
    if (legacy.labelValue != null && legacy.labelValue !== "") continue;
    const key = effectiveLabelCatalogKey(legacy);
    if (effectiveKv[key] === "") {
      byId.set(legacy.id, legacy);
    }
  }

  // Match any empty-string tag in `kvLabels` against tag rows in the company catalog.
  const catalogTagByKey = new Map<string, T>();
  for (const entry of companyCatalog) {
    if (entry.labelValue != null && entry.labelValue !== "") continue;
    const key = effectiveLabelCatalogKey(entry);
    if (!catalogTagByKey.has(key)) {
      catalogTagByKey.set(key, entry);
    }
  }

  for (const [key, value] of Object.entries(effectiveKv)) {
    if (value !== "" || isReservedKvLabelKey(key)) continue;
    const match = catalogTagByKey.get(key);
    if (match && !byId.has(match.id)) {
      byId.set(match.id, match);
    }
  }

  return Array.from(byId.values());
}

export interface UnifiedLabelCatalogIndex {
  byKey: Map<string, IssueLabel>;
  byKeyValue: Map<string, IssueLabel>;
}

/**
 * Builds an O(1) lookup index over a company's label catalog so repeated pill/picker
 * renders never scan the catalog array inside a loop.
 */
export function buildUnifiedLabelCatalogIndex(
  catalog: readonly IssueLabel[],
): UnifiedLabelCatalogIndex {
  const byKey = new Map<string, IssueLabel>();
  const byKeyValue = new Map<string, IssueLabel>();

  for (const entry of catalog) {
    const entryKey = effectiveLabelCatalogKey(entry);
    const entryVal = entry.labelValue ?? null;
    if (entryVal === null || entryVal === "") {
      if (!byKey.has(entryKey)) byKey.set(entryKey, entry);
    } else {
      const compositeKey = `${entryKey}\0${entryVal}`;
      if (!byKeyValue.has(compositeKey)) byKeyValue.set(compositeKey, entry);
    }
  }

  return { byKey, byKeyValue };
}

export function resolveUnifiedLabelVisualFromIndex(
  index: UnifiedLabelCatalogIndex,
  key: string,
  value: string,
): {
  swatch: AsanaLabelSwatch | null;
  swatchId: AsanaLabelSwatchId;
  displayName: string;
  exactCatalogEntry?: IssueLabel;
  keyCatalogEntry?: IssueLabel;
} {
  const keyCatalogEntry = index.byKey.get(key);
  const exactCatalogEntry =
    value === "" ? keyCatalogEntry : index.byKeyValue.get(`${key}\0${value}`);

  const chosenColor = exactCatalogEntry?.color ?? keyCatalogEntry?.color ?? null;
  const swatch = resolveAsanaLabelSwatch(chosenColor);

  let displayName: string;
  if (value === "") {
    displayName = exactCatalogEntry?.name || keyCatalogEntry?.name || key;
  } else {
    const exactName = exactCatalogEntry?.name;
    const defaultKvName = `${key}=${value}`;
    displayName =
      exactName && exactName !== defaultKvName ? exactName : value;
  }

  return {
    swatch,
    swatchId: swatch?.id ?? "none",
    displayName,
    exactCatalogEntry,
    keyCatalogEntry,
  };
}

/**
 * Resolves the visual style (Asana swatch + human display name + matched catalog entry)
 * for any `(key, value)` pair in `kvLabels` using the company's `IssueLabel[]` catalog.
 */
export function resolveUnifiedLabelVisual(
  catalog: readonly IssueLabel[],
  key: string,
  value: string,
): {
  swatch: AsanaLabelSwatch | null;
  swatchId: AsanaLabelSwatchId;
  displayName: string;
  exactCatalogEntry?: IssueLabel;
  keyCatalogEntry?: IssueLabel;
} {
  return resolveUnifiedLabelVisualFromIndex(
    buildUnifiedLabelCatalogIndex(catalog),
    key,
    value,
  );
}

/**
 * Evaluates either a label catalog UUID (`labelId`) or a KV filter expression
 * (`key`, `key=val`, `key=a|b`) against an issue's unified `kvLabels`.
 */
export function matchesUnifiedIssueLabelFilter(
  issue: {
    kvLabels?: Record<string, string> | null;
    labelIds?: readonly string[] | null;
    labels?: readonly IssueLabel[] | null;
  },
  filterToken: string,
  catalogById?: ReadonlyMap<string, IssueLabel>,
): boolean {
  const trimmed = filterToken.trim();
  if (!trimmed) return true;

  const effectiveKv = mergeLegacyLabelsIntoKvLabels(
    issue.kvLabels,
    issue.labels ?? [],
  );

  // 1. Check if `filterToken` is a catalog label ID.
  const catalogEntry = catalogById?.get(trimmed);
  if (catalogEntry) {
    const key = effectiveLabelCatalogKey(catalogEntry);
    if (catalogEntry.labelValue != null && catalogEntry.labelValue !== "") {
      return effectiveKv[key] === catalogEntry.labelValue;
    }
    return (
      Object.prototype.hasOwnProperty.call(effectiveKv, key) ||
      Boolean(issue.labelIds?.includes(trimmed))
    );
  }

  if (issue.labelIds?.includes(trimmed)) {
    return true;
  }

  // 2. Otherwise evaluate as a channel/KV filter expression (`key`, `key=val`, `key=a|b`).
  try {
    const parsed = parseLabelFilterExpr(trimmed);
    switch (parsed.kind) {
      case "exists":
        return Object.prototype.hasOwnProperty.call(effectiveKv, parsed.key);
      case "equals":
        return effectiveKv[parsed.key] === parsed.value;
      case "in":
        return (
          effectiveKv[parsed.key] !== undefined &&
          parsed.values.includes(effectiveKv[parsed.key]!)
        );
    }
  } catch {
    return false;
  }
}
