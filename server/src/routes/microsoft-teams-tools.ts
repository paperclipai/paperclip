import type { Db } from "@paperclipai/db";
import { isUuidLike, microsoftTeamsToolCallSchema } from "@paperclipai/shared";
import { Router } from "express";
import { badRequest, forbidden } from "../errors.js";
import { accessService } from "../services/access.js";
import { executeConnectorTool } from "../services/connector-runtime.js";
import { isMicrosoftTeamsBotEnabled } from "../services/connectors/microsoft-teams-authority.js";
import { microsoftTeamsCapabilities } from "../services/connectors/microsoft-teams-capabilities.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

export function microsoftTeamsToolRoutes(db: Db, _publicBaseUrl?: string) {
  const router = Router();

  router.use("/companies/:companyId/microsoft-teams", async (_req, _res, next) => {
    const experimental = await instanceSettingsService(db).getExperimental();
    if (!isMicrosoftTeamsBotEnabled(experimental)) {
      throw forbidden("Microsoft Teams bot connector is disabled");
    }
    next();
  });

  router.param("endpointId", (_req, _res, next, id) => {
    if (!isUuidLike(id)) throw badRequest("Invalid Microsoft Teams endpoint");
    next();
  });

  router.param("companyId", (_req, _res, next, id) => {
    if (!isUuidLike(id)) throw badRequest("Invalid company");
    next();
  });

  router.get(
    "/companies/:companyId/microsoft-teams/endpoints/:endpointId/capabilities",
    async (req, res) => {
      assertBoard(req);
      const companyId = String(req.params.companyId);
      assertCompanyAccess(req, companyId);
      const canManageConnections =
        req.actor.source === "local_implicit" ||
        req.actor.isInstanceAdmin === true ||
        (Boolean(req.actor.userId) &&
          (await accessService(db).hasPermission(
            companyId,
            "user",
            req.actor.userId!,
            "tools:manage_connections",
          )));
      if (!canManageConnections) {
        throw forbidden("Missing permission: tools:manage_connections");
      }
      res
        .set("Cache-Control", "no-store")
        .json(
          await microsoftTeamsCapabilities(
            db,
            companyId,
            String(req.params.endpointId),
          ),
        );
    },
  );

  router.post(
    "/companies/:companyId/microsoft-teams/tasks/:issueId/tools",
    async (req, res) => {
      const companyId = String(req.params.companyId);
      const issueId = String(req.params.issueId);
      assertCompanyAccess(req, companyId);
      if (!isUuidLike(companyId) || !isUuidLike(issueId)) {
        throw badRequest("Invalid task binding");
      }
      if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.runId) {
        throw forbidden(
          "Microsoft Teams tools require an authenticated agent run",
        );
      }
      const call = microsoftTeamsToolCallSchema.parse(req.body);
      if (!call.tool.startsWith("teams_")) {
        throw forbidden("Expected a Microsoft Teams tool");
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
