import type { CSSProperties } from "react";
import type {
  CompanyRecord,
  RecordColumn,
  RecordColumnConfig,
  RecordFilesAcceptKind,
  RecordHydratedAttachment,
  RecordHydratedRelationItem,
  RecordOptionTone,
  RecordSelectOption,
  RecordStatusGroup,
  RecordView,
  RecordViewCardLayout,
  RecordViewCardPreview,
  RecordViewCardSize,
  RecordViewLayout,
  RecordViewOpenMode,
  RecordViewSettings,
} from "@paperclipai/shared";
import type { Breadcrumb } from "@/context/BreadcrumbContext";
import { formatNumber } from "@/lib/utils";

const TONE_CSS_VAR: Record<RecordOptionTone, string> = {
  neutral: "--status-task-backlog",
  muted: "--status-task-cancelled",
  info: "--status-task-in_progress",
  success: "--status-task-done",
  warning: "--status-task-todo",
  danger: "--status-task-blocked",
  accent: "--status-task-in_review",
};

const GROUP_CSS_VAR: Record<RecordStatusGroup, string> = {
  not_started: "--status-task-backlog",
  active: "--status-task-in_progress",
  done: "--status-task-done",
  cancelled: "--status-task-cancelled",
};

export function recordOptionCssVar(
  option: Pick<RecordSelectOption, "tone"> & {
    key?: string;
    label?: string;
    group?: RecordStatusGroup;
  },
): string {
  if (option.tone && TONE_CSS_VAR[option.tone]) {
    return TONE_CSS_VAR[option.tone];
  }
  const textSignal = `${option.key ?? ""} ${option.label ?? ""}`;
  if (/\breview\b/i.test(textSignal)) {
    return "--status-task-in_review";
  }
  if (/\bblock(?:ed)?\b/i.test(textSignal)) {
    return "--status-task-blocked";
  }
  if (option.group && GROUP_CSS_VAR[option.group]) {
    return GROUP_CSS_VAR[option.group];
  }
  return "--status-task-backlog";
}

export function recordOptionChipStyle(
  option: Pick<RecordSelectOption, "tone"> & { group?: RecordStatusGroup },
): CSSProperties {
  return { "--sc": `var(${recordOptionCssVar(option)})` } as CSSProperties;
}

export function recordBoardGroupPillStyle(
  option: (Pick<RecordSelectOption, "tone"> & { group?: RecordStatusGroup }) | null,
): CSSProperties {
  const cssVar = option ? recordOptionCssVar(option) : "--status-task-backlog";
  return {
    "--sc": `var(${cssVar})`,
    backgroundColor: `color-mix(in oklab, var(${cssVar}) 22%, transparent)`,
    borderColor: `color-mix(in oklab, var(${cssVar}) 34%, transparent)`,
  } as CSSProperties;
}

export function recordBoardLaneSurfaceStyle(
  option: (Pick<RecordSelectOption, "tone"> & { group?: RecordStatusGroup }) | null,
  colorColumns: boolean,
): CSSProperties | undefined {
  if (!colorColumns) return undefined;
  const cssVar = option ? recordOptionCssVar(option) : "--status-task-backlog";
  return {
    "--sc": `var(${cssVar})`,
    backgroundColor: `color-mix(in oklab, var(${cssVar}) 9%, transparent)`,
    borderColor: `color-mix(in oklab, var(${cssVar}) 22%, transparent)`,
  } as CSSProperties;
}

export interface NormalizedRecordViewSettings {
  showDatabaseTitle: boolean;
  wrapContent: boolean;
  colorColumns: boolean;
  openMode: RecordViewOpenMode;
  cardPreview: RecordViewCardPreview;
  cardSize: RecordViewCardSize;
  cardLayout: RecordViewCardLayout;
  hideEmptyGroups: boolean;
}

export function normalizeRecordViewSettings(
  settings?: RecordViewSettings | null,
): NormalizedRecordViewSettings {
  return {
    showDatabaseTitle: settings?.showDatabaseTitle ?? true,
    wrapContent: settings?.wrapContent ?? false,
    colorColumns: settings?.colorColumns ?? false,
    openMode: settings?.openMode ?? "side_peek",
    cardPreview: settings?.cardPreview ?? "none",
    cardSize: settings?.cardSize ?? "medium",
    cardLayout: settings?.cardLayout ?? "list",
    hideEmptyGroups: settings?.hideEmptyGroups ?? false,
  };
}

/**
 * Resolves which columns are shown in a Table or Board view:
 * - Explicit `visibleColumnIds` array (including `[]` from "Hide all") is honored in order.
 * - `null`/`undefined` defaults to all active columns in Table view, and at most 2 concise
 *   non-group, non-relation columns in Board view so Kanban cards stay uncluttered until configured.
 */
export function resolveVisibleColumnsForView(options: {
  activeColumns: readonly RecordColumn[];
  layout: RecordViewLayout;
  visibleColumnIds?: readonly string[] | null;
  groupByColumnId?: string | null;
}): RecordColumn[] {
  const { activeColumns, layout, visibleColumnIds, groupByColumnId } = options;
  if (Array.isArray(visibleColumnIds)) {
    const byId = new Map(activeColumns.map((col) => [col.id, col]));
    const ordered: RecordColumn[] = [];
    for (const id of visibleColumnIds) {
      const col = byId.get(id);
      if (col) ordered.push(col);
    }
    return ordered;
  }

  if (layout === "board") {
    return activeColumns
      .filter(
        (col) =>
          col.id !== groupByColumnId &&
          col.kind !== "relation" &&
          col.kind !== "files" &&
          col.kind !== "json" &&
          !(col.kind === "text" && col.config?.multiline),
      )
      .slice(0, 2);
  }

  return [...activeColumns];
}

export type IndexedRecordOption = RecordSelectOption & { group?: RecordStatusGroup };
export type ColumnOptionsMap = Map<string, Map<string, IndexedRecordOption>>;

/**
 * Builds an O(1) lookup map per column (`column.id -> Map<optionIdOrKeyOrLowerLabel, option>`)
 * once per column schema change so large table/board renders never scan option arrays per cell.
 */
export function buildColumnOptionsIndex(
  columns: readonly RecordColumn[],
  onLookupBuild?: () => void,
): ColumnOptionsMap {
  const index: ColumnOptionsMap = new Map();
  for (const col of columns) {
    if (col.kind !== "select" && col.kind !== "multi_select" && col.kind !== "status") {
      continue;
    }
    const map = new Map<string, IndexedRecordOption>();
    for (const opt of col.config?.options ?? []) {
      onLookupBuild?.();
      map.set(opt.id, opt);
      map.set(opt.key, opt);
      map.set(opt.key.toLowerCase(), opt);
    }
    index.set(col.id, map);
  }
  return index;
}

export function resolveIndexedOption(
  columnOptions: Map<string, IndexedRecordOption> | undefined,
  rawValue: unknown,
): IndexedRecordOption | null {
  if (!columnOptions || typeof rawValue !== "string" || !rawValue) return null;
  return columnOptions.get(rawValue) ?? columnOptions.get(rawValue.toLowerCase()) ?? null;
}

export function getRecordScalarValue(record: CompanyRecord, column: RecordColumn): unknown {
  const raw = record.rawValues?.[column.id];
  if (raw !== undefined) return raw;
  return record.properties?.[column.key];
}

export function getRecordRelationItems(
  record: CompanyRecord,
  column: RecordColumn,
): RecordHydratedRelationItem[] {
  const hydrated = record.relationsByColumnId?.[column.id];
  if (Array.isArray(hydrated)) return hydrated;

  const projected = record.properties?.[column.key];
  if (Array.isArray(projected)) {
    return projected.filter(
      (item): item is RecordHydratedRelationItem =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as RecordHydratedRelationItem).id === "string" &&
        typeof (item as RecordHydratedRelationItem).title === "string",
    );
  }
  if (
    typeof projected === "object" &&
    projected !== null &&
    typeof (projected as RecordHydratedRelationItem).id === "string" &&
    typeof (projected as RecordHydratedRelationItem).title === "string"
  ) {
    return [projected as RecordHydratedRelationItem];
  }
  return [];
}

function isHydratedAttachmentLike(item: unknown): item is RecordHydratedAttachment {
  return (
    typeof item === "object" &&
    item !== null &&
    typeof (item as RecordHydratedAttachment).assetId === "string" &&
    typeof (item as RecordHydratedAttachment).filename === "string" &&
    typeof (item as RecordHydratedAttachment).contentPath === "string"
  );
}

export function getRecordAttachmentItems(
  record: CompanyRecord,
  column: RecordColumn,
): RecordHydratedAttachment[] {
  const hydrated = record.attachmentsByColumnId?.[column.id];
  if (Array.isArray(hydrated)) return hydrated;

  const projected = record.properties?.[column.key];
  if (Array.isArray(projected)) {
    return projected.filter(isHydratedAttachmentLike);
  }
  if (isHydratedAttachmentLike(projected)) {
    return [projected];
  }
  return [];
}

export function getFirstRecordPreviewAttachment(
  record: CompanyRecord,
  columns: readonly RecordColumn[],
): RecordHydratedAttachment | null {
  const fileCols = columns.filter((col) => col.archivedAt == null && col.kind === "files");
  let fallback: RecordHydratedAttachment | null = null;
  for (const col of fileCols) {
    const items = getRecordAttachmentItems(record, col);
    for (const item of items) {
      if (item.mediaKind === "image" || item.mediaKind === "video") {
        return item;
      }
      if (!fallback) {
        fallback = item;
      }
    }
  }
  return fallback;
}

export function formatRecordByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) {
    const rounded = kb >= 10 ? Math.round(kb) : Number(kb.toFixed(1));
    return `${rounded} KB`;
  }
  const mb = kb / 1024;
  const rounded = mb >= 10 ? Math.round(mb) : Number(mb.toFixed(1));
  return `${rounded} MB`;
}

export function acceptAttributeForFilesColumn(
  accept?: RecordFilesAcceptKind | null,
): string | undefined {
  switch (accept) {
    case "images":
      return "image/*";
    case "videos":
      return "video/*";
    case "documents":
      return ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.txt,.md,.csv,application/pdf,text/*";
    default:
      return undefined;
  }
}

export function formatRecordNumber(value: number, config?: RecordColumnConfig | null): string {
  if (!Number.isFinite(value)) return "—";
  const precision =
    typeof config?.precision === "number" && config.precision >= 0 && config.precision <= 8
      ? config.precision
      : undefined;

  if (config?.format === "integer") {
    return formatNumber(Math.round(value), { maximumFractionDigits: 0 });
  }
  if (config?.format === "percent") {
    return `${formatNumber(value, {
      minimumFractionDigits: precision ?? 0,
      maximumFractionDigits: precision ?? 2,
    })}%`;
  }
  if (config?.format === "currency") {
    const code = config.currencyCode && /^[A-Z]{3}$/i.test(config.currencyCode)
      ? config.currencyCode.toUpperCase()
      : "USD";
    return value.toLocaleString("en-US", {
      style: "currency",
      currency: code,
      ...(precision !== undefined
        ? { minimumFractionDigits: precision, maximumFractionDigits: precision }
        : {}),
    });
  }
  return formatNumber(
    value,
    precision !== undefined
      ? { minimumFractionDigits: precision, maximumFractionDigits: precision }
      : undefined,
  );
}

export function slugifyPathSegment(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

export function splitDatabaseFolderAndLeaf(path: string): {
  folder: string;
  leaf: string;
} {
  const trimmed = path.trim().replace(/^\/+|\/+$/g, "");
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length <= 1) {
    return { folder: "", leaf: segments[0] ?? "" };
  }
  return {
    folder: segments.slice(0, -1).join("/"),
    leaf: segments[segments.length - 1] ?? "",
  };
}

export function buildRecordBreadcrumbs(options: {
  folderPrefix?: string | null;
  database?: { path: string; name: string } | null;
  recordTitle?: string | null;
}): Breadcrumb[] {
  const crumbs: Breadcrumb[] = [];
  const hasDeeper = Boolean(options.folderPrefix || options.database || options.recordTitle);
  crumbs.push(hasDeeper ? { label: "Databases", href: "/records" } : { label: "Databases" });

  if (options.database) {
    const segments = options.database.path.split("/").filter(Boolean);
    const folderSegments = segments.slice(0, -1);
    for (let i = 0; i < folderSegments.length; i += 1) {
      const prefix = folderSegments.slice(0, i + 1).join("/");
      crumbs.push({
        label: folderSegments[i]!,
        href: `/records/${prefix}`,
      });
    }
    if (options.recordTitle) {
      crumbs.push({
        label: options.database.name,
        href: `/records/${options.database.path}`,
      });
      crumbs.push({ label: options.recordTitle });
    } else {
      crumbs.push({ label: options.database.name });
    }
    return crumbs;
  }

  if (options.folderPrefix) {
    const segments = options.folderPrefix.split("/").filter(Boolean);
    for (let i = 0; i < segments.length; i += 1) {
      const prefix = segments.slice(0, i + 1).join("/");
      const isLast = i === segments.length - 1;
      crumbs.push(
        isLast
          ? { label: segments[i]! }
          : { label: segments[i]!, href: `/records/${prefix}` },
      );
    }
  }

  return crumbs;
}

export function safeExternalHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export type ResolvedRecordDatabaseView =
  | { kind: "saved"; view: RecordView; token: string }
  | { kind: "fallback"; layout: RecordViewLayout; token: RecordViewLayout };

const LAST_RECORD_DATABASE_VIEW_KEY_PREFIX = "paperclip:record-database-view:";

export function readLastRecordDatabaseView(databaseId: string): string | null {
  if (typeof window === "undefined" || !databaseId) return null;
  try {
    const raw = window.localStorage.getItem(`${LAST_RECORD_DATABASE_VIEW_KEY_PREFIX}${databaseId}`);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function persistLastRecordDatabaseView(databaseId: string, viewToken: string): void {
  if (typeof window === "undefined" || !databaseId || !viewToken) return;
  try {
    window.localStorage.setItem(`${LAST_RECORD_DATABASE_VIEW_KEY_PREFIX}${databaseId}`, viewToken);
  } catch {
    // Ignore storage failures.
  }
}

function matchRecordDatabaseViewToken(
  token: string | null | undefined,
  savedViews: readonly RecordView[],
): ResolvedRecordDatabaseView | null {
  const normalized = token?.trim();
  if (!normalized) return null;
  const saved = savedViews.find((view) => view.id === normalized);
  if (saved) {
    return { kind: "saved", view: saved, token: saved.id };
  }
  if (normalized === "table" || normalized === "board") {
    return { kind: "fallback", layout: normalized, token: normalized };
  }
  return null;
}

export function resolveRecordDatabaseView(options: {
  urlViewParam: string | null | undefined;
  storedViewToken: string | null | undefined;
  savedViews: readonly RecordView[];
}): ResolvedRecordDatabaseView {
  const fromUrl = matchRecordDatabaseViewToken(options.urlViewParam, options.savedViews);
  if (fromUrl) return fromUrl;

  const fromStorage = matchRecordDatabaseViewToken(options.storedViewToken, options.savedViews);
  if (fromStorage) return fromStorage;

  const defaultView =
    options.savedViews.find((view) => view.isDefault) ?? options.savedViews[0] ?? null;
  if (defaultView) {
    return { kind: "saved", view: defaultView, token: defaultView.id };
  }

  return { kind: "fallback", layout: "table", token: "table" };
}
