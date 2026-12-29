const EXECUTABLE_URL_RE = /^(?:javascript|data|vbscript):/i;

/**
 * Return the trimmed URL when `text` is a single pasted link target (URL or
 * email), or `null` for plain text, multi-line text, whitespace-separated text,
 * or executable schemes.
 */
export function extractPastedLinkUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed) || EXECUTABLE_URL_RE.test(trimmed)) return null;
  if (/^(?:mailto|tel|sms):\S/i.test(trimmed)) return trimmed;
  if (/^[\p{L}\p{N}\p{M}.!#$%&'*+/=?^_`{|}~-]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}])?$/iu.test(trimmed)) {
    return trimmed;
  }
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
 * Slack-style paste-to-link for raw `<textarea>` fallback editors: when a
 * single-line non-empty range is selected and the pasted text is a valid URL,
 * wrap the selection as a Markdown link `[selected](url)`.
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
  const escapedLabel = selected.replace(/([[\]])/g, "\\$1");
  const linkMarkdown = `[${escapedLabel}](${url})`;
  const nextValue = `${value.slice(0, selectionStart)}${linkMarkdown}${value.slice(selectionEnd)}`;
  const caret = selectionStart + linkMarkdown.length;
  return { value: nextValue, selectionStart: caret, selectionEnd: caret };
}
