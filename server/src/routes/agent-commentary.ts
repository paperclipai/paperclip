import { Router, type Request } from "express";
import { companies, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { agentCommentaryQuerySchema, isUuidLike } from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../errors.js";
import { assertNotSupportSession, withoutGoogleCommentaryForSupportSession } from "../services/cloud-support-session.js";
import { submitAgentCommentary } from "../services/agent-commentary.js";
import { agentCommentaryReader } from "../services/agent-commentary-reader.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { accessService } from "../services/access.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

export function agentCommentaryRoutes(db: Db) {
  const router = Router();
  const reader = agentCommentaryReader(db);
  const access = accessService(db);

  // Agents can submit commentary. They read only their own entries unless they
  // hold commentary:view, which no agent has by default. A denial names the
  // human page so the agent can send the person somewhere useful.
  async function denyAgentRead(companyId: string): Promise<never> {
    const [company] = await db.select({ issuePrefix: companies.issuePrefix }).from(companies).where(eq(companies.id, companyId)).limit(1);
    throw forbidden("User access required", company ? {
      remediation: `Agents read only their own commentary unless granted commentary:view. People with commentary access can read it on the Commentary page; give them this link: [Commentary](/${company.issuePrefix}/activity/commentary).`,
    } : undefined);
  }

  async function agentCanReadAll(req: Request, companyId: string) {
    return req.actor.type === "agent" && !!req.actor.agentId
      && await access.hasPermission(companyId, "agent", req.actor.agentId, "commentary:view");
  }

  async function authorizeBoardRead(req: Request, companyId: string) {
    assertBoard(req);
    const needsPermissionCheck = req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin;
    if (needsPermissionCheck && !req.actor.userId) {
      throw forbidden("Missing permission: commentary:view");
    }
    const [allowed, readCondition] = await Promise.all([
      needsPermissionCheck
        ? access.canUser(companyId, req.actor.userId!, "commentary:view")
        : Promise.resolve(true),
      issueReadSqlCondition(db, req.actor),
    ]);
    if (!allowed) {
      throw forbidden("Missing permission: commentary:view");
    }
    return readCondition;
  }

  router.get("/companies/:companyId/agent-commentary", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const query = agentCommentaryQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid agent commentary filters", query.error.issues);
    if (req.actor.type === "agent") {
      // Without the grant, only an explicit request for its own entries is allowed.
      const isSelfQuery = Boolean(req.actor.agentId) && query.data.agentId === req.actor.agentId;
      const [canReadAll, readCondition] = await Promise.all([
        isSelfQuery ? Promise.resolve(true) : agentCanReadAll(req, companyId),
        issueReadSqlCondition(db, req.actor),
      ]);
      if (!canReadAll) await denyAgentRead(companyId);
      res.json(await reader.list(companyId, query.data, readCondition));
      return;
    }
    if (req.actor.type !== "board") await denyAgentRead(companyId);
    const readCondition = await authorizeBoardRead(req, companyId);
    // A search would tell what a hidden entry says.
    if (query.data.q) assertNotSupportSession(req.actor);
    const page = await reader.list(companyId, query.data, readCondition);
    res.json({ ...page, items: await withoutGoogleCommentaryForSupportSession(db, req.actor, companyId, page.items) });
  });

  router.get("/companies/:companyId/agent-commentary/:id", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const id = req.params.id as string;
    if (req.actor.type === "agent") {
      const [canReadAll, readCondition] = await Promise.all([
        agentCanReadAll(req, companyId),
        isUuidLike(id) ? issueReadSqlCondition(db, req.actor) : Promise.resolve(null),
      ]);
      const entry = readCondition ? await reader.get(companyId, id, readCondition) : null;
      if (!canReadAll && entry?.agent.id !== req.actor.agentId) await denyAgentRead(companyId);
      if (!entry) throw notFound("Commentary not found");
      res.json(entry);
      return;
    }
    if (req.actor.type !== "board") await denyAgentRead(companyId);
    const readCondition = await authorizeBoardRead(req, companyId);
    if (!isUuidLike(id)) throw notFound("Commentary not found");
    const entry = await reader.get(companyId, id, readCondition);
    if (!entry) throw notFound("Commentary not found");
    res.json((await withoutGoogleCommentaryForSupportSession(db, req.actor, companyId, [entry]))[0]);
  });
  router.post("/companies/:companyId/agent-commentary", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.runId) {
      throw forbidden("Feedback requires an authenticated agent run");
    }
    const result = await submitAgentCommentary(db, {
      companyId, agentId: req.actor.agentId, runId: req.actor.runId, agentApiKeyId: req.actor.keyId,
    }, req.body);
    res.status(result.replayed ? 200 : 201).json(result);
  });
  return router;
}
