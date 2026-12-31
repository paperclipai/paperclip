import type { Entity } from "./internal-support.js";
import type { SavedCard } from "./saved-question-cards.js";

export interface PauseRequest extends SavedCard { issueId?: string }
/** A worker's saved pause that waits on a person. The worker may record the task as blocked itself. A pause that a person
 * must release is refused without an answerable request (#23820): the worker asks through a card and the product saves
 * the task as in review. So in review counts only together with that waiting card, from exactly this worker's run. */
export function savedHumanPause(task: Entity, requests: readonly PauseRequest[], runId: string | undefined, workerId: string): "blocked" | "in_review" | undefined {
  if (task.status === "blocked") return "blocked";
  if (task.status !== "in_review" || !runId || !workerId) return undefined;
  return requests.some(row => row.status === "pending" && row.issueId === task.id && row.sourceRunId === runId && row.createdByAgentId === workerId) ? "in_review" : undefined;
}
