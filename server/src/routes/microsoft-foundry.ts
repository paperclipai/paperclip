import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import {
  buildMicrosoftFoundryPortalUrl,
  microsoftFoundryPreflightRequestSchema,
} from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  listCompanyMicrosoftFoundryConnections,
  MicrosoftFoundryClient,
  MicrosoftFoundryClientError,
  resolveCompanyMicrosoftFoundryConnection,
  type EntraTokenCache,
  type MicrosoftFoundryClientOptions,
} from "../services/microsoft-foundry/index.js";
import {
  assertAuthenticated,
  assertBoardOrAgent,
  assertCompanyAccess,
  getActorInfo,
} from "./authz.js";
import { responsibleUserForAiRequest } from "./ai-connections.js";
import {
  connectionManagementGuard,
  filterConnectionManagementRows,
} from "./connection-management-authz.js";

export interface MicrosoftFoundryRoutesOptions {
  fetch?: typeof fetch;
  tokenCache?: EntraTokenCache;
  /** Explicit test-only flag to allow loopback HTTP fake servers; never set in production. */
  allowLoopbackHttpForTest?: boolean;
  /** Test-only override for Entra authority origin; never set in production. */
  entraAuthorityOriginForTest?: string;
}

function isViewerForCompany(req: Request, companyId: string): boolean {
  const memberships =
    req.actor.type === "agent"
      ? req.actor.onBehalfOfMemberships
      : req.actor.memberships;
  return Boolean(
    memberships?.some(
      (membership) =>
        membership.companyId === companyId &&
        membership.status === "active" &&
        membership.membershipRole === "viewer",
    ),
  );
}

function assertValidConnectionIdParam(
  req: Request,
  _res: unknown,
  next: (err?: unknown) => void,
): void {
  if (!z.string().uuid().safeParse(req.params.connectionId).success) {
    next(unprocessable("Invalid connection ID"));
    return;
  }
  next();
}

function handleFoundryError(error: unknown): never {
  if (error instanceof MicrosoftFoundryClientError) {
    throw unprocessable(error.message, { code: error.code });
  }
  throw error;
}

export function microsoftFoundryRoutes(
  db: Db,
  options: MicrosoftFoundryRoutesOptions = {},
) {
  const router = Router();
  const managementGuard = connectionManagementGuard(db, "ai");
  async function assertAzureFoundryEnabled(): Promise<void> {
    const experimental = await instanceSettingsService(db).getExperimental();
    if (experimental.enableAzureFoundry !== true) {
      throw unprocessable(
        "Azure Foundry is experimental and disabled on this instance.",
        { code: "microsoft_foundry_disabled" },
      );
    }
  }
  const clientOptions: MicrosoftFoundryClientOptions = {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.tokenCache ? { tokenCache: options.tokenCache } : {}),
    ...(options.allowLoopbackHttpForTest
      ? { allowLoopbackHttpForTest: true }
      : {}),
    ...(options.entraAuthorityOriginForTest
      ? { entraAuthorityOriginForTest: options.entraAuthorityOriginForTest }
      : {}),
  };

  router.get(
    "/companies/:companyId/microsoft-foundry/connections",
    managementGuard(
      "connections:read",
      "GET /companies/:companyId/microsoft-foundry/connections",
      { personal: true },
    ),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertAuthenticated(req);
      assertBoardOrAgent(req);
      assertCompanyAccess(req, companyId);
      const userId = responsibleUserForAiRequest(req);
      if (!userId) {
        throw forbidden("A responsible user is required");
      }
      if (isViewerForCompany(req, companyId)) {
        throw forbidden(
          "Viewers cannot list or manage Microsoft Foundry connections",
        );
      }
      await assertAzureFoundryEnabled();
      res.setHeader("Cache-Control", "no-store");
      const rawConnections = (
        await listCompanyMicrosoftFoundryConnections(db, {
          companyId,
          userId,
          allowLoopbackHttpForTest: Boolean(options.allowLoopbackHttpForTest),
        })
      ).map((conn) => ({
        ...conn,
        enabled: conn.status === "connected",
      }));
      const connections = await filterConnectionManagementRows(
        db,
        req,
        "connections:read",
        rawConnections,
        (conn) => ({ connectionId: conn.id }),
      );
      res.json({ connections });
    },
  );

  router.post(
    "/companies/:companyId/microsoft-foundry/connections/preflight",
    validate(microsoftFoundryPreflightRequestSchema),
    managementGuard(
      "connections:configure",
      "POST /companies/:companyId/microsoft-foundry/connections/preflight",
      { personal: true },
    ),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertAuthenticated(req);
      assertBoardOrAgent(req);
      assertCompanyAccess(req, companyId);
      const userId = responsibleUserForAiRequest(req);
      if (!userId) {
        throw forbidden("A responsible user is required");
      }
      if (isViewerForCompany(req, companyId)) {
        throw forbidden("Viewers cannot test Microsoft Foundry connections");
      }
      await assertAzureFoundryEnabled();

      const body = microsoftFoundryPreflightRequestSchema.parse(req.body);
      res.setHeader("Cache-Control", "no-store");

      let client: MicrosoftFoundryClient;
      let entityId = "unsaved";
      if ("connectionId" in body) {
        const resolved = await resolveCompanyMicrosoftFoundryConnection(db, {
          companyId,
          connectionId: body.connectionId,
          userId,
          clientOptions,
        });
        client = resolved.client;
        entityId = resolved.connectionId;
      } else {
        try {
          client = new MicrosoftFoundryClient(
            body.config,
            body.credential,
            { companyId, connectionId: "preflight" },
            clientOptions,
          );
        } catch (error) {
          handleFoundryError(error);
        }
      }

      let result;
      try {
        result = await client.preflight();
      } catch (error) {
        handleFoundryError(error);
      }

      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "microsoft_foundry.preflight_tested",
        entityType: "tool_connection",
        entityId,
        details: {
          ok: result.ok,
          accountName: result.accountName,
          projectName: result.projectName,
          authMode: result.authMode,
          modelCount: result.models.length,
          agentCount: result.agents.length,
        },
      });

      res.json(result);
    },
  );

  router.get(
    "/companies/:companyId/microsoft-foundry/connections/:connectionId/models",
    assertValidConnectionIdParam,
    managementGuard(
      "connections:read",
      "GET /companies/:companyId/microsoft-foundry/connections/:connectionId/models",
      { personal: true },
    ),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertAuthenticated(req);
      assertBoardOrAgent(req);
      assertCompanyAccess(req, companyId);
      const userId = responsibleUserForAiRequest(req);
      if (!userId) {
        throw forbidden("A responsible user is required");
      }
      if (isViewerForCompany(req, companyId)) {
        throw forbidden(
          "Viewers cannot discover models on Microsoft Foundry connections",
        );
      }
      await assertAzureFoundryEnabled();
      const connectionId = z.string().uuid().parse(req.params.connectionId);

      const resolved = await resolveCompanyMicrosoftFoundryConnection(db, {
        companyId,
        connectionId,
        userId,
        clientOptions,
      });

      res.setHeader("Cache-Control", "no-store");
      try {
        const models = await resolved.client.listModels();
        res.json({
          connectionId: resolved.connectionId,
          projectEndpoint: resolved.parsedEndpoint.projectEndpoint,
          openAiBaseUrl: resolved.parsedEndpoint.openAiBaseUrl,
          models,
        });
      } catch (error) {
        handleFoundryError(error);
      }
    },
  );

  router.get(
    "/companies/:companyId/microsoft-foundry/connections/:connectionId/agents",
    assertValidConnectionIdParam,
    managementGuard(
      "connections:read",
      "GET /companies/:companyId/microsoft-foundry/connections/:connectionId/agents",
      { personal: true },
    ),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertAuthenticated(req);
      assertBoardOrAgent(req);
      assertCompanyAccess(req, companyId);
      const userId = responsibleUserForAiRequest(req);
      if (!userId) {
        throw forbidden("A responsible user is required");
      }
      if (isViewerForCompany(req, companyId)) {
        throw forbidden(
          "Viewers cannot discover agents on Microsoft Foundry connections",
        );
      }
      await assertAzureFoundryEnabled();
      const connectionId = z.string().uuid().parse(req.params.connectionId);

      const resolved = await resolveCompanyMicrosoftFoundryConnection(db, {
        companyId,
        connectionId,
        userId,
        clientOptions,
      });

      res.setHeader("Cache-Control", "no-store");
      try {
        const agents = await resolved.client.listAgents();
        const portalUrl = buildMicrosoftFoundryPortalUrl({
          projectEndpoint: resolved.parsedEndpoint.projectEndpoint,
        });
        res.json({
          connection: {
            id: resolved.connectionId,
            name: resolved.name,
            projectEndpoint: resolved.parsedEndpoint.projectEndpoint,
            projectName: resolved.parsedEndpoint.projectName,
            accountName: resolved.parsedEndpoint.accountName,
            authMode: resolved.config.authMode,
            portalUrl,
            status: "connected",
            enabled: true,
          },
          connectionId: resolved.connectionId,
          projectEndpoint: resolved.parsedEndpoint.projectEndpoint,
          portalUrl,
          agents,
        });
      } catch (error) {
        handleFoundryError(error);
      }
    },
  );

  return router;
}
