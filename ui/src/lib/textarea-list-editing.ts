export interface TextareaSelectionState {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface TextareaListKeyEvent {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export interface TextareaListOptions {
  submitKey: "enter" | "mod-enter";
  singleLine?: boolean;
}

interface ParsedUnorderedListLine {
  kind: "unordered";
  indent: string;
  marker: string;
  checkbox: string | null;
  space: string;
  prefixLength: number;
  content: string;
}

interface ParsedOrderedListLine {
  kind: "ordered";
  indent: string;
  number: number;
  space: string;
  prefixLength: number;
  content: string;
}

type ParsedListLine = ParsedUnorderedListLine | ParsedOrderedListLine;

const UNORDERED_LIST_LINE_RE = /^([ \t]*)([-*+])([ \t]+\[[ xX]\])?([ \t]+)(.*)$/;
const ORDERED_LIST_LINE_RE = /^([ \t]*)(\d+)\.([ \t]+)(.*)$/;
const INDENT_STEP = "  ";

function parseListLine(line: string): ParsedListLine | null {
  const unordered = UNORDERED_LIST_LINE_RE.exec(line);
  if (unordered) {
    const [, indent, marker, checkbox, space, content] = unordered;
    const prefixLength = indent.length + marker.length + (checkbox?.length ?? 0) + space.length;
    return {
      kind: "unordered",
      indent,
      marker,
      checkbox: checkbox ?? null,
      space,
      prefixLength,
      content,
    };
  }

  const ordered = ORDERED_LIST_LINE_RE.exec(line);
  if (ordered) {
    const [, indent, numberText, space, content] = ordered;
    const prefixLength = indent.length + numberText.length + 1 + space.length;
    return {
      kind: "ordered",
      indent,
      number: Number.parseInt(numberText, 10),
      space,
      prefixLength,
      content,
    };
  }

  return null;
}

interface LineSpan {
  index: number;
  start: number;
  end: number;
  text: string;
}

function getLineSpans(value: string): LineSpan[] {
  const rawLines = value.split("\n");
  const spans: LineSpan[] = [];
  let offset = 0;
  for (let index = 0; index < rawLines.length; index += 1) {
    const text = rawLines[index]!;
    const start = offset;
    const end = start + text.length;
    spans.push({ index, start, end, text });
    offset = end + 1;
  }
  return spans;
}

function findLineIndexForOffset(spans: readonly LineSpan[], offset: number): number {
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    if (offset <= span.end) return i;
  }
  return spans.length - 1;
}

function getSelectedLineRange(
  spans: readonly LineSpan[],
  selectionStart: number,
  selectionEnd: number,
): { startLine: number; endLine: number } {
  const start = Math.min(selectionStart, selectionEnd);
  const end = Math.max(selectionStart, selectionEnd);
  const startLine = findLineIndexForOffset(spans, start);
  // If a non-collapsed selection ends at column 0 of the next line, exclude that trailing line.
  const effectiveEnd = end > start && spans[findLineIndexForOffset(spans, end)]?.start === end
    ? end - 1
    : end;
  const endLine = findLineIndexForOffset(spans, effectiveEnd);
  return { startLine, endLine };
}

function removeOneIndentLevel(indent: string): { nextIndent: string; removed: number } {
  if (indent.startsWith("\t")) {
    return { nextIndent: indent.slice(1), removed: 1 };
  }
  if (indent.startsWith(INDENT_STEP)) {
    return { nextIndent: indent.slice(INDENT_STEP.length), removed: INDENT_STEP.length };
  }
  if (indent.startsWith(" ")) {
    return { nextIndent: indent.slice(1), removed: 1 };
  }
  return { nextIndent: indent, removed: 0 };
}

/** Find the next sequential number for an ordered list item at `indent` above `lineIndex`. */
function findNextOrderedNumberAtIndent(
  lines: readonly string[],
  lineIndex: number,
  indent: string,
): number | null {
  for (let i = lineIndex - 1; i >= 0; i -= 1) {
    const parsed = parseListLine(lines[i]!);
    if (!parsed) return null;
    if (parsed.indent.length < indent.length) return null;
    if (parsed.indent.length > indent.length) continue;
    if (parsed.kind === "ordered" && parsed.indent === indent) {
      return parsed.number + 1;
    }
    return null;
  }
  return null;
}

/** Renumber contiguous ordered list siblings starting from `startIndex` at `indent`. */
function renumberFollowingOrderedSiblings(
  lines: string[],
  startIndex: number,
  indent: string,
  firstNumber: number,
): void {
  let nextNumber = firstNumber;
  for (let i = startIndex; i < lines.length; i += 1) {
    const parsed = parseListLine(lines[i]!);
    if (!parsed) break;
    if (parsed.indent.length < indent.length) break;
    if (parsed.indent.length > indent.length) continue;
    if (parsed.kind !== "ordered" || parsed.indent !== indent) break;
    lines[i] = `${parsed.indent}${nextNumber}.${parsed.space}${parsed.content}`;
    nextNumber += 1;
  }
}

/** Returns true when every line touched by the selection is a markdown list item. */
export function isTextareaSelectionInList(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): boolean {
  const spans = getLineSpans(value);
  const { startLine, endLine } = getSelectedLineRange(spans, selectionStart, selectionEnd);
  for (let i = startLine; i <= endLine; i += 1) {
    if (!parseListLine(spans[i]!.text)) return false;
  }
  return startLine <= endLine;
}

/**
 * Pure keydown handler for markdown list editing in plain-text `<textarea>`
 * composers (such as `ChatComposer` and `MarkdownEditor`'s raw fallback).
 * Returns the next text/selection state when the key was handled, or `null`
 * to let the browser handle the event normally.
 */
export function applyTextareaListKeyDown(
  state: TextareaSelectionState,
  event: TextareaListKeyEvent,
  options: TextareaListOptions,
): TextareaSelectionState | null {
  if (options.singleLine) return null;
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;

  const { value } = state;
  const selectionStart = Math.min(state.selectionStart, state.selectionEnd);
  const selectionEnd = Math.max(state.selectionStart, state.selectionEnd);

  // 1. Newline inside a list item (Shift+Enter when Enter submits; Enter when Cmd/Ctrl+Enter submits)
  if (event.key === "Enter") {
    const isNewlineShortcut =
      options.submitKey === "enter" ? event.shiftKey : !event.shiftKey;
    if (!isNewlineShortcut) return null;

    const spans = getLineSpans(value);
    const startLineIdx = findLineIndexForOffset(spans, selectionStart);
    const endLineIdx = findLineIndexForOffset(spans, selectionEnd);
    if (startLineIdx !== endLineIdx) return null;

    const lineSpan = spans[startLineIdx]!;
    const parsed = parseListLine(lineSpan.text);
    if (!parsed) return null;

    const startColumn = selectionStart - lineSpan.start;
    if (startColumn < parsed.prefixLength) return null;

    // Empty list item: dedent if nested, or exit the list if top-level.
    if (selectionStart === selectionEnd && parsed.content.trim() === "") {
      const lines = spans.map((span) => span.text);
      if (parsed.indent.length > 0) {
        const { nextIndent } = removeOneIndentLevel(parsed.indent);
        const nextNumber =
          parsed.kind === "ordered"
            ? (findNextOrderedNumberAtIndent(lines, startLineIdx, nextIndent) ?? parsed.number)
            : 0;
        const replacement =
          parsed.kind === "unordered"
            ? `${nextIndent}${parsed.marker}${parsed.checkbox ?? ""}${parsed.space}`
            : `${nextIndent}${nextNumber}.${parsed.space}`;
        lines[startLineIdx] = replacement;
        const nextCursor = lineSpan.start + replacement.length;
        return {
          value: lines.join("\n"),
          selectionStart: nextCursor,
          selectionEnd: nextCursor,
        };
      }
      lines[startLineIdx] = "";
      return {
        value: lines.join("\n"),
        selectionStart: lineSpan.start,
        selectionEnd: lineSpan.start,
      };
    }

    // Non-empty list item: split at caret and add the next bullet/number.
    const beforeCaret = lineSpan.text.slice(0, startColumn);
    const endColumn = selectionEnd - lineSpan.start;
    const afterCaret = lineSpan.text.slice(endColumn);
    const nextPrefix =
      parsed.kind === "unordered"
        ? `${parsed.indent}${parsed.marker}${parsed.checkbox ? " [ ]" : ""}${parsed.space}`
        : `${parsed.indent}${parsed.number + 1}.${parsed.space}`;

    const lines = spans.map((span) => span.text);
    lines.splice(startLineIdx, 1, beforeCaret, `${nextPrefix}${afterCaret}`);

    if (parsed.kind === "ordered") {
      renumberFollowingOrderedSiblings(
        lines,
        startLineIdx + 2,
        parsed.indent,
        parsed.number + 2,
      );
    }

    const nextCursor = lineSpan.start + beforeCaret.length + 1 + nextPrefix.length;
    return {
      value: lines.join("\n"),
      selectionStart: nextCursor,
      selectionEnd: nextCursor,
    };
  }

  // 2. Tab / Shift+Tab on list line(s)
  if (event.key === "Tab") {
    const spans = getLineSpans(value);
    const { startLine, endLine } = getSelectedLineRange(spans, selectionStart, selectionEnd);
    const parsedLines: ParsedListLine[] = [];
    for (let i = startLine; i <= endLine; i += 1) {
      const parsed = parseListLine(spans[i]!.text);
      if (!parsed) return null;
      parsedLines.push(parsed);
    }

    const lines = spans.map((span) => span.text);
    let nextStart = selectionStart;
    let nextEnd = selectionEnd;

    if (!event.shiftKey) {
      // Indent each selected list line by 2 spaces.
      let cumulativeDelta = 0;
      for (let i = startLine; i <= endLine; i += 1) {
        const span = spans[i]!;
        lines[i] = `${INDENT_STEP}${span.text}`;
        if (i === startLine) {
          nextStart += INDENT_STEP.length;
        }
        cumulativeDelta += INDENT_STEP.length;
      }
      nextEnd += cumulativeDelta;
    } else {
      // Dedent each selected list line; top-level list lines convert to plain text.
      let cumulativeDelta = 0;
      for (let i = startLine; i <= endLine; i += 1) {
        const span = spans[i]!;
        const parsed = parsedLines[i - startLine]!;
        let removed = 0;
        if (parsed.indent.length > 0) {
          const dedented = removeOneIndentLevel(parsed.indent);
          removed = dedented.removed;
          lines[i] = span.text.slice(removed);
        } else {
          removed = parsed.prefixLength;
          lines[i] = span.text.slice(removed);
        }

        if (i === startLine) {
          const startCol = selectionStart - span.start;
          nextStart -= Math.min(startCol, removed);
        }
        if (i === endLine) {
          const endCol = selectionEnd - span.start;
          nextEnd -= cumulativeDelta + Math.min(endCol, removed);
        } else {
          cumulativeDelta += removed;
        }
      }
    }

    return {
      value: lines.join("\n"),
      selectionStart: Math.max(0, nextStart),
      selectionEnd: Math.max(0, nextEnd),
    };
  }

  // 3. Backspace right after a list marker: dedent if nested, or remove the marker cleanly.
  if (event.key === "Backspace" && !event.shiftKey && selectionStart === selectionEnd) {
    const spans = getLineSpans(value);
    const lineIdx = findLineIndexForOffset(spans, selectionStart);
    const lineSpan = spans[lineIdx]!;
    const parsed = parseListLine(lineSpan.text);
    if (!parsed) return null;

    const column = selectionStart - lineSpan.start;
    if (column !== parsed.prefixLength) return null;

    const lines = spans.map((span) => span.text);
    if (parsed.indent.length > 0) {
      const { removed } = removeOneIndentLevel(parsed.indent);
      lines[lineIdx] = lineSpan.text.slice(removed);
      const nextCursor = selectionStart - removed;
      return {
        value: lines.join("\n"),
        selectionStart: nextCursor,
        selectionEnd: nextCursor,
      };
    }

    lines[lineIdx] = lineSpan.text.slice(parsed.prefixLength);
    return {
      value: lines.join("\n"),
      selectionStart: lineSpan.start,
      selectionEnd: lineSpan.start,
    };
  }

  return null;
}
