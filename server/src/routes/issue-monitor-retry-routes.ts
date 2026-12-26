import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { assertCanManageIssueMonitor } from "../services/issue-monitors.js";
import { logActivity } from "../services/index.js";
import { conflict, forbidden } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import type { accessService } from "../services/index.js";
import type { heartbeatService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  access: ReturnType<typeof accessService>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  db: Db;
  decideIssueAccess: (...args: any[]) => Promise<any>;
  heartbeat: ReturnType<typeof heartbeatService>;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueMonitorRetryRoutes(ctx: Ctx) {
  const { access, assertIssueReadAllowed, db, decideIssueAccess, heartbeat, svc } = ctx;
  const router = ctx.router;
  router.post("/issues/:id/monitor/check-now", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue) return;
    await assertCanManageIssueMonitor(
      access,
      req,
      issue.companyId,
      issue.assigneeAgentId,
      true,
    );

    const actor = getActorInfo(req);
    const waitingRetry = issue.monitorNextCheckAt
      ? null
      : await svc.getCurrentScheduledRetry?.(issue.id, { companyId: issue.companyId });
    if (waitingRetry?.status === "scheduled_retry") {
      // The banner also shows "Check now" for a scheduled retry, such as a
      // usage wait. With no monitor, the check is that retry: it starts now
      // and rechecks availability before any work. It needs the same access
      // as starting that retry directly.
      assertBoard(req);
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      const decision = await decideIssueAccess(req, issue, "issue:mutate");
      if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      const retry = await heartbeat.retryScheduledRetryNow({
        issueId: issue.id,
        actor: { actorType: actor.actorType, actorId: actor.actorId },
      });
      await logActivity(db, {
        companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
        action: "issue.scheduled_retry_retry_now", entityType: "issue", entityId: issue.id,
        agentId: retry.scheduledRetry?.agentId ?? issue.assigneeAgentId ?? null,
        runId: retry.scheduledRetry?.runId ?? null,
        details: { outcome: retry.outcome, message: retry.message, source: "monitor_check_now" },
      });
      if (retry.outcome === "no_scheduled_retry") {
        throw conflict("Nothing is waiting to be checked on this task anymore. Refresh the task to see its current state.",
          { code: "issue_monitor_check_deferred", reason: "no_scheduled_check" });
      }
      if (retry.outcome === "gate_suppressed") {
        throw conflict("The check could not start because the task changed. Refresh the task to see its current state.",
          { code: "issue_monitor_check_deferred", reason: "gate_suppressed" });
      }
      res.json({ ok: true, outcome: retry.outcome, message: retry.message });
      return;
    }
    const result = await heartbeat.triggerIssueMonitor(issue.id, {
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId ?? null,
      runId: actor.runId ?? null,
    });
    if (result.outcome !== "triggered") {
      throw conflict(
        result.reason === "execution_reconciliation_required"
          ? "The previous run is still being recovered. Try again when recovery finishes."
          : result.reason === "monitor_replaced"
          ? "The monitor changed during this check. Review the task's current state before trying again."
          : "The monitor check did not start. Refresh the task to see its current state.",
        { code: "issue_monitor_check_deferred", reason: result.reason },
      );
    }

    res.json({ ok: true });
  });

  router.post("/issues/:id/scheduled-retry/retry-now", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      svc.getById(id),
      "Issue not found",
    );
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const decision = await decideIssueAccess(req, issue, "issue:mutate");
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));

    const actor = getActorInfo(req);
    const result = await heartbeat.retryScheduledRetryNow({
      issueId: issue.id,
      actor: {
        actorType: actor.actorType,
        actorId: actor.actorId,
      },
    });

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "issue.scheduled_retry_retry_now",
      entityType: "issue",
      entityId: issue.id,
      agentId: result.scheduledRetry?.agentId ?? issue.assigneeAgentId ?? null,
      runId: result.scheduledRetry?.runId ?? null,
      details: {
        outcome: result.outcome,
        message: result.message,
        scheduledRetry: result.scheduledRetry,
      },
    });

    res.json(result);
  });
}
