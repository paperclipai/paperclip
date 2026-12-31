import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  probeCompanyStorageBackendSchema,
  upsertCompanyStorageBackendSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import {
  companyStorageBackendsService,
  type CompanyStorageBackendsServiceOptions,
} from "../services/company-storage-backends.js";
import type { StorageService } from "../storage/types.js";
import { assertCompanyAccess, assertInstanceAdmin, getActorInfo } from "./authz.js";

export function storageBackendRoutes(
  db: Db,
  defaultStorage: StorageService,
  options: CompanyStorageBackendsServiceOptions = {},
) {
  const router = Router();
  const svc = companyStorageBackendsService(db, options);

  router.get("/companies/:companyId/storage-backend", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertInstanceAdmin(req);
    await svc.assertByocStorageEnabled();
    const status = await svc.getStatus(companyId, defaultStorage.provider);
    res.json(status);
  });

  router.put(
    "/companies/:companyId/storage-backend",
    validate(upsertCompanyStorageBackendSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      assertInstanceAdmin(req);
      const actor = getActorInfo(req);
      const status = await svc.upsert(
        companyId,
        req.body,
        { userId: req.actor.userId ?? null },
        defaultStorage.provider,
      );
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "company.storage_backend.updated",
        entityType: "company_storage_backend",
        entityId: status.backend?.id ?? companyId,
        details: {
          provider: status.backend?.provider ?? null,
          status: status.backend?.status ?? null,
          fallbackReadDefault: status.backend?.fallbackReadDefault ?? null,
        },
      });
      res.json(status);
    },
  );

  router.post(
    "/companies/:companyId/storage-backend/probe",
    validate(probeCompanyStorageBackendSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      assertInstanceAdmin(req);
      const actor = getActorInfo(req);
      const result = await svc.probe(companyId, req.body);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "company.storage_backend.probed",
        entityType: "company_storage_backend",
        entityId: companyId,
        details: {
          provider: result.provider,
          latencyMs: result.latencyMs,
        },
      });
      res.json(result);
    },
  );

  router.delete("/companies/:companyId/storage-backend", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertInstanceAdmin(req);
    const actor = getActorInfo(req);
    const result = await svc.remove(companyId);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "company.storage_backend.deleted",
      entityType: "company_storage_backend",
      entityId: companyId,
      details: { deleted: result.deleted },
    });
    res.json(result);
  });

  return router;
}
