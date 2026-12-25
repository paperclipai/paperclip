import type { Db } from "@paperclipai/db";
import { type AuthorizationActor } from "./authorization.js";
import { type AcceptedPlanDecomposition, type TaskWorkspaceSelection } from "@paperclipai/shared";
import { type IssueParentDepthPolicy } from "./issue-hierarchy.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { documentRevisions, issuePlanDecompositions, issueDocuments, issues } from "@paperclipai/db";
import { conflict, notFound, unprocessable } from "../errors.js";

export type AcceptedPlanDecompositionInput = {
  acceptedPlanRevisionId: string;
  children: IssueChildCreateInput[];
  actorAgentId?: string | null;
  actorUserId?: string | null;
  actorRunId?: string | null;
};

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
  createAcceptedPlanDecompositionRequestFingerprint: (...args: any[]) => any;
  db: Db;
  findAcceptedPlanDocumentInteraction: (...args: any[]) => Promise<any>;
  issueService: (...args: any[]) => any;
  normalizeIssuePlanDecompositionChildIds: (value: unknown) => string[];
  resolveAcceptedPlanClaimOwner: (...args: any[]) => Promise<any>;
  serializeAcceptedPlanDecomposition: (
    decomposition: typeof issuePlanDecompositions.$inferSelect,
  ) => AcceptedPlanDecomposition;
} & Record<string, any>;

export function createIssuePlanDecomposeServiceMethods(ctx: Ctx) {
  const { createAcceptedPlanDecompositionRequestFingerprint, db, findAcceptedPlanDocumentInteraction, issueService, normalizeIssuePlanDecompositionChildIds, resolveAcceptedPlanClaimOwner, serializeAcceptedPlanDecomposition } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    decomposeAcceptedPlan: async (
      sourceIssueId: string,
      data: AcceptedPlanDecompositionInput,
    ) => {
      const sourceIssue = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          projectId: issues.projectId,
          goalId: issues.goalId,
        })
        .from(issues)
        .where(eq(issues.id, sourceIssueId))
        .then((rows) => rows[0] ?? null);
      if (!sourceIssue) throw notFound("Source issue not found");

      const requestFingerprint =
        createAcceptedPlanDecompositionRequestFingerprint({
          acceptedPlanRevisionId: data.acceptedPlanRevisionId,
          children: data.children,
        });

      const initialClaim = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${issues.id} = ${sourceIssue.id} for update`,
        );

        const belongsToPlanDocument = await tx
          .select({ revisionId: documentRevisions.id })
          .from(issueDocuments)
          .innerJoin(
            documentRevisions,
            eq(issueDocuments.documentId, documentRevisions.documentId),
          )
          .where(
            and(
              eq(issueDocuments.companyId, sourceIssue.companyId),
              eq(issueDocuments.issueId, sourceIssue.id),
              eq(issueDocuments.key, "plan"),
              eq(documentRevisions.id, data.acceptedPlanRevisionId),
            ),
          )
          .then((rows) => rows[0] ?? null);
        if (!belongsToPlanDocument) {
          throw unprocessable(
            "acceptedPlanRevisionId must belong to the source issue's plan document",
          );
        }

        const acceptedInteraction = await findAcceptedPlanDocumentInteraction(
          tx,
          {
            companyId: sourceIssue.companyId,
            sourceIssueId: sourceIssue.id,
            acceptedPlanRevisionId: data.acceptedPlanRevisionId,
          },
        );
        if (!acceptedInteraction) {
          throw unprocessable(
            "acceptedPlanRevisionId must have an accepted plan confirmation",
          );
        }

        const existing = await tx
          .select()
          .from(issuePlanDecompositions)
          .where(
            and(
              eq(issuePlanDecompositions.companyId, sourceIssue.companyId),
              eq(issuePlanDecompositions.sourceIssueId, sourceIssue.id),
              eq(
                issuePlanDecompositions.acceptedPlanRevisionId,
                data.acceptedPlanRevisionId,
              ),
            ),
          )
          .then((rows) => rows[0] ?? null);

        const now = new Date();
        if (!existing) {
          const [created] = await tx
            .insert(issuePlanDecompositions)
            .values({
              companyId: sourceIssue.companyId,
              sourceIssueId: sourceIssue.id,
              acceptedPlanRevisionId: data.acceptedPlanRevisionId,
              acceptedInteractionId: acceptedInteraction.id,
              status: "in_flight",
              requestFingerprint,
              requestedChildCount: data.children.length,
              requestedChildren: data.children as unknown as Record<
                string,
                unknown
              >[],
              childIssueIds: [],
              ownerAgentId: data.actorAgentId ?? null,
              ownerUserId: data.actorUserId ?? null,
              ownerRunId: data.actorRunId ?? null,
              updatedAt: now,
            })
            .returning();
          if (!created)
            throw new Error(
              "Failed to create accepted-plan decomposition claim",
            );
          return created;
        }

        if (existing.requestFingerprint !== requestFingerprint) {
          throw conflict(
            "Accepted-plan decomposition already exists for this revision with a different child set",
          );
        }

        return existing;
      });

      let currentClaim = initialClaim;
      const newlyCreatedIssues: Array<typeof issues.$inferSelect> = [];

      while (true) {
        const step = await db.transaction(async (tx) => {
          await tx.execute(
            sql`select ${issuePlanDecompositions.id}
                from ${issuePlanDecompositions}
                where ${issuePlanDecompositions.id} = ${currentClaim.id}
                for update`,
          );

          const claim = await tx
            .select()
            .from(issuePlanDecompositions)
            .where(eq(issuePlanDecompositions.id, currentClaim.id))
            .then((rows) => rows[0] ?? null);
          if (!claim)
            throw notFound("Accepted-plan decomposition claim not found");
          if (claim.requestFingerprint !== requestFingerprint) {
            throw conflict(
              "Accepted-plan decomposition already exists for this revision with a different child set",
            );
          }

          const existingChildIssueIds = normalizeIssuePlanDecompositionChildIds(
            claim.childIssueIds,
          );
          if (
            claim.status === "completed" ||
            existingChildIssueIds.length >= data.children.length
          ) {
            const nextIds = existingChildIssueIds.slice(
              0,
              data.children.length,
            );
            if (
              claim.status === "completed" &&
              nextIds.length === data.children.length
            ) {
              return {
                claim,
                createdIssue: null,
              };
            }

            const completedAt = claim.completedAt ?? new Date();
            const ownerPatch = await resolveAcceptedPlanClaimOwner({
              dbOrTx: tx,
              claim,
              actorAgentId: data.actorAgentId,
              actorUserId: data.actorUserId,
              actorRunId: data.actorRunId,
            });
            const [completed] = await tx
              .update(issuePlanDecompositions)
              .set({
                status: "completed",
                childIssueIds: nextIds,
                completedAt,
                ...ownerPatch,
                updatedAt: completedAt,
              })
              .where(eq(issuePlanDecompositions.id, claim.id))
              .returning();
            if (!completed)
              throw new Error(
                "Failed to complete accepted-plan decomposition claim",
              );
            return {
              claim: completed,
              createdIssue: null,
            };
          }

          const nextChildInput = data.children[existingChildIssueIds.length];
          if (!nextChildInput) {
            throw new Error(
              "Accepted-plan decomposition child cursor moved past the requested children",
            );
          }

          let childReused = false;
          const createdChild = await issueService(
            tx as unknown as Db,
          ).createChild(sourceIssue.id, {
            ...nextChildInput,
            onDeduplicated: (reason: any) => {
              childReused = true;
              nextChildInput.onDeduplicated?.(reason);
            },
          });
          const nextIds = [...existingChildIssueIds, createdChild.issue.id];
          const now = new Date();
          const nextStatus =
            nextIds.length === data.children.length ? "completed" : "in_flight";
          const ownerPatch = await resolveAcceptedPlanClaimOwner({
            dbOrTx: tx,
            claim,
            actorAgentId: data.actorAgentId,
            actorUserId: data.actorUserId,
            actorRunId: data.actorRunId,
          });
          const [updatedClaim] = await tx
            .update(issuePlanDecompositions)
            .set({
              status: nextStatus,
              childIssueIds: nextIds,
              completedAt: nextStatus === "completed" ? now : null,
              ...ownerPatch,
              updatedAt: now,
            })
            .where(eq(issuePlanDecompositions.id, claim.id))
            .returning();
          if (!updatedClaim)
            throw new Error(
              "Failed to persist accepted-plan decomposition progress",
            );
          return {
            claim: updatedClaim,
            createdIssue: childReused ? null : createdChild.issue,
          };
        });

        currentClaim = step.claim;
        if (step.createdIssue) {
          newlyCreatedIssues.push(step.createdIssue);
        }
        if (step.claim.status === "completed") break;
      }

      const childIssueIds = normalizeIssuePlanDecompositionChildIds(
        currentClaim.childIssueIds,
      );
      const childIssueRows =
        childIssueIds.length > 0
          ? await db
              .select()
              .from(issues)
              .where(
                and(
                  eq(issues.companyId, sourceIssue.companyId),
                  inArray(issues.id, childIssueIds),
                ),
              )
          : [];
      const childIssueMap = new Map(childIssueRows.map((row) => [row.id, row]));
      const orderedChildIssues = childIssueIds
        .map((childIssueId) => childIssueMap.get(childIssueId))
        .filter((row): row is typeof issues.$inferSelect => Boolean(row));

      const decomposition = serializeAcceptedPlanDecomposition(currentClaim);

      return {
        decomposition,
        childIssueIds: decomposition.childIssueIds,
        childIssues: orderedChildIssues,
        newlyCreatedIssues,
      };
    },
  };
}
