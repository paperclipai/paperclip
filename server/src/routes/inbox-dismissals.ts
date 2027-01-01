import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { parseOptionalUserIdQuery, resolveUserInboxReadContext } from "./user-inbox-read-authz.js";
import { inboxDismissalService, logActivity } from "../services/index.js";

const ITEM_KEY_RE = /^(approval|join|run|attention|share|dm):.+$/;

/** Kinds of item whose key ends in an id that only the people concerned may see. */
const PRIVATE_ITEM_KEY_KINDS = ["share", "dm"] as const;

/**
 * The item key as the activity log records it. A `share:` key ends in the id
 * of a share, which belongs to its sender and recipients only, and a `dm:`
 * key ends in the id of the person the user talks to in private. The entry is
 * readable by the company, so only the kind is recorded for them.
 */
function activityItemKey(itemKey: string): string {
  return PRIVATE_ITEM_KEY_KINDS.find((kind) => itemKey.startsWith(`${kind}:`)) ?? itemKey;
}

const inboxDismissalSchema = z.object({
  itemKey: z.string().trim().min(1).regex(ITEM_KEY_RE, "Unsupported inbox item key"),
  kind: z.enum(["dismiss", "snooze"]).default("dismiss"),
  snoozedUntil: z.string().trim().optional(),
  // The attention card's `changeFingerprint` (PAP-749 Rule 9). Personal
  // presentation state only: a wrong value just lets the card return.
  fingerprint: z.string().trim().min(1).max(200).optional(),
}).superRefine((value, ctx) => {
  if (value.fingerprint != null && !value.itemKey.startsWith("attention:")) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["fingerprint"], message: "Only attention items carry a fingerprint" });
  }
  if (value.kind === "dismiss") {
    if (value.snoozedUntil != null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["snoozedUntil"], message: "Dismissals must not include snoozedUntil" });
    }
    return;
  }

  if (!value.snoozedUntil) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["snoozedUntil"], message: "Snooze requires snoozedUntil" });
    return;
  }
  const timestamp = new Date(value.snoozedUntil).getTime();
  if (!Number.isFinite(timestamp)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["snoozedUntil"], message: "snoozedUntil must be an ISO timestamp" });
    return;
  }
  if (timestamp <= Date.now()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["snoozedUntil"], message: "snoozedUntil must be in the future" });
  }
});

function requireBoardUser(req: Request, res: Response) {
  if (req.actor.type !== "board") {
    res.status(403).json({ error: "User authentication required" });
    return null;
  }
  if (!req.actor.userId) {
    res.status(403).json({ error: "User context required" });
    return null;
  }
  return req.actor.userId;
}

export function inboxDismissalRoutes(db: Db) {
  const router = Router();
  const svc = inboxDismissalService(db);

  router.get("/companies/:companyId/inbox-dismissals", async (req, res) => {
    const companyId = req.params.companyId as string;
    const requestedUserId = parseOptionalUserIdQuery(req.query.userId);
    const ctx = await resolveUserInboxReadContext(db, req, companyId, { requestedUserId });

    const dismissals = await svc.list(companyId, ctx.userId);
    // A `dm:` key ends in the id of the person the user talks to in private.
    // A conversation is for its two people only, so an agent is not told of it.
    res.json(ctx.isAgent ? dismissals.filter((dismissal) => !dismissal.itemKey.startsWith("dm:")) : dismissals);
  });

  router.post(
    "/companies/:companyId/inbox-dismissals",
    validate(inboxDismissalSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const userId = requireBoardUser(req, res);
      if (!userId) return;

      const fingerprint = req.body.fingerprint ?? null;
      const dismissal = req.body.kind === "snooze"
        ? await svc.snooze(companyId, userId, req.body.itemKey, new Date(req.body.snoozedUntil), new Date(), fingerprint)
        : await svc.dismiss(companyId, userId, req.body.itemKey, new Date(), fingerprint);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: dismissal.kind === "snooze" ? "inbox.snoozed" : "inbox.dismissed",
        entityType: "company",
        entityId: companyId,
        details: {
          userId,
          itemKey: activityItemKey(dismissal.itemKey),
          kind: dismissal.kind,
          dismissedAt: dismissal.dismissedAt,
          snoozedUntil: dismissal.snoozedUntil,
          fingerprint: dismissal.fingerprint,
        },
      });

      res.status(201).json(dismissal);
    },
  );

  router.delete("/companies/:companyId/inbox-dismissals/:itemKey", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req, res);
    if (!userId) return;

    const itemKey = req.params.itemKey as string;
    if (!ITEM_KEY_RE.test(itemKey)) {
      res.status(400).json({ error: "Unsupported inbox item key" });
      return;
    }

    const restored = await svc.restore(companyId, userId, itemKey);
    if (restored) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "inbox.restored",
        entityType: "company",
        entityId: companyId,
        details: {
          userId,
          itemKey: activityItemKey(restored.itemKey),
          kind: restored.kind,
          dismissedAt: restored.dismissedAt,
          snoozedUntil: restored.snoozedUntil,
        },
      });
    }

    res.status(204).send();
  });

  return router;
}
