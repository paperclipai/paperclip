import type { Db } from "@paperclipai/db";
import { issueDisplayStatusSql } from "./issue-display-status.js";
import { isLowTrustQuarantined, isPositivelyLowTrustReaderForIssue, LOW_TRUST_QUARANTINED_BODY, resolveActorSourceTrustStateForIssue } from "./source-trust.js";
import { reconcileDependentsForEntityInTx } from "./coordination/evaluation.js";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { issueRequirementLinks, issueRelations, issueComments, issues } from "@paperclipai/db";

export type ChildIssueCompletionSummary = {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  updatedAt: Date;
  summary: string | null;
};

type Ctx = {
  MAX_CHILD_COMPLETION_SUMMARIES: any;
  createIssueDependencyReadiness: (...args: any[]) => any;
  db: Db;
  listIssueDependencyReadinessMap: (...args: any[]) => Promise<any>;
  truncateInlineSummary: (...args: any[]) => any;
} & Record<string, any>;

export function createIssueWakeableServiceMethods(ctx: Ctx) {
  const { MAX_CHILD_COMPLETION_SUMMARIES, createIssueDependencyReadiness, db, listIssueDependencyReadinessMap, truncateInlineSummary } = ctx;
  return {
    listWakeableBlockedDependents: async (blockerIssueId: string) => {
      const blockerIssue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, blockerIssueId))
        .then((rows) => rows[0] ?? null);
      if (!blockerIssue) return [];

      const coordSatisfied = await reconcileDependentsForEntityInTx({
        tx: db,
        companyId: blockerIssue.companyId,
        issueId: blockerIssueId,
      });

      const directCandidates = await db
        .select({
          id: issues.id,
          assigneeAgentId: issues.assigneeAgentId,
          status: issues.status,
          blockedTransitionAt: issues.blockedTransitionAt,
        })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, blockerIssue.companyId),
            eq(issueRelations.type, "blocks"),
            eq(issueRelations.issueId, blockerIssueId),
            isNull(issues.conversationAgentId),
          ),
        );

      const reqCandidates =
        coordSatisfied.newlySatisfiedRecordRequirementIds.length > 0
          ? await db
              .select({
                id: issues.id,
                assigneeAgentId: issues.assigneeAgentId,
                status: issues.status,
                blockedTransitionAt: issues.blockedTransitionAt,
              })
              .from(issueRequirementLinks)
              .innerJoin(issues, eq(issueRequirementLinks.issueId, issues.id))
              .where(
                and(
                  eq(issueRequirementLinks.companyId, blockerIssue.companyId),
                  eq(issueRequirementLinks.role, "blocked_by"),
                  inArray(
                    issueRequirementLinks.recordRequirementId,
                    coordSatisfied.newlySatisfiedRecordRequirementIds,
                  ),
                  isNull(issues.conversationAgentId),
                ),
              )
          : [];

      const reqTriggeredIds = new Set(reqCandidates.map((c) => c.id));
      const candidateById = new Map<string, (typeof directCandidates)[number]>();
      for (const c of [...directCandidates, ...reqCandidates]) {
        candidateById.set(c.id, c);
      }
      const candidates = [...candidateById.values()];
      if (candidates.length === 0) return [];

      const wakeableCandidates = candidates.filter(
        (candidate) =>
          candidate.assigneeAgentId &&
          !["backlog", "done", "cancelled"].includes(candidate.status),
      );
      if (wakeableCandidates.length === 0) return [];

      // Defer to the unified readiness check so that a dependent only fires when
      // (a) every blocker is done AND (b) every done blocker's workspace has
      // recorded a successful workspace_finalize. The finalize hook also calls
      // this function on completion, so a wake initially gated by an in-flight
      // sync-back will re-fire once the restore lands locally.
      const readinessMap = await listIssueDependencyReadinessMap(
        db,
        blockerIssue.companyId,
        wakeableCandidates.map((candidate) => candidate.id),
      );

      return wakeableCandidates
        .map((candidate) => {
          const readiness =
            readinessMap.get(candidate.id) ??
            createIssueDependencyReadiness(candidate.id);
          return { candidate, readiness };
        })
        .filter(
          ({ candidate, readiness }) =>
            readiness.isDependencyReady &&
            (readiness.blockerIssueIds.length > 0 || reqTriggeredIds.has(candidate.id)),
        )
        .map(({ candidate, readiness }) => ({
          id: candidate.id,
          assigneeAgentId: candidate.assigneeAgentId!,
          blockerIssueIds:
            readiness.blockerIssueIds.length > 0
              ? readiness.blockerIssueIds
              : [blockerIssueId],
          blockedTransitionAt: candidate.blockedTransitionAt,
        }));
    },

    getWakeableParentAfterChildCompletion: async (
      parentIssueId: string,
      completedChildResult?: {
        issueId: string;
        summary: string | null;
      } | null,
    ) => {
      const parent = await db
        .select({
          id: issues.id,
          conversationAgentId: issues.conversationAgentId,
          originKind: issues.originKind,
          assigneeAgentId: issues.assigneeAgentId,
          status: issues.status,
          companyId: issues.companyId,
        })
        .from(issues)
        .where(eq(issues.id, parentIssueId))
        .then((rows) => rows[0] ?? null);
      if (!parent || parent.conversationAgentId || !parent.assigneeAgentId || ["backlog", "cancelled"].includes(parent.status) ||
          (parent.status === "done" && parent.originKind !== "onboarding_first_task")) {
        return null;
      }

      const parentAssigneeReadCondition = await issueReadSqlCondition(db, {
        type: "agent",
        agentId: parent.assigneeAgentId,
        companyId: parent.companyId,
      });

      const children = await db
        .select({
          id: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          displayStatus: issueDisplayStatusSql(),
          priority: issues.priority,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          updatedAt: issues.updatedAt,
        })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, parent.companyId),
            eq(issues.parentId, parentIssueId),
            parentAssigneeReadCondition,
          ),
        )
        .orderBy(asc(issues.issueNumber), asc(issues.createdAt));
      if (children.length === 0) return null;
      if (
        completedChildResult?.issueId &&
        !children.some((child) => child.id === completedChildResult.issueId)
      ) {
        return null;
      }
      if (
        !children.every(
          (child) => child.status === "done" || child.status === "cancelled",
        )
      ) {
        return null;
      }

      const summarizedChildren = children.slice(0, MAX_CHILD_COMPLETION_SUMMARIES);
      const childIdsForSummaries = summarizedChildren.map((child) => child.id);
      const commentRows =
        childIdsForSummaries.length > 0
          ? await db
              .select({
                issueId: issueComments.issueId,
                body: issueComments.body,
                createdAt: issueComments.createdAt,
              })
              .from(issueComments)
              .where(
                and(
                  eq(issueComments.companyId, parent.companyId),
                  inArray(issueComments.issueId, childIdsForSummaries),
                  isNull(issueComments.deletedAt),
                ),
              )
              .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
          : [];
      const latestCommentByIssueId = new Map<string, string>();
      for (const comment of commentRows) {
        if (!latestCommentByIssueId.has(comment.issueId)) {
          latestCommentByIssueId.set(comment.issueId, comment.body);
        }
      }

      const childIssueSummaries: ChildIssueCompletionSummary[] = summarizedChildren.map((child) => {
        const latestComment = latestCommentByIssueId.get(child.id);
        const usesCompletedResult =
          child.id === completedChildResult?.issueId && completedChildResult.summary != null;
        const rawSummary = usesCompletedResult
          ? completedChildResult.summary
          : latestComment;
        return {
          id: child.id,
          identifier: child.identifier,
          title: child.title,
          status: child.status,
          displayStatus: child.displayStatus,
          priority: child.priority,
          assigneeAgentId: child.assigneeAgentId,
          assigneeUserId: child.assigneeUserId,
          updatedAt: child.updatedAt,
          summary: truncateInlineSummary(rawSummary),
        };
      });

      return {
        onboardingCompletion: parent.originKind === "onboarding_first_task",
        id: parent.id,
        assigneeAgentId: parent.assigneeAgentId,
        childIssueIds: children.map((child) => child.id),
        childIssueSummaries,
        childIssueSummaryTruncated:
          children.length > childIssueSummaries.length,
      };
    },
  };
}
