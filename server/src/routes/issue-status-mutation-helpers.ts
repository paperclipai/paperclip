import type { Db } from "@paperclipai/db";
import { isConversation } from "../services/agent-conversations.js";
import { assertOnboardingFirstTaskDependenciesAllowed } from "../services/onboarding-first-task-admission.js";
import { type Request } from "express";
import { and, eq, inArray, sql } from "drizzle-orm";
import { heartbeatRuns } from "@paperclipai/db";
import { issueWriteDenialResponse } from "@paperclipai/shared";
import { conflict, forbidden } from "../errors.js";
import type { companyService } from "../services/index.js";
import type { heartbeatService } from "../services/index.js";
import type { runnerGoalService } from "../services/runner-goals.js";
import type { issueService } from "../services/index.js";

type IssueQueueDb = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

type Ctx = {
  activeExecutionParticipantAgentId: (...args: any[]) => any;
  companiesSvc: ReturnType<typeof companyService>;
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  issueWriteDenialLabels: (...args: any[]) => Promise<any>;
  runnerGoals: ReturnType<typeof runnerGoalService>;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function createIssueStatusMutationHelpers(ctx: Ctx) {
  const { activeExecutionParticipantAgentId, companiesSvc, db, heartbeat, issueWriteDenialLabels, runnerGoals, svc } = ctx;
  async function assertMcpTaskParticipation(query: IssueQueueDb, issue: { id: string; companyId: string; checkoutRunId?: string | null; executionRunId?: string | null; status: string; executionState?: { status?: string } | null }) {
    if (issue.status === "in_review" || issue.executionState?.status === "pending") {
      throw forbidden("Review decisions must be made in Paperclip", { code: "MCP_REVIEW_REQUIRED" });
    }
    const [active] = await query.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, issue.companyId), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
      sql`(${heartbeatRuns.id} = ${issue.checkoutRunId ?? null}::uuid or ${heartbeatRuns.id} = ${issue.executionRunId ?? null}::uuid or ${heartbeatRuns.nativeIssueId} = ${issue.id}::uuid or ${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id})`,
    )).limit(1);
    if (active) throw conflict("An agent currently owns execution. Wait for it to finish, or manage execution in Paperclip.", { code: "MCP_ACTIVE_EXECUTION" });
  }

  /**
   * A native run reports its outcome through paperclip_finish/paperclip_block,
   * and the status arbiter applies the task status. A status change sent here
   * by that same run (for example through call_api) releases the run's own
   * execution lock. Every runner tool after that, paperclip_finish included,
   * is unauthorized, so the run can never settle and recovery blocks the task.
   * Reject the change before it commits, so the run can correct it in the same
   * turn. Handoffs and reassignments are a different path and are unaffected.
   *
   * Conversation tasks are excluded: a conversation turn settles from its final
   * reply (nativeConversationReplyResult), not from a runner tool, so a reply
   * that moves the conversation to review still settles without the lock.
   *
   * The one status-shaped request a run must be able to send is the active
   * review/approval participant's approval (`status: "done"` with its decision
   * comment): no runner tool records a stage decision, so refusing it leaves
   * the stage pending forever. With `allowStageApproval` the guard returns
   * "defer_final_status" for that request instead of refusing it. The caller
   * records the decision and keeps the task (and the run's lock) in review;
   * the run's own paperclip_finish report then sets the final status.
   */
  async function assertNativeRunKeepsOwnExecutionLock(
    req: Request,
    issue: { companyId: string; status: string; parentId: string | null; assigneeAgentId: string | null; assigneeUserId: string | null; checkoutRunId: string | null; executionRunId: string | null; conversationAgentId?: string | null; conversationUserId?: string | null; executionState?: unknown },
    requestedStatus: unknown = req.body.status,
    options: { allowStageApproval?: boolean } = {},
  ): Promise<"defer_final_status" | undefined> {
    const runId = req.actor.type === "agent" ? req.actor.runId : null;
    if (!runId || !req.actor.agentId || req.actor.agentId !== issue.assigneeAgentId) return;
    if (runId !== issue.executionRunId && runId !== issue.checkoutRunId) return;
    if (requestedStatus === undefined || requestedStatus === issue.status) return;
    if (isConversation(issue)) return;
    const keepsAssignment =
      (req.body.assigneeAgentId === undefined || req.body.assigneeAgentId === issue.assigneeAgentId) &&
      (req.body.assigneeUserId === undefined || req.body.assigneeUserId === issue.assigneeUserId);
    if (!keepsAssignment) return;
    const run = await heartbeat.getRun(runId);
    if (!run || run.runtimeMode !== "native" || run.status !== "running"
      || run.agentId !== req.actor.agentId || run.companyId !== issue.companyId) return;
    if (options.allowStageApproval && requestedStatus === "done" && issue.status === "in_review" &&
        activeExecutionParticipantAgentId(issue) === req.actor.agentId) {
      return "defer_final_status";
    }
    // A blocker that the dependency rules reject anyway keeps its specific
    // error; otherwise the run reports the block with paperclip_block.
    if (Array.isArray(req.body.blockedByIssueIds) && req.body.blockedByIssueIds.length > 0) {
      await assertOnboardingFirstTaskDependenciesAllowed(db, {
        companyId: issue.companyId, actorAgentId: req.actor.agentId, actorRunId: runId,
        blockedByIssueIds: req.body.blockedByIssueIds, parentIssueId: issue.parentId,
      });
    }
    throw nativeRunStatusReportedByFinish(requestedStatus);
  }

  function nativeRunStatusReportedByFinish(requestedStatus: unknown) {
    return conflict(
      "This run owns the task's execution, so it cannot change the task status directly; doing so would end its access to the task before it reports. " +
        "Report the outcome with paperclip_finish instead: reportedWorkDisposition \"needs_review\" for review, \"done\" when complete, or \"yielded\" with continuation.kind \"monitor\" to wait on a scheduled monitor. " +
        "Use paperclip_block for a blocker. Paperclip sets the task status from that report.",
      { code: "native_run_status_reported_by_finish", requestedStatus },
    );
  }

  /**
   * A status change releases the execution lock without stopping the run that
   * holds it (the service clears the lock for any status other than
   * `in_progress`, even when the status is unchanged). When an agent other than
   * the lock-holding run asks for it, the run keeps going but is no longer
   * bound to its task: the effect of interrupting another agent's run, which
   * agents are not allowed to do (run cancel and tree pause are board-only).
   * Refuse it before any side effect, with a final denial that sends the person
   * to the controls that really stop or hold the work.
   *
   * Paths that stop the run themselves stay open: cancelling the task,
   * reassigning it, and (only where the caller pauses the goal first, which the
   * PATCH route does) completing a task whose Runner goal is active.
   *
   * Returns the lock the decision was based on, so the caller can make the
   * write conditional on it (`expectedExecutionLock`); null when the change
   * does not release a lock under this rule.
   */
  async function assertAgentStatusChangeKeepsLiveRunBound(
    req: Request,
    issue: {
      id: string;
      companyId: string;
      identifier?: string | null;
      status: string;
      assigneeAgentId: string | null;
      checkoutRunId: string | null;
      executionRunId: string | null;
    },
    change: {
      requestedStatus: unknown;
      assigneeWillChange: boolean;
      /** The caller pauses an active Runner goal (and stops its run) before completing the task. */
      stopsGoalOnCompletion: boolean;
      /** Re-read the lock instead of trusting a snapshot taken earlier in the request. */
      refreshLock: boolean;
    },
  ): Promise<{ executionRunId: string | null; checkoutRunId: string | null } | null> {
    if (req.actor.type !== "agent") return null;
    const { requestedStatus } = change;
    if (typeof requestedStatus !== "string") return null;
    if (requestedStatus === "in_progress" || requestedStatus === "cancelled") return null;
    if (change.assigneeWillChange) return null;
    const current = change.refreshLock ? (await svc.getById(issue.id)) ?? issue : issue;
    const lock = {
      executionRunId: current.executionRunId ?? null,
      checkoutRunId: current.checkoutRunId ?? null,
    };
    const actorRunId = req.actor.runId?.trim() || null;
    const lockRunIds = [...new Set([lock.executionRunId, lock.checkoutRunId])]
      .filter((runId): runId is string => Boolean(runId) && runId !== actorRunId);
    for (const runId of lockRunIds) {
      const run = await heartbeat.getRun(runId);
      if (!run || run.companyId !== issue.companyId || run.id === actorRunId) continue;
      if (run.status !== "running" && run.status !== "queued") continue;
      if (change.stopsGoalOnCompletion && requestedStatus === "done" && issue.assigneeAgentId) {
        const goal = await runnerGoals.projection(issue.companyId, issue.id, issue.assigneeAgentId);
        // Terminalization pauses the goal and stops this run before the write.
        if (goal?.goal && goal.goal.status !== "complete") return null;
      }
      const company = await companiesSvc.getById(issue.companyId).catch(() => null);
      const identifier = issue.identifier?.trim() || null;
      const issuePath = company?.issuePrefix && identifier
        ? `/${company.issuePrefix}/issues/${identifier}`
        : null;
      const labels = await issueWriteDenialLabels(req, issue);
      const { body } = issueWriteDenialResponse("issue_status_change_live_run", { ...labels, issuePath });
      throw conflict(body.error, {
        ...body.details,
        issueId: issue.id,
        runId: run.id,
        requestedStatus,
        issuePath,
      });
    }
    return lock;
  }
  return { assertMcpTaskParticipation, assertNativeRunKeepsOwnExecutionLock, nativeRunStatusReportedByFinish, assertAgentStatusChangeKeepsLiveRunBound };
}
