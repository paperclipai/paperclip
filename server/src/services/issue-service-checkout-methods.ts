import type { Db } from "@paperclipai/db";
import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { notifyActiveRunSilence } from "./live-run-recovery-notifications.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyIssueAttentionRetentionWork } from "./retention-work-notifications.js";
import { notifyRoutineExecutionStatus } from "./routine-execution-status-notifications.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { notifyExternalConversationSettlement } from "./external-conversation-settlement-notifications.js";
import { notifyApprovalWork } from "./approval-work-notifications.js";
import { notifyDecisionTargetIssueRemoval } from "./decision-targets.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";
import { requestRestorePointDeletion } from "./git-restore-point-ledger.js";
import { requestIssueConnectionContentDeletion } from "./tool-access/connections/issue-content-deletion.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { resolveResponsibleUserIdForAssignmentUpdate } from "./issue-responsible-user.js";
import { isExplicitContinuationRetryClaim } from "./explicit-continuation-retry-claim.js";
import { nativeManualAdmissionHoldsExecution } from "./native-runtime/native-runner-ownership.js";
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { assets, documents, heartbeatRuns, externalObjectMentions, issueAttachments, issueDocuments, issues, labels } from "@paperclipai/db";
import { conflict, notFound, unprocessable } from "../errors.js";
import { isForeignKeyViolation } from "../db-errors.js";
import { assertAssignableAgent } from "./agent-assignability.js";
import { ensurePreviousResponsibleUserAccessGrant } from "./issue-blocker-attention.js";
import type { issueTreeControlService } from "./issue-tree-control.js";

type Ctx = {
  TERMINAL_HEARTBEAT_RUN_STATUSES: any;
  adoptStaleCheckoutRun: (...args: any[]) => Promise<any>;
  adoptUnownedCheckoutRun: (...args: any[]) => Promise<any>;
  clearCheckoutRunIfTerminal: (...args: any[]) => Promise<any>;
  clearExecutionRunIfTerminal: (...args: any[]) => Promise<any>;
  clearStaleRunLocksIfTerminal: (...args: any[]) => Promise<any>;
  db: Db;
  isTreeHoldInteractionCheckoutAllowed: (...args: any[]) => Promise<any>;
  listIssueDependencyReadinessMap: (...args: any[]) => Promise<any>;
  listUnresolvedBlockerDetails: (...args: any[]) => Promise<any>;
  options: any;
  rethrowMissingCheckoutRun: (...args: any[]) => any;
  sameRunLock: (...args: any[]) => any;
  treeControlSvc: ReturnType<typeof issueTreeControlService>;
  withIssueLabels: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createIssueCheckoutServiceMethods(ctx: Ctx) {
  const { TERMINAL_HEARTBEAT_RUN_STATUSES, adoptStaleCheckoutRun, adoptUnownedCheckoutRun, clearCheckoutRunIfTerminal, clearExecutionRunIfTerminal, clearStaleRunLocksIfTerminal, db, isTreeHoldInteractionCheckoutAllowed, listIssueDependencyReadinessMap, listUnresolvedBlockerDetails, options, rethrowMissingCheckoutRun, sameRunLock, treeControlSvc, withIssueLabels } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    remove: (id: string, actorAgentId?: string | null) =>
      db.transaction(async (tx) => {
        const [task] = await tx.select({ companyId: issues.companyId, parentId: issues.parentId,
          executionWorkspaceId: issues.executionWorkspaceId }).from(issues).where(eq(issues.id, id)).for("update");
        if (task) await assertAgentInteraction(tx, { companyId: task.companyId, actorAgentId,
          operation: "edit", issueId: id, lock: true });
        const attachmentAssetIds = await tx
          .select({ assetId: issueAttachments.assetId })
          .from(issueAttachments)
          .where(eq(issueAttachments.issueId, id));
        const issueDocumentIds = await tx
          .select({ documentId: issueDocuments.documentId })
          .from(issueDocuments)
          .where(eq(issueDocuments.issueId, id));

        let removedIssue;
        try {
          await notifyTerminalWorkspaceWork(tx, `issue:${id}`);
          if (task?.parentId) await notifyTerminalWorkspaceWork(tx, `issue:${task.parentId}`);
          if (task?.executionWorkspaceId) await notifyTerminalWorkspaceWork(tx, `workspace:${task.executionWorkspaceId}`);
          await requestRestorePointDeletion(tx, { sourceIssueId: id });
          const [owner] = await tx.select({ companyId: issues.companyId }).from(issues).where(eq(issues.id, id));
          if (owner) {
            await notifyIssueAttentionRetentionWork(tx, { companyId: owner.companyId, issueId: id });
            await notifyExternalConversationSettlement(tx, { companyId: owner.companyId });
            const mentionedObjects = await tx.selectDistinct({ objectId: externalObjectMentions.objectId })
              .from(externalObjectMentions)
              .where(and(
                eq(externalObjectMentions.companyId, owner.companyId),
                eq(externalObjectMentions.sourceIssueId, id),
                isNotNull(externalObjectMentions.objectId),
              ));
            for (const mention of mentionedObjects) await notifyExternalObjectRefresh(tx, owner.companyId, mention.objectId!);
            await notifyApprovalWork(tx, owner.companyId);
          }
          await notifyDecisionTargetIssueRemoval(tx, id);
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
          // A deleted task releases its dependents and parent without changing their rows.
          await notifyRunDispatch(tx, owner ? { companyId: owner.companyId, everyTask: true } : undefined);
          if (owner) {
            await notifyDeferredExecutionEligibility(tx, owner);
            await notifyActiveRunSilence(tx, { companyId: owner.companyId, issueId: id });
          }
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
          await notifyRoutineExecutionStatus(tx, id);
          if (owner) {
            await requestIssueConnectionContentDeletion(tx as unknown as Db, { companyId: owner.companyId, issueId: id, actorAgentId });
          }
          removedIssue = await tx
            .delete(issues)
            .where(eq(issues.id, id))
            .returning()
            .then((rows) => rows[0] ?? null);
        } catch (err) {
          // A foreign key to issues.id without a delete policy blocks the delete
          // and raises SQLSTATE 23503. Map it to a clear 409 instead of a bare
          // 500. This also covers the decisions table, whose NOT NULL references
          // to issues.id stay restricted on purpose.
          if (isForeignKeyViolation(err)) {
            throw conflict(
              "Issue cannot be deleted because another record still references it.",
            );
          }
          throw err;
        }

        if (removedIssue && attachmentAssetIds.length > 0) {
          await tx.delete(assets).where(
            inArray(
              assets.id,
              attachmentAssetIds.map((row) => row.assetId),
            ),
          );
        }

        if (removedIssue && issueDocumentIds.length > 0) {
          await tx.delete(documents).where(
            inArray(
              documents.id,
              issueDocumentIds.map((row) => row.documentId),
            ),
          );
        }

        if (!removedIssue) return null;
        const [enriched] = await withIssueLabels(tx, [removedIssue]);
        return enriched;
      }),

    checkout: async (
      id: string,
      agentId: string,
      expectedStatuses: string[],
      checkoutRunId: string | null,
      options: {
        blockedState?: { lastStatusDecisionId: string; statusVersion: number };
        actorUserId?: string | null;
        companyId?: string;
        includeLabels?: boolean;
      } = {},
    ): Promise<
      Awaited<ReturnType<typeof withIssueLabels>>[number] & {
        checkoutChanges?: {
          responsibleUserId: { from: string | null; to: string | null };
        };
      }
    > => {
      const companyId =
        options.companyId ??
        (
          await db
            .select({ companyId: issues.companyId })
            .from(issues)
            .where(eq(issues.id, id))
            .then((rows) => rows[0] ?? null)
        )?.companyId;
      if (!companyId) throw notFound("Issue not found");
      const now = new Date();
      const [, activePauseHold, dependencyReadiness] = await Promise.all([
        assertAssignableAgent(db, companyId, agentId, {
          kind: "work",
        }),
        treeControlSvc.getActivePauseHoldGate(companyId, id),
        listIssueDependencyReadinessMap(db, companyId, [id]),
      ]);
      if (
        activePauseHold &&
        !(await isTreeHoldInteractionCheckoutAllowed(
          companyId,
          checkoutRunId,
          activePauseHold,
        ))
      ) {
        throw conflict("Issue checkout blocked by active subtree pause hold", {
          issueId: id,
          holdId: activePauseHold.holdId,
          rootIssueId: activePauseHold.rootIssueId,
          mode: activePauseHold.mode,
          securityPrinciples: [
            "Complete Mediation",
            "Fail Securely",
            "Secure Defaults",
          ],
        });
      }

      await clearStaleRunLocksIfTerminal(id, companyId);

      const readiness = dependencyReadiness.get(id);
      const unresolvedBlockerIssueIds =
        readiness?.unresolvedBlockerIssueIds ?? [];
      if (unresolvedBlockerIssueIds.length > 0) {
        const unresolvedBlockers = await listUnresolvedBlockerDetails(
          db,
          companyId,
          unresolvedBlockerIssueIds,
          readiness?.pendingFinalizeBlockerIssueIds,
        );
        throw unprocessable("Issue is blocked by unresolved blockers", {
          unresolvedBlockerIssueIds,
          unresolvedBlockers,
        });
      }

      const sameRunAssigneeCondition = checkoutRunId
        ? and(
            eq(issues.assigneeAgentId, agentId),
            or(
              isNull(issues.checkoutRunId),
              eq(issues.checkoutRunId, checkoutRunId),
            ),
          )
        : and(
            eq(issues.assigneeAgentId, agentId),
            isNull(issues.checkoutRunId),
          );
      const executionLockCondition = checkoutRunId
        ? or(
            isNull(issues.executionRunId),
            eq(issues.executionRunId, checkoutRunId),
          )
        : isNull(issues.executionRunId);
      const checkoutResult = await db.transaction(async tx => {
        await assertAgentInteraction(tx as unknown as Db, {
          companyId, actorAgentId: agentId, operation: "assign",
          issueId: id, targetAgentId: agentId, lock: true,
        });
        const checkoutPrevious = options.actorUserId
          ? await tx
              .select({
                assigneeAgentId: issues.assigneeAgentId,
                assigneeUserId: issues.assigneeUserId,
                responsibleUserId: issues.responsibleUserId,
                createdByUserId: issues.createdByUserId,
                conversationAgentId: issues.conversationAgentId,
                originKind: issues.originKind,
              })
              .from(issues)
              .where(and(eq(issues.id, id), eq(issues.companyId, companyId)))
              .for("update")
              .then((rows) => rows[0] ?? null)
          : null;
        const claimedResponsibleUserId = checkoutPrevious
          ? resolveResponsibleUserIdForAssignmentUpdate({
              previousAssigneeAgentId: checkoutPrevious.assigneeAgentId,
              previousAssigneeUserId: checkoutPrevious.assigneeUserId,
              nextAssigneeAgentId: agentId,
              nextAssigneeUserId: null,
              nextStatus: "in_progress",
              previousResponsibleUserId: checkoutPrevious.responsibleUserId,
              actorUserId: options.actorUserId,
              conversationAgentId: checkoutPrevious.conversationAgentId,
              originKind: checkoutPrevious.originKind,
            })
          : undefined;
        await Promise.all([
          notifyIssueAttentionRetentionWork(tx, { companyId, issueId: id }),
          notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors),
          notifyRunDispatch(tx, { companyId, issueId: id }),
          notifyDeferredExecutionEligibility(tx, { companyId }),
          notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers),
          notifyRoutineExecutionStatus(tx, id),
        ]);
        const row = await tx
          .update(issues)
          .set({
            assigneeAgentId: agentId,
            assigneeUserId: null,
            checkoutRunId,
            executionRunId: checkoutRunId,
            status: "in_progress",
            startedAt: now,
            updatedAt: now,
            ...(claimedResponsibleUserId !== undefined ? { responsibleUserId: claimedResponsibleUserId } : {}),
            ...(expectedStatuses.includes("blocked") ? {
              unblockDescriptor: sql`case when ${issues.status} = 'blocked' then null else ${issues.unblockDescriptor} end`,
              blockedTransitionAt: sql`case when ${issues.status} = 'blocked' then null else ${issues.blockedTransitionAt} end`,
              blockedOwnerNotifiedAt: sql`case when ${issues.status} = 'blocked' then null else ${issues.blockedOwnerNotifiedAt} end`,
            } : {}),
          })
          .where(
            and(
              eq(issues.id, id),
              eq(issues.companyId, companyId),
              inArray(issues.status, expectedStatuses),
              options.blockedState ? or(
                ne(issues.status, "blocked"),
                and(eq(issues.lastStatusDecisionId, options.blockedState.lastStatusDecisionId),
                  eq(issues.statusVersion, options.blockedState.statusVersion)),
              ) : undefined,
              or(isNull(issues.assigneeAgentId), sameRunAssigneeCondition),
              executionLockCondition,
            ),
          )
          .returning()
          .then((rows) => rows[0] ?? null);
        if (row && claimedResponsibleUserId !== undefined) {
          await ensurePreviousResponsibleUserAccessGrant(tx, row, checkoutPrevious, {
            userId: options.actorUserId ?? null,
          });
        }
        const responsibleUserChange =
          row &&
          claimedResponsibleUserId !== undefined &&
          checkoutPrevious != null &&
          row.responsibleUserId !== checkoutPrevious.responsibleUserId
            ? {
                from: checkoutPrevious.responsibleUserId,
                to: row.responsibleUserId,
              }
            : null;
        return { row, responsibleUserChange };
      }).catch((error: unknown) => rethrowMissingCheckoutRun(error, checkoutRunId));

      const formatCheckedOutIssue = async (row: typeof issues.$inferSelect) =>
        options.includeLabels === false
          ? {
              ...row,
              labelIds: [] as string[],
              labels: [] as Awaited<ReturnType<typeof withIssueLabels>>[number]["labels"],
            }
          : (await withIssueLabels(db, [row]))[0]!;

      if (checkoutResult.row) {
        const enriched = await formatCheckedOutIssue(checkoutResult.row);
        if (checkoutResult.responsibleUserChange) {
          return {
            ...enriched,
            checkoutChanges: {
              responsibleUserId: checkoutResult.responsibleUserChange,
            },
          };
        }
        return enriched;
      }

      const current = await db
        .select({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(and(eq(issues.id, id), eq(issues.companyId, companyId)))
        .then((rows) => rows[0] ?? null);

      if (!current) throw notFound("Issue not found");

      if (
        current.assigneeAgentId === agentId &&
        current.status === "in_progress" &&
        current.checkoutRunId == null &&
        (current.executionRunId == null ||
          current.executionRunId === checkoutRunId) &&
        checkoutRunId
      ) {
        const adopted = await db.transaction(async tx => {
          return tx
          .update(issues)
          .set({
            checkoutRunId,
            executionRunId: checkoutRunId,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(issues.id, id),
              eq(issues.companyId, companyId),
              eq(issues.status, "in_progress"),
              eq(issues.assigneeAgentId, agentId),
              isNull(issues.checkoutRunId),
              or(
                isNull(issues.executionRunId),
                eq(issues.executionRunId, checkoutRunId),
              ),
            ),
          )
          .returning()
          .then((rows) => rows[0] ?? null);
        }).catch((error: unknown) => rethrowMissingCheckoutRun(error, checkoutRunId));
        if (adopted) {
          return formatCheckedOutIssue(adopted);
        }
      }

      if (
        checkoutRunId &&
        current.assigneeAgentId === agentId &&
        current.status === "in_progress" &&
        current.checkoutRunId &&
        current.checkoutRunId !== checkoutRunId
      ) {
        const staleAdoption = await adoptStaleCheckoutRun({
          issueId: id,
          actorAgentId: agentId,
          actorRunId: checkoutRunId,
          expectedCheckoutRunId: current.checkoutRunId,
        });
        if (staleAdoption.adopted) {
          const row = await db
            .select()
            .from(issues)
            .where(eq(issues.id, id))
            .then((rows) => rows[0] ?? null);
          if (!row) throw notFound("Issue not found");
          return formatCheckedOutIssue(row);
        }
      }

      // Adopt stale executionRunId — if the execution lock points to a terminal/missing run, clear it and proceed.
      // Only adopts when the caller's expectedStatuses guard still holds; preserves any existing assigneeUserId
      // and preserves the original startedAt when the issue is already in_progress.
      if (
        checkoutRunId &&
        current.executionRunId &&
        current.executionRunId !== checkoutRunId &&
        (current.assigneeAgentId === agentId || current.assigneeAgentId == null)
      ) {
        const executionRun = await db.select().from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, current.executionRunId)).then(rows => rows[0] ?? null);
        const stale = !executionRun || TERMINAL_HEARTBEAT_RUN_STATUSES.has(executionRun.status);
        if (stale && !isExplicitContinuationRetryClaim({ ...current, companyId }, executionRun)) {
          const now = new Date();
          const adoptionSet: Record<string, unknown> = {
            assigneeAgentId: agentId,
            checkoutRunId,
            executionRunId: checkoutRunId,
            executionAgentNameKey: null,
            executionLockedAt: now,
            status: "in_progress",
            updatedAt: now,
          };
          if (current.status !== "in_progress") {
            adoptionSet.startedAt = now;
          }
          const staleExecutionRunId = current.executionRunId;
          const adopted = await db.transaction(async tx => {
            await tx.execute(sql`select ${issues.id} from ${issues} where ${issues.id} = ${id}
              and ${issues.companyId} = ${companyId} for update`);
            if (await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
              { companyId, runId: staleExecutionRunId, issueId: id })) return null;
            await Promise.all([
              notifyIssueAttentionRetentionWork(tx, { companyId, issueId: id }),
              notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors),
              notifyRunDispatch(tx, { companyId }),
              notifyDeferredExecutionEligibility(tx, { companyId }),
              notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers),
              notifyRoutineExecutionStatus(tx, id),
            ]);
            return tx
              .update(issues)
              .set(adoptionSet)
              .where(
                and(
                  eq(issues.id, id),
                  eq(issues.companyId, companyId),
                  inArray(issues.status, expectedStatuses),
                  eq(issues.executionRunId, staleExecutionRunId),
                  or(
                    isNull(issues.assigneeAgentId),
                    eq(issues.assigneeAgentId, agentId),
                  ),
                ),
              )
              .returning()
              .then((rows) => rows[0] ?? null);
          }).catch((error: unknown) => rethrowMissingCheckoutRun(error, checkoutRunId));
          if (adopted) {
            return formatCheckedOutIssue(adopted);
          }
        }
      }

      // If this run already owns it and it's in_progress, return it (no self-409)
      if (
        current.assigneeAgentId === agentId &&
        current.status === "in_progress" &&
        sameRunLock(current.checkoutRunId, checkoutRunId)
      ) {
        const row = await db
          .select()
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);
        if (!row) throw notFound("Issue not found");
        return formatCheckedOutIssue(row);
      }

      throw conflict("Issue checkout conflict", {
        issueId: current.id,
        status: current.status,
        assigneeAgentId: current.assigneeAgentId,
        checkoutRunId: current.checkoutRunId,
        executionRunId: current.executionRunId,
      });
    },

    assertCheckoutOwner: async (
      id: string,
      actorAgentId: string,
      actorRunId: string | null,
    ) => {
      await clearExecutionRunIfTerminal(id);
      await clearCheckoutRunIfTerminal(id);
      const loadCurrent = () =>
        db
          .select({
            id: issues.id,
            status: issues.status,
            assigneeAgentId: issues.assigneeAgentId,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);
      const current = await loadCurrent();

      if (!current) throw notFound("Issue not found");

      const resolveSameRunOwnership = (candidate: {
        id: string;
        status: string;
        assigneeAgentId: string | null;
        checkoutRunId: string | null;
        executionRunId: string | null;
      }) => {
        if (
          candidate.status === "in_progress" &&
          candidate.assigneeAgentId === actorAgentId &&
          sameRunLock(candidate.checkoutRunId, actorRunId)
        ) {
          return { ...candidate, adoptedFromRunId: null as string | null };
        }
        return null;
      };

      const canAdoptUnownedCheckout = (candidate: {
        status: string;
        assigneeAgentId: string | null;
        checkoutRunId: string | null;
        executionRunId: string | null;
      }) =>
        actorRunId &&
        candidate.status === "in_progress" &&
        candidate.assigneeAgentId === actorAgentId &&
        candidate.checkoutRunId == null &&
        (candidate.executionRunId == null ||
          candidate.executionRunId === actorRunId);

      const resolveOwnership = async (candidate: {
        id: string;
        status: string;
        assigneeAgentId: string | null;
        checkoutRunId: string | null;
        executionRunId: string | null;
      }) => {
        const sameRunOwnership = resolveSameRunOwnership(candidate);
        if (sameRunOwnership)
          return { ownership: sameRunOwnership, latest: null };

        if (canAdoptUnownedCheckout(candidate)) {
          const adopted = await adoptUnownedCheckoutRun({
            issueId: id,
            actorAgentId,
            actorRunId: actorRunId!,
          });

          if (adopted) {
            return {
              ownership: {
                ...adopted,
                adoptedFromRunId: null as string | null,
              },
              latest: null,
            };
          }
        }

        if (
          actorRunId &&
          candidate.status === "in_progress" &&
          candidate.assigneeAgentId === actorAgentId &&
          candidate.checkoutRunId &&
          candidate.checkoutRunId !== actorRunId
        ) {
          const previousCheckoutRunId = candidate.checkoutRunId;
          const staleAdoption = await adoptStaleCheckoutRun({
            issueId: id,
            actorAgentId,
            actorRunId,
            expectedCheckoutRunId: previousCheckoutRunId,
          });

          if (staleAdoption.adopted) {
            return {
              ownership: {
                ...staleAdoption.adopted,
                adoptedFromRunId: previousCheckoutRunId,
              },
              latest: null,
            };
          }

          if (staleAdoption.latest) {
            const latestOwnership = resolveSameRunOwnership(
              staleAdoption.latest,
            );
            if (latestOwnership)
              return {
                ownership: latestOwnership,
                latest: staleAdoption.latest,
              };
            return { ownership: null, latest: staleAdoption.latest };
          }
        }

        return { ownership: null, latest: null };
      };

      const resolved = await resolveOwnership(current);
      if (resolved.ownership) return resolved.ownership;

      const latest = resolved.latest ?? (await loadCurrent());
      if (!latest) throw notFound("Issue not found");
      const resolvedLatest = await resolveOwnership(latest);
      if (resolvedLatest.ownership) return resolvedLatest.ownership;
      if (resolvedLatest.latest) {
        throw conflict("Issue run ownership conflict", {
          issueId: resolvedLatest.latest.id,
          status: resolvedLatest.latest.status,
          assigneeAgentId: resolvedLatest.latest.assigneeAgentId,
          checkoutRunId: resolvedLatest.latest.checkoutRunId,
          executionRunId: resolvedLatest.latest.executionRunId,
          actorAgentId,
          actorRunId,
        });
      }

      throw conflict("Issue run ownership conflict", {
        issueId: latest.id,
        status: latest.status,
        assigneeAgentId: latest.assigneeAgentId,
        checkoutRunId: latest.checkoutRunId,
        executionRunId: latest.executionRunId,
        actorAgentId,
        actorRunId,
      });
    },
  };
}
