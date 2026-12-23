import type { Request, Response, Router } from "express";
import type { Db } from "@paperclipai/db";
import { promoteCompanyRecordSchema } from "@paperclipai/shared";
import {
  resolveRecordServiceActor,
  type recordsService,
} from "../services/index.js";
import { assertCompanyAccess } from "./authz.js";

export function registerRecordTrustRoutes(params: {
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

  router.post(
    "/companies/:companyId/record-databases/:dbRef/records/:recordRef/promote",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const dbRef = req.params.dbRef as string;
      const recordRef = req.params.recordRef as string;
      assertCompanyAccess(req, companyId);
      const body = promoteCompanyRecordSchema.parse(req.body ?? {});
      const actor = await resolveRecordActor(req, companyId);
      try {
        const promoted = await service.promoteRecord(companyId, dbRef, recordRef, body, actor);
        await logMutation(req, companyId, "record.promoted", "record", promoted.id, {
          databaseId: promoted.databaseId,
          databasePath: promoted.databasePath,
          generation: promoted.generation,
        });
        res.json(promoted);
      } catch (err) {
        if (respondDomainError(res, err)) return;
        throw err;
      }
    },
  );

  router.post("/companies/:companyId/records/:recordId/promote", async (req, res) => {
    const companyId = req.params.companyId as string;
    const recordId = req.params.recordId as string;
    assertCompanyAccess(req, companyId);
    const body = promoteCompanyRecordSchema.parse(req.body ?? {});
    const actor = await resolveRecordActor(req, companyId);
    try {
      const promoted = await service.promoteRecordById(companyId, recordId, body, actor);
      await logMutation(req, companyId, "record.promoted", "record", promoted.id, {
        databaseId: promoted.databaseId,
        databasePath: promoted.databasePath,
        generation: promoted.generation,
      });
      res.json(promoted);
    } catch (err) {
      if (respondDomainError(res, err)) return;
      throw err;
    }
  });
}
