import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../services/delivery-work-notifications.js";
import { notifyNativeRecoveryNotices } from "../services/native-recovery-notice-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "../services/unsafe-workspace-export-notifications.js";
import { parseObject } from "../adapters/utils.js";
import { prepareRestrictedWorkspaceRetry } from "../services/restricted-workspace-retry.js";
import { hasRequiredWorkspaceRecovery } from "../services/workspace-restore-recovery-state.js";
import { activeIssueInteractionCondition } from "../services/issue-question-context.js";
import { isNativeWorkspaceExportRepairCause } from "@paperclipai/shared";
import { NATIVE_CONTROLLER_HOST_UNVERIFIED } from "../services/native-runtime/native-controller-host-recovery.js";
import { OWNER_UNPROVABLE_CAUSE } from "../services/recovery/owner-gone-attestation.js";
import { issueRecoveryActionReadModel } from "../services/issue-recovery-actions.js";
import { requiresExecutionReconciliation } from "@paperclipai/shared";
import { validateExecutionReconciliation, markExecutionReconciliation } from "../services/execution-recovery-resolution.js";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { chatConversations, chatEndpoints, heartbeatRuns, issueExecutionDecisions, issueRelations, issueRecoveryActions, issueThreadInteractions, issues as issueRows } from "@paperclipai/db";
import { resolveIssueRecoveryActionSchema, isUuidLike } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { type ActivityPublication, logActivity, publishActivity } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";
import { executionWorkspaceService as executionWorkspaceServiceDirect } from "../services/execution-workspaces.js";
import { type IssuePostCommitAction } from "../services/issues.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { buildExecutionWorkspaceAdapterConfig, parseProjectExecutionWorkspacePolicy, parseIssueExecutionWorkspaceSettings } from "../services/execution-workspace-policy.js";
import { assertIssueReviewVerdictActorAllowed } from "../services/issue-review-policy.js";
import type { accessService } from "../services/index.js";
import type { agentService } from "../services/index.js";
import type { projectService } from "../services/index.js";
import type { issueRecoveryActionService } from "../services/index.js";
import type { routineService } from "../services/index.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  access: ReturnType<typeof accessService>;
  agentsSvc: ReturnType<typeof agentService>;
  assertAgentStatusChangeKeepsLiveRunBound: (...args: any[]) => Promise<any>;
  assertCrossIssueInfluenceWithinRunCap: (...args: any[]) => Promise<any>;
  assertInReviewReviewPath: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  assertLowTrustControlPlaneDenied: (...args: any[]) => Promise<any>;
  assertNativeRunKeepsOwnExecutionLock: (...args: any[]) => Promise<any>;
  assertSafeRecoveryHandBackGates: (...args: any[]) => Promise<any>;
  db: Db;
  decideIssueAccess: (...args: any[]) => Promise<any>;
  denyIssueWrite: (...args: any[]) => Promise<any>;
  enqueueRecoveryActionWakeup: any;
  flushIssuePostCommitActions: (...args: any[]) => Promise<any>;
  issueWriteDenialCodeForDecision: (...args: any[]) => any;
  opts: any;
  projectsSvc: ReturnType<typeof projectService>;
  recoveryActionsSvc: ReturnType<typeof issueRecoveryActionService>;
  requireAgentRunId: (...args: any[]) => any;
  requireRecoveryActionAuthority: (...args: any[]) => Promise<any>;
  requireRecoverySourceMutationAuthority: (...args: any[]) => Promise<any>;
  router: Router;
  routinesSvc: ReturnType<typeof routineService>;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueRecoveryResolveRoutes(ctx: Ctx) {
  const { access, agentsSvc, assertAgentStatusChangeKeepsLiveRunBound, assertCrossIssueInfluenceWithinRunCap, assertInReviewReviewPath, assertIssueReadAllowed, assertLowTrustControlPlaneDenied, assertNativeRunKeepsOwnExecutionLock, assertSafeRecoveryHandBackGates, db, decideIssueAccess, denyIssueWrite, enqueueRecoveryActionWakeup, flushIssuePostCommitActions, issueWriteDenialCodeForDecision, opts, projectsSvc, recoveryActionsSvc, requireAgentRunId, requireRecoveryActionAuthority, requireRecoverySourceMutationAuthority, routinesSvc, svc } = ctx;
  const router = ctx.router;
  router.post(
    "/issues/:id/recovery-actions/resolve",
    validate(resolveIssueRecoveryActionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const existing = await getAccessibleResource(
        req,
        res,
        svc.getById(id),
        "Issue not found",
      );
      if (!existing) return;
      if (!(await assertIssueReadAllowed(req, res, existing))) return;
      if (
        await assertLowTrustControlPlaneDenied(
          req,
          res,
          existing.companyId,
          existing,
        )
      )
        return;
      if (req.actor.type === "agent") {
        const boundaryDecision = await decideIssueAccess(
          req,
          existing,
          "issue:mutate",
        );
        if (!boundaryDecision.allowed) {
          await denyIssueWrite(
            req,
            res,
            existing,
            issueWriteDenialCodeForDecision(boundaryDecision),
          );
          return;
        }
        if (!requireAgentRunId(req, res)) return;
        if (
          !(await assertCrossIssueInfluenceWithinRunCap(
            req,
            res,
            existing,
            "update",
          ))
        )
          return;
      }

      const {
        actionId,
        outcome,
        sourceIssueStatus,
        resolutionNote,
        executionReconciliation,
        workspaceBaseRef,
      } = req.body;
      if (outcome === "false_positive" || outcome === "cancelled") {
        assertBoard(req);
      }

      if (workspaceBaseRef) {
        assertBoard(req);
        const decision = await access.decide({ actor: req.actor, action: "runtime:manage", resource: { type: "company", companyId: existing.companyId } });
        if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      }
      if (executionReconciliation?.controllerStopped !== undefined || executionReconciliation?.controllerAuthorityDigest !== undefined) {
        assertBoard(req);
        const permission = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop",
          resource: { type: "company", companyId: existing.companyId } });
        if (!permission.allowed) throw forbidden(permission.explanation, authorizationDeniedDetails(permission));
      }
      const actor = getActorInfo(req);
      const actionStatus = outcome === "cancelled" ? "cancelled" : "resolved";
      const postCommitActivityPublications: ActivityPublication[] = [];
      const postCommitIssueActions: IssuePostCommitAction[] = [];
      const result = await db.transaction(async (tx) => {
        const lockedIssue = await tx
          .select()
          .from(issueRows)
          .where(
            and(
              eq(issueRows.companyId, existing.companyId),
              eq(issueRows.id, existing.id),
            ),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!lockedIssue) throw notFound("Issue not found");

        // Retained files are a source-scoped obligation, independent of the
        // current task owner/generation and any newer active recovery incident.
        // Repair records evidence only: it must not reopen or replay old work.
        const [workspaceRepairAction] = await tx.select().from(issueRecoveryActions).where(and(
          eq(issueRecoveryActions.companyId, lockedIssue.companyId),
          eq(issueRecoveryActions.sourceIssueId, lockedIssue.id),
          actionId ? eq(issueRecoveryActions.id, actionId) : inArray(issueRecoveryActions.status, ["active", "escalated"]),
        )).limit(1).for("update");
        if (workspaceRepairAction && hasRequiredWorkspaceRecovery(workspaceRepairAction.evidence)) {
          assertBoard(req);
          await requireRecoveryActionAuthority(req, lockedIssue, issueRecoveryActionReadModel(workspaceRepairAction),
            { source: "recovery_action_resolution" });
          if (outcome !== "restored" || sourceIssueStatus !== lockedIssue.status) {
            throw conflict("Record workspace repair without changing the current task status or requesting a retry.");
          }
          await validateExecutionReconciliation({ db: tx as unknown as Db, telemetryDb: db,
            companyId: lockedIssue.companyId, issueId: lockedIssue.id, agentId: lockedIssue.assigneeAgentId,
            sourceRunId: workspaceRepairAction.evidence.runId, decision: executionReconciliation,
            workspaceRepairOnly: true,
          });
          if (workspaceRepairAction.evidence.executionReconciliation) {
            return { issue: lockedIssue, recoveryAction: workspaceRepairAction, replayed: true, workspaceRepairOnly: true };
          }
          await markExecutionReconciliation(tx as unknown as Db, workspaceRepairAction,
            executionReconciliation!, actor.actorId, undefined, { workspaceRepairOnly: true });
          await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: lockedIssue.companyId, issueId: lockedIssue.id });
          if (lockedIssue.monitorNextCheckAt) {
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
          }
          const [recoveryAction] = await tx.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored",
            resolutionNote: resolutionNote ?? null, resolvedAt: new Date(), updatedAt: new Date(),
          }).where(eq(issueRecoveryActions.id, workspaceRepairAction.id)).returning();
          return { issue: lockedIssue, recoveryAction, chatRetry: null, workspaceRepairOnly: true };
        }

        let activeRecoveryAction = await recoveryActionsSvc.getActiveForIssue(
          lockedIssue.companyId,
          lockedIssue.id,
          tx,
        );
        if (
          actionId &&
          (!activeRecoveryAction || activeRecoveryAction.id !== actionId)
        ) {
          const [settled] = await tx
            .select()
            .from(issueRecoveryActions)
            .where(
              and(
                eq(issueRecoveryActions.id, actionId),
                eq(issueRecoveryActions.companyId, lockedIssue.companyId),
                eq(issueRecoveryActions.sourceIssueId, lockedIssue.id),
                inArray(issueRecoveryActions.status, ["resolved", "cancelled"]),
              ),
            );
          if (settled) {
            await requireRecoveryActionAuthority(
              req,
              lockedIssue,
              issueRecoveryActionReadModel(settled),
              { source: "recovery_action_resolution" },
            );
            const automatic = settled.evidence.automaticRecovery as
              { replay?: string } | undefined;
            if (automatic?.replay === "blocked" && executionReconciliation) {
              // An automatic no-replay disposition is final until new evidence
              // arrives. Keep the supported evidence API usable without a dialog.
              assertBoard(req);
              if (
                activeRecoveryAction ||
                sourceIssueStatus !== "todo" ||
                outcome !== "restored"
              ) {
                throw conflict(
                  "Verified outcomes must restore this source recovery without replacing another active recovery action.",
                );
              }
              await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: lockedIssue.companyId, issueId: lockedIssue.id });
              await notifyNativeRecoveryNotices(tx, { companyId: lockedIssue.companyId, issueId: lockedIssue.id });
              const [reopened] = await tx
                .update(issueRecoveryActions)
                .set({ status: "active", outcome: null, resolvedAt: null })
                .where(eq(issueRecoveryActions.id, settled.id))
                .returning();
              activeRecoveryAction = issueRecoveryActionReadModel(reopened!);
            } else {
              return {
                issue: lockedIssue,
                recoveryAction: settled,
                replayed: true,
              };
            }
          }
        }
        if (
          !activeRecoveryAction ||
          (actionId && activeRecoveryAction.id !== actionId)
        ) {
          throw notFound("Active recovery action not found");
        }
        await requireRecoveryActionAuthority(
          req,
          lockedIssue,
          activeRecoveryAction,
          { source: "recovery_action_resolution" },
        );

        if (activeRecoveryAction.kind === "active_run_watchdog" && activeRecoveryAction.ownerType === "board"
          && activeRecoveryAction.cause === "native_restart_recovery_blocked"
          && activeRecoveryAction.evidence.reason === "controller_process_space_unverified"
          && (!executionReconciliation?.controllerStopped || !executionReconciliation.controllerAuthorityDigest))
          throw conflict("Confirm the original controller and provider stopped and review their action outcomes before resolving this hold.");
        const workspaceRetry = outcome === "restored" && sourceIssueStatus === "todo"
          ? await prepareRestrictedWorkspaceRetry(tx as unknown as Db, lockedIssue, activeRecoveryAction)
          : null;
        if (workspaceRetry) assertBoard(req);
        let repairedWorkspaceSettings: Record<string, unknown> | undefined;
        if (workspaceBaseRef) {
          const currentSettings = parseObject(lockedIssue.executionWorkspaceSettings);
          const currentStrategy = parseObject(currentSettings.workspaceStrategy);
          const sourceRunId = activeRecoveryAction.evidence.latestRunId;
          if (typeof sourceRunId !== "string" || !isUuidLike(sourceRunId)) throw conflict("The failed run is unavailable. Refresh the task before repairing its branch.");
          const [failedRun] = await tx.select({ contextSnapshot: heartbeatRuns.contextSnapshot, resultJson: heartbeatRuns.resultJson,
            agentId: heartbeatRuns.agentId, errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns).where(and(
              eq(heartbeatRuns.companyId, lockedIssue.companyId),
              eq(heartbeatRuns.id, sourceRunId),
            ));
          const failure = parseObject(parseObject(failedRun?.resultJson).configurationIncomplete);
          if (lockedIssue.status !== "blocked" || activeRecoveryAction.status !== "active"
            || activeRecoveryAction.cause !== "configuration_incomplete"
            || activeRecoveryAction.returnOwnerAgentId !== lockedIssue.assigneeAgentId
            || !lockedIssue.assigneeAgentId || failedRun?.agentId !== lockedIssue.assigneeAgentId
            || parseObject(failedRun?.contextSnapshot).issueId !== lockedIssue.id
            || (parseObject(failedRun?.contextSnapshot).projectId ?? null) !== (lockedIssue.projectId ?? null)
            || (currentStrategy.type && currentStrategy.type !== "git_worktree")
            || failedRun?.errorCode !== "configuration_incomplete" || failure.reason !== "workspace_base_ref_unresolved"
            || failure.requestedRef !== workspaceBaseRef.requestedRef
            || (typeof currentStrategy.baseRef === "string" && currentStrategy.baseRef.trim() && currentStrategy.baseRef !== workspaceBaseRef.requestedRef)
            || workspaceBaseRef.branch === workspaceBaseRef.requestedRef) {
            throw conflict("This branch repair no longer matches the task. Refresh before retrying.");
          }
          // Materialize the currently effective strategy before adding a task
          // override, so agent defaults retain their setup and workspace layout.
          const repairOwner = await agentsSvc.getById(lockedIssue.assigneeAgentId);
          const repairProject = lockedIssue.projectId ? await projectsSvc.getById(lockedIssue.projectId) : null;
          const effectiveStrategy = parseObject(buildExecutionWorkspaceAdapterConfig({
            agentConfig: parseObject(repairOwner?.adapterConfig),
            projectPolicy: parseProjectExecutionWorkspacePolicy(repairProject?.executionWorkspacePolicy),
            issueSettings: parseIssueExecutionWorkspaceSettings(currentSettings),
            mode: "isolated_workspace", legacyUseProjectWorkspace: null,
          }).workspaceStrategy);
          // This failure is emitted only by Git worktree preparation. With no
          // strategy object, the runtime used its default Git worktree strategy.
          if (!effectiveStrategy.type) effectiveStrategy.type = "git_worktree";
          if (effectiveStrategy.type !== "git_worktree"
            || (typeof effectiveStrategy.baseRef === "string" && effectiveStrategy.baseRef.trim() && effectiveStrategy.baseRef !== workspaceBaseRef.requestedRef)) {
            throw conflict("The workspace configuration changed. Refresh before repairing its branch.");
          }
          repairedWorkspaceSettings = { ...currentSettings, workspaceStrategy: { ...effectiveStrategy, baseRef: workspaceBaseRef.branch } };
        }

        if (outcome === "restored" && activeRecoveryAction.cause === "native_workspace_sync_out_unsafe_archive") {
          throw conflict("Unsafe workspace export recovers automatically without another provider turn.", { code: "workspace_export_automatic_recovery" });
        }

        if ((outcome === "restored" || outcome === "false_positive") && activeRecoveryAction.cause === OWNER_UNPROVABLE_CAUSE) {
          throw conflict("Confirm that the previous server stopped to release this resource.", { code: "ownership_owner_stop_required" });
        }

        if ((outcome === "restored" || outcome === "false_positive") && activeRecoveryAction.cause === NATIVE_CONTROLLER_HOST_UNVERIFIED) {
          throw conflict("Confirm that the previous server stopped to resume this run.", { code: "native_controller_stop_required" });
        }

        if ((outcome === "restored" || outcome === "false_positive") && activeRecoveryAction.cause === "native_workspace_finalization_owner_unverified") {
          throw conflict("Paperclip is still confirming that the previous server stopped. Saving resumes without repeating the agent's work.", { code: "workspace_owner_stop_required" });
        }

        if (outcome === "restored" && isNativeWorkspaceExportRepairCause(activeRecoveryAction.cause)) {
          throw conflict("Repair the retained sandbox, then use Retry workspace export to finish the accepted result without another provider turn.", { code: "workspace_export_retry_required" });
        }

        // Retrying an exhausted disposition repair is an explicit retry of the
        // recorded owner, never permission to reopen a stopped/completed task or
        // silently retry a new assignee from an old notice. All admission gates
        // below still apply, even for a board operator.
        if (
          outcome === "restored" &&
          sourceIssueStatus === "todo" &&
          (activeRecoveryAction.kind === "deliberate_wait_without_target" || workspaceBaseRef || workspaceRetry)
        ) {
          if (
            lockedIssue.status !== "blocked" ||
            activeRecoveryAction.ownerType !== "board" ||
            (!workspaceBaseRef && !workspaceRetry && activeRecoveryAction.wakePolicy?.type !== "board_escalation") ||
            !activeRecoveryAction.returnOwnerAgentId ||
            lockedIssue.assigneeAgentId !== activeRecoveryAction.returnOwnerAgentId
          ) {
            throw conflict(
              "This recovery notice no longer matches the task. Refresh the task before choosing its next step.",
              { code: "disposition_recovery_retry_stale" },
            );
          }
          const sourceOwner = lockedIssue.assigneeAgentId
            ? await agentsSvc.getById(lockedIssue.assigneeAgentId)
            : null;
          if (
            !sourceOwner ||
            sourceOwner.companyId !== lockedIssue.companyId ||
            sourceOwner.status === "paused" ||
            sourceOwner.status === "terminated"
          ) {
            throw conflict(
              "The assigned agent is unavailable. Resume or review the agent before retrying.",
              { code: "disposition_recovery_owner_unavailable" },
            );
          }
          const readiness = await svc.getDependencyReadiness(lockedIssue.id, tx);
          if (readiness.unresolvedBlockerCount > 0) {
            throw conflict("Resolve the task’s blockers before retrying.", { code: "disposition_recovery_retry_blocked" });
          }
          // Interaction creation also locks the source issue. Check the durable
          // wait inside this transaction so retry cannot bypass a newer question
          // or confirmation after the notice was rendered.
          const [pendingInteraction] = await tx
            .select({ id: issueThreadInteractions.id })
            .from(issueThreadInteractions)
            .where(and(
              eq(issueThreadInteractions.companyId, lockedIssue.companyId),
              eq(issueThreadInteractions.issueId, lockedIssue.id),
              eq(issueThreadInteractions.status, "pending"),
              activeIssueInteractionCondition(),
            ))
            .limit(1);
          if (pendingInteraction) {
            throw conflict(
              "Respond to the pending question or confirmation before retrying.",
              { code: "disposition_recovery_interaction_pending" },
            );
          }
        }

        const controllerContainment = executionReconciliation?.controllerStopped === true
          || executionReconciliation?.controllerAuthorityDigest !== undefined;
        if (controllerContainment) {
          assertBoard(req);
          const permission = await access.decide({ actor: req.actor, action: "runtime:confirm_owner_stop",
            resource: { type: "company", companyId: lockedIssue.companyId } });
          if (!permission.allowed) throw forbidden(permission.explanation, authorizationDeniedDetails(permission));
          if (outcome !== "restored" || sourceIssueStatus !== lockedIssue.status || !actionId
            || activeRecoveryAction.id !== actionId || workspaceBaseRef || workspaceRetry)
            throw conflict("Containment only records the original execution. Keep the task unchanged, then use Retry separately.");
          await validateExecutionReconciliation({ db: tx as unknown as Db, telemetryDb: db, companyId: lockedIssue.companyId,
            issueId: lockedIssue.id, agentId: lockedIssue.assigneeAgentId,
            sourceRunId: activeRecoveryAction.evidence.runId, decision: executionReconciliation,
            controllerContainment: { actionId, actorId: actor.actorId } });
        } else if (
          sourceIssueStatus === "todo" &&
          requiresExecutionReconciliation(activeRecoveryAction.cause)
        ) {
          assertBoard(req);
          await validateExecutionReconciliation({
            db: tx as unknown as Db,
            telemetryDb: db,
            companyId: lockedIssue.companyId,
            issueId: lockedIssue.id,
            agentId: lockedIssue.assigneeAgentId,
            sourceRunId:
              activeRecoveryAction.evidence.runId ??
              activeRecoveryAction.evidence.sourceRunId,
            decision: executionReconciliation,
          });
        } else if (executionReconciliation) {
          throw conflict(
            "An execution reconciliation must target the current execution recovery action and continue the task.",
          );
        }

        let chatRetry: { actionId: string; issueId: string } | null = null;
        if (!controllerContainment && outcome === "restored" && sourceIssueStatus === "todo") {
          const [chatBinding] = await tx
            .select({ id: chatConversations.id })
            .from(chatConversations)
            .innerJoin(chatEndpoints, eq(chatEndpoints.id, chatConversations.endpointId))
            .where(
              and(
                eq(chatEndpoints.externalExecutionPolicy, "restricted"),
                eq(chatConversations.companyId, lockedIssue.companyId),
                eq(chatConversations.issueId, lockedIssue.id),
              ),
            )
            .limit(1);
          if (chatBinding) {
            // Admit the exact server-owned recovery evidence before resolving
            // either record. The durable worker, not a best-effort generic wake,
            // owns execution after commit and rechecks current chat access.
            const failedRunId = activeRecoveryAction.evidence?.runId;
            if (
              !opts.chatRunRetries ||
              req.actor.type !== "board" ||
              !req.actor.userId ||
              typeof failedRunId !== "string" ||
              !isUuidLike(failedRunId) ||
              !lockedIssue.assigneeAgentId
            ) {
              throw conflict(
                "Restoring this task needs the exact failed chat request and current access. Send the request again in the current connected conversation; this recovery action has not been resolved.",
                { code: "chat_recovery_requires_authorized_context" },
              );
            }
            chatRetry = await opts.chatRunRetries.prepareFailedChatRunRetry(
              tx,
              {
                companyId: lockedIssue.companyId,
                issueId: lockedIssue.id,
                agentId: lockedIssue.assigneeAgentId,
                failedRunId,
                initiatedByUserId: req.actor.userId,
              },
            );
          }
        }

        if (executionReconciliation) {
          // The authorized chat retry is the sole durable delivery owner.
          // Never also enqueue a generic successor that lacks chat provenance.
          await markExecutionReconciliation(
            tx as unknown as Db,
            activeRecoveryAction,
            executionReconciliation,
            actor.actorId,
            chatRetry
              ? { kind: "chat_failed_run_retry", actionId: chatRetry.actionId }
              : undefined,
            controllerContainment ? { controllerContainmentOnly: true } : undefined,
          );
        }
        let issue = lockedIssue;
        const sourceStatusChanged = sourceIssueStatus !== lockedIssue.status;
        if (outcome === "blocked" && sourceStatusChanged) {
          const unresolvedBlockers = await tx
            .select({ id: issueRows.id })
            .from(issueRelations)
            .innerJoin(issueRows, eq(issueRelations.issueId, issueRows.id))
            .where(
              and(
                eq(issueRelations.companyId, existing.companyId),
                eq(issueRelations.relatedIssueId, existing.id),
                eq(issueRelations.type, "blocks"),
                notInArray(issueRows.status, ["done", "cancelled"]),
              ),
            )
            .limit(1);
          if (unresolvedBlockers.length === 0) {
            throw unprocessable(
              "Blocked recovery resolution requires an unresolved first-class blocker on the source issue",
            );
          }
        }

        if (sourceStatusChanged) {
          await assertNativeRunKeepsOwnExecutionLock(req, lockedIssue, sourceIssueStatus);
          // The source row is locked in this transaction, so the check holds until the write.
          await assertAgentStatusChangeKeepsLiveRunBound(req, lockedIssue, {
            requestedStatus: sourceIssueStatus,
            assigneeWillChange: false,
            stopsGoalOnCompletion: false,
            refreshLock: false,
          });
          const safeHandBack =
            outcome === "restored" &&
            sourceIssueStatus === "todo" &&
            activeRecoveryAction.returnOwnerAgentId != null &&
            lockedIssue.assigneeAgentId ===
              activeRecoveryAction.returnOwnerAgentId;
          if (safeHandBack) {
            await assertSafeRecoveryHandBackGates({
              req,
              issue: lockedIssue,
              recoveryAction: activeRecoveryAction,
            });
          } else {
            await requireRecoverySourceMutationAuthority(req, lockedIssue);
          }

          if (workspaceRetry?.selection) {
            await executionWorkspaceServiceDirect(tx as unknown as Db).selectTaskWorkspace({
              companyId: lockedIssue.companyId, issueId: lockedIssue.id, actor: req.actor,
              selection: workspaceRetry.selection, expectedBindingRevision: lockedIssue.workspaceBindingRevision,
              requestKey: activeRecoveryAction.id, source: "recovery",
            });
          }

          if (
            lockedIssue.status === "in_review" &&
            (sourceIssueStatus === "done" ||
              sourceIssueStatus === "cancelled") &&
            lockedIssue.reviewPolicy != null &&
            lockedIssue.reviewPolicy !== "anyone"
          ) {
            await assertIssueReviewVerdictActorAllowed(tx as unknown as Db, {
              issue: lockedIssue,
              actor: { type: actor.actorType, id: actor.actorId },
            });
          }

          const updateFields: Record<string, unknown> = {
            status: sourceIssueStatus,
            ...(repairedWorkspaceSettings ? { executionWorkspaceSettings: repairedWorkspaceSettings } : {}),
          };
          let workflowControlledAssignment = false;
          if (!safeHandBack) {
            await assertInReviewReviewPath({
              existing: lockedIssue,
              updateFields,
              actorType: actor.actorType,
              actorId: actor.actorId,
              actorAgentId: actor.agentId,
              actorRunId: actor.runId,
            });
            const executionPolicy = normalizeIssueExecutionPolicy(
              lockedIssue.executionPolicy ?? null,
            );
            const transition = applyIssueExecutionPolicyTransition({
              issue: lockedIssue,
              policy: executionPolicy,
              previousPolicy: executionPolicy,
              requestedStatus: sourceIssueStatus,
              requestedAssigneePatch: {},
              actor: {
                agentId: actor.agentId ?? null,
                userId: actor.actorType === "user" ? actor.actorId : null,
              },
              allowBoardOverride: req.actor.type === "board" && req.actor.source !== "mcp_oauth",
              commentBody: resolutionNote ?? null,
            });
            Object.assign(updateFields, transition.patch);
            if (transition.workflowControlledAssignment) {
              workflowControlledAssignment = true;
            }
            if (transition.decision) {
              const decisionId = randomUUID();
              const nextExecutionState = updateFields.executionState;
              if (
                !nextExecutionState ||
                typeof nextExecutionState !== "object"
              ) {
                throw new Error(
                  "Execution policy decision patch is missing executionState",
                );
              }
              updateFields.executionState = {
                ...nextExecutionState,
                lastDecisionId: decisionId,
              };
              await tx.insert(issueExecutionDecisions).values({
                id: decisionId,
                companyId: lockedIssue.companyId,
                issueId: lockedIssue.id,
                stageId: transition.decision.stageId,
                stageType: transition.decision.stageType,
                actorAgentId: actor.agentId ?? null,
                actorUserId: actor.actorType === "user" ? actor.actorId : null,
                outcome: transition.decision.outcome,
                body: transition.decision.body,
                createdByRunId: actor.runId ?? null,
              });
            }
          }

          const issueUpdate = {
            ...updateFields,
            actorAgentId: actor.agentId ?? null,
            actorUserId: actor.actorType === "user" ? actor.actorId : null,
            ...(workflowControlledAssignment ? { workflowControlledAssignment: true } : {}),
          };
          const updatedIssue =
            sourceIssueStatus === "done" || sourceIssueStatus === "cancelled"
              ? await svc.update(
                  id,
                  issueUpdate,
                  tx,
                  postCommitActivityPublications,
                  postCommitIssueActions,
                )
              : await svc.update(
                  id,
                  issueUpdate,
                  tx,
                  postCommitActivityPublications,
                );
          if (!updatedIssue) throw notFound("Issue not found");
          issue = updatedIssue;
        }

        const recordedOutcome = controllerContainment ? "restored" :
          outcome === "restored" &&
          issue.status === "todo" &&
          activeRecoveryAction.returnOwnerAgentId != null &&
          issue.assigneeAgentId === activeRecoveryAction.returnOwnerAgentId
            ? "handed_back"
            : outcome === "restored" && issue.status === "done"
              ? "owner_completed"
              : outcome;

        const recoveryAction = await recoveryActionsSvc.resolveActiveForIssue(
          {
            companyId: existing.companyId,
            sourceIssueId: existing.id,
            actionId: activeRecoveryAction.id,
            status: actionStatus,
            outcome: recordedOutcome,
            resolutionNote: resolutionNote ?? null,
          },
          tx,
        );
        if (!recoveryAction) throw notFound("Active recovery action not found");

        return { issue, recoveryAction, chatRetry };
      });
      if (result.replayed) {
        res.json({
          issue: "workspaceRepairOnly" in result
            ? { ...result.issue, activeRecoveryAction: await recoveryActionsSvc.getActiveForIssue(result.issue.companyId, result.issue.id) }
            : result.issue,
          recoveryAction: result.recoveryAction,
        });
        return;
      }
      for (const publication of postCommitActivityPublications)
        publishActivity(publication);
      await flushIssuePostCommitActions(postCommitIssueActions);

      await routinesSvc.syncRunStatusForIssue(result.issue.id);

      if (sourceIssueStatus && existing.status !== result.issue.status) {
        await logActivity(db, {
          companyId: result.issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.updated",
          entityType: "issue",
          entityId: result.issue.id,
          details: {
            identifier: result.issue.identifier,
            status: result.issue.status,
            source: "recovery_action_resolution",
            recoveryActionId: result.recoveryAction.id,
            _previous: {
              status: existing.status,
            },
          },
        });
      }

      await logActivity(db, {
        companyId: result.issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.recovery_action_resolved",
        entityType: "issue",
        entityId: result.issue.id,
        details: {
          identifier: result.issue.identifier,
          recoveryActionId: result.recoveryAction.id,
          recoveryActionStatus: result.recoveryAction.status,
          outcome: result.recoveryAction.outcome,
          sourceIssueStatus: sourceIssueStatus ?? null,
          resolutionNote: result.recoveryAction.resolutionNote,
          ...(workspaceBaseRef ? { workspaceBaseRef } : {}),
        },
      });

      if (result.chatRetry) {
        // The intent is committed with recovery resolution. A lost immediate
        // dispatch response cannot erase it; the durable sweep will continue.
        try {
          await opts.chatRunRetries!.processFailedChatRunRetry(
            result.chatRetry.actionId,
          );
        } catch {
          logger.warn(
            { retryActionId: result.chatRetry.actionId },
            "chat recovery retry dispatch deferred to durable worker",
          );
        }
      } else if (
        !executionReconciliation &&
        sourceIssueStatus === "todo" &&
        result.issue.assigneeAgentId &&
        (existing.status !== result.issue.status ||
          existing.assigneeAgentId !== result.issue.assigneeAgentId)
      ) {
        try {
          await enqueueRecoveryActionWakeup(result.issue.assigneeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_recovery_action_restored",
            payload: {
              issueId: result.issue.id,
              recoveryActionId: result.recoveryAction.id,
              mutation: "recovery_action_resolution",
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: result.issue.id,
              taskId: result.issue.id,
              wakeReason: "issue_recovery_action_restored",
              source: "issue.recovery_action_resolution",
              recoveryActionId: result.recoveryAction.id,
            },
          });
        } catch (err) {
          logger.warn(
            {
              err,
              issueId: result.issue.id,
              agentId: result.issue.assigneeAgentId,
            },
            "failed to wake agent after recovery action restored issue",
          );
        }
      }

      res.json({
        issue: {
          ...result.issue,
          activeRecoveryAction: "workspaceRepairOnly" in result
            ? await recoveryActionsSvc.getActiveForIssue(result.issue.companyId, result.issue.id)
            : null,
        },
        recoveryAction: result.recoveryAction,
      });
    },
  );
}
