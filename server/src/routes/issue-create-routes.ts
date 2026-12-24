import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { hasPluginAvailabilitySubscription, lockSubscription, resolvePluginAvailabilityRecipient, savePluginAvailabilityNotification } from "../services/plugin-availability-subscriptions.js";
import { enqueueFastResponse } from "../services/fast-responses.js";
import { applyActorMonitorScheduledBy, assertCanManageIssueMonitor } from "../services/issue-monitors.js";
import { canActorReadHeartbeatRun } from "../services/heartbeat-run-privacy.js";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issues as issueRows } from "@paperclipai/db";
import { assertLowTrustTaskCreationAllowed } from "../services/low-trust-privacy.js";
import { createIssueSchema, TASK_WATCHDOG_PRODUCT_BUG_ORIGIN_KIND, ONBOARDING_FIRST_TASK_ORIGIN_KIND } from "@paperclipai/shared";
import { validateIssueMutationBody } from "../middleware/validate.js";
import { issueThreadInteractionService, logActivity, publishActivity } from "../services/index.js";
import { resolveStructuredIssueCreateFields } from "../services/issue-structured-fields.js";
import { resolveTaskWatchdogMutationScope } from "../services/task-watchdog-scope.js";
import { logger } from "../middleware/logger.js";
import { unprocessable } from "../errors.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { assertNoAgentHostWorkspaceCommandMutation, collectIssueWorkspaceCommandPaths } from "./workspace-command-authz.js";
import { retainBacklogHumanAssignment } from "../services/human-directed-work.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { getDefaultCloudTrialInferenceController, isCloudTrialWorkGateExecutableStatus, isCloudTrialWorkGateExemptOriginKind } from "../services/cloud-trial-inference.js";
import { renderOnboardingGreeting, ONBOARDING_GREETING_AUTHORIZATION_REASON } from "../services/onboarding-greeting.js";
import { buildOnboardingFirstTaskBrief, buildOnboardingFirstTaskOpeningQuestion } from "../services/onboarding-first-task-assets.js";
import { type IssueParentDepthPolicy } from "../services/issue-hierarchy.js";
import { isClosedIssueStatus, summarizeIssueReferenceActivityDetails, summarizeIssueRelationForActivity } from "./issue-interaction-wakes.js";
import { assertActorMayWriteIssueScope } from "./issue-list-cache.js";
import type { accessService } from "../services/index.js";
import type { agentService } from "../services/index.js";
import type { companyService } from "../services/index.js";
import type { externalObjectService } from "../services/external-objects.js";
import type { heartbeatService } from "../services/index.js";
import type { issueReferenceService } from "../services/index.js";
import type { projectService } from "../services/index.js";
import type { createIssueCoreReadHelpers } from "./issue-core-read-helpers.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  access: ReturnType<typeof accessService>;
  agentsSvc: ReturnType<typeof agentService>;
  appendWatchdogDiscoveryContext: (...args: any[]) => any;
  applyCreateIssueStatusDefault: (...args: any[]) => any;
  assertCanAssignTasks: (...args: any[]) => Promise<any>;
  assertCanReuseCreatedIssue: (...args: any[]) => Promise<any>;
  assertIssueEnvironmentSelection: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  assertIssueWriteInfluenceAllowed: (...args: any[]) => Promise<any>;
  assertNoAgentDelegationCycle: (...args: any[]) => Promise<any>;
  assertTaskBridgeCreateAllowed: (...args: any[]) => Promise<any>;
  assertTaskWatchdogCreateIssueAllowed: (...args: any[]) => Promise<any>;
  authenticatedActorResponsibleUserId: (...args: any[]) => any;
  buildCreateIssueActivityStatusDetails: (...args: any[]) => any;
  companiesSvc: ReturnType<typeof companyService>;
  db: Db;
  externalObjectsSvc: ReturnType<typeof externalObjectService>;
  hasExplicitIssueWorkspaceCreateSelection: (...args: any[]) => any;
  heartbeat: ReturnType<typeof heartbeatService>;
  isOnboardingFirstTaskConflict: (...args: any[]) => any;
  isSkillTestScopedActor: (...args: any[]) => any;
  isTaskBridgeKeyActor: (...args: any[]) => any;
  issueReferencesSvc: ReturnType<typeof issueReferenceService>;
  normalizeIssueAssigneeAgentReference: (...args: any[]) => Promise<any>;
  normalizeWatchdogDiscovery: (...args: any[]) => any;
  projectsSvc: ReturnType<typeof projectService>;
  queueTaskWatchdogEvaluation: (...args: any[]) => Promise<any>;
  redactIssueReferenceEdges: (...args: any[]) => Promise<any>;
  resolveCreateAssignmentProjectId: (...args: any[]) => Promise<any>;
  resolveCreatedIssueExecutionPolicy: (...args: any[]) => Promise<any>;
  resolveRouteParentPlacement: (...args: any[]) => Promise<any>;
  resolveRunConversationAgentId: (...args: any[]) => Promise<any>;
  resolveRunDelegationParentDefault: (...args: any[]) => Promise<any>;
  resolveRunIssueWorkspaceInheritanceSource: (...args: any[]) => Promise<any>;
  resolveTaskWatchdogProductBugFollowUp: (...args: any[]) => Promise<any>;
  resolveVisibleChannelPathForIssue: ReturnType<typeof createIssueCoreReadHelpers>["resolveVisibleChannelPathForIssue"];
  router: Router;
  sanitizeIssueCreateAttribution: (...args: any[]) => Promise<any>;
  sourceTrustForActorWrite: (...args: any[]) => Promise<any>;
  stripIssueClaimTokenHash: ReturnType<typeof createIssueCoreReadHelpers>["stripIssueClaimTokenHash"];
  svc: ReturnType<typeof issueService>;
  taskBridgeOriginForActor: (...args: any[]) => any;
} & Record<string, any>;

export function registerIssueCreateRoutes(ctx: Ctx) {
  const { access, agentsSvc, appendWatchdogDiscoveryContext, applyCreateIssueStatusDefault, assertCanAssignTasks, assertCanReuseCreatedIssue, assertIssueEnvironmentSelection, assertIssueReadAllowed, assertIssueWriteInfluenceAllowed, assertNoAgentDelegationCycle, assertTaskBridgeCreateAllowed, assertTaskWatchdogCreateIssueAllowed, authenticatedActorResponsibleUserId, buildCreateIssueActivityStatusDetails, companiesSvc, db, externalObjectsSvc, hasExplicitIssueWorkspaceCreateSelection, heartbeat, isOnboardingFirstTaskConflict, isSkillTestScopedActor, isTaskBridgeKeyActor, issueReferencesSvc, normalizeIssueAssigneeAgentReference, normalizeWatchdogDiscovery, projectsSvc, queueTaskWatchdogEvaluation, redactIssueReferenceEdges, resolveCreateAssignmentProjectId, resolveCreatedIssueExecutionPolicy, resolveRouteParentPlacement, resolveRunConversationAgentId, resolveRunDelegationParentDefault, resolveRunIssueWorkspaceInheritanceSource, resolveTaskWatchdogProductBugFollowUp, resolveVisibleChannelPathForIssue, sanitizeIssueCreateAttribution, sourceTrustForActorWrite, stripIssueClaimTokenHash, svc, taskBridgeOriginForActor } = ctx;
  const router = ctx.router;
  router.post(
    "/companies/:companyId/issues",
    applyCreateIssueStatusDefault,
    validateIssueMutationBody(createIssueSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      if (isSkillTestScopedActor(req)) {
        res.status(403).json({
          error: "Skill-test run tokens cannot create issues.",
          details: {
            scopedIssueId:
              req.actor.keyScope?.kind === "skill_test"
                ? req.actor.keyScope.issueId
                : null,
            securityPrinciples: [
              "Least Privilege",
              "Complete Mediation",
              "Fail Securely",
            ],
          },
        });
        return;
      }
      assertNoAgentHostWorkspaceCommandMutation(
        req,
        collectIssueWorkspaceCommandPaths(req.body),
      );
      const sanitizedBody = await sanitizeIssueCreateAttribution(
        db,
        req,
        res,
        companyId,
        req.body,
        {
          surface: "issues.create",
        },
      );
      if (!sanitizedBody) return;
      const {
        watchdogDiscovery: rawWatchdogDiscovery,
        onboardingFirstTask: rawOnboardingFirstTask,
        channel: rawChannel,
        pluginAvailabilityNotification,
        ...rawCreateBody
      } = sanitizedBody;
      if (pluginAvailabilityNotification && req.actor.type !== "board") {
        res.status(403).json({ error: "Only a board user can request a plugin availability email" });
        return;
      }
      const notificationRecipient = pluginAvailabilityNotification
        ? await resolvePluginAvailabilityRecipient(db, req.actor.userId) : null;
      const subscription = pluginAvailabilityNotification && notificationRecipient
        ? { pluginName: pluginAvailabilityNotification.pluginName, email: notificationRecipient } : null;
      if (rawChannel != null && rawCreateBody.scope === "chat") {
        throw unprocessable("Conversation issues cannot belong to a channel");
      }
      // The onboarding first-task marker grants privileged, server-owned behavior:
      // it stamps the onboarding origin (which suppresses the seeded description in
      // the UI) and seeds a comment authored *as the assigned agent*. Honor it only
      // when the request is genuinely the onboarding wizard creating a company's
      // very first task, verified server-side so a client marker alone cannot
      // trigger it:
      //   1. the caller is a human board/user session (the wizard never runs as an
      //      agent), and
      //   2. the company has no existing issues yet — i.e. this really is the first
      //      task. An established company creating an ordinary issue can never reach
      //      the greeting/description-suppression path, so no board caller can
      //      fabricate a statement attributed to an assigned agent on a normal task.
      // Fails closed: if it is not verifiably the first task, the flag is ignored
      // and an ordinary issue is created. The zero-count read below is only a
      // fast-path gate — overlapping requests could both observe zero — so the
      // partial unique index issues_onboarding_first_task_uq is what atomically
      // enforces at most one onboarding first task per company; the create call
      // handles losing that race by degrading to an ordinary issue.
      const onboardingFirstTaskRequested =
        rawOnboardingFirstTask === true && req.actor.type === "board";
      let isOnboardingFirstTask = onboardingFirstTaskRequested
        ? (await svc.count(companyId)) === 0
        : false;
      const watchdogDiscovery =
        normalizeWatchdogDiscovery(rawWatchdogDiscovery);
      const watchdogProductBugFollowUp =
        await resolveTaskWatchdogProductBugFollowUp(
          req,
          res,
          companyId,
          watchdogDiscovery,
        );
      if (watchdogProductBugFollowUp === false) return;
      const conversationAgentId = !rawCreateBody.assigneeAgentId && !rawCreateBody.assigneeUserId && rawChannel == null
        ? await resolveRunConversationAgentId(req, companyId) : null;
      const normalizedAssigneeAgentId =
        await normalizeIssueAssigneeAgentReference(
          companyId,
          rawCreateBody.assigneeAgentId ?? conversationAgentId ?? undefined,
          { actorType: req.actor.type },
        );
      // A delegated follow-up from an ordinary execution task keeps that task as
      // its structural parent when the agent omits `parentId`. An explicit
      // `parentId: null` is an intentional standalone task and is honored.
      const runDelegationParentId =
        !watchdogProductBugFollowUp && rawCreateBody.parentId === undefined
          ? await resolveRunDelegationParentDefault(
              req,
              companyId,
              rawCreateBody,
              normalizedAssigneeAgentId ?? null,
            )
          : null;
      const effectiveParentId = watchdogProductBugFollowUp
        ? null
        : (runDelegationParentId ?? rawCreateBody.parentId);
      // Board users nest freely. Agents build at most parent → child trees: a
      // deeper request is placed beside the requester, never rejected. The
      // service applies the same placement; authorization below checks both the
      // requested parent and the parent that is actually written.
      // Watchdog-scoped runs are authorized for the watched subtree, so their
      // tasks keep the requested parent, as on the /children route.
      const parentDepthPolicy: IssueParentDepthPolicy =
        req.actor.type === "board" ||
        (Boolean(effectiveParentId) && (await resolveTaskWatchdogMutationScope(db, req.actor)).kind === "watchdog")
          ? "allow_nested"
          : "flatten";
      const parentPlacement = await resolveRouteParentPlacement(
        companyId,
        effectiveParentId ?? null,
        parentDepthPolicy,
      );
      let createParent: Awaited<ReturnType<typeof svc.getById>> | null = null;
      if (req.actor.type === "agent" && effectiveParentId) {
        createParent = await svc.getById(effectiveParentId);
        if (!createParent || createParent.companyId !== companyId) {
          res.status(404).json({ error: "Parent issue not found" });
          return;
        }
        if (
          !isTaskBridgeKeyActor(req) &&
          !(await assertIssueWriteInfluenceAllowed(req, res, createParent))
        )
          return;
        const placedParentId = parentPlacement.effectiveParentId;
        if (placedParentId && placedParentId !== createParent.id) {
          const placedParent = await svc.getById(placedParentId);
          if (
            !placedParent ||
            (!isTaskBridgeKeyActor(req) &&
              !(await assertIssueWriteInfluenceAllowed(req, res, placedParent)))
          ) {
            if (!res.headersSent) res.status(404).json({ error: "Parent issue not found" });
            return;
          }
        }
      }
      if (
        !watchdogProductBugFollowUp &&
        !(await assertTaskWatchdogCreateIssueAllowed(
          req,
          res,
          companyId,
          createParent,
        ))
      )
        return;
      await assertNoAgentDelegationCycle({
        actorType: req.actor.type,
        actorAgentId: req.actor.agentId,
        parentIssueId:
          typeof effectiveParentId === "string" ? effectiveParentId : null,
        assigneeAgentId: normalizedAssigneeAgentId ?? null,
      });
      const actor = getActorInfo(req);
      const runWorkspaceInheritanceSourceIssueId =
        hasExplicitIssueWorkspaceCreateSelection(rawCreateBody)
          ? null
          : await resolveRunIssueWorkspaceInheritanceSource(companyId, actor);
      // When this is genuinely the onboarding first task, the server owns the task
      // description: invoke the first-task skill and ignore any client-supplied
      // description. Best-effort: a read failure must not fail issue creation.
      let onboardingFirstTaskDescription: string | null = null;
      if (isOnboardingFirstTask && !watchdogProductBugFollowUp) {
        try {
          onboardingFirstTaskDescription = await buildOnboardingFirstTaskBrief();
        } catch (err) {
          logger.warn(
            { err, companyId },
            "failed to assemble onboarding first-task brief",
          );
        }
      }
      const createBody = {
        ...rawCreateBody,
        parentId: effectiveParentId,
        parentDepthPolicy,
        ...(parentDepthPolicy === "flatten" && effectiveParentId
          ? { expectedParentId: parentPlacement.effectiveParentId }
          : {}),
        ...(normalizedAssigneeAgentId !== undefined
          ? { assigneeAgentId: normalizedAssigneeAgentId }
          : {}),
        ...(runWorkspaceInheritanceSourceIssueId
          ? {
              inheritExecutionWorkspaceFromIssueId:
                runWorkspaceInheritanceSourceIssueId,
            }
          : {}),
        ...(isOnboardingFirstTask && !watchdogProductBugFollowUp
          ? {
              originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND,
              ...(onboardingFirstTaskDescription !== null
                ? { description: onboardingFirstTaskDescription }
                : {}),
            }
          : {}),
        ...(watchdogProductBugFollowUp
          ? {
              description: appendWatchdogDiscoveryContext({
                description: rawCreateBody.description,
                discovery: watchdogProductBugFollowUp.discovery,
                sourceIssue: watchdogProductBugFollowUp.sourceIssue,
                watchdogIssue: watchdogProductBugFollowUp.watchdogIssue,
                stopFingerprint:
                  watchdogProductBugFollowUp.scope.stopFingerprint,
                runId: actor.runId,
              }),
              projectId:
                rawCreateBody.projectId ??
                watchdogProductBugFollowUp.sourceIssue.projectId,
              goalId:
                rawCreateBody.goalId ??
                watchdogProductBugFollowUp.sourceIssue.goalId,
              billingCode:
                rawCreateBody.billingCode ??
                watchdogProductBugFollowUp.sourceIssue.billingCode,
              originKind: TASK_WATCHDOG_PRODUCT_BUG_ORIGIN_KIND,
              originId: watchdogProductBugFollowUp.sourceIssue.id,
              originRunId: actor.runId,
              originFingerprint: [
                TASK_WATCHDOG_PRODUCT_BUG_ORIGIN_KIND,
                watchdogProductBugFollowUp.sourceIssue.id,
                actor.runId ?? randomUUID(),
              ].join(":"),
            }
          : {}),
      };
    if (createBody.parentId) {
      const parent = await svc.getById(createBody.parentId);
      if (!parent || parent.companyId !== companyId || !(await assertIssueReadAllowed(req, res, parent))) {
        if (!res.headersSent) res.status(404).json({ error: "Parent issue not found" });
        return;
      }
    }
    if (createBody.originRunId) {
      const [originRun] = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, createBody.originRunId), eq(heartbeatRuns.companyId, companyId)));
      if (!originRun || !(await canActorReadHeartbeatRun(db, access, req.actor, originRun))) {
        res.status(404).json({ error: "Origin run not found" });
        return;
      }
    }
    if (createBody.projectId) {
      const selectedProject = await projectsSvc.getById(createBody.projectId);
      if (!selectedProject || selectedProject.companyId !== companyId) {
        res.status(404).json({ error: "Project not found" });
        return;
      }
      const projectDecision = await access.decide({
        actor: req.actor,
        action: "project:read",
        resource: { type: "project", companyId, projectId: selectedProject.id },
      });
      if (!projectDecision.allowed) {
        res.status(404).json({ error: "Project not found" });
        return;
      }
    }
      const createAssignmentScope = {
        projectId: await resolveCreateAssignmentProjectId({ ...createBody, companyId }),
        parentIssueId: parentPlacement.effectiveParentId ?? null,
        assigneeAgentId: createBody.assigneeAgentId ?? null,
        assigneeUserId: rawCreateBody.assigneeUserId ?? null,
      };
      await assertTaskBridgeCreateAllowed(
        req,
        companyId,
        createAssignmentScope,
      );
      const lowTrustCreation = await assertLowTrustTaskCreationAllowed(
        db,
        companyId,
        {
          rawVisibility: res.locals.rawCreateIssueVisibility,
          assigneeAgentId: createBody.assigneeAgentId ?? null,
          parentId: effectiveParentId ?? null,
          projectId: createAssignmentScope.projectId ?? null,
          executionPolicy: createBody.executionPolicy,
        },
        req.actor,
      );
      if (
        req.actor.type === "agent" ||
        rawCreateBody.assigneeAgentId ||
        rawCreateBody.assigneeUserId
      ) {
        await assertCanAssignTasks(req, companyId, createAssignmentScope);
      }
      await assertIssueEnvironmentSelection(
        companyId,
        createBody.executionWorkspaceSettings?.environmentId,
      );

      const executionPolicy = applyActorMonitorScheduledBy(
        await resolveCreatedIssueExecutionPolicy(
          req,
          companyId,
          createAssignmentScope.projectId,
          createBody.executionPolicy,
        ),
        actor.actorType,
      );
      await assertCanManageIssueMonitor(
        access,
        req,
        companyId,
        createBody.assigneeAgentId ?? null,
        Boolean(executionPolicy?.monitor),
      );
      const issueId = randomUUID();
      const sourceTrust = await sourceTrustForActorWrite(
        {
          id: issueId,
          companyId,
          projectId: createAssignmentScope.projectId,
          executionPolicy,
        },
        actor,
      );
      let deduplicationReason: "idempotency_key" | "recent_open_title" | null =
        null;
      assertActorMayWriteIssueScope(req, createBody.scope);
      const {
        channelPublications: createChannelPublications,
        patch: structuredCreatePatch,
      } = await resolveStructuredIssueCreateFields(db, req, companyId, {
        rawChannel,
        kvLabels: createBody.kvLabels,
        resultSchemaRef: createBody.resultSchemaRef,
        schemaBlocks: createBody.schemaBlocks,
        description: createBody.description,
      });
      if (structuredCreatePatch.channelId) {
        await assertLowTrustTaskCreationAllowed(
          db,
          companyId,
          {
            rawVisibility: res.locals.rawCreateIssueVisibility,
            channelId: structuredCreatePatch.channelId,
          },
          req.actor,
        );
      }
      const createInput = {
        ...createBody,
        ...structuredCreatePatch,
        ...(lowTrustCreation ? { visibility: lowTrustCreation.visibility } : {}),
        ...(Boolean(rawCreateBody.projectId) ? { projectIdExplicit: true } : {}),
        workspaceSelectionActor: req.actor,
        projectId: createAssignmentScope.projectId,
        ...(taskBridgeOriginForActor(req) ?? {}),
        id: issueId,
        originRunId: createBody.originRunId ?? actor.runId,
        originIdentityContextId: req.actor.identityContextId ?? null,
        executionPolicy,
        ...(sourceTrust ? { sourceTrust } : {}),
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        actorRunId: actor.runId,
        actorResponsibleUserId: authenticatedActorResponsibleUserId(req),
        trustExplicitResponsibleUserId: actor.actorType === "user",
        watchdogActorRunId: actor.runId,
        assertCanReuseIssue: (existing: typeof issueRows.$inferSelect) => assertCanReuseCreatedIssue(req, existing),
        onDeduplicated: (reason: "idempotency_key" | "recent_open_title") => {
          deduplicationReason = reason;
        },
      };
      const createAcceptedIssue = (data: typeof createInput) => {
        if (!subscription && (actor.actorType !== "user" || isOnboardingFirstTask || !data.assigneeAgentId || ["backlog", "done", "cancelled"].includes(data.status ?? ""))) {
          return svc.create(companyId, data);
        }
        return db.transaction(async tx => {
          // Wait for any in-flight delivery before taking the company issue counter lock.
          const group = subscription
            ? await lockSubscription(tx, companyId, subscription.email, subscription.pluginName)
            : undefined;
          const created = await svc.create(companyId, data, tx);
          if (!deduplicationReason && subscription && group) {
            await savePluginAvailabilityNotification(tx, group, companyId, created.id, subscription.email, subscription.pluginName);
          }
          if (!deduplicationReason && !isOnboardingFirstTask && actor.actorType === "user" && created.assigneeAgentId && !["backlog", "done", "cancelled"].includes(created.status)) {
            await enqueueFastResponse(tx as unknown as Db, { companyId, issueId: created.id, agentId: created.assigneeAgentId,
              responsibleUserId: actor.actorId, sourceKey: `issue:${created.id}`, acceptedAt: new Date(created.createdAt) });
          }
          return created;
        });
      };
      let issue: Awaited<ReturnType<typeof svc.create>>;
      try {
        issue = await createAcceptedIssue(createInput);
      } catch (error) {
        // Concurrent onboarding creates can both pass the zero-count fast path;
        // the issues_onboarding_first_task_uq index rejects the loser here. Fail
        // closed: drop the privileged origin (and with it the agent-attributed
        // greeting) and create an ordinary issue instead.
        if (!(isOnboardingFirstTask && isOnboardingFirstTaskConflict(error)))
          throw error;
        isOnboardingFirstTask = false;
        const { originKind: _onboardingOriginKind, ...ordinaryCreateInput } =
          createInput;
        issue = await createAcceptedIssue(ordinaryCreateInput);
      }
      for (const pub of createChannelPublications) {
        publishActivity(pub);
      }
      let pluginAvailabilitySubscription: "subscribed" | "unavailable" | undefined;
      if (pluginAvailabilityNotification) {
        // A replay reports the original outcome without adding or changing consent.
        const subscribed = deduplicationReason
          ? issue.createdByUserId === actor.actorId && await hasPluginAvailabilitySubscription(db, companyId, issue.id)
          : Boolean(subscription);
        pluginAvailabilitySubscription = subscribed ? "subscribed" : "unavailable";
      }
      if (deduplicationReason) {
      const referenceSummary = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const visibleReferenceSummary = await redactIssueReferenceEdges(req, companyId, referenceSummary);
        res.status(200).json({
          ...stripIssueClaimTokenHash(issue),
          channelPath: await resolveVisibleChannelPathForIssue(req, issue),
          deduplicated: true,
          deduplicationReason,
          pluginAvailabilitySubscription,
        relatedWork: visibleReferenceSummary,
        referencedIssueIdentifiers: visibleReferenceSummary.outbound.map((item: any) => item.issue.identifier ?? item.issue.id),
        });
        return;
      }

      const canStartCreateWakeConcurrently =
        actor.actorType === "user" &&
        !isOnboardingFirstTask &&
        !isClosedIssueStatus(issue.status) &&
        Boolean(issue.assigneeAgentId);
      const runCreatePostCommitFanout = async () => {
        await retainBacklogHumanAssignment(db, issue, actor);
        const [referenceSummary] = await Promise.all([
          issueReferencesSvc
            .syncIssue(issue.id)
            .then(() => issueReferencesSvc.listIssueReferenceSummary(issue.id)),
          externalObjectsSvc.syncIssueSafely(issue.id),
        ]);
        const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
          issueReferencesSvc.emptySummary(),
          referenceSummary,
        );
        await Promise.all([
          logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.created",
            entityType: "issue",
            entityId: issue.id,
            details: {
              title: issue.title,
              identifier: issue.identifier,
              ...(runDelegationParentId && issue.parentId === runDelegationParentId
                ? { parentId: issue.parentId, parentDefaultedFromRunIssue: true }
                : {}),
              ...(issue.parentAdjusted
                ? {
                    parentId: issue.parentId,
                    parentAdjusted: issue.parentAdjusted,
                    ...(runDelegationParentId ? { parentDefaultedFromRunIssue: true } : {}),
                  }
                : {}),
              ...(watchdogProductBugFollowUp
                ? {
                    watchdogDiscovery: {
                      kind: watchdogProductBugFollowUp.discovery.kind,
                      sourceIssueId: watchdogProductBugFollowUp.sourceIssue.id,
                      sourceIssueIdentifier:
                        watchdogProductBugFollowUp.sourceIssue.identifier,
                      watchdogIssueId:
                        watchdogProductBugFollowUp.watchdogIssue?.id ?? null,
                      watchdogIssueIdentifier:
                        watchdogProductBugFollowUp.watchdogIssue?.identifier ??
                        null,
                      stopFingerprint:
                        watchdogProductBugFollowUp.scope.stopFingerprint,
                    },
                  }
                : {}),
              ...buildCreateIssueActivityStatusDetails(issue, res),
              ...(Array.isArray(req.body.blockedByIssueIds)
                ? { blockedByIssueIds: req.body.blockedByIssueIds }
                : {}),
              ...summarizeIssueReferenceActivityDetails({
                addedReferencedIssues: referenceDiff.addedReferencedIssues.map(
                  summarizeIssueRelationForActivity,
                ),
                removedReferencedIssues: referenceDiff.removedReferencedIssues.map(
                  summarizeIssueRelationForActivity,
                ),
                currentReferencedIssues: referenceDiff.currentReferencedIssues.map(
                  summarizeIssueRelationForActivity,
                ),
              }),
            },
          }),
          executionPolicy?.monitor
            ? logActivity(db, {
                companyId,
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
                  nextCheckAt: executionPolicy.monitor.nextCheckAt,
                  notes: executionPolicy.monitor.notes,
                  scheduledBy: executionPolicy.monitor.scheduledBy,
                  serviceName: executionPolicy.monitor.serviceName ?? null,
                  timeoutAt: executionPolicy.monitor.timeoutAt ?? null,
                  maxAttempts: executionPolicy.monitor.maxAttempts ?? null,
                  recoveryPolicy: executionPolicy.monitor.recoveryPolicy ?? null,
                },
              })
            : Promise.resolve(),
          issue.watchdog
            ? logActivity(db, {
                companyId,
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
                  source: "issue.create",
                },
              })
            : Promise.resolve(),
        ]);
        return referenceSummary;
      };
      const createPostCommitPromise = canStartCreateWakeConcurrently
        ? runCreatePostCommitFanout()
        : null;
      createPostCommitPromise?.catch(() => {});
      const referenceSummaryBeforeWake = createPostCommitPromise
        ? null
        : await runCreatePostCommitFanout();

      if (isOnboardingFirstTask && issue.assigneeAgentId) {
        try {
          const [company, assigneeAgent] = await Promise.all([
            companiesSvc.getById(companyId),
            agentsSvc.getById(issue.assigneeAgentId),
          ]);
          const greetingBody = await renderOnboardingGreeting({
            agentName: assigneeAgent?.name ?? null,
            organizationName: company?.name ?? null,
          });
          await svc.addComment(
            issue.id,
            greetingBody,
            { agentId: issue.assigneeAgentId },
            {
              authorType: "agent",
              authorizationReason: ONBOARDING_GREETING_AUTHORIZATION_REASON,
            },
          );
        } catch (err) {
          logger.warn(
            { err, issueId: issue.id, companyId },
            "failed to seed onboarding first-task greeting",
          );
        }

        try {
          await issueThreadInteractionService(db).create(
            issue,
            {
              kind: "ask_user_questions",
              idempotencyKey: `onboarding-first-task:${issue.id}:opening-question`,
              continuationPolicy: "wake_assignee",
              payload: await buildOnboardingFirstTaskOpeningQuestion(),
            },
            { agentId: issue.assigneeAgentId },
          );
        } catch (err) {
          logger.warn(
            { err, issueId: issue.id, companyId },
            "failed to seed onboarding first-task opening question",
          );
        }
      }

      let cloudTrialWorkHeld = false;
      try {
        cloudTrialWorkHeld =
          !isOnboardingFirstTask &&
          !issue.conversationAgentId &&
          isCloudTrialWorkGateExecutableStatus(issue.status) &&
          !isCloudTrialWorkGateExemptOriginKind(issue.originKind)
            ? (
                await getDefaultCloudTrialInferenceController().holdIssueForWorkGate(db, companyId, {
                  id: issue.id,
                  identifier: issue.identifier ?? null,
                  title: issue.title,
                  assigneeAgentId: issue.assigneeAgentId ?? null,
                })
              ).held
            : false;
      } catch (err) {
        if (createPostCommitPromise) await createPostCommitPromise.catch(() => {});
        throw err;
      }

      if (!isOnboardingFirstTask && !isClosedIssueStatus(issue.status) && !cloudTrialWorkHeld) {
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue,
          reason: "issue_assigned",
          mutation: "create",
          contextSource: "issue.create",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }
      const [referenceSummary] = await Promise.all([
        createPostCommitPromise ?? Promise.resolve(referenceSummaryBeforeWake!),
        queueTaskWatchdogEvaluation(issue, actor.runId),
      ]);

    const visibleReferenceSummary = await redactIssueReferenceEdges(req, companyId, referenceSummary);
      res.status(201).json({
        ...stripIssueClaimTokenHash(issue),
        pluginAvailabilitySubscription,
        channelPath: await resolveVisibleChannelPathForIssue(req, issue),
      relatedWork: visibleReferenceSummary,
      referencedIssueIdentifiers: visibleReferenceSummary.outbound.map((item: any) => item.issue.identifier ?? item.issue.id),
      });
    },
  );
}
