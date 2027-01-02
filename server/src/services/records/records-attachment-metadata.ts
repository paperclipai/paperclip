import { and, eq, or } from "drizzle-orm";
import {
  assets,
  recordAttachments,
  records,
  type Db,
  type RecordColumnRow,
} from "@paperclipai/db";
import {
  mergeRecordAttachmentMetadata,
  normalizeRecordAttachmentMetadata,
  recordAttachmentMetadataSchema,
  type RecordAttachmentMetadataPatch,
  type UpdateRecordAttachmentMetadataResponse,
} from "@paperclipai/shared";
import { badRequest, notFound } from "../../errors.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  isUuid,
  loadDatabasePermissionRows,
  RecordGenerationConflictError,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import { findRecordWithDatabaseByIdOrThrow } from "./records-crud.js";
import { mapHydratedRecordAttachment } from "./records-batch-hydrate-loaders.js";
import {
  hydrateCompanyRecordDetailInTx,
  loadActiveColumnsForDatabase,
} from "./records-hydrate.js";
import { isGenerationCurrent } from "./records-generation.js";
import {
  flushCoordinationUnblocksAfterRecordTx,
  onRecordPatchedInTx,
} from "../coordination/index.js";
import { appendRecordChangeInTx } from "./records-history.js";

export async function updateAttachmentMetadata(params: {
  db: Db;
  companyId: string;
  recordId: string;
  attachmentRef: string;
  columnRef?: string | null;
  metadata: RecordAttachmentMetadataPatch;
  merge?: boolean;
  expectedGeneration?: number;
  actor?: RecordServiceActor;
}): Promise<UpdateRecordAttachmentMetadataResponse> {
  const {
    db,
    companyId,
    recordId,
    attachmentRef,
    columnRef,
    metadata,
    merge = false,
    expectedGeneration,
    actor,
  } = params;

  const decodedRef = decodeRefParam(attachmentRef).trim();
  if (!isUuid(decodedRef)) {
    throw notFound(`Attachment "${attachmentRef}" not found on record`);
  }

  const newlySatisfiedIds: string[] = [];
  const res = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
      { forUpdate: true },
    );
    const permissionRows = await loadDatabasePermissionRows(tx, companyId, databaseRow.id);
    await assertDatabasePermission(tx, databaseRow, actor, "update", permissionRows);
    const activeColumns = await loadActiveColumnsForDatabase(
      tx,
      companyId,
      databaseRow.id,
    );

    if (
      expectedGeneration !== undefined &&
      !(await isGenerationCurrent(tx, recordRow, expectedGeneration))
    ) {
      const currentDetail = await hydrateCompanyRecordDetailInTx({
        tx,
        companyId,
        database: databaseRow,
        recordRow,
        activeColumns,
        actor,
      });
      throw new RecordGenerationConflictError(currentDetail);
    }

    const trimmedColRef = columnRef ? decodeRefParam(columnRef).trim() : "";
    let targetCol: RecordColumnRow | null = null;
    if (trimmedColRef) {
      const matched = activeColumns.find(
        (c) =>
          (isUuid(trimmedColRef) && c.id === trimmedColRef) ||
          c.key === trimmedColRef.toLowerCase(),
      );
      if (!matched || matched.kind !== "files") {
        throw badRequest(`Unknown active "files" column "${trimmedColRef}"`);
      }
      targetCol = matched;
    }

    const matches = await tx
      .select({
        attachment: recordAttachments,
        asset: assets,
      })
      .from(recordAttachments)
      .innerJoin(
        assets,
        and(eq(assets.id, recordAttachments.assetId), eq(assets.companyId, companyId)),
      )
      .where(
        and(
          eq(recordAttachments.companyId, companyId),
          eq(recordAttachments.recordId, recordRow.id),
          or(
            eq(recordAttachments.id, decodedRef),
            eq(recordAttachments.assetId, decodedRef),
          ),
          ...(targetCol ? [eq(recordAttachments.columnId, targetCol.id)] : []),
        ),
      );

    if (matches.length === 0) {
      throw notFound(`Attachment "${attachmentRef}" not found on record`);
    }

    const exactIdMatch = matches.find((m) => m.attachment.id === decodedRef);
    const chosen = exactIdMatch ?? (matches.length === 1 ? matches[0]! : null);
    if (!chosen) {
      throw badRequest(
        `Asset "${attachmentRef}" is attached to multiple columns on this record; specify "column" or the attachment row ID`,
      );
    }

    const fromMetadata = normalizeRecordAttachmentMetadata(chosen.attachment.metadata);
    const nextMetadata = merge
      ? mergeRecordAttachmentMetadata(fromMetadata, metadata)
      : normalizeRecordAttachmentMetadata(metadata);

    const validatedMerged = recordAttachmentMetadataSchema.safeParse(nextMetadata);
    if (!validatedMerged.success) {
      throw badRequest(
        validatedMerged.error.issues[0]?.message ?? "Invalid attachment metadata",
        { code: "invalid_attachment_metadata" },
      );
    }

    const now = new Date();
    const [updatedBinding] = await tx
      .update(recordAttachments)
      .set({ metadata: nextMetadata })
      .where(
        and(
          eq(recordAttachments.id, chosen.attachment.id),
          eq(recordAttachments.companyId, companyId),
        ),
      )
      .returning();

    const [updatedRow] = await tx
      .update(records)
      .set({
        generation: recordRow.generation + 1,
        updatedByUserId: actor?.userId ?? null,
        updatedByAgentId: actor?.agentId ?? null,
        updatedAt: now,
      })
      .where(
        and(
          eq(records.id, recordRow.id),
          eq(records.generation, recordRow.generation),
        ),
      )
      .returning();

    if (!updatedRow) {
      const [freshRow] = await tx
        .select()
        .from(records)
        .where(eq(records.id, recordRow.id))
        .limit(1);
      const currentDetail = await hydrateCompanyRecordDetailInTx({
        tx,
        companyId,
        database: databaseRow,
        recordRow: freshRow ?? recordRow,
        activeColumns,
        actor,
      });
      throw new RecordGenerationConflictError(currentDetail);
    }

    const matchedCol = chosen.attachment.columnId
      ? activeColumns.find((c) => c.id === chosen.attachment.columnId) ?? null
      : null;

    await appendRecordChangeInTx({
      tx,
      companyId,
      databaseId: databaseRow.id,
      recordId: updatedRow.id,
      generation: updatedRow.generation,
      eventKind: "attachments_changed",
      changes: [
        {
          field: "attachments",
          colId: matchedCol?.id ?? null,
          colKey: matchedCol?.key ?? null,
          colName: matchedCol?.name ?? null,
          added: [],
          removed: [],
          updated: [
            {
              assetId: chosen.asset.id,
              filename: chosen.asset.originalFilename ?? "attachment",
              fromMetadata,
              toMetadata: nextMetadata,
            },
          ],
        },
      ],
      actor,
      createdAt: now,
    });

    const coord = await onRecordPatchedInTx({
      tx,
      companyId,
      database: databaseRow,
      beforeRow: recordRow,
      afterRow: updatedRow,
      activeColumns,
      afterDocMeta: "unchanged",
    });
    newlySatisfiedIds.push(...coord.newlySatisfiedRecordRequirementIds);

    const detail = await hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database: databaseRow,
      recordRow: updatedRow,
      activeColumns,
      actor,
      permissionRows,
    });

    return {
      attachment: mapHydratedRecordAttachment({
        id: updatedBinding!.id,
        asset: chosen.asset,
        columnId: updatedBinding!.columnId,
        metadata: nextMetadata,
        createdAt: updatedBinding!.createdAt,
      }),
      record: detail,
    };
  });

  await flushCoordinationUnblocksAfterRecordTx({
    db,
    companyId,
    newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
  });
  return res;
}
