import { Router } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { agentIdentityPolicySchema, type DeploymentMode } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { headlessIdentityService } from "../services/headless-identity.js";

const connectAgentBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  role: z.string().trim().min(1).max(60).optional(),
  ttlSec: z.number().int().positive().optional(),
});

const updateAgentIdentityPolicyBodySchema = z.object({
  agentIdentityPolicy: agentIdentityPolicySchema,
});

export function headlessIdentityRoutes(
  db: Db,
  opts: { deploymentMode?: DeploymentMode } = {},
) {
  const router = Router();
  const svc = headlessIdentityService(db, opts);

  router.get("/companies/resolve-default", async (req, res) => {
    const companyQuery =
      typeof req.query.company === "string" ? req.query.company : undefined;
    const resolved = await svc.resolveDefaultCompany(req, companyQuery);
    res.json(resolved);
  });

  router.get("/whoami", async (req, res) => {
    const companyIdQuery =
      typeof req.query.companyId === "string"
        ? req.query.companyId
        : typeof req.query.company === "string"
          ? req.query.company
          : undefined;
    const info = await svc.whoami(req, companyIdQuery);
    res.json(info);
  });

  router.post(
    "/companies/:companyId/agents/connect",
    validate(connectAgentBodySchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const connected = await svc.connectAgent(req, companyId, req.body);
      res.status(201).json(connected);
    },
  );

  router.patch(
    "/companies/:companyId/agent-identity-policy",
    validate(updateAgentIdentityPolicyBodySchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const updated = await svc.updateAgentIdentityPolicy(
        req,
        companyId,
        req.body.agentIdentityPolicy,
      );
      res.json(updated);
    },
  );

  return router;
}
