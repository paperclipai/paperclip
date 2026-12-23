import { and, asc, eq } from "drizzle-orm";
import {
  assets,
  recordAttachments,
  runnerApiResponseReservations,
  type Db,
} from "@paperclipai/db";
import type {
  CompanyRecord,
  ExportRecordDatabaseInput,
  RecordColumn,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import type { StorageService } from "../../storage/types.js";
import { inUuidArray } from "../../database-id-filter.js";
import { HttpError } from "../../errors.js";
import {
  buildZipBufferAsync,
  MAX_ZIP_ENTRIES,
  type ZipEntryInput,
} from "../../lib/zip-writer.js";
import { filterActorReadableAssetIds } from "../asset-content-access.js";
import {
  toAuthorizationActorForRecords,
  type RecordServiceActor,
} from "./common.js";
import { getDatabase } from "./databases.js";
import { resolveCompanyPrincipalLabels } from "./principal-labels.js";
import {
  buildCsvString,
  buildJsonExportPayload,
  buildOptionLabelMap,
  buildRecordMarkdown,
  deduplicateFilename,
  escapeCsvCell,
  rewriteBundledAssetLinksInMarkdown,
  sanitizeAttachmentFilename,
  sanitizeExportFilename,
  selectExportColumns,
} from "./records-export-formatters.js";
import { queryRecords } from "./records-query.js";
import { shouldRedactQuarantinedRecordForActor } from "./trust-policy.js";

export {
  buildCsvString,
  escapeCsvCell,
  rewriteBundledAssetLinksInMarkdown,
  sanitizeExportFilename,
};

const EXPORT_PAGE_SIZE = 200;
export const MAX_EXPORT_RECORDS = 10_000;
const MAX_EXPORT_TEXT_BYTES = 50 * 1024 * 1024; // 50 MiB across record titles, properties, and bodies
const MAX_EXPORT_SINGLE_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MiB
const MAX_EXPORT_ATTACHMENT_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MiB

export interface ExportRecordDatabaseResult {
  filename: string;
  contentType: string;
  body: Buffer;
  recordCount: number;
  skippedAttachments: number;
}

function collectPrincipalIds(
  recordsList: readonly CompanyRecord[],
  columns: readonly RecordColumn[],
): { userIds: Set<string>; agentIds: Set<string> } {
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

  return { userIds, agentIds };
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

async function bundleRecordAttachments(params: {
  db: Db;
  storage?: StorageService;
  companyId: string;
  databaseId: string;
  safeDbName: string;
  allRecords: readonly CompanyRecord[];
  exportColumns: readonly RecordColumn[];
  recordSlugById: ReadonlyMap<string, string>;
  actor?: RecordServiceActor;
  signal?: AbortSignal;
}) {
  const {
    db,
    storage,
    companyId,
    databaseId,
    safeDbName,
    allRecords,
    exportColumns,
    recordSlugById,
    actor,
    signal,
  } = params;

  const zipEntries: ZipEntryInput[] = [];
  const bundledAttachmentPathsByRecordId = new Map<string, Map<string, string>>();
  const extraAttachmentsByRecordId = new Map<string, RecordHydratedAttachment[]>();
  const exportNotes: string[] = [];
  let skippedAttachments = 0;

  const eligibleRecordIds = allRecords
    .filter((r) => !shouldRedactQuarantinedRecordForActor(r.sourceTrust, actor))
    .map((r) => r.id);

  if (eligibleRecordIds.length === 0) {
    return {
      zipEntries,
      bundledAttachmentPathsByRecordId,
      extraAttachmentsByRecordId,
      exportNotes,
      skippedAttachments,
    };
  }

  const attachmentRows = await db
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
        eq(recordAttachments.databaseId, databaseId),
        inUuidArray(recordAttachments.recordId, eligibleRecordIds),
      ),
    )
    .orderBy(asc(recordAttachments.createdAt), asc(recordAttachments.id));

  const exportedFileColIds = new Set(
    exportColumns.filter((c) => c.kind === "files").map((c) => c.id),
  );

  // Skip attachments bound to hidden/excluded files columns while preserving
  // visible files-column bindings and page-level attachments (`columnId === null`).
  const eligibleAttachmentRows = attachmentRows.filter(
    (row) => row.columnId === null || exportedFileColIds.has(row.columnId),
  );

  if (eligibleAttachmentRows.length === 0) {
    return {
      zipEntries,
      bundledAttachmentPathsByRecordId,
      extraAttachmentsByRecordId,
      exportNotes,
      skippedAttachments,
    };
  }

  // Enforce the exact same asset-content authorization policy as `/api/assets/:id/content`,
  // batched across all candidate assets to avoid N+1 queries while preserving `issue:read`,
  // `runner-api`, draft, and quarantine gates.
  const uniqueAssets = [
    ...new Map(eligibleAttachmentRows.map((row) => [row.asset.id, row.asset])).values(),
  ];
  let readableAssetIds: Set<string>;
  if (actor) {
    readableAssetIds = await filterActorReadableAssetIds(
      db,
      toAuthorizationActorForRecords(actor, companyId),
      companyId,
      uniqueAssets,
    );
  } else {
    const distinctAssetIds = uniqueAssets.map((a) => a.id);
    const reservedRows = await db
      .select({ assetId: runnerApiResponseReservations.assetId })
      .from(runnerApiResponseReservations)
      .where(
        and(
          eq(runnerApiResponseReservations.companyId, companyId),
          inUuidArray(runnerApiResponseReservations.assetId, distinctAssetIds),
        ),
      );
    const reservedRunnerAssetIds = new Set<string>();
    for (const r of reservedRows) {
      if (r.assetId) reservedRunnerAssetIds.add(r.assetId);
    }
    readableAssetIds = new Set<string>();
    for (const asset of uniqueAssets) {
      const parts = asset.objectKey.split("/");
      const ns = parts[1] === "assets" ? parts[2] : parts[1];
      if (ns === "cases" || ns === "runner-api" || reservedRunnerAssetIds.has(asset.id)) {
        continue;
      }
      readableAssetIds.add(asset.id);
    }
  }

  // Reserve ZIP entry slots for the root CSV, every record .md file, and optional _export_notes.txt.
  const maxAttachmentZipEntries = Math.max(
    0,
    MAX_ZIP_ENTRIES - (1 + allRecords.length + 1),
  );
  let totalAttachmentBytes = 0;

  const rowsByRecordId = new Map<string, typeof eligibleAttachmentRows>();
  for (const row of eligibleAttachmentRows) {
    const list = rowsByRecordId.get(row.recordId) ?? [];
    list.push(row);
    rowsByRecordId.set(row.recordId, list);
  }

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

      if (!readableAssetIds.has(asset.id)) {
        continue;
      }

      const displayName = asset.originalFilename || asset.id;
      if (row.columnId === null) {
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

  return {
    zipEntries,
    bundledAttachmentPathsByRecordId,
    extraAttachmentsByRecordId,
    exportNotes,
    skippedAttachments,
  };
}

export async function exportRecordDatabase(params: {
  db: Db;
  storage?: StorageService;
  companyId: string;
  dbRef: string;
  input: ExportRecordDatabaseInput;
  actor?: RecordServiceActor;
  signal?: AbortSignal;
  maxRecords?: number;
}): Promise<ExportRecordDatabaseResult> {
  const {
    db,
    storage,
    companyId,
    dbRef,
    input,
    actor,
    signal,
    maxRecords = MAX_EXPORT_RECORDS,
  } = params;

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
  while (true) {
    if (signal?.aborted) {
      throw new Error("Export aborted");
    }
    const remaining = maxRecords - allRecords.length;
    const pageLimit = Math.min(EXPORT_PAGE_SIZE, Math.max(1, remaining));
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
    if (page.totalCount !== undefined && page.totalCount > maxRecords) {
      throw new HttpError(
        413,
        `Export exceeds the ${maxRecords.toLocaleString("en-US")} record limit. Apply filters or narrow the view and try again.`,
      );
    }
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
    if (allRecords.length >= maxRecords) {
      throw new HttpError(
        413,
        `Export exceeds the ${maxRecords.toLocaleString("en-US")} record limit. Apply filters or narrow the view and try again.`,
      );
    }
    cursor = page.nextCursor;
  }

  // 3. Resolve company-scoped user & agent display labels in one batched wave.
  const { userIds, agentIds } = collectPrincipalIds(allRecords, exportColumns);
  const labels = await resolveCompanyPrincipalLabels(db, companyId, { userIds, agentIds });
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
    const payload = buildJsonExportPayload({
      database,
      exportColumns,
      allRecords,
      optionLabelMaps,
      labels,
      input,
    });
    return {
      filename: `${safeDbName}.json`,
      contentType: "application/json; charset=utf-8",
      body: Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8"),
      recordCount: allRecords.length,
      skippedAttachments: 0,
    };
  }

  // Default: Notion-style `markdown_csv` ZIP archive.
  const usedRecordSlugs = new Set<string>();
  const recordSlugById = new Map<string, string>();
  for (const record of allRecords) {
    const shortId = record.id.replace(/-/g, "").slice(0, 8);
    // Keep UTF-8 byte budget <= 120 so `${titlePart} ${shortId}.md` (and any dedupe suffix)
    // always stays safely under the 255-byte filesystem filename limit.
    const titlePart = sanitizeExportFilename(record.title, "Untitled", 120);
    const baseSlug = deduplicateFilename(`${titlePart} ${shortId}`, usedRecordSlugs);
    recordSlugById.set(record.id, baseSlug);
  }

  const attachmentBundle =
    input.includeContent === "everything" && allRecords.length > 0
      ? await bundleRecordAttachments({
          db,
          storage,
          companyId,
          databaseId: database.id,
          safeDbName,
          allRecords,
          exportColumns,
          recordSlugById,
          actor,
          signal,
        })
      : {
          zipEntries: [] as ZipEntryInput[],
          bundledAttachmentPathsByRecordId: new Map<string, Map<string, string>>(),
          extraAttachmentsByRecordId: new Map<string, RecordHydratedAttachment[]>(),
          exportNotes: [] as string[],
          skippedAttachments: 0,
        };

  // Build CSV at archive root (prefixing bundled attachment paths with `<safeDbName>/` for CSV links).
  const csvAttachmentPathsByRecordId = new Map<string, Map<string, string>>();
  for (const [recordId, map] of attachmentBundle.bundledAttachmentPathsByRecordId.entries()) {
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
      bundledAttachmentPaths: attachmentBundle.bundledAttachmentPathsByRecordId.get(record.id),
      extraAttachments: attachmentBundle.extraAttachmentsByRecordId.get(record.id),
    });
    finalEntries.push({
      name: `${safeDbName}/${slug}.md`,
      data: Buffer.from(md, "utf8"),
      mtime: new Date(record.updatedAt),
    });
  }

  finalEntries.push(...attachmentBundle.zipEntries);

  if (attachmentBundle.exportNotes.length > 0) {
    finalEntries.push({
      name: "_export_notes.txt",
      data: Buffer.from(`${attachmentBundle.exportNotes.join("\n")}\n`, "utf8"),
    });
  }

  return {
    filename: `${safeDbName}.zip`,
    contentType: "application/zip",
    body: await buildZipBufferAsync(finalEntries, signal),
    recordCount: allRecords.length,
    skippedAttachments: attachmentBundle.skippedAttachments,
  };
}
