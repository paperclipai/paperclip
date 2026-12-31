import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { createRoutineTemplateSchema, installRoutineTemplateSchema } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService, logActivity, routineService } from "../services/index.js";
import { routineTemplatesService } from "../services/routine-templates.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { agentPersonInCompany, assertAgentCanMutateRoutines, resolveAgentRequestTrust } from "./agent-person-authz.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { resolveRoutineVisibilityActor } from "./routine-team-access.js";

function firstQueryString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

export function routineTemplateRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager } = {},
) {
  const router = Router();
  const access = accessService(db);
  const svc = routineTemplatesService(db, {
    routines: routineService(db, { pluginWorkerManager: options.pluginWorkerManager }),
  });

  async function assertBoardCanAssignTasks(req: Request, companyId: string) {
    if (req.actor.type !== "board") return;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    const allowed = await access.canUser(companyId, req.actor.userId, "tasks:assign");
    if (!allowed) {
      throw forbidden("Missing permission: tasks:assign");
    }
  }

  function viewerUserId(req: Request): string | null {
    return req.actor.type === "board" ? (req.actor.userId ?? null) : null;
  }

  async function readOptions(req: Request, companyId: string) {
    const visibilityActor = await resolveRoutineVisibilityActor(db, req, companyId);
    let installedRoutineFilter:
      | ((routine: { assigneeAgentId: string | null; projectId: string | null }) => boolean)
      | undefined;
    if (req.actor.type === "agent") {
      const trust = await resolveAgentRequestTrust(db, req, companyId);
      if (trust.kind !== "standard") {
        if (trust.kind !== "low_trust_review" || !req.actor.agentId) {
          installedRoutineFilter = () => false;
        } else {
          const allowedProjectIds = new Set(trust.boundary.projectIds ?? []);
          const agentId = req.actor.agentId;
          installedRoutineFilter = (routine) =>
            routine.assigneeAgentId === agentId &&
            routine.projectId !== null &&
            allowedProjectIds.has(routine.projectId);
        }
      }
    }
    return {
      viewerUserId: viewerUserId(req),
      visibilityActor,
      installedRoutineFilter,
    };
  }

  router.get("/companies/:companyId/routine-templates", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const list = await svc.listTemplates(
      companyId,
      {
        q: firstQueryString(req.query.q),
        category: firstQueryString(req.query.category),
        connection: firstQueryString(req.query.connection),
        role: firstQueryString(req.query.role),
        creator: firstQueryString(req.query.creator),
      },
      await readOptions(req, companyId),
    );
    res.json(list);
  });

  router.post(
    "/companies/:companyId/routine-templates",
    validate(createRoutineTemplateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      if (req.actor.type === "agent") {
        await assertAgentCanMutateRoutines(db, req, companyId);
      } else {
        await assertBoardCanAssignTasks(req, companyId);
      }

      const actorInfo = getActorInfo(req);
      const created = await svc.createTemplate(companyId, req.body, {
        userId: req.actor.type === "board" ? (req.actor.userId ?? "board") : null,
        agentId: req.actor.type === "agent" ? (req.actor.agentId ?? null) : null,
        agentCompanyId: req.actor.type === "agent" ? req.actor.companyId : undefined,
        actorResponsibleUserId: req.actor.type === "agent" ? (req.actor.onBehalfOfUserId ?? null) : null,
        runId: actorInfo.runId,
      });

      await logActivity(db, {
        companyId,
        actorType: actorInfo.actorType,
        actorId: actorInfo.actorId,
        agentId: actorInfo.agentId,
        runId: actorInfo.runId,
        agentApiKeyId: actorInfo.agentApiKeyId,
        action: "routine_template.created",
        entityType: "routine_template",
        entityId: created.key,
        details: {
          slug: created.slug,
          name: created.name,
          category: created.category,
          defaultCadenceLabel: created.defaultCadenceLabel,
        },
      });

      res.status(201).json(created);
    },
  );

  router.get("/companies/:companyId/routine-templates/:ref", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const ref = firstQueryString(req.query.ref) ?? (req.params.ref as string);
    const detail = await svc.getTemplate(companyId, ref, await readOptions(req, companyId));
    res.json(detail);
  });

  router.post(
    "/companies/:companyId/routine-templates/:ref/install",
    validate(installRoutineTemplateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      if (req.actor.type === "agent") {
        await assertAgentCanMutateRoutines(db, req, companyId);
      } else {
        await assertBoardCanAssignTasks(req, companyId);
      }

      const ref = firstQueryString(req.query.ref) ?? (req.params.ref as string);
      const actorInfo = getActorInfo(req);
      let canDelegateSubordinateRoutines = false;
      if (req.actor.type === "agent" && req.actor.agentId) {
        const person = await agentPersonInCompany(db, req, companyId);
        canDelegateSubordinateRoutines = Boolean(
          person &&
            (person.role === "owner" ||
              person.role === "admin" ||
              (await access.canUser(companyId, person.userId, "tasks:assign"))),
        );
      }
      const installed = await svc.installTemplate(companyId, ref, req.body, {
        userId: req.actor.type === "board" ? (req.actor.userId ?? "board") : null,
        agentId: req.actor.type === "agent" ? (req.actor.agentId ?? null) : null,
        agentCompanyId: req.actor.type === "agent" ? req.actor.companyId : undefined,
        actorResponsibleUserId: req.actor.type === "agent" ? (req.actor.onBehalfOfUserId ?? null) : null,
        canDelegateSubordinateRoutines,
        runId: actorInfo.runId,
      });

      await logActivity(db, {
        companyId,
        actorType: actorInfo.actorType,
        actorId: actorInfo.actorId,
        agentId: actorInfo.agentId,
        runId: actorInfo.runId,
        agentApiKeyId: actorInfo.agentApiKeyId,
        action: "routine_template.installed",
        entityType: "routine",
        entityId: installed.routine.id,
        details: {
          templateKey: installed.routine.originId,
          title: installed.routine.title,
          status: installed.routine.status,
          triggerId: installed.triggerId,
          cadenceLabel: installed.cadenceLabel,
          timezone: installed.timezone,
          startPaused: installed.startPaused,
        },
      });

      res.status(201).json(installed);
    },
  );

  return router;
}
