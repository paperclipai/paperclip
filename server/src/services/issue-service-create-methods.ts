import type { Db } from "@paperclipai/db";
import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { currentPluginInteractionOrigin } from "./plugin-interaction-context.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyIssueAttentionRetentionWork } from "./retention-work-notifications.js";
import { notifyRoutineExecutionStatus } from "./routine-execution-status-notifications.js";
import { assertOnboardingFirstTaskCreationAllowed } from "./onboarding-first-task-admission.js";
import { deriveProjectDefaultWorkspaceBinding } from "./project-move-workspace-reconciliation.js";
import { evaluateAssigneeProjectStorageCompatibility, resolveEffectiveStorageProjectId } from "./task-assignee-storage-compatibility.js";
import { type AuthorizationActor, executionWorkspaceReadSqlCondition, projectReadSqlCondition } from "./authorization.js";
import { assertExecutionWorkspaceRecordAccess, assertTaskWorkspaceSourceProjectAccess } from "./task-workspace-access.js";
import { type TaskWorkspaceSelection, type TaskWorkspaceIntent } from "@paperclipai/shared";
import { executionWorkspaceService } from "./execution-workspaces.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { recordChatHandoff, recordAcceptedChatHandoff, lockAcceptedChatHandoffSource } from "./chat-completion-delivery.js";
import { documentService } from "./documents.js";
import { emitTaskCreatedAfterCommit } from "./product-telemetry.js";
import { loadRunBoundIssue } from "./issue-creation-source.js";
import type { IssueParentAdjustment } from "@paperclipai/shared";
import { confirmPlacement, resolveNewTaskParent, withParentAdjustment, type IssueParentDepthPolicy } from "./issue-hierarchy.js";
import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, isNull, notInArray, sql } from "drizzle-orm";
import { agents, channels, companies, goals, heartbeatRuns, executionWorkspaces, issueAccessGrants, issueCreateIdempotencyKeys, issues, projectWorkspaces, projects } from "@paperclipai/db";
import { clampIssueRequestDepth, deriveDefaultIssueScope, isUuidLike } from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { defaultIssueExecutionWorkspaceSettingsForProject, gateProjectExecutionWorkspacePolicy, parseProjectExecutionWorkspacePolicy } from "./execution-workspace-policy.js";
import { buildIndependentTaskWorkspaceSettings, isAncestorExecutionWorkspace, loadAncestorIssueIds, mergeExplicitWorkspaceSettings } from "./task-workspace-lineage.js";
import { buildInitialIssueMonitorFields, normalizeIssueExecutionPolicy } from "./issue-execution-policy.js";
import { assertQualityReviewPolicyReuse, requiredQualityReview } from "./required-quality-review.js";
import { resolveIssueGoalId } from "./issue-goal-fallback.js";
import { getDefaultCompanyGoal } from "./goals.js";
import { assertAssignableAgent } from "./agent-assignability.js";
import { getActorTeamIds } from "./authorization-read-scope.js";
import { isAgentPositivelyLowTrust, teamContainsStandardTrustAgents } from "./low-trust-privacy.js";
import { upsertIssueWatchdogForIssue } from "./task-watchdogs.js";
import { ensurePersonalPrivateProject } from "./projects.js";
import { secretSafeTaskTitle } from "./task-title-secrets.js";
import { ensureAssignmentIssueAccessGrant, attachOwnedDraftImages } from "./issue-blocker-attention.js";
import type { instanceSettingsService } from "./instance-settings.js";
import type { IssueWithLabels } from "./issue-service-list-methods.js";
import type { IssueRelationSummaryMap } from "./issue-service-update-methods.js";

export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type IssueCreateInput = Omit<typeof issues.$inferInsert, "companyId" | "title" | "titleNeedsGeneration" | "workspaceSelection" | "originIssueId"> & {
  /** Defaults to `flatten` (agent/automation limit). Board-user routes pass `allow_nested`. */
  parentDepthPolicy?: IssueParentDepthPolicy;
  /**
   * The placed parent the caller authorized. If the tree changed and placement
   * under the privacy-tree lock differs, the create is rejected, not written.
   */
  expectedParentId?: string | null;
  workspaceSelection?: TaskWorkspaceSelection;
  workspaceSelectionSource?: "explicit" | "channel" | "task_default";
  workspaceSelectionActor?: AuthorizationActor;
  /** True when the caller explicitly requested `projectId` rather than inheriting it. */
  projectIdExplicit?: boolean;
  /** True when `createChild` already evaluated assignee storage compatibility. */
  storageCompatibilityChecked?: boolean;
  title?: string;
  generateConversationTitle?: boolean;
  initialPlan?: string | null;
  /** Internal, server-derived provenance for an accepted in-app chat suggestion. */
  conversationHandoff?: { conversationId: string; sessionGeneration: number };
  /** True for explicit chat-to-board handoffs that should default to scope 'board'. */
  isExplicitBoardHandoff?: boolean;
  labelIds?: string[];
  blockedByIssueIds?: string[];
  inheritExecutionWorkspaceFromIssueId?: string | null;
  skipExecutionWorkspaceInheritance?: boolean;
  watchdog?: { agentId: string; instructions?: string | null } | null;
  watchdogActorRunId?: string | null;
  actorRunId?: string | null;
  actorResponsibleUserId?: string | null;
  trustExplicitResponsibleUserId?: boolean;
  idempotencyKey?: string | null;
  allowDuplicate?: boolean;
  assertCanReuseIssue?: (issue: typeof issues.$inferSelect) => Promise<void>;
  onDeduplicated?: (reason: "idempotency_key" | "recent_open_title") => void;
};

type Ctx = {
  ISSUE_CREATE_IDEMPOTENCY_KEY_CLEANUP_BATCH_SIZE: any;
  ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_MS: any;
  assertAssignableUser: (...args: any[]) => Promise<any>;
  assertExecutionTaskParent: (...args: any[]) => Promise<any>;
  assertExplicitPinnedWorktreeIssueRunnable: (...args: any[]) => any;
  assertParentInCompany: (...args: any[]) => Promise<any>;
  assertValidExecutionWorkspace: (...args: any[]) => Promise<any>;
  assertValidProjectWorkspace: (...args: any[]) => Promise<any>;
  db: Db;
  getProjectDefaultGoalId: (...args: any[]) => Promise<any>;
  getWorkspaceInheritanceIssue: (...args: any[]) => Promise<any>;
  instanceSettings: ReturnType<typeof instanceSettingsService>;
  normalizeCreateIssueTitle: (...args: any[]) => any;
  provisionalTitleFromDescription: (...args: any[]) => any;
  resolveResponsibleUserIdForIssueCreate: (...args: any[]) => Promise<any>;
  syncBlockedByIssueIds: (...args: any[]) => Promise<any>;
  syncIssueLabels: (...args: any[]) => Promise<any>;
  withIssueLabels: (...args: any[]) => Promise<IssueWithLabels[]>;
  withIssueRelationSummaries: <T extends { id: string }>(
    companyId: string,
    rows: T[],
    dbOrTx?: any,
  ) => Promise<Array<T & IssueRelationSummaryMap>>;
} & Record<string, any>;

export function createIssueCreateServiceMethods(ctx: Ctx) {
  const { ISSUE_CREATE_IDEMPOTENCY_KEY_CLEANUP_BATCH_SIZE, ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_MS, assertAssignableUser, assertExecutionTaskParent, assertExplicitPinnedWorktreeIssueRunnable, assertParentInCompany, assertValidExecutionWorkspace, assertValidProjectWorkspace, db, getProjectDefaultGoalId, getWorkspaceInheritanceIssue, instanceSettings, normalizeCreateIssueTitle, provisionalTitleFromDescription, resolveResponsibleUserIdForIssueCreate, syncBlockedByIssueIds, syncIssueLabels, withIssueLabels, withIssueRelationSummaries } = ctx;
  return {
    create: async (
      companyId: string,
      data: IssueCreateInput,
      dbOrTx: Db | DbTransaction = db,
    ) => {
      const pluginOrigin = currentPluginInteractionOrigin();
      if (pluginOrigin) data = { ...data, createdByAgentId: pluginOrigin.agentId,
        createdByUserId: null, actorRunId: pluginOrigin.runId ?? data.actorRunId };
      const {
        workspaceSelection: rawWorkspaceSelection,
        workspaceSelectionSource: rawWorkspaceSelectionSource = "explicit",
        workspaceSelectionActor,
        projectIdExplicit,
        storageCompatibilityChecked,
        initialPlan,
        conversationHandoff,
        isExplicitBoardHandoff,
        generateConversationTitle,
        labelIds: inputLabelIds,
        blockedByIssueIds,
        inheritExecutionWorkspaceFromIssueId,
        skipExecutionWorkspaceInheritance,
        watchdog,
        watchdogActorRunId,
        actorRunId,
        actorResponsibleUserId,
        trustExplicitResponsibleUserId,
        idempotencyKey: rawIdempotencyKey,
        allowDuplicate,
        assertCanReuseIssue,
        onDeduplicated,
        parentDepthPolicy = "flatten",
        expectedParentId,
        ...issueData
      } = data;
      // The parent the caller asked for. It still drives provenance, privacy and
      // workspace inheritance when the depth policy places the task elsewhere.
      const requestedParentId = issueData.parentId ?? null;
      let parentAdjustment: IssueParentAdjustment | null = null;
      const explicitTitle = issueData.title?.trim();
      const provisionalTitle = issueData.description
        ? provisionalTitleFromDescription(issueData.description)
        : undefined;
      let resolvedTitle = explicitTitle || provisionalTitle || "";
      if (!resolvedTitle) throw unprocessable("Provide a title or task description");
      const titleNeedsGeneration = !explicitTitle;
      // A prompt prefix is not a task identity: distinct requests can share it.
      const deduplicateByTitle = allowDuplicate === false && !titleNeedsGeneration;
      resolvedTitle = await secretSafeTaskTitle(dbOrTx as Db, {
        companyId, title: resolvedTitle, issueId: requestedParentId,
        runIds: [actorRunId, issueData.originRunId],
      });
      issueData.title = resolvedTitle;
      const isolatedWorkspacesEnabled = (
        await instanceSettings.getExperimental({ db: dbOrTx })
      ).enableIsolatedWorkspaces;
      if (!isolatedWorkspacesEnabled) {
        delete issueData.executionWorkspaceId;
        delete issueData.executionWorkspacePreference;
        delete issueData.executionWorkspaceSettings;
      }
      if (data.assigneeAgentId && data.assigneeUserId) {
        throw unprocessable("Issue can only have one assignee");
      }
      if (issueData.conversationAgentId != null && issueData.scope !== undefined && issueData.scope !== null && issueData.scope !== "chat") {
        throw unprocessable("Conversation issues must have scope 'chat'");
      }
      if (issueData.conversationAgentId == null && issueData.scope === "chat") {
        throw unprocessable("Non-conversation issues cannot have scope 'chat'");
      }
      if (data.assigneeAgentId) {
        await assertAssignableAgent(dbOrTx as Db, companyId, data.assigneeAgentId, {
          kind: "work",
        });
      }
      if (data.assigneeUserId) {
        await assertAssignableUser(companyId, data.assigneeUserId, dbOrTx);
      }
      if (
        data.status === "in_progress" &&
        !data.assigneeAgentId &&
        !data.assigneeUserId
      ) {
        throw unprocessable("in_progress issues require an assignee");
      }
      const persist = async (tx: DbTransaction) => {
        await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
        if (generateConversationTitle) {
          if (!issueData.conversationAgentId || !issueData.conversationUserId) throw unprocessable("Generated chat titles require a conversation");
          const [conversationAgent] = await tx.select({ name: agents.name }).from(agents).where(and(
            eq(agents.companyId, companyId), eq(agents.id, issueData.conversationAgentId),
          ));
          if (!conversationAgent) throw notFound("Conversation agent not found");
          resolvedTitle = `Chat with ${conversationAgent.name}`;
          issueData.title = resolvedTitle;
        }
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${companyId}`}, 0))`);
        await assertAgentInteraction(tx as unknown as Db, {
          companyId, actorAgentId: issueData.createdByAgentId,
          operation: "assign", targetAgentId: issueData.assigneeAgentId,
          assigneeUserId: issueData.assigneeUserId, parentIssueId: requestedParentId,
          texts: [resolvedTitle, issueData.description ?? "", initialPlan ?? ""], lock: true,
        });
        const parentResolution = confirmPlacement(
          await resolveNewTaskParent(tx, companyId, requestedParentId, parentDepthPolicy),
          expectedParentId,
        );
        if (expectedParentId !== undefined && parentResolution.effectiveParentId !== expectedParentId) {
          throw conflict("The task tree changed while this task was checked. Read the tasks again and retry.", {
            code: "issue_parent_placement_changed",
          });
        }
        parentAdjustment = parentResolution.adjustment;
        issueData.parentId = parentResolution.effectiveParentId;
        if (issueData.parentId && issueData.parentId !== requestedParentId) {
          await assertAgentInteraction(tx, { companyId, actorAgentId: issueData.createdByAgentId,
            operation: "edit", issueId: issueData.parentId, lock: true });
        }
        await assertParentInCompany(tx, companyId, issueData.parentId);
        await assertExecutionTaskParent(tx as unknown as Db, companyId, issueData.parentId);
        if (issueData.conversationAgentId && issueData.conversationUserId) {
          const identity = `conversation:${companyId}:${issueData.conversationAgentId}:${issueData.conversationUserId}`;
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity}, 0))`);
          const [existing] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId),
            eq(issues.conversationAgentId, issueData.conversationAgentId), eq(issues.conversationUserId, issueData.conversationUserId)));
          if (existing) {
            const [enriched] = await withIssueLabels(tx, [existing]);
            const [withRelations] = await withIssueRelationSummaries(companyId, [enriched], tx);
            return withRelations;
          }
        }
        const idempotencyKey = rawIdempotencyKey?.trim() || null;
        const normalizedTitle = normalizeCreateIssueTitle(resolvedTitle);
        if (deduplicateByTitle) {
          // A task placed beside its requester dedupes within that requester's
          // follow-ups, not across every requester under the same root.
          const titleScope = parentAdjustment?.applied ? `origin:${requestedParentId}` : (issueData.parentId ?? "root");
          const titleGuardKey = `issue-create:title:${companyId}:${titleScope}:${normalizedTitle}`;
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${titleGuardKey}, 0))`,
          );
        }
        if (idempotencyKey) {
          const idempotencyGuardKey = `issue-create:idempotency:${companyId}:${idempotencyKey}`;
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${idempotencyGuardKey}, 0))`,
          );
        }

        let existingIssue: typeof issues.$inferSelect | undefined;
        let deduplicationReason:
          "idempotency_key" | "recent_open_title" | null = null;
        if (idempotencyKey) {
          const idempotencyKeyRetentionCutoff = new Date(
            Date.now() - ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_MS,
          );
          await tx.execute(sql`
            delete from ${issueCreateIdempotencyKeys}
            where ${issueCreateIdempotencyKeys.id} in (
              select ${issueCreateIdempotencyKeys.id}
              from ${issueCreateIdempotencyKeys}
              where ${issueCreateIdempotencyKeys.companyId} = ${companyId}
                and ${issueCreateIdempotencyKeys.createdAt} < ${idempotencyKeyRetentionCutoff.toISOString()}::timestamptz
              order by ${issueCreateIdempotencyKeys.createdAt} asc, ${issueCreateIdempotencyKeys.id} asc
              limit ${ISSUE_CREATE_IDEMPOTENCY_KEY_CLEANUP_BATCH_SIZE}
            )
          `);

          [existingIssue] = await tx
            .select()
            .from(issueCreateIdempotencyKeys)
            .innerJoin(
              issues,
              eq(issueCreateIdempotencyKeys.issueId, issues.id),
            )
            .where(
              and(
                eq(issueCreateIdempotencyKeys.companyId, companyId),
                eq(issueCreateIdempotencyKeys.idempotencyKey, idempotencyKey),
              ),
            )
            .limit(1)
            .then((rows) => rows.map((row) => row.issues));
          if (existingIssue) deduplicationReason = "idempotency_key";
        }
        if (!existingIssue && deduplicateByTitle) {
          [existingIssue] = await tx
            .select()
            .from(issues)
            .where(
              and(
                eq(issues.companyId, companyId),
                issueData.parentId
                  ? eq(issues.parentId, issueData.parentId)
                  : isNull(issues.parentId),
                ...(parentAdjustment?.applied && requestedParentId
                  ? [eq(issues.privacyParentIssueId, requestedParentId)]
                  : []),
                isNull(issues.hiddenAt),
                notInArray(issues.status, ["done", "cancelled"]),
                gte(
                  issues.createdAt,
                  new Date(Date.now() - 48 * 60 * 60 * 1000),
                ),
                sql`lower(regexp_replace(btrim(${issues.title}), '\\s+', ' ', 'g')) = ${normalizedTitle}`,
              ),
            )
            .orderBy(asc(issues.createdAt), asc(issues.id))
            .limit(1);
          if (existingIssue) deduplicationReason = "recent_open_title";
        }
        if (existingIssue) {
          // A duplicate may have a different scope or assignee than the proposed task.
          await assertCanReuseIssue?.(existingIssue);
          assertQualityReviewPolicyReuse(issueData.executionPolicy, existingIssue.executionPolicy);
          if (idempotencyKey) {
            await tx
              .insert(issueCreateIdempotencyKeys)
              .values({ companyId, idempotencyKey, issueId: existingIssue.id })
              .onConflictDoNothing();
          }
          if (deduplicationReason) onDeduplicated?.(deduplicationReason);
          const [enriched] = await withIssueLabels(tx, [existingIssue]);
          const [withRelations] = await withIssueRelationSummaries(
            companyId,
            [enriched],
            tx,
          );
          return withRelations;
        }

        if (issueData.status === "done" && requiredQualityReview(issueData.executionPolicy)) {
          throw unprocessable("A new task with required quality review cannot start completed", { code: "required_quality_review_incomplete" });
        }
        await assertOnboardingFirstTaskCreationAllowed(tx as unknown as Db, {
          companyId,
          actorAgentId: issueData.createdByAgentId,
          actorRunId,
          blockedByIssueIds,
        });

        let workspaceSelection = rawWorkspaceSelection;
        let workspaceSelectionSource = rawWorkspaceSelectionSource;
        const defaultCompanyGoal = await getDefaultCompanyGoal(tx, companyId);
        let projectWorkspaceId = issueData.projectWorkspaceId ?? null;
        let executionWorkspaceId = issueData.executionWorkspaceId ?? null;
        let executionWorkspacePreference =
          issueData.executionWorkspacePreference ?? null;
        let executionWorkspaceSettings =
          (issueData.executionWorkspaceSettings as
            Record<string, unknown> | null | undefined) ?? null;
        let inheritedWorkspaceSelection = false;
        const workspaceInheritanceIssueId = skipExecutionWorkspaceInheritance
          ? null
          : (inheritExecutionWorkspaceFromIssueId ??
            requestedParentId ??
            null);
        const hasExplicitStorageWorkspaceOverride =
          (workspaceSelection !== undefined && workspaceSelectionSource === "explicit") ||
          issueData.projectWorkspaceId != null ||
          issueData.executionWorkspaceId != null;
        const hasExplicitExecutionWorkspaceOverride =
          (workspaceSelection !== undefined && workspaceSelectionSource === "explicit") ||
          issueData.projectWorkspaceId !== undefined ||
          issueData.executionWorkspaceId !== undefined ||
          issueData.executionWorkspacePreference !== undefined ||
          issueData.executionWorkspaceSettings !== undefined;
        let inheritedIndependentSettings: Record<string, unknown> | null = null;
        if (workspaceInheritanceIssueId) {
          const workspaceSource = await getWorkspaceInheritanceIssue(
            tx,
            companyId,
            workspaceInheritanceIssueId,
          );
          if (issueData.projectId == null && workspaceSource.projectId) {
            issueData.projectId = workspaceSource.projectId;
          }
          // Workspace linkage is only inheritable inside the source project. A
          // cross-project child (for example, a Paperclip ID issue created from
          // a Paperclip App parent) must fall through to its own project's
          // default workspaces, otherwise the inherited ids fail the
          // project-match assertions below and the create is impossible without
          // the caller naming the target workspaces explicitly.
          const inheritsSourceProject =
            issueData.projectId == null ||
            issueData.projectId === workspaceSource.projectId;
          if (
            inheritsSourceProject &&
            issueData.projectWorkspaceId === undefined &&
            projectWorkspaceId == null &&
            workspaceSource.projectWorkspaceId
          ) {
            projectWorkspaceId = workspaceSource.projectWorkspaceId;
            inheritedWorkspaceSelection = true;
          }
          // The source's realized workspace (its checkout, branch, saved
          // snapshot and unmerged changes) is never shared. A parent and its
          // child, or a source task and its follow-up, can run at the same
          // time, and two writers in one folder lose each other's files. The
          // new task keeps only the source's workspace strategy and realizes
          // its own workspace from the project base on its first run.
          // The source's strategy describes how to realize work from its
          // project workspace. A source without one worked in its own task
          // files, so the new task takes the project's defaults, exactly as a
          // top-level task in that project would.
          if (inheritsSourceProject && workspaceSource.projectWorkspaceId) {
            inheritedIndependentSettings = buildIndependentTaskWorkspaceSettings(
              workspaceSource.executionWorkspaceSettings,
            );
          }
          if (!hasExplicitExecutionWorkspaceOverride && executionWorkspaceSettings == null) {
            executionWorkspaceSettings = inheritedIndependentSettings;
          } else if (
            issueData.executionWorkspaceId === undefined &&
            issueData.executionWorkspaceSettings &&
            !(workspaceSelection !== undefined && workspaceSelectionSource === "explicit")
          ) {
            // A caller that names only a mode keeps the inherited base ref,
            // branch template, commands and runtime for that mode.
            executionWorkspaceSettings = mergeExplicitWorkspaceSettings(
              inheritedIndependentSettings,
              executionWorkspaceSettings,
            );
          }
        }
        if (
          !storageCompatibilityChecked &&
          workspaceSelectionActor?.type === "agent" &&
          !hasExplicitStorageWorkspaceOverride &&
          workspaceSelection === undefined &&
          (issueData.projectId || projectWorkspaceId) &&
          issueData.assigneeAgentId
        ) {
          const storageProjectId = await resolveEffectiveStorageProjectId(tx, {
            companyId,
            projectId: issueData.projectId,
            inheritedProjectWorkspaceId: inheritedWorkspaceSelection ? projectWorkspaceId : null,
          });
          const storageCompatibility = await evaluateAssigneeProjectStorageCompatibility(tx, {
            companyId,
            projectId: storageProjectId,
            assigneeAgentId: issueData.assigneeAgentId,
            executionPolicy: issueData.executionPolicy,
            executionWorkspaceSettings,
          });
          if (!storageCompatibility.compatible) {
            if (projectIdExplicit) {
              throw storageCompatibility.error;
            }
            workspaceSelection = { kind: "task_directory" };
            workspaceSelectionSource = "task_default";
            inheritedWorkspaceSelection = false;
            projectWorkspaceId = null;
            inheritedIndependentSettings = null;
            executionWorkspaceSettings = null;
          }
        }
        const workspaceActor: AuthorizationActor = workspaceSelectionActor ?? (issueData.createdByUserId
          ? { type: "board", userId: issueData.createdByUserId, companyIds: [companyId] }
          : { type: "agent", agentId: issueData.createdByAgentId ?? issueData.assigneeAgentId, companyId });
        let workspaceIntent: TaskWorkspaceIntent | null = null;
        if (workspaceSelection && (workspaceSelectionSource === "explicit" || !inheritedWorkspaceSelection)) {
          const projection = await executionWorkspaceService(tx as unknown as Db).validateSelection({ companyId,
            actor: workspaceActor,
            selection: workspaceSelection, parentIssueId: issueData.parentId,
            taskCreation: { parentIssueId: issueData.parentId, projectId: issueData.projectId,
              assigneeAgentId: issueData.assigneeAgentId, executionPolicy: issueData.executionPolicy },
            assigneeAgentId: issueData.assigneeAgentId, assigneeUserId: issueData.assigneeUserId, assigneeAdapterOverrides: issueData.assigneeAdapterOverrides, projectId: issueData.projectId, executionPolicy: issueData.executionPolicy }, tx);
          projectWorkspaceId = projection.projectWorkspaceId;
          executionWorkspaceId = projection.executionWorkspaceId;
          executionWorkspacePreference = projection.executionWorkspacePreference;
          executionWorkspaceSettings = projection.executionWorkspaceSettings;
          workspaceIntent = { version: 1, selection: workspaceSelection, source: workspaceSelectionSource };
        }
        // No route may bind a new subtask to an ancestor's workspace, including
        // an explicit id copied from the parent (older clients and skills did
        // this). Drop it and keep only the ancestor's strategy, so the subtask
        // realizes its own workspace from the project base.
        if (executionWorkspaceId && (requestedParentId || issueData.parentId)) {
          const ancestorIssueIds = [...new Set([
            ...(await loadAncestorIssueIds(tx, companyId, requestedParentId)),
            ...(await loadAncestorIssueIds(tx, companyId, issueData.parentId)),
          ])];
          if (await isAncestorExecutionWorkspace(tx, { companyId, executionWorkspaceId, ancestorIssueIds })) {
            executionWorkspaceId = null;
            executionWorkspacePreference = null;
            executionWorkspaceSettings = mergeExplicitWorkspaceSettings(
              inheritedIndependentSettings,
              buildIndependentTaskWorkspaceSettings(executionWorkspaceSettings),
            );
            if (workspaceIntent?.selection.kind === "existing") workspaceIntent = null;
          }
        }
        if (executionWorkspaceId) {
          const workspace = await assertValidExecutionWorkspace(companyId, null, executionWorkspaceId, tx);
          projectWorkspaceId = workspace.projectWorkspaceId;
        }
        const projectGoalId = await getProjectDefaultGoalId(
          tx,
          companyId,
          issueData.projectId,
        );
        // Cache the project policy lookup for this insert so the default
        // workspace-settings block does not re-query the project row.
        let projectPolicyCached: ReturnType<
          typeof parseProjectExecutionWorkspacePolicy
        > | null = null;
        let projectPolicyLoaded = false;
        const loadProjectPolicyOnce = async () => {
          if (projectPolicyLoaded) return projectPolicyCached;
          projectPolicyLoaded = true;
          if (!issueData.projectId) return null;
          const projectRow = await tx
            .select({
              executionWorkspacePolicy: projects.executionWorkspacePolicy,
            })
            .from(projects)
            .where(
              and(
                eq(projects.id, issueData.projectId),
                eq(projects.companyId, companyId),
              ),
            )
            .then((rows) => rows[0] ?? null);
          projectPolicyCached = parseProjectExecutionWorkspacePolicy(
            projectRow?.executionWorkspacePolicy,
          );
          return projectPolicyCached;
        };

        if (
          executionWorkspaceSettings == null &&
          executionWorkspaceId == null &&
          issueData.projectId
        ) {
          executionWorkspaceSettings =
            defaultIssueExecutionWorkspaceSettingsForProject(
              gateProjectExecutionWorkspacePolicy(
                await loadProjectPolicyOnce(),
                isolatedWorkspacesEnabled,
              ),
            ) as Record<string, unknown> | null;
        }
        if (!executionWorkspaceId && !projectWorkspaceId && issueData.projectId && workspaceIntent?.selection.kind !== "task_directory") {
          const derived = await deriveProjectDefaultWorkspaceBinding(tx, {
            companyId,
            projectId: issueData.projectId,
            assigneeAgentId: issueData.assigneeAgentId,
            assigneeAdapterOverrides: issueData.assigneeAdapterOverrides,
            executionPolicy: issueData.executionPolicy,
            isolatedWorkspacesEnabled,
            existingExecutionWorkspaceSettings: executionWorkspaceSettings,
            resolveSourceWorkspaceStrategy: (input, reader) =>
              executionWorkspaceService(tx as unknown as Db).resolveSourceWorkspaceStrategy(input, reader),
          });
          projectWorkspaceId = derived.projectWorkspaceId;
          if (derived.workspaceSelection) workspaceIntent = derived.workspaceSelection;
        }
        if (projectWorkspaceId && workspaceSelectionActor) {
          const [readableSource] = await tx.select({ id: projectWorkspaces.id, projectId: projectWorkspaces.projectId, executionWorkspacePolicy: projects.executionWorkspacePolicy }).from(projectWorkspaces)
            .innerJoin(projects, eq(projects.id, projectWorkspaces.projectId))
            .where(and(eq(projectWorkspaces.id, projectWorkspaceId), eq(projectWorkspaces.companyId, companyId), await projectReadSqlCondition(tx, workspaceActor)));
          if (!readableSource) throw notFound("Workspace source is unavailable or inaccessible");
          await executionWorkspaceService(tx as unknown as Db).resolveSourceWorkspaceStrategy({ companyId,
            assigneeAgentId: issueData.assigneeAgentId, assigneeAdapterOverrides: issueData.assigneeAdapterOverrides,
            executionWorkspaceSettings, executionWorkspacePolicy: readableSource.executionWorkspacePolicy, sourceWorkspaceId: projectWorkspaceId,
            typedSelection: Boolean(workspaceIntent), projectId: issueData.projectId, executionPolicy: issueData.executionPolicy }, tx);
          await assertTaskWorkspaceSourceProjectAccess(tx, workspaceActor, companyId, readableSource.projectId);
        }
        if (executionWorkspaceId && workspaceSelectionActor) {
          const [readableWorkspace] = await tx.select({ id: executionWorkspaces.id, projectId: executionWorkspaces.projectId }).from(executionWorkspaces)
            .where(and(eq(executionWorkspaces.id, executionWorkspaceId), eq(executionWorkspaces.companyId, companyId), await executionWorkspaceReadSqlCondition(tx, workspaceActor)));
          if (!readableWorkspace) throw notFound("Workspace is unavailable or inaccessible");
          await assertExecutionWorkspaceRecordAccess(tx, workspaceActor, companyId, readableWorkspace.id);
        }
        if (projectWorkspaceId) {
          await assertValidProjectWorkspace(
            companyId,
            null,
            projectWorkspaceId,
            tx,
          );
        }
        if (
          isolatedWorkspacesEnabled &&
          issueData.executionWorkspaceSettings !== undefined &&
          workspaceIntent?.selection.kind !== "task_directory"
        ) {
          assertExplicitPinnedWorktreeIssueRunnable({
            projectId: issueData.projectId ?? null,
            projectWorkspaceId,
            executionWorkspaceId,
            executionWorkspacePreference,
            executionWorkspaceSettings: issueData.executionWorkspaceSettings,
          });
        }
        // Standing chats use UUIDs and do not consume execution task numbers.
        let issueNumber: number | null = null;
        let identifier: string | null = null;
        if (!issueData.conversationAgentId) {
          // Self-correcting counter: use MAX(issue_number) + 1 if the counter
          // has drifted below the actual max, preventing identifier collisions.
          const [maxRow] = await tx
            .select({
              maxNum: sql<number>`coalesce(max(${issues.issueNumber}), 0)`,
            })
            .from(issues)
            .where(eq(issues.companyId, companyId));
          const currentMax = maxRow?.maxNum ?? 0;

          const [company] = await tx
            .update(companies)
            .set({
              issueCounter: sql`greatest(${companies.issueCounter}, ${currentMax}) + 1`,
            })
            .where(eq(companies.id, companyId))
            .returning({
              issueCounter: companies.issueCounter,
              issuePrefix: companies.issuePrefix,
            });

          issueNumber = company.issueCounter;
          identifier = `${company.issuePrefix}-${issueNumber}`;
        }
        const responsibleUserId = await resolveResponsibleUserIdForIssueCreate(
          tx,
          companyId,
          {
            explicitResponsibleUserId: issueData.responsibleUserId ?? null,
            createdByUserId: issueData.createdByUserId ?? null,
            parentId: issueData.parentId ?? null,
            originKind: issueData.originKind ?? "manual",
            originRunId: issueData.originRunId ?? null,
            actorRunId: actorRunId ?? null,
            actorResponsibleUserId: actorResponsibleUserId ?? null,
            trustExplicitResponsibleUserId:
              trustExplicitResponsibleUserId === true,
          },
        );

        let visibility = issueData.visibility ?? "open";
        let privacyRootIssueId: string | null = null;
        // Provenance survives standalone chat handoffs. This is an access edge,
        // independent of the product's structural parent/child relationship.
        const handoffSource = conversationHandoff ? await lockAcceptedChatHandoffSource(tx, {
          companyId, ...conversationHandoff,
          userId: issueData.createdByUserId, agentId: issueData.createdByAgentId,
        }) : null;
        // The task the creating run was bound to, when a run created this task.
        let runSourceIssueId: string | null = null;
        let runSourceIssueIsConversation = false;
        const sourceRunId = issueData.originRunId ?? actorRunId;
        if (sourceRunId && isUuidLike(sourceRunId)) {
          const [sourceRun] = await tx.select().from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.id, sourceRunId), eq(heartbeatRuns.companyId, companyId)));
          // Same binding rules as creation-source reads: native identity, issue
          // scope, then legacy task context (including identifiers), company-scoped.
          if (sourceRun) {
            const runBoundIssue = await loadRunBoundIssue(tx as unknown as Db, sourceRun);
            runSourceIssueId = runBoundIssue?.id ?? null;
            runSourceIssueIsConversation = Boolean(runBoundIssue?.conversationAgentId);
          }
        }
        // Privacy follows structure: the requested parent (even when placed
        // beside it), the chat that handed this off, or the run's task.
        let privacyParentIssueId = requestedParentId ?? handoffSource?.id ?? runSourceIssueId;
        let inheritedPrivateSubtree = false;
        if (privacyParentIssueId) {
          const [source] = await tx.select().from(issues)
            .where(and(eq(issues.id, privacyParentIssueId), eq(issues.companyId, companyId)));
          if (!source) privacyParentIssueId = null;
          else if (
            source.visibility === "private" ||
            (source.projectId && await tx.select({ id: projects.id }).from(projects)
              .where(and(eq(projects.id, source.projectId), eq(projects.visibility, "private"))).limit(1).then(rows => rows.length > 0)) ||
            (source.channelId && await tx.select({ id: channels.id }).from(channels)
              .where(and(eq(channels.id, source.channelId), eq(channels.companyId, companyId), eq(channels.visibility, "private"))).limit(1).then(rows => rows.length > 0))
          ) {
            visibility = "private";
            privacyRootIssueId = source.privacyRootIssueId ?? source.id;
            inheritedPrivateSubtree = true;
          }
        }
        if (visibility === "private" && !privacyRootIssueId) {
          issueData.id ??= randomUUID();
          privacyRootIssueId = issueData.id;
        }

        if (issueData.projectId) {
          const selectedProject = await tx
            .select({ visibility: projects.visibility })
            .from(projects)
            .where(and(eq(projects.id, issueData.projectId), eq(projects.companyId, companyId)))
            .then((rows) => rows[0] ?? null);
          if (!selectedProject) throw notFound("Project not found");
          if (selectedProject.visibility === "private") {
            visibility = "private";
            if (!privacyRootIssueId) {
              issueData.id ??= randomUUID();
              privacyRootIssueId = issueData.id;
            }
          }
        }

        let inPrivateChannel = false;
        if (issueData.channelId) {
          const selectedChannel = await tx
            .select({ visibility: channels.visibility })
            .from(channels)
            .where(and(eq(channels.id, issueData.channelId), eq(channels.companyId, companyId)))
            .then((rows) => rows[0] ?? null);
          if (!selectedChannel) throw notFound("Channel not found");
          if (selectedChannel.visibility === "private") {
            inPrivateChannel = true;
            visibility = "private";
            if (!privacyRootIssueId) {
              issueData.id ??= randomUUID();
              privacyRootIssueId = issueData.id;
            }
          }
        }

        if (visibility === "private" && !issueData.projectId && !inheritedPrivateSubtree && !inPrivateChannel) {
          // Private welcome chats and external chat-channel tasks without an
          // explicit project stay unbound rather than hijacking a user's personal project.
          if (
            !(issueData.originKind === "onboarding_chat" && issueData.conversationAgentId && issueData.conversationUserId) &&
            issueData.originKind !== "chat_channel"
          ) {
            if (!responsibleUserId) {
              throw unprocessable("Private tasks require a responsible user");
            }
            const personalProject = await ensurePersonalPrivateProject(tx, companyId, responsibleUserId);
            issueData.projectId = personalProject.id;
          }
        }

        // origin_issue_id is returned with the task, so record it only when it
        // reveals nothing new: the task's own parent or privacy parent (already
        // exposed on the task), or a fully public origin (open, outside private
        // projects and subtrees, not hidden). Otherwise leave it null; createdFrom
        // then resolves the source through the run, which checks access on read.
        let originIssueId: string | null = runSourceIssueId ?? handoffSource?.id ?? privacyParentIssueId;
        if (originIssueId && originIssueId !== issueData.parentId && originIssueId !== privacyParentIssueId) {
          const [origin] = await tx.select({
            visibility: issues.visibility, privacyRootIssueId: issues.privacyRootIssueId,
            projectId: issues.projectId, hiddenAt: issues.hiddenAt,
          }).from(issues).where(and(eq(issues.id, originIssueId), eq(issues.companyId, companyId)));
          const originPublic = Boolean(origin) && origin!.visibility !== "private" && !origin!.privacyRootIssueId &&
            !origin!.hiddenAt && !(origin!.projectId && await tx.select({ id: projects.id }).from(projects)
              .where(and(eq(projects.id, origin!.projectId), eq(projects.visibility, "private"))).limit(1)
              .then((rows) => rows.length > 0));
          if (!originPublic) originIssueId = null;
        }
        const trustedBoardHandoff =
          isExplicitBoardHandoff ??
          Boolean(handoffSource || (runSourceIssueIsConversation && !issueData.parentId));
        if (
          issueData.scope === "board" &&
          issueData.createdByAgentId != null &&
          issueData.createdByUserId == null &&
          !trustedBoardHandoff
        ) {
          throw forbidden("Only board users or chat handoffs can create issues with scope 'board'");
        }
        const derivedScope = deriveDefaultIssueScope({
          scope: issueData.scope ?? null,
          conversationAgentId: issueData.conversationAgentId ?? null,
          channelId: issueData.channelId ?? null,
          createdByAgentId: issueData.createdByAgentId ?? null,
          createdByUserId: issueData.createdByUserId ?? null,
          originKind: issueData.originKind ?? "manual",
          isExplicitBoardHandoff: trustedBoardHandoff,
        });
        if (typeof issueData.goalId === "string" && issueData.goalId.trim().length > 0) {
          const [ownedGoal] = await tx
            .select({ id: goals.id })
            .from(goals)
            .where(and(eq(goals.id, issueData.goalId), eq(goals.companyId, companyId)))
            .limit(1);
          if (!ownedGoal) {
            throw unprocessable("Goal must belong to this company");
          }
        }
        const values = {
          ...issueData,
          scope: derivedScope,
          workspaceSelection: workspaceIntent,
          visibility,
          privacyRootIssueId,
          privacyParentIssueId,
          // Audit-only provenance; never read for hierarchy or authorization.
          // Audit-only provenance: the task whose work created this one. A run
          // working on task A that files work under task B originates from A.
          originIssueId,
          titleNeedsGeneration,
          originRunId: issueData.originRunId ?? actorRunId ?? null,
          responsibleUserId,
          requestDepth: clampIssueRequestDepth(issueData.requestDepth),
          originKind: issueData.originKind ?? "manual",
          goalId: resolveIssueGoalId({
            projectId: issueData.projectId,
            goalId: issueData.goalId,
            projectGoalId,
            defaultGoalId: defaultCompanyGoal?.id ?? null,
          }),
          projectWorkspaceId,
          executionWorkspaceId,
          executionWorkspacePreference,
          executionWorkspaceSettings,
          companyId,
          issueNumber,
          identifier,
        } as typeof issues.$inferInsert;
        if (values.status === "in_progress" && !values.startedAt) {
          values.startedAt = new Date();
        }
        if (values.status === "done") {
          values.completedAt = new Date();
        }
        if (values.status === "cancelled") {
          values.cancelledAt = new Date();
        }
        Object.assign(
          values,
          buildInitialIssueMonitorFields({
            policy: normalizeIssueExecutionPolicy(
              issueData.executionPolicy ?? null,
            ),
            status: values.status ?? "backlog",
            assigneeAgentId: values.assigneeAgentId ?? null,
            assigneeUserId: values.assigneeUserId ?? null,
          }),
        );

        if (values.parentId || values.executionWorkspaceId || values.status === "done" || values.status === "cancelled") {
          await notifyTerminalWorkspaceWork(tx, values.executionWorkspaceId ? `workspace:${values.executionWorkspaceId}`
            : values.parentId ? `issue:${values.parentId}` : undefined);
        }
        if (values.monitorNextCheckAt) await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        await notifyRunDispatch(tx, { companyId: values.companyId });
        await notifyDeferredExecutionEligibility(tx, { companyId: values.companyId });
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
        values.id ??= randomUUID();
        await notifyIssueAttentionRetentionWork(tx, { companyId, newIssueId: values.id, parentId: values.parentId, originKind: values.originKind, originId: values.originId });
        if (values.originKind === "routine_execution") await notifyRoutineExecutionStatus(tx, values.id, companyId);
        const [issue] = await tx.insert(issues).values(values).returning();
        emitTaskCreatedAfterCommit(issue);
        await attachOwnedDraftImages(tx, issue, issue.description, { userId: issueData.createdByUserId, agentId: issueData.createdByAgentId });
        if (issue.visibility === "private" && !inheritedPrivateSubtree && issueData.createdByAgentId) {
          await tx.insert(issueAccessGrants).values({
            issueId: issue.id,
            subjectType: "agent",
            subjectId: issueData.createdByAgentId,
            source: "explicit",
            grantedByAgentId: issueData.createdByAgentId,
          }).onConflictDoNothing();
          // Auto-grant a low-trust agent's single active team on newly created private tasks
          // when the team has zero standard-trust agents so human reviewers and peer low-trust
          // teammates immediately see the task (even in open projects).
          if (await isAgentPositivelyLowTrust(tx, companyId, issueData.createdByAgentId)) {
            const activeTeamIds = await getActorTeamIds(tx, companyId, "agent", issueData.createdByAgentId);
            if (activeTeamIds.length === 1) {
              const teamId = activeTeamIds[0]!;
              if (!(await teamContainsStandardTrustAgents(tx, companyId, [teamId]))) {
                await tx.insert(issueAccessGrants).values({
                  issueId: issue.id,
                  subjectType: "team",
                  subjectId: teamId,
                  source: "team",
                  grantedByAgentId: issueData.createdByAgentId,
                }).onConflictDoNothing();
              }
            }
          }
        }
        await ensureAssignmentIssueAccessGrant(tx, issue, null, {
          agentId: issueData.createdByAgentId ?? null,
          userId: issueData.createdByUserId ?? null,
        });
        await recordChatHandoff(tx, issue, actorRunId);
        if (handoffSource) await recordAcceptedChatHandoff(tx, issue, handoffSource);
        if (idempotencyKey) {
          await tx.insert(issueCreateIdempotencyKeys).values({
            companyId,
            idempotencyKey,
            issueId: issue.id,
          });
        }
        if (watchdog) {
          await upsertIssueWatchdogForIssue(tx, companyId, issue.id, {
            agentId: watchdog.agentId,
            instructions: watchdog.instructions,
            actor: {
              agentId: issueData.createdByAgentId ?? null,
              userId: issueData.createdByUserId ?? null,
              runId: watchdogActorRunId ?? null,
            },
          });
        }
        if (inputLabelIds) {
          issue.kvLabels = await syncIssueLabels(
            issue.id,
            companyId,
            inputLabelIds,
            tx,
            {
              currentKvLabels: issue.kvLabels ?? {},
              preserveExistingEmptyTags: true,
            },
          );
        }
        if (blockedByIssueIds !== undefined) {
          await syncBlockedByIssueIds(
            issue.id,
            companyId,
            blockedByIssueIds,
            {
              agentId: issueData.createdByAgentId ?? null,
              userId: issueData.createdByUserId ?? null,
            },
            tx,
          );
        }
        if (initialPlan?.trim()) {
          await documentService(tx as unknown as Db).upsertIssueDocument({
            issueId: issue.id, key: "plan", title: "Plan", format: "markdown", body: initialPlan,
            createdByAgentId: issueData.createdByAgentId, createdByUserId: issueData.createdByUserId,
            createdByRunId: actorRunId,
            sourceTrust: issue.sourceTrust,
          }, { initialTaskCreation: true });
        }
        const [enriched] = await withIssueLabels(tx, [issue]);
        const [withRelations] = await withIssueRelationSummaries(
          companyId,
          [enriched],
          tx,
        );
        insertedNewIssue = true;
        return withRelations;
      };
      let insertedNewIssue = false;
      const created = dbOrTx === db
        ? await db.transaction(persist)
        : await persist(dbOrTx as DbTransaction);
      // Deduplicated returns are existing rows; only a fresh insert reports an adjustment.
      return withParentAdjustment(created, insertedNewIssue ? parentAdjustment : null);
    },
  };
}
