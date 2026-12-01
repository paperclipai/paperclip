import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { listStandupsQuerySchema, postStandupSchema, scheduleStandupsSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { badRequest, forbidden } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { standupService } from "../services/standups.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

/**
 * Standup: each agent posts one short daily update (done, next, blockers). Agents post their
 * own; people read the feed and turn on the daily routine that asks each agent for it.
 */
export function standupRoutes(db: Db) {
  const router = Router();
  const svc = standupService(db);

  router.get("/companies/:companyId/standups", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const parsed = listStandupsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw badRequest("Invalid standup query", parsed.error.flatten());
    res.json(await svc.list(companyId, parsed.data));
  });

  router.post("/companies/:companyId/standups", validate(postStandupSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = getActorInfo(req);
    let agentId: string;
    if (actor.actorType === "agent") {
      if (!actor.agentId) throw forbidden("Agent identity missing");
      if (req.body.agentId && req.body.agentId !== actor.agentId) {
        throw forbidden("Agents can only post their own standup");
      }
      agentId = actor.agentId;
    } else {
      if (!req.body.agentId) throw badRequest("agentId is required when a person posts a standup");
      agentId = req.body.agentId;
    }
    const { standup, replaced } = await svc.upsert(companyId, agentId, req.body, { runId: actor.runId });
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId,
      runId: actor.runId,
      action: replaced ? "standup.updated" : "standup.posted",
      entityType: "agent",
      entityId: agentId,
      issueId: standup.issueId,
      details: { standupId: standup.id, date: standup.standupDate, health: standup.health },
    });
    res.status(replaced ? 200 : 201).json(standup);
  });

  router.get("/companies/:companyId/standups/schedule", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.scheduleStatus(companyId));
  });

  router.post("/companies/:companyId/standups/schedule", validate(scheduleStandupsSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = getActorInfo(req);
    if (actor.actorType !== "user") throw forbidden("Only people can turn on daily standups");
    const result = await svc.ensureSchedule(companyId, req.body, {
      userId: actor.actorId,
      runId: actor.runId,
    });
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "standup.schedule_ensured",
      entityType: "company",
      entityId: companyId,
      details: {
        created: result.created.length,
        cronExpression: req.body.cronExpression,
        timezone: req.body.timezone,
      },
    });
    res.json(result);
  });

  return router;
}
