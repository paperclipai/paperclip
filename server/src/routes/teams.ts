import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  addTeamMemberSchema,
  breakGlassQuerySchema,
  createTeamSchema,
  listTeamsQuerySchema,
  updateTeamMemberSchema,
  updateTeamSchema,
} from "@paperclipai/shared";
import { badRequest } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity, teamService, type TeamServiceOptions } from "../services/index.js";
import { assertBoardOrAgent, assertCompanyAccess, getActorInfo } from "./authz.js";

export function teamRoutes(db: Db, options: TeamServiceOptions = {}) {
  const router = Router();
  const svc = teamService(db, options);

  router.get("/companies/:companyId/teams", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoardOrAgent(req);

    const parsedQuery = listTeamsQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      throw badRequest("Invalid query parameters", parsedQuery.error.issues);
    }

    const result = await svc.listTeams(companyId, req.actor, parsedQuery.data);
    res.json(result);
  });

  router.post(
    "/companies/:companyId/teams",
    validate(createTeamSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      assertBoardOrAgent(req);

      const created = await svc.createTeam(companyId, req.body, req.actor);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "team.created",
        entityType: "team",
        entityId: created.id,
        details: {
          slug: created.slug,
          name: created.name,
          defaultResourceVisibility: created.defaultResourceVisibility,
        },
      });
      res.status(201).json(created);
    },
  );

  router.get("/companies/:companyId/teams/:teamId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const teamId = req.params.teamId as string;
    assertCompanyAccess(req, companyId);
    assertBoardOrAgent(req);

    const parsedQuery = breakGlassQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      throw badRequest("Invalid query parameters", parsedQuery.error.issues);
    }

    const team = await svc.getTeam(companyId, teamId, req.actor, parsedQuery.data);
    res.json(team);
  });

  router.patch(
    "/companies/:companyId/teams/:teamId",
    validate(updateTeamSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const teamId = req.params.teamId as string;
      assertCompanyAccess(req, companyId);
      assertBoardOrAgent(req);

      const updated = await svc.updateTeam(companyId, teamId, req.body, req.actor);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "team.updated",
        entityType: "team",
        entityId: updated.id,
        details: {
          slug: updated.slug,
          name: updated.name,
          defaultResourceVisibility: updated.defaultResourceVisibility,
          changedFields: Object.keys(req.body),
        },
      });
      res.json(updated);
    },
  );

  router.delete("/companies/:companyId/teams/:teamId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const teamId = req.params.teamId as string;
    assertCompanyAccess(req, companyId);
    assertBoardOrAgent(req);

    const archived = await svc.archiveTeam(companyId, teamId, req.actor);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "team.archived",
      entityType: "team",
      entityId: archived.id,
      details: {
        slug: archived.slug,
        name: archived.name,
        archivedAt: archived.archivedAt,
      },
    });
    res.json(archived);
  });

  router.get("/companies/:companyId/teams/:teamId/members", async (req, res) => {
    const companyId = req.params.companyId as string;
    const teamId = req.params.teamId as string;
    assertCompanyAccess(req, companyId);
    assertBoardOrAgent(req);

    const parsedQuery = breakGlassQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      throw badRequest("Invalid query parameters", parsedQuery.error.issues);
    }

    const members = await svc.listTeamMembers(companyId, teamId, req.actor, parsedQuery.data);
    res.json(members);
  });

  router.post(
    "/companies/:companyId/teams/:teamId/members",
    validate(addTeamMemberSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const teamId = req.params.teamId as string;
      assertCompanyAccess(req, companyId);
      assertBoardOrAgent(req);

      const created = await svc.addTeamMember(companyId, teamId, req.body, req.actor);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "team_member.added",
        entityType: "team",
        entityId: teamId,
        details: {
          memberId: created.id,
          subjectType: created.subjectType,
          subjectId: created.subjectId,
          role: created.role,
        },
      });
      res.status(201).json(created);
    },
  );

  router.patch(
    "/companies/:companyId/teams/:teamId/members/:memberId",
    validate(updateTeamMemberSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const teamId = req.params.teamId as string;
      const memberId = req.params.memberId as string;
      assertCompanyAccess(req, companyId);
      assertBoardOrAgent(req);

      const updated = await svc.updateTeamMemberRole(
        companyId,
        teamId,
        memberId,
        req.body,
        req.actor,
      );
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "team_member.updated",
        entityType: "team",
        entityId: teamId,
        details: {
          memberId: updated.id,
          subjectType: updated.subjectType,
          subjectId: updated.subjectId,
          role: updated.role,
        },
      });
      res.json(updated);
    },
  );

  router.delete("/companies/:companyId/teams/:teamId/members/:memberId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const teamId = req.params.teamId as string;
    const memberId = req.params.memberId as string;
    assertCompanyAccess(req, companyId);
    assertBoardOrAgent(req);

    const removed = await svc.removeTeamMember(companyId, teamId, memberId, req.actor);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "team_member.removed",
      entityType: "team",
      entityId: teamId,
      details: {
        memberId: removed.id,
        subjectType: removed.subjectType,
        subjectId: removed.subjectId,
        role: removed.role,
      },
    });
    res.json(removed);
  });

  return router;
}
