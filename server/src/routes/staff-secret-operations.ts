import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { productionStaffSecretOperations, type ProductionSecretPolicy } from "../services/staff-secret-production.js";

/** Mount after actorMiddleware. Policies are trusted server startup inputs only. */
export function staffSecretOperationRoutes(db: Db, policies: readonly ProductionSecretPolicy[] = []) {
  const router = Router();
  const operators = new Map<string, ReturnType<typeof productionStaffSecretOperations>>();
  for (const policy of policies) {
    if (operators.has(policy.companyId)) throw new Error("Duplicate production secret policy for company");
    operators.set(policy.companyId, productionStaffSecretOperations(db, policy));
  }
  router.post("/companies/:companyId/staff-secret-operations", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const companyId = req.params.companyId as string;
    const operate = operators.get(companyId);
    if (!operate) throw forbidden("No production secret policy configured for company");
    // Only authentication middleware supplies actor. Headers/body never supply
    // the principal, policy or requester used by the service's live proof.
    res.json(await operate(req.actor, companyId, req.body));
  });
  return router;
}
