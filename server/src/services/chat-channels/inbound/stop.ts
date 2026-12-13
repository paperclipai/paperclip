import { and, eq, inArray, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentWakeupRequests,
  chatActions,
  chatConversations,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { canActorReadIssuePrivacy } from "../../authorization.js";
import type { DbOrTransaction, EndpointRow } from "../runtime-types.js";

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
    heartbeat?: StopActiveConversationWorkHeartbeat;
  },
): Promise<
  | { authorized: false; stoppedRuns: 0; cancelledWakeups: 0; cancelledInboundActions: 0 }
  | { authorized: true; stoppedRuns: number; cancelledWakeups: number; cancelledInboundActions: number }
> {
  const reason = input.reason ?? "Stopped from chat";
  const cutoff = input.beforeTimestamp ?? new Date();
  const prepared = await db.transaction(async (tx) => {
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

    const cancelledInbound = await tx
      .update(chatActions)
      .set({
        status: "expired",
        result: { code: "stopped_by_user", reason },
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(chatActions.companyId, input.endpoint.companyId),
          eq(chatActions.endpointId, input.endpoint.id),
          eq(chatActions.conversationId, input.conversationId),
          eq(chatActions.kind, "inbound_wakeup"),
          inArray(chatActions.status, ["preparing", "issued", "processing"]),
          lte(chatActions.createdAt, cutoff),
        ),
      )
      .returning({ id: chatActions.id });

    const cancelledWakeups = await tx
      .update(agentWakeupRequests)
      .set({
        status: "cancelled",
        error: reason,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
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
          lte(agentWakeupRequests.createdAt, cutoff),
        ),
      )
      .returning({ id: agentWakeupRequests.id });

    const activeRuns = await tx
      .select({ id: heartbeatRuns.id })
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
          lte(heartbeatRuns.createdAt, cutoff),
        ),
      );

    return {
      authorized: true as const,
      activeRuns,
      cancelledWakeups: cancelledWakeups.length,
      cancelledInboundActions: cancelledInbound.length,
    };
  });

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
        .returning({ id: heartbeatRuns.id });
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
