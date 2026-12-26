import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { type Request } from "express";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { forbidden, unauthorized } from "../errors.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import type { accessService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  access: ReturnType<typeof accessService>;
  db: Db;
  inboxArchiveBodySchema: any;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueInboxArchiveRoutes(ctx: Ctx) {
  const { access, db, inboxArchiveBodySchema, svc } = ctx;
  const router = ctx.router;
  async function resolveInboxArchiveTarget(
    req: Request,
    issue: { id: string; companyId: string },
  ) {
    if (req.actor.type === "board") {
      if (!req.actor.userId)
        throw forbidden("User context required", {
          code: "inbox_target_user_unresolved",
        });
      return {
        userId: req.actor.userId,
        targetResolvedFrom: "responsible_user" as const,
        policyMode: null,
      };
    }
    if (req.actor.type !== "agent")
      throw unauthorized("Authentication required");

    const explicitUserId =
      typeof req.body?.userId === "string"
        ? req.body.userId.trim() || null
        : null;
    const responsibleUserId = req.actor.onBehalfOfUserId?.trim() || null;
    const userId = explicitUserId ?? responsibleUserId;
    if (!userId) {
      throw forbidden("Inbox target user could not be resolved", {
        code: "inbox_target_user_unresolved",
      });
    }

    const decision = await access.decide({
      actor: req.actor,
      action: "inbox:manage",
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
      },
      scope: { userId },
    });
    if (!decision.allowed) {
      const code =
        decision.reason === "inbox_management_disabled"
          ? "inbox_management_disabled"
          : decision.reason === "inbox_agent_not_allowed" ||
              decision.reason === "deny_low_trust_boundary"
            ? "inbox_agent_not_allowed"
            : decision.reason === "inbox_target_user_unresolved"
              ? "inbox_target_user_unresolved"
              : userId !== responsibleUserId
                ? "inbox_cross_user_grant_required"
                : "inbox_agent_not_allowed";
      throw forbidden(decision.explanation, { code, reason: decision.reason });
    }

    return {
      userId,
      targetResolvedFrom: explicitUserId
        ? ("explicit" as const)
        : ("responsible_user" as const),
      policyMode: decision.inboxPolicyMode ?? "open",
    };
  }

  router.post(
    "/issues/:id/inbox-archive",
    validate(inboxArchiveBodySchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const target = await resolveInboxArchiveTarget(req, issue);
      const actor = getActorInfo(req);
      const archiveState = await svc.archiveInbox(
        issue.companyId,
        issue.id,
        target.userId,
        new Date(),
        {
          archivedByActorType: req.actor.type === "agent" ? "agent" : "user",
          archivedByAgentId: actor.agentId,
          archivedByRunId: actor.runId,
        },
      );
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.inbox_archived",
        entityType: "issue",
        entityId: issue.id,
        details: {
          userId: target.userId,
          archivedAt: archiveState.archivedAt,
          targetResolvedFrom: target.targetResolvedFrom,
          ...(target.policyMode ? { policyMode: target.policyMode } : {}),
        },
      });
      res.json(archiveState);
    },
  );

  router.delete(
    "/issues/:id/inbox-archive",
    validate(inboxArchiveBodySchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;
      const target = await resolveInboxArchiveTarget(req, issue);
      const removed = await svc.unarchiveInbox(
        issue.companyId,
        issue.id,
        target.userId,
      );
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.inbox_unarchived",
        entityType: "issue",
        entityId: issue.id,
        details: {
          userId: target.userId,
          targetResolvedFrom: target.targetResolvedFrom,
          ...(target.policyMode ? { policyMode: target.policyMode } : {}),
        },
      });
      res.json(removed ?? { ok: true, userId: target.userId });
    },
  );
}
