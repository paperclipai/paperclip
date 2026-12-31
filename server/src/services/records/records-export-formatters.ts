import type {
  CompanyRecord,
  ExportRecordDatabaseInput,
  RecordColumn,
  RecordDatabaseDetail,
  RecordHydratedAttachment,
  RecordSelectOption,
} from "@paperclipai/shared";
import type { PrincipalLabelMaps } from "./principal-labels.js";

const CSV_FORMULA_CHARS = /^[=+\-@\t\r\0]/;
const PLAIN_NUMERIC_CSV_RE = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * Sanitizes a database or record title for safe use as a cross-platform filename
 * or ZIP folder segment. Never emits path separators or `..`, never splits a
 * Unicode code point / surrogate pair, and enforces a UTF-8 byte budget so
 * filenames with multi-byte characters (e.g., emojis) always stay within the
 * 255-byte filesystem limit after suffixes/extensions are appended.
 */
export function sanitizeExportFilename(
  raw: string,
  fallback: string,
  maxBytes = 120,
): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim();
  if (!cleaned) return fallback;
  if (Buffer.byteLength(cleaned, "utf8") <= maxBytes) return cleaned;

  let result = "";
  let usedBytes = 0;
  for (const cp of cleaned) {
    const cpBytes = Buffer.byteLength(cp, "utf8");
    if (usedBytes + cpBytes > maxBytes) break;
    result += cp;
    usedBytes += cpBytes;
  }
  return result.trim() || fallback;
}

export function sanitizeAttachmentFilename(raw: string, fallback: string): string {
  const base = raw.split(/[\\/]/).pop() ?? raw;
  const lastDot = base.lastIndexOf(".");
  if (lastDot > 0 && lastDot < base.length - 1) {
    const stem = sanitizeExportFilename(base.slice(0, lastDot), fallback, 120);
    const ext = base
      .slice(lastDot + 1)
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 16);
    return ext ? `${stem}.${ext}` : stem;
  }
  return sanitizeExportFilename(base, fallback, 140);
}

export function deduplicateFilename(desired: string, usedLower: Set<string>): string {
  const lower = desired.toLowerCase();
  if (!usedLower.has(lower)) {
    usedLower.add(lower);
    return desired;
  }
  const lastDot = desired.lastIndexOf(".");
  const hasExt = lastDot > 0 && lastDot < desired.length - 1;
  const stem = hasExt ? desired.slice(0, lastDot) : desired;
  const ext = hasExt ? desired.slice(lastDot) : "";
  for (let i = 2; i < 10_000; i += 1) {
    const candidate = `${stem} (${i})${ext}`;
    const candidateLower = candidate.toLowerCase();
    if (!usedLower.has(candidateLower)) {
      usedLower.add(candidateLower);
      return candidate;
    }
  }
  const fallback = `${stem}-${Date.now()}${ext}`;
  usedLower.add(fallback.toLowerCase());
  return fallback;
}

/**
 * Escapes a CSV cell per RFC 4180 and neutralizes spreadsheet formula prefixes
 * (`=`, `+`, `-`, `@`, `\t`, `\r`, `\0`) for text-origin cells. Set
 * `skipFormulaEscape: true` for typed numeric/boolean cells so negative numbers
 * like `-100` remain numeric in Excel/Sheets.
 */
export function escapeCsvCell(
  value: string,
  options?: { skipFormulaEscape?: boolean },
): string {
  const safe =
    !options?.skipFormulaEscape && CSV_FORMULA_CHARS.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function buildOptionLabelMap(column: RecordColumn): Map<string, string> {
  const map = new Map<string, string>();
  const options = (column.config?.options ?? []) as RecordSelectOption[];
  for (const opt of options) {
    map.set(opt.id, opt.label);
    map.set(opt.key, opt.label);
  }
  return map;
}

export function selectExportColumns(
  database: RecordDatabaseDetail,
  input: ExportRecordDatabaseInput,
): RecordColumn[] {
  const active = database.columns
    .filter((c) => c.archivedAt == null)
    .slice()
    .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key));

  if (input.viewScope !== "current_view" || !Array.isArray(input.visibleColumnIds)) {
    return active;
  }

  const byId = new Map(active.map((c) => [c.id, c]));
  const ordered: RecordColumn[] = [];
  const seen = new Set<string>();
  for (const colId of input.visibleColumnIds) {
    if (seen.has(colId)) continue;
    const col = byId.get(colId);
    if (col) {
      ordered.push(col);
      seen.add(colId);
    }
  }
  return ordered;
}

function formatNumberForMarkdown(value: number, column: RecordColumn): string {
  const fmt = column.config?.format ?? "plain";
  const precision = column.config?.precision;
  if (fmt === "integer") {
    return Math.round(value).toLocaleString("en-US");
  }
  if (fmt === "percent") {
    return `${precision !== undefined ? value.toFixed(precision) : value}%`;
  }
  if (fmt === "currency") {
    const currency = column.config?.currencyCode || "USD";
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
        ...(precision !== undefined
          ? { minimumFractionDigits: precision, maximumFractionDigits: precision }
          : {}),
      }).format(value);
    } catch {
      return `${currency} ${value}`;
    }
  }
  return precision !== undefined ? value.toFixed(precision) : String(value);
}

export function formatCellValue(params: {
  record: CompanyRecord;
  column: RecordColumn;
  optionLabels: ReadonlyMap<string, string>;
  labels: PrincipalLabelMaps;
  mode: "csv" | "markdown";
  bundledAttachmentPaths?: ReadonlyMap<string, string>;
}): string {
  const { record, column, optionLabels, labels, mode, bundledAttachmentPaths } = params;

  if (column.kind === "relation") {
    const items = record.relationsByColumnId?.[column.id] ?? [];
    return items.map((item) => item.title).filter(Boolean).join(", ");
  }

  if (column.kind === "files") {
    const files = record.attachmentsByColumnId?.[column.id] ?? [];
    if (files.length === 0) return "";
    if (mode === "markdown" && bundledAttachmentPaths) {
      return files
        .map((file) => {
          const relPath = bundledAttachmentPaths.get(file.assetId);
          if (relPath) {
            const encoded = relPath
              .split("/")
              .map((seg) => encodeURIComponent(seg))
              .join("/");
            return `[${file.filename}](${encoded})`;
          }
          return file.filename;
        })
        .join(", ");
    }
    return files
      .map((file) => bundledAttachmentPaths?.get(file.assetId) ?? file.filename)
      .join(", ");
  }

  const value = record.properties?.[column.key];
  if (value === null || value === undefined) return "";

  switch (column.kind) {
    case "text":
    case "url":
    case "email":
      return typeof value === "string" ? value : String(value);
    case "number": {
      const num = typeof value === "number" ? value : Number(value);
      if (Number.isNaN(num)) return String(value);
      return mode === "markdown" ? formatNumberForMarkdown(num, column) : String(num);
    }
    case "boolean":
      return value === true ? "Yes" : value === false ? "No" : "";
    case "select":
    case "status": {
      const key = String(value);
      return optionLabels.get(key) ?? key;
    }
    case "multi_select": {
      const list = Array.isArray(value) ? value : [value];
      return list
        .map((item) => {
          const key = String(item);
          return optionLabels.get(key) ?? key;
        })
        .join(", ");
    }
    case "date": {
      const raw = String(value);
      if (!column.config?.includeTime && /^\d{4}-\d{2}-\d{2}T/.test(raw)) {
        return raw.slice(0, 10);
      }
      return raw;
    }
    case "user": {
      const ids = Array.isArray(value) ? value : [value];
      return ids
        .map((id) => {
          const key = String(id);
          return labels.users.get(key) ?? key;
        })
        .join(", ");
    }
    case "agent": {
      const ids = Array.isArray(value) ? value : [value];
      return ids
        .map((id) => {
          const key = String(id);
          return labels.agents.get(key) ?? key;
        })
        .join(", ");
    }
    case "json":
      return typeof value === "string" ? value : JSON.stringify(value);
    default:
      return typeof value === "string" ? value : JSON.stringify(value);
  }
}

export function buildCsvString(params: {
  database: RecordDatabaseDetail;
  columns: readonly RecordColumn[];
  recordsList: readonly CompanyRecord[];
  optionLabelMaps: ReadonlyMap<string, Map<string, string>>;
  labels: PrincipalLabelMaps;
  bundledAttachmentPathsByRecordId?: ReadonlyMap<string, Map<string, string>>;
}): string {
  const {
    database,
    columns,
    recordsList,
    optionLabelMaps,
    labels,
    bundledAttachmentPathsByRecordId,
  } = params;

  const primaryHeader = database.singularName?.trim() || "Name";
  const headers = [primaryHeader, ...columns.map((c) => c.name)];
  const lines: string[] = [headers.map((h) => escapeCsvCell(h)).join(",")];

  for (const record of recordsList) {
    const bundledMap = bundledAttachmentPathsByRecordId?.get(record.id);
    const encodedCells = [
      escapeCsvCell(record.title),
      ...columns.map((column) => {
        const formatted = formatCellValue({
          record,
          column,
          optionLabels: optionLabelMaps.get(column.id) ?? new Map(),
          labels,
          mode: "csv",
          bundledAttachmentPaths: bundledMap,
        });
        const isSafeNonFormulaPrimitive =
          (column.kind === "number" && PLAIN_NUMERIC_CSV_RE.test(formatted)) ||
          column.kind === "boolean";
        return escapeCsvCell(formatted, { skipFormulaEscape: isSafeNonFormulaPrimitive });
      }),
    ];
    lines.push(encodedCells.join(","));
  }

  // UTF-8 BOM ensures Excel opens non-ASCII characters cleanly without mojibake.
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export function rewriteBundledAssetLinksInMarkdown(
  body: string,
  bundledAttachmentPaths?: ReadonlyMap<string, string>,
): string {
  if (!bundledAttachmentPaths || bundledAttachmentPaths.size === 0) return body;
  return body.replace(
    /\/api\/assets\/([0-9a-f-]{36})\/content(?:\?[^\s)"'>]*)?/gi,
    (match, assetId: string) => {
      const relPath =
        bundledAttachmentPaths.get(assetId) ??
        bundledAttachmentPaths.get(assetId.toLowerCase());
      if (!relPath) return match;
      return relPath
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
    },
  );
}

export function buildRecordMarkdown(params: {
  record: CompanyRecord;
  columns: readonly RecordColumn[];
  optionLabelMaps: ReadonlyMap<string, Map<string, string>>;
  labels: PrincipalLabelMaps;
  bundledAttachmentPaths?: ReadonlyMap<string, string>;
  extraAttachments?: readonly RecordHydratedAttachment[];
}): string {
  const {
    record,
    columns,
    optionLabelMaps,
    labels,
    bundledAttachmentPaths,
    extraAttachments = [],
  } = params;

  const lines: string[] = [`# ${record.title}`, ""];

  const propLines: string[] = [];
  for (const column of columns) {
    const formatted = formatCellValue({
      record,
      column,
      optionLabels: optionLabelMaps.get(column.id) ?? new Map(),
      labels,
      mode: "markdown",
      bundledAttachmentPaths,
    });
    if (formatted.length > 0) {
      // Collapse internal newlines in single-line property header so Notion-style metadata stays clean
      const singleLine = formatted.replace(/\r?\n/g, " ");
      propLines.push(`${column.name}: ${singleLine}`);
    }
  }

  if (extraAttachments.length > 0) {
    const links = extraAttachments.map((att) => {
      const relPath = bundledAttachmentPaths?.get(att.assetId);
      if (relPath) {
        const encoded = relPath
          .split("/")
          .map((seg) => encodeURIComponent(seg))
          .join("/");
        return `[${att.filename}](${encoded})`;
      }
      return att.filename;
    });
    propLines.push(`Attachments: ${links.join(", ")}`);
  }

  if (propLines.length > 0) {
    lines.push(...propLines, "");
  }

  const rawBody = typeof record.body === "string" ? record.body.trim() : "";
  if (rawBody.length > 0) {
    lines.push(rewriteBundledAssetLinksInMarkdown(rawBody, bundledAttachmentPaths), "");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function buildJsonExportPayload(params: {
  database: RecordDatabaseDetail;
  exportColumns: readonly RecordColumn[];
  allRecords: readonly CompanyRecord[];
  optionLabelMaps: ReadonlyMap<string, Map<string, string>>;
  labels: PrincipalLabelMaps;
  input: ExportRecordDatabaseInput;
}) {
  const { database, exportColumns, allRecords, optionLabelMaps, labels, input } = params;
  return {
    exportedAt: new Date().toISOString(),
    viewScope: input.viewScope,
    includeContent: input.includeContent,
    database: {
      id: database.id,
      name: database.name,
      path: database.path,
      description: database.description,
      singularName: database.singularName,
      columns: exportColumns.map((col) => ({
        id: col.id,
        key: col.key,
        name: col.name,
        kind: col.kind,
        required: col.required,
        config: col.config,
      })),
    },
    recordCount: allRecords.length,
    records: allRecords.map((rec) => {
      const formattedProperties: Record<string, string> = {};
      const filteredRawProperties: Record<string, unknown> = {};
      for (const col of exportColumns) {
        formattedProperties[col.key] = formatCellValue({
          record: rec,
          column: col,
          optionLabels: optionLabelMaps.get(col.id) ?? new Map(),
          labels,
          mode: "csv",
        });
        if (rec.properties && Object.prototype.hasOwnProperty.call(rec.properties, col.key)) {
          filteredRawProperties[col.key] = rec.properties[col.key];
        }
      }
      return {
        id: rec.id,
        title: rec.title,
        recordKey: rec.recordKey,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        archivedAt: rec.archivedAt,
        properties: formattedProperties,
        rawProperties: filteredRawProperties,
        body: rec.body ?? null,
      };
    }),
  };
}
