import type { StorageService } from "../storage/index.js";
import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { confirmMcpAttachmentCleanup, recordMcpAttachmentCleanup } from "../services/public-mcp/upload-cleanup.js";
import { assertLowTrustTaskWriteAllowed } from "../services/low-trust-privacy.js";
import { checkoutIssueSchema, type ExecutionWorkspace } from "@paperclipai/shared";
import { isUniqueViolation } from "../db-errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { forbidden } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";
import { shouldWakeAssigneeOnCheckout } from "./issues-checkout-wakeup.js";
import type { companySkillService } from "../services/index.js";
import type { heartbeatService } from "../services/index.js";
import type { projectService } from "../services/index.js";
import type { createIssueCoreReadHelpers } from "./issue-core-read-helpers.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertAgentMayLeaveBlocked: (...args: any[]) => Promise<any>;
  assertCanAssignTasks: (...args: any[]) => Promise<any>;
  companySkillsSvc: ReturnType<typeof companySkillService>;
  db: Db;
  getClosedIssueExecutionWorkspace: (...args: any[]) => Promise<any>;
  guardReopenedWorkspaceConsumption: (...args: any[]) => any;
  heartbeat: ReturnType<typeof heartbeatService>;
  projectsSvc: ReturnType<typeof projectService>;
  queueTaskWatchdogEvaluation: (...args: any[]) => Promise<any>;
  reopenClosedIssueExecutionWorkspaceOrRespond: (...args: any[]) => Promise<any>;
  requireAgentRunId: (...args: any[]) => any;
  router: Router;
  storage: StorageService;
  stripIssueClaimTokenHash: ReturnType<typeof createIssueCoreReadHelpers>["stripIssueClaimTokenHash"];
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueLifecycleRoutes(ctx: Ctx) {
  const { assertAgentIssueMutationAllowed, assertAgentMayLeaveBlocked, assertCanAssignTasks, companySkillsSvc, db, getClosedIssueExecutionWorkspace, guardReopenedWorkspaceConsumption, heartbeat, projectsSvc, queueTaskWatchdogEvaluation, reopenClosedIssueExecutionWorkspaceOrRespond, requireAgentRunId, storage, stripIssueClaimTokenHash, svc } = ctx;
  const router = ctx.router;
  router.delete("/issues/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!existing) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, existing))) return;
    const attachments = await svc.listAttachments(id, existing.companyId);

    const issue = await svc.remove(id, req.actor.type === "agent" ? req.actor.agentId : null);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    for (const attachment of attachments) {
      try {
        await storage.deleteObject(attachment.companyId, attachment.objectKey);
        await recordMcpAttachmentCleanup(db, await confirmMcpAttachmentCleanup(db, storage, attachment));
      } catch (err) {
        logger.warn(
          { err, issueId: id, attachmentId: attachment.id },
          "failed to delete attachment object during issue delete",
        );
      }
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.deleted",
      entityType: "issue",
      entityId: issue.id,
      details: { parentId: issue.parentId },
    });

    // The removed child can no longer pass live read authorization. Notify
    // its parent separately; delivery authorizes that parent and exposes no
    // deleted-child identity or content to people who can only read the parent.
    if (issue.parentId) await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.child_deleted",
      entityType: "issue",
      entityId: issue.parentId,
    });

    await queueTaskWatchdogEvaluation(existing, actor.runId);
    res.json(stripIssueClaimTokenHash(issue));
  });

  router.post(
    "/issues/:id/checkout",
    validate(checkoutIssueSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!issue) return;

      if (issue.projectId) {
        const project = await projectsSvc.getById(issue.projectId);
        if (project?.pausedAt) {
          res.status(409).json({
            error:
              project.pauseReason === "budget"
                ? "Project is paused because its budget hard-stop was reached"
                : "Project is paused",
          });
          return;
        }
      }

      if (
        req.actor.type === "agent" &&
        req.actor.agentId !== req.body.agentId
      ) {
        res.status(403).json({ error: "Agent can only checkout as itself" });
        return;
      }

      if (issue.assigneeAgentId !== req.body.agentId) {
        await assertCanAssignTasks(req, issue.companyId, {
          issueId: issue.id,
          projectId: issue.projectId ?? null,
          parentIssueId: issue.parentId ?? null,
          assigneeAgentId: req.body.agentId,
          assigneeUserId: null,
        });
      }

      const closedExecutionWorkspace =
        await getClosedIssueExecutionWorkspace(issue);

      const checkoutRunId = requireAgentRunId(req, res);
      if (req.actor.type === "agent" && !checkoutRunId) return;
      await assertLowTrustTaskWriteAllowed(db, issue.companyId, issue, req.actor);
      if (req.body.expectedStatuses.includes("blocked") && !(await assertAgentMayLeaveBlocked(req, res, issue, "in_progress"))) return;

      // Reopen the closed isolated workspace only after the run-id gate passes. A
      // rejected checkout must not rebuild and republish the workspace as active.
      let reopenedWorkspace: Pick<ExecutionWorkspace, "id"> | null = null;
      let reopenedGeneration: number | null = null;
      if (closedExecutionWorkspace) {
        const reopenOutcome =
          await reopenClosedIssueExecutionWorkspaceOrRespond(
            req,
            res,
            issue,
            closedExecutionWorkspace,
          );
        if (reopenOutcome === null) {
          return;
        }
        // Install the guard only when this request set the reopen-pending flag. A
        // concurrent request that found the workspace already open must not clear
        // the flag that the actual reopener still owns.
        if (reopenOutcome.outcome === "reopened") {
          reopenedWorkspace = closedExecutionWorkspace;
          reopenedGeneration = reopenOutcome.generation;
        }
      }
      let updated: Awaited<ReturnType<typeof svc.checkout>> | undefined;
      // Clear the reopen-pending flag if the checkout leaves the issue terminal, so
      // the rebuilt worktree does not leak. The guard reads `updated` when the
      // response ends, so it covers a null return and a thrown error. It clears only
      // the fence this request installed, keyed by its generation.
      guardReopenedWorkspaceConsumption({
        req,
        res,
        issue,
        workspace: reopenedWorkspace,
        generation: reopenedGeneration,
        finalIssueStatus: () => updated?.status,
      });
      const actor = getActorInfo(req);
      try {
        updated = actor.actorType === "user"
          ? await svc.checkout(
              id,
              req.body.agentId,
              req.body.expectedStatuses,
              checkoutRunId,
              { actorUserId: actor.actorId },
            )
          : await svc.checkout(
              id,
              req.body.agentId,
              req.body.expectedStatuses,
              checkoutRunId,
            );
      } catch (error) {
        if (isUniqueViolation(error, "issues_open_routine_execution_uq")) {
          res.status(409).json({
            error: "Another execution for this routine is already in progress",
          });
          return;
        }
        throw error;
      }
      if (updated?.harnessKind === "skill_test") {
        await companySkillsSvc.markTestRunRunning(
          updated.companyId,
          updated.id,
        );
      }

      const checkoutResponsibleUserChange =
        updated?.checkoutChanges?.responsibleUserId ?? null;
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issue.id,
        details: {
          agentId: req.body.agentId,
          status: updated?.status,
          ...(checkoutResponsibleUserChange
            ? {
                responsibleUserId: checkoutResponsibleUserChange.to,
                changes: {
                  responsibleUserId: checkoutResponsibleUserChange,
                },
              }
            : {}),
          _previous: {
            status: issue.status,
            ...(checkoutResponsibleUserChange
              ? { responsibleUserId: checkoutResponsibleUserChange.from }
              : {}),
          },
        },
      });

      if (
        shouldWakeAssigneeOnCheckout({
          actorType: req.actor.type,
          actorAgentId:
            req.actor.type === "agent" ? (req.actor.agentId ?? null) : null,
          checkoutAgentId: req.body.agentId,
          checkoutRunId,
        })
      ) {
        void heartbeat
          .wakeup(req.body.agentId, {
            source: "assignment",
            triggerDetail: "system",
            reason: "issue_checked_out",
            payload: { issueId: issue.id, mutation: "checkout" },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: { issueId: issue.id, source: "issue.checkout" },
          })
          .catch((err) =>
            logger.warn(
              { err, issueId: issue.id },
              "failed to wake assignee on issue checkout",
            ),
          );
      }

      const checkoutResponse = updated
        ? (() => {
            const { checkoutChanges: _checkoutChanges, ...issueResponse } = updated;
            return stripIssueClaimTokenHash(issueResponse);
          })()
        : updated;
      res.json(checkoutResponse);
    },
  );

  router.post("/issues/:id/release", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!existing) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, existing))) return;
    const actorRunId = requireAgentRunId(req, res);
    if (req.actor.type === "agent" && !actorRunId) return;

    const released = await svc.release(
      id,
      req.actor.type === "agent" ? req.actor.agentId : undefined,
      actorRunId,
    );
    if (!released) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: released.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.released",
      entityType: "issue",
      entityId: released.id,
      details: { status: released.status, _previous: { status: existing.status } },
    });

    res.json(stripIssueClaimTokenHash(released));
  });

  router.post("/issues/:id/admin/force-release", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) {
      throw forbidden("User context required");
    }

    const id = req.params.id as string;
    const existing = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!existing) return;

    const clearAssignee = req.query.clearAssignee === "true";
    const result = await svc.adminForceRelease(id, { clearAssignee });
    if (!result) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: result.issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.admin_force_release",
      entityType: "issue",
      entityId: result.issue.id,
      details: {
        issueId: result.issue.id,
        actorUserId: req.actor.userId,
        prevCheckoutRunId: result.previous.checkoutRunId,
        prevExecutionRunId: result.previous.executionRunId,
        clearAssignee,
      },
    });

    res.json({ ...result, issue: stripIssueClaimTokenHash(result.issue) });
  });
}
