import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  authenticateFoundryRunMcpToken,
  executeFoundryMcpJsonRpc,
} from "../services/native-runtime/foundry-mcp-service.js";

/**
 * Streamable HTTP MCP endpoint for Microsoft Foundry hired agents (Tier 1).
 *
 * Authentication is strictly run-scoped: the request must carry BOTH the
 * run-scoped `:runToken` path parameter AND a matching `Authorization: Bearer`
 * token minted for an active Paperclip run. Tokens are revoked immediately
 * when the run settles, cancels, or times out.
 */
export function foundryMcpRoutes(db: Db) {
  const router = Router();

  router.post("/api/mcp/foundry-runs/:runToken", async (req, res) => {
    const grant = authenticateFoundryRunMcpToken(
      req.params.runToken,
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
