import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { updateCompanyDefaultModelSchema } from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { canManageAiConnections } from "./ai-connections.js";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { companyDefaultModelService } from "../services/company-default-models.js";

/** Settings → Agents → Default models. Reading is for the board; changing needs connection management. */
export function defaultModelRoutes(db: Db) {
  const router = Router();
  const service = companyDefaultModelService(db);
  router.get("/companies/:companyId/default-models", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId); assertBoard(req);
    const canManage = await canManageAiConnections(db, req, companyId);
    res.json(await service.view(companyId, getActorInfo(req).actorId, canManage));
  });
  router.put("/companies/:companyId/default-models", validate(updateCompanyDefaultModelSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId); assertBoard(req);
    if (!(await canManageAiConnections(db, req, companyId))) throw forbidden("Manage connections permission is required");
    res.json(await service.configure(companyId, getActorInfo(req).actorId, req.body));
  });
  return router;
}
