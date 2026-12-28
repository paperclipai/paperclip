export interface SelectionQuote {
  text: string;
  author: string | null;
  messageId: string | null;
}

export const QUOTE_MAX_LINES = 3;
export const QUOTE_MAX_CHARS = 400;

function escapeMarkdownText(value: string): string {
  const escaped = value.replace(/([\\`*_{}[\]<>#|~])/g, "\\$1");
  return escaped.replace(/^([>+-]|\d+[.)])\s/, "\\$1 ");
}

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
  const suffix = droppedLines ? " …" : "";
  if (text.length + suffix.length > maxChars) {
    if (maxChars <= 1) return "…";
    return `${text.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return `${text}${suffix}`;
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
  const author = quote.author?.trim();
  const prefix = author ? `**${escapeMarkdownText(author)}:** ` : "";
  const quoted = lines
    .map((line, index) => `> ${index === 0 ? prefix : ""}${escapeMarkdownText(line)}`)
    .join("\n");
  const trimmed = body.trim();
  return trimmed ? `${quoted}\n\n${trimmed}` : quoted;
}
