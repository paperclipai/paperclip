/**
 * Compact selection quoting for issue chat (ATL-3681).
 *
 * A text selection inside the transcript offers a small "Quote" action.
 * The excerpt rides above the reply as a compact quoted block and is sent
 * as a markdown blockquote, so agents see exactly what was referenced.
 */

export interface SelectionQuote {
  /** Compact quoted excerpt, normalized and length-capped. */
  text: string;
  /** Author display label captured from the source row, when meaningful. */
  author: string | null;
  /** Source message id, when the selection came from a known row. */
  messageId: string | null;
}

export const QUOTE_MAX_LINES = 3;
export const QUOTE_MAX_CHARS = 400;

export function normalizeQuotedSelection(
  raw: string,
  opts?: { maxLines?: number; maxChars?: number },
): string {
  const maxLines = opts?.maxLines ?? QUOTE_MAX_LINES;
  const maxChars = opts?.maxChars ?? QUOTE_MAX_CHARS;
  const lines = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const droppedLines = lines.length > maxLines;
  let text = lines.slice(0, maxLines).join("\n");
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  } else if (droppedLines) {
    text = `${text} …`;
  }
  return text;
}

export function buildQuotedBody(
  quote: Pick<SelectionQuote, "text" | "author">,
  body: string,
): string {
  const lines = quote.text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return body.trim();
  const prefix = quote.author ? `**${quote.author}:** ` : "";
  const quoted = lines
    .map((line, index) => `> ${index === 0 ? prefix : ""}${line}`)
    .join("\n");
  const trimmed = body.trim();
  return trimmed ? `${quoted}\n\n${trimmed}` : quoted;
}
