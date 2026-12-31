import type { Db } from "@paperclipai/db";
import {
  isChatProviderEnabled,
  isUuidLike,
  telegramToolCallSchema,
} from "@paperclipai/shared";
import { Router } from "express";
import { badRequest, forbidden } from "../errors.js";
import { executeConnectorTool } from "../services/connector-runtime.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { assertCompanyAccess } from "./authz.js";

export function telegramToolRoutes(db: Db) {
  const router = Router();

  router.use("/companies/:companyId/telegram", async (_req, _res, next) => {
    const experimental = await instanceSettingsService(db).getExperimental();
    if (!isChatProviderEnabled("telegram", experimental)) {
      throw forbidden("Telegram bot connector is disabled");
    }
    next();
  });

  router.param("companyId", (_req, _res, next, id) => {
    if (!isUuidLike(id)) throw badRequest("Invalid company");
    next();
  });

  router.post(
    "/companies/:companyId/telegram/tasks/:issueId/tools",
    async (req, res) => {
      const companyId = String(req.params.companyId);
      const issueId = String(req.params.issueId);
      assertCompanyAccess(req, companyId);
      if (!isUuidLike(companyId) || !isUuidLike(issueId)) {
        throw badRequest("Invalid task binding");
      }
      if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.runId) {
        throw forbidden("Telegram tools require an authenticated agent run");
      }
      const call = telegramToolCallSchema.parse(req.body);
      if (!call.tool.startsWith("telegram_")) {
        throw forbidden("Expected a Telegram tool");
      }
      res.set("Cache-Control", "no-store").json(
        await executeConnectorTool(
          db,
          {
            companyId,
            issueId,
            runId: req.actor.runId,
            agentId: req.actor.agentId,
            endpointId: call.endpointId,
          },
          call.tool,
          call.arguments,
        ),
      );
    },
  );

  return router;
}
