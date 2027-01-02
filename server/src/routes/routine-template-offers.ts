import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  acceptRoutineTemplateOfferSchema,
  createRoutineTemplateOfferSchema,
  declineRoutineTemplateOfferSchema,
  type RecommendRoutineTemplateInteraction,
} from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService, issueService, logActivity } from "../services/index.js";
import { routineTemplateOfferService } from "../services/routine-template-offers.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { assertAgentCanMutateRoutines } from "./agent-person-authz.js";
import { assertBoard, getActorInfo } from "./authz.js";
import { getReadableIssue } from "./readable-issue.js";
import { resolveRoutineVisibilityActor } from "./routine-team-access.js";

const ISSUE_NOT_FOUND = "Issue not found";

export function routineTemplateOfferRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager } = {},
) {
  const router = Router();
  const issues = issueService(db);
  const access = accessService(db);
  const svc = routineTemplateOfferService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });

  function interactionDetails(interaction: RecommendRoutineTemplateInteraction) {
    return {
      interactionId: interaction.id,
      interactionKind: interaction.kind,
      interactionStatus: interaction.status,
      continuationPolicy: interaction.continuationPolicy,
      requestedResolverPolicy: interaction.requestedResolverPolicy,
      effectiveResolverPolicy: interaction.effectiveResolverPolicy,
      templateKey: interaction.payload.templateKey,
    };
  }

  async function log(
    req: Request,
    input: {
      companyId: string;
      action: string;
      entityType: string;
      entityId: string;
      details?: Record<string, unknown>;
    },
  ) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: input.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      details: input.details,
    });
  }

  async function assertBoardCanAssignTasks(req: Request, companyId: string) {
    if (req.actor.type !== "board") return;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    const allowed = await access.canUser(companyId, req.actor.userId, "tasks:assign");
    if (!allowed) throw forbidden("Missing permission: tasks:assign");
  }

  function boardUserId(req: Request) {
    return req.actor.type === "board" ? (req.actor.userId ?? "board") : "board";
  }

  router.post(
    "/issues/:issueId/routine-template-offers",
    validate(createRoutineTemplateOfferSchema),
    async (req, res) => {
      const issue = await getReadableIssue(access, req, res, issues.getById(req.params.issueId as string), ISSUE_NOT_FOUND);
      if (!issue) return;
      if (req.actor.type === "agent") {
        await assertAgentCanMutateRoutines(db, req, issue.companyId);
      }
      const { interaction, created } = await svc.createOffer(issue, req.body, {
        agentId: req.actor.type === "agent" ? (req.actor.agentId ?? null) : null,
        userId: req.actor.type === "board" ? (req.actor.userId ?? "board") : null,
        runId: req.actor.runId ?? null,
        visibilityActor: await resolveRoutineVisibilityActor(db, req, issue.companyId),
        requestActor: req.actor,
      });
      if (created) {
        await log(req, {
          companyId: issue.companyId,
          action: "issue.thread_interaction_created",
          entityType: "issue",
          entityId: issue.id,
          details: interactionDetails(interaction),
        });
      }
      res.status(created ? 201 : 200).json(interaction);
    },
  );

  router.post(
    "/issues/:issueId/routine-template-offers/:interactionId/accept",
    validate(acceptRoutineTemplateOfferSchema),
    async (req, res) => {
      const issue = await getReadableIssue(access, req, res, issues.getById(req.params.issueId as string), ISSUE_NOT_FOUND);
      if (!issue) return;
      assertBoard(req);
      await assertBoardCanAssignTasks(req, issue.companyId);
      const accepted = await svc.acceptOffer(issue, req.params.interactionId as string, req.body, {
        userId: boardUserId(req),
        runId: req.actor.runId ?? null,
        visibilityActor: await resolveRoutineVisibilityActor(db, req, issue.companyId),
      });

      if (!accepted.alreadyAccepted) {
        await log(req, {
          companyId: issue.companyId,
          action: "routine_template.installed",
          entityType: "routine",
          entityId: accepted.routine.id,
          details: {
            templateKey: accepted.routine.originId,
            title: accepted.routine.title,
            status: accepted.routine.status,
            triggerId: accepted.triggerId,
            cadenceLabel: accepted.cadenceLabel,
            timezone: accepted.timezone,
            startPaused: accepted.startPaused,
            sourceIssueId: issue.id,
            interactionId: accepted.interaction.id,
          },
        });
        await log(req, {
          companyId: issue.companyId,
          action: "issue.thread_interaction_accepted",
          entityType: "issue",
          entityId: issue.id,
          details: {
            ...interactionDetails(accepted.interaction),
            routineId: accepted.routine.id,
            triggerId: accepted.triggerId,
          },
        });
      }

      res.json({
        interaction: accepted.interaction,
        routine: accepted.routine,
        triggerId: accepted.triggerId,
        cadenceLabel: accepted.cadenceLabel,
        timezone: accepted.timezone,
        startPaused: accepted.startPaused,
      });
    },
  );

  router.post(
    "/issues/:issueId/routine-template-offers/:interactionId/decline",
    validate(declineRoutineTemplateOfferSchema),
    async (req, res) => {
      const issue = await getReadableIssue(access, req, res, issues.getById(req.params.issueId as string), ISSUE_NOT_FOUND);
      if (!issue) return;
      assertBoard(req);
      const interaction = await svc.declineOffer(issue, req.params.interactionId as string, req.body, {
        userId: boardUserId(req),
      });
      await log(req, {
        companyId: issue.companyId,
        action: "issue.thread_interaction_rejected",
        entityType: "issue",
        entityId: issue.id,
        details: interactionDetails(interaction),
      });
      res.json(interaction);
    },
  );

  router.post(
    "/issues/:issueId/routine-template-offers/:interactionId/undo-decline",
    async (req, res) => {
      const issue = await getReadableIssue(access, req, res, issues.getById(req.params.issueId as string), ISSUE_NOT_FOUND);
      if (!issue) return;
      assertBoard(req);
      const interaction = await svc.undoDeclineOffer(issue, req.params.interactionId as string, {
        userId: boardUserId(req),
      });
      await log(req, {
        companyId: issue.companyId,
        action: "issue.thread_interaction_reopened",
        entityType: "issue",
        entityId: issue.id,
        details: interactionDetails(interaction),
      });
      res.json(interaction);
    },
  );

  return router;
}
