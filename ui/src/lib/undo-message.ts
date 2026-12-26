import type { UndoIssueMessageResult } from "@paperclipai/shared";
import { ApiError } from "@/api/api-error";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { waitForStoppedRuns } from "./wait-for-stopped-runs";

type Time = Date | string | null | undefined;

export interface UndoCandidateComment {
  id: string;
  body: string;
  createdAt: Date | string;
  authorUserId?: string | null;
  authorAgentId?: string | null;
  derivedAuthorAgentId?: string | null;
  createdByRunId?: string | null;
  origin?: string;
  deletedAt?: Time;
  clientStatus?: string;
  queueState?: string;
  metadata?: { sourceChannel?: unknown } | null;
}

export interface UndoCandidateInteraction {
  status: string;
  resolvedAt?: Time;
  resolvedByUserId?: string | null;
}

const ANSWERED = new Set(["accepted", "rejected", "answered"]);
const time = (value: Time) => (value ? new Date(value).getTime() : 0);

/**
 * The message the person can undo: their own, and the last one any person sent.
 * The server checks the same rules again under a lock.
 */
export function undoableMessageId(
  comments: readonly UndoCandidateComment[],
  interactions: readonly UndoCandidateInteraction[],
  currentUserId: string | null | undefined,
): string | null {
  if (!currentUserId) return null;
  let last: UndoCandidateComment | null = null;
  for (const comment of comments) {
    const fromPerson = comment.authorUserId && !comment.authorAgentId && !comment.derivedAuthorAgentId
      && !comment.createdByRunId && (comment.origin ?? "comment") === "comment";
    if (!fromPerson || comment.deletedAt) continue;
    if (!last || time(comment.createdAt) >= time(last.createdAt)) last = comment;
  }
  if (!last || last.authorUserId !== currentUserId) return null;
  // A message that is still sending or waiting in the queue has its own controls.
  if (last.clientStatus || last.queueState) return null;
  if (last.body.trim() === "/new" || last.metadata?.sourceChannel) return null;
  const sentAt = time(last.createdAt);
  const answeredSince = interactions.some((interaction) =>
    ANSWERED.has(interaction.status) && interaction.resolvedByUserId && time(interaction.resolvedAt) >= sentAt);
  return answeredSince ? null : last.id;
}

function activeRunIds(error: unknown): string[] | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const details = (error.body as { details?: { code?: unknown; runIds?: unknown } } | null)?.details;
  return details?.code === "undo_run_active" && Array.isArray(details.runIds)
    ? details.runIds.filter((id): id is string => typeof id === "string")
    : null;
}

const MAX_STOPS = 3;

/** Undoes a message, first stopping whatever is still working on the task. */
export async function undoMessage(issueId: string, commentId: string): Promise<UndoIssueMessageResult> {
  for (let stops = 0; ; stops += 1) {
    try {
      return await issuesApi.undoMessage(issueId, commentId);
    } catch (error) {
      const runIds = activeRunIds(error);
      // Stopping one run can start the next one that was waiting.
      if (!runIds?.length || stops >= MAX_STOPS) throw error;
      const stopped = await Promise.all(runIds.map((runId) => heartbeatsApi.cancel(runId)));
      await waitForStoppedRuns(runIds, { initialRuns: stopped });
    }
  }
}

export interface UndoneRun {
  createdAt: Date | string;
  /** When the undone part of the run begins; null when none of it was undone. */
  undoneFrom?: string | null;
}

/** The whole run answered a message that was undone. */
export function isRunUndone(run: UndoneRun): boolean {
  return Boolean(run.undoneFrom) && time(run.undoneFrom) <= time(run.createdAt);
}

/** Drops what a run said after the point the person went back to. */
export function transcriptBeforeUndo<T extends { ts: string }>(entries: T[], undoneFrom: string | null | undefined): T[] {
  if (!undoneFrom) return entries;
  const from = time(undoneFrom);
  return entries.filter((entry) => !(time(entry.ts) >= from));
}
