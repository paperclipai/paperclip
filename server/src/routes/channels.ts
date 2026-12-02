import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  channelThreadsInboxQuerySchema,
  createChannelSchema,
  createChannelThreadSchema,
  postChannelThreadMessageSchema,
  updateChannelSchema,
  updateChannelThreadSchema,
  updateChannelThreadStateSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { badRequest, forbidden, notFound } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { channelService, type ChannelThreadView } from "../services/channels.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

/**
 * Channels: long-lived threads about one subject, for people and agents. People manage
 * channels and threads; agents take part when someone @mentions them in a thread.
 */
export function channelRoutes(db: Db) {
  const router = Router();
  const svc = channelService(db);

  type Req = Parameters<typeof getActorInfo>[0];

  function requireBoardUser(req: Req) {
    const actor = getActorInfo(req);
    if (actor.actorType !== "user") throw forbidden("Only people can use channels here");
    return actor;
  }

  function viewerId(req: Req) {
    const actor = getActorInfo(req);
    return actor.actorType === "user" ? actor.actorId : null;
  }

  async function loadChannel(req: Req, id: string) {
    const row = await svc.getChannelRow(id);
    if (!row || row.archivedAt) throw notFound("Channel not found");
    assertCompanyAccess(req, row.companyId);
    await svc.assertCanSee(row, viewerId(req));
    return row;
  }

  async function loadThread(req: Req, id: string) {
    const row = await svc.getThreadRow(id);
    if (!row || row.archivedAt) throw notFound("Thread not found");
    await loadChannel(req, row.channelId);
    return row;
  }

  async function logCommentAdded(req: Req, thread: { companyId: string; issueId: string; id: string }, commentId: string) {
    const actor = getActorInfo(req);
    // Logging the comment publishes the live event that refreshes viewers and hands the turn on.
    await logActivity(db, {
      companyId: thread.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "issue.comment_added",
      entityType: "issue",
      entityId: thread.issueId,
      issueId: thread.issueId,
      details: { commentId, source: "channel_thread", threadId: thread.id },
    });
  }

  router.get("/companies/:companyId/channels", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.listChannels(companyId, viewerId(req)));
  });

  router.post("/companies/:companyId/channels", validate(createChannelSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = requireBoardUser(req);
    const channel = await svc.createChannel(companyId, req.body, actor.actorId);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "channel.created",
      entityType: "channel",
      entityId: channel.id,
      details: { name: channel.name },
    });
    res.status(201).json(channel);
  });

  router.get("/channels/:id", async (req, res) => {
    const row = await loadChannel(req, req.params.id as string);
    res.json(await svc.getChannel(row.id, viewerId(req)));
  });

  router.patch("/channels/:id", validate(updateChannelSchema), async (req, res) => {
    const row = await loadChannel(req, req.params.id as string);
    const actor = requireBoardUser(req);
    const channel = await svc.updateChannel(row.id, req.body, actor.actorId);
    await logActivity(db, {
      companyId: row.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "channel.updated",
      entityType: "channel",
      entityId: row.id,
      details: { changes: Object.keys(req.body) },
    });
    res.json(channel);
  });

  router.delete("/channels/:id", async (req, res) => {
    const row = await loadChannel(req, req.params.id as string);
    const actor = requireBoardUser(req);
    await svc.archiveChannel(row.id);
    await logActivity(db, {
      companyId: row.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "channel.archived",
      entityType: "channel",
      entityId: row.id,
      details: { name: row.name },
    });
    res.json({ ok: true });
  });

  router.post("/channels/:id/join", async (req, res) => {
    const row = await svc.getChannelRow(req.params.id as string);
    if (!row || row.archivedAt) throw notFound("Channel not found");
    assertCompanyAccess(req, row.companyId);
    const actor = requireBoardUser(req);
    res.json(await svc.join(row.id, actor.actorId));
  });

  router.post("/channels/:id/leave", async (req, res) => {
    const row = await loadChannel(req, req.params.id as string);
    const actor = requireBoardUser(req);
    await svc.leave(row.id, actor.actorId);
    res.json({ ok: true });
  });

  router.get("/channels/:id/agents", async (req, res) => {
    const row = await loadChannel(req, req.params.id as string);
    res.json(await svc.mentionableAgents(row.id));
  });

  router.get("/companies/:companyId/channel-threads", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const view = String(req.query.view ?? "");
    const channelId = typeof req.query.channelId === "string" ? req.query.channelId : null;
    if (view === "inbox") {
      const actor = requireBoardUser(req);
      const cursor = channelThreadsInboxQuerySchema.safeParse(req.query);
      if (!cursor.success) throw badRequest("Invalid thread inbox cursor");
      const { before, beforeId } = cursor.data;
      res.json(await svc.listInbox(companyId, actor.actorId, before && beforeId ? { before, beforeId } : undefined));
      return;
    }
    if (view === "timeline" && channelId) {
      const actor = requireBoardUser(req);
      res.json(await svc.listTimeline(companyId, channelId, actor.actorId));
      return;
    }
    let parsed: ChannelThreadView;
    if (channelId) parsed = { kind: "channel", channelId };
    else if (view === "unread" || view === "saved") parsed = { kind: view };
    else throw badRequest("Pass channelId, or view=unread or view=saved");
    res.json(await svc.listThreads(companyId, parsed, viewerId(req)));
  });

  router.post("/companies/:companyId/channel-threads/read-all", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = requireBoardUser(req);
    res.json(await svc.markAllRead(companyId, actor.actorId));
  });

  router.post("/channels/:id/threads", validate(createChannelThreadSchema), async (req, res) => {
    const row = await loadChannel(req, req.params.id as string);
    const actor = requireBoardUser(req);
    const { thread, comment } = await svc.createThread(row.id, req.body, actor.actorId);
    await logActivity(db, {
      companyId: row.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "channel.thread_created",
      entityType: "channel",
      entityId: row.id,
      issueId: thread.issueId,
      details: { threadId: thread.id, title: thread.title },
    });
    await logCommentAdded(req, thread, comment.id);
    res.status(201).json(await svc.getThread(thread.id, actor.actorId));
  });

  router.get("/channel-threads/:id", async (req, res) => {
    const row = await loadThread(req, req.params.id as string);
    res.json(await svc.getThread(row.id, viewerId(req)));
  });

  router.patch("/channel-threads/:id", validate(updateChannelThreadSchema), async (req, res) => {
    const row = await loadThread(req, req.params.id as string);
    const actor = requireBoardUser(req);
    res.json(await svc.updateThread(row.id, req.body, actor.actorId));
  });

  router.delete("/channel-threads/:id", async (req, res) => {
    const row = await loadThread(req, req.params.id as string);
    requireBoardUser(req);
    await svc.archiveThread(row.id);
    res.json({ ok: true });
  });

  router.put("/channel-threads/:id/state", validate(updateChannelThreadStateSchema), async (req, res) => {
    const row = await loadThread(req, req.params.id as string);
    const actor = requireBoardUser(req);
    res.json(await svc.updateThreadState(row.id, actor.actorId, req.body));
  });

  router.post("/channel-threads/:id/messages", validate(postChannelThreadMessageSchema), async (req, res) => {
    const row = await loadThread(req, req.params.id as string);
    const actor = requireBoardUser(req);
    const { comment } = await svc.postMessage(row.id, req.body, actor.actorId);
    await logCommentAdded(req, row, comment.id);
    res.status(201).json({ id: comment.id });
  });

  return router;
}
