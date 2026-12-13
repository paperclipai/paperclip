import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, heartbeatRuns } from "@paperclipai/db";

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
    companyId: string;
    issueId: string;
    assignedAgentId: string;
    reason?: string;
    heartbeat?: StopActiveConversationWorkHeartbeat;
  },
): Promise<{ stoppedRuns: number; cancelledWakeups: number }> {
  const reason = input.reason ?? "Stopped from chat";
  const activeRuns = await db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, input.companyId),
        eq(heartbeatRuns.agentId, input.assignedAgentId),
        eq(
          sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`,
          input.issueId,
        ),
        inArray(heartbeatRuns.status, ["queued", "running"]),
      ),
    );

  let stoppedRuns = 0;
  for (const run of activeRuns) {
    if (input.heartbeat?.cancelRun) {
      try {
        await input.heartbeat.cancelRun(run.id, reason, {
          errorCode: "cancelled",
        });
        stoppedRuns += 1;
      } catch {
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
        if (!stillActive) {
          stoppedRuns += 1;
        }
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

  const cancelledWakeups = await db
    .update(agentWakeupRequests)
    .set({
      status: "cancelled",
      error: reason,
      finishedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.agentId, input.assignedAgentId),
        eq(
          sql<string>`${agentWakeupRequests.payload}->>'issueId'`,
          input.issueId,
        ),
        inArray(agentWakeupRequests.status, ["queued", "claimed"]),
      ),
    )
    .returning({ id: agentWakeupRequests.id });

  return { stoppedRuns, cancelledWakeups: cancelledWakeups.length };
}
