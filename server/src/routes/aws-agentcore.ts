import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Router, type Request } from "express";
import { z } from "zod";
import { toolConnections, type Db } from "@paperclipai/db";
import {
  awsAgentCorePreflightRequestSchema,
  awsAgentCoreRoleSetupRequestSchema,
  buildAwsAgentCoreConsoleUrl,
} from "@paperclipai/shared";
import { forbidden, notFound, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import {
  AwsAgentCoreClient,
  AwsAgentCoreClientError,
  authorizeCompanyAwsAgentCoreConnection,
  buildAwsAgentCoreRoleSetup,
  listCompanyAwsAgentCoreConnections,
  resolveCompanyAwsAgentCoreConnection,
  type AwsAgentCoreClientOptions,
  type AwsStsCredentialCache,
} from "../services/aws-agentcore/index.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  workloadIdentityIssuer,
  workloadIdentityIssuerOrigin,
  workloadIdentityService,
} from "../services/workload-identity.js";
import { responsibleUserForAiRequest } from "./ai-connections.js";
import {
  assertAuthenticated,
  assertBoardOrAgent,
  assertCompanyAccess,
  getActorInfo,
} from "./authz.js";
import {
  connectionManagementGuard,
  filterConnectionManagementRows,
} from "./connection-management-authz.js";

export interface AwsAgentCoreRoutesOptions {
  fetch?: typeof fetch;
  credentialCache?: AwsStsCredentialCache;
  /** Test-only overrides for loopback fake AWS servers; never set in production. */
  awsOriginsForTest?: AwsAgentCoreClientOptions["awsOriginsForTest"];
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

function handleAwsError(error: unknown): never {
  if (error instanceof AwsAgentCoreClientError) {
    throw unprocessable(error.message, { code: error.code });
  }
  throw error;
}

export function awsAgentCoreRoutes(
  db: Db,
  options: AwsAgentCoreRoutesOptions = {},
) {
  const router = Router();
  const managementGuard = connectionManagementGuard(db, "ai");
  const identitySvc = workloadIdentityService(db);

  async function assertAwsAgentCoreEnabled(): Promise<void> {
    const experimental = await instanceSettingsService(db).getExperimental();
    if (experimental.enableAwsAgentcore !== true) {
      throw unprocessable(
        "AWS Bedrock & AgentCore is experimental and disabled on this instance.",
        { code: "aws_agentcore_disabled" },
      );
    }
  }

  const clientOptions: AwsAgentCoreClientOptions = {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.credentialCache
      ? { credentialCache: options.credentialCache }
      : {}),
    ...(options.awsOriginsForTest
      ? { awsOriginsForTest: options.awsOriginsForTest }
      : {}),
  };

  router.get(
    "/companies/:companyId/aws-agentcore/connections",
    managementGuard(
      "connections:read",
      "GET /companies/:companyId/aws-agentcore/connections",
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
          "Viewers cannot list or manage AWS Bedrock & AgentCore connections",
        );
      }
      await assertAwsAgentCoreEnabled();
      res.setHeader("Cache-Control", "no-store");
      const rawConnections = (
        await listCompanyAwsAgentCoreConnections(db, {
          companyId,
          userId,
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
    "/companies/:companyId/aws-agentcore/connections/role-setup",
    validate(awsAgentCoreRoleSetupRequestSchema),
    managementGuard(
      "connections:configure",
      "POST /companies/:companyId/aws-agentcore/connections/role-setup",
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
          "Viewers cannot configure AWS Bedrock & AgentCore connections",
        );
      }
      await assertAwsAgentCoreEnabled();

      const origin = workloadIdentityIssuerOrigin();
      if (!origin.available) {
        throw unprocessable(
          "Workload Identity OIDC requires this Paperclip instance to have a public HTTPS URL (PAPERCLIP_PUBLIC_URL) with no custom port. Use an HTTPS tunnel or IAM Access Key instead.",
          { code: "workload_identity_unavailable", reason: origin.reason },
        );
      }

      const body = awsAgentCoreRoleSetupRequestSchema.parse(req.body);
      const [existingRoleSetupConn] = await db
        .select({
          id: toolConnections.id,
          companyId: toolConnections.companyId,
        })
        .from(toolConnections)
        .where(eq(toolConnections.id, body.connectionId))
        .limit(1);
      if (existingRoleSetupConn) {
        if (existingRoleSetupConn.companyId !== companyId) {
          throw notFound("AWS Bedrock & AgentCore connection not found");
        }
        await authorizeCompanyAwsAgentCoreConnection(db, {
          companyId,
          connectionId: body.connectionId,
          userId,
          agentId: req.actor.type === "agent" ? req.actor.agentId : null,
          allowInactiveForConfiguration: true,
        });
      }
      // Ensure the company's OIDC signing key is published before AWS IAM fetches
      // `/.well-known/openid-configuration` and `/jwks.json`.
      await identitySvc.ensureActiveKey(companyId);

      const issuer = workloadIdentityIssuer(origin.origin, companyId);
      const setup = buildAwsAgentCoreRoleSetup({
        issuer,
        connectionId: body.connectionId,
        region: body.region,
        s3Bucket: body.s3Bucket,
      });

      res.setHeader("Cache-Control", "no-store");
      res.json(setup);
    },
  );

  router.post(
    "/companies/:companyId/aws-agentcore/connections/preflight",
    validate(awsAgentCorePreflightRequestSchema),
    managementGuard(
      "connections:configure",
      "POST /companies/:companyId/aws-agentcore/connections/preflight",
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
          "Viewers cannot test AWS Bedrock & AgentCore connections",
        );
      }
      await assertAwsAgentCoreEnabled();

      const body = awsAgentCorePreflightRequestSchema.parse(req.body);
      res.setHeader("Cache-Control", "no-store");

      let client: AwsAgentCoreClient;
      let entityId = "unsaved";
      let issuerForResult: string | undefined;

      if (!("config" in body)) {
        const resolved = await resolveCompanyAwsAgentCoreConnection(db, {
          companyId,
          connectionId: body.connectionId,
          userId,
          agentId: req.actor.type === "agent" ? req.actor.agentId : null,
          clientOptions,
        });
        client = resolved.client;
        entityId = resolved.connectionId;
        issuerForResult = resolved.config.workloadIdentityIssuer;
      } else {
        const preflightConnectionId = body.connectionId ?? randomUUID();
        const [existingConnectionRow] = body.connectionId
          ? await db
              .select({
                id: toolConnections.id,
                companyId: toolConnections.companyId,
              })
              .from(toolConnections)
              .where(eq(toolConnections.id, body.connectionId))
              .limit(1)
          : [];
        if (existingConnectionRow) {
          if (existingConnectionRow.companyId !== companyId) {
            throw notFound("AWS Bedrock & AgentCore connection not found");
          }
          await authorizeCompanyAwsAgentCoreConnection(db, {
            companyId,
            connectionId: preflightConnectionId,
            userId,
            agentId: req.actor.type === "agent" ? req.actor.agentId : null,
            allowInactiveForConfiguration: true,
          });
          entityId = existingConnectionRow.id;
        }
        const allowUnsavedPreflight = !existingConnectionRow;
        if (body.config.authMode === "iam_role_oidc") {
          const origin = workloadIdentityIssuerOrigin();
          if (origin.available) {
            issuerForResult = workloadIdentityIssuer(origin.origin, companyId);
          }
        }
        try {
          client = new AwsAgentCoreClient(
            {
              ...body.config,
              ...(issuerForResult
                ? { workloadIdentityIssuer: issuerForResult }
                : {}),
            },
            body.credential ?? "",
            {
              companyId,
              connectionId: preflightConnectionId,
              allowUnsavedPreflight,
              signConnectionToken: (signInput) =>
                identitySvc.signConnectionToken(signInput),
            },
            clientOptions,
          );
        } catch (error) {
          handleAwsError(error);
        }
      }

      let result;
      try {
        result = await client.preflight();
      } catch (error) {
        handleAwsError(error);
      }

      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "aws_agentcore.preflight_tested",
        entityType: "tool_connection",
        entityId,
        details: {
          ok: result.ok,
          region: result.region,
          authMode: result.authMode,
          modelCount: result.models.length,
          runtimeCount: result.runtimes.length,
        },
      });

      res.json(result);
    },
  );

  router.get(
    "/companies/:companyId/aws-agentcore/connections/:connectionId/models",
    assertValidConnectionIdParam,
    managementGuard(
      "connections:read",
      "GET /companies/:companyId/aws-agentcore/connections/:connectionId/models",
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
          "Viewers cannot discover models on AWS Bedrock & AgentCore connections",
        );
      }
      await assertAwsAgentCoreEnabled();
      const connectionId = z.string().uuid().parse(req.params.connectionId);

      const resolved = await resolveCompanyAwsAgentCoreConnection(db, {
        companyId,
        connectionId,
        userId,
        agentId: req.actor.type === "agent" ? req.actor.agentId : null,
        clientOptions,
      });

      res.setHeader("Cache-Control", "no-store");
      try {
        const models = await resolved.client.listModels();
        res.json({
          connectionId: resolved.connectionId,
          region: resolved.config.region,
          openAiBaseUrl: resolved.endpoints.openAiBaseUrl,
          models,
        });
      } catch (error) {
        handleAwsError(error);
      }
    },
  );

  router.get(
    "/companies/:companyId/aws-agentcore/connections/:connectionId/runtimes",
    assertValidConnectionIdParam,
    managementGuard(
      "connections:read",
      "GET /companies/:companyId/aws-agentcore/connections/:connectionId/runtimes",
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
          "Viewers cannot discover runtimes on AWS Bedrock & AgentCore connections",
        );
      }
      await assertAwsAgentCoreEnabled();
      const connectionId = z.string().uuid().parse(req.params.connectionId);

      const resolved = await resolveCompanyAwsAgentCoreConnection(db, {
        companyId,
        connectionId,
        userId,
        agentId: req.actor.type === "agent" ? req.actor.agentId : null,
        clientOptions,
      });

      res.setHeader("Cache-Control", "no-store");
      try {
        const runtimes = await resolved.client.listRuntimes();
        const consoleUrl = buildAwsAgentCoreConsoleUrl({
          region: resolved.config.region,
        });
        res.json({
          connection: {
            id: resolved.connectionId,
            name: resolved.name,
            region: resolved.config.region,
            accountId: resolved.config.accountId,
            authMode: resolved.config.authMode,
            consoleUrl,
            status: "connected",
            enabled: true,
          },
          connectionId: resolved.connectionId,
          region: resolved.config.region,
          consoleUrl,
          runtimes,
        });
      } catch (error) {
        handleAwsError(error);
      }
    },
  );

  return router;
}
