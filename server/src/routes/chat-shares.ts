import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { checkChatShareRecipientsSchema, createChatShareSchema, listReceivedChatSharesQuerySchema } from "@paperclipai/shared";
import { badRequest, forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { chatShareService, logActivity, publishActivity } from "../services/index.js";
import type { ActivityPublication } from "../services/activity-log.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

/** Shares are sent and received by people; agents and unauthenticated callers are refused. */
function requireBoardUser(req: Request): string {
  if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("User access required");
  return req.actor.userId;
}

/** The people whose connections receive a read or unread event: the reader and the share's sender. */
function liveAudience(readerUserId: string, senderUserId: string | null): string[] {
  return senderUserId && senderUserId !== readerUserId ? [readerUserId, senderUserId] : [readerUserId];
}

export function chatShareRoutes(db: Db) {
  const router = Router();
  const svc = chatShareService(db);

  router.post(
    "/companies/:companyId/chat-shares/check-recipients",
    validate(checkChatShareRecipientsSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      requireBoardUser(req);
      res.json(await svc.checkRecipients(companyId, req.actor, req.body));
    },
  );

  router.post("/companies/:companyId/chat-shares", validate(createChatShareSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    const actor = getActorInfo(req);
    const publications: ActivityPublication[] = [];
    // The activity entry is saved with the share. A repeat of a request that
    // already made its share writes no second entry.
    const { created, ...share } = await svc.create(companyId, req.actor, userId, req.body, async (tx, made) => {
      await logActivity(tx as unknown as Db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "chat_share.created",
        entityType: "chat_share",
        entityId: made.id,
        issueId: made.issueId,
        details: { issueId: made.issueId, itemCount: made.itemCount, recipientUserIds: made.recipientUserIds },
      }, publications);
    });
    // Announced only after the commit, so a reader that refetches finds the share.
    for (const publication of publications) publishActivity(publication);
    res.status(created ? 201 : 200).json(share);
  });

  router.get("/companies/:companyId/chat-shares/received", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    const query = listReceivedChatSharesQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid query parameters", query.error.issues);
    res.json(await svc.listReceived(companyId, req.actor, userId, query.data));
  });

  router.get("/companies/:companyId/chat-shares/sent", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    const query = listReceivedChatSharesQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid query parameters", query.error.issues);
    res.json(await svc.listSent(companyId, req.actor, userId, query.data));
  });

  router.get("/companies/:companyId/chat-shares/:shareId", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    res.json(await svc.get(companyId, req.params.shareId as string, req.actor, userId));
  });

  router.post("/companies/:companyId/chat-shares/:shareId/read", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    const shareId = req.params.shareId as string;
    const { readAt, changed, senderUserId } = await svc.markRead(companyId, shareId, userId);
    if (changed) {
      const actor = getActorInfo(req);
      // Names the reader and the sender, so the live event reaches the reader's
      // other tabs and the sender's read states, and nobody else.
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "chat_share.read",
        entityType: "chat_share",
        entityId: shareId,
        details: { recipientUserIds: liveAudience(userId, senderUserId) },
      });
    }
    res.json({ readAt });
  });

  router.delete("/companies/:companyId/chat-shares/:shareId/read", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    const shareId = req.params.shareId as string;
    const { changed, senderUserId } = await svc.markUnread(companyId, shareId, userId);
    if (changed) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "chat_share.unread",
        entityType: "chat_share",
        entityId: shareId,
        details: { recipientUserIds: liveAudience(userId, senderUserId) },
      });
    }
    res.json({ readAt: null });
  });

  return router;
}
