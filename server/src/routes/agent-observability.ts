import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { agentObservabilityRevisionSchema, agentObservabilityStatus, updateAgentObservabilitySchema } from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { canManageAiConnections } from "./ai-connections.js";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { agentObservabilityService } from "../services/agent-observability.js";
import { testAgentObservability } from "../services/agent-observability-test.js";

type ObservabilityAccess = { companyId: string; canManage: boolean; userId: string };

export function agentObservabilityRoutes(db: Db, options: { deploymentMode?: string; deploymentExposure?: string } = {}) {
  const router = Router(), service = agentObservabilityService(db);
  const path = "/companies/:companyId/observability";
  async function access(req: Request, manage: boolean): Promise<ObservabilityAccess> {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId); assertBoard(req);
    const canManage = await canManageAiConnections(db, req, companyId);
    if (manage && !canManage) throw forbidden("Manage connections permission is required");
    return { companyId, canManage, userId: getActorInfo(req).actorId };
  }
  async function requireManageAccess(req: Request, res: Response): Promise<ObservabilityAccess> {
    const cached = res.locals.observabilityAccess as ObservabilityAccess | undefined;
    if (cached && cached.canManage && cached.companyId === (req.params.companyId as string)) {
      return cached;
    }
    return access(req, true);
  }
  router.get("/companies/:companyId/observability", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const settingsPromise = service.settings(companyId);
    settingsPromise.catch(() => {});
    const canManage = await canManageAiConnections(db, req, companyId);
    res.json({ canManage, settings: canManage ? await settingsPromise : null });
  });
  // Agents and every member may read whether export is on; the destination and
  // credentials stay with connection managers. Registered before the manage gate.
  router.get("/companies/:companyId/observability/status", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(agentObservabilityStatus(await service.settings(companyId)));
  });
  router.use(path, async (req, res, next) => {
    res.locals.observabilityAccess = await access(req, true);
    next();
  });
  router.put("/companies/:companyId/observability", validate(updateAgentObservabilitySchema), async (req, res) => {
    const { companyId, userId } = await requireManageAccess(req, res);
    res.json({ canManage: true, settings: await service.configure(companyId, userId, req.body) });
  });
  router.delete("/companies/:companyId/observability", validate(agentObservabilityRevisionSchema), async (req, res) => {
    const { companyId, userId } = await requireManageAccess(req, res);
    await service.remove(companyId, userId, req.body.expectedRevision);
    res.json({ canManage: true, settings: null });
  });
  router.post("/companies/:companyId/observability/test", validate(agentObservabilityRevisionSchema), async (req, res) => {
    const { companyId, userId } = await requireManageAccess(req, res);
    const revision = req.body.expectedRevision as string;
    const resolved = await service.resolve(companyId, { forTest: true, expectedRevision: revision, userId });
    const receipt = await testAgentObservability({ companyId, revision, resolved,
      allowPrivateNetwork: options.deploymentMode !== "authenticated" || options.deploymentExposure !== "public" });
    res.json(await service.recordTest(companyId, userId, receipt));
  });
  return router;
}
