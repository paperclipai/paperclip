import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  createIdeaSchema,
  listIdeasQuerySchema,
  updateIdeaGuidanceSchema,
  updateIdeaSchema,
} from "@paperclipai/shared";
import { badRequest, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { ideaService } from "../services/ideas.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

/**
 * Ideas: agents suggest improvements, and the board turns them into tasks or
 * dismisses them. The board also writes the guidance agents read before they
 * suggest anything.
 */
export function ideaRoutes(db: Db) {
  const router = Router();
  const svc = ideaService(db);

  async function log(req: Request, input: {
    companyId: string;
    action: string;
    entityType: string;
    entityId: string;
    details?: Record<string, unknown>;
  }) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: input.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      details: input.details,
    });
  }

  function boardUserId(req: Request): string | null {
    return req.actor.type === "board" ? req.actor.userId ?? null : null;
  }

  router.get("/companies/:companyId/ideas", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const parsed = listIdeasQuerySchema.safeParse(req.query);
    if (!parsed.success) throw badRequest("status must be open, accepted, dismissed or all");
    res.json(await svc.list(companyId, parsed.data.status ?? "all"));
  });

  router.post("/companies/:companyId/ideas", validate(createIdeaSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = getActorInfo(req);
    const { idea, created } = await svc.create(companyId, req.body, {
      agentId: req.actor.type === "agent" ? req.actor.agentId ?? null : null,
      userId: boardUserId(req),
      runId: actor.runId ?? null,
    });
    if (created) {
      await log(req, {
        companyId,
        action: "idea.created",
        entityType: "idea",
        entityId: idea.id,
        details: { kind: idea.kind, title: idea.title, score: idea.score },
      });
    }
    res.status(created ? 201 : 200).json(idea);
  });

  router.patch("/ideas/:ideaId", validate(updateIdeaSchema), async (req, res) => {
    const idea = await svc.getById(req.params.ideaId as string);
    if (!idea) throw notFound("Idea not found");
    assertCompanyAccess(req, idea.companyId);
    assertBoard(req);
    const updated = await svc.update(idea, req.body, boardUserId(req));
    await log(req, {
      companyId: idea.companyId,
      action: updated.status === "open" ? "idea.reopened" : `idea.${updated.status}`,
      entityType: "idea",
      entityId: idea.id,
      details: {
        title: updated.title,
        previousStatus: idea.status,
        status: updated.status,
        issueId: updated.issueId,
        hasComment: !!updated.comment,
      },
    });
    res.json(updated);
  });

  router.get("/companies/:companyId/ideas/guidance", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.getGuidance(companyId));
  });

  router.put("/companies/:companyId/ideas/guidance", validate(updateIdeaGuidanceSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const guidance = await svc.setGuidance(companyId, req.body.prompt, boardUserId(req));
    await log(req, {
      companyId,
      action: "idea.guidance_updated",
      entityType: "company",
      entityId: companyId,
      details: { isDefault: guidance.isDefault, length: guidance.prompt.length },
    });
    res.json(guidance);
  });

  return router;
}
