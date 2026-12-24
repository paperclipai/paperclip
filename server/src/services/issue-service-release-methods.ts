import type { Db } from "@paperclipai/db";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyIssueAttentionRetentionWork } from "./retention-work-notifications.js";
import { notifyRoutineExecutionStatus } from "./routine-execution-status-notifications.js";
import { notifyExternalConversationSettlement } from "./external-conversation-settlement-notifications.js";
import { notifyNativeStatusReassessment } from "./native-status-reassessment-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "./unsafe-workspace-export-notifications.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { nativeManualAdmissionHoldsExecution } from "./native-runtime/native-runner-ownership.js";
import { reconcileDependentsForEntityInTx } from "./coordination/evaluation.js";
import { eq, sql } from "drizzle-orm";
import { issues } from "@paperclipai/db";
import { conflict } from "../errors.js";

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
  db: Db;
  executeIssuePostCommitActions: (...args: any[]) => Promise<any>;
  isTerminalOrMissingHeartbeatRun: (...args: any[]) => Promise<any>;
  options: any;
  sameRunLock: (...args: any[]) => any;
  withIssueLabels: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createIssueReleaseServiceMethods(ctx: Ctx) {
  const { db, executeIssuePostCommitActions, isTerminalOrMissingHeartbeatRun, options, sameRunLock, withIssueLabels } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    release: async (
      id: string,
      actorAgentId?: string,
      actorRunId?: string | null,
    ) => {
      const releasePostCommitActions: IssuePostCommitAction[] = [];
      const released = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${issues.id} = ${id} for update`,
        );
        const existing = await tx
          .select()
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);

        if (!existing) return null;
        if (
          actorAgentId &&
          existing.assigneeAgentId &&
          existing.assigneeAgentId !== actorAgentId
        ) {
          throw conflict("Only assignee can release issue");
        }
        if (
          actorAgentId &&
          existing.status === "in_progress" &&
          existing.assigneeAgentId === actorAgentId &&
          existing.checkoutRunId &&
          !sameRunLock(existing.checkoutRunId, actorRunId ?? null)
        ) {
          const stale = await isTerminalOrMissingHeartbeatRun(
            existing.checkoutRunId,
            tx,
          );
          if (!stale || await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
            { companyId: existing.companyId, runId: existing.checkoutRunId, issueId: id })) {
            throw conflict("Only checkout run can release issue", {
              issueId: existing.id,
              assigneeAgentId: existing.assigneeAgentId,
              checkoutRunId: existing.checkoutRunId,
              actorRunId: actorRunId ?? null,
            });
          }
        }

        // Terminal assignment records who owned the work, not a live execution
        // claim. Cleanup must preserve it; unfinished release still relinquishes it.
        const isTerminal = existing.status === "done" || existing.status === "cancelled";
        const releaseStatus =
          existing.status === "in_progress" ? "todo" : existing.status;
        await notifyTerminalWorkspaceWork(tx, `issue:${id}`);
        await notifyNativeStatusReassessment(tx, { companyId: existing.companyId, issueId: id });
        await notifyIssueAttentionRetentionWork(tx, { companyId: existing.companyId, issueId: id });
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        await notifyRunDispatch(tx, { companyId: existing.companyId, issueId: id });
        await notifyDeferredExecutionEligibility(tx, { companyId: existing.companyId });
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
        await notifyRoutineExecutionStatus(tx, id);
        const updated = await tx
          .update(issues)
          .set({
            status: releaseStatus,
            assigneeAgentId: isTerminal ? existing.assigneeAgentId : null,
            checkoutRunId: null,
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(issues.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!updated) return null;
        const [enriched] = await withIssueLabels(tx, [updated]);
        if (
          !updated.conversationAgentId &&
          (existing.status !== updated.status ||
            existing.assigneeAgentId !== updated.assigneeAgentId)
        ) {
          const coordRes = await reconcileDependentsForEntityInTx({
            tx: tx as unknown as Db,
            companyId: updated.companyId,
            issueId: updated.id,
          });
          if (coordRes.newlySatisfiedRecordRequirementIds.length > 0) {
            releasePostCommitActions.push({
              type: "wake_coordination_dependents",
              companyId: updated.companyId,
              satisfiedRecordRequirementIds: coordRes.newlySatisfiedRecordRequirementIds,
            });
          }
        }
        return enriched;
      });
      await executeIssuePostCommitActions(db, releasePostCommitActions);
      return released;
    },

    adminForceRelease: async (
      id: string,
      options: { clearAssignee?: boolean } = {},
    ) => {
      const forceReleasePostCommitActions: IssuePostCommitAction[] = [];
      const forceReleased = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${issues.id} = ${id} for update`,
        );
        const existing = await tx
          .select({
            id: issues.id,
            companyId: issues.companyId,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(eq(issues.id, id))
          .then((rows) => rows[0] ?? null);
        if (!existing) return null;

        const patch: Partial<typeof issues.$inferInsert> = {
          checkoutRunId: null,
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: new Date(),
        };
        if (options.clearAssignee) {
          patch.assigneeAgentId = null;
        }

        await notifyIssueAttentionRetentionWork(tx, { companyId: existing.companyId, issueId: id });
        await notifyTerminalWorkspaceWork(tx, `issue:${id}`);
        if (existing.checkoutRunId || existing.executionRunId || options.clearAssignee) {
          await notifyExternalConversationSettlement(tx, { companyId: existing.companyId, issueId: id });
          await notifyNativeStatusReassessment(tx, { companyId: existing.companyId, issueId: id });
        }
        if (existing.checkoutRunId || existing.executionRunId) {
          await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: existing.companyId, issueId: id });
        }
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        await notifyRunDispatch(tx, { companyId: existing.companyId, issueId: id });
        await notifyDeferredExecutionEligibility(tx, { companyId: existing.companyId });
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
        await notifyRoutineExecutionStatus(tx, id);
        const updated = await tx
          .update(issues)
          .set(patch)
          .where(eq(issues.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!updated) return null;

        const [enriched] = await withIssueLabels(tx, [updated]);
        if (options.clearAssignee && !updated.conversationAgentId) {
          const coordRes = await reconcileDependentsForEntityInTx({
            tx: tx as unknown as Db,
            companyId: updated.companyId,
            issueId: updated.id,
          });
          if (coordRes.newlySatisfiedRecordRequirementIds.length > 0) {
            forceReleasePostCommitActions.push({
              type: "wake_coordination_dependents",
              companyId: updated.companyId,
              satisfiedRecordRequirementIds: coordRes.newlySatisfiedRecordRequirementIds,
            });
          }
        }
        return {
          issue: enriched,
          previous: {
            checkoutRunId: existing.checkoutRunId,
            executionRunId: existing.executionRunId,
          },
        };
      });
      await executeIssuePostCommitActions(db, forceReleasePostCommitActions);
      return forceReleased;
    },
  };
}
