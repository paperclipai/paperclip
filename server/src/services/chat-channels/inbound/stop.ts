import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentWakeupRequests,
  chatActions,
  chatConversations,
  chatDeliveries,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { finishRunTrace } from "../../../task-run-trace.js";
import { canActorReadIssuePrivacy } from "../../authorization.js";
import type { DbOrTransaction, DbTransaction, EndpointRow } from "../runtime-types.js";

export type StopActiveConversationWorkHeartbeat = {
  cancelRun?: (
    runId: string,
    reason?: string,
    options?: {
      errorCode?: string;
      eventMessage?: string;
      eventPayload?: Record<string, unknown>;
      resultJson?: Record<string, unknown>;
    },
  ) => Promise<unknown>;
};

function payloadString(payload: unknown, key: string): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function shouldCancelBySourceOrCutoff(
  commentId: string | null,
  createdAt: Date,
  earlierCommentIds: Set<string>,
  laterCommentIds: Set<string>,
  cutoff: Date,
): boolean {
  if (commentId && earlierCommentIds.has(commentId)) return true;
  if (commentId && laterCommentIds.has(commentId)) return false;
  return createdAt.getTime() <= cutoff.getTime();
}

export async function stopActiveConversationWork(
  db: Db,
  input: {
    endpoint: EndpointRow;
    conversationId: string;
    issueId: string;
    principalId: string;
    beforeTimestamp?: Date;
    reason?: string;
    lockCurrentPrincipalAuthorization: (
      tx: DbOrTransaction,
      endpoint: EndpointRow,
      principalId: string,
    ) => Promise<{ allowed: boolean; userId: string | null }>;
    authorizeRuntime?: (tx: DbTransaction) => Promise<boolean>;
    isRuntimeCurrent?: () => boolean;
    heartbeat?: StopActiveConversationWorkHeartbeat;
  },
): Promise<
  | { authorized: false; stoppedRuns: 0; cancelledWakeups: 0; cancelledInboundActions: 0 }
  | { authorized: true; stoppedRuns: number; cancelledWakeups: number; cancelledInboundActions: number }
> {
  const reason = input.reason ?? "Stopped from chat";
  const cutoff = input.beforeTimestamp ?? new Date();
  const runtimeAuthorityLost = Symbol("stop_runtime_authority_lost");
  let prepared:
    | { authorized: false }
    | {
        authorized: true;
        activeRuns: Array<{ id: string; contextSnapshot: unknown; createdAt: Date }>;
        cancelledWakeups: number;
        cancelledInboundActions: number;
      };
  try {
    prepared = await db.transaction(async (tx) => {
      if (input.authorizeRuntime && !(await input.authorizeRuntime(tx))) {
        return { authorized: false as const };
      }
      const [conversation] = await tx
      .select({ id: chatConversations.id, issueId: chatConversations.issueId })
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.companyId, input.endpoint.companyId),
          eq(chatConversations.endpointId, input.endpoint.id),
          eq(chatConversations.id, input.conversationId),
        ),
      )
      .for("update");
    if (!conversation || conversation.issueId !== input.issueId) {
      return { authorized: false as const };
    }

    const authorization = await input.lockCurrentPrincipalAuthorization(
      tx,
      input.endpoint,
      input.principalId,
    );
    if (!authorization.allowed || !authorization.userId) {
      return { authorized: false as const };
    }

    const [issue] = await tx
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, input.endpoint.companyId),
          eq(issues.id, input.issueId),
        ),
      )
      .limit(1);
    if (
      !issue ||
      !(await canActorReadIssuePrivacy(
        tx,
        { type: "board", userId: authorization.userId },
        issue,
      ))
    ) {
      return { authorized: false as const };
    }

    const laterDeliveries = await tx
      .select({ id: chatDeliveries.id })
      .from(chatDeliveries)
      .where(
        and(
          eq(chatDeliveries.companyId, input.endpoint.companyId),
          eq(chatDeliveries.endpointId, input.endpoint.id),
          eq(chatDeliveries.conversationId, input.conversationId),
          gt(chatDeliveries.createdAt, cutoff),
        ),
      );
    const laterDeliveryIds = new Set(laterDeliveries.map((row) => row.id));

    const inboundActions = await tx
      .select({
        id: chatActions.id,
        status: chatActions.status,
        payload: chatActions.payload,
        createdAt: chatActions.createdAt,
      })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, input.endpoint.companyId),
          eq(chatActions.endpointId, input.endpoint.id),
          eq(chatActions.conversationId, input.conversationId),
          eq(chatActions.kind, "inbound_wakeup"),
        ),
      );

    const earlierCommentIds = new Set<string>();
    const laterCommentIds = new Set<string>();
    const actionIdsToExpire: string[] = [];
    for (const action of inboundActions) {
      const deliveryId = payloadString(action.payload, "deliveryId");
      const commentId = payloadString(action.payload, "commentId");
      const isLater = deliveryId
        ? laterDeliveryIds.has(deliveryId)
        : action.createdAt.getTime() > cutoff.getTime();
      if (isLater) {
        if (commentId) laterCommentIds.add(commentId);
      } else {
        if (commentId) earlierCommentIds.add(commentId);
        if (["preparing", "issued", "processing"].includes(action.status)) {
          actionIdsToExpire.push(action.id);
        }
      }
    }

    const cancelledInbound =
      actionIdsToExpire.length > 0
        ? await tx
            .update(chatActions)
            .set({
              status: "expired",
              result: { code: "stopped_by_user", reason },
              updatedAt: new Date(),
            })
            .where(inArray(chatActions.id, actionIdsToExpire))
            .returning({ id: chatActions.id })
        : [];

    const candidateWakeups = await tx
      .select({
        id: agentWakeupRequests.id,
        payload: agentWakeupRequests.payload,
        createdAt: agentWakeupRequests.createdAt,
      })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, input.endpoint.companyId),
          eq(agentWakeupRequests.agentId, input.endpoint.assignedAgentId),
          eq(
            sql<string>`${agentWakeupRequests.payload}->>'issueId'`,
            input.issueId,
          ),
          inArray(agentWakeupRequests.status, [
            "queued",
            "claimed",
            "deferred_issue_execution",
          ]),
        ),
      );
    const wakeupIdsToCancel = candidateWakeups
      .filter((row) =>
        shouldCancelBySourceOrCutoff(
          payloadString(row.payload, "commentId"),
          row.createdAt,
          earlierCommentIds,
          laterCommentIds,
          cutoff,
        ),
      )
      .map((row) => row.id);

    const cancelledWakeups =
      wakeupIdsToCancel.length > 0
        ? await tx
            .update(agentWakeupRequests)
            .set({
              status: "cancelled",
              error: reason,
              finishedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(inArray(agentWakeupRequests.id, wakeupIdsToCancel))
            .returning({ id: agentWakeupRequests.id })
        : [];

    const candidateRuns = await tx
      .select({
        id: heartbeatRuns.id,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, input.endpoint.companyId),
          eq(heartbeatRuns.agentId, input.endpoint.assignedAgentId),
          eq(
            sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`,
            input.issueId,
          ),
          inArray(heartbeatRuns.status, ["queued", "running"]),
        ),
      );
    const activeRuns = candidateRuns.filter((row) =>
      shouldCancelBySourceOrCutoff(
        payloadString(row.contextSnapshot, "wakeCommentId"),
        row.createdAt,
        earlierCommentIds,
        laterCommentIds,
        cutoff,
      ),
    );

      if (input.isRuntimeCurrent && !input.isRuntimeCurrent()) {
        throw runtimeAuthorityLost;
      }

      return {
        authorized: true as const,
        activeRuns,
        cancelledWakeups: cancelledWakeups.length,
        cancelledInboundActions: cancelledInbound.length,
      };
    });
  } catch (error) {
    if (error === runtimeAuthorityLost) {
      return {
        authorized: false,
        stoppedRuns: 0,
        cancelledWakeups: 0,
        cancelledInboundActions: 0,
      };
    }
    throw error;
  }

  if (!prepared.authorized) {
    return {
      authorized: false,
      stoppedRuns: 0,
      cancelledWakeups: 0,
      cancelledInboundActions: 0,
    };
  }

  let stoppedRuns = 0;
  for (const run of prepared.activeRuns) {
    if (input.isRuntimeCurrent && !input.isRuntimeCurrent()) {
      return {
        authorized: false,
        stoppedRuns: 0,
        cancelledWakeups: 0,
        cancelledInboundActions: 0,
      };
    }
    if (input.heartbeat?.cancelRun) {
      try {
        await input.heartbeat.cancelRun(run.id, reason, {
          errorCode: "cancelled",
        });
        stoppedRuns += 1;
      } catch (error) {
        const [stillActive] = await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.id, run.id),
              inArray(heartbeatRuns.status, ["queued", "running"]),
            ),
          )
          .limit(1);
        if (stillActive) {
          throw error;
        }
        stoppedRuns += 1;
      }
    } else {
      const updated = await db
        .update(heartbeatRuns)
        .set({
          status: "cancelled",
          errorCode: "cancelled",
          error: reason,
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(heartbeatRuns.id, run.id),
            inArray(heartbeatRuns.status, ["queued", "running"]),
          ),
        )
        .returning({
          id: heartbeatRuns.id,
          status: heartbeatRuns.status,
          createdAt: heartbeatRuns.createdAt,
          finishedAt: heartbeatRuns.finishedAt,
        });
      for (const cancelled of updated) finishRunTrace(cancelled);
      stoppedRuns += updated.length;
    }
  }

  return {
    authorized: true,
    stoppedRuns,
    cancelledWakeups: prepared.cancelledWakeups,
    cancelledInboundActions: prepared.cancelledInboundActions,
  };
}
