import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { retroDecisionSchema, retroPromptSchema } from "@paperclipai/shared";
import { z } from "zod";
import { badRequest, forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService } from "../services/access.js";
import type { IssueAssignmentWakeupDeps } from "../services/issue-assignment-wakeup.js";
import { retroService } from "../services/retros.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

function id(req: Request, name: string) {
  const parsed = z.uuid().safeParse(req.params[name]);
  if (!parsed.success) throw badRequest(`Invalid ${name}`);
  return parsed.data;
}

export function retroRoutes(db: Db, heartbeat: IssueAssignmentWakeupDeps) {
  const router = Router();
  const service = retroService(db, heartbeat);
  const access = accessService(db);
  const path = "/companies/:companyId/retros";

  async function authorize(req: Request) {
    const companyId = id(req, "companyId");
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("An identified board operator is required.");
    const actor = { ...req.actor, type: "board" as const, userId: req.actor.userId };
    const admin = actor.source === "local_implicit" || actor.isInstanceAdmin;
    if (!admin && !await access.canUser(companyId, actor.userId, "agents:configure")) {
      throw forbidden("Configure agents permission is required to review retros.");
    }
    return { companyId, actor, canAssign: () => admin ? true : access.canUser(companyId, actor.userId, "tasks:assign") };
  }

  router.get(path, async (req, res) => {
    const { companyId, actor } = await authorize(req);
    res.json(await service.list(companyId, actor));
  });
  router.get(`${path}/pending`, async (req, res) => {
    const { companyId } = await authorize(req);
    res.json({ pending: await service.pendingCount(companyId) });
  });
  router.get(`${path}/:retroId`, async (req, res) => {
    const { companyId } = await authorize(req);
    res.json(await service.detail(companyId, id(req, "retroId")));
  });
  router.put(`${path}/prompt`, validate(retroPromptSchema), async (req, res) => {
    const { companyId, actor } = await authorize(req);
    await service.savePrompt(companyId, actor, req.body.prompt);
    res.status(204).end();
  });
  router.post(path, async (req, res) => {
    const { companyId, actor, canAssign } = await authorize(req);
    if (!await canAssign()) throw forbidden("Assign tasks permission is required to generate retros.");
    res.status(202).json(await service.start(companyId, actor));
  });
  router.patch(`${path}/:retroId/suggestions/:suggestionId`, validate(retroDecisionSchema), async (req, res) => {
    const { companyId, actor } = await authorize(req);
    await service.decide(companyId, id(req, "retroId"), id(req, "suggestionId"), actor, req.body.decision);
    res.status(204).end();
  });
  router.delete(`${path}/:retroId`, async (req, res) => {
    const { companyId, actor } = await authorize(req);
    await service.remove(companyId, id(req, "retroId"), actor);
    res.status(204).end();
  });
  router.post(`${path}/:retroId/apply`, async (req, res) => {
    const { companyId, actor, canAssign } = await authorize(req);
    await service.apply(companyId, id(req, "retroId"), actor, Boolean(await canAssign()));
    res.json(await service.detail(companyId, id(req, "retroId")));
  });
  return router;
}
