import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";

/**
 * The runner journals each command in a single PRP frame of about 510 KiB, and
 * the whole wake prompt travels in one turn command. A long task can collect
 * hundreds of messages, completed-action receipts and answers, so each rendered
 * history section gets a hard byte budget. The complete envelope stays on the
 * run and can be read in pages with get_task_context (view=full). Only the
 * native runner path applies this bound; local ACP turns have no PRP frame.
 */
export const CONTINUATION_PROMPT_MESSAGES_MAX_BYTES = 96_000;
export const CONTINUATION_PROMPT_ACTIONS_MAX_BYTES = 64_000;
export const CONTINUATION_PROMPT_INTERACTIONS_MAX_BYTES = 32_000;
export const CONTINUATION_PROMPT_HUMAN_RESPONSES_MAX_BYTES = 64_000;
export const CONTINUATION_PROMPT_RECOVERY_MAX_BYTES = 32_000;
export const CONTINUATION_PROMPT_COMPLETED_WORK_MAX_BYTES = 32_000;
/** At most this many carried origin comment ids reach the prompt. */
export const CONTINUATION_PROMPT_ORIGIN_IDS_MAX = 200;
/** Interaction responses copied verbatim into the model envelope. */
export const RUNNER_TURN_INTERACTION_RESPONSES_MAX_BYTES = 64_000;
/** Sum of the section budgets above; a smaller turn budget scales them down. */
export const CONTINUATION_PROMPT_MAX_BYTES = CONTINUATION_PROMPT_MESSAGES_MAX_BYTES + CONTINUATION_PROMPT_ACTIONS_MAX_BYTES
  + CONTINUATION_PROMPT_INTERACTIONS_MAX_BYTES + CONTINUATION_PROMPT_HUMAN_RESPONSES_MAX_BYTES + CONTINUATION_PROMPT_RECOVERY_MAX_BYTES
  + CONTINUATION_PROMPT_COMPLETED_WORK_MAX_BYTES;
/** A single long message keeps its start and its latest direction. */
export const CONTINUATION_PROMPT_MESSAGE_BODY_MAX_CHARS = 16_000;
/** A required message that still does not fit keeps a short excerpt. */
const REQUIRED_MESSAGE_MIN_BODY_CHARS = 2_000;

type Message = ExecutionContinuationEnvelope["messages"][number];
type CompletedAction = NonNullable<ExecutionContinuationEnvelope["completedActions"]>[number];
type InteractionOutcome = ExecutionContinuationEnvelope["interactionOutcomes"][number];
type HumanResponse = NonNullable<ExecutionContinuationEnvelope["humanResponses"]>[number];
type RecoveryOutcome = NonNullable<ExecutionContinuationEnvelope["recoveryOutcomes"]>[number];

export type ContinuationPromptOmissions = NonNullable<ExecutionContinuationEnvelope["coverage"]["omitted"]>;

/**
 * How the agent reading a bounded history can retrieve what was omitted.
 * Runner turns expose the get_task_context / get_task_history tools; legacy
 * adapters (for example pi-local) start the agent with file and shell tools
 * plus the Paperclip skill, so their prompts must name the REST route instead.
 */
export type ContinuationHistoryRetrieval = "runner-tools" | "paperclip-api";

const omittedContentMarker = (retrieval: ContinuationHistoryRetrieval, what: string) => retrieval === "paperclip-api"
  ? `[content omitted; read the full ${what} through the Paperclip API comments route for this issue]`
  : `[content omitted; read the full ${what} with get_task_history]`;

// Measure what the runner command carries. The renderer escapes every < and >
// as a six-character unicode escape (five bytes more, and one more backslash)
// and fences each block with a backtick run longer than any run inside it. The
// prompt is then serialized twice more, in the model envelope and in the PRP
// command; each layer doubles every quote and backslash, three bytes more in all.
const bytes = (value: unknown) => {
  const json = JSON.stringify(value) ?? "";
  const longestBacktickRun = json.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
  const angles = json.match(/[<>]/g)?.length ?? 0;
  const quotesAndBackslashes = (json.match(/["\\]/g)?.length ?? 0) + angles;
  return Buffer.byteLength(json, "utf8") + 5 * angles + 3 * quotesAndBackslashes + 2 * longestBacktickRun;
};
// One element in a JSON array costs its own bytes plus a separator.
const elementBytes = (value: unknown) => bytes(value) + 1;

function clipBody(message: Message, maxChars: number, retrieval: ContinuationHistoryRetrieval): Message {
  if (message.body.length <= maxChars) return message;
  const head = Math.floor(maxChars * 0.7);
  const tail = maxChars - head;
  return {
    ...message,
    body: `${message.body.slice(0, head)}\n${omittedContentMarker(retrieval, "message")}\n${message.body.slice(-tail)}`,
    bodyTruncated: true,
  };
}

function boundMessages(continuation: ExecutionContinuationEnvelope, maxBytes: number, retrieval: ContinuationHistoryRetrieval) {
  const all = continuation.messages;
  const objectiveId = continuation.objectiveSource?.kind === "comment" ? continuation.objectiveSource.id : null;
  // Required messages in priority order: the current objective, the newest
  // message, then the origin messages from newest to oldest.
  const requiredIds = [...new Set([
    ...(objectiveId ? [objectiveId] : []),
    ...(all.length ? [all.at(-1)!.id] : []),
    ...[...continuation.originCommentIds].reverse(),
  ])];
  const indexById = new Map(all.map((message, index) => [message.id, index]));
  const kept = new Map<number, Message>();
  let used = 1;
  const tryKeep = (index: number, candidates: Message[]) => {
    for (const candidate of candidates) {
      const size = elementBytes(candidate);
      if (used + size > maxBytes) continue;
      kept.set(index, candidate);
      used += size;
      return true;
    }
    return false;
  };
  for (const id of requiredIds) {
    const index = indexById.get(id);
    if (index === undefined || kept.has(index)) continue;
    const message = all[index]!;
    // The objective keeps its exact body when it fits: the prompt omits the
    // separate objective field while this message is displayed.
    // The objective comes first and always stays: shorter excerpts down to a
    // bare reference keep it inside even the smallest scaled budget, so the
    // renderer never falls back to the separate objective field.
    tryKeep(index, [
      ...(id === objectiveId ? [message] : []),
      clipBody(message, CONTINUATION_PROMPT_MESSAGE_BODY_MAX_CHARS, retrieval),
      clipBody(message, REQUIRED_MESSAGE_MIN_BODY_CHARS, retrieval),
      ...(id === objectiveId ? [
        clipBody(message, 500, retrieval),
        clipBody(message, 100, retrieval),
        { ...message, body: omittedContentMarker(retrieval, "message"), bodyTruncated: true },
      ] : []),
    ]);
  }
  for (let index = all.length - 1; index >= 0; index -= 1) {
    if (kept.has(index)) continue;
    if (!tryKeep(index, [clipBody(all[index]!, CONTINUATION_PROMPT_MESSAGE_BODY_MAX_CHARS, retrieval)])) break;
  }
  const messages = [...kept.entries()].sort(([a], [b]) => a - b).map(([, message]) => message);
  return {
    messages,
    omitted: all.length - messages.length,
    clipped: messages.filter((message) => message.bodyTruncated === true).length,
    oldestIncludedMessageId: messages[0]?.id ?? null,
  };
}

/**
 * Keep the newest entries whole, then older entries as compact references,
 * and drop the oldest only when even the references exceed the budget.
 */
function boundNewestFirst<T>(items: T[], maxBytes: number, compact: (item: T) => T) {
  const kept: T[] = [];
  let used = 1;
  let compacted = 0;
  let dropped = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    const full = elementBytes(item);
    if (used + full <= maxBytes) {
      kept.push(item);
      used += full;
      continue;
    }
    const reference = compact(item);
    const size = elementBytes(reference);
    if (used + size <= maxBytes) {
      kept.push(reference);
      used += size;
      compacted += 1;
      continue;
    }
    dropped = index + 1;
    break;
  }
  return { items: kept.reverse(), compacted, dropped };
}

const compactAction = (action: CompletedAction): CompletedAction => ({
  runId: action.runId, receiptId: action.receiptId, operationId: action.operationId,
  result: { resultOmitted: true },
});

/** Return the continuation that fits the prompt budget, with an exact omission record. */
export function boundExecutionContinuationForPrompt(
  continuation: ExecutionContinuationEnvelope,
  options: { maxBytes?: number; historyRetrieval?: ContinuationHistoryRetrieval } = {},
): ExecutionContinuationEnvelope {
  // Compact native input can omit history entirely; there is nothing to bound.
  if (!Array.isArray(continuation.messages)) return continuation;
  const retrieval = options.historyRetrieval ?? "runner-tools";
  // The caller passes what remains of the runner turn after the task text.
  const scale = Math.min(1, Math.max(0, options.maxBytes ?? CONTINUATION_PROMPT_MAX_BYTES) / CONTINUATION_PROMPT_MAX_BYTES);
  const cap = (value: number) => Math.floor(value * scale);
  const caps = {
    messages: cap(CONTINUATION_PROMPT_MESSAGES_MAX_BYTES),
    actions: cap(CONTINUATION_PROMPT_ACTIONS_MAX_BYTES),
    interactions: cap(CONTINUATION_PROMPT_INTERACTIONS_MAX_BYTES),
    responses: cap(CONTINUATION_PROMPT_HUMAN_RESPONSES_MAX_BYTES),
    recoveries: cap(CONTINUATION_PROMPT_RECOVERY_MAX_BYTES),
    completedWork: cap(CONTINUATION_PROMPT_COMPLETED_WORK_MAX_BYTES),
  };
  const actions = continuation.completedActions ?? [];
  const outcomes = Array.isArray(continuation.interactionOutcomes) ? continuation.interactionOutcomes : [];
  const responses = continuation.humanResponses ?? [];
  const recoveries = continuation.recoveryOutcomes ?? [];
  // Long bodies are clipped only when the messages together exceed the budget.
  const messagesFit = bytes(continuation.messages) <= caps.messages;
  const actionsFit = bytes(actions) <= caps.actions;
  const outcomesFit = bytes(outcomes) <= caps.interactions;
  const responsesFit = bytes(responses) <= caps.responses;
  const recoveriesFit = bytes(recoveries) <= caps.recoveries;
  const completedWorkFits = bytes(continuation.completedWork) <= caps.completedWork;
  // The standalone objective repeats the latest request; when it is shown on
  // its own it gets a share of the message budget too.
  const objectiveMaxChars = Math.max(100, Math.floor(caps.messages / 4 / 6));
  const objectiveFits = typeof continuation.objective !== "string" || continuation.objective.length <= objectiveMaxChars;
  // Origin ids are carried across wakes; only the shown messages need theirs.
  const originIdsFit = (continuation.originCommentIds?.length ?? 0) <= CONTINUATION_PROMPT_ORIGIN_IDS_MAX;
  if (messagesFit && actionsFit && outcomesFit && responsesFit && recoveriesFit && completedWorkFits && objectiveFits && originIdsFit) {
    return continuation;
  }
  const messages = messagesFit
    ? { messages: continuation.messages, omitted: 0, clipped: 0, oldestIncludedMessageId: continuation.messages[0]?.id ?? null }
    : boundMessages(continuation, caps.messages, retrieval);
  const boundedActions = actionsFit
    ? { items: actions, compacted: 0, dropped: 0 }
    : boundNewestFirst(actions, caps.actions, compactAction);
  // An outcome that repeats a server-verified human answer points to it.
  const answered = new Set(responses.map((response) => response.id));
  const boundedOutcomes = outcomesFit
    ? { items: outcomes, compacted: 0, dropped: 0 }
    : boundNewestFirst(outcomes, caps.interactions, (outcome: InteractionOutcome) => ({
      id: outcome.id, kind: outcome.kind, status: outcome.status,
      result: answered.has(outcome.id) ? { seeHumanResponse: outcome.id } : { resultOmitted: true },
    }));
  const boundedResponses = responsesFit
    ? { items: responses, compacted: 0, dropped: 0 }
    : boundNewestFirst(responses, caps.responses, (response: HumanResponse) => ({
      ...response, result: { resultOmitted: true },
    }));
  const boundedRecoveries = recoveriesFit
    ? { items: recoveries, compacted: 0, dropped: 0 }
    : boundNewestFirst(recoveries, caps.recoveries, (recovery: RecoveryOutcome) => ({
      recoveryActionId: recovery.recoveryActionId, decision: { resultOmitted: true },
    }));
  const objective = !objectiveFits && typeof continuation.objective === "string"
    ? `${continuation.objective.slice(0, Math.floor(objectiveMaxChars * 0.7))}
${omittedContentMarker(retrieval, "request")}
${continuation.objective.slice(-Math.ceil(objectiveMaxChars * 0.3))}`
    : continuation.objective;
  // A worst-case summary escapes every character to six bytes.
  const completedWorkMaxChars = Math.max(100, Math.floor(caps.completedWork / 6));
  const completedWork = completedWorkFits || typeof continuation.completedWork !== "string"
    ? continuation.completedWork
    : `${continuation.completedWork.slice(0, Math.floor(completedWorkMaxChars * 0.7))} ${retrieval === "paperclip-api"
      ? "[summary shortened]"
      : "[summary shortened; the complete summary is in get_task_context with view=full]"} ${continuation.completedWork.slice(-Math.ceil(completedWorkMaxChars * 0.3))}`;
  const shownIds = new Set(messages.messages.map((message) => message.id));
  const originCommentIds = (continuation.originCommentIds ?? []).filter((id) => shownIds.has(id)).slice(-CONTINUATION_PROMPT_ORIGIN_IDS_MAX);
  return {
    ...continuation,
    objective,
    completedWork,
    originCommentIds,
    messages: messages.messages,
    ...(continuation.completedActions ? { completedActions: boundedActions.items } : {}),
    ...(Array.isArray(continuation.interactionOutcomes) ? { interactionOutcomes: boundedOutcomes.items } : {}),
    ...(continuation.humanResponses ? { humanResponses: boundedResponses.items } : {}),
    ...(continuation.recoveryOutcomes ? { recoveryOutcomes: boundedRecoveries.items } : {}),
    coverage: {
      ...continuation.coverage,
      omitted: {
        messages: messages.omitted,
        clippedMessages: messages.clipped,
        oldestIncludedMessageId: messages.oldestIncludedMessageId,
        completedActions: boundedActions.dropped,
        completedActionResults: boundedActions.compacted,
        interactionOutcomes: boundedOutcomes.dropped + boundedOutcomes.compacted,
        humanResponses: boundedResponses.dropped + boundedResponses.compacted,
        recoveryOutcomes: boundedRecoveries.dropped + boundedRecoveries.compacted,
        completedWork: completedWorkFits ? 0 : 1,
      },
    },
  };
}

export function continuationPromptOmissionNote(
  omitted: ContinuationPromptOmissions,
  retrieval: ContinuationHistoryRetrieval = "runner-tools",
): string {
  const parts = [
    omitted.messages > 0 ? `${omitted.messages} older messages` : null,
    omitted.clippedMessages > 0 ? `the middle of ${omitted.clippedMessages} long messages` : null,
    omitted.completedActions > 0 ? `${omitted.completedActions} older completed actions` : null,
    omitted.completedActionResults > 0 ? `the results of ${omitted.completedActionResults} completed actions` : null,
    (omitted.interactionOutcomes ?? 0) > 0 ? `the results of ${omitted.interactionOutcomes} older interactions` : null,
    (omitted.humanResponses ?? 0) > 0 ? `the contents of ${omitted.humanResponses} older human answers` : null,
    (omitted.recoveryOutcomes ?? 0) > 0 ? `the decisions of ${omitted.recoveryOutcomes} older recovery actions` : null,
    (omitted.completedWork ?? 0) > 0 ? "the middle of the completed-work summary" : null,
  ].filter((part): part is string => part !== null);
  if (retrieval === "paperclip-api") {
    return `This history is bounded to fit one turn: ${parts.join(", ")} are omitted here. `
      + "Earlier messages can be read through the Paperclip API: GET /api/issues/{issueId}/comments, with PAPERCLIP_TASK_ID as the issue id (the Paperclip skill has the base URL and auth details). "
      + "Retrieve only what the current request needs. An omitted answer still applies to its own question; read the thread before acting on that question. "
      + "An omitted action or result is still completed: do not repeat it.";
  }
  return `This history is bounded to fit one turn: ${parts.join(", ")} are omitted here. `
    + "Earlier messages can be read with get_task_history (limit up to 200). The complete continuation, including every completed action, interaction, human answer and recovery decision with its recorded result, "
    + "is the executionContinuation field of get_task_context with view=full; read it in pages until nextOffset is null. "
    + "Retrieve only what the current request needs. An omitted answer still applies to its own question; read it before acting on that question. "
    + "An omitted action or result is still completed: do not repeat it.";
}

/**
 * Revisions of the continuation messages a runner turn delivered whole: a
 * clipped (bodyTruncated) or deleted message does not count.
 */
export function continuationMessageRevisions(messages: unknown[]): Record<string, string> {
  const revisions: Record<string, string> = {};
  for (const message of messages as Array<Record<string, unknown>>) {
    if (typeof message?.id !== "string" || typeof message.updatedAt !== "string") continue;
    if (message.bodyTruncated === true || message.deleted === true) continue;
    revisions[message.id] = message.updatedAt;
  }
  return revisions;
}

/** Bytes a value takes in the PRP command: serialized, then once more in the command. */
export function runnerCommandBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value) ?? ""), "utf8");
}

function clipStrings(value: unknown, maxChars: number): unknown {
  if (typeof value === "string") {
    if (value.length <= maxChars) return value;
    const head = Math.floor(maxChars * 0.7);
    return `${value.slice(0, head)} [answer shortened; the complete answer is in get_task_context with view=full] ${value.slice(-(maxChars - head))}`;
  }
  if (Array.isArray(value)) return value.map((item) => clipStrings(item, maxChars));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, clipStrings(item, maxChars)]));
  }
  return value;
}

/**
 * The model envelope copies the current interaction responses verbatim beside
 * the task prompt. Long free-text values keep their start and end until the
 * responses fit their share of the runner command.
 */
export function boundInteractionResponsesForRunnerTurn<T>(responses: T[], maxBytes = RUNNER_TURN_INTERACTION_RESPONSES_MAX_BYTES): T[] {
  if (runnerCommandBytes(responses) <= maxBytes) return responses;
  for (let maxChars = 8_000; maxChars >= 200; maxChars = Math.floor(maxChars / 2)) {
    const clipped = clipStrings(responses, maxChars) as T[];
    if (runnerCommandBytes(clipped) <= maxBytes) return clipped;
  }
  return clipStrings(responses, 200) as T[];
}
