import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { upsertIssueFeedbackVoteSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import type { feedbackService } from "../services/feedback.js";
import type { instanceSettingsService } from "../services/instance-settings.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  db: Db;
  feedback: ReturnType<typeof feedbackService>;
  instanceSettings: ReturnType<typeof instanceSettingsService>;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueFeedbackVoteRoutes(ctx: Ctx) {
  const { db, feedback, instanceSettings, svc } = ctx;
  const router = ctx.router;
  router.post(
    "/issues/:id/feedback-votes",
    validate(upsertIssueFeedbackVoteSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      if (req.actor.type !== "board") {
        res
          .status(403)
          .json({ error: "Only users can vote on AI feedback" });
        return;
      }

      const actor = getActorInfo(req);
      const result = await feedback.saveIssueVote({
        issueId: id,
        targetType: req.body.targetType,
        targetId: req.body.targetId,
        vote: req.body.vote,
        reason: req.body.reason,
        authorUserId: req.actor.userId ?? "local-board",
        allowSharing: req.body.allowSharing === true,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.feedback_vote_saved",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          targetType: result.vote.targetType,
          targetId: result.vote.targetId,
          vote: result.vote.vote,
          hasReason: Boolean(result.vote.reason),
          sharingEnabled: result.sharingEnabled,
        },
      });

      if (result.consentEnabledNow) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "company.feedback_data_sharing_updated",
          entityType: "company",
          entityId: issue.companyId,
          details: {
            feedbackDataSharingEnabled: true,
            source: "issue_feedback_vote",
          },
        });
      }

      if (result.persistedSharingPreference) {
        const settings = await instanceSettings.get();
        const companyIds = await instanceSettings.listCompanyIds();
        await Promise.all(
          companyIds.map((companyId) =>
            logActivity(db, {
              companyId,
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              action: "instance.settings.general_updated",
              entityType: "instance_settings",
              entityId: settings.id,
              details: {
                general: settings.general,
                changedKeys: ["feedbackDataSharingPreference"],
                source: "issue_feedback_vote",
              },
            }),
          ),
        );
      }

      // saveIssueVote has committed the export and notified its worker.
      // Return the saved vote without waiting for an upload or backlog.
      res.status(201).json(result.vote);
    },
  );
}
