import type { Db } from "@paperclipai/db";
import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { evaluateAssigneeProjectStorageCompatibility, resolveEffectiveStorageProjectId } from "./task-assignee-storage-compatibility.js";
import { type AuthorizationActor } from "./authorization.js";
import { type IssueParentAdjustment, type TaskWorkspaceSelection } from "@paperclipai/shared";
import { confirmPlacement, resolveNewTaskParent, withParentAdjustment, type IssueParentDepthPolicy } from "./issue-hierarchy.js";
import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import { issueCreateIdempotencyKeys, issueRelations, issues } from "@paperclipai/db";
import { clampIssueRequestDepth } from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { buildIndependentTaskWorkspaceSettings, mergeExplicitWorkspaceSettings } from "./task-workspace-lineage.js";
import { assertQualityReviewPolicyReuse } from "./required-quality-review.js";
import type { instanceSettingsService } from "./instance-settings.js";
import type { IssueWithLabels } from "./issue-service-list-methods.js";
import type { IssueRelationSummaryMap } from "./issue-service-update-methods.js";

export type IssueChildCreateInput = IssueCreateInput & {
  acceptanceCriteria?: string[];
  blockParentUntilDone?: boolean;
  executionWorkspaceInheritanceMode?: "linkage" | "strategy_only";
  actorAgentId?: string | null;
  actorUserId?: string | null;
};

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
  MAX_CHILD_ISSUES_CREATED_BY_HELPER: any;
  appendAcceptanceCriteriaToDescription: (...args: any[]) => any;
  assertExecutionTaskParent: (...args: any[]) => Promise<any>;
  db: Db;
  instanceSettings: ReturnType<typeof instanceSettingsService>;
  issueService: (db: Db) => {
    create: (
      companyId: string,
      data: IssueCreateInput,
      dbOrTx?: any,
    ) => Promise<
      IssueWithLabels &
        IssueRelationSummaryMap & { parentAdjusted?: IssueParentAdjustment }
    >;
  };
  syncBlockedByIssueIds: (...args: any[]) => Promise<any>;
  withIssueLabels: (...args: any[]) => Promise<IssueWithLabels[]>;
  withIssueRelationSummaries: <T extends { id: string }>(
    companyId: string,
    rows: T[],
    dbOrTx?: any,
  ) => Promise<Array<T & IssueRelationSummaryMap>>;
} & Record<string, any>;

export function createIssueChildCreateServiceMethods(ctx: Ctx) {
  const { MAX_CHILD_ISSUES_CREATED_BY_HELPER, appendAcceptanceCriteriaToDescription, assertExecutionTaskParent, db, instanceSettings, issueService, syncBlockedByIssueIds, withIssueLabels, withIssueRelationSummaries } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    createChild: async (parentIssueId: string, data: IssueChildCreateInput) => db.transaction(async childTx => {
      const childDb = childTx as unknown as Db;
      const parent = await childDb
        .select()
        .from(issues)
        .where(eq(issues.id, parentIssueId))
        .then((rows) => rows[0] ?? null);
      if (!parent) throw notFound("Parent issue not found");
      await assertExecutionTaskParent(childDb, parent.companyId, parent.id);

      const idempotencyKey = data.idempotencyKey?.trim();
      if (idempotencyKey) {
        const existingChild = await childDb
          .select({ issue: issues })
          .from(issueCreateIdempotencyKeys)
          .innerJoin(issues, eq(issueCreateIdempotencyKeys.issueId, issues.id))
          .where(
            and(
              eq(issueCreateIdempotencyKeys.companyId, parent.companyId),
              eq(issueCreateIdempotencyKeys.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1)
          .then((rows) => rows[0]?.issue ?? null);
        if (existingChild) {
          // A placed child keeps the requester as its privacy parent.
          if (existingChild.parentId !== parent.id && existingChild.privacyParentIssueId !== parent.id) {
            throw conflict(
              "Child creation idempotency key belongs to another parent issue",
            );
          }
          await data.assertCanReuseIssue?.(existingChild);
          assertQualityReviewPolicyReuse(data.executionPolicy, existingChild.executionPolicy);
          data.onDeduplicated?.("idempotency_key");
          const [enriched] = await withIssueLabels(childDb, [existingChild]);
          const [withRelations] = await withIssueRelationSummaries(
            parent.companyId,
            [enriched],
            childDb,
          );
          return {
            issue: withParentAdjustment(withRelations, null),
            parentBlockerAdded: false,
          };
        }
      }

      // Under the agent depth limit a child of a child lands beside it; count
      // the requester's own fan-out either way.
      const { effectiveParentId } = confirmPlacement(
        await resolveNewTaskParent(childDb, parent.companyId, parent.id, data.parentDepthPolicy ?? "flatten"),
        data.expectedParentId,
      );
      const [{ childCount }] = await childDb
        .select({ childCount: sql<number>`count(*)::int` })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, parent.companyId),
            effectiveParentId === parent.id
              ? eq(issues.parentId, parent.id)
              : and(
                  effectiveParentId ? eq(issues.parentId, effectiveParentId) : isNull(issues.parentId),
                  eq(issues.privacyParentIssueId, parent.id),
                ),
            notInArray(issues.status, ["done", "cancelled"]),
          ),
        );
      if (childCount >= MAX_CHILD_ISSUES_CREATED_BY_HELPER) {
        throw unprocessable(
          `Parent issue already has the maximum ${MAX_CHILD_ISSUES_CREATED_BY_HELPER} active child issues for this helper`,
        );
      }

      const {
        acceptanceCriteria,
        blockParentUntilDone,
        // Deprecated and ignored: a child never reuses its parent's realized
        // workspace, so every mode behaves like the old "strategy_only".
        executionWorkspaceInheritanceMode: _deprecatedInheritanceMode,
        actorAgentId,
        actorUserId,
        ...issueData
      } = data;

      // A child may target another project. Parent workspace identity is only
      // valid inside the parent's project, so do not forward it across that
      // boundary; create() then resolves the target project's own workspaces.
      const childProjectId = issueData.projectId ?? parent.projectId;
      const childInheritsParentProject = childProjectId === parent.projectId;
      const isolatedWorkspacesEnabled = (
        await instanceSettings.getExperimental()
      ).enableIsolatedWorkspaces;
      const inheritedProjectWorkspaceId =
        issueData.projectWorkspaceId === undefined && childInheritsParentProject
          ? (parent.projectWorkspaceId ?? null)
          : null;
      const hasExplicitStorageWorkspaceOverride =
        issueData.workspaceSelection !== undefined ||
        issueData.projectWorkspaceId != null ||
        (isolatedWorkspacesEnabled && issueData.executionWorkspaceId != null);
      const hasExplicitExecutionWorkspaceOverride =
        issueData.workspaceSelection !== undefined ||
        issueData.projectWorkspaceId !== undefined ||
        (isolatedWorkspacesEnabled &&
          (issueData.executionWorkspaceId !== undefined ||
            issueData.executionWorkspacePreference !== undefined ||
            issueData.executionWorkspaceSettings !== undefined));
      let detachIncompatibleInheritedProjectWorkspace = false;
      let storageCompatibilityChecked = false;
      if (
        issueData.workspaceSelectionActor?.type === "agent" &&
        !hasExplicitStorageWorkspaceOverride &&
        (childProjectId || inheritedProjectWorkspaceId) &&
        issueData.assigneeAgentId
      ) {
        storageCompatibilityChecked = true;
        const storageProjectId = await resolveEffectiveStorageProjectId(childDb, {
          companyId: parent.companyId,
          projectId: childProjectId,
          inheritedProjectWorkspaceId,
        });
        const storageCompatibility = await evaluateAssigneeProjectStorageCompatibility(childDb, {
          companyId: parent.companyId,
          projectId: storageProjectId,
          assigneeAgentId: issueData.assigneeAgentId,
          executionPolicy: issueData.executionPolicy,
          executionWorkspaceSettings: isolatedWorkspacesEnabled
            ? issueData.executionWorkspaceSettings
            : null,
        });
        if (!storageCompatibility.compatible) {
          if (issueData.projectIdExplicit) {
            throw storageCompatibility.error;
          }
          detachIncompatibleInheritedProjectWorkspace = true;
        }
      }
      // The child keeps the parent's workspace strategy, never its files. The
      // strategy belongs to the parent's project, so it stays behind when the
      // child targets another project.
      // Only a parent realized from a project workspace has a strategy that
      // applies to the project base; a parent in its own task files does not.
      const parentStrategy =
        !detachIncompatibleInheritedProjectWorkspace &&
        childInheritsParentProject &&
        parent.projectWorkspaceId
          ? buildIndependentTaskWorkspaceSettings(parent.executionWorkspaceSettings)
          : null;
      const inheritedPreRealizationWorkspaceSettings =
        detachIncompatibleInheritedProjectWorkspace
          ? null
          : !hasExplicitExecutionWorkspaceOverride
            ? parentStrategy
            : issueData.executionWorkspaceId === undefined && issueData.executionWorkspaceSettings
              ? mergeExplicitWorkspaceSettings(
                  parentStrategy,
                  issueData.executionWorkspaceSettings as Record<string, unknown>,
                )
              : null;
      let child = await issueService(childDb).create(parent.companyId, {
        ...issueData,
        ...(storageCompatibilityChecked ? { storageCompatibilityChecked: true } : {}),
        ...(detachIncompatibleInheritedProjectWorkspace
          ? {
              workspaceSelection: { kind: "task_directory" as const },
              workspaceSelectionSource: "task_default" as const,
              executionWorkspaceSettings: undefined,
            }
          : {}),
        createdByAgentId: issueData.createdByAgentId ?? actorAgentId,
        parentId: parent.id,
        projectId: childProjectId,
        projectWorkspaceId:
          detachIncompatibleInheritedProjectWorkspace
            ? null
            : issueData.projectWorkspaceId !== undefined
              ? issueData.projectWorkspaceId
              : (childInheritsParentProject
                  ? parent.projectWorkspaceId
                  : undefined),
        goalId: issueData.goalId ?? parent.goalId,
        actorResponsibleUserId: issueData.actorResponsibleUserId ?? null,
        trustExplicitResponsibleUserId:
          issueData.trustExplicitResponsibleUserId === true,
        requestDepth: clampIssueRequestDepth(
          Math.max(
            clampIssueRequestDepth(parent.requestDepth) + 1,
            issueData.requestDepth ?? 0,
          ),
        ),
        description: appendAcceptanceCriteriaToDescription(
          issueData.description,
          acceptanceCriteria,
        ),
        ...(inheritedPreRealizationWorkspaceSettings
          ? {
              executionWorkspaceSettings:
                inheritedPreRealizationWorkspaceSettings,
            }
          : {}),
        skipExecutionWorkspaceInheritance: true,
      });

      if (blockParentUntilDone) {
        await childDb.transaction(async tx => {
          await tx.select({ id: issues.id }).from(issues).where(and(
            eq(issues.companyId, parent.companyId), eq(issues.id, parent.id))).for("update");
          await assertAgentInteraction(tx, { companyId: parent.companyId, actorAgentId: actorAgentId ?? issueData.createdByAgentId,
            operation: "edit", issueId: parent.id, lock: true });
          const existingBlockers = await tx
            .select({ blockerIssueId: issueRelations.issueId })
            .from(issueRelations)
            .where(
              and(
                eq(issueRelations.companyId, parent.companyId),
                eq(issueRelations.relatedIssueId, parent.id),
                eq(issueRelations.type, "blocks"),
              ),
            );
          await syncBlockedByIssueIds(
            parent.id,
            parent.companyId,
            [
              ...new Set([
                ...existingBlockers.map((row) => row.blockerIssueId),
                child.id,
              ]),
            ],
            { agentId: actorAgentId ?? null, userId: actorUserId ?? null },
            tx,
          );
        });
        const parentAdjusted = child.parentAdjusted;
        [child] = await withIssueRelationSummaries(
          parent.companyId,
          [child],
          childDb,
        );
        child = withParentAdjustment(child, parentAdjusted ?? null);
      }

      return {
        issue: child,
        parentBlockerAdded: Boolean(blockParentUntilDone),
      };
    }),
  };
}
