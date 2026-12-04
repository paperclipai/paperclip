import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { importRecentTasksSchema, recordRecentTaskSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { issueService, logActivity, recentTaskService } from "../services/index.js";
import { assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireBoardUserId(req: Request, res: Response): string | null {
  assertBoard(req);
  if (!req.actor.userId) {
    res.status(403).json({ error: "Board user context required" });
    return null;
  }
  return req.actor.userId;
}

/** Personal sidebar Recents, kept on the server so every client shows the same list. */
export function recentTaskRoutes(db: Db) {
  const router = Router();
  const svc = recentTaskService(db);
  const issues = issueService(db);

  async function logChange(
    req: Request,
    companyId: string,
    action: "recent_tasks.recorded" | "recent_tasks.imported" | "recent_tasks.removed",
    details: Record<string, unknown>,
  ) {
    const actor = getActorInfo(req);
    // Company entity keeps these personal navigation receipts out of task
    // activity; clients refresh their own Recents from the userId.
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action,
      entityType: "company",
      entityId: companyId,
      details,
    });
  }

  router.get("/companies/:companyId/recent-tasks/me", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await svc.list(companyId, userId));
  });

  router.post("/companies/:companyId/recent-tasks/me", validate(recordRecentTaskSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    const { issueId, touch } = req.body as { issueId: string; touch: boolean };
    const issue = await getAccessibleResource(req, res, issues.getById(issueId), "Issue not found");
    if (!issue) return;
    if (issue.companyId !== companyId) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    const entry = await svc.record(companyId, userId, issueId, touch);
    if (entry) await logChange(req, companyId, "recent_tasks.recorded", { userId, issueId });
    res.json({ entry });
  });

  router.post("/companies/:companyId/recent-tasks/me/import", validate(importRecentTasksSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    const imported = await svc.importEntries(companyId, userId, req.body.entries);
    if (imported > 0) await logChange(req, companyId, "recent_tasks.imported", { userId, count: imported });
    res.json(await svc.list(companyId, userId));
  });

  router.delete("/companies/:companyId/recent-tasks/me/:issueId", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    const issueId = req.params.issueId as string;
    if (!UUID_PATTERN.test(issueId)) {
      res.status(400).json({ error: "issueId must be a UUID" });
      return;
    }
    const removed = await svc.remove(companyId, userId, issueId);
    if (removed) await logChange(req, companyId, "recent_tasks.removed", { userId, issueId });
    res.status(204).end();
  });

  return router;
}
