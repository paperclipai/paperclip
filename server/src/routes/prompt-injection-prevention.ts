import { Router } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { updatePromptInjectionPreventionSchema } from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { canManageAiConnections } from "./ai-connections.js";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { promptInjectionPreventionService } from "../services/prompt-injection-prevention.js";
import { heartbeatService } from "../services/heartbeat.js";
import { listOpenRouterModels } from "../services/openrouter-models.js";

export function promptInjectionPreventionRoutes(db: Db) {
  const router = Router();
  const service = promptInjectionPreventionService(db, { budgetHooks: { cancelWorkForScope: heartbeatService(db).cancelBudgetScopeWork } });
  router.get("/companies/:companyId/prompt-injection-prevention", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId); assertBoard(req);
    const canManage = await canManageAiConnections(db, req, companyId);
    if (!canManage) { res.json({ canManage, settings: null, choices: [] }); return; }
    const [settingsResult, choicesResult] = await Promise.allSettled([
      service.settings(companyId),
      service.choices(companyId, getActorInfo(req).actorId),
    ]);
    if (choicesResult.status === "rejected") throw choicesResult.reason;
    if (settingsResult.status === "rejected") throw settingsResult.reason;
    res.json({ canManage, settings: settingsResult.value, choices: choicesResult.value });
  });
  router.put("/companies/:companyId/prompt-injection-prevention", validate(updatePromptInjectionPreventionSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId); assertBoard(req);
    if (!(await canManageAiConnections(db, req, companyId))) throw forbidden();
    res.json(await service.configure(companyId, getActorInfo(req).actorId, req.body));
  });
  router.get("/companies/:companyId/prompt-injection-prevention/models", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId); assertBoard(req);
    if (!(await canManageAiConnections(db, req, companyId))) throw forbidden();
    const parsedConnectionId = z.string().uuid().safeParse(req.query.connectionId);
    if (!parsedConnectionId.success) throw forbidden();
    const userId = getActorInfo(req).actorId;
    const [connectionResult, modelsResult] = await Promise.allSettled([
      service.resolveModelsConnection(companyId, userId, parsedConnectionId.data),
      listOpenRouterModels(),
    ]);
    if (connectionResult.status === "rejected") throw connectionResult.reason;
    if (modelsResult.status === "rejected") throw modelsResult.reason;
    res.json(modelsResult.value.map(m => ({ ...m, id: m.id.replace(/^openrouter\//, "") })));
  });
  router.post("/companies/:companyId/prompt-injection-prevention/test", validate(z.object({}).strict()), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId); assertBoard(req);
    if (!(await canManageAiConnections(db, req, companyId))) throw forbidden();
    res.json(await service.test(companyId, getActorInfo(req).actorId));
  });
  return router;
}
