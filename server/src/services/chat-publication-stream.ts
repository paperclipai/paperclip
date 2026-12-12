import { TelegramFormatConverter } from "@chat-adapter/telegram";
import {
  convertEmojiPlaceholders,
  markdownToPlainText,
  parseMarkdown,
} from "chat";

const STREAM_THRESHOLD_CODE_POINTS = 280;
const DEFAULT_CHUNK_CODE_POINTS = 2_000;
export const TELEGRAM_DURABLE_PART_CODE_POINTS = 1_600;
const TELEGRAM_MESSAGE_UTF16_LIMIT = 4_096;
const TELEGRAM_RICH_MESSAGE_CODE_POINT_LIMIT = 32_768;
const telegramConverter = new TelegramFormatConverter();

function fitsSingleTelegramMessage(text: string): boolean {
  try {
    // The enabled rich-message path sends source Markdown, not the rendered
    // fallback. Unused definitions can disappear from both fallbacks while
    // still pushing a meaningful trailing paragraph past its source ceiling.
    if (
      Array.from(convertEmojiPlaceholders(text, "gchat")).length >
      TELEGRAM_RICH_MESSAGE_CODE_POINT_LIMIT
    )
      return false;
    // Match the pinned adapter's MarkdownV2 and plain fallback rendering,
    // including emoji placeholders. Its truncation limit counts UTF-16 units,
    // so source code-point length alone cannot establish that a message fits.
    const rendered = convertEmojiPlaceholders(
      telegramConverter.fromMarkdown(text),
      "gchat",
    );
    const plain = markdownToPlainText(text);
    const fallback = convertEmojiPlaceholders(
      plain.trim() ? plain : text,
      "gchat",
    );
    return (
      rendered.length <= TELEGRAM_MESSAGE_UTF16_LIMIT &&
      fallback.length <= TELEGRAM_MESSAGE_UTF16_LIMIT
    );
  } catch {
    return false;
  }
}

const TELEGRAM_SPLIT_SAFE_MARKDOWN_NODES = new Set([
  "break",
  "paragraph",
  "root",
  "text",
]);

function splitByCodePoints(text: string, size: number): string[] {
  const chunks: string[] = [];
  let current = "";
  let count = 0;
  for (const point of text) {
    current += point;
    count += 1;
    if (count >= size) {
      chunks.push(current);
      current = "";
      count = 0;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function escapeSafeTelegramBoundary(
  points: string[],
  start: number,
  proposedEnd: number,
): number {
  let trailingBackslashes = 0;
  for (
    let index = proposedEnd - 1;
    index >= start && points[index] === "\\";
    index -= 1
  ) {
    trailingBackslashes += 1;
  }
  if (trailingBackslashes % 2 === 0) return proposedEnd;
  // Keep an escape prefix and the character it protects in the same provider
  // message. Moving one slash to the next part leaves an even trailing run in
  // the current part and never exceeds the hard limit.
  return proposedEnd - 1;
}

/**
 * Streams only an already-projected, externally publishable payload. Paperclip
 * never passes run logs, tool events, or model reasoning through this helper.
 * Adapters may use a native stream or their own bounded post/edit fallback.
 * The complete approved answer is already available: do not simulate model
 * generation with producer sleeps. Larger bounded batches reduce API calls;
 * the adapter still owns provider pacing, backpressure, and final receipts.
 */
export async function* streamSafePublicationText(
  text: string,
  options: {
    chunkCodePoints?: number;
    delayMs?: number;
    wait?: (delayMs: number) => Promise<void>;
  } = {},
): AsyncIterable<string> {
  // Slack resolves cached @names after Markdown rendering. Retain the prior
  // small batch for literal mentions and entities that may render as mentions;
  // source size alone cannot bound those provider-side ID expansions.
  const defaultChunkCodePoints = /[@&]/.test(text)
    ? STREAM_THRESHOLD_CODE_POINTS
    : DEFAULT_CHUNK_CODE_POINTS;
  const chunkCodePoints = Math.max(
    1,
    Math.min(options.chunkCodePoints ?? defaultChunkCodePoints, 2_000),
  );
  const delayMs = Math.max(0, Math.min(options.delayMs ?? 0, 1_000));
  const wait =
    options.wait ??
    (async (duration: number) => {
      await new Promise<void>((resolve) => setTimeout(resolve, duration));
    });
  const chunks = splitByCodePoints(text, chunkCodePoints);
  for (let index = 0; index < chunks.length; index += 1) {
    yield chunks[index];
    if (delayMs > 0 && index < chunks.length - 1) await wait(delayMs);
  }
}

export function shouldStreamSafePublicationText(text: string): boolean {
  return Array.from(text).length > STREAM_THRESHOLD_CODE_POINTS;
}

/**
 * Keep the complete response intact when both adapter renderings fit its
 * 4,096-UTF-16-unit ceiling. Otherwise use conservative 1,600-code-point parts
 * so either astral expansion or MarkdownV2 escaping remains below that ceiling.
 * Joining the returned parts reconstructs the exact safe publication text.
 */
export function splitTelegramPublicationText(text: string): string[] {
  if (fitsSingleTelegramMessage(text)) return [text];
  const points = Array.from(text);

  const splitWithBudget = (maxCodePoints: number): string[] => {
    const parts: string[] = [];
    let offset = 0;
    while (offset < points.length) {
      const hardEnd = Math.min(points.length, offset + maxCodePoints);
      if (hardEnd === points.length) {
        parts.push(points.slice(offset).join(""));
        break;
      }

      // Long ordinary prose remains native Telegram text. Prefer paragraph,
      // line, then word boundaries without dropping their separators. A text
      // run with no usable boundary still falls back to the hard, code-point
      // safe ceiling.
      const minimumPreferredEnd = offset + Math.floor(maxCodePoints / 2);
      let end = hardEnd;
      for (const separator of ["\n\n", "\n", " ", "\t"] as const) {
        const separatorPoints = Array.from(separator);
        for (
          let candidate = hardEnd - separatorPoints.length;
          candidate >= minimumPreferredEnd;
          candidate -= 1
        ) {
          if (
            separatorPoints.every(
              (point, index) => points[candidate + index] === point,
            )
          ) {
            end = candidate + separatorPoints.length;
            break;
          }
        }
        if (end !== hardEnd) break;
      }
      const safeEnd = escapeSafeTelegramBoundary(points, offset, end);
      const nextEnd = safeEnd > offset ? safeEnd : hardEnd;
      parts.push(points.slice(offset, nextEnd).join(""));
      offset = nextEnd;
    }
    return parts;
  };

  let budget = Math.min(
    TELEGRAM_DURABLE_PART_CODE_POINTS,
    points.length > 1 ? Math.max(1, points.length - 1) : 1,
  );
  let parts = splitWithBudget(budget);
  while (
    budget > 200 &&
    parts.some((part) => !fitsSingleTelegramMessage(part))
  ) {
    budget = Math.max(200, Math.floor(budget / 2));
    parts = splitWithBudget(budget);
  }
  return parts;
}

/**
 * Telegram parses every durable message part as a separate Markdown document.
 * Splitting a code fence, link, list, or other structured node changes its
 * meaning even when concatenating the source parts is byte-for-byte lossless.
 * Preserve those long responses as one native Markdown document attachment;
 * short Markdown and long unstructured prose remain inline.
 */
export function telegramMarkdownRequiresAttachment(text: string): boolean {
  if (fitsSingleTelegramMessage(text)) return false;
  const isPlainMarkdownDocument = (document: string): boolean => {
    const root = parseMarkdown(document) as unknown;
    const pending: unknown[] = [root];
    while (pending.length > 0) {
      const node = pending.pop();
      if (!node || typeof node !== "object") return false;
      const record = node as { children?: unknown; type?: unknown };
      if (
        typeof record.type !== "string" ||
        !TELEGRAM_SPLIT_SAFE_MARKDOWN_NODES.has(record.type)
      ) {
        return false;
      }
      if (record.children === undefined) continue;
      if (!Array.isArray(record.children)) return false;
      pending.push(...record.children);
    }
    return true;
  };
  try {
    if (!isPlainMarkdownDocument(text)) return true;
    // A fragment is a new Markdown document. Text such as "- item" can be
    // ordinary prose in the middle of the full paragraph but become a list if
    // a split makes it the start of the next Telegram message.
    return splitTelegramPublicationText(text).some(
      (part) => !isPlainMarkdownDocument(part),
    );
  } catch {
    // If provider-equivalent Markdown parsing cannot establish that every
    // split point is ordinary text, retain the full safe payload as a file.
    return true;
  }
}
