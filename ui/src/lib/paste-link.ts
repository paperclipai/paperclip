const EXECUTABLE_URL_RE = /^(?:javascript|data|vbscript):/i;
const BARE_EMAIL_RE = /^[\p{L}\p{N}\p{M}.!#$%&'*+/=?^_`{|}~-]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}])?$/iu;

/**
 * Return the trimmed URL when `text` is a single pasted link target (URL or
 * email), or `null` for plain text, multi-line text, whitespace-separated text,
 * or executable schemes.
 */
export function extractPastedLinkUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed) || EXECUTABLE_URL_RE.test(trimmed)) return null;
  if (/^(?:mailto|tel|sms):\S/i.test(trimmed)) return trimmed;
  if (BARE_EMAIL_RE.test(trimmed)) return trimmed;
  const candidate = /^www\./i.test(trimmed)
    ? `https://${trimmed}`
    : trimmed.startsWith("//")
      ? `https:${trimmed}`
      : trimmed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) return null;
  try {
    const hostname = new URL(candidate).hostname;
    return hostname.length > 0 && !/^www\.?$/i.test(hostname) ? trimmed : null;
  } catch {
    return null;
  }
}

export interface TextareaPasteState {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

/**
 * Normalize and escape a validated pasted URL for Markdown link destination
 * syntax `[label](destination)`:
 * - Adds `https://` for bare `www.` domains and `mailto:` for bare emails so
 *   Markdown does not treat them as relative paths.
 * - Percent-encodes Markdown-sensitive delimiters (`(`, `)`, `<`, `>`, `\`) so
 *   URLs containing parentheses are not truncated at the first `)`.
 */
const MARKDOWN_DESTINATION_ESCAPES: Record<string, string> = {
  "(": "%28",
  ")": "%29",
  "<": "%3C",
  ">": "%3E",
  "\\": "%5C",
};

function toMarkdownLinkDestination(url: string): string {
  const normalized = /^www\./i.test(url)
    ? `https://${url}`
    : url.startsWith("//")
      ? `https:${url}`
      : BARE_EMAIL_RE.test(url)
        ? `mailto:${url}`
        : url;
  return normalized.replace(/[()<>\\]/g, (ch) => MARKDOWN_DESTINATION_ESCAPES[ch] ?? ch);
}

function isInsideFencedCodeBlock(value: string, offset: number): boolean {
  const lines = value.slice(0, offset).split("\n");
  let activeFence: { char: string; length: number } | null = null;
  for (let i = 0; i < lines.length - 1; i++) {
    const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!match) continue;
    const [, marker, rest] = match;
    if (!activeFence) {
      if (marker[0] === "`" && rest.includes("`")) continue;
      activeFence = { char: marker[0], length: marker.length };
    } else if (marker[0] === activeFence.char && marker.length >= activeFence.length && rest.trim() === "") {
      activeFence = null;
    }
  }
  return activeFence !== null;
}

function isInsideInlineCode(line: string, startCol: number, endCol: number): boolean {
  let i = 0;
  let openTicks = 0;
  while (i < line.length) {
    if (line[i] === "\\" && openTicks === 0) {
      i += 2;
      continue;
    }
    if (line[i] === "`") {
      let runEnd = i;
      while (runEnd < line.length && line[runEnd] === "`") runEnd++;
      const runLen = runEnd - i;
      if (openTicks === 0) {
        if (runEnd <= startCol) {
          openTicks = runLen;
        } else if (i < endCol) {
          return true;
        }
      } else if (runLen === openTicks) {
        if (i >= endCol) return true;
        if (runEnd > startCol) return true;
        openTicks = 0;
      }
      i = runEnd;
      continue;
    }
    i++;
  }
  return false;
}

interface MarkdownLinkSpan {
  start: number;
  end: number;
  labelStart: number;
  labelEnd: number;
  isImage: boolean;
}

function findEnclosingMarkdownLink(line: string, startCol: number, endCol: number): MarkdownLinkSpan | null {
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\") {
      i += 2;
      continue;
    }
    const isImage = line[i] === "!" && line[i + 1] === "[";
    if (line[i] === "[" || isImage) {
      const openBracket = isImage ? i + 1 : i;
      let j = openBracket + 1;
      while (j < line.length && line[j] !== "]") {
        if (line[j] === "\\") j += 2;
        else j++;
      }
      if (j < line.length && line[j] === "]" && line[j + 1] === "(") {
        let k = j + 2;
        let depth = 1;
        while (k < line.length && depth > 0) {
          if (line[k] === "\\") {
            k += 2;
            continue;
          }
          if (line[k] === "(") depth++;
          else if (line[k] === ")") depth--;
          k++;
        }
        if (depth === 0) {
          const spanEnd = k;
          if (startCol < spanEnd && endCol > i) {
            return {
              start: i,
              end: spanEnd,
              labelStart: openBracket + 1,
              labelEnd: j,
              isImage,
            };
          }
          i = spanEnd;
          continue;
        }
      }
    }
    i++;
  }
  return null;
}

/**
 * Slack-style paste-to-link for raw `<textarea>` fallback editors: when a
 * single-line non-empty range is selected and the pasted text is a valid URL,
 * wrap the selection as a Markdown link `[selected](url)` (or update an existing
 * link's destination when its full label is selected). Leaves code contexts and
 * partial link overlaps to normal paste.
 */
export function applyTextareaPasteLink(
  state: TextareaPasteState,
  pastedText: string,
): TextareaPasteState | null {
  const { value, selectionStart, selectionEnd } = state;
  if (selectionStart === selectionEnd) return null;
  const url = extractPastedLinkUrl(pastedText);
  if (!url) return null;
  const selected = value.slice(selectionStart, selectionEnd);
  if (!selected.trim() || selected.includes("\n")) return null;
  if (isInsideFencedCodeBlock(value, selectionStart)) return null;

  const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
  const nextNewline = value.indexOf("\n", selectionEnd);
  const lineEnd = nextNewline === -1 ? value.length : nextNewline;
  const line = value.slice(lineStart, lineEnd);
  const startCol = selectionStart - lineStart;
  const endCol = selectionEnd - lineStart;

  if (isInsideInlineCode(line, startCol, endCol)) return null;

  const destination = toMarkdownLinkDestination(url);
  const existingLink = findEnclosingMarkdownLink(line, startCol, endCol);
  if (existingLink) {
    if (existingLink.isImage) return null;
    if (startCol === existingLink.labelStart && endCol === existingLink.labelEnd) {
      const updatedLink = `[${selected}](${destination})`;
      const absStart = lineStart + existingLink.start;
      const absEnd = lineStart + existingLink.end;
      const nextValue = `${value.slice(0, absStart)}${updatedLink}${value.slice(absEnd)}`;
      const caret = absStart + updatedLink.length;
      return { value: nextValue, selectionStart: caret, selectionEnd: caret };
    }
    return null;
  }

  const escapedLabel = selected.replace(/([[\]])/g, "\\$1");
  const linkMarkdown = `[${escapedLabel}](${destination})`;
  const nextValue = `${value.slice(0, selectionStart)}${linkMarkdown}${value.slice(selectionEnd)}`;
  const caret = selectionStart + linkMarkdown.length;
  return { value: nextValue, selectionStart: caret, selectionEnd: caret };
}
