import { Router } from "express";
import { and, eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { azureFoundryRunnerAgentConfigSchema } from "@paperclipai/shared";
import {
  DEFAULT_ENTRA_LAUNCH_MIN_REMAINING_MS,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  handleRemoteFoundryInferenceProxyRequest,
  MicrosoftFoundryClientError,
  resolveCompanyMicrosoftFoundryConnection,
} from "../services/microsoft-foundry/index.js";
import {
  authenticateFoundryRunMcpToken,
  executeFoundryMcpJsonRpc,
} from "../services/native-runtime/foundry-mcp-service.js";

/**
 * Streamable HTTP MCP endpoint for Microsoft Foundry hired agents (Tier 1).
 *
 * Authentication is strictly header-only and run-scoped: `:runId` is the
 * non-secret `heartbeat_runs.id` UUID, while `Authorization: Bearer <token>`
 * carries an HMAC-SHA256 signed run grant verified against live database run
 * state (`status === "running"`).
 */
export function foundryMcpRoutes(db: Db) {
  const router = Router();

  router.all("/api/mcp/foundry-inference/:proxyId/*subpath", async (req, res) => {
    const rawSubpath = (req.params as Record<string, string | string[]>).subpath;
    const subpath = Array.isArray(rawSubpath)
      ? rawSubpath.join("/")
      : (rawSubpath ?? "");
    await handleRemoteFoundryInferenceProxyRequest(
      req.params.proxyId,
      subpath,
      req,
      res,
    );
  });

  router.post("/api/mcp/foundry-runs/:runId", async (req, res) => {
    const actionHeader = req.header("x-paperclip-foundry-action")?.trim();
    if (actionHeader === "refresh_entra_token") {
      const grant = await authenticateFoundryRunMcpToken(
        db,
        req.params.runId,
        req.header("authorization"),
        { allowTokenRefreshPurpose: true },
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
        const parsedProfile = azureFoundryRunnerAgentConfigSchema.safeParse(
          agentRow?.adapterConfig,
        );
        if (!parsedProfile.success) {
          res.status(422).json({
            error: "Agent does not have a valid Microsoft Foundry profile",
          });
          return;
        }
        const resolved = await resolveCompanyMicrosoftFoundryConnection(db, {
          companyId: grant.companyId,
          connectionId: parsedProfile.data.connectionId,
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
