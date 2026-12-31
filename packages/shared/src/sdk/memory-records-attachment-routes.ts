import { classifyRecordAttachmentMediaKind } from "../records-schema.js";
import type {
  RecordAttachmentMetadata,
  RecordColumn,
  RecordDatabase,
  RecordHydratedAttachment,
  RecordPermissionAction,
} from "../types/records.js";
import {
  mergeRecordAttachmentMetadata,
  normalizeRecordAttachmentMetadata,
  recordAttachmentMetadataSchema,
  updateRecordAttachmentMetadataSchema,
} from "../validators/records.js";
import {
  errRes,
  jsonRes,
  parseWithSchema,
  type MemoryRecordsActor,
  type StoredRecordRow,
} from "./memory-records.js";
import type { MemoryRecordsState } from "./memory-records-state.js";

/**
 * Removes stored per-file metadata entries for any asset IDs that are no longer
 * present in a record's `files` columns, matching server delete-and-reinsert semantics.
 */
export function pruneRemovedRecordAttachmentMeta(
  state: MemoryRecordsState,
  row: StoredRecordRow,
  dbCols: readonly RecordColumn[],
): void {
  for (const col of dbCols) {
    if (col.kind !== "files") continue;
    const raw = row.rawValues[col.id];
    const currentIds = new Set(
      Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string")
        : typeof raw === "string" && raw
          ? [raw]
          : [],
    );
    const prefix = `${row.id}:${col.id}:`;
    for (const key of Array.from(state.recordAttachmentMeta.keys())) {
      if (!key.startsWith(prefix)) continue;
      const assetId = key.slice(prefix.length);
      if (!currentIds.has(assetId)) {
        state.recordAttachmentMeta.delete(key);
      }
    }
  }
}

export function handleMemoryRecordAttachmentRoute(params: {
  state: MemoryRecordsState;
  db: RecordDatabase;
  row: StoredRecordRow;
  recSegments: string[];
  method: string;
  url: URL;
  bodyJson: unknown;
  actor: MemoryRecordsActor;
  assertPermission: (
    db: RecordDatabase,
    actor: MemoryRecordsActor,
    action: RecordPermissionAction,
  ) => Response | null;
}): Response | null {
  const { state, db, row, recSegments, method, url, bodyJson, actor, assertPermission } = params;
  const { ctx, getDbColumns, toRecordDetail } = state;

  // POST /records/:recordId/attachments
  if (recSegments.length === 2 && recSegments[1] === "attachments" && method === "POST") {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    if (!(typeof FormData !== "undefined" && bodyJson instanceof FormData)) {
      return errRes(400, "missing_file", "Expected multipart/form-data with field 'file'");
    }
    const fileEntry = bodyJson.get("file");
    if (!(typeof Blob !== "undefined" && fileEntry instanceof Blob)) {
      return errRes(400, "missing_file", "Missing file field 'file'");
    }
    const rawColumn = bodyJson.get("column");
    const columnRef = typeof rawColumn === "string" && rawColumn.trim() ? rawColumn.trim() : null;
    let parsedMetadata: RecordAttachmentMetadata = {};
    const rawMetadata = bodyJson.get("metadata");
    if (typeof rawMetadata === "string" && rawMetadata.trim()) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawMetadata);
      } catch {
        return errRes(400, "invalid_attachment_metadata", "metadata must be valid JSON");
      }
      const metaParsed = parseWithSchema(recordAttachmentMetadataSchema, decoded);
      if (!metaParsed.ok) return metaParsed.response;
      parsedMetadata = normalizeRecordAttachmentMetadata(metaParsed.data);
    }
    const rawExp = bodyJson.get("expectedGeneration");
    if (typeof rawExp === "string" && rawExp.trim()) {
      const parsedExp = Number(rawExp);
      if (parsedExp !== row.generation) {
        return errRes(
          409,
          "record_generation_conflict",
          `Expected generation ${parsedExp}, but record is at generation ${row.generation}`,
          { record: toRecordDetail(row, actor) },
        );
      }
    }

    const activeCols = getDbColumns(db.id, false);
    const targetCol = columnRef
      ? activeCols.find((c) => c.id === columnRef || c.key === columnRef.toLowerCase())
      : null;
    if (columnRef && !targetCol) {
      return errRes(400, "unknown_column", `Unknown active column "${columnRef}"`);
    }
    if (targetCol && targetCol.kind !== "files") {
      return errRes(422, "invalid_column_kind", `Column "${targetCol.key}" is not a "files" column`);
    }

    const assetId = ctx.nextUuid();
    const ts = ctx.nowIso();
    const filename =
      typeof File !== "undefined" && fileEntry instanceof File && fileEntry.name
        ? fileEntry.name
        : "attachment";
    const contentType = fileEntry.type || "application/octet-stream";
    state.uploadedAssets.set(assetId, {
      assetId,
      filename,
      contentType,
      byteSize: fileEntry.size,
      createdAt: ts,
    });

    const attachment: RecordHydratedAttachment = {
      id: ctx.nextUuid(),
      assetId,
      columnId: targetCol?.id ?? null,
      filename,
      contentType,
      byteSize: fileEntry.size,
      mediaKind: classifyRecordAttachmentMediaKind(contentType),
      contentPath: `/api/assets/${assetId}/content`,
      metadata: parsedMetadata,
      createdAt: ts,
    };

    if (targetCol) {
      const prevRaw = row.rawValues[targetCol.id];
      const prevIds = Array.isArray(prevRaw)
        ? prevRaw.filter((v): v is string => typeof v === "string")
        : [];
      row.rawValues[targetCol.id] =
        targetCol.config.multiple === false ? [assetId] : [...prevIds, assetId];
      pruneRemovedRecordAttachmentMeta(state, row, [targetCol]);
      state.recordAttachmentMeta.set(`${row.id}:${targetCol.id}:${assetId}`, {
        id: attachment.id,
        metadata: parsedMetadata,
        createdAt: ts,
      });
      row.generation += 1;
      row.updatedAt = ts;
      row.updatedByUserId = actor.userId;
      row.updatedByAgentId = actor.agentId;
    } else {
      const list = state.inlineRecordAttachments.get(row.id) ?? [];
      list.push(attachment);
      state.inlineRecordAttachments.set(row.id, list);
    }

    return jsonRes({ attachment, record: toRecordDetail(row, actor) }, 201);
  }

  // PATCH /records/:recordId/attachments/:attachmentId
  if (recSegments.length === 3 && recSegments[1] === "attachments" && method === "PATCH") {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    const parsed = parseWithSchema(updateRecordAttachmentMetadataSchema, bodyJson ?? {});
    if (!parsed.ok) return parsed.response;
    const rawTargetRef = decodeURIComponent(recSegments[2]!).trim();
    const targetRef = rawTargetRef.toLowerCase();
    if (parsed.data.expectedGeneration !== undefined && parsed.data.expectedGeneration !== row.generation) {
      return errRes(
        409,
        "record_generation_conflict",
        `Expected generation ${parsed.data.expectedGeneration}, but record is at generation ${row.generation}`,
        { record: toRecordDetail(row, actor) },
      );
    }

    const activeCols = getDbColumns(db.id, false).filter((c) => c.kind === "files");
    const colRef = parsed.data.column?.trim() || null;
    const matchedCols = colRef
      ? activeCols.filter((c) => c.id === colRef || c.key === colRef.toLowerCase())
      : activeCols;
    if (colRef && matchedCols.length === 0) {
      return errRes(400, "unknown_column", `Unknown active "files" column "${colRef}"`);
    }

    type MatchCandidate =
      | {
          kind: "column";
          col: RecordColumn;
          assetId: string;
          key: string;
          binding: { id: string; metadata: RecordAttachmentMetadata; createdAt: string } | undefined;
          matchedByAttachmentId: boolean;
        }
      | {
          kind: "inline";
          item: RecordHydratedAttachment;
          matchedByAttachmentId: boolean;
        };

    const candidates: MatchCandidate[] = [];
    for (const col of matchedCols) {
      const prevRaw = row.rawValues[col.id];
      const ids = Array.isArray(prevRaw) ? prevRaw.filter((v): v is string => typeof v === "string") : [];
      for (const assetId of ids) {
        const key = `${row.id}:${col.id}:${assetId}`;
        const binding = state.recordAttachmentMeta.get(key);
        const matchedByAttachmentId = binding?.id.toLowerCase() === targetRef;
        const matchedByAssetId = assetId.toLowerCase() === targetRef;
        if (!matchedByAttachmentId && !matchedByAssetId) continue;
        candidates.push({
          kind: "column",
          col,
          assetId,
          key,
          binding,
          matchedByAttachmentId,
        });
      }
    }

    if (!colRef) {
      const inline = state.inlineRecordAttachments.get(row.id) ?? [];
      for (const item of inline) {
        const matchedByAttachmentId = item.id.toLowerCase() === targetRef;
        const matchedByAssetId = item.assetId.toLowerCase() === targetRef;
        if (!matchedByAttachmentId && !matchedByAssetId) continue;
        candidates.push({
          kind: "inline",
          item,
          matchedByAttachmentId,
        });
      }
    }

    const exactIdMatches = candidates.filter((c) => c.matchedByAttachmentId);
    const resolved = exactIdMatches.length > 0 ? exactIdMatches : candidates;

    if (resolved.length === 0) {
      return errRes(404, "attachment_not_found", `Attachment "${rawTargetRef}" not found on record`);
    }
    if (resolved.length > 1) {
      return errRes(
        409,
        "ambiguous_attachment_reference",
        `Multiple attachments match "${rawTargetRef}" on this record; specify "column" or the attachment "id".`,
      );
    }

    const target = resolved[0]!;
    const existingMetadata =
      target.kind === "column" ? (target.binding?.metadata ?? {}) : (target.item.metadata ?? {});
    const nextMetadata = parsed.data.merge
      ? mergeRecordAttachmentMetadata(existingMetadata, parsed.data.metadata)
      : normalizeRecordAttachmentMetadata(parsed.data.metadata);

    const validatedFinal = parseWithSchema(recordAttachmentMetadataSchema, nextMetadata);
    if (!validatedFinal.ok) return validatedFinal.response;

    const ts = ctx.nowIso();
    let updatedAttachment: RecordHydratedAttachment;
    if (target.kind === "column") {
      const nextId = target.binding?.id ?? target.assetId;
      state.recordAttachmentMeta.set(target.key, {
        id: nextId,
        metadata: nextMetadata,
        createdAt: target.binding?.createdAt ?? ts,
      });
      const assetMeta = state.uploadedAssets.get(target.assetId);
      const contentType = assetMeta?.contentType ?? "application/octet-stream";
      updatedAttachment = {
        id: nextId,
        assetId: target.assetId,
        columnId: target.col.id,
        filename: assetMeta?.filename ?? target.assetId,
        contentType,
        byteSize: assetMeta?.byteSize ?? 0,
        mediaKind: classifyRecordAttachmentMediaKind(contentType),
        contentPath: `/api/assets/${target.assetId}/content`,
        metadata: nextMetadata,
        createdAt: target.binding?.createdAt ?? assetMeta?.createdAt ?? ts,
      };
    } else {
      target.item.metadata = nextMetadata;
      updatedAttachment = { ...target.item };
    }

    row.generation += 1;
    row.updatedAt = ts;
    row.updatedByUserId = actor.userId;
    row.updatedByAgentId = actor.agentId;
    return jsonRes({ attachment: updatedAttachment, record: toRecordDetail(row, actor) }, 200);
  }

  // DELETE /records/:recordId/attachments/:assetId
  if (recSegments.length === 3 && recSegments[1] === "attachments" && method === "DELETE") {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    const targetAssetId = decodeURIComponent(recSegments[2]!).toLowerCase();
    const columnRef = url.searchParams.get("column")?.trim() || null;
    const activeCols = getDbColumns(db.id, false).filter((c) => c.kind === "files");
    const colsToCheck = columnRef
      ? activeCols.filter((c) => c.id === columnRef || c.key === columnRef.toLowerCase())
      : activeCols;

    let changed = false;
    for (const col of colsToCheck) {
      const prevRaw = row.rawValues[col.id];
      const prevIds = Array.isArray(prevRaw)
        ? prevRaw.filter((v): v is string => typeof v === "string")
        : [];
      const nextIds = prevIds.filter((id) => id.toLowerCase() !== targetAssetId);
      if (nextIds.length !== prevIds.length) {
        if (col.required && nextIds.length === 0) {
          return errRes(
            400,
            "invalid_record_properties",
            `Column "${col.name}" (${col.key}) is required and cannot be left empty`,
            {
              errors: [
                {
                  path: `properties.${col.key}`,
                  columnKey: col.key,
                  columnId: col.id,
                  code: "required",
                  message: `Column "${col.name}" (${col.key}) is required and cannot be left empty`,
                },
              ],
            },
          );
        }
        changed = true;
        if (nextIds.length === 0) {
          delete row.rawValues[col.id];
        } else {
          row.rawValues[col.id] = nextIds;
        }
      }
    }
    if (changed) {
      pruneRemovedRecordAttachmentMeta(state, row, colsToCheck);
    }
    if (!columnRef) {
      const inline = state.inlineRecordAttachments.get(row.id) ?? [];
      state.inlineRecordAttachments.set(
        row.id,
        inline.filter((item) => item.assetId.toLowerCase() !== targetAssetId),
      );
    }
    if (changed) {
      row.generation += 1;
      row.updatedAt = ctx.nowIso();
      row.updatedByUserId = actor.userId;
      row.updatedByAgentId = actor.agentId;
    }
    return jsonRes(toRecordDetail(row, actor));
  }

  return null;
}
