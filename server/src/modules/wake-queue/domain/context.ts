// Pure helpers that build the context snapshot for a promoted deferred wake.
// `extractWakeCommentIds`, `deriveCommentId`, and `WAKE_COMMENT_IDS_KEY` come
// from the run-dispatch module so the two modules read one wake context
// shape; this file holds only the small pieces that are specific to
// building the release half's promoted-run snapshot.

import { extractWakeCommentIds, WAKE_COMMENT_IDS_KEY, wakeChatConversationsConflict } from "../../run-dispatch/index.js";
import { parseObject, readNonEmptyString } from "./values.js";

const PAPERCLIP_WAKE_PAYLOAD_KEY = "paperclipWake";
const PAPERCLIP_WAKE_COMMENT_KEY = "paperclipWakeComment";
const PAPERCLIP_TASK_MARKDOWN_KEY = "paperclipTaskMarkdown";
const PAPERCLIP_TASK_MARKDOWN_COMPACT_KEY = "paperclipTaskMarkdownCompact";

const INTERACTION_CONTINUATION_CONTEXT_KEYS = [
  "interactionId",
  "interactionKind",
  "interactionStatus",
  "continuationPolicy",
  "checkboxSelection",
  "itemVerdicts",
  "newlyResolvedItemIds",
] as const;

function deriveTaskKey(
  contextSnapshot: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown> | null | undefined,
): string | null {
  return (
    readNonEmptyString(contextSnapshot?.taskKey) ??
    readNonEmptyString(contextSnapshot?.taskId) ??
    readNonEmptyString(contextSnapshot?.issueId) ??
    readNonEmptyString(payload?.taskKey) ??
    readNonEmptyString(payload?.taskId) ??
    readNonEmptyString(payload?.issueId) ??
    null
  );
}

function mergeWakeCommentIds(...values: Array<unknown>): string[] {
  const merged: string[] = [];
  const append = (value: unknown) => {
    const normalized = readNonEmptyString(value);
    if (!normalized || merged.includes(normalized)) return;
    merged.push(normalized);
  };
  for (const value of values) {
    if (Array.isArray(value)) {
      for (const entry of value) append(entry);
      continue;
    }
    if (typeof value === "object" && value !== null) {
      const candidate = value as Record<string, unknown>;
      const batched = extractWakeCommentIds(candidate);
      if (batched.length > 0) {
        for (const entry of batched) append(entry);
        continue;
      }
      append(candidate.wakeCommentId);
      append(candidate.commentId);
      continue;
    }
    append(value);
  }
  return merged;
}

export function hasInteractionContinuationWakeContext(contextSnapshot: Record<string, unknown>): boolean {
  return INTERACTION_CONTINUATION_CONTEXT_KEYS.some((key) => readNonEmptyString(contextSnapshot[key]));
}

function readIssueScope(context: unknown, explicitIssueId?: string | null): string | null {
  const explicit = readNonEmptyString(explicitIssueId);
  if (explicit) return explicit;
  const parsed = parseObject(context);
  return readNonEmptyString(parsed.issueId) ?? readNonEmptyString(parsed.taskId);
}

/**
 * Whether a wake must stay out of the active issue run. Each resolved card has
 * its own immutable decision and continuation, so it never merges with
 * comments or another card, in either arrival order. A reviewed chat run
 * attests exactly one conversation, so a reply from another conversation on
 * the same issue queues as its own wake. A wake for one issue must also never
 * join an active run scoped to a different issue (for example when a running
 * task checked out a secondary issue and holds its executionRunId).
 */
function contextIssueIds(context: unknown): Set<string> {
  const parsed = parseObject(context);
  const ids = [parsed.issueId, parsed.taskId]
    .map((value) => readNonEmptyString(value))
    .filter((value): value is string => value !== null);
  return new Set(ids);
}

function contextsDescribeDifferentIssues(activeRunContext: unknown, wakeContext: Record<string, unknown>): boolean {
  const active = contextIssueIds(activeRunContext);
  const incoming = contextIssueIds(wakeContext);
  return active.size > 0 && incoming.size > 0 && [...incoming].every((id) => !active.has(id));
}

export function wakeMustNotJoinActiveRun(
  activeRunContext: unknown,
  wakeContext: Record<string, unknown>,
  interactionReceipt: boolean,
  scope?: { activeRunIssueId?: string | null; wakeIssueId?: string | null },
): boolean {
  const activeIssueId = readIssueScope(activeRunContext, scope?.activeRunIssueId);
  const wakeIssueId = readIssueScope(wakeContext, scope?.wakeIssueId);
  if (activeIssueId && wakeIssueId && activeIssueId !== wakeIssueId) {
    return true;
  }
  // A context compaction run does no task work, so ordinary wakes and
  // compactions never merge, in either arrival order.
  return contextsDescribeDifferentIssues(activeRunContext, wakeContext) ||
    hasRetainedExternalChatRetry(activeRunContext) || interactionReceipt || Boolean(parseObject(activeRunContext).interactionId) ||
    Boolean(readNonEmptyString(parseObject(activeRunContext).contextCompactionRequestId)) ||
    Boolean(readNonEmptyString(wakeContext.contextCompactionRequestId)) ||
    wakeChatConversationsConflict(activeRunContext, wakeContext);
}

const WAKE_REASONS_KEY = "wakeReasons";

function readWakeReasons(context: unknown): string[] {
  const parsed = parseObject(context);
  const listed = Array.isArray(parsed[WAKE_REASONS_KEY]) ? parsed[WAKE_REASONS_KEY] as unknown[] : [];
  return [...listed, parsed.wakeReason].flatMap((value) => readNonEmptyString(value) ?? []);
}

export function withMergedWakeReasons(
  merged: Record<string, unknown>,
  existing: unknown,
  incoming: unknown,
): Record<string, unknown> {
  const reasons = [...new Set([...readWakeReasons(existing), ...readWakeReasons(incoming)])];
  return reasons.length > 1 ? { ...merged, [WAKE_REASONS_KEY]: reasons } : merged;
}

export function hasRetainedExternalChatRetry(context: unknown): boolean {
  const active = parseObject(context);
  const activeSource = readNonEmptyString(active.source);
  return readNonEmptyString(active.retryOfRunId) !== null &&
    (activeSource?.startsWith("chat:") === true ||
      (activeSource === "issue.interaction.respond" && active.externalChatContinuation === true));
}

export function isInteractionResolutionWakePayload(payload: Record<string, unknown> | null | undefined): boolean {
  return readNonEmptyString(payload?.mutation) === "interaction";
}

function normalizeInteractionContinuationWakeContext(
  contextSnapshot: Record<string, unknown>,
  payload: Record<string, unknown> | null | undefined,
): void {
  if (isInteractionResolutionWakePayload(payload)) return;
  for (const key of INTERACTION_CONTINUATION_CONTEXT_KEYS) {
    delete contextSnapshot[key];
  }
}

export type EnrichPromotedWakeContextInput = {
  contextSnapshot: Record<string, unknown>;
  reason: string | null;
  source: string | null;
  triggerDetail: string | null;
  payload: Record<string, unknown> | null;
};

export type EnrichPromotedWakeContextResult = {
  contextSnapshot: Record<string, unknown>;
  taskKey: string | null;
};

/**
 * Fills the promoted run's context snapshot with the fields the original
 * wake enrichment always fills, without overwriting a field the deferred
 * wake already carried. A deferred wake queued through the wake queue was
 * already enriched once, so most calls only normalize the
 * interaction-continuation keys.
 */
export function enrichPromotedWakeContext(
  input: EnrichPromotedWakeContextInput,
): EnrichPromotedWakeContextResult {
  const contextSnapshot = { ...input.contextSnapshot };
  const { reason, source, triggerDetail, payload } = input;
  const issueIdFromPayload = readNonEmptyString(payload?.["issueId"]) ?? readNonEmptyString(payload?.["taskId"]);
  const commentIdFromPayload = readNonEmptyString(payload?.["commentId"]);
  const taskKey = deriveTaskKey(contextSnapshot, payload);
  const wakeCommentIds = mergeWakeCommentIds(contextSnapshot, commentIdFromPayload);

  if (!readNonEmptyString(contextSnapshot["wakeReason"]) && reason) {
    contextSnapshot.wakeReason = reason;
  }
  // Some durable receipts, such as a board Retry, store only the payload and
  // never had a queued context snapshot. Keep their issue scope.
  if (!readNonEmptyString(contextSnapshot["issueId"]) && issueIdFromPayload) {
    contextSnapshot.issueId = issueIdFromPayload;
  }
  if (!readNonEmptyString(contextSnapshot["taskId"]) && issueIdFromPayload) {
    contextSnapshot.taskId = issueIdFromPayload;
  }
  if (!readNonEmptyString(contextSnapshot["taskKey"]) && taskKey) {
    contextSnapshot.taskKey = taskKey;
  }
  if (!readNonEmptyString(contextSnapshot["commentId"]) && commentIdFromPayload) {
    contextSnapshot.commentId = commentIdFromPayload;
  }
  // The wake payload, resolved comment, and task-markdown snapshots below are
  // rendered text built from the canonical comment ids and the issue state at
  // queue time. This function recomputes the canonical ids on every call
  // (`wakeCommentIds`), so it must not let a rendered snapshot from a stale
  // id list carry forward: clear all four, then restore only the canonical
  // id and latest-id fields, and only when the recomputed list actually has
  // entries.
  //
  // This function does not render a replacement in its place. The
  // promoted run still carries every raw field the render depends on
  // (`issueId`, `wakeReason`, interaction and accepted-plan fields, and the
  // canonical comment ids set below): `heartbeatService`'s `executeRun`
  // rebuilds the rendered text from those raw fields and the current issue
  // and comment rows, with the trust-based redaction that rendering needs,
  // before it persists the run and dispatches it to the agent. Rendering a
  // second, simplified copy here would either skip that redaction (an unsafe
  // shortcut for quarantined comment content) or duplicate it outside the
  // one place it is proven correct, so this function leaves the render to
  // dispatch and only guarantees the raw inputs survive.
  delete contextSnapshot[PAPERCLIP_WAKE_PAYLOAD_KEY];
  delete contextSnapshot[PAPERCLIP_WAKE_COMMENT_KEY];
  delete contextSnapshot[PAPERCLIP_TASK_MARKDOWN_KEY];
  delete contextSnapshot[PAPERCLIP_TASK_MARKDOWN_COMPACT_KEY];
  if (wakeCommentIds.length > 0) {
    const latestCommentId = wakeCommentIds[wakeCommentIds.length - 1];
    contextSnapshot[WAKE_COMMENT_IDS_KEY] = wakeCommentIds;
    contextSnapshot.commentId = latestCommentId;
    contextSnapshot.wakeCommentId = latestCommentId;
  }
  if (!readNonEmptyString(contextSnapshot["wakeSource"]) && source) {
    contextSnapshot.wakeSource = source;
  }
  if (!readNonEmptyString(contextSnapshot["wakeTriggerDetail"]) && triggerDetail) {
    contextSnapshot.wakeTriggerDetail = triggerDetail;
  }
  normalizeInteractionContinuationWakeContext(contextSnapshot, payload);

  return { contextSnapshot, taskKey };
}
