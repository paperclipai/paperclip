import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";

type Message = ExecutionContinuationEnvelope["messages"][number];
/** Leave room for the surrounding continuation metadata and retrieval notice. */
export const FRESH_HISTORY_MAX_BYTES = 48_000;
const encodedBytes = (value: unknown) => {
  const encoded = (JSON.stringify(value) ?? "").replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  const fenceLength = (encoded.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  return Buffer.byteLength(encoded, "utf8") + 2 * fenceLength;
};

function clipMessage(message: Message, budget: number): Message | null {
  if (encodedBytes(message) <= budget) return message;
  let low = 0;
  let high = message.body.length;
  let best: Message | null = null;
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    const head = Math.ceil(length * 0.7);
    const tail = length - head;
    const candidate = { ...message, bodyTruncated: true,
      body: `${message.body.slice(0, head)}\n[content omitted; fetch the full comment]\n${tail ? message.body.slice(-tail) : ""}` };
    if (encodedBytes(candidate) <= budget) {
      best = candidate;
      low = length + 1;
    } else high = length - 1;
  }
  return best;
}

/** Rendering only: never replace the stored envelope used for resume comparison. */
export function boundFreshContinuation(
  continuation: ExecutionContinuationEnvelope,
  wakeCommentIds: string[] = [],
): ExecutionContinuationEnvelope {
  const all = continuation.messages ?? [];
  const originCommentIds = continuation.originCommentIds ?? [];
  let fullSize = 2_000 + encodedBytes(originCommentIds);
  for (const message of all) {
    fullSize += encodedBytes(message) + 1;
    if (fullSize > FRESH_HISTORY_MAX_BYTES) break;
  }
  if (fullSize <= FRESH_HISTORY_MAX_BYTES) return continuation;
  const latestHuman = [...all].reverse().find((message) =>
    message.authorType === "user" && !message.createdByRunId && !message.deleted);
  const requiredIds = new Set([
    ...(latestHuman ? [latestHuman.id] : []),
    ...(continuation.objectiveSource?.kind === "comment" ? [continuation.objectiveSource.id] : []),
    ...wakeCommentIds, ...[...originCommentIds].reverse(),
  ]);
  const byId = new Map(all.map((message) => [message.id, message]));
  const required = [...requiredIds].flatMap((id) => byId.has(id) ? [byId.get(id)!] : []);
  const kept = new Map<string, Message>();
  let remaining = FRESH_HISTORY_MAX_BYTES - 2_000;
  const keep = (message: Message, budget: number) => {
    const candidate = clipMessage(message, Math.min(budget, remaining));
    if (!candidate) return false;
    // Reserve origin-id encoding and the JSON array separators as well.
    const size = encodedBytes(candidate) + encodedBytes(candidate.id) + 2;
    if (size > remaining) return false;
    kept.set(message.id, candidate);
    remaining -= size;
    return true;
  };
  // Reserve actual metadata and an excerpt in priority order before sharing
  // body space. A fixed per-message allowance can reject the latest human
  // request solely because its page context is larger than that allowance.
  const reservations: Array<{ message: Message; minimum: number }> = [];
  let reserved = 0;
  for (const message of required) {
    const reference = { ...message, bodyTruncated: true,
      body: "\n[content omitted; fetch the full comment]\n" };
    const candidate = clipMessage(message, encodedBytes(reference) + 256);
    if (!candidate) continue;
    const minimum = encodedBytes(candidate) + encodedBytes(message.id) + 2;
    if (reserved + minimum > remaining) continue;
    reservations.push({ message, minimum });
    reserved += minimum;
  }
  for (const [index, { message, minimum }] of reservations.entries()) {
    reserved -= minimum;
    const spare = Math.floor((remaining - reserved - minimum) / (reservations.length - index));
    const overhead = encodedBytes(message.id) + 2;
    // Never spend a later required message's metadata reservation.
    keep(message, minimum - overhead + Math.min(16_000, spare));
  }
  for (let index = all.length - 1; index >= 0; index -= 1) {
    const message = all[index]!;
    if (kept.has(message.id)) continue;
    // Keep ordinary messages whole. Only the newest oversized message needs an excerpt.
    const size = encodedBytes(message) + encodedBytes(message.id) + 2;
    if (size > remaining && index !== all.length - 1) break;
    if (!keep(message, remaining - 128)) break;
  }
  const messages = all.filter((message) => kept.has(message.id)).map((message) => kept.get(message.id)!);
  const omitted = all.filter((message) => !kept.has(message.id));
  const clipped = messages.filter((message) => message.bodyTruncated).length;
  if (omitted.length === 0 && clipped === 0) return continuation;
  return {
    ...continuation, messages,
    originCommentIds: originCommentIds.filter((id) => kept.has(id)),
    coverage: { ...continuation.coverage, kind: "bounded_task_history",
      omittedMessageCount: omitted.length,
      lastOmittedCommentId: omitted.at(-1)?.id ?? null,
      truncatedMessageCount: clipped },
  };
}
