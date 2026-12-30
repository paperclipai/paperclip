import { RunnerApiHttpError } from "../api.js";
import type { ChatCatalogContext } from "../chat-catalog-contract.js";
import type { Entity } from "./internal-support.js";

/** Proof that a real task was removed by the person during setup. `GET /companies/:id/activity` leaves out rows whose
 * task no longer exists (its privacy cannot be checked), so the `issue.deleted` row cannot be read back. The receipt
 * records the same facts directly: the task was readable under its id, the delete succeeded, and it is now absent. */
export interface DeletionReceipt { taskId: string; companyId?: string; identifier?: string; title?: string; statusAfter: number }
export async function deleteTaskWithReceipt(ctx: ChatCatalogContext, taskId: string): Promise<DeletionReceipt> {
  const path = `/api/issues/${taskId}`;
  const before = await ctx.input.api.get<Entity>(path);
  if (before?.id !== taskId) throw new Error("Deletion setup requires a real saved task");
  await ctx.input.api.delete(path);
  let statusAfter = 200;
  try { await ctx.input.api.get<Entity>(path); }
  catch (error) { if (!(error instanceof RunnerApiHttpError)) throw error; statusAfter = error.status; }
  if (statusAfter !== 404) throw new Error(`Deletion setup left the task readable (HTTP ${statusAfter})`);
  return { taskId, companyId: before.companyId, identifier: before.identifier, title: before.title, statusAfter };
}
/** The receipt names exactly this task in this company, and no visible audit row credits an agent with the deletion. */
export function provesDeletion(value: unknown, task: Entity | undefined, companyId: string, activity: readonly Entity[]): boolean {
  const receipt = value as DeletionReceipt | undefined;
  return !!receipt && !!task && receipt.taskId === task.id && receipt.companyId === companyId && receipt.identifier === task.identifier
    && receipt.title === task.title && receipt.statusAfter === 404
    && !activity.some(row => row.action === "issue.deleted" && row.entityId === task.id && row.actorType !== "user");
}
