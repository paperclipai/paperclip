import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { applyActorMonitorScheduledBy, assertCanManageIssueMonitor } from "../services/issue-monitors.js";
import { randomUUID } from "node:crypto";
import { createAcceptedPlanDecompositionSchema } from "@paperclipai/shared";
import { validateIssueMutationBody } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import { assertNoAgentHostWorkspaceCommandMutation, collectIssueWorkspaceCommandPaths } from "./workspace-command-authz.js";
import { retainBacklogHumanAssignment } from "../services/human-directed-work.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { assertActorMayWriteIssueScope } from "./issue-list-cache.js";
import type { accessService } from "../services/index.js";
import type { heartbeatService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  access: ReturnType<typeof accessService>;
  assertAgentIssueMutationAllowed: (...args: any[]) => Promise<any>;
  assertCanAssignTasks: (...args: any[]) => Promise<any>;
  assertIssueEnvironmentSelection: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  authenticatedActorResponsibleUserId: (...args: any[]) => any;
  blockWatchdogParentOnCurrentChild: (...args: any[]) => Promise<any>;
  buildCreateIssueActivityStatusDetails: (...args: any[]) => any;
  db: Db;
  findCurrentSerializedWatchdogChild: (...args: any[]) => Promise<any>;
  getIssueReadAccessContext: (...args: any[]) => any;
  heartbeat: ReturnType<typeof heartbeatService>;
  mergeIssueBlockerIds: (...args: any[]) => any;
  normalizeIssueAssigneeAgentReference: (...args: any[]) => Promise<any>;
  queueTaskWatchdogEvaluation: (...args: any[]) => Promise<any>;
  resolveWatchdogFollowUpSerializationContext: (...args: any[]) => Promise<any>;
  router: Router;
  sanitizeIssueCreateAttribution: (...args: any[]) => Promise<any>;
  sourceTrustForActorWrite: (...args: any[]) => Promise<any>;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueAcceptedPlanRoutes(ctx: Ctx) {
  const { access, assertAgentIssueMutationAllowed, assertCanAssignTasks, assertIssueEnvironmentSelection, assertIssueReadAllowed, authenticatedActorResponsibleUserId, blockWatchdogParentOnCurrentChild, buildCreateIssueActivityStatusDetails, db, findCurrentSerializedWatchdogChild, getIssueReadAccessContext, heartbeat, mergeIssueBlockerIds, normalizeIssueAssigneeAgentReference, queueTaskWatchdogEvaluation, resolveWatchdogFollowUpSerializationContext, sanitizeIssueCreateAttribution, sourceTrustForActorWrite, svc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/accepted-plan-decompositions", async (req, res) => {
    const sourceIssue = await getAccessibleResource(req, res, getIssueReadAccessContext(req, req.params.id as string), "Issue not found");
    if (!sourceIssue || !(await assertIssueReadAllowed(req, res, sourceIssue))) return;
    res.json(await svc.listAcceptedPlanDecompositions(sourceIssue.id));
  });

  router.post(
    "/issues/:id/accepted-plan-decompositions",
    validateIssueMutationBody(createAcceptedPlanDecompositionSchema),
    async (req, res) => {
      const sourceIssueId = req.params.id as string;
      const sourceIssue = await getAccessibleResource(
        req,
        res,
        svc.getById(sourceIssueId),
        "Issue not found",
      );
      if (!sourceIssue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, sourceIssue)))
        return;

      const requestedChildren = [];
      for (const child of req.body.children as Array<
        (typeof req.body.children)[number]
      >) {
        const sanitizedChild = await sanitizeIssueCreateAttribution(
          db,
          req,
          res,
          sourceIssue.companyId,
          child,
          {
            surface: "issues.accepted_plan_decomposition",
            entityId: sourceIssue.id,
          },
        );
        if (!sanitizedChild) return;
        const normalizedAssigneeAgentId =
          await normalizeIssueAssigneeAgentReference(
            sourceIssue.companyId,
            sanitizedChild.assigneeAgentId as string | null | undefined,
            { actorType: req.actor.type },
          );
        const childBody = {
          ...sanitizedChild,
          ...(normalizedAssigneeAgentId !== undefined
            ? { assigneeAgentId: normalizedAssigneeAgentId }
            : {}),
        };
        assertActorMayWriteIssueScope(req, childBody.scope);
        requestedChildren.push(childBody);
        assertNoAgentHostWorkspaceCommandMutation(
          req,
          collectIssueWorkspaceCommandPaths(childBody),
        );
        if (childBody.assigneeAgentId || childBody.assigneeUserId) {
          await assertCanAssignTasks(req, sourceIssue.companyId, {
            projectId: childBody.projectId ?? sourceIssue.projectId ?? null,
            parentIssueId: sourceIssue.id,
            assigneeAgentId: childBody.assigneeAgentId ?? null,
            assigneeUserId: childBody.assigneeUserId ?? null,
          });
        }
        await assertIssueEnvironmentSelection(
          sourceIssue.companyId,
          childBody.executionWorkspaceSettings?.environmentId,
        );
      }

      const actor = getActorInfo(req);
      const normalizedChildren = [];
      for (const child of requestedChildren) {
        const executionPolicy = applyActorMonitorScheduledBy(
          normalizeIssueExecutionPolicy(child.executionPolicy),
          actor.actorType,
        );
        await assertCanManageIssueMonitor(
          access,
          req,
          sourceIssue.companyId,
          child.assigneeAgentId ?? null,
          Boolean(executionPolicy?.monitor),
        );
        const childIssueId = randomUUID();
        const sourceTrust = await sourceTrustForActorWrite(
          {
            id: childIssueId,
            companyId: sourceIssue.companyId,
            projectId: child.projectId ?? sourceIssue.projectId ?? null,
            executionPolicy,
          },
          actor,
        );
        normalizedChildren.push({
          ...child,
          ...(Boolean(child.projectId) ? { projectIdExplicit: true } : {}),
          workspaceSelectionActor: req.actor,
          id: childIssueId,
          executionPolicy,
          ...(sourceTrust ? { sourceTrust } : {}),
          createdByAgentId: actor.agentId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
          actorRunId: actor.runId,
          actorResponsibleUserId: authenticatedActorResponsibleUserId(req),
          trustExplicitResponsibleUserId: actor.actorType === "user",
          actorAgentId: actor.agentId,
          actorUserId: actor.actorType === "user" ? actor.actorId : null,
        });
      }
      const serializationContext =
        await resolveWatchdogFollowUpSerializationContext(req, sourceIssue);
      const existingSerializedChild = serializationContext
        ? await findCurrentSerializedWatchdogChild(sourceIssue)
        : null;
      const serializedBlockedChildIds = new Set<string>();
      if (serializationContext) {
        for (let index = 0; index < normalizedChildren.length; index += 1) {
          const blockerIssueId: string | null =
            index === 0
              ? (existingSerializedChild?.id ?? null)
              : (normalizedChildren[index - 1]?.id ?? null);
          if (!blockerIssueId) continue;
          normalizedChildren[index] = {
            ...normalizedChildren[index],
            status: "blocked",
            blockedByIssueIds: mergeIssueBlockerIds(
              normalizedChildren[index].blockedByIssueIds,
              blockerIssueId,
            ),
          };
          serializedBlockedChildIds.add(normalizedChildren[index].id);
        }
      }

      const result = await svc.decomposeAcceptedPlan(sourceIssue.id, {
        acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
        children: normalizedChildren,
        actorAgentId: actor.agentId,
        actorUserId: actor.actorType === "user" ? actor.actorId : null,
        actorRunId: actor.runId ?? null,
      });

      await logActivity(db, {
        companyId: sourceIssue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.accepted_plan_decomposition_updated",
        entityType: "issue",
        entityId: sourceIssue.id,
        details: {
          identifier: sourceIssue.identifier,
          acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
          decompositionId: result.decomposition.id,
          status: result.decomposition.status,
          requestedChildCount: req.body.children.length,
          childIssueIds: result.childIssueIds,
          newlyCreatedChildIssueIds: result.newlyCreatedIssues.map(
            (issue) => issue.id,
          ),
          ...(serializationContext
            ? {
                watchdogFollowUpsSerialized: true,
                currentSerializedChildIssueId:
                  existingSerializedChild?.id ??
                  result.newlyCreatedIssues[0]?.id ??
                  null,
                serializedBlockedChildIssueIds: [...serializedBlockedChildIds],
              }
            : {}),
        },
      });

      for (const issue of result.newlyCreatedIssues) {
        await logActivity(db, {
          companyId: sourceIssue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.child_created",
          entityType: "issue",
          entityId: issue.id,
          details: {
            parentId: sourceIssue.id,
            createdByRequest: true,
            identifier: issue.identifier,
            title: issue.title,
            inheritedExecutionWorkspaceFromIssueId: sourceIssue.id,
            acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
            ...buildCreateIssueActivityStatusDetails(issue, res),
            ...(serializationContext
              ? {
                  watchdogFollowUpsSerialized: true,
                  serializedBlocked: serializedBlockedChildIds.has(issue.id),
                }
              : {}),
          },
        });

        const executionPolicy = normalizeIssueExecutionPolicy(
          issue.executionPolicy,
        );
        if (executionPolicy?.monitor) {
          await logActivity(db, {
            companyId: sourceIssue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.monitor_scheduled",
            entityType: "issue",
            entityId: issue.id,
            details: {
              identifier: issue.identifier,
              parentId: sourceIssue.id,
              acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
              nextCheckAt: executionPolicy.monitor.nextCheckAt,
              notes: executionPolicy.monitor.notes,
              scheduledBy: executionPolicy.monitor.scheduledBy,
              serviceName: executionPolicy.monitor.serviceName ?? null,
              timeoutAt: executionPolicy.monitor.timeoutAt ?? null,
              maxAttempts: executionPolicy.monitor.maxAttempts ?? null,
              recoveryPolicy: executionPolicy.monitor.recoveryPolicy ?? null,
            },
          });
        }

        await retainBacklogHumanAssignment(db, issue, actor);
        if (!serializedBlockedChildIds.has(issue.id)) {
          void queueIssueAssignmentWakeup({
            heartbeat,
            issue,
            reason: "issue_assigned",
            mutation: "accepted_plan_decomposition",
            contextSource: "issue.accepted_plan_decomposition",
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
          });
        }
        await queueTaskWatchdogEvaluation(issue, actor.runId);
      }
      await blockWatchdogParentOnCurrentChild({
        actor,
        watchdogParentIssueId: serializationContext?.watchdogParentIssueId,
        currentChildIssueId:
          existingSerializedChild?.id ?? result.newlyCreatedIssues[0]?.id,
      });

      res.json({
        decomposition: result.decomposition,
        childIssueIds: result.childIssueIds,
        newlyCreatedChildIssueIds: result.newlyCreatedIssues.map(
          (issue) => issue.id,
        ),
      });
    },
  );
}
