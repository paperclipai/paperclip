import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { isStandardTrustRequest } from "./agent-person-authz.js";
import { withoutGoalTextForSupportSession, withoutRecoveryTextForSupportSession } from "../services/cloud-support-session.js";
import { readTaskQuestionContext } from "../services/issue-question-context.js";
import { isConversation } from "../services/agent-conversations.js";
import { runnerGoalActionRequestSchema, ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { RunnerGoalActionError, RunnerGoalConflictError } from "../services/runner-goals.js";
import { ContextCompactionError } from "../services/context-compaction.js";
import { issueContextUsage } from "../services/issue-context-usage.js";
import { buildDocumentReviewContext, buildPlanReviewContext } from "../services/plan-review-context.js";
import { logger } from "../middleware/logger.js";
import { forbidden } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { redactQuarantinedBodyForHigherTrust, sanitizeQuarantinedCommentForHigherTrust } from "../services/source-trust.js";
import { buildIssueBlockerDiagnosticsResponse, buildIssueSubtreeDiagnosticsResponse, buildIssueWakeDiagnosticsResponse } from "./issue-diagnostics.js";
import { relationRecoveryActionMap, withRecoveryActionsOnRelationSummaries } from "./issue-workspace-activity.js";
import type { contextCompactionService } from "../services/context-compaction.js";
import type { documentService } from "../services/index.js";
import type { executionWorkspaceService as executionWorkspaceServiceDirect } from "../services/execution-workspaces.js";
import type { issueRecoveryActionService } from "../services/index.js";
import type { createIssueCoreReadHelpers } from "./issue-core-read-helpers.js";
import type { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import type { runnerGoalService } from "../services/runner-goals.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  actorCanReadCompanyScope: (...args: any[]) => any;
  assertIssueReadAllowed: (...args: any[]) => any;
  assertIssueWriteInfluenceAllowed: (...args: any[]) => any;
  compactIssueExecutionWorkspace: (...args: any[]) => any;
  contextCompaction: ReturnType<typeof contextCompactionService>;
  db: Db;
  decideIssueAccess: (...args: any[]) => any;
  documentsSvc: ReturnType<typeof documentService>;
  executionWorkspacesSvc: ReturnType<typeof executionWorkspaceServiceDirect>;
  filterIssuesForActor: (...args: any[]) => any;
  getIssueById: (...args: any[]) => any;
  getIssueReadAccessContext: (...args: any[]) => any;
  recoveryActionsSvc: ReturnType<typeof issueRecoveryActionService>;
  redactIssueRelationEdges: (...args: any[]) => any;
  resolveIssueProjectAndGoal: (...args: any[]) => any;
  resolveVisibleChannelPathForIssue: ReturnType<typeof createIssueCoreReadHelpers>["resolveVisibleChannelPathForIssue"];
  revalidateActiveSourceRecoveryForRead: (...args: any[]) => any;
  router: Router;
  runRedactions: ReturnType<typeof createRunSecretRedactionRegistry>;
  runnerGoals: ReturnType<typeof runnerGoalService>;
  shouldRedactLowTrustForHeartbeatContext: (...args: any[]) => any;
  svc: ReturnType<typeof issueService>;
  visibleIssueProject: (...args: any[]) => any;
  withContentPath: (...args: any[]) => any;
} & Record<string, any>;

export function registerIssueContextDiagnosticsRoutes(ctx: Ctx) {
  const { actorCanReadCompanyScope, assertIssueReadAllowed, assertIssueWriteInfluenceAllowed, compactIssueExecutionWorkspace, contextCompaction, db, decideIssueAccess, documentsSvc, executionWorkspacesSvc, filterIssuesForActor, getIssueById, getIssueReadAccessContext, recoveryActionsSvc, redactIssueRelationEdges, resolveIssueProjectAndGoal, resolveVisibleChannelPathForIssue, revalidateActiveSourceRecoveryForRead, runRedactions, runnerGoals, shouldRedactLowTrustForHeartbeatContext, svc, visibleIssueProject, withContentPath } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/runner-goal", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueReadAccessContext(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const requestedAgentId =
      typeof req.query.agentId === "string" && req.query.agentId.trim()
        ? req.query.agentId.trim()
        : null;
    const goal = await runnerGoals.projection(
      issue.companyId,
      issue.id,
      requestedAgentId,
      { knownIssue: issue },
    );
    if (!goal) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    res.json(withoutGoalTextForSupportSession(req.actor, goal));
  });

  router.post(
    "/issues/:id/runner-goal/actions",
    validate(runnerGoalActionRequestSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        getIssueById(req, id),
        "Issue not found",
      );
      if (!issue) return;
      if (
        req.actor.type === "agent" &&
        req.actor.agentId !== req.body.agentId
      ) {
        res.status(403).json({
          error: "Agent can only control its own assigned session goal",
        });
        return;
      }
      if (req.actor.type !== "agent") assertBoard(req);
      if (!(await assertIssueWriteInfluenceAllowed(req, res, issue))) return;
      try {
        const accepted = await runnerGoals.act(
          issue.companyId,
          issue.id,
          req.body,
        );
        res.status(202).json(accepted);
      } catch (error) {
        if (error instanceof RunnerGoalConflictError) {
          res.status(409).json({
            error: error.code,
            current: error.projection,
          });
          return;
        }
        if (error instanceof RunnerGoalActionError) {
          res
            .status(
              error.code === "issue_not_found" ||
                error.code === "agent_not_found"
                ? 404
                : 422,
            )
            .json({
              error: error.message,
              code: error.code,
            });
          return;
        }
        throw error;
      }
    },
  );

  router.post("/issues/:id/context/compact", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User context required");
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, req.params.id as string),
      "Issue not found",
    );
    if (!issue) return;
    const decision = await decideIssueAccess(req, issue, "issue:mutate");
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    // An Agent Chat run starts only for the conversation's owner.
    if (issue.conversationAgentId) {
      if (req.actor.userId !== issue.conversationUserId)
        throw forbidden("Only the conversation owner can compact a chat agent's context");
    }
    try {
      const reading = await issueContextUsage(db, issue.companyId, issue);
      const accepted = await contextCompaction.request({
        companyId: issue.companyId,
        issue,
        userId: req.actor.userId,
        contextTokensBefore: reading?.usedTokens ?? null,
      });
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "issue.context_compaction_requested",
        entityType: "issue",
        entityId: issue.id,
        issueId: issue.id,
        details: {
          requestId: accepted.requestId,
          compactionRunId: accepted.runId,
          assigneeAgentId: issue.assigneeAgentId,
        },
      });
      res.status(202).json(accepted);
    } catch (error) {
      if (error instanceof ContextCompactionError) {
        const status = error.code === "agent_busy" || error.code === "already_pending" ? 409 : 422;
        res.status(status).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  });

  router.get("/issues/:id/heartbeat-context", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const wakeCommentId =
      typeof req.query.wakeCommentId === "string" &&
      req.query.wakeCommentId.trim().length > 0
        ? req.query.wakeCommentId.trim()
        : null;

    const currentExecutionWorkspacePromise = issue.executionWorkspaceId
      ? executionWorkspacesSvc.getStoredById(issue.companyId, issue.executionWorkspaceId, { includeRuntimeServices: true })
      : Promise.resolve(null);
    const [
      { project, goal },
      ancestors,
      commentCursor,
      wakeComment,
      relations,
      blockerAttention,
      reviewAttention,
      scheduledRetry,
      attachments,
      continuationSummary,
      currentExecutionWorkspace,
      activeRecoveryAction,
      heartbeatChannelPath,
    ] = await Promise.all([
      resolveIssueProjectAndGoal(issue),
      svc.getAncestors(issue.id, { parentId: issue.parentId }),
      svc.getCommentCursor(issue.id),
      wakeCommentId ? svc.getComment(wakeCommentId) : null,
      svc.getRelationSummaries(issue.id),
      svc
        .listBlockerAttention(issue.companyId, [issue])
        .then((map) => map.get(issue.id) ?? null),
      svc
        .listReviewAttention(issue.companyId, [issue])
        .then((map) => map.get(issue.id) ?? null),
      svc.getCurrentScheduledRetry(issue.id),
      svc.listAttachments(issue.id, issue.companyId),
      documentsSvc.getIssueDocumentByKey(
        issue.id,
        ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
      ),
      currentExecutionWorkspacePromise,
      recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id),
      resolveVisibleChannelPathForIssue(req, issue),
    ]);
    const [visibleProject, standardTrust] = await Promise.all([
      visibleIssueProject(req, project),
      isStandardTrustRequest(db, req, issue.companyId),
    ]);
    const visibleGoal = standardTrust ? goal : null;
    const recoveryActionsByRelationIssue = await relationRecoveryActionMap(
      req.actor,
      recoveryActionsSvc,
      issue.companyId,
      relations,
    );
    const relationsWithRecoveryActions = withRecoveryActionsOnRelationSummaries(
      relations,
      recoveryActionsByRelationIssue,
    );
    const visibleRelations = await redactIssueRelationEdges(req, issue.companyId, relationsWithRecoveryActions);
    const revalidatedActiveRecoveryAction = await revalidateActiveSourceRecoveryForRead({
        issue,
        trigger: "read_projection",
        actor: getActorInfo(req),
        activeRecoveryAction,
      });
    const redactLowTrust = await shouldRedactLowTrustForHeartbeatContext(
      issue,
      getActorInfo(req),
    );
    const safeWakeComment =
      wakeComment && wakeComment.issueId === issue.id
        ? redactLowTrust
          ? sanitizeQuarantinedCommentForHigherTrust(wakeComment)
          : wakeComment
        : null;
    const safeContinuationSummary =
      continuationSummary && redactLowTrust
        ? redactQuarantinedBodyForHigherTrust(continuationSummary)
        : continuationSummary;
    const planReviewContext = await buildPlanReviewContext({
      db,
      companyId: issue.companyId,
      issueId: issue.id,
      issueWorkMode: issue.workMode,
      includeForIssueComment: wakeCommentId !== null,
    });
    const documentReviewContext = await buildDocumentReviewContext({
      db,
      companyId: issue.companyId,
      issueId: issue.id,
      includeForIssueComment: wakeCommentId !== null,
    });

    const response = {
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        titleNeedsGeneration: issue.titleNeedsGeneration,
        description: issue.description,
        status: issue.status,
        workMode: issue.workMode,
        ...(blockerAttention ? { blockerAttention } : {}),
        ...(reviewAttention ? { reviewAttention } : {}),
        scheduledRetry,
        activeRecoveryAction: withoutRecoveryTextForSupportSession(req.actor, revalidatedActiveRecoveryAction),
        priority: issue.priority,
        projectId: issue.projectId,
        channelId: issue.channelId ?? null,
        channelPath: heartbeatChannelPath,
        kvLabels: issue.kvLabels ?? {},
        resultSchemaRef: issue.resultSchemaRef ?? null,
        schemaBlocks: issue.schemaBlocks ?? [],
        goalId: standardTrust ? (visibleGoal?.id ?? issue.goalId) : null,
        parentId: issue.parentId,
        blockedBy: visibleRelations.blockedBy,
        blocks: visibleRelations.blocks,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        originKind: issue.originKind,
        originId: issue.originId,
        updatedAt: issue.updatedAt,
      },
      ancestors: ancestors.map((ancestor) => ({
        id: ancestor.id,
        identifier: ancestor.identifier,
        title: ancestor.title,
        status: ancestor.status,
        priority: ancestor.priority,
      })),
      project: visibleProject
        ? {
            id: visibleProject.id,
            name: visibleProject.name,
            status: visibleProject.status,
            targetDate: visibleProject.targetDate,
          }
        : null,
      goal: visibleGoal
        ? {
            id: visibleGoal.id,
            title: visibleGoal.title,
            status: visibleGoal.status,
            level: visibleGoal.level,
            parentId: visibleGoal.parentId,
          }
        : null,
      commentCursor,
      wakeComment: safeWakeComment,
      attachments: attachments.map((a) => ({
        id: a.id,
        filename: a.originalFilename,
        contentType: a.contentType,
        byteSize: a.byteSize,
        contentPath: withContentPath(a).contentPath,
        createdAt: a.createdAt,
      })),
      continuationSummary: safeContinuationSummary
        ? {
            key: safeContinuationSummary.key,
            title: safeContinuationSummary.title,
            body: safeContinuationSummary.body ?? "",
            latestRevisionId: safeContinuationSummary.latestRevisionId,
            latestRevisionNumber: safeContinuationSummary.latestRevisionNumber,
            updatedAt: safeContinuationSummary.updatedAt,
            sourceTrust: safeContinuationSummary.sourceTrust ?? null,
          }
        : null,
      planReviewContext,
      documentReviewContext,
      taskQuestionContext: await readTaskQuestionContext(db, {
        companyId: issue.companyId, issueId: issue.id,
        runId: req.actor.type === "agent" ? req.actor.runId : undefined,
        conversationMode: isConversation(issue),
      }),
      currentExecutionWorkspace: compactIssueExecutionWorkspace(
        currentExecutionWorkspace,
      ),
    };
    res.json(
      await runRedactions.redactForIssue(issue.companyId, issue.id, response),
    );
  });

  router.get("/issues/:id/diagnostics/blockers", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const diagnostic = await svc.getBlockerDiagnostics(issue.id);
    const visibleBlockers = await filterIssuesForActor(
      req,
      diagnostic.blockers,
    );
    const response = buildIssueBlockerDiagnosticsResponse({
      issue,
      blockers: diagnostic.blockers,
      visibleBlockers,
      readiness: diagnostic.readiness,
      truncated: diagnostic.truncated,
    });

    logger.info(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        actorType: req.actor.type,
        visibleBlockerCount: response.blockers.length,
        omittedUnauthorizedBlockerCount:
          response.omittedUnauthorizedBlockerCount,
        truncated: response.truncated,
      },
      "issue blocker diagnostics read",
    );

    res.json(response);
  });

  router.get("/issues/:id/diagnostics/wakes", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const [wakeDiagnostic, blockerDiagnostic, includeInternalIds] =
      await Promise.all([
        svc.getWakeDiagnostics(issue.id),
        svc.getBlockerDiagnostics(issue.id),
        actorCanReadCompanyScope(req, issue.companyId),
      ]);
    const visibleBlockers = await filterIssuesForActor(
      req,
      blockerDiagnostic.blockers,
    );
    const blockerResponse = buildIssueBlockerDiagnosticsResponse({
      issue,
      blockers: blockerDiagnostic.blockers,
      visibleBlockers,
      readiness: blockerDiagnostic.readiness,
      truncated: blockerDiagnostic.truncated,
    });
    const response = buildIssueWakeDiagnosticsResponse({
      issue,
      wakeRequests: wakeDiagnostic.wakeRequests,
      activityRecords: wakeDiagnostic.activityRecords,
      blockerDiagnostics: blockerResponse,
      truncatedWakeRequests: wakeDiagnostic.truncatedWakeRequests,
      truncatedActivityRecords: wakeDiagnostic.truncatedActivityRecords,
      includeInternalIds,
    });

    logger.info(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        actorType: req.actor.type,
        wakeRequestCount: response.wakeRequestCount,
        activityRecordCount: response.activityRecordCount,
        internalIdsIncluded: includeInternalIds,
        truncated: response.truncated,
      },
      "issue wake diagnostics read",
    );

    res.json(response);
  });

  router.get("/issues/:id/diagnostics/subtree", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const [diagnostic, includeInternalIds] = await Promise.all([
      svc.getSubtreeDiagnostics(issue.id),
      actorCanReadCompanyScope(req, issue.companyId),
    ]);
    const allBlockers = [...diagnostic.blockersByIssueId.values()].flat();
    const [visibleNodes, visibleBlockers] = await Promise.all([
      filterIssuesForActor(req, diagnostic.nodes),
      filterIssuesForActor(req, allBlockers),
    ]);
    const response = buildIssueSubtreeDiagnosticsResponse({
      issue,
      nodes: diagnostic.nodes,
      visibleNodes,
      blockersByIssueId: diagnostic.blockersByIssueId,
      visibleBlockers,
      readinessByIssueId: diagnostic.readinessByIssueId,
      wakeRequestsByIssueId: diagnostic.wakeRequestsByIssueId,
      activityRecordsByIssueId: diagnostic.activityRecordsByIssueId,
      truncatedNodes: diagnostic.truncatedNodes,
      truncatedDepth: diagnostic.truncatedDepth,
      truncatedBlockerIssueIds: diagnostic.truncatedBlockerIssueIds,
      truncatedWakeIssueIds: diagnostic.truncatedWakeIssueIds,
      truncatedActivityIssueIds: diagnostic.truncatedActivityIssueIds,
      includeInternalIds,
      caps: diagnostic.caps,
    });

    logger.info(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        actorType: req.actor.type,
        nodeCount: response.nodeCount,
        omittedUnauthorizedNodeCount: response.omittedUnauthorizedNodeCount,
        edgeCount: response.edges.length,
        internalIdsIncluded: includeInternalIds,
        truncated: response.truncated,
      },
      "issue subtree diagnostics read",
    );

    res.json(response);
  });
}
