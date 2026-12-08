import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  createAgentGroupSchema,
  replaceAgentGroupMembersSchema,
  updateAgentGroupSchema,
} from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService } from "../services/access.js";
import { agentGroupService, type AgentGroupActor } from "../services/agent-groups.js";
import { assertAgentConnectionInstallAccess } from "../services/connection-management.js";
import { logActivity } from "../services/index.js";
import { assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";

const GROUP_MANAGER_ROLES = ["owner", "admin"];

function assertAgentGroupManager(req: Request, companyId: string) {
  assertBoard(req);
  assertCompanyAccess(req, companyId);
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
  const membership = req.actor.memberships?.find((item) => item.companyId === companyId);
  if (membership?.status === "active" && GROUP_MANAGER_ROLES.includes(String(membership.membershipRole))) return;
  throw forbidden("Only a company owner or admin can manage agent groups");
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
  };
}

function activityActor(req: Request) {
  const actor = getActorInfo(req);
  return { actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId };
}

export function agentGroupRoutes(db: Db) {
  const router = Router();
  const svc = agentGroupService(db);
  const access = accessService(db);

  async function assertConnectionAccessChange(req: Request, companyId: string, agentIds: string[]) {
    const isInstanceManager = req.actor.source === "local_implicit" || req.actor.isInstanceAdmin;
    const managesConnections = isInstanceManager
      || await access.hasPermission(companyId, "user", getActorInfo(req).actorId, "tools:manage_connections");
    if (!managesConnections) {
      throw forbidden("Only a connection manager can change which agents use a connection");
    }
    await assertAgentConnectionInstallAccess(db, req.actor, companyId, agentIds);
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
    const requested = new Set<string>(req.body.agentIds);
    const current = new Set(existing.agentIds);
    const changedAgentIds = [
      ...[...requested].filter((agentId) => !current.has(agentId)),
      ...[...current].filter((agentId) => !requested.has(agentId)),
    ];
    const changesConnectionAccess = existing.connections.length > 0 && changedAgentIds.length > 0;
    if (changesConnectionAccess) {
      await assertConnectionAccessChange(req, existing.companyId, changedAgentIds);
    }
    const authorizedAgentIds = new Set(changesConnectionAccess ? changedAgentIds : []);
    const group = await svc.replaceMembers(existing.id, [...requested], groupActor(req), authorizedAgentIds);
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
    assertAgentGroupManager(req, existing.companyId);
    await assertConnectionAccessChange(req, existing.companyId, existing.agentIds);
    const connectionId = req.params.connectionId as string;
    const group = await svc.assignConnection(existing.id, connectionId, groupActor(req), new Set(existing.agentIds));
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
    assertAgentGroupManager(req, existing.companyId);
    await assertConnectionAccessChange(req, existing.companyId, existing.agentIds);
    const connectionId = req.params.connectionId as string;
    const group = await svc.unassignConnection(existing.id, connectionId, groupActor(req), new Set(existing.agentIds));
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
    const changesConnectionAccess = existing.connections.length > 0;
    if (changesConnectionAccess) {
      await assertConnectionAccessChange(req, existing.companyId, existing.agentIds);
    }
    const group = await svc.remove(existing.id, groupActor(req), new Set(changesConnectionAccess ? existing.agentIds : []));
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
