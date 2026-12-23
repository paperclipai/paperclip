import { and, asc, eq, inArray } from "drizzle-orm";
import {
  agents,
  assets,
  authUsers,
  recordAttachments,
  runnerApiResponseReservations,
  type Db,
} from "@paperclipai/db";
import type {
  CompanyRecord,
  ExportRecordDatabaseInput,
  RecordColumn,
  RecordDatabaseDetail,
  RecordHydratedAttachment,
  RecordSelectOption,
} from "@paperclipai/shared";
import type { StorageService } from "../../storage/types.js";
import { inUuidArray } from "../../database-id-filter.js";
import { HttpError } from "../../errors.js";
import {
  buildZipBufferAsync,
  MAX_ZIP_ENTRIES,
  type ZipEntryInput,
} from "../../lib/zip-writer.js";
import type { RecordServiceActor } from "./common.js";
import { getDatabase } from "./databases.js";
import { queryRecords } from "./records-query.js";
import { shouldRedactQuarantinedRecordForActor } from "./trust-policy.js";

const EXPORT_PAGE_SIZE = 200;
const MAX_EXPORT_RECORDS = 10_000;
const MAX_EXPORT_TEXT_BYTES = 50 * 1024 * 1024; // 50 MiB across record titles, properties, and bodies
const MAX_EXPORT_SINGLE_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MiB
const MAX_EXPORT_ATTACHMENT_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MiB
const CSV_FORMULA_CHARS = /^[=+\-@\t\r\0]/;

export interface ExportRecordDatabaseResult {
  filename: string;
  contentType: string;
  body: Buffer;
  recordCount: number;
  skippedAttachments: number;
}

interface LabelLookup {
  users: Map<string, string>;
  agents: Map<string, string>;
}

/**
 * Sanitizes a database or record title for safe use as a cross-platform filename
 * or ZIP folder segment. Never emits path separators or `..`.
 */
export function sanitizeExportFilename(raw: string, fallback: string, maxLength = 80): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim();
  if (!cleaned) return fallback;
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= maxLength) return cleaned;
  return codePoints.slice(0, maxLength).join("").trim() || fallback;
}

function sanitizeAttachmentFilename(raw: string, fallback: string): string {
  const base = raw.split(/[\\/]/).pop() ?? raw;
  const lastDot = base.lastIndexOf(".");
  if (lastDot > 0 && lastDot < base.length - 1) {
    const stem = sanitizeExportFilename(base.slice(0, lastDot), fallback, 80);
    const ext = base
      .slice(lastDot + 1)
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 16);
    return ext ? `${stem}.${ext}` : stem;
  }
  return sanitizeExportFilename(base, fallback, 96);
}

function deduplicateFilename(desired: string, usedLower: Set<string>): string {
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

export function escapeCsvCell(value: string): string {
  // Neutralize spreadsheet formula prefixes (matching server/src/routes/activity.ts)
  // before RFC 4180 quoting so untrusted record values cannot execute formulas in Excel/Sheets.
  const safe = CSV_FORMULA_CHARS.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function buildOptionLabelMap(column: RecordColumn): Map<string, string> {
  const map = new Map<string, string>();
  const options = (column.config?.options ?? []) as RecordSelectOption[];
  for (const opt of options) {
    map.set(opt.id, opt.label);
    map.set(opt.key, opt.label);
  }
  return map;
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

function formatCellValue(params: {
  record: CompanyRecord;
  column: RecordColumn;
  optionLabels: ReadonlyMap<string, string>;
  labels: LabelLookup;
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

async function resolvePrincipalLabels(
  db: Db,
  companyId: string,
  recordsList: readonly CompanyRecord[],
  columns: readonly RecordColumn[],
): Promise<LabelLookup> {
  const userIds = new Set<string>();
  const agentIds = new Set<string>();

  const userCols = columns.filter((c) => c.kind === "user");
  const agentCols = columns.filter((c) => c.kind === "agent");

  for (const rec of recordsList) {
    for (const col of userCols) {
      const val = rec.properties?.[col.key];
      if (typeof val === "string" && val.length > 0) userIds.add(val);
      else if (Array.isArray(val)) {
        for (const v of val) {
          if (typeof v === "string" && v.length > 0) userIds.add(v);
        }
      }
    }
    for (const col of agentCols) {
      const val = rec.properties?.[col.key];
      if (typeof val === "string" && val.length > 0) agentIds.add(val);
      else if (Array.isArray(val)) {
        for (const v of val) {
          if (typeof v === "string" && v.length > 0) agentIds.add(v);
        }
      }
    }
  }

  const [userRows, agentRows] = await Promise.all([
    userIds.size > 0
      ? db
          .select({ id: authUsers.id, name: authUsers.name, email: authUsers.email })
          .from(authUsers)
          .where(inArray(authUsers.id, [...userIds]))
      : Promise.resolve([]),
    agentIds.size > 0
      ? db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, [...agentIds])))
      : Promise.resolve([]),
  ]);

  const usersMap = new Map<string, string>();
  for (const u of userRows) {
    usersMap.set(u.id, u.name?.trim() || u.email || u.id);
  }
  const agentsMap = new Map<string, string>();
  for (const a of agentRows) {
    agentsMap.set(a.id, a.name?.trim() || a.id);
  }
  return { users: usersMap, agents: agentsMap };
}

function selectExportColumns(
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

function buildCsvString(params: {
  database: RecordDatabaseDetail;
  columns: readonly RecordColumn[];
  recordsList: readonly CompanyRecord[];
  optionLabelMaps: ReadonlyMap<string, Map<string, string>>;
  labels: LabelLookup;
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
  const lines: string[] = [headers.map(escapeCsvCell).join(",")];

  for (const record of recordsList) {
    const bundledMap = bundledAttachmentPathsByRecordId?.get(record.id);
    const cells = [
      record.title,
      ...columns.map((column) =>
        formatCellValue({
          record,
          column,
          optionLabels: optionLabelMaps.get(column.id) ?? new Map(),
          labels,
          mode: "csv",
          bundledAttachmentPaths: bundledMap,
        }),
      ),
    ];
    lines.push(cells.map(escapeCsvCell).join(","));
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

function buildRecordMarkdown(params: {
  record: CompanyRecord;
  columns: readonly RecordColumn[];
  optionLabelMaps: ReadonlyMap<string, Map<string, string>>;
  labels: LabelLookup;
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

async function readStreamWithLimit(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    if (signal?.aborted) {
      throw new Error("Export aborted");
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export async function exportRecordDatabase(params: {
  db: Db;
  storage?: StorageService;
  companyId: string;
  dbRef: string;
  input: ExportRecordDatabaseInput;
  actor?: RecordServiceActor;
  signal?: AbortSignal;
}): Promise<ExportRecordDatabaseResult> {
  const { db, storage, companyId, dbRef, input, actor, signal } = params;

  // 1. Resolve database & enforce read permission.
  const database = await getDatabase(
    db,
    companyId,
    dbRef,
    { includeArchivedColumns: false },
    actor,
  );

  const exportColumns = selectExportColumns(database, input);
  const includeBody = input.format !== "csv";
  const applyViewFilters = input.viewScope === "current_view";

  // 2. Paginate records via queryRecords (preserves permissions, filters, sorts, quarantine redaction).
  const allRecords: CompanyRecord[] = [];
  let accumulatedTextBytes = 0;
  let cursor: string | undefined;
  while (allRecords.length < MAX_EXPORT_RECORDS) {
    if (signal?.aborted) {
      throw new Error("Export aborted");
    }
    const remaining = MAX_EXPORT_RECORDS - allRecords.length;
    const pageLimit = Math.min(EXPORT_PAGE_SIZE, remaining);
    const page = await queryRecords(
      db,
      companyId,
      database.id,
      {
        search: applyViewFilters ? input.search : undefined,
        filters: applyViewFilters ? (input.filters ?? []) : [],
        sorts:
          applyViewFilters && input.sorts && input.sorts.length > 0
            ? input.sorts
            : [{ field: "position", direction: "asc" }],
        includeBody,
        includeArchived: input.includeArchived ?? false,
        limit: pageLimit,
        cursor,
      },
      actor,
    );
    for (const rec of page.records) {
      accumulatedTextBytes +=
        Buffer.byteLength(rec.title, "utf8") +
        (typeof rec.body === "string" ? Buffer.byteLength(rec.body, "utf8") : 0) +
        Buffer.byteLength(JSON.stringify(rec.properties ?? {}), "utf8");
      if (accumulatedTextBytes > MAX_EXPORT_TEXT_BYTES) {
        throw new HttpError(
          413,
          "Export exceeds the 50 MiB record text limit. Apply filters or narrow the view and try again.",
        );
      }
      allRecords.push(rec);
    }
    if (!page.nextCursor || page.records.length === 0) break;
    cursor = page.nextCursor;
  }

  // 3. Resolve user & agent display labels in one batched wave.
  const labels = await resolvePrincipalLabels(db, companyId, allRecords, exportColumns);
  const optionLabelMaps = new Map<string, Map<string, string>>();
  for (const col of exportColumns) {
    if (col.kind === "select" || col.kind === "multi_select" || col.kind === "status") {
      optionLabelMaps.set(col.id, buildOptionLabelMap(col));
    }
  }

  const safeDbName = sanitizeExportFilename(database.name, "database");

  // 4. Format output.
  if (input.format === "csv") {
    const csv = buildCsvString({
      database,
      columns: exportColumns,
      recordsList: allRecords,
      optionLabelMaps,
      labels,
    });
    return {
      filename: `${safeDbName}.csv`,
      contentType: "text/csv; charset=utf-8",
      body: Buffer.from(csv, "utf8"),
      recordCount: allRecords.length,
      skippedAttachments: 0,
    };
  }

  if (input.format === "json") {
    const payload = {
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
    return {
      filename: `${safeDbName}.json`,
      contentType: "application/json; charset=utf-8",
      body: Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8"),
      recordCount: allRecords.length,
      skippedAttachments: 0,
    };
  }

  // Default: Notion-style `markdown_csv` ZIP archive.
  const zipEntries: ZipEntryInput[] = [];
  const usedRecordSlugs = new Set<string>();
  const recordSlugById = new Map<string, string>();

  for (const record of allRecords) {
    const shortId = record.id.replace(/-/g, "").slice(0, 8);
    const titlePart = sanitizeExportFilename(record.title, "Untitled", 64);
    const baseSlug = deduplicateFilename(`${titlePart} ${shortId}`, usedRecordSlugs);
    recordSlugById.set(record.id, baseSlug);
  }

  const bundledAttachmentPathsByRecordId = new Map<string, Map<string, string>>();
  const extraAttachmentsByRecordId = new Map<string, RecordHydratedAttachment[]>();
  const exportNotes: string[] = [];
  let skippedAttachments = 0;

  if (input.includeContent === "everything" && allRecords.length > 0) {
    const eligibleRecordIds = allRecords
      .filter((r) => !shouldRedactQuarantinedRecordForActor(r.sourceTrust, actor))
      .map((r) => r.id);

    const attachmentRows =
      eligibleRecordIds.length > 0
        ? await db
            .select({
              attachmentId: recordAttachments.id,
              recordId: recordAttachments.recordId,
              columnId: recordAttachments.columnId,
              createdAt: recordAttachments.createdAt,
              asset: assets,
            })
            .from(recordAttachments)
            .innerJoin(assets, eq(assets.id, recordAttachments.assetId))
            .where(
              and(
                eq(recordAttachments.companyId, companyId),
                eq(recordAttachments.databaseId, database.id),
                inUuidArray(recordAttachments.recordId, eligibleRecordIds),
              ),
            )
            .orderBy(asc(recordAttachments.createdAt), asc(recordAttachments.id))
        : [];

    // Batched check: exclude any asset reserved as a runner-api response artifact.
    const distinctAssetIds = [...new Set(attachmentRows.map((row) => row.asset.id))];
    const reservedRunnerAssetIds = new Set<string>();
    if (distinctAssetIds.length > 0) {
      const reservedRows = await db
        .select({ assetId: runnerApiResponseReservations.assetId })
        .from(runnerApiResponseReservations)
        .where(
          and(
            eq(runnerApiResponseReservations.companyId, companyId),
            inUuidArray(runnerApiResponseReservations.assetId, distinctAssetIds),
          ),
        );
      for (const r of reservedRows) {
        reservedRunnerAssetIds.add(r.assetId);
      }
    }

    // Reserve ZIP entry slots for the root CSV, every record .md file, and optional _export_notes.txt.
    const maxAttachmentZipEntries = Math.max(
      0,
      MAX_ZIP_ENTRIES - (1 + allRecords.length + 1),
    );
    let totalAttachmentBytes = 0;

    // Group attachments by record to deduplicate filenames per record folder.
    const rowsByRecordId = new Map<string, typeof attachmentRows>();
    for (const row of attachmentRows) {
      const list = rowsByRecordId.get(row.recordId) ?? [];
      list.push(row);
      rowsByRecordId.set(row.recordId, list);
    }

    const exportedFileColIds = new Set(
      exportColumns.filter((c) => c.kind === "files").map((c) => c.id),
    );

    for (const record of allRecords) {
      const rows = rowsByRecordId.get(record.id);
      if (!rows || rows.length === 0) continue;

      const recordSlug = recordSlugById.get(record.id)!;
      const usedFilenames = new Set<string>();
      const pathMap = new Map<string, string>();
      const seenAssetIds = new Set<string>();
      const extras: RecordHydratedAttachment[] = [];

      for (const row of rows) {
        const asset = row.asset;
        if (seenAssetIds.has(asset.id)) continue;
        seenAssetIds.add(asset.id);

        const parts = asset.objectKey.split("/");
        const ns = parts[1] === "assets" ? parts[2] : parts[1];
        if (ns === "cases" || ns === "runner-api" || reservedRunnerAssetIds.has(asset.id)) {
          continue;
        }

        const displayName = asset.originalFilename || asset.id;
        if (!row.columnId || !exportedFileColIds.has(row.columnId)) {
          extras.push({
            id: row.attachmentId,
            assetId: asset.id,
            columnId: row.columnId,
            filename: displayName,
            contentType: asset.contentType,
            byteSize: asset.byteSize,
            mediaKind: "file",
            contentPath: `/api/assets/${asset.id}/content`,
            createdAt: row.createdAt.toISOString(),
          });
        }

        if (zipEntries.length >= maxAttachmentZipEntries) {
          skippedAttachments += 1;
          exportNotes.push(
            `Skipped attachment "${displayName}" on "${record.title}": reached ZIP archive entry limit.`,
          );
          continue;
        }

        if (!storage) {
          skippedAttachments += 1;
          exportNotes.push(
            `Skipped attachment "${displayName}" on "${record.title}": object storage unavailable.`,
          );
          continue;
        }

        if (asset.byteSize > MAX_EXPORT_SINGLE_ATTACHMENT_BYTES) {
          skippedAttachments += 1;
          exportNotes.push(
            `Skipped attachment "${displayName}" on "${record.title}": exceeds 25 MiB single-file export limit.`,
          );
          continue;
        }

        if (totalAttachmentBytes + asset.byteSize > MAX_EXPORT_ATTACHMENT_TOTAL_BYTES) {
          skippedAttachments += 1;
          exportNotes.push(
            `Skipped attachment "${displayName}" on "${record.title}": exceeds 100 MiB total attachment export limit.`,
          );
          continue;
        }

        try {
          const obj = await storage.getObject(companyId, asset.objectKey, { signal });
          const bytes = await readStreamWithLimit(
            obj.stream,
            Math.min(
              MAX_EXPORT_SINGLE_ATTACHMENT_BYTES,
              MAX_EXPORT_ATTACHMENT_TOTAL_BYTES - totalAttachmentBytes,
            ),
            signal,
          );
          if (!bytes) {
            skippedAttachments += 1;
            exportNotes.push(
              `Skipped attachment "${displayName}" on "${record.title}": exceeded export size limit while streaming.`,
            );
            continue;
          }

          totalAttachmentBytes += bytes.length;
          const safeFile = deduplicateFilename(
            sanitizeAttachmentFilename(displayName, "attachment"),
            usedFilenames,
          );
          const relFromRecordMd = `${recordSlug}/${safeFile}`;
          const zipPath = `${safeDbName}/${relFromRecordMd}`;
          zipEntries.push({
            name: zipPath,
            data: bytes,
            mtime: row.createdAt,
          });
          pathMap.set(asset.id, relFromRecordMd);
        } catch (err) {
          if (signal?.aborted) throw err;
          skippedAttachments += 1;
          exportNotes.push(
            `Skipped attachment "${displayName}" on "${record.title}": could not read file from storage.`,
          );
        }
      }

      if (pathMap.size > 0) {
        bundledAttachmentPathsByRecordId.set(record.id, pathMap);
      }
      if (extras.length > 0) {
        extraAttachmentsByRecordId.set(record.id, extras);
      }
    }
  }

  // Build CSV at archive root (prefixing bundled attachment paths with `<safeDbName>/` for CSV links).
  const csvAttachmentPathsByRecordId = new Map<string, Map<string, string>>();
  for (const [recordId, map] of bundledAttachmentPathsByRecordId.entries()) {
    const prefixed = new Map<string, string>();
    for (const [assetId, relPath] of map.entries()) {
      prefixed.set(assetId, `${safeDbName}/${relPath}`);
    }
    csvAttachmentPathsByRecordId.set(recordId, prefixed);
  }

  const csvContent = buildCsvString({
    database,
    columns: exportColumns,
    recordsList: allRecords,
    optionLabelMaps,
    labels,
    bundledAttachmentPathsByRecordId: csvAttachmentPathsByRecordId,
  });

  // Put CSV first in the archive, followed by per-record Markdown pages, then attachments.
  const finalEntries: ZipEntryInput[] = [
    {
      name: `${safeDbName}.csv`,
      data: Buffer.from(csvContent, "utf8"),
    },
  ];

  for (const record of allRecords) {
    if (signal?.aborted) {
      throw new Error("Export aborted");
    }
    const slug = recordSlugById.get(record.id)!;
    const md = buildRecordMarkdown({
      record,
      columns: exportColumns,
      optionLabelMaps,
      labels,
      bundledAttachmentPaths: bundledAttachmentPathsByRecordId.get(record.id),
      extraAttachments: extraAttachmentsByRecordId.get(record.id),
    });
    finalEntries.push({
      name: `${safeDbName}/${slug}.md`,
      data: Buffer.from(md, "utf8"),
      mtime: new Date(record.updatedAt),
    });
  }

  finalEntries.push(...zipEntries);

  if (exportNotes.length > 0) {
    finalEntries.push({
      name: "_export_notes.txt",
      data: Buffer.from(`${exportNotes.join("\n")}\n`, "utf8"),
    });
  }

  return {
    filename: `${safeDbName}.zip`,
    contentType: "application/zip",
    body: await buildZipBufferAsync(finalEntries, signal),
    recordCount: allRecords.length,
    skippedAttachments,
  };
}
