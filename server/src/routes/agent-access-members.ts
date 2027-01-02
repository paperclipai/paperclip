import type { Router } from "express";
import { and, eq } from "drizzle-orm";
import { agentAccessMembers, agents, type Db } from "@paperclipai/db";
import {
  addAgentAccessMemberSchema,
  setAgentAccessMembersSchema,
  type AgentVisibility,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import {
  canActorManageAgentPrivacy,
  canActorReadPrivateAgent,
  enrichAgentAccessMembers,
  resolveInitialAgentPrivacyOwnerUserId,
  syncPrivateAgentAccessMembers,
} from "../services/agent-privacy.js";
import { accessService, logActivity } from "../services/index.js";
import { assertAgentInteraction } from "../services/agent-interaction-policy.js";
import { resolveActorResponsibleUserIds } from "../services/authorization-read-scope.js";
import { assertCompanyAccess, getActorInfo, hasCompanyAccess } from "./authz.js";

export function registerAgentAccessMemberRoutes(router: Router, db: Db) {
  const access = accessService(db);

  async function loadReadableAgent(req: Parameters<Parameters<Router["get"]>[1]>[0], res: Parameters<Parameters<Router["get"]>[1]>[1]) {
    const id = req.params.id as string;
    const [agent] = await db.select().from(agents).where(eq(agents.id, id)).limit(1);
    if (!agent || !hasCompanyAccess(req, agent.companyId)) {
      res.status(404).json({ error: "Agent not found" });
      return null;
    }
    assertCompanyAccess(req, agent.companyId);
    const readDecision = await access.decide({
      actor: req.actor,
      action: "agent:read",
      resource: { type: "agent", companyId: agent.companyId, agentId: agent.id },
    });
    if (!readDecision.allowed || !(await canActorReadPrivateAgent(db, req.actor, agent))) {
      res.status(404).json({ error: "Agent not found" });
      return null;
    }
    return agent;
  }

  router.get("/agents/:id/access-members", async (req, res) => {
    const agent = await loadReadableAgent(req, res);
    if (!agent) return;
    const rows = await db
      .select()
      .from(agentAccessMembers)
      .where(
        and(
          eq(agentAccessMembers.companyId, agent.companyId),
          eq(agentAccessMembers.agentId, agent.id),
        ),
      );
    res.json(await enrichAgentAccessMembers(db, rows));
  });

  router.post(
    "/agents/:id/access-members",
    validate(addAgentAccessMemberSchema),
    async (req, res) => {
      const agent = await loadReadableAgent(req, res);
      if (!agent) return;
      if (!(await canActorManageAgentPrivacy(db, req, agent))) {
        res.status(403).json({
          error: "Only the agent privacy owner, manager agent, team lead, or an administrator can change agent access",
        });
        return;
      }
      const subjectType = req.body.subjectType as "user" | "agent" | "team";
      const subjectId = (req.body.subjectId as string).trim();
      let forbiddenAdd = false;

      await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await assertAgentInteraction(txDb, {
          companyId: agent.companyId,
          actorAgentId: req.actor.type === "agent" ? req.actor.agentId : null,
          actorCompanyId: req.actor.type === "agent" ? req.actor.companyId : undefined,
          operation: "configure",
          targetAgentId: agent.id,
          lock: "update",
        });
        const [lockedAgent] = await tx
          .select()
          .from(agents)
          .where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId)))
          .for("update")
          .limit(1);
        if (!lockedAgent || !(await canActorManageAgentPrivacy(txDb, req, lockedAgent))) {
          forbiddenAdd = true;
          return;
        }
        const visibility = (lockedAgent.visibility === "private" ? "private" : "open") as AgentVisibility;
        const privacyOwnerUserId = resolveInitialAgentPrivacyOwnerUserId(
          req.actor,
          lockedAgent.privacyOwnerUserId,
        );
        if (!lockedAgent.privacyOwnerUserId && privacyOwnerUserId) {
          await tx
            .update(agents)
            .set({ privacyOwnerUserId, updatedAt: new Date() })
            .where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId)));
        }
        await syncPrivateAgentAccessMembers(txDb, {
          companyId: agent.companyId,
          agentId: agent.id,
          visibility,
          privacyOwnerUserId,
          actor: req.actor,
          accessMembers: [{ subjectType, subjectId }],
          replace: false,
        });
      });
      if (forbiddenAdd) {
        res.status(403).json({
          error: "Only the agent privacy owner, manager agent, team lead, or an administrator can change agent access",
        });
        return;
      }

      const rows = await db
        .select()
        .from(agentAccessMembers)
        .where(
          and(
            eq(agentAccessMembers.companyId, agent.companyId),
            eq(agentAccessMembers.agentId, agent.id),
            eq(agentAccessMembers.subjectType, subjectType),
            eq(agentAccessMembers.subjectId, subjectId),
          ),
        );
      const [member] = await enrichAgentAccessMembers(db, rows);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: agent.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "agent.access_member_added",
        entityType: "agent",
        entityId: agent.id,
        details: { subjectType, subjectId },
      });
      res.status(201).json(member);
    },
  );

  router.put(
    "/agents/:id/access-members",
    validate(setAgentAccessMembersSchema),
    async (req, res) => {
      const agent = await loadReadableAgent(req, res);
      if (!agent) return;

      let nextVisibility: AgentVisibility = agent.visibility === "private" ? "private" : "open";
      let privacyOwnerUserId: string | null = agent.privacyOwnerUserId;
      let forbiddenUpdate = false;

      await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await assertAgentInteraction(txDb, {
          companyId: agent.companyId,
          actorAgentId: req.actor.type === "agent" ? req.actor.agentId : null,
          actorCompanyId: req.actor.type === "agent" ? req.actor.companyId : undefined,
          operation: "configure",
          targetAgentId: agent.id,
          lock: "update",
        });
        const [lockedAgent] = await tx
          .select()
          .from(agents)
          .where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId)))
          .for("update")
          .limit(1);
        if (!lockedAgent || !(await canActorManageAgentPrivacy(txDb, req, lockedAgent))) {
          forbiddenUpdate = true;
          return;
        }
        nextVisibility = (req.body.visibility ?? (lockedAgent.visibility === "private" ? "private" : "open")) as AgentVisibility;
        privacyOwnerUserId =
          nextVisibility === "private"
            ? resolveInitialAgentPrivacyOwnerUserId(req.actor, lockedAgent.privacyOwnerUserId)
            : lockedAgent.privacyOwnerUserId;
        if (nextVisibility !== lockedAgent.visibility || privacyOwnerUserId !== lockedAgent.privacyOwnerUserId) {
          await tx
            .update(agents)
            .set({
              visibility: nextVisibility,
              privacyOwnerUserId,
              updatedAt: new Date(),
            })
            .where(and(eq(agents.id, lockedAgent.id), eq(agents.companyId, lockedAgent.companyId)));
        }
        await syncPrivateAgentAccessMembers(txDb, {
          companyId: lockedAgent.companyId,
          agentId: lockedAgent.id,
          visibility: nextVisibility,
          privacyOwnerUserId,
          actor: req.actor,
          accessMembers: req.body.accessMembers,
          replace: true,
        });
      });

      if (forbiddenUpdate) {
        res.status(403).json({
          error: "Only the agent privacy owner, manager agent, team lead, or an administrator can change agent access",
        });
        return;
      }

      const rows = await db
        .select()
        .from(agentAccessMembers)
        .where(
          and(
            eq(agentAccessMembers.companyId, agent.companyId),
            eq(agentAccessMembers.agentId, agent.id),
          ),
        );
      const members = await enrichAgentAccessMembers(db, rows);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: agent.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "agent.access_members_updated",
        entityType: "agent",
        entityId: agent.id,
        details: { visibility: nextVisibility, memberCount: members.length },
      });
      res.json({
        agentId: agent.id,
        visibility: nextVisibility,
        privacyOwnerUserId,
        accessMembers: members,
      });
    },
  );

  router.delete("/agents/:id/access-members/:memberId", async (req, res) => {
    const agent = await loadReadableAgent(req, res);
    if (!agent) return;

    type DeleteOutcome =
      | { status: 403 | 404 | 422; error: string }
      | { status: 200; member: typeof agentAccessMembers.$inferSelect };

    const outcome: DeleteOutcome = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await assertAgentInteraction(txDb, {
        companyId: agent.companyId,
        actorAgentId: req.actor.type === "agent" ? req.actor.agentId : null,
        actorCompanyId: req.actor.type === "agent" ? req.actor.companyId : undefined,
        operation: "configure",
        targetAgentId: agent.id,
        lock: "update",
      });
      const [lockedAgent] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId)))
        .for("update")
        .limit(1);
      if (!lockedAgent || !(await canActorManageAgentPrivacy(txDb, req, lockedAgent))) {
        return {
          status: 403,
          error: "Only the agent privacy owner, manager agent, team lead, or an administrator can change agent access",
        };
      }
      const member = await tx
        .select()
        .from(agentAccessMembers)
        .where(
          and(
            eq(agentAccessMembers.id, req.params.memberId as string),
            eq(agentAccessMembers.companyId, lockedAgent.companyId),
            eq(agentAccessMembers.agentId, lockedAgent.id),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (!member) {
        return { status: 404, error: "Agent access member not found" };
      }
      if (
        member.subjectType === "user" &&
        lockedAgent.privacyOwnerUserId &&
        member.subjectId === lockedAgent.privacyOwnerUserId
      ) {
        return { status: 422, error: "The agent privacy owner cannot be removed" };
      }
      if (lockedAgent.visibility === "private") {
        if (member.subjectType === "agent" && member.subjectId === lockedAgent.id) {
          return {
            status: 422,
            error: "Cannot remove the agent itself from a private agent's access members",
          };
        }
        if (
          req.actor.type === "agent" &&
          req.actor.agentId &&
          member.subjectType === "agent" &&
          member.subjectId === req.actor.agentId
        ) {
          return {
            status: 422,
            error: "Cannot remove yourself from a private agent's access members",
          };
        }
        if (
          req.actor.type === "board" &&
          req.actor.userId &&
          member.subjectType === "user" &&
          member.subjectId === req.actor.userId
        ) {
          return {
            status: 422,
            error: "Cannot remove yourself from a private agent's access members",
          };
        }
        if (
          req.actor.type === "agent" &&
          member.subjectType === "user" &&
          resolveActorResponsibleUserIds(req.actor).includes(member.subjectId)
        ) {
          return {
            status: 422,
            error: "Cannot remove a responsible user from a private agent's access members",
          };
        }
      }
      await tx.delete(agentAccessMembers).where(eq(agentAccessMembers.id, member.id));
      return { status: 200, member };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }
    const { member } = outcome;
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: agent.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.access_member_removed",
      entityType: "agent",
      entityId: agent.id,
      details: { subjectType: member.subjectType, subjectId: member.subjectId },
    });
    res.json(member);
  });
}
