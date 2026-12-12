import { Router, type Request, type Response } from "express";
import { and, eq } from "drizzle-orm";
import multer from "multer";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import {
  createCompanyRecordSchema,
  createRecordColumnSchema,
  createRecordDatabaseSchema,
  createRecordViewSchema,
  getRecordDatabaseQuerySchema,
  linkRecordIssueSchema,
  listCompanyRecordsQuerySchema,
  listRecordDatabasesQuerySchema,
  modifyRecordRelationsSchema,
  putRecordDatabasePermissionsSchema,
  putRecordDocumentBodySchema,
  queryCompanyRecordsSchema,
  renameRecordDatabaseFolderSchema,
  updateCompanyRecordSchema,
  updateRecordColumnSchema,
  updateRecordDatabaseSchema,
  updateRecordViewSchema,
  upsertCompanyRecordSchema,
} from "@paperclipai/shared";
import {
  formatAttachmentSize,
  isAllowedContentType,
  MAX_ATTACHMENT_BYTES,
  normalizeUploadAttachmentContentType,
  SVG_CONTENT_TYPE,
} from "../attachment-types.js";
import { badRequest, notFound, unprocessable } from "../errors.js";
import type { StorageService } from "../storage/types.js";
import {
  assetService,
  authorizationService,
  logActivity,
  RecordGenerationConflictError,
  RecordPropertiesValidationError,
  recordsService,
  resolveRecordServiceActor,
} from "../services/index.js";
import { sanitizeSvgBuffer } from "./assets.js";
import {
  assertAuthenticated,
  assertCompanyAccess,
  getActorInfo,
  hasCompanyAccess,
} from "./authz.js";

function issueLookupCompanyIds(req: Request): string[] | null {
  if (req.actor.type === "agent") {
    return req.actor.companyId ? [req.actor.companyId] : [];
  }
  if (req.actor.type === "board") {
    if (req.actor.source === "local_implicit") return null;
    return req.actor.companyIds ?? [];
  }
  return [];
}

function respondDomainError(res: Response, err: unknown): boolean {
  if (err instanceof RecordGenerationConflictError) {
    res.status(409).json({
      error: "record_generation_conflict",
      code: "record_generation_conflict",
      record: err.record,
    });
    return true;
  }
  if (err instanceof RecordPropertiesValidationError) {
    res.status(400).json({
      error: "invalid_record_properties",
      code: "invalid_record_properties",
      message: err.message,
      errors: err.errors,
      details: err.errors,
    });
    return true;
  }
  return false;
}

export function recordRoutes(db: Db, storage?: StorageService) {
  const router = Router();
  const service = recordsService(db);
  const assets = assetService(db);
  const authz = authorizationService(db);
  const attachmentUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 },
  });

  async function runSingleFileUpload(req: Request, res: Response) {
    await new Promise<void>((resolve, reject) => {
      attachmentUpload.single("file")(req, res, (err: unknown) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  const RUN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  async function logMutation(
    req: Request,
    companyId: string,
    action: string,
    entityType: string,
    entityId: string,
    details?: Record<string, unknown>,
  ) {
    const actor = getActorInfo(req);
    let verifiedRunId: string | null = null;
    if (actor.runId && RUN_UUID_RE.test(actor.runId)) {
      const [existingRun] = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, actor.runId),
            eq(heartbeatRuns.companyId, companyId),
            ...(actor.agentId ? [eq(heartbeatRuns.agentId, actor.agentId)] : []),
          ),
        )
        .limit(1);
      verifiedRunId = existingRun?.id ?? null;
    }
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action,
      entityType,
      entityId,
      agentId: actor.agentId,
      runId: verifiedRunId,
      details,
    });
  }

  // -------------------------------------------------------------------------
  // Databases & Lazy Folders
  // -------------------------------------------------------------------------

  router.get("/companies/:companyId/record-databases", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const query = listRecordDatabasesQuerySchema.parse(req.query);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    res.json(await service.listDatabases(companyId, query, actor));
  });

  router.post("/companies/:companyId/record-databases", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const body = createRecordDatabaseSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const created = await service.createDatabase(companyId, body, actor);
    await logMutation(req, companyId, "record_database.created", "record_database", created.id, {
      path: created.path,
      name: created.name,
      columnCount: created.columns.length,
    });
    res.status(201).json(created);
  });

  // Register BEFORE /:dbRef so "folders/rename" never matches /:dbRef
  router.post("/companies/:companyId/record-databases/folders/rename", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const body = renameRecordDatabaseFolderSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const result = await service.renameFolder(companyId, body, actor);
    await logMutation(
      req,
      companyId,
      "record_database.folder_renamed",
      "record_database_folder",
      result.toPrefix,
      {
        fromPrefix: result.fromPrefix,
        toPrefix: result.toPrefix,
        movedCount: result.movedCount,
      },
    );
    res.json(result);
  });

  router.get("/companies/:companyId/record-databases/:dbRef", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const query = getRecordDatabaseQuerySchema.parse(req.query);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    res.json(await service.getDatabase(companyId, dbRef, query, actor));
  });

  router.patch("/companies/:companyId/record-databases/:dbRef", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const body = updateRecordDatabaseSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const updated = await service.updateDatabase(companyId, dbRef, body, actor);
    await logMutation(req, companyId, "record_database.updated", "record_database", updated.id, {
      path: updated.path,
      fields: Object.keys(body),
      archived: Boolean(updated.archivedAt),
    });
    res.json(updated);
  });

  // -------------------------------------------------------------------------
  // Columns (Live Schema Evolution & Bidirectional Relations)
  // -------------------------------------------------------------------------

  router.post("/companies/:companyId/record-databases/:dbRef/columns", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const body = createRecordColumnSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const result = await service.addColumn(companyId, dbRef, body, actor);
    await logMutation(req, companyId, "record_column.created", "record_column", result.column.id, {
      databaseId: result.database.id,
      databasePath: result.database.path,
      key: result.column.key,
      kind: result.column.kind,
      pairedColumnId: result.pairedColumn?.id ?? null,
    });
    res.status(201).json(result);
  });

  router.patch(
    "/companies/:companyId/record-databases/:dbRef/columns/:colRef",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const dbRef = req.params.dbRef as string;
      const colRef = req.params.colRef as string;
      assertCompanyAccess(req, companyId);
      const body = updateRecordColumnSchema.parse(req.body);
      const actor = await resolveRecordServiceActor(db, req, companyId);
      const result = await service.updateColumn(companyId, dbRef, colRef, body, actor);
      await logMutation(
        req,
        companyId,
        "record_column.updated",
        "record_column",
        result.column.id,
        {
          databaseId: result.database.id,
          databasePath: result.database.path,
          key: result.column.key,
          fields: Object.keys(body),
          archived: Boolean(result.column.archivedAt),
        },
      );
      res.json(result);
    },
  );

  // -------------------------------------------------------------------------
  // Views
  // -------------------------------------------------------------------------

  router.get("/companies/:companyId/record-databases/:dbRef/views", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    res.json(await service.listViews(companyId, dbRef, actor));
  });

  router.post("/companies/:companyId/record-databases/:dbRef/views", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const body = createRecordViewSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const created = await service.createView(companyId, dbRef, body, actor);
    await logMutation(req, companyId, "record_view.created", "record_view", created.id, {
      databaseId: created.databaseId,
      name: created.name,
      layout: created.layout,
    });
    res.status(201).json(created);
  });

  router.patch("/companies/:companyId/record-databases/:dbRef/views/:viewId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    const viewId = req.params.viewId as string;
    assertCompanyAccess(req, companyId);
    const body = updateRecordViewSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const updated = await service.updateView(companyId, dbRef, viewId, body, actor);
    await logMutation(req, companyId, "record_view.updated", "record_view", updated.id, {
      databaseId: updated.databaseId,
      fields: Object.keys(body),
    });
    res.json(updated);
  });

  router.delete(
    "/companies/:companyId/record-databases/:dbRef/views/:viewId",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const dbRef = req.params.dbRef as string;
      const viewId = req.params.viewId as string;
      assertCompanyAccess(req, companyId);
      const actor = await resolveRecordServiceActor(db, req, companyId);
      const deleted = await service.deleteView(companyId, dbRef, viewId, actor);
      await logMutation(req, companyId, "record_view.deleted", "record_view", deleted.id, {
        dbRef,
      });
      res.json(deleted);
    },
  );

  // -------------------------------------------------------------------------
  // Permissions
  // -------------------------------------------------------------------------

  router.get("/companies/:companyId/record-databases/:dbRef/permissions", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    res.json(await service.getPermissions(companyId, dbRef, actor));
  });

  router.put("/companies/:companyId/record-databases/:dbRef/permissions", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const body = putRecordDatabasePermissionsSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const updated = await service.putPermissions(companyId, dbRef, body, actor);
    await logMutation(
      req,
      companyId,
      "record_database.permissions_updated",
      "record_database",
      updated.databaseId,
      {
        accessMode: updated.accessMode,
        grantCount: updated.permissions.length,
      },
    );
    res.json(updated);
  });

  // -------------------------------------------------------------------------
  // Database-scoped Record Queries, Create, Upsert & Lookup
  // -------------------------------------------------------------------------

  router.get("/companies/:companyId/record-databases/:dbRef/records", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const query = listCompanyRecordsQuerySchema.parse(req.query);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    res.json(await service.listRecords(companyId, dbRef, query, actor));
  });

  router.post("/companies/:companyId/record-databases/:dbRef/records/query", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const body = queryCompanyRecordsSchema.parse(req.body ?? {});
    const actor = await resolveRecordServiceActor(db, req, companyId);
    res.json(await service.queryRecords(companyId, dbRef, body, actor));
  });

  router.post("/companies/:companyId/record-databases/:dbRef/records", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const body = createCompanyRecordSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    try {
      const created = await service.createRecord(companyId, dbRef, body, actor);
      await logMutation(req, companyId, "record.created", "record", created.id, {
        databaseId: created.databaseId,
        databasePath: created.databasePath,
        recordKey: created.recordKey,
        generation: created.generation,
      });
      res.status(201).json(created);
    } catch (err) {
      if (respondDomainError(res, err)) return;
      throw err;
    }
  });

  router.post("/companies/:companyId/record-databases/:dbRef/records/upsert", async (req, res) => {
    const companyId = req.params.companyId as string;
    const dbRef = req.params.dbRef as string;
    assertCompanyAccess(req, companyId);
    const body = upsertCompanyRecordSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    try {
      const result = await service.upsertRecord(companyId, dbRef, body, actor);
      await logMutation(
        req,
        companyId,
        result.created ? "record.created" : "record.upserted",
        "record",
        result.record.id,
        {
          databaseId: result.record.databaseId,
          databasePath: result.record.databasePath,
          created: result.created,
          recordKey: result.record.recordKey,
          generation: result.record.generation,
        },
      );
      res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
      if (respondDomainError(res, err)) return;
      throw err;
    }
  });

  router.get(
    "/companies/:companyId/record-databases/:dbRef/records/:recordRef",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const dbRef = req.params.dbRef as string;
      const recordRef = req.params.recordRef as string;
      assertCompanyAccess(req, companyId);
      const includeArchived =
        req.query.includeArchived === "true" || req.query.includeArchived === "1";
      const actor = await resolveRecordServiceActor(db, req, companyId);
      res.json(
        await service.getRecordByDatabaseRef(companyId, dbRef, recordRef, actor, {
          includeArchived,
        }),
      );
    },
  );

  // -------------------------------------------------------------------------
  // Direct Record Detail, Update, Document Body, Relations & Task Links
  // -------------------------------------------------------------------------

  router.get("/companies/:companyId/records/:recordId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    assertCompanyAccess(req, companyId);
    const includeArchived =
      req.query.includeArchived === "true" || req.query.includeArchived === "1";
    const actor = await resolveRecordServiceActor(db, req, companyId);
    res.json(await service.getRecordById(companyId, recordId, actor, { includeArchived }));
  });

  router.patch("/companies/:companyId/records/:recordId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    assertCompanyAccess(req, companyId);
    const body = updateCompanyRecordSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    try {
      const updated = await service.updateRecord(companyId, recordId, body, actor);
      await logMutation(req, companyId, "record.updated", "record", updated.id, {
        databaseId: updated.databaseId,
        fields: Object.keys(body),
        generation: updated.generation,
        archived: Boolean(updated.archivedAt),
      });
      res.json(updated);
    } catch (err) {
      if (respondDomainError(res, err)) return;
      throw err;
    }
  });

  router.put("/companies/:companyId/records/:recordId/document", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    assertCompanyAccess(req, companyId);
    const body = putRecordDocumentBodySchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    try {
      const result = await service.putRecordDocumentBody(companyId, recordId, body, actor);
      await logMutation(req, companyId, "record.document_updated", "record", result.record.id, {
        databaseId: result.record.databaseId,
        documentId: result.document.documentId,
        revisionNumber: result.document.latestRevisionNumber,
        generation: result.record.generation,
      });
      res.json(result);
    } catch (err) {
      if (respondDomainError(res, err)) return;
      throw err;
    }
  });

  router.post("/companies/:companyId/records/:recordId/relations", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    assertCompanyAccess(req, companyId);
    const body = modifyRecordRelationsSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    try {
      const updated = await service.addRecordRelations(companyId, recordId, body, actor);
      await logMutation(req, companyId, "record.relations_linked", "record", updated.id, {
        databaseId: updated.databaseId,
        column: body.column,
        targetCount: body.targetRecords.length,
        generation: updated.generation,
      });
      res.json(updated);
    } catch (err) {
      if (respondDomainError(res, err)) return;
      throw err;
    }
  });

  router.delete("/companies/:companyId/records/:recordId/relations", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    assertCompanyAccess(req, companyId);
    const body = modifyRecordRelationsSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    try {
      const updated = await service.removeRecordRelations(companyId, recordId, body, actor);
      await logMutation(req, companyId, "record.relations_unlinked", "record", updated.id, {
        databaseId: updated.databaseId,
        column: body.column,
        targetCount: body.targetRecords.length,
        generation: updated.generation,
      });
      res.json(updated);
    } catch (err) {
      if (respondDomainError(res, err)) return;
      throw err;
    }
  });

  router.post("/companies/:companyId/records/:recordId/issues", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    assertCompanyAccess(req, companyId);
    const body = linkRecordIssueSchema.parse(req.body);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const updated = await service.linkRecordIssue(companyId, recordId, body, actor);
    await logMutation(req, companyId, "record.issue_linked", "record", updated.id, {
      databaseId: updated.databaseId,
      issueId: body.issueId,
      relationship: body.relationship,
    });
    res.json(updated);
  });

  router.delete("/companies/:companyId/records/:recordId/issues/:issueId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    const issueId = req.params.issueId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    const updated = await service.unlinkRecordIssue(companyId, recordId, issueId, actor);
    await logMutation(req, companyId, "record.issue_unlinked", "record", updated.id, {
      databaseId: updated.databaseId,
      issueId,
    });
    res.json(updated);
  });

  router.post("/companies/:companyId/records/:recordId/attachments", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    assertCompanyAccess(req, companyId);
    const actor = await resolveRecordServiceActor(db, req, companyId);
    if (!storage) {
      throw unprocessable("File storage is not configured on this server");
    }

    try {
      await runSingleFileUpload(req, res);
    } catch (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          res.status(422).json({
            error: `File is larger than the ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} limit`,
          });
          return;
        }
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }

    const file = (
      req as Request & {
        file?: { mimetype: string; buffer: Buffer; originalname: string };
      }
    ).file;
    if (!file) {
      throw badRequest("Missing file field 'file'");
    }

    const contentType = normalizeUploadAttachmentContentType({
      contentType: file.mimetype,
      originalFilename: file.originalname,
      isAllowedContentType,
    });
    if (contentType !== SVG_CONTENT_TYPE && !isAllowedContentType(contentType)) {
      throw unprocessable(`Unsupported file type: ${contentType || "unknown"}`);
    }

    let fileBody = file.buffer;
    if (contentType === SVG_CONTENT_TYPE) {
      const sanitized = sanitizeSvgBuffer(file.buffer);
      if (!sanitized || sanitized.length <= 0) {
        throw unprocessable("SVG could not be sanitized");
      }
      fileBody = sanitized;
    }
    if (fileBody.length <= 0) {
      throw unprocessable("Uploaded file is empty");
    }

    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const columnRef =
      typeof rawBody.column === "string" && rawBody.column.trim().length > 0
        ? rawBody.column.trim()
        : null;
    let expectedGeneration: number | undefined;
    if (rawBody.expectedGeneration !== undefined && rawBody.expectedGeneration !== "") {
      const parsed = Number(rawBody.expectedGeneration);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw badRequest("expectedGeneration must be a positive integer");
      }
      expectedGeneration = parsed;
    }

    try {
      await service.assertCanUploadToRecord({
        companyId,
        recordId,
        contentType,
        columnRef,
        expectedGeneration,
        actor,
      });

      const actorInfo = getActorInfo(req);
      const stored = await storage.putFile({
        companyId,
        namespace: `assets/records/${recordId}`,
        originalFilename: file.originalname || null,
        contentType,
        body: fileBody,
      });

      const assetRow = await assets.create(companyId, {
        provider: stored.provider,
        objectKey: stored.objectKey,
        contentType: stored.contentType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        originalFilename: stored.originalFilename,
        createdByAgentId: actorInfo.agentId,
        createdByUserId:
          actorInfo.actorType === "user"
            ? actorInfo.actorId
            : (req.actor.onBehalfOfUserId ?? null),
      });

      const result = await service.attachAssetToRecord({
        companyId,
        recordId,
        assetRow,
        columnRef,
        expectedGeneration,
        actor,
      });

      await logMutation(req, companyId, "record.attachment_uploaded", "record", result.record.id, {
        databaseId: result.record.databaseId,
        assetId: assetRow.id,
        columnId: result.attachment.columnId,
        filename: result.attachment.filename,
        contentType: result.attachment.contentType,
        byteSize: result.attachment.byteSize,
      });

      res.status(201).json(result);
    } catch (err) {
      if (respondDomainError(res, err)) return;
      throw err;
    }
  });

  router.delete(
    "/companies/:companyId/records/:recordId/attachments/:assetId",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const recordId = req.params.recordId as string;
      const assetId = req.params.assetId as string;
      assertCompanyAccess(req, companyId);

      const rawColumn =
        typeof req.query.column === "string"
          ? req.query.column
          : typeof req.body?.column === "string"
            ? req.body.column
            : "";
      const columnRef = rawColumn.trim().length > 0 ? rawColumn.trim() : null;

      const rawExpectedGen =
        req.query.expectedGeneration ?? req.body?.expectedGeneration;
      let expectedGeneration: number | undefined;
      if (rawExpectedGen !== undefined && rawExpectedGen !== "") {
        const parsed = Number(rawExpectedGen);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw badRequest("expectedGeneration must be a positive integer");
        }
        expectedGeneration = parsed;
      }

      const actor = await resolveRecordServiceActor(db, req, companyId);
      try {
        const updated = await service.removeAttachmentFromRecord({
          companyId,
          recordId,
          assetId,
          columnRef,
          expectedGeneration,
          actor,
        });
        await logMutation(req, companyId, "record.attachment_removed", "record", updated.id, {
          databaseId: updated.databaseId,
          assetId,
          column: columnRef,
        });
        res.json(updated);
      } catch (err) {
        if (respondDomainError(res, err)) return;
        throw err;
      }
    },
  );

  router.get("/issues/:issueId/records", async (req, res) => {
    assertAuthenticated(req);
    const issueRef = (req.params.issueId as string).trim();
    const issue = await service.resolveIssueForRecordsLookup(issueRef, issueLookupCompanyIds(req));
    if (!issue || !hasCompanyAccess(req, issue.companyId)) {
      throw notFound("Issue not found");
    }
    assertCompanyAccess(req, issue.companyId);
    const normalizedAuthActor =
      req.actor.type === "agent" && req.actor.runId && !RUN_UUID_RE.test(req.actor.runId)
        ? { ...req.actor, runId: undefined }
        : req.actor;
    const decision = await authz.decide({
      actor: normalizedAuthActor,
      action: "issue:read",
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
      },
    });
    if (!decision.allowed) {
      throw notFound("Issue not found");
    }
    const actor = await resolveRecordServiceActor(db, req, issue.companyId);
    res.json(await service.listRecordsForIssue(issue.companyId, issue.id, actor));
  });

  return router;
}
