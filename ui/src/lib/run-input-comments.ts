import type { ActivityEvent } from "@paperclipai/shared";
import type { RunForIssue } from "@/api/activity";

type RunInput = Pick<RunForIssue,
  "runId" | "wakeCommentIds" | "wakeCommentId" | "contextCommentId" | "firstTurnCommentIds" | "triggeringChatInputId">;

const ids = (value: unknown) => Array.isArray(value)
  ? value.filter((id): id is string => typeof id === "string" && id.length > 0) : [];

export function questionAnswerRunIds(activity: readonly Pick<ActivityEvent, "action" | "details">[]): Set<string> {
  return new Set(activity.flatMap(({ action, details }) =>
    action === "issue.question_response_delivered" && details?.deliveryMode !== "steered" && typeof details?.targetRunId === "string"
      ? [details.targetRunId] : []));
}

export function runInputCommentIds(run: RunInput, answerRunIds: ReadonlySet<string>): string[] {
  const batched = ids(run.wakeCommentIds);
  const fallback = run.wakeCommentId || run.contextCommentId;
  const wake = batched.length > 0 ? batched : fallback ? [fallback] : [];
  const answers = answerRunIds.has(run.runId)
    || Boolean(run.triggeringChatInputId && !wake.includes(run.triggeringChatInputId));
  return [...new Set([...(answers ? [] : wake), ...ids(run.firstTurnCommentIds)])];
}
