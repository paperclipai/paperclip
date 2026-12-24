import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { applyActorMonitorScheduledBy, assertCanManageIssueMonitor } from "../services/issue-monitors.js";
import { childCreatedByRequest } from "../services/issue-creation-source.js";
import { randomUUID } from "node:crypto";
import { assertLowTrustTaskCreationAllowed } from "../services/low-trust-privacy.js";
import { createChildIssueSchema } from "@paperclipai/shared";
import { validateIssueMutationBody } from "../middleware/validate.js";
import { logActivity, publishActivity } from "../services/index.js";
import { resolveStructuredIssueCreateFields } from "../services/issue-structured-fields.js";
import { resolveTaskWatchdogMutationScope } from "../services/task-watchdog-scope.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import { assertNoAgentHostWorkspaceCommandMutation, collectIssueWorkspaceCommandPaths } from "./workspace-command-authz.js";
import { retainBacklogHumanAssignment } from "../services/human-directed-work.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { type IssueParentDepthPolicy } from "../services/issue-hierarchy.js";
import { assertActorMayWriteIssueScope } from "./issue-list-cache.js";
import type { accessService } from "../services/index.js";
import type { externalObjectService } from "../services/external-objects.js";
import type { heartbeatService } from "../services/index.js";
import type { createIssueCoreReadHelpers } from "./issue-core-read-helpers.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  access: ReturnType<typeof accessService>;
  applyCreateIssueStatusDefault: (...args: any[]) => any;
  assertCanAssignTasks: (...args: any[]) => Promise<any>;
  assertCanReuseCreatedIssue: (...args: any[]) => Promise<any>;
  assertIssueEnvironmentSelection: (...args: any[]) => Promise<any>;
  assertIssueWriteInfluenceAllowed: (...args: any[]) => Promise<any>;
  assertNoAgentDelegationCycle: (...args: any[]) => Promise<any>;
  assertTaskBridgeCreateAllowed: (...args: any[]) => Promise<any>;
  assertTaskWatchdogCreateIssueAllowed: (...args: any[]) => Promise<any>;
  authenticatedActorResponsibleUserId: (...args: any[]) => any;
  blockWatchdogParentOnCurrentChild: (...args: any[]) => Promise<any>;
  buildCreateIssueActivityStatusDetails: (...args: any[]) => any;
  db: Db;
  externalObjectsSvc: ReturnType<typeof externalObjectService>;
  findCurrentSerializedWatchdogChild: (...args: any[]) => Promise<any>;
  heartbeat: ReturnType<typeof heartbeatService>;
  isTaskBridgeKeyActor: (...args: any[]) => any;
  mergeIssueBlockerIds: (...args: any[]) => any;
  normalizeIssueAssigneeAgentReference: (...args: any[]) => Promise<any>;
  queueTaskWatchdogEvaluation: (...args: any[]) => Promise<any>;
  resolveCreateAssignmentProjectId: (...args: any[]) => Promise<any>;
  resolveCreatedIssueExecutionPolicy: (...args: any[]) => Promise<any>;
  resolveRouteParentPlacement: (...args: any[]) => Promise<any>;
  resolveVisibleChannelPathForIssue: ReturnType<typeof createIssueCoreReadHelpers>["resolveVisibleChannelPathForIssue"];
  resolveWatchdogFollowUpSerializationContext: (...args: any[]) => Promise<any>;
  router: Router;
  sanitizeIssueCreateAttribution: (...args: any[]) => Promise<any>;
  sourceTrustForActorWrite: (...args: any[]) => Promise<any>;
  stripIssueClaimTokenHash: ReturnType<typeof createIssueCoreReadHelpers>["stripIssueClaimTokenHash"];
  svc: ReturnType<typeof issueService>;
  taskBridgeOriginForActor: (...args: any[]) => any;
} & Record<string, any>;

export function registerIssueChildCreateRoutes(ctx: Ctx) {
  const { access, applyCreateIssueStatusDefault, assertCanAssignTasks, assertCanReuseCreatedIssue, assertIssueEnvironmentSelection, assertIssueWriteInfluenceAllowed, assertNoAgentDelegationCycle, assertTaskBridgeCreateAllowed, assertTaskWatchdogCreateIssueAllowed, authenticatedActorResponsibleUserId, blockWatchdogParentOnCurrentChild, buildCreateIssueActivityStatusDetails, db, externalObjectsSvc, findCurrentSerializedWatchdogChild, heartbeat, isTaskBridgeKeyActor, mergeIssueBlockerIds, normalizeIssueAssigneeAgentReference, queueTaskWatchdogEvaluation, resolveCreateAssignmentProjectId, resolveCreatedIssueExecutionPolicy, resolveRouteParentPlacement, resolveVisibleChannelPathForIssue, resolveWatchdogFollowUpSerializationContext, sanitizeIssueCreateAttribution, sourceTrustForActorWrite, stripIssueClaimTokenHash, svc, taskBridgeOriginForActor } = ctx;
  const router = ctx.router;
  router.post(
    "/issues/:id/children",
    applyCreateIssueStatusDefault,
    validateIssueMutationBody(createChildIssueSchema),
    async (req, res) => {
      const parentId = req.params.id as string;
      const parent = await getAccessibleResource(
        req,
        res,
        svc.getById(parentId),
        "Parent issue not found",
      );
      if (!parent) return;
      if (
        !isTaskBridgeKeyActor(req) &&
        !(await assertIssueWriteInfluenceAllowed(req, res, parent))
      )
        return;
      if (
        !(await assertTaskWatchdogCreateIssueAllowed(
          req,
          res,
          parent.companyId,
          parent,
        ))
      )
        return;
      assertNoAgentHostWorkspaceCommandMutation(
        req,
        collectIssueWorkspaceCommandPaths(req.body),
      );
      const sanitizedBody = await sanitizeIssueCreateAttribution(
        db,
        req,
        res,
        parent.companyId,
        req.body,
        {
          surface: "issues.children.create",
          entityId: parent.id,
        },
      );
      if (!sanitizedBody) return;
      const normalizedAssigneeAgentId =
        await normalizeIssueAssigneeAgentReference(
          parent.companyId,
          sanitizedBody.assigneeAgentId as string | null | undefined,
          { actorType: req.actor.type },
        );
      await assertNoAgentDelegationCycle({
        actorType: req.actor.type,
        actorAgentId: req.actor.agentId,
        parentIssueId: parent.id,
        assigneeAgentId: normalizedAssigneeAgentId ?? null,
      });
      const { channel: rawChildChannel, ...rawChildBody } = sanitizedBody;
      const createBody = {
        ...rawChildBody,
        ...(normalizedAssigneeAgentId !== undefined
          ? { assigneeAgentId: normalizedAssigneeAgentId }
          : {}),
      };
      assertActorMayWriteIssueScope(req, createBody.scope);
      const {
        channelPublications: childChannelPublications,
        patch: structuredChildPatch,
      } = await resolveStructuredIssueCreateFields(db, req, parent.companyId, {
        rawChannel: rawChildChannel,
        kvLabels: createBody.kvLabels,
        resultSchemaRef: createBody.resultSchemaRef,
        schemaBlocks: createBody.schemaBlocks,
        description: createBody.description,
      });
      // Board users nest freely, and watchdog follow-ups are located by parent.
      // Other agents build at most parent → child trees: a child of a child is
      // placed beside it instead (never rejected).
      const childSerializationContext =
        await resolveWatchdogFollowUpSerializationContext(req, parent);
      const childParentDepthPolicy: IssueParentDepthPolicy =
        req.actor.type === "board" ||
        childSerializationContext ||
        (await resolveTaskWatchdogMutationScope(db, req.actor)).kind === "watchdog"
          ? "allow_nested"
          : "flatten";
      const childPlacement = await resolveRouteParentPlacement(
        parent.companyId, parent.id, childParentDepthPolicy,
      );
      if (
        req.actor.type === "agent" &&
        childPlacement.effectiveParentId &&
        childPlacement.effectiveParentId !== parent.id
      ) {
        const placedParent = await svc.getById(childPlacement.effectiveParentId);
        if (
          !placedParent ||
          (!isTaskBridgeKeyActor(req) &&
            !(await assertIssueWriteInfluenceAllowed(req, res, placedParent)))
        ) {
          if (!res.headersSent) res.status(404).json({ error: "Parent issue not found" });
          return;
        }
      }
      const childAssignmentScope = {
        projectId: await resolveCreateAssignmentProjectId({ ...createBody, companyId: parent.companyId, parentId: parent.id }),
        parentIssueId: childPlacement.effectiveParentId,
        assigneeAgentId: createBody.assigneeAgentId ?? null,
        assigneeUserId: createBody.assigneeUserId ?? null,
      };
      await assertTaskBridgeCreateAllowed(
        req,
        parent.companyId,
        childAssignmentScope,
      );
      if (
        req.actor.type === "agent" ||
        sanitizedBody.assigneeAgentId ||
        sanitizedBody.assigneeUserId
      ) {
        await assertCanAssignTasks(req, parent.companyId, childAssignmentScope);
      }
      await assertIssueEnvironmentSelection(
        parent.companyId,
        createBody.executionWorkspaceSettings?.environmentId,
      );

      const actor = getActorInfo(req);
      const serializationContext = childSerializationContext;
      const currentSerializedChild = serializationContext
        ? await findCurrentSerializedWatchdogChild(parent)
        : null;
      const executionPolicy = applyActorMonitorScheduledBy(
        await resolveCreatedIssueExecutionPolicy(
          req,
          parent.companyId,
          childAssignmentScope.projectId,
          createBody.executionPolicy,
        ),
        actor.actorType,
      );
      await assertCanManageIssueMonitor(
        access,
        req,
        parent.companyId,
        createBody.assigneeAgentId ?? null,
        Boolean(executionPolicy?.monitor),
      );
      const issueId = randomUUID();
      const sourceTrust = await sourceTrustForActorWrite(
        {
          id: issueId,
          companyId: parent.companyId,
          projectId: childAssignmentScope.projectId,
          executionPolicy,
        },
        actor,
      );
      const lowTrustChildCreation = await assertLowTrustTaskCreationAllowed(
        db,
        parent.companyId,
        {
          rawVisibility: res.locals.rawCreateIssueVisibility,
          assigneeAgentId: createBody.assigneeAgentId ?? null,
          parentId: childPlacement.effectiveParentId ?? parent.id,
          projectId: childAssignmentScope.projectId ?? null,
          channelId: structuredChildPatch.channelId ?? null,
          executionPolicy: createBody.executionPolicy,
        },
        req.actor,
      );
      const { issue, parentBlockerAdded } = await svc.createChild(parent.id, {
        ...createBody,
        ...structuredChildPatch,
        ...(lowTrustChildCreation ? { visibility: lowTrustChildCreation.visibility } : {}),
        ...(Boolean(createBody.projectId) ? { projectIdExplicit: true } : {}),
        parentDepthPolicy: childParentDepthPolicy,
        ...(childParentDepthPolicy === "flatten" ? { expectedParentId: childPlacement.effectiveParentId } : {}),
        workspaceSelectionActor: req.actor,
        projectId: childAssignmentScope.projectId,
        ...(taskBridgeOriginForActor(req) ?? {}),
        id: issueId,
        executionPolicy,
        ...(currentSerializedChild
          ? {
              status: "blocked",
              blockedByIssueIds: mergeIssueBlockerIds(
                createBody.blockedByIssueIds,
                currentSerializedChild.id,
              ),
            }
          : {}),
        ...(sourceTrust ? { sourceTrust } : {}),
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        actorRunId: actor.runId,
        actorResponsibleUserId: authenticatedActorResponsibleUserId(req),
        trustExplicitResponsibleUserId: actor.actorType === "user",
        actorAgentId: actor.agentId,
        actorUserId: actor.actorType === "user" ? actor.actorId : null,
        watchdogActorRunId: actor.runId,
        assertCanReuseIssue: (existing) => assertCanReuseCreatedIssue(req, existing),
      });
      for (const pub of childChannelPublications) {
        publishActivity(pub);
      }
      await externalObjectsSvc.syncIssueSafely(issue.id);

      await logActivity(db, {
        companyId: parent.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.child_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          parentId: issue.parentId,
          ...(issue.parentAdjusted
            ? { requestedParentId: parent.id, parentAdjusted: issue.parentAdjusted }
            : {}),
          createdByRequest: childCreatedByRequest(issueId, issue.id),
          identifier: issue.identifier,
          title: issue.title,
          ...buildCreateIssueActivityStatusDetails(issue, res),
          inheritedExecutionWorkspaceFromIssueId: parent.id,
          ...(Array.isArray(req.body.blockedByIssueIds)
            ? { blockedByIssueIds: req.body.blockedByIssueIds }
            : {}),
          ...(parentBlockerAdded ? { parentBlockerAdded: true } : {}),
          ...(serializationContext
            ? {
                watchdogFollowUpsSerialized: true,
                serializedBehindIssueId: currentSerializedChild?.id ?? null,
              }
            : {}),
        },
      });

      if (executionPolicy?.monitor) {
        await logActivity(db, {
          companyId: parent.companyId,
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
            parentId: parent.id,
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

      if (issue.watchdog) {
        await logActivity(db, {
          companyId: parent.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.watchdog_created",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            watchdogId: issue.watchdog.id,
            watchdogAgentId: issue.watchdog.watchdogAgentId,
            source: "issue.child_create",
            parentId: parent.id,
          },
        });
      }

      await retainBacklogHumanAssignment(db, issue, actor);
      if (!serializationContext || !currentSerializedChild) {
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue,
          reason: "issue_assigned",
          mutation: "create",
          contextSource: "issue.child_create",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }
      await blockWatchdogParentOnCurrentChild({
        actor,
        watchdogParentIssueId: serializationContext?.watchdogParentIssueId,
        currentChildIssueId: currentSerializedChild?.id ?? issue.id,
      });
      await queueTaskWatchdogEvaluation(issue, actor.runId);

      res.status(201).json({
        ...stripIssueClaimTokenHash(issue),
        channelPath: await resolveVisibleChannelPathForIssue(req, issue),
      });
    },
  );
}
