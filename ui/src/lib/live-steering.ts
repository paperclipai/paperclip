import type { Agent, IssueComment, IssueQueuedCommentEntry, IssueQueuedCommentQueue } from "@paperclipai/shared";
import { isQueuedIssueComment } from "./optimistic-issue-comments";

export const LIVE_STEERING_GRACE_MS = 5_000;
export const CONVERSATION_LIVE_STEERING_GRACE_MS = 30_000;
export const TURN_ENDED_GRACE_MS = 60_000;
export const LIVE_STEERING_MAX_ATTEMPTS = 3;

export function liveSteeringKey(comment: Pick<IssueComment, "id" | "createdAt" | "updatedAt">): string {
  return `${comment.id}:${String(comment.updatedAt ?? comment.createdAt)}`;
}

export function agentUsuallySteers(agent: Pick<Agent, "adapterType" | "adapterConfig"> | null | undefined): boolean {
  if (agent?.adapterType !== "paperclip_runner") return false;
  const config = agent.adapterConfig ?? {};
  const provider = config.provider ?? "codex";
  return provider === "codex" || provider === "opencode" ||
    (provider === "acpx" && ["antigravity", "claude", "grok", "pi"].includes(String(config.acpxAgent ?? "claude")));
}

export function messageCanJoinLiveTurn(body: string): boolean {
  const text = body.trim();
  return text !== "/new" && !/^\/swarm(?:\s|$)/.test(text) && !/\/api\/(?:attachments|assets)\/[^\s/)]+\/content/.test(text);
}

export type LivePlacement = { targetRunId: string; anchorAt: string; sequence: number; comment?: IssueComment };

type LiveCandidate = Pick<IssueComment, "id" | "body" | "createdAt"> & {
  updatedAt?: IssueComment["updatedAt"];
  authorAgentId?: string | null;
  authorUserId?: string | null;
  runId?: string | null;
  interruptedRunId?: string | null;
  clientStatus?: string;
  queueTargetRunId?: string | null;
};

type ActiveRun = {
  id: string;
  agentId?: string | null;
  startedAt?: Date | string | null;
  createdAt?: Date | string | null;
  contextCommentId?: string | null;
  contextWakeCommentId?: string | null;
};

function sentIntoActiveRun(comment: LiveCandidate, run: ActiveRun | null, currentUserId: string | null): string | null {
  if (!run || !currentUserId || comment.authorUserId !== currentUserId || comment.queueTargetRunId) return null;
  return isQueuedIssueComment({
    comment: comment as Parameters<typeof isQueuedIssueComment>[0]["comment"],
    activeRunStartedAt: run.startedAt ?? run.createdAt ?? null,
    activeRunAgentId: run.agentId,
    activeRunCommentId: run.contextCommentId,
    activeRunWakeCommentId: run.contextWakeCommentId,
    runId: comment.runId,
    interruptedRunId: comment.interruptedRunId,
  }) ? run.id : null;
}

function isOwnPlainEntry(entry: IssueQueuedCommentEntry) {
  return entry.canEdit && !entry.source && !entry.comment.authorAgentId;
}

export function nextLiveSteeringEntry(input: {
  queue: IssueQueuedCommentQueue | null | undefined;
  failedKeys: ReadonlySet<string>;
  consumedIds: ReadonlySet<string>;
  editingCommentId: string | null;
}): IssueQueuedCommentEntry | null {
  const { queue } = input;
  if (!queue?.queueId || !queue.targetRunId || queue.protocol !== "paperclip_runner_v1" ||
    queue.steeringDisposition !== "available") return null;
  const entry = queue.entries.find((candidate) => isOwnPlainEntry(candidate) && !input.consumedIds.has(candidate.comment.id));
  return entry && messageCanJoinLiveTurn(entry.comment.body) &&
    !input.failedKeys.has(liveSteeringKey(entry.comment)) && input.editingCommentId !== entry.comment.id
    ? entry : null;
}

export function liveSteeringPlacements(input: {
  comments: readonly LiveCandidate[];
  queue: IssueQueuedCommentQueue | null | undefined;
  locallyQueuedRunIds: ReadonlyMap<string, string>;
  activeRun: ActiveRun | null;
  currentUserId: string | null;
  liveRunIds: ReadonlySet<string>;
  expectsSteering: (runId: string) => boolean;
  failedKeys: ReadonlySet<string>;
  endedKeys: ReadonlySet<string>;
  editingCommentId: string | null;
  graceExpired: boolean;
}): Map<string, LivePlacement> {
  const { queue } = input;
  const placements = new Map<string, LivePlacement>();
  const listed = queue?.queueId && queue.entries.length > 0 ? queue : null;
  const joins = (runId: string) => {
    if (!listed || listed.targetRunId !== runId) return input.liveRunIds.has(runId) && input.expectsSteering(runId);
    return listed.protocol === "paperclip_runner_v1" && (listed.steeringDisposition === "available" ||
      (listed.steeringDisposition === "temporarily_unavailable" && !input.graceExpired && input.expectsSteering(runId)));
  };
  let turnEnded = false;
  const add = (comment: LiveCandidate, targetRunId: string, listedComment?: IssueComment): boolean => {
    const key = liveSteeringKey(comment as IssueComment);
    turnEnded ||= input.endedKeys.has(key);
    if ((!turnEnded && (!joins(targetRunId) || input.failedKeys.has(key))) ||
      !messageCanJoinLiveTurn(comment.body) || input.editingCommentId === comment.id) return false;
    placements.set(comment.id, {
      targetRunId, anchorAt: new Date(comment.createdAt).toISOString(), sequence: placements.size,
      ...(listedComment ? { comment: listedComment } : {}),
    });
    return true;
  };

  for (const entry of listed?.entries ?? []) {
    if (!isOwnPlainEntry(entry)) continue;
    if (!listed!.targetRunId || !add(entry.comment, listed!.targetRunId, entry.comment)) return placements;
  }
  const listedIds = new Set(listed?.entries.map((entry) => entry.comment.id));
  const unlisted = input.comments
    .filter((comment) => !listedIds.has(comment.id) && !comment.authorAgentId)
    .flatMap((comment) => {
      const runId = input.locallyQueuedRunIds.get(comment.id) ??
        (comment.clientStatus === "queued" ? comment.queueTargetRunId : null) ??
        sentIntoActiveRun(comment, input.activeRun, input.currentUserId);
      return runId ? [{ comment, runId }] : [];
    })
    .sort((left, right) => new Date(left.comment.createdAt).getTime() - new Date(right.comment.createdAt).getTime());
  for (const { comment, runId } of unlisted) if (!add(comment, runId)) break;
  return placements;
}

const RETRYABLE_STEERING_ERRORS = new Set([
  "queued_comment_revision_conflict",
  "queued_comment_stale_queue",
  "queued_comment_stale_target",
  "steering_temporarily_unavailable",
  "steering_stale_turn",
  "steering_rejected",
]);

function steeringErrorCode(error: unknown): unknown {
  const body = (error as { status?: unknown; body?: { code?: unknown; details?: { code?: unknown } } } | null)?.body;
  return body?.code ?? body?.details?.code;
}

export function steeringErrorIsRetryable(error: unknown): boolean {
  const code = steeringErrorCode(error);
  return typeof code === "string" && RETRYABLE_STEERING_ERRORS.has(code);
}

export function steeringErrorMeansTurnEnded(error: unknown): boolean {
  return steeringErrorCode(error) === "steering_stale_turn";
}

export function steeredMessageAnchorAt(acknowledgedAt: Date | string, sentAt: Date | string | null | undefined): string {
  const acknowledged = new Date(acknowledgedAt);
  const sent = sentAt ? new Date(sentAt) : acknowledged;
  const waitedMs = acknowledged.getTime() - sent.getTime();
  return (waitedMs >= 0 && waitedMs <= CONVERSATION_LIVE_STEERING_GRACE_MS ? sent : acknowledged).toISOString();
}
