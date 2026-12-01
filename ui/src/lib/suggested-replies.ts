/**
 * Suggested replies: an agent may end a chat reply with a fenced block
 *
 *   ```suggestions
 *   Draft the email
 *   Show me the plan
 *   ```
 *
 * The block is hidden from the rendered message and each line becomes a
 * tappable chip above the composer; tapping one sends that exact text as the
 * user's next message. The block must be the last thing in the reply.
 */
export const MAX_SUGGESTED_REPLIES = 4;
const MAX_SUGGESTION_LENGTH = 140;

// Opening fence for the block, at the start of a line. Also accepts the
// `suggested-replies` / `suggested_replies` spellings.
const OPEN_FENCE = /(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*(suggestions|suggested[-_]replies)[ \t]*(?=\n|$)/gi;

export interface ParsedSuggestedReplies {
  /** The reply with the suggestions block removed. */
  body: string;
  suggestions: string[];
}

function findBlock(text: string): { start: number; fence: string; contentStart: number } | null {
  let last: { start: number; fence: string; contentStart: number } | null = null;
  OPEN_FENCE.lastIndex = 0;
  for (let match = OPEN_FENCE.exec(text); match; match = OPEN_FENCE.exec(text)) {
    last = {
      start: match.index + match[1].length,
      fence: match[2],
      contentStart: match.index + match[0].length,
    };
  }
  return last;
}

function cleanLine(line: string): string {
  return line
    .trim()
    .replace(/^(?:[-*•]|\d+[.)])\s+/, "")
    .replace(/^["“'](.*)["”']$/, "$1")
    .trim();
}

/**
 * Split a settled reply into its visible body and its suggestions. A block
 * that is not the last thing in the reply is left alone (it is ordinary
 * content), and so is a block with no closing fence.
 */
export function parseSuggestedReplies(text: string | null | undefined): ParsedSuggestedReplies {
  const source = text ?? "";
  const block = findBlock(source);
  if (!block) return { body: source, suggestions: [] };
  const rest = source.slice(block.contentStart);
  const closeRe = new RegExp(`\\n[ \\t]*${block.fence[0] === "`" ? "`" : "~"}{${block.fence.length},}[ \\t]*(?=\\n|$)`);
  const close = closeRe.exec(rest);
  if (!close) return { body: source, suggestions: [] };
  const after = rest.slice(close.index + close[0].length);
  if (after.trim().length > 0) return { body: source, suggestions: [] };
  const seen = new Set<string>();
  const suggestions: string[] = [];
  for (const raw of rest.slice(0, close.index).split("\n")) {
    const line = cleanLine(raw);
    if (!line || line.length > MAX_SUGGESTION_LENGTH) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    suggestions.push(line);
    if (suggestions.length >= MAX_SUGGESTED_REPLIES) break;
  }
  return { body: source.slice(0, block.start).replace(/\s+$/, ""), suggestions };
}

/**
 * Text to render for a reply. Also hides a block that is still streaming in
 * (opened but not yet closed) so the raw fence never flashes on screen.
 */
export function stripSuggestedReplies(text: string | null | undefined): string {
  const source = text ?? "";
  const block = findBlock(source);
  if (!block) return source;
  const parsed = parseSuggestedReplies(source);
  if (parsed.suggestions.length > 0 || parsed.body !== source) return parsed.body;
  const rest = source.slice(block.contentStart);
  const closeRe = new RegExp(`\\n[ \\t]*${block.fence[0] === "`" ? "`" : "~"}{${block.fence.length},}`);
  // Unclosed block at the end: still streaming.
  if (!closeRe.test(rest)) return source.slice(0, block.start).replace(/\s+$/, "");
  return source;
}
