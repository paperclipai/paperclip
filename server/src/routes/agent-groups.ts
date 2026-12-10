import { Router, type Request } from "express";
import { and, eq } from "drizzle-orm";
import { toolConnections, type Db } from "@paperclipai/db";
import {
  createAgentGroupSchema,
  replaceAgentGroupMembersSchema,
  updateAgentGroupSchema,
} from "@paperclipai/shared";
import { forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService } from "../services/access.js";
import { agentGroupService, type AgentGroupActor, type AuthorizeAccessChange } from "../services/agent-groups.js";
import { assertAgentConnectionInstallAccess } from "../services/connection-management.js";
import { logActivity } from "../services/index.js";
import { assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo, isBoardCompanyAdmin } from "./authz.js";

function assertAgentGroupManager(req: Request, companyId: string) {
  assertBoard(req);
  assertCompanyAccess(req, companyId);
  if (isBoardCompanyAdmin(req, companyId)) return;
  throw forbidden("Only a company owner or admin can manage agent groups");
}

function assertActiveEditor(req: Request, companyId: string) {
  assertBoard(req);
  assertCompanyAccess(req, companyId);
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
  const membership = req.actor.memberships?.find((item) => item.companyId === companyId);
  if (membership?.status === "active" && membership.membershipRole !== "viewer") return;
  throw forbidden("Only an active company member can assign a connection to an agent group");
}

function groupActor(req: Request): AgentGroupActor {
  const actor = getActorInfo(req);
  return {
    userId: actor.actorId,
    actorInfo: {
      actorType: actor.actorType,
      actorId: actor.actorId,
      sessionId: actor.actorType === "user" ? actor.sessionId : null,
      actorSource: actor.actorSource,
    },
    mayShareDedicatedAccount: (grant) => isBoardCompanyAdmin(req, grant.companyId) || grant.createdByUserId === actor.actorId,
  };
}

function activityActor(req: Request) {
  const actor = getActorInfo(req);
  return { actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId };
}

export function agentGroupRoutes(db: Db) {
  const router = Router();
  const svc = agentGroupService(db);

  async function assertConnectionManager(req: Request, companyId: string, client: Db = db) {
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    if (await accessService(client).hasPermission(companyId, "user", getActorInfo(req).actorId, "tools:manage_connections")) return;
    throw forbidden("Only a connection manager can change which agents use a connection");
  }

  function authorizeAccessChange(req: Request, companyId: string): AuthorizeAccessChange {
    return async (tx, agentIds) => {
      await assertConnectionManager(req, companyId, tx);
      await assertAgentConnectionInstallAccess(tx, req.actor, companyId, agentIds);
    };
  }

  async function assertConnectionOwner(req: Request, companyId: string, connectionId: string, client: Db = db) {
    const [connection] = await client
      .select({ createdByUserId: toolConnections.createdByUserId })
      .from(toolConnections)
      .where(and(eq(toolConnections.id, connectionId), eq(toolConnections.companyId, companyId)))
      .limit(1);
    if (!connection) throw notFound("Tool connection not found");
    const userId = getActorInfo(req).actorId;
    if (connection.createdByUserId === userId) return;
    if (await accessService(client).hasPermission(companyId, "user", userId, "tools:manage_connections")) return;
    throw forbidden("Only a company owner or admin, or the person who created this connection, can assign it to an agent group");
  }

  async function authorizeGroupConnectionChange(req: Request, companyId: string, connectionId: string): Promise<AuthorizeAccessChange> {
    if (isBoardCompanyAdmin(req, companyId)) {
      await assertConnectionManager(req, companyId);
      return authorizeAccessChange(req, companyId);
    }
    assertActiveEditor(req, companyId);
    await assertConnectionOwner(req, companyId, connectionId);
    // An owner or admin chose the group's agents, so the connection owner needs no per-agent rights.
    return (tx) => assertConnectionOwner(req, companyId, connectionId, tx);
  }

  router.get("/companies/:companyId/agent-groups", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    res.json(await svc.list(companyId));
  });

  router.get("/agent-groups/:groupId", async (req, res) => {
    assertBoard(req);
    const group = await getAccessibleResource(req, res, svc.getById(req.params.groupId as string), "Agent group not found");
    if (!group) return;
    res.json(group);
  });

  router.post("/companies/:companyId/agent-groups", validate(createAgentGroupSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertAgentGroupManager(req, companyId);
    const group = await svc.create(companyId, req.body, groupActor(req));
    await logActivity(db, {
      companyId,
      ...activityActor(req),
      action: "agent_group.created",
      entityType: "agent_group",
      entityId: group.id,
      details: { name: group.name, agentIds: group.agentIds },
    });
    res.status(201).json(group);
  });

  router.patch("/agent-groups/:groupId", validate(updateAgentGroupSchema), async (req, res) => {
    const existing = await getAccessibleResource(req, res, svc.getById(req.params.groupId as string), "Agent group not found");
    if (!existing) return;
    assertAgentGroupManager(req, existing.companyId);
    const group = await svc.update(existing.id, req.body);
    await logActivity(db, {
      companyId: group.companyId,
      ...activityActor(req),
      action: "agent_group.updated",
      entityType: "agent_group",
      entityId: group.id,
      details: req.body,
    });
    res.json(group);
  });

  router.put("/agent-groups/:groupId/members", validate(replaceAgentGroupMembersSchema), async (req, res) => {
    const existing = await getAccessibleResource(req, res, svc.getById(req.params.groupId as string), "Agent group not found");
    if (!existing) return;
    assertAgentGroupManager(req, existing.companyId);
    const group = await svc.replaceMembers(existing.id, req.body.agentIds, groupActor(req), authorizeAccessChange(req, existing.companyId));
    await logActivity(db, {
      companyId: group.companyId,
      ...activityActor(req),
      action: "agent_group.members_replaced",
      entityType: "agent_group",
      entityId: group.id,
      details: { agentIds: group.agentIds },
    });
    res.json(group);
  });

  router.put("/agent-groups/:groupId/connections/:connectionId", async (req, res) => {
    const existing = await getAccessibleResource(req, res, svc.getById(req.params.groupId as string), "Agent group not found");
    if (!existing) return;
    const connectionId = req.params.connectionId as string;
    const authorize = await authorizeGroupConnectionChange(req, existing.companyId, connectionId);
    const group = await svc.assignConnection(existing.id, connectionId, groupActor(req), authorize);
    await logActivity(db, {
      companyId: group.companyId,
      ...activityActor(req),
      action: "agent_group.connection_assigned",
      entityType: "agent_group",
      entityId: group.id,
      details: { connectionId, agentIds: group.agentIds },
    });
    res.json(group);
  });

  router.delete("/agent-groups/:groupId/connections/:connectionId", async (req, res) => {
    const existing = await getAccessibleResource(req, res, svc.getById(req.params.groupId as string), "Agent group not found");
    if (!existing) return;
    const connectionId = req.params.connectionId as string;
    const authorize = await authorizeGroupConnectionChange(req, existing.companyId, connectionId);
    const group = await svc.unassignConnection(existing.id, connectionId, groupActor(req), authorize);
    await logActivity(db, {
      companyId: group.companyId,
      ...activityActor(req),
      action: "agent_group.connection_unassigned",
      entityType: "agent_group",
      entityId: group.id,
      details: { connectionId, agentIds: group.agentIds },
    });
    res.json(group);
  });

  router.delete("/agent-groups/:groupId", async (req, res) => {
    const existing = await getAccessibleResource(req, res, svc.getById(req.params.groupId as string), "Agent group not found");
    if (!existing) return;
    assertAgentGroupManager(req, existing.companyId);
    const group = await svc.remove(existing.id, groupActor(req), authorizeAccessChange(req, existing.companyId));
    await logActivity(db, {
      companyId: group.companyId,
      ...activityActor(req),
      action: "agent_group.deleted",
      entityType: "agent_group",
      entityId: group.id,
      details: { name: group.name },
    });
    res.json({ id: group.id });
  });

  return router;
}
