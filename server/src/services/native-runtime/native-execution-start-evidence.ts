import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { heartbeatRunEvents, type Db } from "@paperclipai/db";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "../native-process-start-events.js";

/**
 * Checks durable run events for any server-authored process launch or
 * runner-emitted execution start evidence on a native run.
 */
export async function hasNativeExecutionStartEvidence(
  tx: Pick<Db, "select">,
  run: { companyId: string; id: string },
): Promise<boolean> {
  const [executionEvent] = await tx
    .select({ id: heartbeatRunEvents.id })
    .from(heartbeatRunEvents)
    .where(and(
      eq(heartbeatRunEvents.companyId, run.companyId),
      eq(heartbeatRunEvents.runId, run.id),
      or(
        isNotNull(heartbeatRunEvents.sourceEventId),
        inArray(heartbeatRunEvents.eventType, [
          "adapter.invoke",
          PROCESS_START_REQUESTED,
          PROCESS_IDENTITY_RECORDED,
          "tool.execution.started",
        ]),
      ),
    ))
    .limit(1);
  return executionEvent !== undefined;
}
