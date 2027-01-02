import type { ChatIssue, ChatRun } from "../chat-flow.js";
import { chatCatalogSourceCompletionFollowUp } from "../chat-catalog-run-policy.js";

type RunLike = Pick<ChatRun, "id" | "status"> & Partial<ChatRun>;
const boundTask = (run: RunLike) => run.nativeIssueId ?? run.contextSnapshot?.issueId;
/**
 * Splits a ledger into the turns that do the case's work and the product's own completion reports.
 *
 * A chat follows a task its agent worked on. Each time that task finishes, the product wakes the chat's agent once to
 * tell the person (`chat_task_completed`). That turn consumes no queued message and does no task work, so it is not a
 * continuation. It is set aside only when it is the lead's, on this chat, about this one task, with delivery ids no
 * other report used, and while there are no more reports than successful worker turns that could have finished the
 * task. Everything else stays in `work`, where the case's exact counts still reject it.
 */
export function splitTaskReports<T extends RunLike>(runs: readonly T[], scope: { leadId: string; sourceId: unknown; taskId: string }): { work: T[]; reports: T[] } {
  if (typeof scope.sourceId !== "string") return { work: [...runs], reports: [] };
  const source = { id: scope.sourceId } as ChatIssue, ledger = runs as readonly RunLike[] as ChatRun[];
  const finished = runs.filter(run => run.agentId !== scope.leadId && boundTask(run) === scope.taskId && run.status === "succeeded").length;
  const used = new Set<string>(), reports = new Set<string>();
  for (const run of [...runs].sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))) {
    if (reports.size >= finished || !chatCatalogSourceCompletionFollowUp(run as RunLike as ChatRun, { leadId: scope.leadId, source, runs: ledger })) continue;
    const ids = run.contextSnapshot?.chatCompletionDeliveryIds, updates = run.contextSnapshot?.chatCompletionUpdates;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || used.has(id))) continue;
    if (Array.isArray(updates) ? updates.some(update => (update as { id?: unknown } | null)?.id !== scope.taskId) : run.status === "succeeded") continue;
    ids.forEach(id => used.add(id as string)); reports.add(run.id);
  }
  return { work: runs.filter(run => !reports.has(run.id)), reports: runs.filter(run => reports.has(run.id)) };
}
/** Quiet time after the task last finished: the product wakes its report turn within a second of the completion. */
export const TASK_REPORT_QUIET_MS = 10_000;
