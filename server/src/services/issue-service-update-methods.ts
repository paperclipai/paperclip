import type { Db } from "@paperclipai/db";
import { assertAgentInteraction } from "./agent-interaction-policy.js";
import type { IssueDisplayStatus } from "@paperclipai/shared";
import { notifyStrandedAgentStatus, notifyActiveRunSilence } from "./live-run-recovery-notifications.js";
import { finishedIdleWake } from "./idle-work-proof.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyIssueAttentionRetentionWork } from "./retention-work-notifications.js";
import { notifyRoutineExecutionStatus } from "./routine-execution-status-notifications.js";
import { notifyMergeConfirmationWork } from "./merged-pr-confirmation-notifications.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { notifyNativeHarnessBackupExpiration } from "./native-harness-backup-expiration-notifications.js";
import { notifyExternalConversationSettlement } from "./external-conversation-settlement-notifications.js";
import { notifyNativeRecoveryNotices } from "./native-recovery-notice-notifications.js";
import { notifyNativeRunProjection } from "./native-run-projection-notifications.js";
import { notifyNativeResultCommit } from "./native-result-commit-notifications.js";
import { notifyNativeWorkspaceFinalization } from "./native-workspace-finalization-notifications.js";
import { notifyNativeStatusReassessment } from "./native-status-reassessment-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "./unsafe-workspace-export-notifications.js";
import { notifyChatResponseAvailability } from "./chat-response-availability.js";
import { notifyChatInboundWakeNotices } from "./chat-inbound-wake-notice-notifications.js";
import { notifyChatRunMilestones } from "./chat-run-milestone-notifications.js";
import { notifyApprovalWork } from "./approval-work-notifications.js";
import { notifyDecisionTargetWork } from "./decision-targets.js";
import { assertOnboardingFirstTaskDependenciesAllowed } from "./onboarding-first-task-admission.js";
import { retryDeadlockVictim } from "./transient-lock-contention.js";
import { type AuthorizationActor } from "./authorization.js";
import { executionWorkspaceService } from "./execution-workspaces.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { recordChatCompletion } from "./chat-completion-delivery.js";
import { assertAgentRunWriteAllowed } from "../agent-run-cancellation.js";
import { assertHandedOffRunTaskOwnership } from "../run-task-ownership.js";
import { emitTaskStatusTransitionAfterCommit } from "./product-telemetry.js";
import { resolveResponsibleUserIdForAssignmentUpdate } from "./issue-responsible-user.js";
import { hasUnfinishedBlockers } from "./issue-dependency-wakeups.js";
import type { IssueParentAdjustment } from "@paperclipai/shared";
import { planIssueParentChange, withParentAdjustment, type IssueParentDepthPolicy } from "./issue-hierarchy.js";
import { isDeepStrictEqual } from "node:util";
import { reconcileDependentsForEntityInTx } from "./coordination/evaluation.js";
import { and, eq, inArray, isNotNull, like, sql } from "drizzle-orm";
import { chatConversations, agentWakeupRequests, channels, goals, executionWorkspaces, externalObjectMentions, issueRelations, issueThreadInteractions, toolActionRequests, issues, labels, projects } from "@paperclipai/db";
import type { IssueRelationIssueSummary, IssueWatchdogSummary } from "@paperclipai/shared";
import { clampIssueRequestDepth, mergeLegacyLabelsIntoKvLabels } from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { parseObject } from "../adapters/utils.js";
import { parseIssueExecutionWorkspaceSettings } from "./execution-workspace-policy.js";
import { mergeExecutionWorkspaceConfig } from "./execution-workspaces.js";
import { applyIssueExecutionPolicyTransition, assertExpectedExecutionStageMatch, normalizeIssueExecutionPolicy } from "./issue-execution-policy.js";
import { assertQualityReviewPolicyMutation, assertRequiredQualityReviewComplete } from "./required-quality-review.js";
import { resolveNextIssueGoalId } from "./issue-goal-fallback.js";
import { getDefaultCompanyGoal } from "./goals.js";
import { assertAssignableAgent } from "./agent-assignability.js";
import { parseIssueGraphLivenessIncidentKey, RECOVERY_ORIGIN_KINDS } from "./recovery/origins.js";
import { mergeIssueKvLabelsOrThrow } from "./issue-visibility.js";
import { logActivity, persistActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { buildIssueChanges } from "./issue-change-receipt.js";
import { secretSafeTaskTitle } from "./task-title-secrets.js";
import { ensureAssignmentIssueAccessGrant, attachOwnedDraftImages, ensurePreviousResponsibleUserAccessGrant } from "./issue-blocker-attention.js";
import type { instanceSettingsService } from "./instance-settings.js";

export type IssueRelationSummaryMap = {
  blockedBy: IssueRelationIssueSummary[];
  blocks: IssueRelationIssueSummary[];
};

export type IssueWithLabels = IssueRow & {
  labels: IssueLabelRow[];
  labelIds: string[];
  watchdog?: IssueWatchdogSummary | null;
};

export type IssueLabelRow = typeof labels.$inferSelect;

export type IssueRow = typeof issues.$inferSelect & { displayStatus?: IssueDisplayStatus; externalConversationState?: "active" | "waiting" | null };

export type IssuePostCommitAction =
  | {
      type: "cancel_native_question_run";
      runId: string;
      issueId: string;
      issueStatus: string;
    }
  | {
      type: "wake_coordination_dependents";
      companyId: string;
      satisfiedRecordRequirementIds: string[];
    };

type Ctx = {
  applyStatusSideEffects: (...args: any[]) => any;
  archiveInbox: (...args: any[]) => Promise<any>;
  assertAssignableUser: (...args: any[]) => Promise<any>;
  assertExecutionTaskParent: (...args: any[]) => Promise<any>;
  assertExplicitPinnedWorktreeIssueRunnable: (...args: any[]) => any;
  assertParentInCompany: (...args: any[]) => Promise<any>;
  assertTransition: (...args: any[]) => any;
  assertValidExecutionWorkspace: (...args: any[]) => Promise<any>;
  assertValidProjectWorkspace: (...args: any[]) => Promise<any>;
  baseIssueUpdateOptions: any;
  buildReusedExecutionWorkspaceConfigPatchFromIssueSettings: (...args: any[]) => any;
  db: Db;
  executeIssuePostCommitActions: (...args: any[]) => Promise<any>;
  getIssueRelationSummaryMap: (...args: any[]) => Promise<any>;
  getProjectDefaultGoalId: (...args: any[]) => Promise<any>;
  instanceSettings: ReturnType<typeof instanceSettingsService>;
  labelMapForIssues: (...args: any[]) => Promise<any>;
  listIssueDependencyReadinessMap: (...args: any[]) => Promise<any>;
  listUnresolvedBlockerDetails: (...args: any[]) => Promise<any>;
  listUnresolvedBlockerIssueIds: (...args: any[]) => Promise<any>;
  options: any;
  syncBlockedByIssueIds: (...args: any[]) => Promise<any>;
  syncIssueLabels: (...args: any[]) => Promise<any>;
  syncLegacyIssueLabelsFromKv: (...args: any[]) => Promise<any>;
  withIssueLabels: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createIssueUpdateServiceMethods(ctx: Ctx) {
  const { applyStatusSideEffects, archiveInbox, assertAssignableUser, assertExecutionTaskParent, assertExplicitPinnedWorktreeIssueRunnable, assertParentInCompany, assertTransition, assertValidExecutionWorkspace, assertValidProjectWorkspace, baseIssueUpdateOptions, buildReusedExecutionWorkspaceConfigPatchFromIssueSettings, db, executeIssuePostCommitActions, getIssueRelationSummaryMap, getProjectDefaultGoalId, instanceSettings, labelMapForIssues, listIssueDependencyReadinessMap, listUnresolvedBlockerDetails, listUnresolvedBlockerIssueIds, options, syncBlockedByIssueIds, syncIssueLabels, syncLegacyIssueLabelsFromKv, withIssueLabels } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    update: async (
      id: string,
      data: Partial<typeof issues.$inferInsert> & {
        labelIds?: string[];
        kvLabelsPatch?: Record<string, string | null>;
        beforeLockedUpdate?: (
          tx: any,
          lockedIssue: typeof issues.$inferSelect,
          lockedPatch: Partial<typeof issues.$inferInsert>,
        ) => Promise<void>;
        blockedByIssueIds?: string[];
        actorAgentId?: string | null;
        actorRunId?: string | null;
        actorRunStopId?: string | null;
        actorAuthSource?: string | null;
        actorUserId?: string | null;
        workflowControlledAssignment?: boolean;
        expectedPersonalProjectResponsibleUserId?: string;
        companyGuard?: string;
        workspaceSelectionActor?: AuthorizationActor;
        expectedExecutionPolicy?: typeof issues.$inferInsert.executionPolicy;
        expectedExecutionStageId?: string;
        expectedExecutionStageAttemptId?: string | null;
        expectedStatusVersion?: number;
        /**
         * The execution lock the caller checked before allowing a status change
         * that releases it. A run holding the lock under the row lock that the
         * caller did not check (for example a checkout that landed after the
         * check) is rejected instead of released; a lock released meanwhile is fine.
         */
        expectedExecutionLock?: { executionRunId: string | null; checkoutRunId: string | null };
        /** Defaults to `flatten` for parent changes. Board-user routes pass `allow_nested`. */
        parentDepthPolicy?: IssueParentDepthPolicy;
        /**
         * The placed parent the caller authorized. A different placement (the
         * tree changed since that check) is rejected instead of written.
         */
        expectedParentId?: string | null;
      },
      dbOrTx: any = db,
      postCommitActivityPublications?: ActivityPublication[],
      postCommitActions?: IssuePostCommitAction[],
      options: { bindRuntimeSharedWorkspace?: boolean } = {},
    ) => {
      const omitLabelsAndWatchdog = baseIssueUpdateOptions.has(options);
      const ownedActivityPublications: ActivityPublication[] = [];
      const activityPublications =
        postCommitActivityPublications ?? ownedActivityPublications;
      const ownedPostCommitActions: IssuePostCommitAction[] = [];
      const queuedPostCommitActions =
        postCommitActions ?? ownedPostCommitActions;
      // A caller that supplies `companyGuard` gets the company added to
      // every read, lock, and write predicate below. A check before this
      // call is not a boundary: `issues.company_id` can change between
      // that check and this write, so the predicate must carry the
      // company itself.
      const idPredicate =
        data.companyGuard !== undefined
          ? and(eq(issues.id, id), eq(issues.companyId, data.companyGuard))
          : eq(issues.id, id);
      const existing = await dbOrTx
        .select()
        .from(issues)
        .where(idPredicate)
        .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
      if (!existing) return null;
      let parentAdjustment: IssueParentAdjustment | null = null;
      // A move placed beside its requested parent still inherits that parent's privacy.
      let privacySourceParentId: string | null = null;
      // Re-checked under the privacy-tree lock: a concurrent child create can
      // change whether this move is allowed after the unlocked plan.
      let lockedParentPlan: { requestedParentId: string; policy: IssueParentDepthPolicy; plannedParentId: string | null } | null = null;
      if (data.parentId && data.parentId !== existing.parentId) {
        // A skipped move drops only `parentId`; the rest of the patch applies.
        const requestedParentId = data.parentId;
        let plan = await planIssueParentChange(dbOrTx, existing, requestedParentId, data.parentDepthPolicy ?? "flatten");
        // A placement above the requested parent needs the caller's confirmed
        // authorization (expectedParentId); otherwise only the move is skipped.
        if (plan.adjustment?.applied && plan.parentId !== null && data.expectedParentId === undefined) {
          // The task keeps its current parent; report that one.
          const [currentParent] = existing.parentId ? await dbOrTx
            .select({ id: issues.id, identifier: issues.identifier })
            .from(issues)
            .where(and(eq(issues.companyId, existing.companyId), eq(issues.id, existing.parentId))) : [];
          plan = { parentId: undefined, adjustment: { ...plan.adjustment, applied: false, effectiveParent: currentParent ?? null } };
        }
        const plannedParentId = plan.parentId === undefined ? existing.parentId : plan.parentId;
        if (data.expectedParentId !== undefined && plannedParentId !== data.expectedParentId) {
          throw conflict("The task tree changed while this move was checked. Read the tasks again and retry.", {
            code: "issue_parent_placement_changed",
          });
        }
        parentAdjustment = plan.adjustment;
        if (plan.adjustment?.applied) privacySourceParentId = requestedParentId;
        lockedParentPlan = { requestedParentId, policy: data.parentDepthPolicy ?? "flatten", plannedParentId };
        const { parentId: _requestedParentId, ...rest } = data;
        data = plan.parentId === undefined || plan.parentId === existing.parentId
          ? rest
          : { ...rest, parentId: plan.parentId };
      }
      if (data.parentId !== undefined && data.parentId !== existing.parentId) {
        await assertExecutionTaskParent(dbOrTx, existing.companyId, data.parentId);
      }
      if (existing.conversationAgentId) {
        if (data.scope !== undefined && data.scope !== "chat") {
          throw unprocessable("Conversation issues must keep scope 'chat'");
        }
        if ((data.assigneeAgentId !== undefined && data.assigneeAgentId !== existing.conversationAgentId)
          || data.assigneeUserId || data.conversationAgentId !== undefined || data.conversationUserId !== undefined
          || data.conversationState !== undefined || data.conversationSessionGeneration !== undefined
          || data.conversationBoundaryCommentId !== undefined || data.status === "done" || data.status === "cancelled") {
          throw unprocessable("Conversation identity is fixed; finish the reply instead of completing or reassigning the conversation");
        }
      } else if (data.scope === "chat") {
        throw unprocessable("Non-conversation issues cannot have scope 'chat'");
      }

      const {
        labelIds: nextLabelIds,
        kvLabelsPatch,
        beforeLockedUpdate,
        blockedByIssueIds,
        actorAgentId,
        actorRunId,
        actorRunStopId,
        actorAuthSource,
        actorUserId,
        workflowControlledAssignment,
        expectedPersonalProjectResponsibleUserId,
        companyGuard,
        workspaceSelectionActor,
        expectedExecutionPolicy,
        expectedExecutionStageId,
        expectedExecutionStageAttemptId,
        expectedStatusVersion,
        expectedExecutionLock,
        parentDepthPolicy: _parentDepthPolicy,
        expectedParentId: _expectedParentId,
        // Creation provenance never changes after create.
        originIssueId: _originIssueId,
        ...issueData
      } = data;
      if (expectedExecutionStageAttemptId !== undefined && expectedExecutionStageId === undefined) {
        throw unprocessable("expectedExecutionStageAttemptId requires expectedExecutionStageId");
      }
      if (expectedStatusVersion !== undefined && (
        issueData.status !== "todo" || Object.keys(issueData).some(key => key !== "status") ||
        nextLabelIds !== undefined || kvLabelsPatch !== undefined || blockedByIssueIds !== undefined || expectedExecutionPolicy !== undefined || expectedExecutionStageId !== undefined || expectedExecutionStageAttemptId !== undefined
      )) {
        throw unprocessable("expectedStatusVersion requires a status-only backlog-to-todo promotion");
      }
      // An explicit edit claims the title, even if it keeps the same text.
      if (issueData.title !== undefined) issueData.titleNeedsGeneration = false;
      if (typeof issueData.title === "string" && issueData.title !== existing.title) {
        issueData.title = await secretSafeTaskTitle(dbOrTx as Db, {
          companyId: existing.companyId, title: issueData.title, issueId: existing.id,
          runIds: [actorRunId],
        });
      }
      if (
        issueData.assigneeAgentId !== undefined &&
        issueData.assigneeAgentId !== existing.assigneeAgentId
      ) {
        const externalBinding = await dbOrTx
          .select({ id: chatConversations.id })
          .from(chatConversations)
          .where(
            and(
              eq(chatConversations.companyId, existing.companyId),
              eq(chatConversations.issueId, existing.id),
            ),
          )
          .limit(1)
          .then((rows: Array<{ id: string }>) => rows[0] ?? null);
        if (externalBinding) {
          throw conflict(
            "Agent assignment cannot change while this task is bound to an external channel",
            {
              code: "chat_binding_agent_locked",
              conversationId: externalBinding.id,
            },
          );
        }
      }
      const isolatedWorkspacesEnabled = (
        await instanceSettings.getExperimental({ db: dbOrTx })
      ).enableIsolatedWorkspaces;
      if (options.bindRuntimeSharedWorkspace) {
        const workspaceId = issueData.executionWorkspaceId ?? existing.executionWorkspaceId;
        if (!workspaceId) {
          throw unprocessable("Runtime workspace binding requires an existing shared workspace");
        }
        const [workspace] = await dbOrTx
          .select({ mode: executionWorkspaces.mode })
          .from(executionWorkspaces)
          .where(and(
            eq(executionWorkspaces.id, workspaceId),
            eq(executionWorkspaces.companyId, existing.companyId),
          ));
        if (
          workspace?.mode !== "shared_workspace" ||
          (issueData.executionWorkspacePreference ?? existing.executionWorkspacePreference) !== "reuse_existing" ||
          (issueData.executionWorkspaceSettings ?? existing.executionWorkspaceSettings)?.mode !== "shared_workspace"
        ) {
          throw unprocessable("Runtime workspace binding requires an existing shared workspace");
        }
      }
      // Warm sandbox continuity is runtime bookkeeping, independent of the
      // opt-in UI for creating isolated worktrees. Public updates still obey
      // the feature gate; only the internal shared-workspace binding bypasses it.
      if (!isolatedWorkspacesEnabled && !options.bindRuntimeSharedWorkspace) {
        delete issueData.executionWorkspaceId;
        delete issueData.executionWorkspacePreference;
        delete issueData.executionWorkspaceSettings;
      }

      if (issueData.status) {
        assertTransition(existing.status, issueData.status);
      }

      const patch: Partial<typeof issues.$inferInsert> = {
        ...issueData,
        updatedAt: new Date(),
      };
      if (issueData.visibility === "private") {
        patch.privacyRootIssueId = existing.privacyRootIssueId ?? existing.id;
      } else if (issueData.visibility === "open") {
        patch.privacyRootIssueId = null;
      }
      if (issueData.projectId) {
        const selectedProject = await dbOrTx
          .select({ visibility: projects.visibility })
          .from(projects)
          .where(and(eq(projects.id, issueData.projectId), eq(projects.companyId, existing.companyId)))
          .then((rows: Array<{ visibility: string }>) => rows[0] ?? null);
        if (!selectedProject) throw notFound("Project not found");
        if (selectedProject.visibility === "private") {
          patch.visibility = "private";
          patch.privacyRootIssueId = existing.privacyRootIssueId ?? existing.id;
        }
      }
      if (existing.status !== "blocked" && issueData.status === "blocked") {
        patch.blockedTransitionAt = patch.updatedAt;
        patch.blockedOwnerNotifiedAt = null;
      } else if (
        existing.status === "blocked" &&
        issueData.status &&
        issueData.status !== "blocked"
      ) {
        patch.unblockDescriptor = null;
        patch.blockedTransitionAt = null;
        patch.blockedOwnerNotifiedAt = null;
      }
      if (issueData.requestDepth !== undefined) {
        patch.requestDepth = clampIssueRequestDepth(issueData.requestDepth);
      }

      const nextAssigneeAgentId =
        issueData.assigneeAgentId !== undefined
          ? issueData.assigneeAgentId
          : existing.assigneeAgentId;
      const nextAssigneeUserId =
        issueData.assigneeUserId !== undefined
          ? issueData.assigneeUserId
          : existing.assigneeUserId;

      if (nextAssigneeAgentId && nextAssigneeUserId) {
        throw unprocessable("Issue can only have one assignee");
      }
      if (
        patch.status === "in_progress" &&
        !nextAssigneeAgentId &&
        !nextAssigneeUserId
      ) {
        throw unprocessable("in_progress issues require an assignee");
      }
      if (patch.status === "in_progress") {
        const dependencyReadiness =
          blockedByIssueIds === undefined
            ? (
                await listIssueDependencyReadinessMap(
                  dbOrTx,
                  existing.companyId,
                  [id],
                )
              ).get(id)
            : null;
        const unresolvedBlockerIssueIds =
          blockedByIssueIds !== undefined
            ? await listUnresolvedBlockerIssueIds(
                dbOrTx,
                existing.companyId,
                blockedByIssueIds,
              )
            : (dependencyReadiness?.unresolvedBlockerIssueIds ?? []);
        if (unresolvedBlockerIssueIds.length > 0) {
          const unresolvedBlockers = await listUnresolvedBlockerDetails(
            dbOrTx,
            existing.companyId,
            unresolvedBlockerIssueIds,
            dependencyReadiness?.pendingFinalizeBlockerIssueIds,
          );
          throw unprocessable("Issue is blocked by unresolved blockers", {
            unresolvedBlockerIssueIds,
            unresolvedBlockers,
          });
        }
      }
      const shouldValidateNextAssignee =
        Boolean(nextAssigneeAgentId) &&
        (issueData.assigneeAgentId !== undefined ||
          patch.status === "in_progress");
      if (shouldValidateNextAssignee) {
        await assertAssignableAgent(
          dbOrTx as Db,
          existing.companyId,
          nextAssigneeAgentId,
          { kind: "work" },
        );
      }
      if (issueData.assigneeUserId) {
        await assertAssignableUser(
          existing.companyId,
          issueData.assigneeUserId,
          dbOrTx,
        );
      }
      let nextProjectId =
        issueData.projectId !== undefined
          ? issueData.projectId
          : existing.projectId;
      const nextProjectWorkspaceId =
        issueData.projectWorkspaceId !== undefined
          ? issueData.projectWorkspaceId
          : existing.projectWorkspaceId;
      const nextExecutionWorkspaceId =
        issueData.executionWorkspaceId !== undefined
          ? issueData.executionWorkspaceId
          : existing.executionWorkspaceId;
      const nextExecutionWorkspacePreference =
        issueData.executionWorkspacePreference !== undefined
          ? issueData.executionWorkspacePreference
          : existing.executionWorkspacePreference;
      const nextExecutionWorkspaceSettings =
        issueData.executionWorkspaceSettings !== undefined
          ? parseIssueExecutionWorkspaceSettings(
              issueData.executionWorkspaceSettings,
            )
          : parseIssueExecutionWorkspaceSettings(
              existing.executionWorkspaceSettings,
            );
      if (issueData.executionWorkspaceSettings !== undefined) {
        patch.executionWorkspaceSettings = nextExecutionWorkspaceSettings
          ? { ...nextExecutionWorkspaceSettings }
          : null;
      }
      if (nextProjectWorkspaceId) await assertValidProjectWorkspace(existing.companyId, null, nextProjectWorkspaceId, dbOrTx);
      if (nextExecutionWorkspaceId) await assertValidExecutionWorkspace(existing.companyId, null, nextExecutionWorkspaceId, dbOrTx);
      if (
        isolatedWorkspacesEnabled &&
        issueData.executionWorkspaceSettings !== undefined
      ) {
        assertExplicitPinnedWorktreeIssueRunnable({
          projectId: nextProjectId ?? null,
          projectWorkspaceId: nextProjectWorkspaceId ?? null,
          executionWorkspaceId: nextExecutionWorkspaceId ?? null,
          executionWorkspacePreference:
            nextExecutionWorkspacePreference ?? null,
          executionWorkspaceSettings: issueData.executionWorkspaceSettings,
        });
      }

      applyStatusSideEffects(issueData.status, patch);
      if (issueData.status && issueData.status !== "done") {
        patch.completedAt = null;
      }
      if (issueData.status && issueData.status !== "cancelled") {
        patch.cancelledAt = null;
      }
      if (issueData.status && issueData.status !== "in_progress") {
        patch.checkoutRunId = null;
        patch.executionRunId = null;
        patch.executionAgentNameKey = null;
        patch.executionLockedAt = null;
      }
      if (
        (issueData.assigneeAgentId !== undefined &&
          issueData.assigneeAgentId !== existing.assigneeAgentId) ||
        (issueData.assigneeUserId !== undefined &&
          issueData.assigneeUserId !== existing.assigneeUserId)
      ) {
        patch.checkoutRunId = null;
        patch.executionRunId = null;
        patch.executionAgentNameKey = null;
        patch.executionLockedAt = null;
      }

      const runUpdate = async (tx: any) => {
        const changesPrivacy = issueData.visibility !== undefined || issueData.parentId !== undefined || issueData.projectId !== undefined || issueData.channelId !== undefined;
        if (changesPrivacy) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${existing.companyId}`}, 0))`);
        if (issueData.parentId) await assertParentInCompany(tx, existing.companyId, issueData.parentId);
        if (lockedParentPlan && issueData.parentId !== undefined) {
          const relocked = await planIssueParentChange(tx, existing, lockedParentPlan.requestedParentId, lockedParentPlan.policy);
          const relockedParentId = relocked.parentId === undefined ? existing.parentId : relocked.parentId;
          if (relockedParentId !== lockedParentPlan.plannedParentId) {
            throw conflict("The task tree changed while this move was checked. Read the tasks again and retry.", {
              code: "issue_parent_placement_changed",
            });
          }
        }
        // The receipt baseline must be read under the same row lock as the
        // write. Otherwise a concurrent update can be mistaken for a change
        // made by this request.
        const receiptExisting = await tx
          .select()
          .from(issues)
          .where(idPredicate)
          .for("update")
          .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
        if (!receiptExisting) return null;
        if (Object.keys(issueData).length || nextLabelIds !== undefined || blockedByIssueIds !== undefined) await assertAgentInteraction(tx as unknown as Db, {
          companyId: receiptExisting.companyId, actorAgentId, operation: "edit", issueId: id,
          texts: [
            ...(issueData.title !== undefined && issueData.title !== receiptExisting.title ? [issueData.title] : []),
            ...(issueData.description !== undefined && issueData.description !== receiptExisting.description ? [issueData.description ?? ""] : []),
          ], lock: true,
        });
        if (patch.assigneeAgentId !== undefined || patch.assigneeUserId !== undefined) {
          await assertAgentInteraction(tx as unknown as Db, {
            companyId: receiptExisting.companyId, actorAgentId, operation: "assign", issueId: id,
            targetAgentId: patch.assigneeAgentId === undefined ? receiptExisting.assigneeAgentId : patch.assigneeAgentId,
            assigneeUserId: patch.assigneeUserId === undefined ? receiptExisting.assigneeUserId : patch.assigneeUserId,
            lock: true,
          });
        }
        if (issueData.executionState !== undefined) {
          const previousParticipant = parseObject(parseObject(receiptExisting.executionState).currentParticipant);
          const nextParticipant = parseObject(parseObject(issueData.executionState).currentParticipant);
          if ((nextParticipant.agentId || nextParticipant.userId)
            && (nextParticipant.agentId !== previousParticipant.agentId || nextParticipant.userId !== previousParticipant.userId
              || parseObject(issueData.executionState).status !== parseObject(receiptExisting.executionState).status)) {
            await assertAgentInteraction(tx, { companyId: receiptExisting.companyId, actorAgentId, operation: "assign",
              targetAgentId: typeof nextParticipant.agentId === "string" ? nextParticipant.agentId : null,
              assigneeUserId: typeof nextParticipant.userId === "string" ? nextParticipant.userId : null, lock: true });
          }
        }
        if (issueData.parentId !== undefined && issueData.parentId !== receiptExisting.parentId) {
          for (const parentId of new Set([receiptExisting.parentId, issueData.parentId, privacySourceParentId])) {
            if (parentId) await assertAgentInteraction(tx as unknown as Db, {
              companyId: receiptExisting.companyId, actorAgentId, operation: "edit", issueId: parentId, lock: true,
            });
          }
        }
        // Only a run the caller did not check is protected. A lock released in
        // between (for example by the route's own confirmed Stop) is fine.
        if (expectedExecutionLock && (
          (receiptExisting.executionRunId && receiptExisting.executionRunId !== expectedExecutionLock.executionRunId) ||
          (receiptExisting.checkoutRunId && receiptExisting.checkoutRunId !== expectedExecutionLock.checkoutRunId)
        )) {
          throw conflict("The task's execution changed while this status change was checked. Read the task again and retry.", {
            code: "issue_execution_lock_changed",
          });
        }
        if (kvLabelsPatch !== undefined) {
          const existingLegacyMap = await labelMapForIssues(tx, [id]);
          const mergedBase = mergeLegacyLabelsIntoKvLabels(
            receiptExisting.kvLabels ?? {},
            existingLegacyMap.get(id) ?? [],
          );
          patch.kvLabels = mergeIssueKvLabelsOrThrow(
            mergedBase,
            kvLabelsPatch,
          );
        }
        if (beforeLockedUpdate) {
          await beforeLockedUpdate(tx, receiptExisting, patch);
        }
        if (issueData.executionPolicy !== undefined) assertQualityReviewPolicyMutation({ previousPolicy: receiptExisting.executionPolicy, nextPolicy: issueData.executionPolicy, actorAgentId, actorUserId });
        if ((patch.status ?? receiptExisting.status) === "done" &&
            (receiptExisting.status !== "done" || issueData.executionPolicy !== undefined)) {
          await assertRequiredQualityReviewComplete(tx as Db, { ...receiptExisting, executionPolicy: issueData.executionPolicy === undefined ? receiptExisting.executionPolicy : issueData.executionPolicy }, true);
        }
        if (expectedStatusVersion !== undefined && (
          receiptExisting.statusVersion !== expectedStatusVersion || receiptExisting.status !== "backlog"
        )) {
          throw conflict("The task status or assignment changed. Read the task again before starting work.", {
            code: "issue_status_version_changed",
          });
        }
        if (expectedStatusVersion !== undefined) {
          const policy = normalizeIssueExecutionPolicy(receiptExisting.executionPolicy ?? null);
          const transition = applyIssueExecutionPolicyTransition({
            issue: receiptExisting,
            policy,
            previousPolicy: policy,
            requestedStatus: "todo",
            requestedAssigneePatch: {},
            actor: { agentId: actorAgentId ?? null, userId: actorUserId ?? null },
            allowBoardOverride: workspaceSelectionActor?.type === "board" && workspaceSelectionActor.source !== "mcp_oauth",
          });
          if (transition.decision ||
            (transition.patch.status !== undefined && transition.patch.status !== "todo") ||
            (transition.patch.assigneeAgentId !== undefined && transition.patch.assigneeAgentId !== receiptExisting.assigneeAgentId) ||
            (transition.patch.assigneeUserId !== undefined && transition.patch.assigneeUserId !== receiptExisting.assigneeUserId)) {
            throw unprocessable("expectedStatusVersion requires a status-only backlog-to-todo promotion");
          }
          Object.assign(patch, transition.patch);
        }
        const explicitWorkspaceFieldsChanged =
          issueData.executionWorkspaceId !== undefined ||
          issueData.projectWorkspaceId !== undefined ||
          issueData.executionWorkspacePreference !== undefined ||
          issueData.executionWorkspaceSettings !== undefined;
        if (explicitWorkspaceFieldsChanged) {
          Object.assign(patch, await executionWorkspaceService(tx as unknown as Db).prepareTaskWorkspaceUpdate({
            companyId: receiptExisting.companyId, issueId: receiptExisting.id, patch,
          }, tx));
        }
        if (expectedExecutionPolicy !== undefined && !isDeepStrictEqual(
          receiptExisting.executionPolicy ?? null,
          expectedExecutionPolicy,
        )) {
          throw conflict("The task execution settings changed. Try cancelling the monitor again.", {
            code: "execution_policy_changed",
          });
        }
        if (expectedExecutionStageId !== undefined) {
          assertExpectedExecutionStageMatch({
            executionState: receiptExisting.executionState,
            expectedStageId: expectedExecutionStageId,
            expectedStageAttemptId: expectedExecutionStageAttemptId,
            actor: { agentId: actorAgentId ?? null, userId: actorUserId ?? null },
          });
        }
        if (changesPrivacy) {
          // Privacy inherited through task ancestry can authorize saved notices
          // on descendants as well as this task.
          await notifyChatInboundWakeNotices(tx, { companyId: receiptExisting.companyId });
          const nextProjectId = issueData.projectId !== undefined ? issueData.projectId : receiptExisting.projectId;
          const [privacyProject] = nextProjectId ? await tx.select().from(projects)
            .where(and(eq(projects.id, nextProjectId), eq(projects.companyId, existing.companyId))) : [];
          if (privacyProject?.visibility === "private") {
            if (issueData.visibility === "open") {
              if (!privacyProject.personalOwnerUserId) throw unprocessable("Move this task out of its private project before making it public");
              patch.projectId = null;
            } else {
              patch.visibility = "private";
              patch.privacyRootIssueId = receiptExisting.privacyRootIssueId ?? receiptExisting.id;
            }
          }
          const nextChannelId = issueData.channelId !== undefined ? issueData.channelId : receiptExisting.channelId;
          const [privacyChannel] = nextChannelId ? await tx.select({ visibility: channels.visibility }).from(channels)
            .where(and(eq(channels.id, nextChannelId), eq(channels.companyId, existing.companyId))) : [];
          if (issueData.channelId && !privacyChannel) throw notFound("Channel not found");
          if (privacyChannel?.visibility === "private") {
            if (issueData.visibility === "open") {
              throw unprocessable("Move this task out of its private channel before making it public");
            }
            patch.visibility = "private";
            patch.privacyRootIssueId = receiptExisting.privacyRootIssueId ?? receiptExisting.id;
          }
          const privacyParentId = privacySourceParentId
            ?? (issueData.parentId !== undefined ? issueData.parentId : receiptExisting.privacyParentIssueId);
          const [privacyParent] = privacyParentId ? await tx.select().from(issues)
            .where(and(eq(issues.id, privacyParentId), eq(issues.companyId, existing.companyId))) : [];
          patch.privacyParentIssueId = privacyParent?.id ?? null;
          if (
            privacyParent &&
            (privacyParent.visibility === "private" ||
              (privacyParent.projectId &&
                await tx
                  .select({ id: projects.id })
                  .from(projects)
                  .where(and(eq(projects.id, privacyParent.projectId), eq(projects.visibility, "private")))
                  .limit(1)
                  .then((rows: Array<{ id: string }>) => rows.length > 0)) ||
              (privacyParent.channelId &&
                await tx
                  .select({ id: channels.id })
                  .from(channels)
                  .where(
                    and(
                      eq(channels.id, privacyParent.channelId),
                      eq(channels.companyId, existing.companyId),
                      eq(channels.visibility, "private"),
                    ),
                  )
                  .limit(1)
                  .then((rows: Array<{ id: string }>) => rows.length > 0)))
          ) {
            if (issueData.visibility === "open") throw unprocessable("A task cannot be made public while it inherits private access");
            patch.visibility = "private";
            patch.privacyRootIssueId = privacyParent.privacyRootIssueId ?? privacyParent.id;
          } else if (issueData.visibility === "private" && !patch.privacyRootIssueId) {
            patch.privacyRootIssueId = receiptExisting.id;
          }
        }
        const effectiveNextProjectId = patch.projectId !== undefined ? patch.projectId : receiptExisting.projectId;
        if (effectiveNextProjectId !== receiptExisting.projectId && !explicitWorkspaceFieldsChanged) {
          Object.assign(
            patch,
            await executionWorkspaceService(tx as unknown as Db).reconcileProjectWorkspaceForProjectMove(
              {
                companyId: receiptExisting.companyId,
                task: receiptExisting,
                nextProjectId: effectiveNextProjectId ?? null,
                assigneeAgentId: nextAssigneeAgentId,
                assigneeAdapterOverrides:
                  issueData.assigneeAdapterOverrides !== undefined
                    ? issueData.assigneeAdapterOverrides
                    : receiptExisting.assigneeAdapterOverrides,
                executionPolicy:
                  issueData.executionPolicy !== undefined
                    ? issueData.executionPolicy
                    : receiptExisting.executionPolicy,
                isolatedWorkspacesEnabled,
              },
              tx,
            ),
          );
        }
        if (actorAgentId && actorRunId) {
          // Recheck under a run lock: a request admitted before Stop must not
          // commit a late Done after cancellation revoked its credentials.
          const actorRun = await assertAgentRunWriteAllowed(tx, receiptExisting.companyId, {
            agentId: actorAgentId, runId: actorRunId, stopId: actorRunStopId, source: actorAuthSource,
          });
          assertHandedOffRunTaskOwnership(actorRun, receiptExisting);
        }
        if (blockedByIssueIds !== undefined) {
          await assertOnboardingFirstTaskDependenciesAllowed(tx as Db, {
            companyId: receiptExisting.companyId,
            actorAgentId,
            actorRunId,
            blockedByIssueIds,
            parentIssueId: receiptExisting.parentId,
          });
        }
        if (actorAgentId && patch.status === "done") {
          const [review] = await tx.select({ id: toolActionRequests.id }).from(toolActionRequests).where(and(eq(toolActionRequests.companyId, existing.companyId), eq(toolActionRequests.issueId, id), inArray(toolActionRequests.status, ["pending", "approved", "executing"]))).limit(1);
          if (review) throw conflict("This task is waiting for a connection review. Finish unrelated work, then yield in_review without retrying the governed call.", { code: "tool_review_pending", actionRequestId: review.id });
        }

        const [previousEnrichedForLabels, previousRelationSummaries] = await Promise.all([
          nextLabelIds !== undefined
            ? withIssueLabels(tx, [receiptExisting], { omitWatchdog: true })
            : Promise.resolve([] as IssueWithLabels[]),
          blockedByIssueIds !== undefined
            ? getIssueRelationSummaryMap(existing.companyId, [id], tx)
            : Promise.resolve(new Map<string, IssueRelationSummaryMap>()),
        ]);
        const defaultCompanyGoal = await getDefaultCompanyGoal(tx, existing.companyId);
        const [currentProjectGoalId, nextProjectGoalId] = await Promise.all([
          getProjectDefaultGoalId(tx, existing.companyId, existing.projectId),
          getProjectDefaultGoalId(
            tx,
            existing.companyId,
            issueData.projectId !== undefined
              ? issueData.projectId
              : existing.projectId,
          ),
        ]);

        if (typeof issueData.goalId === "string" && issueData.goalId.trim().length > 0) {
          const [ownedGoal] = await tx
            .select({ id: goals.id })
            .from(goals)
            .where(and(eq(goals.id, issueData.goalId), eq(goals.companyId, existing.companyId)))
            .limit(1);
          if (!ownedGoal) {
            throw unprocessable("Goal must belong to this company");
          }
        }

        patch.goalId = resolveNextIssueGoalId({
          currentProjectId: existing.projectId,
          currentGoalId: existing.goalId,
          currentProjectGoalId,
          projectId: issueData.projectId,
          goalId: issueData.goalId,
          projectGoalId: nextProjectGoalId,
          defaultGoalId: defaultCompanyGoal?.id ?? null,
        });
        const lockedNextAssigneeAgentId =
          patch.assigneeAgentId !== undefined
            ? patch.assigneeAgentId
            : receiptExisting.assigneeAgentId;
        const lockedNextAssigneeUserId =
          patch.assigneeUserId !== undefined
            ? patch.assigneeUserId
            : receiptExisting.assigneeUserId;
        const lockedNextStatus = patch.status ?? receiptExisting.status;
        const claimedResponsibleUserId = resolveResponsibleUserIdForAssignmentUpdate({
          previousAssigneeAgentId: receiptExisting.assigneeAgentId,
          previousAssigneeUserId: receiptExisting.assigneeUserId,
          nextAssigneeAgentId: lockedNextAssigneeAgentId ?? null,
          nextAssigneeUserId: lockedNextAssigneeUserId ?? null,
          nextStatus: lockedNextStatus,
          previousResponsibleUserId: receiptExisting.responsibleUserId,
          explicitResponsibleUserId: issueData.responsibleUserId,
          actorUserId,
          actorAgentId,
          conversationAgentId: receiptExisting.conversationAgentId,
          originKind: receiptExisting.originKind,
          workflowControlledAssignment,
        });
        if (claimedResponsibleUserId !== undefined) {
          patch.responsibleUserId = claimedResponsibleUserId;
        }
        if (expectedPersonalProjectResponsibleUserId !== undefined) {
          const lockedResponsibleUserId =
            claimedResponsibleUserId !== undefined
              ? claimedResponsibleUserId
              : (issueData.responsibleUserId !== undefined
                  ? issueData.responsibleUserId
                  : receiptExisting.responsibleUserId);
          if (
            receiptExisting.projectId !== null ||
            (lockedResponsibleUserId !== null &&
              lockedResponsibleUserId !== expectedPersonalProjectResponsibleUserId)
          ) {
            throw conflict(
              "Task assignment or project changed while resolving personal private project",
            );
          }
        }
        if ((issueData.assigneeAgentId !== undefined && issueData.assigneeAgentId !== receiptExisting.assigneeAgentId)
          || (issueData.assigneeUserId !== undefined && issueData.assigneeUserId !== receiptExisting.assigneeUserId)) {
          patch.statusVersion = sql`${issues.statusVersion} + 1` as unknown as number;
          // Invalidate human direction at the common assignment boundary, including
          // plugin/service writes that do not go through HTTP run cancellation.
          // Keep the requester attribution for audit; cancellation revokes its use.
          const affectedWakes = await tx.select({ agentId: agentWakeupRequests.agentId }).from(agentWakeupRequests).where(and(
            eq(agentWakeupRequests.companyId, receiptExisting.companyId), eq(agentWakeupRequests.requestedByActorType, "user"),
            sql`(${sql.raw(finishedIdleWake("agent_wakeup_requests"))}) IS NOT TRUE`,
            sql`coalesce(${agentWakeupRequests.payload}->>'issueId', ${agentWakeupRequests.payload}->>'taskId',
              ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'issueId',
              ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'taskId') = ${id}`,
          )).for("update");
          for (const agentId of new Set<string>(affectedWakes.map((wake: { agentId: string }) => wake.agentId)))
            await notifyStrandedAgentStatus(tx, { companyId: receiptExisting.companyId, agentId });
          await notifyChatInboundWakeNotices(tx, { companyId: receiptExisting.companyId });
          await tx.update(agentWakeupRequests).set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
            .where(and(eq(agentWakeupRequests.companyId, receiptExisting.companyId),
              eq(agentWakeupRequests.requestedByActorType, "user"),
              sql`coalesce(${agentWakeupRequests.payload}->>'issueId', ${agentWakeupRequests.payload}->>'taskId',
                ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'issueId',
                ${agentWakeupRequests.payload}->'_paperclipWakeContext'->>'taskId') = ${id}`));
        }
        // Reasserting Blocked or changing its blockers is a fresh decision even
        // when the status string stays the same. Invalidate recovery's prior
        // status receipt without treating comment recency as blocking intent.
        if (receiptExisting.status === "blocked" &&
            (issueData.status === "blocked" ||
              (issueData.status === undefined &&
                (blockedByIssueIds !== undefined || issueData.unblockDescriptor !== undefined)))) {
          patch.statusVersion = sql`${issues.statusVersion} + 1` as unknown as number;
        }
        if (patch.status !== undefined || patch.completedAt !== undefined || patch.cancelledAt !== undefined) {
          await notifyNativeHarnessBackupExpiration(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if ((patch.status !== undefined && patch.status !== receiptExisting.status)
          || patch.completedAt !== undefined || patch.cancelledAt !== undefined
          || issueData.parentId !== undefined || issueData.executionWorkspaceId !== undefined) {
          await notifyTerminalWorkspaceWork(tx, `issue:${id}`);
          if (issueData.parentId !== undefined && receiptExisting.parentId && receiptExisting.parentId !== issueData.parentId) {
            await notifyTerminalWorkspaceWork(tx, `issue:${receiptExisting.parentId}`);
          }
        }
        await notifyIssueAttentionRetentionWork(tx, { companyId: receiptExisting.companyId, issueId: id, parentId: patch.parentId, originKind: patch.originKind, originId: patch.originId });
        if (patch.status !== undefined || patch.hiddenAt !== undefined) {
          await notifyMergeConfirmationWork(tx, { companyId: receiptExisting.companyId, issueId: id });
          const prevTerminal = receiptExisting.status === "done" || receiptExisting.status === "cancelled";
          const nextStatus = typeof patch.status === "string" ? patch.status : receiptExisting.status;
          const nextTerminal = nextStatus === "done" || nextStatus === "cancelled";
          if (prevTerminal !== nextTerminal || patch.hiddenAt !== undefined) {
            const mentionedObjects = await tx.selectDistinct({ objectId: externalObjectMentions.objectId })
              .from(externalObjectMentions)
              .where(and(
                eq(externalObjectMentions.companyId, receiptExisting.companyId),
                eq(externalObjectMentions.sourceIssueId, id),
                isNotNull(externalObjectMentions.objectId),
              ));
            for (const mention of mentionedObjects) {
              await notifyExternalObjectRefresh(tx, receiptExisting.companyId, mention.objectId!);
            }
          }
        }
        if (patch.status !== undefined || patch.assigneeAgentId !== undefined || patch.assigneeUserId !== undefined
          || patch.hiddenAt !== undefined || patch.conversationAgentId !== undefined || patch.parentId !== undefined
          || patch.executionState !== undefined || patch.executionRunId !== undefined || patch.checkoutRunId !== undefined
          || blockedByIssueIds !== undefined) {
          // A moved task can unblock its old parent, whose rows do not change.
          await notifyRunDispatch(tx, patch.parentId !== undefined && patch.parentId !== receiptExisting.parentId
            ? { companyId: receiptExisting.companyId, everyTask: true } : { companyId: receiptExisting.companyId, issueId: id });
          await notifyDeferredExecutionEligibility(tx, { companyId: receiptExisting.companyId });
          await notifyActiveRunSilence(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
          await notifyRoutineExecutionStatus(tx, id);
        }
        if (patch.monitorNextCheckAt !== undefined || (receiptExisting.monitorNextCheckAt &&
          (patch.status !== undefined || patch.assigneeAgentId !== undefined || patch.assigneeUserId !== undefined))) {
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        }
        if (patch.status === "done" || patch.status === "cancelled") {
          await notifyDecisionTargetWork(tx, `issue:${id}`);
        }
        if ((patch.status !== undefined && patch.status !== receiptExisting.status) ||
            (patch.assigneeAgentId !== undefined && patch.assigneeAgentId !== receiptExisting.assigneeAgentId) ||
            (patch.executionState !== undefined && parseObject(receiptExisting.executionState).status === "pending" &&
              parseObject(patch.executionState).status !== "pending")) {
          await notifyChatResponseAvailability(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.status !== undefined && patch.status !== receiptExisting.status) {
          await notifyChatInboundWakeNotices(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.hiddenAt === null && receiptExisting.hiddenAt !== null) {
          await notifyChatRunMilestones(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.hiddenAt !== undefined || patch.harnessKind !== undefined || patch.conversationAgentId !== undefined) {
          await notifyApprovalWork(tx, receiptExisting.companyId);
        }
        if ((patch.status !== undefined && patch.status !== receiptExisting.status)
          || (patch.assigneeAgentId !== undefined && patch.assigneeAgentId !== receiptExisting.assigneeAgentId)
          || (patch.executionRunId !== undefined && patch.executionRunId !== receiptExisting.executionRunId)
          || (patch.checkoutRunId !== undefined && patch.checkoutRunId !== receiptExisting.checkoutRunId)) {
          await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.status !== undefined || patch.executionState !== undefined || patch.executionRunId !== undefined
          || patch.monitorNextCheckAt !== undefined || patch.hiddenAt !== undefined || patch.originKind !== undefined
          || patch.originId !== undefined || patch.conversationAgentId !== undefined || patch.assigneeAgentId !== undefined
          || patch.assigneeUserId !== undefined || blockedByIssueIds !== undefined) {

          const affectsDependents = patch.status !== undefined && patch.status !== receiptExisting.status
            && (patch.status === "done" || receiptExisting.status === "done");
          await notifyExternalConversationSettlement(tx, { companyId: receiptExisting.companyId,
            issueId: affectsDependents ? undefined : id });
        }
        if (patch.status !== undefined || patch.statusVersion !== undefined || patch.executionState !== undefined
          || patch.executionRunId !== undefined || patch.checkoutRunId !== undefined
          || patch.assigneeAgentId !== undefined || patch.assigneeUserId !== undefined || blockedByIssueIds !== undefined) {
          await notifyNativeRecoveryNotices(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyNativeRunProjection(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyNativeResultCommit(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyNativeWorkspaceFinalization(tx, { companyId: receiptExisting.companyId, issueId: id });
          await notifyNativeStatusReassessment(tx, { companyId: receiptExisting.companyId, issueId: id });
        }
        if (patch.originKind !== undefined || patch.originRunId !== undefined || patch.originId !== undefined) {
          await notifyRoutineExecutionStatus(tx, id);
        }
        const updated = await tx
          .update(issues)
          .set(patch)
          .where(idPredicate)
          .returning()
          .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
        if (!updated) return null;
        if (explicitWorkspaceFieldsChanged && workspaceSelectionActor && updated.workspaceBindingRevision !== receiptExisting.workspaceBindingRevision) {
          await executionWorkspaceService(tx as unknown as Db).assertTaskWorkspaceUpdateAccess({
            task: updated, actor: workspaceSelectionActor,
          }, tx);
        }
        if (issueData.description !== undefined) await attachOwnedDraftImages(tx, updated, updated.description,
          { userId: actorUserId, agentId: actorAgentId });
        if (changesPrivacy && updated.visibility === "private") {
          // Creation and tree changes hold the same company lock. No child can
          // slip into the tree between discovering descendants and protecting them.
          const protectedRows = await tx.execute(sql`with recursive descendants as (
            select i.id, i.parent_id, i.privacy_parent_issue_id from issues i
              where i.id = ${updated.id} and i.company_id = ${updated.companyId}
            union
            select i.id, i.parent_id, i.privacy_parent_issue_id from issues i join descendants p
              on i.parent_id = p.id or i.privacy_parent_issue_id = p.id
              where i.company_id = ${updated.companyId}
          ) update issues i set visibility = 'private',
              privacy_root_issue_id = ${updated.privacyRootIssueId ?? updated.id},
              privacy_parent_issue_id = coalesce(i.privacy_parent_issue_id, i.parent_id), updated_at = now()
            from descendants d where i.id = d.id and i.id <> ${updated.id} returning i.id`);
          if (protectedRows.length) {
            const descendants = await tx.select().from(issues).where(inArray(issues.id, protectedRows.map((row: { id: string }) => row.id)));
            for (const descendant of descendants) await ensureAssignmentIssueAccessGrant(tx, descendant, null, {
              agentId: actorAgentId ?? null, userId: actorUserId ?? null,
            });
          }
        }
        await ensureAssignmentIssueAccessGrant(tx, updated, receiptExisting, {
          agentId: actorAgentId ?? null,
          userId: actorUserId ?? null,
        });
        await ensurePreviousResponsibleUserAccessGrant(tx, updated, receiptExisting, {
          agentId: actorAgentId ?? null,
          userId: actorUserId ?? null,
        });
        await recordChatCompletion(tx, receiptExisting, updated);
        // An operator explicitly choosing a disposition owns that decision,
        // including choosing In Review while the conversation is Idle.
        if (actorUserId && issueData.status !== undefined) {
          await tx.update(chatConversations).set({ state: "active", updatedAt: new Date() })
            .where(and(eq(chatConversations.companyId, updated.companyId), eq(chatConversations.issueId, updated.id),
              eq(chatConversations.state, "waiting"), sql`exists (select 1 from chat_endpoints e
                where e.id = ${chatConversations.endpointId} and e.company_id = ${chatConversations.companyId} and e.provider = 'slack')`));
        }
        if (updated.assigneeAgentId !== existing.assigneeAgentId || updated.assigneeUserId !== existing.assigneeUserId) {
          const { issueThreadInteractionService } = await import("./issue-thread-interactions.js");
          await issueThreadInteractionService(tx).expireConnectionIntentsForOwnershipChange(updated);
        }
        if (existing.status !== updated.status) {
          if (
            (existing.status === "done" || existing.status === "cancelled") &&
            updated.status !== "done" &&
            updated.status !== "cancelled"
          ) {
            const terminalWorkspaces = await tx
              .select({ id: executionWorkspaces.id })
              .from(executionWorkspaces)
              .where(
                and(
                  eq(executionWorkspaces.companyId, updated.companyId),
                  eq(executionWorkspaces.sourceIssueId, updated.id),
                  eq(executionWorkspaces.status, "archived"),
                  like(executionWorkspaces.cleanupReason, "issue_terminal%"),
                ),
              );
            for (const workspace of terminalWorkspaces) {
              await logActivity(tx as unknown as Db, {
                companyId: updated.companyId,
                actorType: actorAgentId
                  ? "agent"
                  : actorUserId
                    ? "user"
                    : "system",
                actorId: actorAgentId ?? actorUserId ?? "issue_service",
                agentId: actorAgentId ?? null,
                action: "execution_workspace.source_issue_reopened",
                entityType: "execution_workspace",
                entityId: workspace.id,
                details: {
                  sourceIssueId: updated.id,
                  previousIssueStatus: existing.status,
                  nextIssueStatus: updated.status,
                  workspaceAction: "left_archived",
                },
              });
            }
          }
          if (updated.status === "done" || updated.status === "cancelled") {
            // Every terminal transition funnels through here, including direct
            // service callers (tree control, recovery)
            // that never touch the HTTP routes. Governed cards expire; ordinary
            // historical questions remain answerable after completion.
            // Dynamic import breaks the module
            // cycle (issue-thread-interactions.js imports issueService).
            const { issueThreadInteractionService } =
              await import("./issue-thread-interactions.js");
            // Stop live question requests independently of card expiry. A
            // historical question retained in the feed must not keep its
            // source run waiting after the task closes.
            const pendingQuestions = await tx
              .select()
              .from(issueThreadInteractions)
              .where(and(
                eq(issueThreadInteractions.companyId, updated.companyId),
                eq(issueThreadInteractions.issueId, updated.id),
                eq(issueThreadInteractions.kind, "ask_user_questions"),
                eq(issueThreadInteractions.status, "pending"),
              ));
            const expiredInteractions = await issueThreadInteractionService(
              tx,
            ).expirePendingInteractionsForTerminalIssue(updated, {
              agentId: actorAgentId ?? null,
              userId: actorUserId ?? null,
            });
            const {
              nativeQuestionCancellationIdentity,
              requestNativeQuestionRunCancellation,
            } = await import("./native-runtime/native-question-bridge.js");
            for (const interaction of pendingQuestions) {
              const nativeQuestion =
                nativeQuestionCancellationIdentity(interaction);
              if (nativeQuestion) {
                if (dbOrTx !== db && !postCommitActions) {
                  throw new Error(
                    "Terminal native question updates in an external transaction require a post-commit action queue",
                  );
                }
                const runId = await requestNativeQuestionRunCancellation(
                  tx,
                  nativeQuestion,
                  { kind: "issue_terminal", issueStatus: updated.status },
                );
                if (runId) {
                  queuedPostCommitActions.push({
                    type: "cancel_native_question_run",
                    runId,
                    issueId: updated.id,
                    issueStatus: updated.status,
                  });
                }
              }
            }
            for (const interaction of expiredInteractions) {
              await logActivity(tx as unknown as Db, {
                companyId: updated.companyId,
                actorType: actorAgentId
                  ? "agent"
                  : actorUserId
                    ? "user"
                    : "system",
                actorId: actorAgentId ?? actorUserId ?? "issue_service",
                agentId: actorAgentId ?? null,
                action: "issue.thread_interaction_expired",
                entityType: "issue",
                entityId: updated.id,
                details: {
                  identifier: updated.identifier ?? null,
                  interactionId: interaction.id,
                  interactionKind: interaction.kind,
                  interactionStatus: interaction.status,
                  source: "issue.status_transition.issue_closed",
                  result: interaction.result ?? null,
                },
              });
            }
          }
        }
        if (nextLabelIds !== undefined) {
          const explicitTagKeys = kvLabelsPatch
            ? new Set(
                Object.entries(kvLabelsPatch)
                  .filter(([, value]) => value === "")
                  .map(([key]) => key),
              )
            : undefined;
          updated.kvLabels = await syncIssueLabels(
            updated.id,
            existing.companyId,
            nextLabelIds,
            tx,
            {
              currentKvLabels: updated.kvLabels ?? {},
              preserveTagKeys: explicitTagKeys,
            },
          );
          if (explicitTagKeys && explicitTagKeys.size > 0) {
            await syncLegacyIssueLabelsFromKv(
              updated.id,
              existing.companyId,
              updated.kvLabels ?? {},
              tx,
            );
          }
        } else if (kvLabelsPatch !== undefined) {
          await syncLegacyIssueLabelsFromKv(
            updated.id,
            existing.companyId,
            updated.kvLabels ?? {},
            tx,
          );
        }
        if (blockedByIssueIds !== undefined) {
          await syncBlockedByIssueIds(
            updated.id,
            existing.companyId,
            blockedByIssueIds,
            {
              agentId: actorAgentId ?? null,
              userId: actorUserId ?? null,
            },
            tx,
          );
        }
        const enteredBlocked = updated.status === "blocked" && receiptExisting.status !== "blocked";
        emitTaskStatusTransitionAfterCommit({
          companyId: updated.companyId,
          taskId: updated.id,
          previousStatus: receiptExisting.status,
          nextStatus: updated.status,
          parentId: updated.parentId,
          conversationAgentId: updated.conversationAgentId,
          actorAgentId,
          actorUserId,
          unblockDescriptor: updated.unblockDescriptor,
          taskCreatedByUserId: updated.createdByUserId,
          taskResponsibleUserId: updated.responsibleUserId,
          runOwnerUserId: actorUserId,
          hasOpenBlockers: enteredBlocked && await hasUnfinishedBlockers(tx, updated),
        });
        if (
          issueData.executionWorkspaceSettings !== undefined &&
          nextExecutionWorkspaceId &&
          nextExecutionWorkspacePreference === "reuse_existing"
        ) {
          const workspace = await tx
            .select({
              id: executionWorkspaces.id,
              metadata: executionWorkspaces.metadata,
            })
            .from(executionWorkspaces)
            .where(
              and(
                eq(executionWorkspaces.id, nextExecutionWorkspaceId),
                eq(executionWorkspaces.companyId, existing.companyId),
              ),
            )
            .then(
              (rows: Array<{ id: string; metadata: unknown }>) =>
                rows[0] ?? null,
            );
          if (workspace) {
            await tx
              .update(executionWorkspaces)
              .set({
                metadata: mergeExecutionWorkspaceConfig(
                  (workspace.metadata as Record<string, unknown> | null) ??
                    null,
                  buildReusedExecutionWorkspaceConfigPatchFromIssueSettings(
                    nextExecutionWorkspaceSettings,
                  ),
                ),
                updatedAt: new Date(),
              })
              .where(eq(executionWorkspaces.id, workspace.id));
          }
        }
        const [enriched] =
          omitLabelsAndWatchdog && nextLabelIds === undefined
            ? [
                (({ claimTokenHash: _omittedClaimTokenHash, ...rest }) => ({
                  ...rest,
                  kvLabels: updated.kvLabels ?? {},
                }))(updated) as unknown as IssueWithLabels,
              ]
            : await withIssueLabels(tx, [updated], {
                omitWatchdog: omitLabelsAndWatchdog,
              });
        if (
          !updated.conversationAgentId &&
          (receiptExisting.status !== updated.status ||
            receiptExisting.priority !== updated.priority ||
            receiptExisting.assigneeAgentId !== updated.assigneeAgentId ||
            receiptExisting.assigneeUserId !== updated.assigneeUserId ||
            receiptExisting.title !== updated.title)
        ) {
          const coordIssueRes = await reconcileDependentsForEntityInTx({
            tx: tx as unknown as Db,
            companyId: updated.companyId,
            issueId: updated.id,
          });
          if (coordIssueRes.newlySatisfiedRecordRequirementIds.length > 0) {
            queuedPostCommitActions.push({
              type: "wake_coordination_dependents",
              companyId: updated.companyId,
              satisfiedRecordRequirementIds: coordIssueRes.newlySatisfiedRecordRequirementIds,
            });
          }
        }
        const nextBlockedByIssueIds =
          blockedByIssueIds === undefined
            ? undefined
            : [...new Set(blockedByIssueIds)].sort();
        const changes = buildIssueChanges(
          receiptExisting as unknown as Record<string, unknown>,
          updated as unknown as Record<string, unknown>,
          {
            ...(nextLabelIds !== undefined
              ? {
                  labelIds: {
                    from: previousEnrichedForLabels[0]?.labelIds ?? [],
                    to: enriched.labelIds,
                  },
                }
              : {}),
            ...(nextBlockedByIssueIds !== undefined
              ? {
                  blockedByIssueIds: {
                    from: (
                      previousRelationSummaries.get(id)?.blockedBy ?? []
                    ).map((relation: any) => relation.id),
                    to: nextBlockedByIssueIds,
                  },
                }
              : {}),
          },
        );
        if (
          (issueData.status === "done" || issueData.status === "cancelled") &&
          existing.status !== issueData.status &&
          existing.originKind ===
            RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation
        ) {
          const parsedIncident = parseIssueGraphLivenessIncidentKey(
            existing.originId,
          );
          if (
            parsedIncident?.issueId &&
            parsedIncident.companyId === existing.companyId
          ) {
            await notifyExternalConversationSettlement(tx, { companyId: existing.companyId, issueId: parsedIncident.issueId });
            await tx
              .delete(issueRelations)
              .where(
                and(
                  eq(issueRelations.companyId, existing.companyId),
                  eq(issueRelations.issueId, existing.id),
                  eq(issueRelations.relatedIssueId, parsedIncident.issueId),
                  eq(issueRelations.type, "blocks"),
                ),
              );
          }
        }
        if (
          actorUserId &&
          receiptExisting.status !== "done" &&
          updated.status === "done"
        ) {
          if (dbOrTx !== db && !postCommitActivityPublications) {
            throw new Error(
              "Human completion in an external transaction requires a post-commit activity queue",
            );
          }
          const now = new Date();
          const archiveState = await archiveInbox(
            updated.companyId,
            updated.id,
            actorUserId,
            now,
            undefined,
            tx,
          );
          const { publication } = await persistActivity(tx as unknown as Db, {
            companyId: updated.companyId,
            actorType: "user",
            actorId: actorUserId,
            action: "issue.inbox_archived",
            entityType: "issue",
            entityId: updated.id,
            details: {
              userId: actorUserId,
              archivedAt: archiveState.archivedAt,
              targetResolvedFrom: "responsible_user",
              source: "issue_status_done",
            },
          });
          activityPublications.push(publication);
        }
        const responseBase = omitLabelsAndWatchdog
          ? (({ labels: _labels, labelIds: _labelIds, watchdog: _watchdog, ...rest }) => rest)(enriched)
          : enriched;
        return {
          ...responseBase,
          ...(nextBlockedByIssueIds !== undefined
            ? { blockedByIssueIds: nextBlockedByIssueIds }
            : {}),
          changes,
        };
      };

      // The update locks the task row and then the actor's run row. Run-side
      // writers can hold the run row and wait on the task, so PostgreSQL may
      // pick this transaction as a deadlock victim. It rolled back entirely,
      // so run it again from the request's own state.
      const patchBeforeUpdate = { ...patch };
      const queuedPublicationCount = activityPublications.length;
      const queuedPostCommitActionCount = queuedPostCommitActions.length;
      const result = await (dbOrTx === db
        ? retryDeadlockVictim((attempt) => {
          if (attempt > 1) {
            for (const key of Object.keys(patch)) delete patch[key as keyof typeof patch];
            Object.assign(patch, patchBeforeUpdate);
            activityPublications.length = queuedPublicationCount;
            queuedPostCommitActions.length = queuedPostCommitActionCount;
          }
          return db.transaction(runUpdate);
        })
        : runUpdate(dbOrTx));
      if (dbOrTx === db && !postCommitActivityPublications) {
        for (const publication of ownedActivityPublications)
          publishActivity(publication);
      }
      if (dbOrTx === db && !postCommitActions) {
        await executeIssuePostCommitActions(db, ownedPostCommitActions);
      }
      return result ? withParentAdjustment(result, parentAdjustment) : result;
    },

    clearExecutionWorkspaceEnvironmentSelection: async (
      companyId: string,
      environmentId: string,
    ) => {
      const rows = await db
        .select({
          id: issues.id,
          executionWorkspaceSettings: issues.executionWorkspaceSettings,
        })
        .from(issues)
        .where(eq(issues.companyId, companyId));

      let cleared = 0;
      for (const row of rows) {
        const settings = parseIssueExecutionWorkspaceSettings(
          row.executionWorkspaceSettings,
          { includeEnvironmentId: true },
        );
        if (settings?.environmentId !== environmentId) continue;

        await db.transaction(async tx => {
          await tx
          .update(issues)
          .set({
            executionWorkspaceSettings: {
              ...settings,
              environmentId: null,
            },
            updatedAt: new Date(),
          })
          .where(eq(issues.id, row.id));
        });
        cleared += 1;
      }

      return cleared;
    },
  };
}
