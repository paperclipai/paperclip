import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  approvals,
  recordRequirements,
  records,
  requirements,
  type Db,
} from "@paperclipai/db";
import type {
  ApprovedRequirementSnapshot,
  DecideRecordReviewInput,
  RecordRequirementDto,
  RequestRecordReviewInput,
  ReviewEventType,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../../errors.js";
import { notifyApprovalWork } from "../approval-work-notifications.js";
import type { IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import { issueService } from "../issues.js";
import {
  assertDatabasePermission,
  type DbOrTx,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";
import {
  computeWatchedColumnHashes,
  loadCanonicalRecordViewInTx,
} from "./canonical-record.js";
import { resolveBoardUserRecordActor } from "./responsibility-access.js";
import {
  reconcileDependentsForEntityInTx,
  refreshRecordRequirementCacheInTx,
  wakeTasksUnblockedByRequirements,
} from "./evaluation.js";
import { bufferMatchingReviewEventTriggersInTx } from "./event-triggers.js";
import { hydrateRecordRequirementDtosInTx } from "./requirements.js";

export async function requestRecordReview(
  db: Db,
  companyId: string,
  recordId: string,
  input: RequestRecordReviewInput,
  actor?: RecordServiceActor,
): Promise<RecordRequirementDto[]> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const loadedRecord = await loadCanonicalRecordViewInTx(tx, companyId, recordId);
    if (!loadedRecord) throw notFound("Record not found");

    const database = await resolveDatabaseOrThrow(tx, companyId, loadedRecord.row.databaseId);
    await assertDatabasePermission(tx, database, actor, "update");

    const allPairs = await tx
      .select({
        rr: recordRequirements,
        req: requirements,
      })
      .from(recordRequirements)
      .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          eq(recordRequirements.recordId, recordId),
          isNull(requirements.archivedAt),
        ),
      );

    const requestedIds = new Set(input.recordRequirementIds ?? []);
    const requestedKeys = new Set(input.requirementKeys ?? []);

    const matchedPairs = allPairs.filter(
      ({ rr, req }) => requestedIds.has(rr.id) || requestedKeys.has(req.key),
    );
    if (matchedPairs.length === 0) {
      throw notFound("No matching quality requirements attached to this record");
    }

    const now = new Date();
    const updatedPairs: typeof matchedPairs = [];

    for (const { rr, req } of matchedPairs) {
      if (req.kind !== "quality") {
        throw badRequest(`Requirement '${req.title}' (${req.key}) is kind '${req.kind}', not 'quality'`);
      }

      let approvalId = rr.approvalId ?? null;
      if (req.reviewConfig?.reviewerKind === "human") {
        const approvalPayload: Record<string, unknown> = {
          kind: "record_requirement_review",
          title: `${req.title} — ${loadedRecord.view.title}`,
          summary:
            input.note ??
            req.description ??
            `Human sign-off requested on ${database.name} record "${loadedRecord.view.title}".`,
          recordId,
          recordKey: loadedRecord.view.recordKey,
          recordTitle: loadedRecord.view.title,
          databaseId: database.id,
          databaseName: database.name,
          databasePath: database.path,
          recordRequirementId: rr.id,
          requirementId: req.id,
          requirementKey: req.key,
          requirementTitle: req.title,
          bodyRevision: loadedRecord.view.bodyRevision,
          note: input.note ?? null,
        };

        if (approvalId) {
          await notifyApprovalWork(tx, companyId, { approvalId });
          await tx
            .update(approvals)
            .set({
              status: "pending",
              payload: approvalPayload,
              decisionNote: null,
              decidedByUserId: null,
              decidedAt: null,
              updatedAt: now,
            })
            .where(and(eq(approvals.companyId, companyId), eq(approvals.id, approvalId)));
        } else {
          await notifyApprovalWork(tx, companyId);
          const [createdApproval] = await tx
            .insert(approvals)
            .values({
              companyId,
              type: "request_board_approval",
              requestedByAgentId: actor?.agentId ?? null,
              requestedByUserId: actor?.userId ?? null,
              status: "pending",
              payload: approvalPayload,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          approvalId = createdApproval!.id;
        }
      }

      const [updatedRr] = await tx
        .update(recordRequirements)
        .set({
          reviewPhase: "pending_review",
          reviewRequestedAt: now,
          reviewRequestedByUserId: actor?.userId ?? null,
          reviewRequestedByAgentId: actor?.agentId ?? null,
          approvalId,
          ...(input.note ? { lastReviewNote: input.note } : {}),
          updatedAt: now,
        })
        .where(eq(recordRequirements.id, rr.id))
        .returning();

      const refreshed = await refreshRecordRequirementCacheInTx({
        tx,
        companyId,
        recordRequirement: updatedRr!,
        requirement: req,
        subjectView: loadedRecord.view,
        now,
      });

      await bufferMatchingReviewEventTriggersInTx({
        tx,
        companyId,
        databaseId: database.id,
        recordId,
        requirementId: req.id,
        recordRequirementId: rr.id,
        reviewEventType: "pending_review",
        afterView: loadedRecord.view,
        note: input.note ?? null,
        now,
      });

      updatedPairs.push({ rr: refreshed.updatedRow, req });
    }

    return hydrateRecordRequirementDtosInTx({
      tx,
      companyId,
      pairs: updatedPairs,
      liveRefresh: false,
    });
  });
}

export async function decideRecordReview(
  db: Db,
  companyId: string,
  recordRequirementId: string,
  input: DecideRecordReviewInput,
  actor?: RecordServiceActor,
  deps?: {
    heartbeat?: IssueAssignmentWakeupDeps;
    checkIssueReady?: (issueId: string) => Promise<boolean>;
  },
): Promise<RecordRequirementDto> {
  const newlySatisfiedIds: string[] = [];

  const dto = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const [pair] = await tx
      .select({
        rr: recordRequirements,
        req: requirements,
      })
      .from(recordRequirements)
      .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          eq(recordRequirements.id, recordRequirementId),
        ),
      )
      .limit(1);
    if (!pair) throw notFound("Record requirement not found");

    const { rr, req } = pair;
    const loadedRecord = await loadCanonicalRecordViewInTx(tx, companyId, rr.recordId);
    if (!loadedRecord) throw notFound("Record not found");

    const database = await resolveDatabaseOrThrow(tx, companyId, loadedRecord.row.databaseId);
    await assertDatabasePermission(tx, database, actor, "read");

    const reviewConfig = req.reviewConfig;
    const isHumanRequired =
      reviewConfig?.reviewerKind === "human" ||
      (input.decision === "waived" && req.strength === "required");

    if (isHumanRequired) {
      if (!actor || actor.actorType !== "user") {
        throw forbidden("Human reviewer sign-off is required for this requirement", {
          code: "human_review_required",
        });
      }
      if (
        actor.membershipRole === "viewer" &&
        !actor.isInstanceAdmin &&
        !actor.isLocalImplicit
      ) {
        throw forbidden("Company viewers cannot decide record reviews", {
          code: "viewer_cannot_review",
        });
      }
      if (
        reviewConfig?.reviewerUserId &&
        actor.userId !== reviewConfig.reviewerUserId &&
        !actor.isInstanceAdmin &&
        !actor.isLocalImplicit &&
        actor.membershipRole !== "owner" &&
        actor.membershipRole !== "admin"
      ) {
        throw forbidden("Only the designated reviewer or a company admin can decide this review", {
          code: "designated_reviewer_required",
        });
      }
    } else if (actor?.actorType === "agent") {
      if (
        reviewConfig?.reviewerAgentId &&
        actor.agentId !== reviewConfig.reviewerAgentId
      ) {
        throw forbidden("Only the designated reviewer agent can decide this review", {
          code: "designated_reviewer_agent_required",
        });
      }
      if (
        reviewConfig?.disallowSelfReview !== false &&
        actor.agentId &&
        (actor.agentId === loadedRecord.row.createdByAgentId ||
          actor.agentId === loadedRecord.row.updatedByAgentId)
      ) {
        throw forbidden("Self-review is disallowed on this requirement", {
          code: "self_review_disallowed",
        });
      }
    }

    const now = new Date();
    // Repeating an already-approved non-stale review is idempotent and must not overwrite approvedSnapshot
    if (
      input.decision === "approved" &&
      rr.reviewPhase === "approved" &&
      !rr.cachedIsStaleReview &&
      rr.approvedSnapshot !== null
    ) {
      const hydrated = await hydrateRecordRequirementDtosInTx({
        tx,
        companyId,
        pairs: [{ rr, req }],
        liveRefresh: false,
      });
      return hydrated[0]!;
    }

    let nextReviewPhase = rr.reviewPhase;
    let nextOverride = rr.overrideOutcome;
    let nextResolutionReason = rr.resolutionReason;
    let nextApprovedSnapshot: ApprovedRequirementSnapshot | null = rr.approvedSnapshot ?? null;
    let reviewEventType: ReviewEventType;

    if (input.decision === "approved") {
      nextReviewPhase = "approved";
      nextOverride = null;
      nextResolutionReason = null;
      nextApprovedSnapshot = {
        bodyRevision: loadedRecord.view.bodyRevision,
        columnHashes: computeWatchedColumnHashes(
          loadedRecord.view,
          reviewConfig?.invalidateOnChange.columns,
        ),
        approvedAt: now.toISOString(),
      };
      reviewEventType = "approved";
    } else if (input.decision === "changes_requested") {
      nextReviewPhase = "changes_requested";
      nextApprovedSnapshot = null;
      reviewEventType = "changes_requested";
    } else {
      nextReviewPhase = rr.reviewPhase === "pending_review" ? "not_requested" : rr.reviewPhase;
      nextOverride = "waived";
      nextResolutionReason = input.note ?? "Waived";
      reviewEventType = "waived";
    }

    if (rr.approvalId) {
      await notifyApprovalWork(tx, companyId, { approvalId: rr.approvalId });
      const approvalStatus =
        input.decision === "changes_requested" ? "revision_requested" : "approved";
      await tx
        .update(approvals)
        .set({
          status: approvalStatus,
          decisionNote: input.note ?? null,
          decidedByUserId: actor?.userId ?? null,
          decidedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(approvals.companyId, companyId),
            eq(approvals.id, rr.approvalId),
            inArray(approvals.status, ["pending", "revision_requested"]),
          ),
        );
    }

    const [updatedRr] = await tx
      .update(recordRequirements)
      .set({
        reviewPhase: nextReviewPhase,
        overrideOutcome: nextOverride,
        resolutionReason: nextResolutionReason,
        ...(input.decision === "waived"
          ? {
              resolvedByUserId: actor?.userId ?? null,
              resolvedByAgentId: actor?.agentId ?? null,
              resolvedAt: now,
            }
          : {}),
        approvedSnapshot: nextApprovedSnapshot,
        lastReviewNote: input.note ?? null,
        lastReviewedByUserId: actor?.userId ?? null,
        lastReviewedByAgentId: actor?.agentId ?? null,
        lastReviewedAt: now,
        updatedAt: now,
      })
      .where(eq(recordRequirements.id, rr.id))
      .returning();

    const refreshed = await refreshRecordRequirementCacheInTx({
      tx,
      companyId,
      recordRequirement: updatedRr!,
      requirement: req,
      subjectView: loadedRecord.view,
      now,
    });

    if (refreshed.previousOutcome === "unmet" && refreshed.evaluated.outcome !== "unmet") {
      newlySatisfiedIds.push(rr.id);
      const depRes = await reconcileDependentsForEntityInTx({
        tx,
        companyId,
        recordRequirementId: rr.id,
        now,
      });
      newlySatisfiedIds.push(...depRes.newlySatisfiedRecordRequirementIds);
    } else if (refreshed.previousOutcome !== "unmet" && refreshed.evaluated.outcome === "unmet") {
      await reconcileDependentsForEntityInTx({
        tx,
        companyId,
        recordRequirementId: rr.id,
        now,
      });
    }

    await bufferMatchingReviewEventTriggersInTx({
      tx,
      companyId,
      databaseId: database.id,
      recordId: rr.recordId,
      requirementId: req.id,
      recordRequirementId: rr.id,
      reviewEventType,
      afterView: loadedRecord.view,
      note: input.note ?? null,
      now,
    });

    const hydrated = await hydrateRecordRequirementDtosInTx({
      tx,
      companyId,
      pairs: [{ rr: refreshed.updatedRow, req }],
      liveRefresh: false,
    });
    return hydrated[0]!;
  });

  if (newlySatisfiedIds.length > 0 && deps?.checkIssueReady) {
    await wakeTasksUnblockedByRequirements({
      db,
      companyId,
      satisfiedRecordRequirementIds: newlySatisfiedIds,
      heartbeat: deps.heartbeat,
      checkIssueReady: deps.checkIssueReady,
    });
  }

  return dto;
}

export async function assertCanResolveRecordReviewBoardApproval(params: {
  db: Db;
  approvalId: string;
  userId: string;
}): Promise<void> {
  const { db, approvalId, userId } = params;
  const [linked] = await db
    .select({
      rr: recordRequirements,
      req: requirements,
      databaseId: records.databaseId,
    })
    .from(recordRequirements)
    .innerJoin(requirements, eq(requirements.id, recordRequirements.requirementId))
    .innerJoin(records, eq(records.id, recordRequirements.recordId))
    .where(eq(recordRequirements.approvalId, approvalId))
    .limit(1);
  if (!linked) return;

  const actor = await resolveBoardUserRecordActor(db, linked.rr.companyId, userId);
  const database = await resolveDatabaseOrThrow(db, linked.rr.companyId, linked.databaseId, {
    includeArchived: true,
  });
  await assertDatabasePermission(db, database, actor, "read");

  if (
    actor.membershipRole === "viewer" &&
    !actor.isInstanceAdmin &&
    !actor.isLocalImplicit
  ) {
    throw forbidden("Company viewers cannot decide record reviews", {
      code: "viewer_cannot_review",
    });
  }

  const reviewConfig = linked.req.reviewConfig;
  if (
    reviewConfig?.reviewerUserId &&
    actor.userId !== reviewConfig.reviewerUserId &&
    !actor.isInstanceAdmin &&
    !actor.isLocalImplicit &&
    actor.membershipRole !== "owner" &&
    actor.membershipRole !== "admin"
  ) {
    throw forbidden("Only the designated reviewer or a company admin can decide this review", {
      code: "designated_reviewer_required",
    });
  }
}

/**
 * Keeps `record_requirements` synchronized when a board user approves, rejects,
 * or requests revision directly on the linked Inbox `approvals` row.
 */
export async function syncRecordReviewFromBoardApproval(params: {
  db: Db;
  approvalId: string;
  status: "approved" | "rejected" | "revision_requested";
  userId: string;
  note?: string | null;
  deps?: {
    heartbeat?: IssueAssignmentWakeupDeps;
    checkIssueReady?: (issueId: string) => Promise<boolean>;
  };
}): Promise<void> {
  const { db, approvalId, status, userId, note, deps } = params;
  const [linked] = await db
    .select({
      id: recordRequirements.id,
      companyId: recordRequirements.companyId,
    })
    .from(recordRequirements)
    .where(eq(recordRequirements.approvalId, approvalId))
    .limit(1);
  if (!linked) return;

  const actor = await resolveBoardUserRecordActor(db, linked.companyId, userId);
  const decision = status === "approved" ? "approved" : "changes_requested";
  const resolvedDeps = {
    heartbeat:
      deps?.heartbeat ?? (await import("../heartbeat.js")).heartbeatService(db),
    checkIssueReady:
      deps?.checkIssueReady ??
      (async (issueId: string) =>
        (await issueService(db).getDependencyReadiness(issueId)).isDependencyReady),
  };
  await decideRecordReview(
    db,
    linked.companyId,
    linked.id,
    { decision, note: note ?? null },
    actor,
    resolvedDeps,
  );
}
