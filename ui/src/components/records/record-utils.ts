import type { CSSProperties } from "react";
import {
  BUILTIN_RECORD_ID_FILTER_FIELD,
  isRecordIdFilterField,
  RECORD_FILTER_OPERATORS,
  resolveBuiltinRecordIdFilterField,
  type CompanyRecord,
  type RecordColumn,
  type RecordColumnConfig,
  type RecordFilesAcceptKind,
  type RecordFilterClause,
  type RecordFilterOperator,
  type RecordHydratedAttachment,
  type RecordHydratedRelationItem,
  type RecordOptionTone,
  type RecordSelectOption,
  type RecordStatusGroup,
  type RecordView,
  type RecordViewCardLayout,
  type RecordViewCardPreview,
  type RecordViewCardSize,
  type RecordViewLayout,
  type RecordViewOpenMode,
  type RecordViewSettings,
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

export function isImageFilesColumn(
  column: Pick<RecordColumn, "kind" | "config" | "archivedAt">,
): boolean {
  return (
    column.archivedAt == null &&
    column.kind === "files" &&
    column.config?.accept === "images"
  );
}

/**
 * Resolves the default `cardPreview` mode for a Board view when `settings.cardPreview` is unset:
 * - `"files"` if the database has an active image `files` column (`config.accept === "images"`),
 *   or if any active non-documents `files` column has an image attachment on the loaded records.
 * - `"none"` otherwise.
 */
export function resolveDefaultBoardCardPreview(options?: {
  columns?: readonly RecordColumn[] | null;
  records?: readonly CompanyRecord[] | null;
}): RecordViewCardPreview {
  const fileCols = (options?.columns ?? []).filter(
    (col) => col.archivedAt == null && col.kind === "files",
  );
  if (fileCols.length === 0) return "none";
  if (fileCols.some((col) => isImageFilesColumn(col))) {
    return "files";
  }
  const records = options?.records;
  if (!records || records.length === 0) return "none";
  const visualCandidateCols = fileCols.filter((col) => col.config?.accept !== "documents");
  if (visualCandidateCols.length === 0) return "none";
  for (const record of records) {
    for (const col of visualCandidateCols) {
      const items = getRecordAttachmentItems(record, col);
      if (items.some((item) => item.mediaKind === "image")) {
        return "files";
      }
    }
  }
  return "none";
}

export function normalizeRecordViewSettings(
  settings?: RecordViewSettings | null,
  options?: { defaultCardPreview?: RecordViewCardPreview },
): NormalizedRecordViewSettings {
  return {
    showDatabaseTitle: settings?.showDatabaseTitle ?? true,
    wrapContent: settings?.wrapContent ?? false,
    colorColumns: settings?.colorColumns ?? false,
    openMode: settings?.openMode ?? "side_peek",
    cardPreview: settings?.cardPreview ?? options?.defaultCardPreview ?? "none",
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

export interface ParsedAttachmentMetadata {
  role: string | null;
  label: string | null;
  notes: string | null;
  customEntries: Array<[string, string | number | boolean]>;
  hasAny: boolean;
}

export function parseAttachmentMetadata(
  metadata?: RecordHydratedAttachment["metadata"] | null,
): ParsedAttachmentMetadata {
  if (!metadata || typeof metadata !== "object") {
    return { role: null, label: null, notes: null, customEntries: [], hasAny: false };
  }
  let role: string | null = null;
  let label: string | null = null;
  let notes: string | null = null;
  const customEntries: Array<[string, string | number | boolean]> = [];

  for (const [rawKey, rawVal] of Object.entries(metadata)) {
    const key = rawKey.trim();
    if (!key || rawVal === null || rawVal === undefined) continue;
    if (typeof rawVal === "string") {
      const trimmed = rawVal.trim();
      if (!trimmed) continue;
      if (key === "role") {
        role = trimmed;
      } else if (key === "label") {
        label = trimmed;
      } else if (key === "notes") {
        notes = trimmed;
      } else {
        customEntries.push([key, trimmed]);
      }
    } else if (typeof rawVal === "number" || typeof rawVal === "boolean") {
      customEntries.push([key, rawVal]);
    }
  }

  return {
    role,
    label,
    notes,
    customEntries,
    hasAny: Boolean(role || label || notes || customEntries.length > 0),
  };
}

export function formatAttachmentMetadataTooltip(
  attachment: Pick<RecordHydratedAttachment, "filename" | "metadata">,
): string {
  const parsed = parseAttachmentMetadata(attachment.metadata);
  const parts: string[] = [attachment.filename];
  if (parsed.role) parts.push(`Role: ${parsed.role}`);
  if (parsed.label && parsed.label !== attachment.filename) {
    parts.push(`Label: ${parsed.label}`);
  }
  if (parsed.notes) parts.push(parsed.notes);
  for (const [k, v] of parsed.customEntries) {
    parts.push(`${k}: ${String(v)}`);
  }
  return parts.join(" · ");
}

export function getFirstRecordPreviewAttachment(
  record: CompanyRecord,
  columns: readonly RecordColumn[],
): RecordHydratedAttachment | null {
  const fileCols = columns
    .filter((col) => col.archivedAt == null && col.kind === "files")
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const visualPriorityCols = [
    ...fileCols.filter(
      (col) => col.config?.accept === "images" || col.config?.accept === "videos",
    ),
    ...fileCols.filter(
      (col) => col.config?.accept !== "images" && col.config?.accept !== "videos",
    ),
  ];
  let fallback: RecordHydratedAttachment | null = null;
  for (const col of visualPriorityCols) {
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
  crumbs.push(hasDeeper ? { label: "Databases", href: "/databases" } : { label: "Databases" });

  if (options.database) {
    const segments = options.database.path.split("/").filter(Boolean);
    const folderSegments = segments.slice(0, -1);
    for (let i = 0; i < folderSegments.length; i += 1) {
      const prefix = folderSegments.slice(0, i + 1).join("/");
      crumbs.push({
        label: folderSegments[i]!,
        href: `/databases/${prefix}`,
      });
    }
    if (options.recordTitle) {
      crumbs.push({
        label: options.database.name,
        href: `/databases/${options.database.path}`,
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
          : { label: segments[i]!, href: `/databases/${prefix}` },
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

export const RECORD_URL_FILTER_PARAM = "filter";
export const RECORD_URL_FILTER_OVERRIDE_PARAM = "filterOverride";
export const RECORD_URL_ID_PARAM = "id";
export const RECORD_URL_IDS_PARAM = "ids";
export const MAX_URL_FILTER_RECORD_IDS = 100;

const VALID_RECORD_FILTER_OPERATORS = new Set<string>(RECORD_FILTER_OPERATORS);
const UNARY_RECORD_FILTER_OPERATORS = new Set<RecordFilterOperator>([
  "is_empty",
  "is_not_empty",
]);
const ARRAY_RECORD_FILTER_OPERATORS = new Set<RecordFilterOperator>([
  "in",
  "not_in",
]);
const BUILTIN_RECORD_FILTER_FIELDS = new Set([
  "id",
  "recordid",
  "record_id",
  "$recordid",
  "title",
  "recordkey",
  "record_key",
  "createdat",
  "created_at",
  "updatedat",
  "updated_at",
  "haslinkedtasks",
  "has_linked_tasks",
]);
const ID_FILTER_OPERATORS = new Set<RecordFilterOperator>([
  "eq",
  "neq",
  "in",
  "not_in",
]);
const HAS_LINKED_TASKS_OPERATORS = new Set<RecordFilterOperator>([
  "is_empty",
  "is_not_empty",
  "eq",
  "neq",
]);
const BOOLEAN_OPERATORS = new Set<RecordFilterOperator>([
  "is_empty",
  "is_not_empty",
  "eq",
  "neq",
  "in",
  "not_in",
]);
const NUMBER_AND_TIMESTAMP_OPERATORS = new Set<RecordFilterOperator>([
  "is_empty",
  "is_not_empty",
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
]);
const RELATION_AND_MULTI_OPERATORS = new Set<RecordFilterOperator>([
  "is_empty",
  "is_not_empty",
  "eq",
  "neq",
  "contains",
  "not_contains",
  "in",
  "not_in",
]);
const JSON_OPERATORS = new Set<RecordFilterOperator>([
  "is_empty",
  "is_not_empty",
  "eq",
  "neq",
  "contains",
  "not_contains",
]);
const UUID_LIKE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRecordUuidLike(value: string): boolean {
  return UUID_LIKE_RE.test(value.trim());
}

function isTimestampBuiltinField(lowerField: string): boolean {
  return (
    lowerField === "createdat" ||
    lowerField === "created_at" ||
    lowerField === "updatedat" ||
    lowerField === "updated_at"
  );
}

function isOperatorSupportedForField(
  operator: RecordFilterOperator,
  field: string,
  matchedColumn: RecordColumn | undefined,
  columns?: readonly RecordColumn[],
): boolean {
  const lowerField = field.trim().toLowerCase();
  if (isRecordIdFilterField(field, columns)) {
    return ID_FILTER_OPERATORS.has(operator);
  }
  if (lowerField === "haslinkedtasks" || lowerField === "has_linked_tasks") {
    return HAS_LINKED_TASKS_OPERATORS.has(operator);
  }
  if (isTimestampBuiltinField(lowerField)) {
    return NUMBER_AND_TIMESTAMP_OPERATORS.has(operator);
  }
  if (!matchedColumn) return true;
  if (
    matchedColumn.kind === "relation" ||
    matchedColumn.kind === "multi_select" ||
    matchedColumn.kind === "files" ||
    ((matchedColumn.kind === "user" || matchedColumn.kind === "agent") &&
      matchedColumn.config?.multiple === true)
  ) {
    return RELATION_AND_MULTI_OPERATORS.has(operator);
  }
  if (matchedColumn.kind === "number") {
    return NUMBER_AND_TIMESTAMP_OPERATORS.has(operator);
  }
  if (matchedColumn.kind === "boolean") {
    return BOOLEAN_OPERATORS.has(operator);
  }
  if (matchedColumn.kind === "json") {
    return JSON_OPERATORS.has(operator);
  }
  return true;
}

function isValidTimestampValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  return !Number.isNaN(Date.parse(trimmed));
}

export function serializeRecordFilterClause(clause: RecordFilterClause): string {
  const field = clause.field.trim();
  if (UNARY_RECORD_FILTER_OPERATORS.has(clause.operator)) {
    return `${field}:${clause.operator}`;
  }
  if (ARRAY_RECORD_FILTER_OPERATORS.has(clause.operator)) {
    const list = Array.isArray(clause.value) ? clause.value : [clause.value];
    return `${field}:${clause.operator}:${JSON.stringify(list)}`;
  }
  const serializedValue =
    clause.value === undefined || clause.value === null ? "" : String(clause.value);
  return `${field}:${clause.operator}:${serializedValue}`;
}

function coerceFilterScalarValue(
  rawValue: string,
  operator: RecordFilterOperator,
  field: string,
  matchedColumn: RecordColumn | undefined,
  columns?: readonly RecordColumn[],
): { ok: true; value: unknown } | { ok: false } {
  const lowerField = field.trim().toLowerCase();
  if (isRecordIdFilterField(field, columns)) {
    const trimmed = rawValue.trim();
    if (!isRecordUuidLike(trimmed)) return { ok: false };
    return { ok: true, value: trimmed };
  }
  if (
    lowerField === "haslinkedtasks" ||
    lowerField === "has_linked_tasks" ||
    matchedColumn?.kind === "boolean"
  ) {
    const normalized = rawValue.trim().toLowerCase();
    if (normalized === "true") return { ok: true, value: true };
    if (normalized === "false") return { ok: true, value: false };
    return { ok: false };
  }
  if (matchedColumn?.kind === "number") {
    const trimmed = rawValue.trim();
    if (!trimmed) return { ok: false };
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return { ok: false };
    return { ok: true, value: num };
  }
  if (
    isTimestampBuiltinField(lowerField) ||
    (matchedColumn?.kind === "date" &&
      operator !== "contains" &&
      operator !== "not_contains")
  ) {
    if (!isValidTimestampValue(rawValue)) return { ok: false };
    return { ok: true, value: rawValue.trim() };
  }
  return { ok: true, value: rawValue };
}

export function parseRecordFilterParam(
  raw: string,
  columns?: readonly RecordColumn[],
): RecordFilterClause | null {
  const trimmed = raw.trim();
  const firstColon = trimmed.indexOf(":");
  if (firstColon <= 0) return null;

  const field = trimmed.slice(0, firstColon).trim();
  if (!field) return null;
  const lowerField = field.toLowerCase();

  const matchedColumn = columns?.find(
    (col) => col.id === field || col.key.toLowerCase() === lowerField,
  );
  const resolvedField = isRecordIdFilterField(field, columns)
    ? resolveBuiltinRecordIdFilterField(columns)
    : field;
  if (columns && !matchedColumn && !BUILTIN_RECORD_FILTER_FIELDS.has(lowerField)) {
    return null;
  }

  const rest = trimmed.slice(firstColon + 1);
  const secondColon = rest.indexOf(":");

  if (secondColon === -1) {
    const operator = rest.trim() as RecordFilterOperator;
    if (!UNARY_RECORD_FILTER_OPERATORS.has(operator)) return null;
    if (!isOperatorSupportedForField(operator, field, matchedColumn, columns)) return null;
    return { field: resolvedField, operator };
  }

  const operator = rest.slice(0, secondColon).trim() as RecordFilterOperator;
  if (!VALID_RECORD_FILTER_OPERATORS.has(operator)) return null;
  if (!isOperatorSupportedForField(operator, field, matchedColumn, columns)) return null;
  if (UNARY_RECORD_FILTER_OPERATORS.has(operator)) {
    return { field: resolvedField, operator };
  }

  const rawValue = rest.slice(secondColon + 1);
  if (!rawValue) return null;

  if (ARRAY_RECORD_FILTER_OPERATORS.has(operator)) {
    let rawItems: unknown[];
    if (rawValue.trim().startsWith("[")) {
      try {
        const parsed = JSON.parse(rawValue);
        if (!Array.isArray(parsed) || parsed.length === 0) return null;
        rawItems = parsed;
      } catch {
        return null;
      }
    } else {
      const parts = rawValue
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (parts.length === 0) return null;
      rawItems = parts;
    }

    const coercedItems: unknown[] = [];
    for (const item of rawItems) {
      if (item === null || item === undefined) continue;
      const coerced = coerceFilterScalarValue(
        String(item),
        operator,
        field,
        matchedColumn,
        columns,
      );
      if (!coerced.ok) return null;
      coercedItems.push(coerced.value);
    }
    if (coercedItems.length === 0) return null;
    return { field: resolvedField, operator, value: coercedItems };
  }

  const coerced = coerceFilterScalarValue(rawValue, operator, field, matchedColumn, columns);
  if (!coerced.ok) return null;
  return { field: resolvedField, operator, value: coerced.value };
}

export function recordFilterClauseKey(
  clause: RecordFilterClause,
  columns?: readonly RecordColumn[],
): string {
  const trimmedField = clause.field.trim();
  const lowerField = trimmedField.toLowerCase();
  if (isRecordIdFilterField(trimmedField, columns)) {
    return `${BUILTIN_RECORD_ID_FILTER_FIELD}|${clause.operator}|${JSON.stringify(clause.value ?? null)}`;
  }
  const matchedColumn = columns?.find(
    (col) => col.id === trimmedField || col.key.toLowerCase() === lowerField,
  );
  const canonicalField = matchedColumn?.id ?? lowerField;
  return `${canonicalField}|${clause.operator}|${JSON.stringify(clause.value ?? null)}`;
}

export function collectUrlRecordIds(rawIds: readonly string[]): {
  ids: string[];
  truncated: boolean;
} {
  const validIds: string[] = [];
  const seenIds = new Set<string>();
  for (const rawId of rawIds) {
    for (const part of rawId.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || !isRecordUuidLike(trimmed) || seenIds.has(trimmed)) continue;
      if (validIds.length >= MAX_URL_FILTER_RECORD_IDS) {
        return { ids: validIds, truncated: true };
      }
      seenIds.add(trimmed);
      validIds.push(trimmed);
    }
  }
  return { ids: validIds, truncated: false };
}

export function normalizeUrlRecordIds(rawIds: readonly string[]): string[] {
  return collectUrlRecordIds(rawIds).ids;
}

export function parseRecordFiltersFromSearchParams(
  searchParams: URLSearchParams,
  columns?: readonly RecordColumn[],
): RecordFilterClause[] {
  const rawValues = searchParams.getAll(RECORD_URL_FILTER_PARAM);
  const rawIdValues = [
    ...searchParams.getAll(RECORD_URL_IDS_PARAM),
    ...searchParams.getAll(RECORD_URL_ID_PARAM),
  ];
  if (rawValues.length === 0 && rawIdValues.length === 0) return [];
  const seen = new Set<string>();
  const out: RecordFilterClause[] = [];

  if (rawIdValues.length > 0) {
    const ids = normalizeUrlRecordIds(rawIdValues);
    if (ids.length > 0) {
      const idField = resolveBuiltinRecordIdFilterField(columns);
      const clause: RecordFilterClause =
        ids.length === 1
          ? { field: idField, operator: "eq", value: ids[0]! }
          : { field: idField, operator: "in", value: ids };
      seen.add(recordFilterClauseKey(clause, columns));
      out.push(clause);
    }
  }

  for (const raw of rawValues) {
    const parsed = parseRecordFilterParam(raw, columns);
    if (!parsed) continue;
    const key = recordFilterClauseKey(parsed, columns);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

export function mergeRecordFilterClauses(
  baseFilters: readonly RecordFilterClause[],
  extraFilters: readonly RecordFilterClause[],
  columns?: readonly RecordColumn[],
): RecordFilterClause[] {
  if (extraFilters.length === 0) return [...baseFilters];
  if (baseFilters.length === 0) return [...extraFilters];
  const seen = new Set(baseFilters.map((clause) => recordFilterClauseKey(clause, columns)));
  const merged = [...baseFilters];
  for (const clause of extraFilters) {
    const key = recordFilterClauseKey(clause, columns);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(clause);
  }
  return merged;
}

export function buildRecordDatabaseHref(
  databasePath: string,
  options?: {
    view?: string | null;
    filters?: readonly RecordFilterClause[];
    ids?: readonly string[];
    overrideFilters?: boolean;
  },
): string {
  const normalizedPath = databasePath.replace(/^\/+|\/+$/g, "");
  const params = new URLSearchParams();
  if (options?.view) {
    params.set("view", options.view);
  }
  const { ids: validIds, truncated: idsTruncated } = collectUrlRecordIds(options?.ids ?? []);
  const appliedIds = !idsTruncated && validIds.length > 0;
  if (appliedIds) {
    params.set(RECORD_URL_IDS_PARAM, validIds.join(","));
  }
  for (const clause of options?.filters ?? []) {
    params.append(RECORD_URL_FILTER_PARAM, serializeRecordFilterClause(clause));
  }
  if (
    options?.overrideFilters &&
    (!idsTruncated || (options?.filters?.length ?? 0) > 0)
  ) {
    params.set(RECORD_URL_FILTER_OVERRIDE_PARAM, "1");
  }
  const qs = params.toString();
  return `/databases/${normalizedPath}${qs ? `?${qs}` : ""}`;
}
