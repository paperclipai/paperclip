import type { Agent, IssueComment, IssueQueuedCommentEntry, IssueQueuedCommentQueue } from "@paperclipai/shared";

/** How long a sent message may wait for a turn that is briefly unavailable before it shows as queued. */
export const LIVE_STEERING_GRACE_MS = 5_000;
/** A chat's run takes messages only once its first turn starts, so a starting run gets longer. */
export const CONVERSATION_LIVE_STEERING_GRACE_MS = 30_000;
/** How long a message that missed the end of the turn waits for the next one before it shows as queued. */
export const TURN_ENDED_GRACE_MS = 60_000;
export const LIVE_STEERING_MAX_ATTEMPTS = 3;

/** One automatic delivery is tracked for each revision of a message. */
export function liveSteeringKey(comment: Pick<IssueComment, "id" | "createdAt" | "updatedAt">): string {
  return `${comment.id}:${String(comment.updatedAt ?? comment.createdAt)}`;
}

/**
 * Whether this agent's harness normally takes messages during a turn. It only
 * decides how a message looks for the moment before the server answers; the
 * server's steering disposition decides whether it is delivered.
 */
export function agentUsuallySteers(agent: Pick<Agent, "adapterType" | "adapterConfig"> | null | undefined): boolean {
  if (agent?.adapterType !== "paperclip_runner") return false;
  const config = agent.adapterConfig ?? {};
  const provider = config.provider ?? "codex";
  return provider === "codex" ||
    (provider === "acpx" && ["claude", "pi"].includes(String(config.acpxAgent ?? "claude")));
}

/**
 * `/new` and `/swarm` select their own turn, and an attached file reaches the
 * agent only with a new turn's input. All three keep the ordinary queue.
 */
export function messageCanJoinLiveTurn(body: string): boolean {
  const text = body.trim();
  return text !== "/new" && !/^\/swarm(?:\s|$)/.test(text) && !/\/api\/(?:attachments|assets)\/[^\s/)]+\/content/.test(text);
}

export type LivePlacement = { targetRunId: string; anchorAt: string; sequence: number; comment?: IssueComment };

type LiveCandidate = Pick<IssueComment, "id" | "body" | "createdAt"> & {
  updatedAt?: IssueComment["updatedAt"];
  authorAgentId?: string | null;
  clientStatus?: string;
  queueTargetRunId?: string | null;
};

function isOwnPlainEntry(entry: IssueQueuedCommentEntry) {
  return entry.canEdit && !entry.source && !entry.comment.authorAgentId;
}

/**
 * The next message to steer. Messages join the turn in the order they were
 * sent, so one that has to wait also holds the ones after it.
 */
export function nextLiveSteeringEntry(input: {
  queue: IssueQueuedCommentQueue | null | undefined;
  failedKeys: ReadonlySet<string>;
  /** Already delivered, or on their way. */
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

/**
 * The author's messages that are joining a running turn. They show in the
 * conversation at once, as in the harness's own app, instead of as queued.
 */
export function liveSteeringPlacements(input: {
  comments: readonly LiveCandidate[];
  queue: IssueQueuedCommentQueue | null | undefined;
  locallyQueuedRunIds: ReadonlyMap<string, string>;
  liveRunIds: ReadonlySet<string>;
  /** Used until the server reports the target run's steering disposition. */
  expectsSteering: (runId: string) => boolean;
  failedKeys: ReadonlySet<string>;
  /** Failed because the agent had already finished. The next turn takes them. */
  endedKeys: ReadonlySet<string>;
  editingCommentId: string | null;
  graceExpired: boolean;
}): Map<string, LivePlacement> {
  const { queue } = input;
  const placements = new Map<string, LivePlacement>();
  const listed = queue?.queueId && queue.entries.length > 0 ? queue : null;
  const joins = (runId: string) => {
    if (!input.liveRunIds.has(runId)) return false;
    if (!listed || listed.targetRunId !== runId) return input.expectsSteering(runId);
    return listed.protocol === "paperclip_runner_v1" && (listed.steeringDisposition === "available" ||
      (listed.steeringDisposition === "temporarily_unavailable" && !input.graceExpired && input.expectsSteering(runId)));
  };
  // Messages after one that missed the turn wait for the next turn with it.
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
        (comment.clientStatus === "queued" ? comment.queueTargetRunId : null);
      return runId ? [{ comment, runId }] : [];
    })
    .sort((left, right) => new Date(left.comment.createdAt).getTime() - new Date(right.comment.createdAt).getTime());
  for (const { comment, runId } of unlisted) if (!add(comment, runId)) break;
  return placements;
}

/** Errors that prove the message was not delivered, after which it may be offered again. */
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

/** The agent had finished before the message arrived, often while the page still showed its last text. */
export function steeringErrorMeansTurnEnded(error: unknown): boolean {
  return steeringErrorCode(error) === "steering_stale_turn";
}

/**
 * Where an acknowledged message sits in the conversation. One that joined the
 * turn soon after it was sent stays where its author saw it; one that waited in
 * the queue sits where the agent took it.
 */
export function steeredMessageAnchorAt(acknowledgedAt: Date | string, sentAt: Date | string | null | undefined): string {
  const acknowledged = new Date(acknowledgedAt);
  const sent = sentAt ? new Date(sentAt) : acknowledged;
  const waitedMs = acknowledged.getTime() - sent.getTime();
  return (waitedMs >= 0 && waitedMs <= CONVERSATION_LIVE_STEERING_GRACE_MS ? sent : acknowledged).toISOString();
}
