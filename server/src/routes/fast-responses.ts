import { Router, type NextFunction, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  SETTINGS_OPERATOR_MANAGED_ERROR_CODE,
  hidesCompanySection,
  updateFastResponseSchema,
} from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { canManageAiConnections } from "./ai-connections.js";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { isCloudManagedInstance } from "../services/cloud-instance.js";
import { fastResponseService } from "../services/fast-responses.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { heartbeatService } from "../services/heartbeat.js";
import { listOpenRouterModels } from "../services/openrouter-models.js";
import { listBoundlessModels } from "../services/boundless-models.js";
import { fastResponseCatalogModels } from "../services/fast-response-models.js";
import { getHiddenSettings } from "../services/settings-visibility.js";
import { parseCostDateRange, parseCostLimit } from "./costs.js";

function isFastResponseConfigOperatorManaged(): boolean {
  return (
    isCloudManagedInstance() ||
    hidesCompanySection(getHiddenSettings(), "company.connections.fastResponses")
  );
}

function assertFastResponseConfigEditable(req: Request, _res: Response, next: NextFunction) {
  const companyId = req.params.companyId as string;
  assertCompanyAccess(req, companyId);
  assertBoard(req);
  if (isFastResponseConfigOperatorManaged()) {
    throw forbidden(
      isCloudManagedInstance()
        ? "Fast responses are managed by Paperclip Cloud on this instance"
        : "Fast response configuration is managed by the hosting operator on this instance",
      { code: SETTINGS_OPERATOR_MANAGED_ERROR_CODE },
    );
  }
  next();
}

export function fastResponseRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager } = {},
) {
  const router = Router();
  const service = fastResponseService(db, {
    budgetHooks: {
      cancelWorkForScope: heartbeatService(db).cancelBudgetScopeWork,
    },
    pluginWorkerManager: options.pluginWorkerManager,
  });
  router.get("/companies/:companyId/fast-response", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    if (isFastResponseConfigOperatorManaged()) {
      res.json({
        canManage: false,
        ...(isCloudManagedInstance() ? { managedByCloud: true } : {}),
        settings: null,
        choices: [],
      });
      return;
    }
    const canManage = await canManageAiConnections(db, req, companyId);
    res.json(
      canManage
        ? {
            canManage,
            settings: await service.settings(companyId),
            choices: await service.choices(
              companyId,
              getActorInfo(req).actorId,
            ),
          }
        : { canManage, settings: null, choices: [] },
    );
  });
  router.put(
    "/companies/:companyId/fast-response",
    assertFastResponseConfigEditable,
    validate(updateFastResponseSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      if (!(await canManageAiConnections(db, req, companyId))) throw forbidden();
      res.json(
        await service.configure(companyId, getActorInfo(req).actorId, req.body),
      );
    },
  );
  router.get(
    "/companies/:companyId/fast-response/models",
    assertFastResponseConfigEditable,
    async (req, res) => {
      const companyId = req.params.companyId as string;
      if (!(await canManageAiConnections(db, req, companyId))) throw forbidden();
      const choices = await service.choices(companyId, getActorInfo(req).actorId);
      const connection = choices.find((c) => c.id === req.query.connectionId);
      if (!connection) throw forbidden();
      const models =
        connection.provider === "openrouter" ||
        connection.routing?.kind === "openrouter"
          ? (await listOpenRouterModels()).map((m) => ({
              ...m,
              id: m.id.replace(/^openrouter\//, ""),
            }))
          : connection.routing?.kind === "boundless" && !connection.routing.models.length
            ? await listBoundlessModels()
            : fastResponseCatalogModels(connection);
      res.json(models);
    },
  );
  router.get("/companies/:companyId/fast-response/availability", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    res.json(await service.availability(companyId, getActorInfo(req).actorId));
  });
  router.post(
    "/companies/:companyId/fast-response/test",
    assertFastResponseConfigEditable,
    async (req, res) => {
      const companyId = req.params.companyId as string;
      if (!(await canManageAiConnections(db, req, companyId))) throw forbidden();
      res.json(await service.test(companyId, getActorInfo(req).actorId));
    },
  );
  router.get("/companies/:companyId/fast-response/history", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(
      await service.history(companyId, req.actor, {
        ...parseCostDateRange(req.query),
        limit: parseCostLimit(req.query),
      }),
    );
  });
  return router;
}
