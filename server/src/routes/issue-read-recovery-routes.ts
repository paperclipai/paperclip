import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { isStandardTrustRequest } from "./agent-person-authz.js";
import { withoutHandoffTextForSupportSession, withoutRecoveryTextForSupportSession } from "../services/cloud-support-session.js";
import { listStalledDependencies } from "../services/recovery/blocker-stall-wakeups.js";
import { taskInterruptionPresentation, taskRetryRefusal } from "../services/task-interruption-presentation.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "../services/workspace-restore-recovery-state.js";
import { createIssueReadTiming } from "../services/issue-read-timing.js";
import { unreconciledNativeExportPredicate } from "../services/native-runtime/native-workspace-reconstruction.js";
import { issueRecoveryActionReadModel } from "../services/issue-recovery-actions.js";
import { inspectWorkspaceSource } from "../services/workspace-source-inspection.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { EXECUTION_RECONCILIATION_CAUSES } from "@paperclipai/shared";
import { z } from "zod";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { issueRecoveryActions, issues as issueRows } from "@paperclipai/db";
import { taskRetrySchema, upsertIssueWatchdogSchema, type IssueRelationIssueSummary, type IssueLockedStub } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { badRequest, forbidden, notFound } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo, issueNotFoundBody } from "./authz.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { isLowTrustQuarantined, sanitizeQuarantinedDocumentForHigherTrust, sanitizeQuarantinedWorkProductForHigherTrust } from "../services/source-trust.js";
import { getExternalChannelBindingSummary } from "../services/chat-channel-binding.js";
import { listSuccessfulRunHandoffStates, relationRecoveryActionMap, withRecoveryActionsOnRelationSummaries } from "./issue-workspace-activity.js";
import type { accessService } from "../services/index.js";
import type { documentService } from "../services/index.js";
import type { executionWorkspaceService as executionWorkspaceServiceDirect } from "../services/execution-workspaces.js";
import type { heartbeatService } from "../services/index.js";
import type { issueReferenceService } from "../services/index.js";
import type { projectService } from "../services/index.js";
import type { createIssueCoreReadHelpers } from "./issue-core-read-helpers.js";
import type { issueRecoveryActionService } from "../services/index.js";
import type { issueService } from "../services/index.js";
import type { workProductService } from "../services/index.js";

type Ctx = {
  TASK_RETRY_ANSWER_ADMISSION_WAIT_MS: any;
  access: ReturnType<typeof accessService>;
  assertAgentIssueMutationAllowed: (...args: any[]) => any;
  assertIssueReadAllowed: (...args: any[]) => any;
  assertLowTrustControlPlaneDenied: (...args: any[]) => any;
  canUseIssueBreakGlass: (...args: any[]) => any;
  compactIssueExecutionWorkspace: (...args: any[]) => any;
  compactIssueProject: (...args: any[]) => any;
  db: Db;
  decideIssueAccess: (...args: any[]) => any;
  documentsSvc: ReturnType<typeof documentService>;
  executionWorkspacesSvc: ReturnType<typeof executionWorkspaceServiceDirect>;
  getIssueById: (...args: any[]) => Promise<any>;
  getIssueReadAccessContext: (...args: any[]) => Promise<any>;
  heartbeat: ReturnType<typeof heartbeatService>;
  issueReferencesSvc: ReturnType<typeof issueReferenceService>;
  lockedIssueStub: (...args: any[]) => any;
  opts: any;
  projectsSvc: ReturnType<typeof projectService>;
  queueTaskWatchdogEvaluation: (...args: any[]) => any;
  readIssueCore: ReturnType<typeof createIssueCoreReadHelpers>["readIssueCore"];
  recordAgentChildTaskRead: (...args: any[]) => any;
  recordIssueBreakGlassRead: (...args: any[]) => any;
  recoveryActionsSvc: ReturnType<typeof issueRecoveryActionService>;
  rejectTaskWatchdogConfigMutation: (...args: any[]) => any;
  requireAgentRunId: (...args: any[]) => any;
  resolveIssueProjectAndGoal: (...args: any[]) => any;
  resolveVisibleChannelPathForIssue: ReturnType<typeof createIssueCoreReadHelpers>["resolveVisibleChannelPathForIssue"];
  resolveVisibleIssueCreationSource: (...args: any[]) => any;
  revalidateActiveSourceRecoveryForRead: (...args: any[]) => Promise<any>;
  router: Router;
  shouldRedactLowTrustForHeartbeatContext: (...args: any[]) => any;
  stripIssueClaimTokenHash: ReturnType<typeof createIssueCoreReadHelpers>["stripIssueClaimTokenHash"];
  svc: ReturnType<typeof issueService>;
  taskWatchdogsSvc: any;
  workProductsSvc: ReturnType<typeof workProductService>;
} & Record<string, any>;

export function registerIssueReadRecoveryRoutes(ctx: Ctx) {
  const { TASK_RETRY_ANSWER_ADMISSION_WAIT_MS, access, assertAgentIssueMutationAllowed, assertIssueReadAllowed, assertLowTrustControlPlaneDenied, canUseIssueBreakGlass, compactIssueExecutionWorkspace, compactIssueProject, db, decideIssueAccess, documentsSvc, executionWorkspacesSvc, getIssueById, getIssueReadAccessContext, heartbeat, issueReferencesSvc, lockedIssueStub, opts, projectsSvc, queueTaskWatchdogEvaluation, readIssueCore, recordAgentChildTaskRead, recordIssueBreakGlassRead, recoveryActionsSvc, rejectTaskWatchdogConfigMutation, requireAgentRunId, resolveIssueProjectAndGoal, resolveVisibleChannelPathForIssue, resolveVisibleIssueCreationSource, revalidateActiveSourceRecoveryForRead, shouldRedactLowTrustForHeartbeatContext, stripIssueClaimTokenHash, svc, taskWatchdogsSvc, workProductsSvc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id", async (req, res) => {
    const timing = createIssueReadTiming();
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      timing.time("lookup", () => getIssueById(req, id)),
      "Issue not found",
      issueNotFoundBody(req),
    );
    if (!issue) return;
    let issueProjectReadable: boolean | null = null;
    const issueReadAllowed = await timing.time("authorization", async () => {
      if (req.actor.type === "agent" && req.actor.keyScope) {
        return assertIssueReadAllowed(req, res, issue, { allowBreakGlass: true, finalForAgents: true });
      }
      const authResources: Parameters<typeof access.decideReads>[1] = [
        {
          type: "issue",
          companyId: issue.companyId,
          issueId: issue.id,
          projectId: issue.projectId,
          parentIssueId: issue.parentId,
          assigneeAgentId: issue.assigneeAgentId,
          assigneeUserId: issue.assigneeUserId,
          status: issue.status,
        },
        ...(issue.projectId
          ? [{
              type: "project" as const,
              companyId: issue.companyId,
              projectId: issue.projectId,
            }]
          : []),
      ];
      const decisions = await access.decideReads(req.actor, authResources);
      const decision = decisions[0];
      if (issue.projectId) {
        issueProjectReadable = Boolean(decisions[1]?.allowed);
      }
      if (decision?.allowed) return true;
      if (
        req.query.breakGlass === "true"
        && decision?.reason === "deny_issue_private"
        && await canUseIssueBreakGlass(req, issue)
      ) {
        await recordIssueBreakGlassRead(req, issue);
        return true;
      }
      res.status(404).json(issueNotFoundBody(req));
      return false;
    });
    if (!issueReadAllowed) return;
    if (req.query.view === "core") {
      const core = await readIssueCore(req, issue, timing.time);
      await recordAgentChildTaskRead(db, req, issue);
      res.setHeader("Server-Timing", timing.header());
      res.json(core);
      return;
    }
    const inboxArchiveFieldsPromise =
      req.actor.type === "board" && req.actor.userId
        ? timing.time("inbox", () => svc.getActiveInboxArchiveFields(issue, req.actor.userId!))
        : Promise.resolve({});
    const [
      { project, goal },
      ancestors,
      mentionedProjectIds,
      documentPayload,
      relations,
      blockerAttention,
      reviewAttention,
      referenceSummary,
      successfulRunHandoffStates,
      scheduledRetry,
      activeRecoveryAction,
      inboxArchiveFields,
      { externalChannelBinding, channelPath },
      currentExecutionWorkspace,
      workProducts,
      createdFrom,
      rawStalledDependencies,
    ] = await Promise.all([
      timing.time("project_goal", async () =>
        typeof svc.getIssueProjectAndGoal === "function"
          ? await svc.getIssueProjectAndGoal(issue)
          : await resolveIssueProjectAndGoal(issue, { workspaceProvider: false }),
      ),
      timing.time("ancestors", () => svc.getAncestors(issue.id, { parentId: issue.parentId })),
      timing.time("mentions", () => svc.findMentionedProjectIds(issue.id, { includeCommentBodies: false, issue })),
      timing.time("documents", () => documentsSvc.getIssueDocumentPayload(issue)),
      timing.time("relations", () => svc.getRelationSummaries(issue.id, { companyId: issue.companyId })),
      timing.time("blockers", () => svc
        .listBlockerAttention(issue.companyId, [issue])
        .then((map) => map.get(issue.id) ?? null)),
      timing.time("review", () => svc
        .listReviewAttention(issue.companyId, [issue])
        .then((map) => map.get(issue.id) ?? null)),
      timing.time("references", () => issueReferencesSvc.listIssueReferenceSummary(issue.id, undefined, { companyId: issue.companyId })),
      timing.time("handoff", async () => withoutHandoffTextForSupportSession(req.actor, await listSuccessfulRunHandoffStates(db, issue.companyId, [issue.id]))),
      timing.time("retry", () => svc.getCurrentScheduledRetry(issue.id, { companyId: issue.companyId })),
      timing.time("recovery", () => recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id)),
      inboxArchiveFieldsPromise,
      timing.time("channel", async () => {
        const [binding, resolvedPath] = await Promise.all([
          getExternalChannelBindingSummary(db, issue.companyId, issue.id),
          resolveVisibleChannelPathForIssue(req, issue),
        ]);
        return { externalChannelBinding: binding, channelPath: resolvedPath };
      }),
      timing.time("workspace", () => issue.executionWorkspaceId
        ? typeof svc.getIssueExecutionWorkspace === "function"
          ? svc.getIssueExecutionWorkspace(issue.companyId, issue.executionWorkspaceId)
          : executionWorkspacesSvc.getStoredById(issue.companyId, issue.executionWorkspaceId, { includeRuntimeServices: true })
        : Promise.resolve(null)),
      timing.time("work_products", () => workProductsSvc.listForIssue(issue.id, { companyId: issue.companyId })),
      timing.time("created_from", () => resolveVisibleIssueCreationSource(req, issue)),
      timing.time("stalled_dependencies", () =>
        typeof svc.listIssueStalledDependencies === "function"
          ? svc.listIssueStalledDependencies(issue.companyId, issue.id)
          : listStalledDependencies(db, { companyId: issue.companyId, issueId: issue.id }),
      ),
    ]);
    const revalidatePromise = activeRecoveryAction
      ? timing.time("revalidate_recovery", () => revalidateActiveSourceRecoveryForRead({
          issue,
          trigger: "read_projection",
          actor: getActorInfo(req),
          activeRecoveryAction,
        }))
      : Promise.resolve(null);
    const executionBlockerPromise = revalidatePromise.then(() =>
      timing.time("execution_blocker", () =>
        getExecutionBlocker(db, issue.companyId, issue.id, { lockedIssue: issue }),
      ),
    );
    const interruptionPromise = revalidatePromise.then(() =>
      taskInterruptionPresentation(db, issue),
    );

    const edgeIssueIdSet = new Set<string>();
    for (const entry of rawStalledDependencies) edgeIssueIdSet.add(entry.stalledIssueId);
    for (const item of referenceSummary.outbound) edgeIssueIdSet.add(item.issue.id);
    for (const item of referenceSummary.inbound) edgeIssueIdSet.add(item.issue.id);
    const expandedRelationEdgeIds = new Set<string>();
    const pendingRelationEdges = [...relations.blockedBy, ...relations.blocks];
    while (pendingRelationEdges.length > 0) {
      const edge = pendingRelationEdges.pop()!;
      edgeIssueIdSet.add(edge.id);
      if (expandedRelationEdgeIds.has(edge.id)) continue;
      expandedRelationEdgeIds.add(edge.id);
      if (edge.terminalBlockers) pendingRelationEdges.push(...edge.terminalBlockers);
    }
    const edgeIssueIds = [...edgeIssueIdSet];

    const extraProjectIds: string[] = [];
    const seenExtraProjects = new Set<string>();
    const addProjectToAuthorize = (projectId: string) => {
      if (issueProjectReadable !== null && projectId === issue.projectId) return;
      if (seenExtraProjects.has(projectId)) return;
      seenExtraProjects.add(projectId);
      extraProjectIds.push(projectId);
    };
    if (project) addProjectToAuthorize(project.id);
    for (const mentionedProjectId of mentionedProjectIds) {
      addProjectToAuthorize(mentionedProjectId);
    }

    const batchedVisibilityPromise = (async () => {
      const readableIssueIdSet = new Set<string>();
      const readableProjectIdSet = new Set<string>();
      if (issueProjectReadable === true && issue.projectId) {
        readableProjectIdSet.add(issue.projectId);
      }
      if (edgeIssueIds.length === 0 && extraProjectIds.length === 0) {
        return { readableIssueIdSet, readableProjectIdSet };
      }
      const edgeIssueRows = edgeIssueIds.length > 0
        ? await db
            .select({
              id: issueRows.id,
              companyId: issueRows.companyId,
              projectId: issueRows.projectId,
              parentId: issueRows.parentId,
              assigneeAgentId: issueRows.assigneeAgentId,
              assigneeUserId: issueRows.assigneeUserId,
              status: issueRows.status,
            })
            .from(issueRows)
            .where(and(eq(issueRows.companyId, issue.companyId), inArray(issueRows.id, edgeIssueIds)))
        : [];
      const resources: Parameters<typeof access.decideReads>[1] = [
        ...edgeIssueRows.map((row) => ({
          type: "issue" as const,
          companyId: row.companyId,
          issueId: row.id,
          projectId: row.projectId,
          parentIssueId: row.parentId,
          assigneeAgentId: row.assigneeAgentId,
          assigneeUserId: row.assigneeUserId,
          status: row.status,
        })),
        ...extraProjectIds.map((projectId) => ({
          type: "project" as const,
          companyId: issue.companyId,
          projectId,
        })),
      ];
      if (resources.length === 0) {
        return { readableIssueIdSet, readableProjectIdSet };
      }
      const decisions = await access.decideReads(req.actor, resources);
      for (let index = 0; index < edgeIssueRows.length; index++) {
        if (decisions[index]?.allowed) readableIssueIdSet.add(edgeIssueRows[index]!.id);
      }
      for (let index = 0; index < extraProjectIds.length; index++) {
        if (decisions[edgeIssueRows.length + index]?.allowed) {
          readableProjectIdSet.add(extraProjectIds[index]!);
        }
      }
      return { readableIssueIdSet, readableProjectIdSet };
    })();

    const [
      recoveryActionsByRelationIssue,
      revalidatedActiveRecoveryAction,
      mentionedProjects,
      { readableIssueIdSet, readableProjectIdSet },
      executionBlocker,
      interruption,
    ] = await Promise.all([
      timing.time("relation_recovery", () => relationRecoveryActionMap(req.actor, recoveryActionsSvc, issue.companyId, relations)),
      revalidatePromise,
      timing.time("mentioned_projects", () => mentionedProjectIds.length > 0
        ? projectsSvc.listByIds(issue.companyId, mentionedProjectIds)
        : Promise.resolve([])),
      batchedVisibilityPromise,
      executionBlockerPromise,
      interruptionPromise,
      recordAgentChildTaskRead(db, req, issue),
    ]);
    const stalledDependencies = rawStalledDependencies.filter((entry) =>
      readableIssueIdSet.has(entry.stalledIssueId),
    );
    const visibleReferenceSummary = {
      outbound: referenceSummary.outbound.map((item) => ({
        ...item,
        issue: readableIssueIdSet.has(item.issue.id) ? item.issue : lockedIssueStub(item.issue),
      })),
      inbound: referenceSummary.inbound.map((item) => ({
        ...item,
        issue: readableIssueIdSet.has(item.issue.id) ? item.issue : lockedIssueStub(item.issue),
      })),
    };
    const visibleProject = project && readableProjectIdSet.has(project.id) ? project : null;
    const relationsWithRecoveryActions = withRecoveryActionsOnRelationSummaries(
      relations,
      recoveryActionsByRelationIssue,
    );
    const redactRelationEdge = (
      edge: IssueRelationIssueSummary,
      seen = new Set<string>(),
    ): IssueRelationIssueSummary | IssueLockedStub => {
      if (!readableIssueIdSet.has(edge.id)) return lockedIssueStub(edge);
      const { terminalBlockers, ...visibleFields } = edge;
      if (seen.has(edge.id)) return visibleFields as IssueRelationIssueSummary;
      const nextSeen = new Set(seen).add(edge.id);
      return {
        ...visibleFields,
        ...(terminalBlockers
          ? {
              terminalBlockers: terminalBlockers.map((child) =>
                redactRelationEdge(child, nextSeen),
              ) as IssueRelationIssueSummary[],
            }
          : {}),
      };
    };
    const visibleRelations = {
      blockedBy: relationsWithRecoveryActions.blockedBy.map((edge) => redactRelationEdge(edge)),
      blocks: relationsWithRecoveryActions.blocks.map((edge) => redactRelationEdge(edge)),
    };
    const visibleMentionedProjects = mentionedProjects.filter((mentionedProject) =>
      readableProjectIdSet.has(mentionedProject.id),
    );
    res.setHeader("Server-Timing", timing.header());
    const hasQuarantinedArtifactInPayload =
      isLowTrustQuarantined(documentPayload?.planDocument?.sourceTrust) ||
      (documentPayload?.documentSummaries ?? []).some((summary) => isLowTrustQuarantined(summary.sourceTrust)) ||
      (workProducts ?? []).some((wp) => isLowTrustQuarantined(wp.sourceTrust));
    const [redactDocumentPayload, standardTrust] = await Promise.all([
      hasQuarantinedArtifactInPayload && req.actor.type === "agent"
        ? shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req))
        : Promise.resolve(false),
      isStandardTrustRequest(db, req, issue.companyId),
    ]);
    const visibleDocumentPayload = redactDocumentPayload
      ? {
          ...documentPayload,
          planDocument: documentPayload?.planDocument
            ? sanitizeQuarantinedDocumentForHigherTrust(documentPayload.planDocument)
            : null,
          documentSummaries: (documentPayload?.documentSummaries ?? []).map(sanitizeQuarantinedDocumentForHigherTrust),
        }
      : documentPayload;
    const visibleWorkProducts = redactDocumentPayload
      ? (workProducts ?? []).map(sanitizeQuarantinedWorkProductForHigherTrust)
      : workProducts;
    const visibleGoal = standardTrust ? goal : null;
    const visibleAncestors = standardTrust
      ? ancestors
      : ancestors.map((ancestor) => ({
          ...ancestor,
          goalId: null,
          goal: null,
          project: ancestor.project ? { ...ancestor.project, goalId: null } : null,
        }));
    res.json({
      ...stripIssueClaimTokenHash(issue),
      ...inboxArchiveFields,
      goalId: standardTrust ? (visibleGoal?.id ?? issue.goalId) : null,
      ancestors: visibleAncestors,
      ...(blockerAttention ? { blockerAttention } : {}),
      ...(reviewAttention ? { reviewAttention } : {}),
      successfulRunHandoff: successfulRunHandoffStates.get(issue.id) ?? null,
      executionBlocker,
      interruption,
      scheduledRetry,
      activeRecoveryAction: withoutRecoveryTextForSupportSession(req.actor, revalidatedActiveRecoveryAction),
      stalledDependencies,
      blockedBy: visibleRelations.blockedBy,
      blocks: visibleRelations.blocks,
      relatedWork: visibleReferenceSummary,
      referencedIssueIdentifiers: visibleReferenceSummary.outbound.map((item) => item.issue.identifier ?? item.issue.id),
      ...visibleDocumentPayload,
      project: compactIssueProject(visibleProject, { redactGoals: !standardTrust }),
      goal: visibleGoal ?? null,
      mentionedProjects: standardTrust
        ? visibleMentionedProjects
        : visibleMentionedProjects.map((mentionedProject) => ({
            ...mentionedProject,
            goalId: null,
            goalIds: [],
            goals: [],
          })),
      currentExecutionWorkspace: compactIssueExecutionWorkspace(currentExecutionWorkspace),
      workProducts: visibleWorkProducts,
      externalChannelBinding,
      channelPath,
      createdFrom,
    });
  });

  router.get("/issues/:id/watchdog", async (req, res) => {
    const issue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await taskWatchdogsSvc.getActiveForIssue(issue.companyId, issue.id));
  });

  router.put(
    "/issues/:id/watchdog",
    validate(upsertIssueWatchdogSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(
        req,
        res,
        getIssueById(req, id),
        "Issue not found",
      );
      if (!issue) return;
      if (!(await assertIssueReadAllowed(req, res, issue))) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (await rejectTaskWatchdogConfigMutation(req, res)) return;
      if (
        await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)
      )
        return;

      const actor = getActorInfo(req);
      const existingWatchdog = await taskWatchdogsSvc.getActiveForIssue(
        issue.companyId,
        issue.id,
      );
      const { watchdog, created } = await taskWatchdogsSvc.upsertForIssue(
        issue.companyId,
        issue.id,
        {
          agentId: req.body.agentId,
          instructions: req.body.instructions,
          actor: {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
            runId: actor.runId,
          },
        },
      );
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: created ? "issue.watchdog_created" : "issue.watchdog_updated",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          watchdogId: watchdog.id,
          watchdogAgentId: watchdog.watchdogAgentId,
          instructionsChanged:
            (existingWatchdog?.instructions ?? null) !==
            (watchdog.instructions ?? null),
        },
      });
      await queueTaskWatchdogEvaluation(issue, actor.runId);
      res.json(watchdog);
    },
  );

  router.delete("/issues/:id/watchdog", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (await rejectTaskWatchdogConfigMutation(req, res)) return;
    if (
      await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)
    )
      return;

    const actor = getActorInfo(req);
    const disabled = await taskWatchdogsSvc.disableForIssue(
      issue.companyId,
      issue.id,
      {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
    );
    if (disabled) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.watchdog_removed",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          watchdogId: disabled.id,
          watchdogAgentId: disabled.watchdogAgentId,
        },
      });
    }
    await queueTaskWatchdogEvaluation(issue, actor.runId);
    res.json({ ok: true });
  });

  router.get("/issues/:id/recovery-actions", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(
      req,
      res,
      getIssueById(req, id),
      "Issue not found",
    );
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (req.query.inspectSourceRunId !== undefined || req.query.inspectSourceActionId !== undefined) {
      const selected = z.object({ inspectSourceRunId: z.string().uuid(), inspectSourceActionId: z.string().uuid().optional() })
        .safeParse(req.query);
      if (!selected.success) throw badRequest("A valid source run and optional recovery action are required.");
      const { inspectSourceRunId: runId, inspectSourceActionId: actionId } = selected.data;
      const rows = await db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.sourceIssueId, issue.id),
        sql`${issueRecoveryActions.evidence}->>'runId' = ${runId}`,
        actionId ? eq(issueRecoveryActions.id, actionId) : undefined,
      )).orderBy(desc(issueRecoveryActions.createdAt)).limit(actionId ? 1 : 20);
      if (actionId && !rows[0]) throw notFound("Recovery source not found.");
      const actions = rows.map((row) => withoutRecoveryTextForSupportSession(req.actor, issueRecoveryActionReadModel(row)));
      const sourceInspection = actionId ? await inspectWorkspaceSource(db, {
        companyId: issue.companyId, issueId: issue.id, runId, actionId,
      }) : undefined;
      res.json({ active: actions.find(action => ["active", "escalated"].includes(action.status)) ?? null,
        actions, ...(sourceInspection ? { sourceInspection } : {}) });
      return;
    }
    const active = await revalidateActiveSourceRecoveryForRead({
      issue,
      trigger: "read_projection",
      actor: getActorInfo(req),
    });
    const retainedHolds = await db.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.sourceIssueId, issue.id),
      or(unreconciledNativeExportPredicate(), and(
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`, or(
        sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
        inArray(issueRecoveryActions.cause, [...EXECUTION_RECONCILIATION_CAUSES]),
      ))),
    )).orderBy(desc(issueRecoveryActions.createdAt));
    res.json({
      active: withoutRecoveryTextForSupportSession(req.actor, active),
      actions: [...(active ? [active] : []), ...retainedHolds
        .filter(action => action.id !== active?.id).map(issueRecoveryActionReadModel)]
        .map((action) => withoutRecoveryTextForSupportSession(req.actor, action)),
    });
  });

  router.post("/issues/:id/retry", validate(taskRetrySchema), async (req, res) => {
    // An agent holding a board user's tasks:retry grant presses Retry as that
    // person, so the person's gates apply, within a per-task daily cap.
    let agentRetry: { companyId: string; agentId: string; runId: string } | null = null;
    if (req.actor.type === "agent" && req.actor.agentId && req.actor.companyId) {
      const { agentOwnsRun, agentTaskRetryActor } = await import("../services/agent-task-retry.js");
      const grantor = await agentTaskRetryActor(db, { companyId: req.actor.companyId, agentId: req.actor.agentId,
        runId: req.actor.runId });
      if (grantor) {
        // The agent's own limits apply first: scoped keys never use the grant,
        // the run must be the agent's, and the agent's own issue:read and
        // issue:mutate checks (trust boundary, company policy, interaction
        // rules, and responsible-user ceiling) must pass. The grant lifts only
        // the board-only gate and task-assignee ownership rule.
        if (req.actor.keyScope && req.actor.keyScope.kind !== "standard")
          throw forbidden("Scoped credentials cannot use the Retry grant");
        const runId = requireAgentRunId(req, res);
        if (!runId) return;
        if (!(await agentOwnsRun(db, { companyId: req.actor.companyId, agentId: req.actor.agentId, runId })))
          throw forbidden("Run does not belong to this agent");
        const own = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
        if (!own || !(await assertIssueReadAllowed(req, res, own))) return;
        const ownWrite = await decideIssueAccess(req, own, "issue:mutate");
        if (!ownWrite.allowed)
          throw forbidden(ownWrite.explanation, authorizationDeniedDetails(ownWrite));
        agentRetry = { companyId: req.actor.companyId, agentId: req.actor.agentId, runId };
        req.actor = grantor;
      }
    }
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    if (agentRetry && issue.companyId !== agentRetry.companyId) throw notFound("Issue not found");
    const decision = await decideIssueAccess(req, issue, "issue:mutate");
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    if (agentRetry) {
      if (issue.conversationAgentId) throw forbidden("Only the conversation owner can retry a chat run");
      const { recordAgentTaskRetry } = await import("../services/agent-task-retry.js");
      await recordAgentTaskRetry(db, { issueId: issue.id, ...agentRetry, grantedByUserId: req.actor.userId!,
        idempotencyKey: req.body.idempotencyKey });
    }
    if (issue.conversationAgentId) {
      if (!req.actor.userId || req.actor.userId !== issue.conversationUserId)
        throw forbidden("Only the conversation owner can retry a chat run");
    }
    const { requestTaskRetry } = await import("../services/task-retry.js");
    const receipt = await requestTaskRetry({ db, companyId: issue.companyId, issueId: issue.id,
      ...req.body, actorId: getActorInfo(req).actorId, actorSource: req.actor.source,
      prepareChatRetry: opts.chatRunRetries?.prepareFailedChatRunRetry });
    const actor = getActorInfo(req);
    const scheduledRetryRunId = "scheduledRetryRunId" in receipt ? receipt.scheduledRetryRunId : undefined;
    const scheduledRetry = scheduledRetryRunId
      ? await heartbeat.retryScheduledRetryNow({ issueId: issue.id, actor: { actorType: actor.actorType, actorId: actor.actorId } })
      : null;
    if (scheduledRetry) {
      await logActivity(db, { companyId: issue.companyId, actorType: actor.actorType, actorId: actor.actorId,
        action: "issue.scheduled_retry_retry_now", entityType: "issue", entityId: issue.id,
        agentId: scheduledRetry.scheduledRetry?.agentId ?? issue.assigneeAgentId ?? null,
        runId: scheduledRetry.scheduledRetry?.runId ?? scheduledRetryRunId ?? null,
        details: { outcome: scheduledRetry.outcome, message: scheduledRetry.message, source: "task_retry" } });
    }
    const chatActionId = "chatActionId" in receipt ? receipt.chatActionId : undefined;
    const finalizeRunId = "finalizeRunId" in receipt ? receipt.finalizeRunId : undefined;
    // Admit a plain Retry before answering, so the answer never reports as
    // accepted a request that admission refused for a reason another click
    // cannot change. The receipt is already committed. Admission that waits
    // (for example on the agent's start lock) keeps running after the answer,
    // which then stays "accepted"; maintenance redelivers it after a crash.
    let refused: { reason: string; message: string } | null = null;
    let admissionSettled: string | null = null;
    if (receipt.accepted && receipt.requestId && !finalizeRunId && !chatActionId) {
      const requestId = receipt.requestId;
      const admitted = heartbeat.resumeTaskRetry(issue.companyId, requestId).then(() => true, err => {
        logger.warn({ err, issueId: issue.id }, "Task Retry remains queued");
        return false;
      });
      let timer: NodeJS.Timeout | undefined;
      const answeredInTime = await Promise.race([admitted, new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), TASK_RETRY_ANSWER_ADMISSION_WAIT_MS);
        timer.unref?.();
      })]);
      if (timer) clearTimeout(timer);
      if (answeredInTime) admissionSettled = requestId;
    }
    const presentation = await taskInterruptionPresentation(db, issue);
    if (admissionSettled) refused = await Promise.resolve()
      .then(() => taskRetryRefusal(db, issue.companyId, admissionSettled!, presentation)).catch(err => {
        logger.warn({ err, issueId: issue.id }, "Task Retry admission state could not be read");
        return null;
      });
    res.status(receipt.accepted && !refused ? 202 : 200).json({ ...receipt,
      ...(refused ? { accepted: false, refused } : {}),
      ...(scheduledRetry ? { scheduledRetry: { outcome: scheduledRetry.outcome, message: scheduledRetry.message } } : {}),
      presentation });
    if (finalizeRunId) {
      // The saved result is applied again; no provider run starts. The
      // result-commit worker repeats this if the process stops first.
      const { refinalizeSavedNativeResult } = await import("../services/native-runtime/exhausted-finalization-retry.js");
      void refinalizeSavedNativeResult(db, { companyId: issue.companyId, runId: finalizeRunId }).catch(err =>
        logger.warn({ err, issueId: issue.id, runId: finalizeRunId }, "Saved result finalization remains queued"));
    } else if (chatActionId) void opts.chatRunRetries?.processFailedChatRunRetry(chatActionId).catch((err: any) =>
      logger.warn({ err, issueId: issue.id }, "Connected task Retry remains queued"));
  });

}
