import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { listDirectChatMessagesQuerySchema, listDirectChatsQuerySchema, markDirectChatReadSchema, sendDirectChatMessageSchema } from "@paperclipai/shared";
import { badRequest, forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { directChatService, logActivity, publishActivity } from "../services/index.js";
import type { ActivityPublication } from "../services/activity-log.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

/** Conversations between people; agents and unauthenticated callers are refused. */
function requireBoardUser(req: Request): string {
  if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("User access required");
  return req.actor.userId;
}

export function directChatRoutes(db: Db) {
  const router = Router();
  const svc = directChatService(db);

  router.get("/companies/:companyId/direct-chats", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    const query = listDirectChatsQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid query parameters", query.error.issues);
    res.json(await svc.list(companyId, userId, query.data));
  });

  // Before the route with a person's id, which would otherwise take this path.
  router.get("/companies/:companyId/direct-chats/unread-count", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    res.json({ count: await svc.unreadCount(companyId, userId) });
  });

  router.get("/companies/:companyId/direct-chats/:userId", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    const query = listDirectChatMessagesQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid query parameters", query.error.issues);
    res.json(await svc.getThread(companyId, req.actor, userId, req.params.userId as string, query.data));
  });

  router.post("/companies/:companyId/direct-chats/:userId/messages", validate(sendDirectChatMessageSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    const otherUserId = req.params.userId as string;
    const actor = getActorInfo(req);
    const publications: ActivityPublication[] = [];
    // The activity entry is saved with the message. If it were written after,
    // a failure there would fail the request with the message already saved,
    // and the repeat would find the message and never record or announce it.
    const { message, created } = await svc.send(companyId, userId, otherUserId, req.body, async (tx, sent) => {
      // Identifiers only, never the text. The live event reaches the two people and nobody else.
      await logActivity(tx as unknown as Db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "direct_chat.message_created",
        entityType: "direct_chat",
        entityId: sent.chatId,
        details: { messageId: sent.message.id, recipientUserIds: [otherUserId] },
      }, publications);
    });
    // Announced only after the commit, so a reader that refetches finds the message.
    for (const publication of publications) publishActivity(publication);
    res.status(created ? 201 : 200).json(message);
  });

  router.post("/companies/:companyId/direct-chats/:userId/read", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req);
    const otherUserId = req.params.userId as string;
    // A request with no body reads the conversation up to now.
    const input = markDirectChatReadSchema.safeParse(req.body ?? {});
    if (!input.success) throw badRequest("Invalid read request", input.error.issues);
    const actor = getActorInfo(req);
    const publications: ActivityPublication[] = [];
    // The activity entry is saved with the read. If it fails, the read is not
    // saved either, so a retry writes both.
    const { changed } = await svc.markRead(companyId, userId, otherUserId, input.data, async (tx) => {
      // Names both people: the reader's other tabs, and the sender whose shares were just read.
      await logActivity(tx as unknown as Db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "direct_chat.read",
        entityType: "direct_chat",
        entityId: otherUserId,
        details: { recipientUserIds: [userId, otherUserId] },
      }, publications);
    });
    // Announced only after the commit, so a reader that refetches finds the read state.
    for (const publication of publications) publishActivity(publication);
    res.json({ changed });
  });

  return router;
}
