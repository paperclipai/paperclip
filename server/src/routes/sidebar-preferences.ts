import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  isSidebarPinKeyForCompany,
  upsertSidebarOrderPreferenceSchema,
  upsertSidebarPinnedNavigationSchema,
} from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity, sidebarPreferenceService } from "../services/index.js";
import { assertBoard, assertCompanyAccess, getActorInfo, hasCompanyAccess } from "./authz.js";
import { parseOptionalUserIdQuery, resolveUserInboxReadContext } from "./user-inbox-read-authz.js";
import { isCloudSupportSession } from "../services/cloud-support-session.js";
import { recordUserPresence } from "../services/user-presence.js";

function requireBoardUserId(req: Request, res: Response): string | null {
  assertBoard(req);
  if (!req.actor.userId) {
    res.status(403).json({ error: "User context required" });
    return null;
  }
  return req.actor.userId;
}

/**
 * Pins are the caller's own interface setting, so an active viewer may save
 * them even though viewer access is otherwise read-only. Every other caller
 * (including board API keys) goes through the normal company write check.
 */
function assertOwnPreferenceWriteAccess(req: Request, companyId: string) {
  if (req.actor.type === "board" && req.actor.source !== "board_key" && hasCompanyAccess(req, companyId)) {
    const membership = Array.isArray(req.actor.memberships)
      ? req.actor.memberships.find((item) => item.companyId === companyId)
      : undefined;
    if (membership?.status === "active" && membership.membershipRole === "viewer") return;
  }
  assertCompanyAccess(req, companyId);
}

export function sidebarPreferenceRoutes(db: Db) {
  const router = Router();
  const svc = sidebarPreferenceService(db);

  router.get("/sidebar-preferences/me", async (req, res) => {
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    res.json(await svc.getCompanyOrder(userId));
  });

  router.put("/sidebar-preferences/me", validate(upsertSidebarOrderPreferenceSchema), async (req, res) => {
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    res.json(await svc.upsertCompanyOrder(userId, req.body.orderedIds));
  });

  router.post("/companies/:companyId/presence", async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = requireBoardUserId(req, res);
    if (!userId) return;
    if (!hasCompanyAccess(req, companyId)) throw forbidden("User does not have access to this company");
    if (!isCloudSupportSession(req.actor) && req.actor.source !== "board_key") await recordUserPresence(db, { companyId, userId });
    res.status(204).end();
  });

  router.get("/companies/:companyId/sidebar-preferences/me", async (req, res) => {
    const companyId = req.params.companyId as string;
    const requestedUserId = parseOptionalUserIdQuery(req.query.userId);
    const ctx = await resolveUserInboxReadContext(db, req, companyId, { requestedUserId });
    res.json(await svc.getProjectOrder(companyId, ctx.userId));
  });

  router.put(
    "/companies/:companyId/sidebar-preferences/me",
    validate(upsertSidebarOrderPreferenceSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const userId = requireBoardUserId(req, res);
      if (!userId) return;

      const result = await svc.upsertProjectOrder(companyId, userId, req.body.orderedIds);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "sidebar_preferences.project_order_updated",
        entityType: "company",
        entityId: companyId,
        details: {
          userId,
          orderedIds: result.orderedIds,
        },
      });
      res.json(result);
    },
  );

  router.get("/companies/:companyId/sidebar-preferences/me/pins", async (req, res) => {
    const companyId = req.params.companyId as string;
    const requestedUserId = parseOptionalUserIdQuery(req.query.userId);
    const ctx = await resolveUserInboxReadContext(db, req, companyId, { requestedUserId });
    res.json(await svc.getPinnedNavigation(companyId, ctx.userId));
  });

  router.put(
    "/companies/:companyId/sidebar-preferences/me/pins",
    validate(upsertSidebarPinnedNavigationSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertOwnPreferenceWriteAccess(req, companyId);
      const userId = requireBoardUserId(req, res);
      if (!userId) return;
      const pins = req.body.pins as string[];
      const foreign = pins.filter((key) => !isSidebarPinKeyForCompany(key, companyId));
      if (foreign.length > 0) {
        throw unprocessable("Pins must be routes or records of this company", { invalidPins: foreign.slice(0, 10) });
      }

      const result = await svc.upsertPinnedNavigation(companyId, userId, pins);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "sidebar_preferences.pinned_navigation_updated",
        entityType: "company",
        entityId: companyId,
        details: {
          userId,
          pinCount: result.pins?.length ?? 0,
        },
      });
      res.json(result);
    },
  );

  return router;
}
