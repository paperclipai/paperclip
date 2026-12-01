import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  createAgentRoomSchema,
  postAgentRoomMessageSchema,
  updateAgentRoomSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { forbidden, notFound } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { agentRoomService } from "../services/agent-rooms.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

/**
 * Multi-agent rooms: a person and several agents share one conversation. Rooms are managed by
 * people on the board; agents take part by commenting on the room's channel issue when the
 * turn engine wakes them.
 */
export function agentRoomRoutes(db: Db) {
  const router = Router();
  const svc = agentRoomService(db);

  function requireBoardUser(req: Parameters<typeof getActorInfo>[0]) {
    const actor = getActorInfo(req);
    if (actor.actorType !== "user") throw forbidden("Only people can manage rooms");
    return actor;
  }

  async function loadRoom(req: Parameters<typeof getActorInfo>[0], id: string) {
    const row = await svc.getRow(id);
    if (!row) throw notFound("Room not found");
    assertCompanyAccess(req, row.companyId);
    return row;
  }

  router.get("/companies/:companyId/rooms", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.list(companyId));
  });

  router.post("/companies/:companyId/rooms", validate(createAgentRoomSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = requireBoardUser(req);
    const room = await svc.create(companyId, req.body, actor.actorId);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "room.created",
      entityType: "room",
      entityId: room.id,
      issueId: room.issueId,
      details: { name: room.name, agentIds: room.members.map((m) => m.agentId) },
    });
    res.status(201).json(room);
  });

  router.get("/rooms/:id", async (req, res) => {
    const row = await loadRoom(req, req.params.id as string);
    const room = await svc.get(row.id);
    if (!room) throw notFound("Room not found");
    res.json(room);
  });

  router.patch("/rooms/:id", validate(updateAgentRoomSchema), async (req, res) => {
    const row = await loadRoom(req, req.params.id as string);
    const actor = requireBoardUser(req);
    const room = await svc.update(row.id, req.body);
    await logActivity(db, {
      companyId: row.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "room.updated",
      entityType: "room",
      entityId: row.id,
      issueId: row.issueId,
      details: { changes: Object.keys(req.body) },
    });
    res.json(room);
  });

  router.delete("/rooms/:id", async (req, res) => {
    const row = await loadRoom(req, req.params.id as string);
    const actor = requireBoardUser(req);
    await svc.archive(row.id);
    await logActivity(db, {
      companyId: row.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "room.archived",
      entityType: "room",
      entityId: row.id,
      issueId: row.issueId,
      details: { name: row.name },
    });
    res.json({ ok: true });
  });

  router.post("/rooms/:id/messages", validate(postAgentRoomMessageSchema), async (req, res) => {
    const row = await loadRoom(req, req.params.id as string);
    const actor = requireBoardUser(req);
    const { comment } = await svc.postMessage(row.id, req.body.body, actor.actorId, req.body.clientRequestId);
    // Logging the comment publishes the live event that both refreshes viewers and hands the turn on.
    await logActivity(db, {
      companyId: row.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: null,
      runId: actor.runId,
      action: "issue.comment_added",
      entityType: "issue",
      entityId: row.issueId,
      issueId: row.issueId,
      details: { commentId: comment.id, source: "agent_room", roomId: row.id },
    });
    res.status(201).json({ id: comment.id });
  });

  return router;
}
