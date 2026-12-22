import { Router } from "express";
import type { Db } from "@paperclipai/db";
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

  router.post("/api/mcp/foundry-runs/:runId", async (req, res) => {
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
