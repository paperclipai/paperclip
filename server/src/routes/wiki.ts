import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { wikiCreateSchema, wikiEditSchema, wikiKeeperSchema, wikiMoveSchema, wikiQuerySchema, wikiReferenceSchema } from "@paperclipai/shared";
import { z } from "zod";
import { badRequest, forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { authorizationService } from "../services/authorization.js";
import { wikiService } from "../services/wiki.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

export function wikiRoutes(db: Db) {
  const router = Router();
  const service = wikiService(db);
  const authorization = authorizationService(db);
  const path = "/companies/:companyId/wiki";
  const pagePath = `${path}/:page`;

  async function access(req: Request) {
    const company = z.uuid().safeParse(req.params.companyId);
    if (!company.success) throw badRequest("Invalid company ID");
    const companyId = company.data.toLowerCase();
    assertCompanyAccess(req, companyId);
    const decision = await authorization.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!decision.allowed) throw forbidden("Wiki access is outside this actor's authorization boundary");
    const actor = getActorInfo(req);
    const readOnly = req.actor.type === "board" && req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin
      && req.actor.memberships?.find((item) => item.companyId === companyId)?.membershipRole === "viewer";
    return { companyId, actor: { ...actor, readOnly } };
  }

  function reference(req: Request) {
    const result = wikiReferenceSchema.safeParse(req.params.page);
    if (!result.success) throw badRequest("Invalid page reference");
    return result.data;
  }

  router.get(path, async (req, res) => {
    const { companyId } = await access(req);
    const query = wikiQuerySchema.optional().safeParse(req.query.q);
    if (!query.success) throw badRequest("Invalid wiki search query");
    res.json(await service.list(companyId, query.data));
  });
  router.get(pagePath, async (req, res) => {
    const { companyId, actor } = await access(req);
    res.json(await service.get(companyId, reference(req), actor));
  });
  router.post(path, validate(wikiCreateSchema), async (req, res) => {
    const { companyId, actor } = await access(req);
    res.status(201).json(await service.create(companyId, actor, req.body));
  });
  router.patch(pagePath, validate(wikiEditSchema), async (req, res) => {
    const { companyId, actor } = await access(req);
    res.json(await service.edit(companyId, reference(req), actor, req.body));
  });
  router.patch(`${pagePath}/move`, validate(wikiMoveSchema), async (req, res) => {
    const { companyId, actor } = await access(req);
    res.json(await service.move(companyId, reference(req), actor, req.body));
  });
  router.patch(`${pagePath}/keeper`, validate(wikiKeeperSchema), async (req, res) => {
    const { companyId, actor } = await access(req);
    res.json(await service.setKeeper(companyId, reference(req), actor, req.body.keeperAgentId));
  });
  router.delete(pagePath, async (req, res) => {
    const { companyId, actor } = await access(req);
    await service.archive(companyId, reference(req), actor);
    res.status(204).end();
  });
  return router;
}
