import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { and, eq } from "drizzle-orm";
import { companyMemberships } from "@paperclipai/db";
import { stalledReviewDecisionSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logger } from "../middleware/logger.js";
import { forbidden } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";
import { stalledReviewDecisionService } from "../services/stalled-review-decisions.js";
import type { externalObjectService } from "../services/external-objects.js";
import type { issueReferenceService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  db: Db;
  enqueueStalledReviewDecisionWakeup: any;
  externalObjectsSvc: ReturnType<typeof externalObjectService>;
  issueReferencesSvc: ReturnType<typeof issueReferenceService>;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueStalledReviewRoutes(ctx: Ctx) {
  const { db, enqueueStalledReviewDecisionWakeup, externalObjectsSvc, issueReferencesSvc, svc } = ctx;
  const router = ctx.router;
  router.post(
    "/issues/:id/stalled-review-decision",
    validate(stalledReviewDecisionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      assertBoard(req);

      if (req.actor.source !== "local_implicit") {
        const userId = req.actor.userId?.trim();
        const membership = userId
          ? await db
              .select({ membershipRole: companyMemberships.membershipRole })
              .from(companyMemberships)
              .where(
                and(
                  eq(companyMemberships.companyId, issue.companyId),
                  eq(companyMemberships.principalType, "user"),
                  eq(companyMemberships.principalId, userId),
                  eq(companyMemberships.status, "active"),
                ),
              )
              .then((rows) => rows[0] ?? null)
          : null;
        if (
          !membership?.membershipRole ||
          membership.membershipRole === "viewer"
        ) {
          throw forbidden("Active non-viewer company membership required");
        }
      }

      const actor = getActorInfo(req);
      const result = await stalledReviewDecisionService(db).decide({
        issueId: issue.id,
        companyId: issue.companyId,
        action: req.body.action,
        note: req.body.note,
        actor: {
          userId: actor.actorId,
          runId: actor.runId,
        },
      });

      // The decision transaction has already committed the status change. The
      // remaining side effects (comment sync, resume wake) are best-effort: a
      // transient failure must not fail the request, because the decision
      // cannot be retried once the issue has left `in_review`, which would
      // permanently strand the resume signal. This mirrors the issue-update
      // wake dispatch, and the issue lands durably in `todo`/`done` regardless.
      //
      // Reviewed and accepted as best-effort rather than transactional (PAP-16101):
      // `enqueueWakeup` writes a durable `agent_wakeup_requests` row, so the wake
      // is scheduler-driven the moment that insert lands, and the catch below only
      // covers a transient insert failure. In that narrow window the issue is in
      // `todo` *still assigned* — an active status the normal liveness sweep picks
      // up — so the worst case is a delayed resume, not the invisible
      // `in_review`-with-zero-paths zombie this contract exists to kill. Making
      // only this path transactional would also diverge from every other route's
      // post-commit dispatch. `wakeQueued` is returned so callers can see the
      // difference.
      if (result.comment) {
        try {
          await issueReferencesSvc.syncComment(result.comment.id);
          await externalObjectsSvc.syncCommentSafely(result.comment.id);
        } catch (err) {
          logger.warn(
            { err, issueId: result.issue.id, commentId: result.comment.id },
            "failed to sync stalled-review decision comment",
          );
        }
      }

      let wakeQueued = false;
      if (req.body.action !== "approve" && result.issue.assigneeAgentId) {
        const userAuthoredNote = result.comment
          ? { commentId: result.comment.id, authorUserId: actor.actorId }
          : undefined;
        try {
          const wake = await enqueueStalledReviewDecisionWakeup(
            result.issue.assigneeAgentId,
            {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_status_changed",
              idempotencyKey: `stalled-review-decision:${result.issue.id}:${req.body.action}`,
              requestedByActorType: "user",
              requestedByActorId: actor.actorId,
              payload: {
                issueId: result.issue.id,
                mutation: "stalled_review_decision",
                reviewDecision: req.body.action,
                resumeIntent: true,
                ...(userAuthoredNote ? { userAuthoredNote } : {}),
              },
              contextSnapshot: {
                issueId: result.issue.id,
                taskId: result.issue.id,
                source: "issue.stalled_review_decision",
                wakeReason: "issue_status_changed",
                reviewDecision: req.body.action,
                resumeIntent: true,
                ...(userAuthoredNote ? { userAuthoredNote } : {}),
              },
            },
          );
          wakeQueued = wake !== null;
        } catch (err) {
          logger.warn(
            {
              err,
              issueId: result.issue.id,
              agentId: result.issue.assigneeAgentId,
            },
            "failed to enqueue stalled-review decision resume wake",
          );
        }
      }

      res.json({
        issue: result.issue,
        action: req.body.action,
        comment: result.comment,
        wakeQueued,
      });
    },
  );
}
