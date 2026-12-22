import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { agentObservabilityRevisionSchema, agentObservabilityStatus, updateAgentObservabilitySchema } from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { canManageAiConnections } from "./ai-connections.js";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { agentObservabilityService } from "../services/agent-observability.js";
import { testAgentObservability } from "../services/agent-observability-test.js";

export function agentObservabilityRoutes(db: Db, options: { deploymentMode?: string; deploymentExposure?: string } = {}) {
  const router = Router(), service = agentObservabilityService(db);
  const path = "/companies/:companyId/observability";
  function assertObservabilityBoardAccess(req: Request) {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    return { companyId, userId: getActorInfo(req).actorId };
  }
  async function assertManageAccess(req: Request) {
    const { companyId } = assertObservabilityBoardAccess(req);
    if (!(await canManageAiConnections(db, req, companyId))) {
      throw forbidden("Manage connections permission is required");
    }
  }
  router.get("/companies/:companyId/observability", async (req, res) => {
    const { companyId } = assertObservabilityBoardAccess(req);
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
  router.use(path, async (req, _res, next) => {
    await assertManageAccess(req);
    next();
  });
  router.put("/companies/:companyId/observability", validate(updateAgentObservabilitySchema), async (req, res) => {
    const { companyId, userId } = assertObservabilityBoardAccess(req);
    res.json({ canManage: true, settings: await service.configure(companyId, userId, req.body) });
  });
  router.delete("/companies/:companyId/observability", validate(agentObservabilityRevisionSchema), async (req, res) => {
    const { companyId, userId } = assertObservabilityBoardAccess(req);
    await service.remove(companyId, userId, req.body.expectedRevision);
    res.json({ canManage: true, settings: null });
  });
  router.post("/companies/:companyId/observability/test", validate(agentObservabilityRevisionSchema), async (req, res) => {
    const { companyId, userId } = assertObservabilityBoardAccess(req);
    const revision = req.body.expectedRevision as string;
    const resolved = await service.resolve(companyId, { forTest: true, expectedRevision: revision, userId });
    const receipt = await testAgentObservability({ companyId, revision, resolved,
      allowPrivateNetwork: options.deploymentMode !== "authenticated" || options.deploymentExposure !== "public" });
    res.json(await service.recordTest(companyId, userId, receipt));
  });
  return router;
}
