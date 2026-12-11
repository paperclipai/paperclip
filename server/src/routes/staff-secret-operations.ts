import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { assertCompanyAccess } from "./authz.js";
import { productionStaffSecretOperations } from "../services/staff-secret-production.js";

export function staffSecretOperationRoutes(db: Db) {
  const router = Router();
  const operate = productionStaffSecretOperations(db);
  router.post("/companies/:companyId/staff-secret-operations", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await operate(req.actor, companyId, req.body));
  });
  return router;
}
