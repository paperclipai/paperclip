import type { IncomingMessage, ServerResponse } from "node:http";
import { Router } from "express";
import { and, eq } from "drizzle-orm";
import {
  agents,
  companySecrets,
  connectionGrants,
  environmentLeases,
  heartbeatRuns,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  isAwsAgentCoreRuntimeAgentConfig,
  parseMicrosoftFoundryProjectEndpoint,
  resolveAwsAgentCoreRegionEndpoints,
} from "@paperclipai/shared";
import { aiConnectionService } from "../services/ai-connections.js";
import {
  parseAwsAgentCoreRuntimeProviderProfile,
  type AwsAgentCoreRuntimeRunnerProviderProfile,
} from "../services/native-runtime/aws-agentcore-runtime-profile.js";
import {
  parseAzureFoundryProviderProfile,
  type AzureFoundryRunnerProviderProfile,
} from "../services/native-runtime/azure-foundry-profile.js";
import {
  AwsAgentCoreClientError,
  authorizeCompanyAwsAgentCoreConnection,
  DEFAULT_AWS_STS_LAUNCH_MIN_REMAINING_MS,
  defaultAwsStsCredentialCache,
  hashAwsCredentialForCache,
  resolveCompanyAwsAgentCoreConnection,
  streamAuthenticatedAwsBedrockProxyRequest,
  verifyAwsBedrockProxyClaims,
  type AwsStsCredentialCache,
  type AwsStsCredentialRequest,
} from "../services/aws-agentcore/index.js";
import { workloadIdentityService } from "../services/workload-identity.js";
import {
  DEFAULT_ENTRA_LAUNCH_MIN_REMAINING_MS,
  defaultEntraTokenCache,
  extractCallerProxyCredential,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  FOUNDRY_INFERENCE_TOKEN_SCOPE,
  hasForbiddenRawPathEncoding,
  hashSecretForTokenCache,
  isLoopbackFoundryEndpointAllowedForTest,
  MicrosoftFoundryClientError,
  resolveCompanyMicrosoftFoundryConnection,
  resolveValidatedUpstreamTargetUrl,
  streamAuthenticatedFoundryProxyRequest,
  verifyFoundryProxyClaims,
  writeJsonProxyError,
  type EntraTokenCache,
  type EntraTokenRequest,
} from "../services/microsoft-foundry/index.js";
import {
  authenticateFoundryRunMcpToken,
  executeFoundryMcpJsonRpc,
} from "../services/native-runtime/foundry-mcp-service.js";

async function handleStatelessRemoteFoundryInferenceProxy(
  db: Db,
  proxyId: string | undefined,
  rawPathAfterProxyId: string,
  req: IncomingMessage & { rawBody?: Buffer; body?: unknown; originalUrl?: string },
  res: ServerResponse,
  options?: {
    tokenCache?: EntraTokenCache;
    upstreamFetch?: typeof fetch;
    nowMs?: () => number;
  },
): Promise<void> {
  const fullUrl = req.originalUrl ?? req.url ?? "";
  const qIndex = fullUrl.indexOf("?");
  const rawFullPathname = qIndex >= 0 ? fullUrl.slice(0, qIndex) : fullUrl;
  const querySuffix = qIndex >= 0 ? fullUrl.slice(qIndex) : "";
  if (
    hasForbiddenRawPathEncoding(rawFullPathname) ||
    hasForbiddenRawPathEncoding(rawPathAfterProxyId)
  ) {
    writeJsonProxyError(res, 400, "Invalid Foundry inference request path.");
    return;
  }

  const nowMs = options?.nowMs ? options.nowMs() : Date.now();
  const supplied = extractCallerProxyCredential(req);
  const claims = verifyFoundryProxyClaims(proxyId, supplied, nowMs);
  if (!claims) {
    writeJsonProxyError(
      res,
      401,
      "Unauthorized or expired Paperclip Foundry inference proxy credential.",
      "authentication_error",
    );
    return;
  }

  const normalizedPath = `/${rawPathAfterProxyId.replace(/^\/+/, "")}`;
  if (
    normalizedPath !== claims.pathPrefix &&
    !normalizedPath.startsWith(`${claims.pathPrefix}/`)
  ) {
    writeJsonProxyError(res, 404, "Foundry inference proxy route not found.");
    return;
  }
  const relSubpath = normalizedPath.slice(claims.pathPrefix.length);

  if (!claims.runId && !claims.probeLeaseId) {
    writeJsonProxyError(
      res,
      401,
      "Foundry inference proxy session has no active run or probe binding.",
      "authentication_error",
    );
    return;
  }

  if (claims.runId) {
    const [liveRun] = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        status: heartbeatRuns.status,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, claims.runId),
          eq(heartbeatRuns.companyId, claims.companyId),
        ),
      )
      .limit(1);
    if (
      !liveRun ||
      liveRun.companyId !== claims.companyId ||
      liveRun.status !== "running"
    ) {
      writeJsonProxyError(
        res,
        401,
        "Foundry inference proxy session is no longer active for this run.",
        "authentication_error",
      );
      return;
    }
  }

  if (claims.probeLeaseId) {
    const leaseIdsToCheck = claims.targetLeaseId
      ? [claims.probeLeaseId, claims.targetLeaseId]
      : [claims.probeLeaseId];
    for (const expectedLeaseId of leaseIdsToCheck) {
      const [liveLease] = await db
        .select({
          id: environmentLeases.id,
          companyId: environmentLeases.companyId,
          status: environmentLeases.status,
          expiresAt: environmentLeases.expiresAt,
        })
        .from(environmentLeases)
        .where(
          and(
            eq(environmentLeases.id, expectedLeaseId),
            eq(environmentLeases.companyId, claims.companyId),
          ),
        )
        .limit(1);
      const expiryMs =
        liveLease?.expiresAt != null
          ? new Date(liveLease.expiresAt).getTime()
          : null;
      if (
        !liveLease ||
        liveLease.companyId !== claims.companyId ||
        liveLease.status !== "active" ||
        (expiryMs !== null && (!Number.isFinite(expiryMs) || expiryMs <= nowMs))
      ) {
        writeJsonProxyError(
          res,
          401,
          "Foundry inference proxy probe session is no longer active.",
          "authentication_error",
        );
        return;
      }
    }
  }

  const [row] = await db
    .select({ connection: toolConnections, grant: connectionGrants })
    .from(toolConnections)
    .innerJoin(
      connectionGrants,
      and(
        eq(connectionGrants.companyId, toolConnections.companyId),
        eq(connectionGrants.connectionId, toolConnections.id),
      ),
    )
    .where(
      and(
        eq(toolConnections.companyId, claims.companyId),
        eq(toolConnections.id, claims.connectionId),
        eq(connectionGrants.id, claims.grantId),
      ),
    );
  if (
    !row ||
    row.connection.companyId !== claims.companyId ||
    row.connection.id !== claims.connectionId ||
    row.connection.connectionPurpose !== "ai" ||
    !row.connection.enabled ||
    row.connection.status !== "active" ||
    row.grant.companyId !== claims.companyId ||
    row.grant.id !== claims.grantId ||
    row.grant.status !== "active"
  ) {
    writeJsonProxyError(
      res,
      401,
      "Microsoft Foundry connection or grant is no longer active.",
      "authentication_error",
    );
    return;
  }

  const parsedMeta = aiConnectionMetadataSchema.safeParse(row.connection.config?.ai);
  const routing = parsedMeta.success ? parsedMeta.data.routing : undefined;
  if (
    routing?.kind !== "microsoft-foundry" ||
    routing.foundry?.authMode !== "entra_service_principal" ||
    !routing.foundry.tenantId ||
    !routing.foundry.clientId
  ) {
    writeJsonProxyError(
      res,
      401,
      "Microsoft Foundry connection routing configuration is invalid.",
      "authentication_error",
    );
    return;
  }

  const credentialRef = row.grant.credentialSecretRefs?.find(
    (ref) => ref.configPath === "ai.credential",
  );
  let secretVersion: number | null = null;
  if (claims.secretId !== null) {
    if (!credentialRef || credentialRef.secretId !== claims.secretId) {
      writeJsonProxyError(
        res,
        401,
        "Microsoft Foundry credential binding has rotated.",
        "authentication_error",
      );
      return;
    }
    const [secretRow] = await db
      .select({
        epoch: companySecrets.aiSessionEpoch,
        version: companySecrets.latestVersion,
      })
      .from(companySecrets)
      .where(
        and(
          eq(companySecrets.companyId, claims.companyId),
          eq(companySecrets.id, claims.secretId),
        ),
      );
    if (
      !secretRow ||
      (claims.secretEpoch !== null && secretRow.epoch !== claims.secretEpoch)
    ) {
      writeJsonProxyError(
        res,
        401,
        "Microsoft Foundry credential session epoch has expired.",
        "authentication_error",
      );
      return;
    }
    secretVersion = secretRow.version;
  }

  const parsedEndpoint = parseMicrosoftFoundryProjectEndpoint(
    routing.foundry.projectEndpoint,
    {
      allowLoopbackHttpForTest: isLoopbackFoundryEndpointAllowedForTest(),
    },
  );
  if (!parsedEndpoint) {
    writeJsonProxyError(res, 502, "Microsoft Foundry project endpoint is invalid.");
    return;
  }
  const upstreamBaseUrl =
    claims.pathPrefix === "/anthropic"
      ? `${parsedEndpoint.accountOrigin}/anthropic`
      : parsedEndpoint.openAiBaseUrl;
  const parsedUpstream = new URL(upstreamBaseUrl);
  const targetUrl = resolveValidatedUpstreamTargetUrl(
    upstreamBaseUrl,
    parsedUpstream.origin,
    rawFullPathname,
    relSubpath,
    querySuffix,
  );
  if (!targetUrl) {
    writeJsonProxyError(res, 400, "Invalid Foundry inference request path.");
    return;
  }

  let clientSecret: string;
  try {
    clientSecret = await aiConnectionService(db).runtimeCredential(row);
  } catch {
    writeJsonProxyError(
      res,
      401,
      "Microsoft Foundry credential could not be resolved.",
      "authentication_error",
    );
    return;
  }

  const tokenCache = options?.tokenCache ?? defaultEntraTokenCache;
  const tokenRequest: EntraTokenRequest = {
    companyId: claims.companyId,
    connectionId: claims.connectionId,
    secretRevisionOrHash:
      secretVersion !== null && claims.secretEpoch !== null
        ? `v${secretVersion}-e${claims.secretEpoch}`
        : hashSecretForTokenCache(clientSecret),
    tenantId: routing.foundry.tenantId,
    clientId: routing.foundry.clientId,
    clientSecret,
    scope: FOUNDRY_INFERENCE_TOKEN_SCOPE,
  };

  await streamAuthenticatedFoundryProxyRequest({
    tokenCache,
    tokenRequest,
    upstreamFetch: options?.upstreamFetch ?? globalThis.fetch,
    targetUrl,
    req,
    res,
  });
}

async function handleStatelessRemoteAwsBedrockInferenceProxy(
  db: Db,
  proxyId: string | undefined,
  rawPathAfterProxyId: string,
  req: IncomingMessage & { rawBody?: Buffer; body?: unknown; originalUrl?: string },
  res: ServerResponse,
  options?: {
    credentialCache?: AwsStsCredentialCache;
    upstreamFetch?: typeof fetch;
    nowMs?: () => number;
  },
): Promise<void> {
  const fullUrl = req.originalUrl ?? req.url ?? "";
  const qIndex = fullUrl.indexOf("?");
  const rawFullPathname = qIndex >= 0 ? fullUrl.slice(0, qIndex) : fullUrl;
  const querySuffix = qIndex >= 0 ? fullUrl.slice(qIndex) : "";
  if (
    hasForbiddenRawPathEncoding(rawFullPathname) ||
    hasForbiddenRawPathEncoding(rawPathAfterProxyId)
  ) {
    writeJsonProxyError(res, 400, "Invalid AWS Bedrock inference request path.");
    return;
  }

  const nowMs = options?.nowMs ? options.nowMs() : Date.now();
  const supplied = extractCallerProxyCredential(req);
  const claims = verifyAwsBedrockProxyClaims(proxyId, supplied, nowMs);
  if (!claims) {
    writeJsonProxyError(
      res,
      401,
      "Unauthorized or expired Paperclip AWS Bedrock inference proxy credential.",
      "authentication_error",
    );
    return;
  }

  const normalizedPath = `/${rawPathAfterProxyId.replace(/^\/+/, "")}`;
  if (
    normalizedPath !== claims.pathPrefix &&
    !normalizedPath.startsWith(`${claims.pathPrefix}/`)
  ) {
    writeJsonProxyError(res, 404, "AWS Bedrock inference proxy route not found.");
    return;
  }
  const relSubpath = normalizedPath.slice(claims.pathPrefix.length);

  if (!claims.runId && !claims.probeLeaseId) {
    writeJsonProxyError(
      res,
      401,
      "AWS Bedrock inference proxy session has no active run or probe binding.",
      "authentication_error",
    );
    return;
  }

  let runAgentId: string | null = null;
  let runResponsibleUserId: string | null = null;
  if (claims.runId) {
    const [liveRun] = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        responsibleUserId: heartbeatRuns.responsibleUserId,
        status: heartbeatRuns.status,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, claims.runId),
          eq(heartbeatRuns.companyId, claims.companyId),
        ),
      )
      .limit(1);
    if (
      !liveRun ||
      liveRun.companyId !== claims.companyId ||
      liveRun.status !== "running"
    ) {
      writeJsonProxyError(
        res,
        401,
        "AWS Bedrock inference proxy session is no longer active for this run.",
        "authentication_error",
      );
      return;
    }
    runAgentId = liveRun.agentId ?? null;
    runResponsibleUserId = liveRun.responsibleUserId ?? null;
  }

  if (claims.probeLeaseId) {
    const leaseIdsToCheck = claims.targetLeaseId
      ? [claims.probeLeaseId, claims.targetLeaseId]
      : [claims.probeLeaseId];
    for (const expectedLeaseId of leaseIdsToCheck) {
      const [liveLease] = await db
        .select({
          id: environmentLeases.id,
          companyId: environmentLeases.companyId,
          status: environmentLeases.status,
          expiresAt: environmentLeases.expiresAt,
        })
        .from(environmentLeases)
        .where(
          and(
            eq(environmentLeases.id, expectedLeaseId),
            eq(environmentLeases.companyId, claims.companyId),
          ),
        )
        .limit(1);
      const expiryMs =
        liveLease?.expiresAt != null
          ? new Date(liveLease.expiresAt).getTime()
          : null;
      if (
        !liveLease ||
        liveLease.companyId !== claims.companyId ||
        liveLease.status !== "active" ||
        (expiryMs !== null && (!Number.isFinite(expiryMs) || expiryMs <= nowMs))
      ) {
        writeJsonProxyError(
          res,
          401,
          "AWS Bedrock inference proxy probe session is no longer active.",
          "authentication_error",
        );
        return;
      }
    }
  }

  const [row] = await db
    .select({ connection: toolConnections, grant: connectionGrants })
    .from(toolConnections)
    .innerJoin(
      connectionGrants,
      and(
        eq(connectionGrants.companyId, toolConnections.companyId),
        eq(connectionGrants.connectionId, toolConnections.id),
      ),
    )
    .where(
      and(
        eq(toolConnections.companyId, claims.companyId),
        eq(toolConnections.id, claims.connectionId),
        eq(connectionGrants.id, claims.grantId),
      ),
    );
  if (
    !row ||
    row.connection.companyId !== claims.companyId ||
    row.connection.id !== claims.connectionId ||
    row.connection.connectionPurpose !== "ai" ||
    !row.connection.enabled ||
    row.connection.status !== "active" ||
    row.grant.companyId !== claims.companyId ||
    row.grant.id !== claims.grantId ||
    row.grant.status !== "active"
  ) {
    writeJsonProxyError(
      res,
      401,
      "AWS Bedrock & AgentCore connection or grant is no longer active.",
      "authentication_error",
    );
    return;
  }

  const parsedMeta = aiConnectionMetadataSchema.safeParse(row.connection.config?.ai);
  const routing = parsedMeta.success ? parsedMeta.data.routing : undefined;
  if (routing?.kind !== "aws-agentcore" || !routing.awsAgentcore) {
    writeJsonProxyError(
      res,
      401,
      "AWS Bedrock & AgentCore connection routing configuration is invalid.",
      "authentication_error",
    );
    return;
  }

  const credentialRef = row.grant.credentialSecretRefs?.find(
    (ref) => ref.configPath === "ai.credential",
  );
  let secretVersion: number | null = null;
  if (claims.secretId !== null) {
    if (!credentialRef || credentialRef.secretId !== claims.secretId) {
      writeJsonProxyError(
        res,
        401,
        "AWS Bedrock & AgentCore credential binding has rotated.",
        "authentication_error",
      );
      return;
    }
    const [secretRow] = await db
      .select({
        epoch: companySecrets.aiSessionEpoch,
        version: companySecrets.latestVersion,
      })
      .from(companySecrets)
      .where(
        and(
          eq(companySecrets.companyId, claims.companyId),
          eq(companySecrets.id, claims.secretId),
        ),
      );
    if (
      !secretRow ||
      (claims.secretEpoch !== null && secretRow.epoch !== claims.secretEpoch)
    ) {
      writeJsonProxyError(
        res,
        401,
        "AWS Bedrock & AgentCore credential session epoch has expired.",
        "authentication_error",
      );
      return;
    }
    secretVersion = secretRow.version;
  }

  if (claims.runId) {
    try {
      await authorizeCompanyAwsAgentCoreConnection(db, {
        companyId: claims.companyId,
        connectionId: claims.connectionId,
        grantId: claims.grantId,
        userId: runResponsibleUserId,
        agentId: runAgentId,
        allowSystemSharedWithoutUser: !runResponsibleUserId,
      });
    } catch {
      writeJsonProxyError(
        res,
        401,
        "AWS Bedrock & AgentCore connection access is no longer authorized for this run.",
        "authentication_error",
      );
      return;
    }
  }

  const awsCfg = routing.awsAgentcore;
  const awsEndpoints = resolveAwsAgentCoreRegionEndpoints(awsCfg.region);
  if (!awsEndpoints) {
    writeJsonProxyError(res, 502, "AWS Bedrock & AgentCore region is invalid.");
    return;
  }

  let secretValue: string;
  try {
    secretValue = await aiConnectionService(db).runtimeCredential(row);
  } catch {
    writeJsonProxyError(
      res,
      401,
      "AWS Bedrock & AgentCore credential could not be resolved.",
      "authentication_error",
    );
    return;
  }

  const identitySvc = workloadIdentityService(db);
  const credentialRequest: AwsStsCredentialRequest = {
    companyId: claims.companyId,
    connectionId: claims.connectionId,
    connectionName: row.connection.name,
    secretRevisionOrHash:
      secretVersion !== null && claims.secretEpoch !== null
        ? `v${secretVersion}-e${claims.secretEpoch}`
        : hashAwsCredentialForCache(secretValue),
    region: awsCfg.region,
    authMode: awsCfg.authMode,
    roleArn: awsCfg.roleArn,
    accessKeyId: awsCfg.accessKeyId,
    secretAccessKey: secretValue,
    expectedIssuer: awsCfg.workloadIdentityIssuer ?? null,
    signConnectionToken: (signInput) =>
      identitySvc.signConnectionToken(signInput),
  };

  await streamAuthenticatedAwsBedrockProxyRequest({
    credentialCache: options?.credentialCache ?? defaultAwsStsCredentialCache,
    credentialRequest,
    region: awsCfg.region,
    bedrockRuntimeOrigin: awsEndpoints.bedrockRuntimeOrigin,
    pathPrefix: claims.pathPrefix,
    relativeSubpath: relSubpath,
    querySuffix,
    discoveredModels: routing.models,
    upstreamFetch: options?.upstreamFetch ?? globalThis.fetch,
    req,
    res,
  });
}

/**
 * Streamable HTTP MCP endpoint for Microsoft Foundry hired agents (Tier 1).
 *
 * Authentication is strictly header-only and run-scoped: `:runId` is the
 * non-secret `heartbeat_runs.id` UUID, while `Authorization: Bearer <token>`
 * carries an HMAC-SHA256 signed run grant verified against live database run
 * state (`status === "running"`).
 */
export function foundryMcpRoutes(
  db: Db,
  options?: {
    foundryProxyTokenCache?: EntraTokenCache;
    foundryProxyUpstreamFetch?: typeof fetch;
    awsProxyCredentialCache?: AwsStsCredentialCache;
    awsProxyUpstreamFetch?: typeof fetch;
  },
) {
  const router = Router();

  router.all("/api/mcp/foundry-inference/:proxyId/*subpath", async (req, res) => {
    const rawSubpath = (req.params as Record<string, string | string[]>).subpath;
    const subpath = Array.isArray(rawSubpath)
      ? rawSubpath.join("/")
      : (rawSubpath ?? "");
    await handleStatelessRemoteFoundryInferenceProxy(
      db,
      req.params.proxyId,
      subpath,
      req,
      res,
      {
        tokenCache: options?.foundryProxyTokenCache,
        upstreamFetch: options?.foundryProxyUpstreamFetch,
      },
    );
  });

  router.all("/api/mcp/aws-bedrock-inference/:proxyId/*subpath", async (req, res) => {
    const rawSubpath = (req.params as Record<string, string | string[]>).subpath;
    const subpath = Array.isArray(rawSubpath)
      ? rawSubpath.join("/")
      : (rawSubpath ?? "");
    await handleStatelessRemoteAwsBedrockInferenceProxy(
      db,
      req.params.proxyId,
      subpath,
      req,
      res,
      {
        credentialCache: options?.awsProxyCredentialCache,
        upstreamFetch: options?.awsProxyUpstreamFetch,
      },
    );
  });

  router.post("/api/mcp/foundry-runs/:runId", async (req, res) => {
    const actionHeader =
      req.header("x-paperclip-foundry-action")?.trim() ||
      req.header("x-paperclip-agentcore-action")?.trim();
    if (actionHeader === "refresh_aws_credentials") {
      const grant = await authenticateFoundryRunMcpToken(
        db,
        req.params.runId,
        req.header("authorization"),
        { expectedPurpose: "token_refresh" },
      );
      if (!grant) {
        res.status(401).json({
          error: "Unauthorized or expired AWS AgentCore run credential refresh grant",
        });
        return;
      }
      try {
        let targetConnectionId = grant.connectionId;
        if (!targetConnectionId) {
          const [agentRow] = await db
            .select({ adapterConfig: agents.adapterConfig })
            .from(agents)
            .where(
              and(
                eq(agents.companyId, grant.companyId),
                eq(agents.id, grant.agentId),
              ),
            )
            .limit(1);
          const rawConfig =
            agentRow?.adapterConfig &&
            typeof agentRow.adapterConfig === "object" &&
            !Array.isArray(agentRow.adapterConfig)
              ? (agentRow.adapterConfig as Record<string, unknown>)
              : null;
          if (!rawConfig || !isAwsAgentCoreRuntimeAgentConfig(rawConfig)) {
            res.status(422).json({
              error: "Agent does not have a valid AWS AgentCore Runtime profile",
            });
            return;
          }
          let parsedProfile: AwsAgentCoreRuntimeRunnerProviderProfile;
          try {
            parsedProfile = parseAwsAgentCoreRuntimeProviderProfile(
              rawConfig,
              (_code, message) => {
                throw new Error(message);
              },
            );
          } catch {
            res.status(422).json({
              error: "Agent does not have a valid AWS AgentCore Runtime profile",
            });
            return;
          }
          targetConnectionId = parsedProfile.connectionId;
        }
        const resolved = await resolveCompanyAwsAgentCoreConnection(db, {
          companyId: grant.companyId,
          connectionId: targetConnectionId,
          userId: grant.responsibleUserId,
          agentId: grant.agentId,
          allowSystemSharedWithoutUser: !grant.responsibleUserId,
          audit: {
            responsibleUserId: grant.responsibleUserId,
            actorType: "agent",
            actorId: grant.agentId,
            issueId: grant.issueId,
            heartbeatRunId: grant.runId,
          },
        });
        const refreshed = await resolved.getAwsCredentials({
          minRemainingMs: DEFAULT_AWS_STS_LAUNCH_MIN_REMAINING_MS,
        });
        res.setHeader("Cache-Control", "no-store");
        res.status(200).json({
          accessKeyId: refreshed.accessKeyId,
          secretAccessKey: refreshed.secretAccessKey,
          sessionToken: refreshed.sessionToken ?? null,
          expiresAtUnix:
            refreshed.expiresAtMs !== null
              ? Math.floor(refreshed.expiresAtMs / 1000)
              : null,
        });
      } catch (error) {
        const status =
          error instanceof AwsAgentCoreClientError && error.status
            ? error.status
            : (error as { status?: number })?.status ?? 502;
        res.status(status >= 400 && status < 600 ? status : 502).json({
          error:
            error instanceof Error
              ? error.message
              : "Failed refreshing AWS STS credentials",
        });
      }
      return;
    }
    if (actionHeader === "refresh_entra_token") {
      const grant = await authenticateFoundryRunMcpToken(
        db,
        req.params.runId,
        req.header("authorization"),
        { expectedPurpose: "token_refresh" },
      );
      if (!grant) {
        res.status(401).json({
          error: "Unauthorized or expired Foundry run token refresh grant",
        });
        return;
      }
      try {
        const [agentRow] = await db
          .select({ adapterConfig: agents.adapterConfig })
          .from(agents)
          .where(
            and(
              eq(agents.companyId, grant.companyId),
              eq(agents.id, grant.agentId),
            ),
          )
          .limit(1);
        const rawConfig =
          agentRow?.adapterConfig &&
          typeof agentRow.adapterConfig === "object" &&
          !Array.isArray(agentRow.adapterConfig)
            ? (agentRow.adapterConfig as Record<string, unknown>)
            : null;
        if (!rawConfig || rawConfig.provider !== "azure_foundry") {
          res.status(422).json({
            error: "Agent does not have a valid Microsoft Foundry profile",
          });
          return;
        }
        let parsedProfile: AzureFoundryRunnerProviderProfile;
        try {
          parsedProfile = parseAzureFoundryProviderProfile(
            rawConfig,
            (_code, message) => {
              throw new Error(message);
            },
          );
        } catch {
          res.status(422).json({
            error: "Agent does not have a valid Microsoft Foundry profile",
          });
          return;
        }
        const resolved = await resolveCompanyMicrosoftFoundryConnection(db, {
          companyId: grant.companyId,
          connectionId: parsedProfile.connectionId,
          userId: grant.responsibleUserId,
          agentId: grant.agentId,
          allowSystemSharedWithoutUser: !grant.responsibleUserId,
          audit: {
            responsibleUserId: grant.responsibleUserId,
            actorType: "agent",
            actorId: grant.agentId,
            issueId: grant.issueId,
            heartbeatRunId: grant.runId,
          },
        });
        const refreshed = await resolved.getAccessTokenWithExpiry(
          FOUNDRY_AGENT_TOKEN_SCOPE,
          { minRemainingMs: DEFAULT_ENTRA_LAUNCH_MIN_REMAINING_MS },
        );
        res.setHeader("Cache-Control", "no-store");
        res.status(200).json({
          accessToken: refreshed.accessToken,
          expiresAtUnix:
            refreshed.expiresAtMs !== null
              ? Math.floor(refreshed.expiresAtMs / 1000)
              : null,
        });
      } catch (error) {
        const status =
          error instanceof MicrosoftFoundryClientError && error.status
            ? error.status
            : (error as { status?: number })?.status ?? 502;
        res.status(status >= 400 && status < 600 ? status : 502).json({
          error:
            error instanceof Error
              ? error.message
              : "Failed refreshing Microsoft Foundry access token",
        });
      }
      return;
    }

    const grant = await authenticateFoundryRunMcpToken(
      db,
      req.params.runId,
      req.header("authorization"),
    );
    if (!grant) {
      res.status(401).json({
        jsonrpc: "2.0",
        id: req.body?.id ?? null,
        error: {
          code: -32001,
          message: "Unauthorized or expired Foundry run MCP token",
        },
      });
      return;
    }

    const result = await executeFoundryMcpJsonRpc(db, grant, req.body);
    if (result.status === 202) {
      res.status(202).end();
      return;
    }
    res.status(result.status).json(result.body);
  });

  return router;
}
