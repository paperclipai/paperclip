import type { heartbeatRuns } from "@paperclipai/db";
import { buildHeartbeatRunIssueComment } from "./heartbeat-run-summary.js";

export function buildHeartbeatRunStatusLiveEventPayload(
  run: Pick<
    typeof heartbeatRuns.$inferSelect,
    | "id"
    | "agentId"
    | "status"
    | "invocationSource"
    | "triggerDetail"
    | "error"
    | "errorCode"
    | "startedAt"
    | "finishedAt"
    | "resultJson"
  > &
    Partial<Pick<typeof heartbeatRuns.$inferSelect, "contextSnapshot">>,
) {
  const cancellation =
    run.status === "cancelled" &&
    run.resultJson &&
    typeof run.resultJson === "object" &&
    !Array.isArray(run.resultJson)
      ? (run.resultJson as Record<string, unknown>).cancellation
      : null;
  const expectedControlPlaneCancellation =
    cancellation &&
    typeof cancellation === "object" &&
    !Array.isArray(cancellation) &&
    (cancellation as Record<string, unknown>).source === "control_plane" &&
    (cancellation as Record<string, unknown>).expected === true;
  return {
    runId: run.id,
    agentId: run.agentId,
    issueId: typeof run.contextSnapshot?.issueId === "string"
      ? run.contextSnapshot.issueId
      : null,
    status: run.status,
    invocationSource: run.invocationSource,
    triggerDetail: run.triggerDetail,
    error: run.error ?? null,
    errorCode: run.errorCode ?? null,
    ...(expectedControlPlaneCancellation
      ? { cancellation: { source: "control_plane" as const, expected: true as const } }
      : {}),
    contextSource:
      typeof run.contextSnapshot?.source === "string" &&
      run.contextSnapshot.source.trim()
        ? run.contextSnapshot.source.trim()
        : null,
    startedAt: run.startedAt ? new Date(run.startedAt).toISOString() : null,
    finishedAt: run.finishedAt ? new Date(run.finishedAt).toISOString() : null,
    finalText: [
      "succeeded",
      "interrupted",
      "failed",
      "cancelled",
      "timed_out",
    ].includes(run.status)
      ? buildHeartbeatRunIssueComment(run.resultJson ?? {})
      : null,
  };
}
