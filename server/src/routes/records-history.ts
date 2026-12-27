import type { Request, Response, Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  listRecordDocumentRevisionsQuerySchema,
  listRecordHistoryQuerySchema,
  restoreRecordDocumentRevisionSchema,
} from "@paperclipai/shared";
import {
  resolveRecordServiceActor,
  type recordsService,
} from "../services/index.js";
import { assertCompanyAccess } from "./authz.js";

export function registerRecordHistoryRoutes(params: {
  router: Router;
  db: Db;
  service: ReturnType<typeof recordsService>;
  logMutation: (
    req: Request,
    companyId: string,
    action: string,
    entityType: string,
    entityId: string,
    details?: Record<string, unknown>,
  ) => Promise<void>;
  respondDomainError: (res: Response, err: unknown) => boolean;
}): void {
  const { router, db, service, logMutation, respondDomainError } = params;
  const resolveRecordActor = (req: Request, companyId: string) =>
    resolveRecordServiceActor(db, req, companyId, { allowLowTrustRecordBoundary: true });

  router.get(
    "/companies/:companyId/records/:recordId/document/revisions",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const recordId = req.params.recordId as string;
      assertCompanyAccess(req, companyId);
      const query = listRecordDocumentRevisionsQuerySchema.parse(req.query);
      const actor = await resolveRecordActor(req, companyId);
      res.json(
        await service.listRecordDocumentRevisions(companyId, recordId, query, actor),
      );
    },
  );

  router.get(
    "/companies/:companyId/records/:recordId/document/revisions/:revisionId",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const recordId = req.params.recordId as string;
      const revisionId = req.params.revisionId as string;
      assertCompanyAccess(req, companyId);
      const actor = await resolveRecordActor(req, companyId);
      res.json(
        await service.getRecordDocumentRevision(companyId, recordId, revisionId, actor),
      );
    },
  );

  router.post(
    "/companies/:companyId/records/:recordId/document/revisions/:revisionId/restore",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const recordId = req.params.recordId as string;
      const revisionId = req.params.revisionId as string;
      assertCompanyAccess(req, companyId);
      const body = restoreRecordDocumentRevisionSchema.parse(req.body ?? {});
      const actor = await resolveRecordActor(req, companyId);
      try {
        const result = await service.restoreRecordDocumentRevision(
          companyId,
          recordId,
          revisionId,
          body,
          actor,
        );
        await logMutation(
          req,
          companyId,
          "record.document_restored",
          "record",
          result.record.id,
          {
            databaseId: result.record.databaseId,
            databasePath: result.record.databasePath,
            documentId: result.document.documentId,
            restoredFromRevisionId: result.restoredFromRevisionId,
            restoredFromRevisionNumber: result.restoredFromRevisionNumber,
            revisionNumber: result.document.latestRevisionNumber,
            generation: result.record.generation,
          },
        );
        res.json(result);
      } catch (err) {
        if (respondDomainError(res, err)) return;
        throw err;
      }
    },
  );

  router.get("/companies/:companyId/records/:recordId/history", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    assertCompanyAccess(req, companyId);
    const query = listRecordHistoryQuerySchema.parse(req.query);
    const actor = await resolveRecordActor(req, companyId);
    res.json(await service.listRecordHistory(companyId, recordId, query, actor));
  });
}
