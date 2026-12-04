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

interface ParsedListLineBase {
  indent: string;
  indentWidth: number;
  /** Width of the CommonMark list marker + following space (content column offset from indent). */
  markerWidth: number;
  /** Column where list item content begins (`indentWidth + markerWidth`). */
  contentIndentWidth: number;
  prefixLength: number;
  content: string;
}

interface ParsedUnorderedListLine extends ParsedListLineBase {
  kind: "unordered";
  marker: string;
  checkbox: string | null;
  space: string;
}

interface ParsedOrderedListLine extends ParsedListLineBase {
  kind: "ordered";
  number: number;
  space: string;
}

type ParsedListLine = ParsedUnorderedListLine | ParsedOrderedListLine;

const UNORDERED_LIST_LINE_RE = /^([ \t]*)([-*+])([ \t]+\[[ xX]\])?([ \t]+)(.*)$/;
const ORDERED_LIST_LINE_RE = /^([ \t]*)(\d+)\.([ \t]+)(.*)$/;
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const INDENT_STEP = "  ";
const TAB_WIDTH = 4;

function measureIndentWidth(indent: string): number {
  let width = 0;
  for (const ch of indent) {
    if (ch === "\t") {
      width += TAB_WIDTH - (width % TAB_WIDTH);
    } else {
      width += 1;
    }
  }
  return width;
}

function parseListLine(line: string): ParsedListLine | null {
  const unordered = UNORDERED_LIST_LINE_RE.exec(line);
  if (unordered) {
    const [, indent, marker, checkbox, space, content] = unordered;
    const indentWidth = measureIndentWidth(indent);
    const spaceAfterMarker = checkbox
      ? (checkbox.match(/^[ \t]+/)?.[0] ?? " ")
      : space;
    const markerWidth = marker.length + measureIndentWidth(spaceAfterMarker);
    const prefixLength = indent.length + marker.length + (checkbox?.length ?? 0) + space.length;
    return {
      kind: "unordered",
      indent,
      indentWidth,
      markerWidth,
      contentIndentWidth: indentWidth + markerWidth,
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
    const indentWidth = measureIndentWidth(indent);
    const markerWidth = numberText.length + 1 + measureIndentWidth(space);
    const prefixLength = indent.length + numberText.length + 1 + space.length;
    return {
      kind: "ordered",
      indent,
      indentWidth,
      markerWidth,
      contentIndentWidth: indentWidth + markerWidth,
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

/**
 * Identify lines that belong to fenced code blocks (``` / ~~~) or CommonMark
 * indented code blocks (4+ columns beyond the active list content column).
 */
function getCodeBlockLineFlags(spans: readonly LineSpan[]): boolean[] {
  const flags = new Array<boolean>(spans.length).fill(false);
  let openFence: { char: "`" | "~"; length: number; ownerListBaseCol: number } | null = null;
  const listContentColumns: number[] = [];
  let prevWasBlankOrStart = true;
  let prevWasIndentedCode = false;

  for (let i = 0; i < spans.length; i += 1) {
    const line = spans[i]!.text;
    const isBlank = line.trim() === "";
    const leadingWs = isBlank ? "" : (line.match(/^[ \t]*/)?.[0] ?? "");
    const indentWidth = isBlank ? 0 : measureIndentWidth(leadingWs);

    if (openFence) {
      // Per CommonMark, an unclosed fence inside a list item ends as soon as
      // a non-blank line dedents past the containing list item's content column.
      if (!isBlank && openFence.ownerListBaseCol > 0 && indentWidth < openFence.ownerListBaseCol) {
        openFence = null;
      } else {
        flags[i] = true;
        if (!isBlank) {
          const trimmed = line.slice(leadingWs.length);
          const closeRe = new RegExp(`^${openFence.char}{${openFence.length},}[ \\t]*$`);
          if (closeRe.test(trimmed)) {
            openFence = null;
            prevWasBlankOrStart = false;
            prevWasIndentedCode = false;
          }
        }
        continue;
      }
    }

    if (isBlank) {
      prevWasBlankOrStart = true;
      prevWasIndentedCode = false;
      continue;
    }

    while (
      listContentColumns.length > 0 &&
      listContentColumns[listContentColumns.length - 1]! > indentWidth
    ) {
      listContentColumns.pop();
    }

    const activeListBaseCol = listContentColumns[listContentColumns.length - 1] ?? 0;
    const isIndentedCodeCandidate =
      indentWidth >= activeListBaseCol + TAB_WIDTH &&
      (prevWasBlankOrStart || prevWasIndentedCode);

    if (isIndentedCodeCandidate) {
      flags[i] = true;
      prevWasBlankOrStart = false;
      prevWasIndentedCode = true;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const [, fenceIndent, fenceMarker, info] = fenceMatch;
      const fenceIndentWidth = measureIndentWidth(fenceIndent);
      const fenceChar = fenceMarker[0] as "`" | "~";
      const validBacktickInfo = fenceChar !== "`" || !info.includes("`");
      if (fenceIndentWidth < activeListBaseCol + TAB_WIDTH && validBacktickInfo) {
        flags[i] = true;
        openFence = {
          char: fenceChar,
          length: fenceMarker.length,
          ownerListBaseCol: activeListBaseCol,
        };
        prevWasBlankOrStart = false;
        prevWasIndentedCode = false;
        continue;
      }
    }

    const parsed = parseListLine(line);
    if (parsed) {
      if (parsed.indentWidth >= activeListBaseCol + TAB_WIDTH) {
        flags[i] = true;
        prevWasBlankOrStart = false;
        prevWasIndentedCode = true;
        continue;
      }
      listContentColumns.push(parsed.contentIndentWidth);
    } else if (indentWidth < activeListBaseCol) {
      listContentColumns.length = 0;
    }

    prevWasBlankOrStart = false;
    prevWasIndentedCode = false;
  }

  return flags;
}

function measureLineIndentWidth(line: string): number {
  const leadingWs = line.match(/^[ \t]*/)?.[0] ?? "";
  return measureIndentWidth(leadingWs);
}

function parseNonCodeListLine(
  spans: readonly LineSpan[],
  codeFlags: readonly boolean[],
  lineIndex: number,
): ParsedListLine | null {
  if (lineIndex < 0 || lineIndex >= spans.length) return null;
  if (codeFlags[lineIndex]) return null;
  return parseListLine(spans[lineIndex]!.text);
}

/**
 * Find the nearest preceding sibling list item at `targetIndentWidth` that a
 * list item at `lineIndex` can nest under when indented. Skips blank lines and
 * indented continuation lines/blocks that belong to the preceding item.
 */
function findPrecedingSiblingToNestUnder(
  spans: readonly LineSpan[],
  codeFlags: readonly boolean[],
  lineIndex: number,
  targetIndentWidth: number,
): ParsedListLine | null {
  for (let i = lineIndex - 1; i >= 0; i -= 1) {
    const text = spans[i]!.text;
    if (text.trim() === "") continue;
    if (codeFlags[i]) {
      if (measureLineIndentWidth(text) > targetIndentWidth) continue;
      return null;
    }
    const parsed = parseListLine(text);
    if (!parsed) {
      if (measureLineIndentWidth(text) > targetIndentWidth) continue;
      return null;
    }
    if (parsed.indentWidth < targetIndentWidth) return null;
    if (parsed.indentWidth === targetIndentWidth) return parsed;
  }
  return null;
}

/**
 * Find the nearest enclosing ancestor list item whose indent width is strictly
 * less than `currentIndentWidth`.
 */
function findParentListItem(
  spans: readonly LineSpan[],
  codeFlags: readonly boolean[],
  lineIndex: number,
  currentIndentWidth: number,
): ParsedListLine | null {
  for (let i = lineIndex - 1; i >= 0; i -= 1) {
    const text = spans[i]!.text;
    if (text.trim() === "") continue;
    if (codeFlags[i]) {
      if (measureLineIndentWidth(text) >= currentIndentWidth) continue;
      return null;
    }
    const parsed = parseListLine(text);
    if (!parsed) {
      if (measureLineIndentWidth(text) >= currentIndentWidth) continue;
      return null;
    }
    if (parsed.indentWidth < currentIndentWidth) return parsed;
  }
  return null;
}

function removeIndentColumns(
  indent: string,
  columnsToRemove: number,
): { nextIndent: string; removedChars: number } {
  if (columnsToRemove <= 0 || indent.length === 0) {
    return { nextIndent: indent, removedChars: 0 };
  }
  let removedCols = 0;
  let removedChars = 0;
  for (const ch of indent) {
    if (removedCols >= columnsToRemove) break;
    const colWidth = ch === "\t" ? TAB_WIDTH - (removedCols % TAB_WIDTH) : 1;
    removedCols += colWidth;
    removedChars += 1;
  }
  return {
    nextIndent: indent.slice(removedChars),
    removedChars,
  };
}

function dedentToAncestorLevel(
  spans: readonly LineSpan[],
  codeFlags: readonly boolean[],
  lineIndex: number,
  parsed: ParsedListLine,
): { nextIndent: string; removedChars: number; removedCols: number } {
  const parent = findParentListItem(spans, codeFlags, lineIndex, parsed.indentWidth);
  if (parent) {
    const targetDelta = parsed.indentWidth - parent.indentWidth;
    const { nextIndent, removedChars } = removeIndentColumns(parsed.indent, targetDelta);
    return {
      nextIndent,
      removedChars,
      removedCols: parsed.indentWidth - measureIndentWidth(nextIndent),
    };
  }
  if (parsed.indent.startsWith("\t")) {
    const nextIndent = parsed.indent.slice(1);
    return {
      nextIndent,
      removedChars: 1,
      removedCols: parsed.indentWidth - measureIndentWidth(nextIndent),
    };
  }
  const fallbackCols = Math.min(parsed.indentWidth, INDENT_STEP.length);
  const { nextIndent, removedChars } = removeIndentColumns(parsed.indent, fallbackCols);
  return {
    nextIndent,
    removedChars,
    removedCols: parsed.indentWidth - measureIndentWidth(nextIndent),
  };
}

/**
 * Find the last contiguous descendant or continuation line strictly following
 * `afterLine` whose indent width is greater than `parentIndentWidth`.
 */
function findLastDescendantLine(
  spans: readonly LineSpan[],
  codeFlags: readonly boolean[],
  afterLine: number,
  parentIndentWidth: number,
): number {
  let lastDescendant = afterLine;
  for (let i = afterLine + 1; i < spans.length; i += 1) {
    const text = spans[i]!.text;
    if (text.trim() === "") continue;
    const indentWidth = codeFlags[i]
      ? measureLineIndentWidth(text)
      : (parseListLine(text)?.indentWidth ?? measureLineIndentWidth(text));
    if (indentWidth <= parentIndentWidth) break;
    lastDescendant = i;
  }
  return lastDescendant;
}

/**
 * Shift contiguous non-blank descendant lines under `parentIndex` by `deltaCols`
 * spaces when an ordered parent's marker width grows or shrinks during renumbering.
 */
function shiftFollowingDescendants(
  lines: string[],
  codeFlags: readonly boolean[],
  parentIndex: number,
  parentIndentWidth: number,
  deltaCols: number,
  affectedIndents?: Set<number>,
): void {
  if (deltaCols === 0) return;
  for (let j = parentIndex + 1; j < lines.length; j += 1) {
    const text = lines[j]!;
    if (text.trim() === "") continue;
    const parsed = codeFlags[j] ? null : parseListLine(text);
    const indentWidth = parsed ? parsed.indentWidth : measureLineIndentWidth(text);
    if (indentWidth <= parentIndentWidth) break;
    if (deltaCols > 0) {
      lines[j] = `${" ".repeat(deltaCols)}${text}`;
    } else {
      const leadingWs = text.match(/^[ \t]*/)?.[0] ?? "";
      const { removedChars } = removeIndentColumns(leadingWs, -deltaCols);
      lines[j] = text.slice(removedChars);
    }
    if (affectedIndents && parsed?.kind === "ordered" && affectedIndents.has(indentWidth)) {
      affectedIndents.add(measureLineIndentWidth(lines[j]!));
    }
  }
}

/** Find the next sequential number for an ordered list item at `indentWidth` above `lineIndex`. */
function findNextOrderedNumberInLines(
  lines: readonly string[],
  codeFlags: readonly boolean[],
  lineIndex: number,
  indentWidth: number,
): number | null {
  for (let i = lineIndex - 1; i >= 0; i -= 1) {
    const text = lines[i]!;
    if (text.trim() === "") continue;
    if (codeFlags[i]) {
      if (measureLineIndentWidth(text) > indentWidth) continue;
      return null;
    }
    const parsed = parseListLine(text);
    if (!parsed) {
      if (measureLineIndentWidth(text) > indentWidth) continue;
      return null;
    }
    if (parsed.indentWidth < indentWidth) return null;
    if (parsed.indentWidth > indentWidth) continue;
    if (parsed.kind === "ordered" && parsed.indentWidth === indentWidth) {
      return parsed.number + 1;
    }
    return null;
  }
  return null;
}

/**
 * Recompute ordered list numbers starting at `startLine` for lines whose indent
 * changed (and any following ordered siblings at the affected indent levels) so
 * nested ordered lists start at `1.` (required by CommonMark to interrupt a
 * parent item's paragraph) and sibling numbering stays contiguous. Adjusts child
 * indentation if a parent marker's digit width changes (e.g. `9.` -> `10.`).
 */
function renumberOrderedListFrom(
  lines: string[],
  codeFlags: readonly boolean[],
  startLine: number,
  endLine: number,
  affectedIndents: ReadonlySet<number>,
): void {
  if (affectedIndents.size === 0) return;
  const activeIndents = new Set(affectedIndents);
  const minAffectedIndent = Math.min(...activeIndents);
  for (let i = startLine; i < lines.length; i += 1) {
    const text = lines[i]!;
    if (text.trim() === "") {
      if (i > endLine) {
        // Keep scanning across loose-list blank lines unless the next non-blank line exits.
        continue;
      }
      continue;
    }
    if (codeFlags[i]) {
      if (i > endLine && measureLineIndentWidth(text) <= minAffectedIndent) break;
      continue;
    }
    const parsed = parseListLine(text);
    if (!parsed) {
      if (i > endLine && measureLineIndentWidth(text) <= minAffectedIndent) break;
      continue;
    }
    if (i > endLine && parsed.indentWidth < minAffectedIndent) break;
    if (parsed.kind !== "ordered") continue;
    if (!activeIndents.has(parsed.indentWidth)) continue;
    const expected = findNextOrderedNumberInLines(lines, codeFlags, i, parsed.indentWidth) ?? 1;
    if (parsed.number !== expected) {
      const markerDelta = String(expected).length - String(parsed.number).length;
      lines[i] = `${parsed.indent}${expected}.${parsed.space}${parsed.content}`;
      if (markerDelta !== 0) {
        shiftFollowingDescendants(
          lines,
          codeFlags,
          i,
          parsed.indentWidth,
          markerDelta,
          activeIndents,
        );
      }
    }
  }
}

/** Renumber contiguous ordered list siblings starting from `startIndex` at `indentWidth`. */
function renumberFollowingOrderedSiblings(
  lines: string[],
  codeFlags: readonly boolean[],
  startIndex: number,
  indentWidth: number,
  firstNumber: number,
): void {
  let nextNumber = firstNumber;
  for (let i = startIndex; i < lines.length; i += 1) {
    const text = lines[i]!;
    if (text.trim() === "") continue;
    if (codeFlags[i]) {
      if (measureLineIndentWidth(text) > indentWidth) continue;
      break;
    }
    const parsed = parseListLine(text);
    if (!parsed) {
      if (measureLineIndentWidth(text) > indentWidth) continue;
      break;
    }
    if (parsed.indentWidth < indentWidth) break;
    if (parsed.indentWidth > indentWidth) continue;
    if (parsed.kind !== "ordered" || parsed.indentWidth !== indentWidth) break;
    const markerDelta = String(nextNumber).length - String(parsed.number).length;
    lines[i] = `${parsed.indent}${nextNumber}.${parsed.space}${parsed.content}`;
    if (markerDelta !== 0) {
      shiftFollowingDescendants(lines, codeFlags, i, parsed.indentWidth, markerDelta);
    }
    nextNumber += 1;
  }
}

/** Returns true when every line touched by the selection is a non-code markdown list item. */
export function isTextareaSelectionInList(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): boolean {
  const spans = getLineSpans(value);
  const codeFlags = getCodeBlockLineFlags(spans);
  const { startLine, endLine } = getSelectedLineRange(spans, selectionStart, selectionEnd);
  for (let i = startLine; i <= endLine; i += 1) {
    if (!parseNonCodeListLine(spans, codeFlags, i)) return false;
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
    const codeFlags = getCodeBlockLineFlags(spans);
    const startLineIdx = findLineIndexForOffset(spans, selectionStart);
    const endLineIdx = findLineIndexForOffset(spans, selectionEnd);
    if (startLineIdx !== endLineIdx) return null;

    const lineSpan = spans[startLineIdx]!;
    const parsed = parseNonCodeListLine(spans, codeFlags, startLineIdx);
    if (!parsed) return null;

    const startColumn = selectionStart - lineSpan.start;
    if (startColumn < parsed.prefixLength) return null;

    // Empty list item: dedent if nested, or exit the list if top-level,
    // promoting any descendant block cleanly so no orphaned indentation remains.
    if (selectionStart === selectionEnd && parsed.content.trim() === "") {
      const lines = spans.map((span) => span.text);
      const expandedEndLine = findLastDescendantLine(
        spans,
        codeFlags,
        startLineIdx,
        parsed.indentWidth,
      );
      const affectedOrderedIndents = new Set<number>();

      if (parsed.indent.length > 0) {
        const { nextIndent, removedCols } = dedentToAncestorLevel(spans, codeFlags, startLineIdx, parsed);
        const nextIndentWidth = measureIndentWidth(nextIndent);
        // Keep `parsed.number` here so `renumberOrderedListFrom` computes the
        // marker-width delta (e.g. `1.` -> `10.`) and shifts descendants to match.
        const replacement =
          parsed.kind === "unordered"
            ? `${nextIndent}${parsed.marker}${parsed.checkbox ?? ""}${parsed.space}`
            : `${nextIndent}${parsed.number}.${parsed.space}`;
        lines[startLineIdx] = replacement;
        if (parsed.kind === "ordered") {
          affectedOrderedIndents.add(parsed.indentWidth);
          affectedOrderedIndents.add(nextIndentWidth);
        }
        for (let i = startLineIdx + 1; i <= expandedEndLine; i += 1) {
          const text = spans[i]!.text;
          if (text.trim() === "") continue;
          const childParsed = parseNonCodeListLine(spans, codeFlags, i);
          const leadingWs = text.match(/^[ \t]*/)?.[0] ?? "";
          const { removedChars } = removeIndentColumns(leadingWs, removedCols);
          lines[i] = text.slice(removedChars);
          if (childParsed?.kind === "ordered") {
            affectedOrderedIndents.add(childParsed.indentWidth);
            affectedOrderedIndents.add(Math.max(0, childParsed.indentWidth - removedCols));
          }
        }
        renumberOrderedListFrom(lines, codeFlags, startLineIdx, expandedEndLine, affectedOrderedIndents);
        const nextValue = lines.join("\n");
        const nextSpans = getLineSpans(nextValue);
        const nextCursor = nextSpans[startLineIdx]!.end;
        return {
          value: nextValue,
          selectionStart: nextCursor,
          selectionEnd: nextCursor,
        };
      }

      lines[startLineIdx] = "";
      for (let i = startLineIdx + 1; i <= expandedEndLine; i += 1) {
        const text = spans[i]!.text;
        if (text.trim() === "") continue;
        const childParsed = parseNonCodeListLine(spans, codeFlags, i);
        const leadingWs = text.match(/^[ \t]*/)?.[0] ?? "";
        const { removedChars } = removeIndentColumns(leadingWs, parsed.markerWidth);
        lines[i] = text.slice(removedChars);
        if (childParsed?.kind === "ordered") {
          affectedOrderedIndents.add(childParsed.indentWidth);
          affectedOrderedIndents.add(Math.max(0, childParsed.indentWidth - parsed.markerWidth));
        }
      }
      renumberOrderedListFrom(lines, codeFlags, startLineIdx + 1, expandedEndLine, affectedOrderedIndents);
      return {
        value: lines.join("\n"),
        selectionStart: lineSpan.start,
        selectionEnd: lineSpan.start,
      };
    }

    // Caret at the very start of a non-empty item's content: insert a blank sibling
    // above so this item and any existing nested children move down together.
    if (startColumn === parsed.prefixLength) {
      const endColumn = selectionEnd - lineSpan.start;
      const remainingContent = lineSpan.text.slice(endColumn);
      const emptyPrefix =
        parsed.kind === "unordered"
          ? `${parsed.indent}${parsed.marker}${parsed.checkbox ? " [ ]" : ""}${parsed.space}`
          : `${parsed.indent}${parsed.number}.${parsed.space}`;
      const movedLine =
        parsed.kind === "unordered"
          ? `${parsed.indent}${parsed.marker}${parsed.checkbox ?? ""}${parsed.space}${remainingContent}`
          : `${parsed.indent}${parsed.number}.${parsed.space}${remainingContent}`;

      const lines = spans.map((span) => span.text);
      const updatedCodeFlags = [...codeFlags];
      lines.splice(startLineIdx, 1, emptyPrefix, movedLine);
      updatedCodeFlags.splice(startLineIdx + 1, 0, false);

      if (parsed.kind === "ordered") {
        renumberFollowingOrderedSiblings(
          lines,
          updatedCodeFlags,
          startLineIdx + 1,
          parsed.indentWidth,
          parsed.number + 1,
        );
      }

      const nextValue = lines.join("\n");
      const nextSpans = getLineSpans(nextValue);
      const movedParsed = parseListLine(nextSpans[startLineIdx + 1]!.text);
      const nextCursor = nextSpans[startLineIdx + 1]!.start + (movedParsed?.prefixLength ?? 0);
      return {
        value: nextValue,
        selectionStart: nextCursor,
        selectionEnd: nextCursor,
      };
    }

    // Non-empty list item: split at caret and add the next bullet/number after
    // any existing descendant block so children stay attached to the original item.
    const beforeCaret = lineSpan.text.slice(0, startColumn);
    const endColumn = selectionEnd - lineSpan.start;
    const afterCaret = lineSpan.text.slice(endColumn);
    const nextPrefix =
      parsed.kind === "unordered"
        ? `${parsed.indent}${parsed.marker}${parsed.checkbox ? " [ ]" : ""}${parsed.space}`
        : `${parsed.indent}${parsed.number + 1}.${parsed.space}`;

    const insertAfterIdx = findLastDescendantLine(
      spans,
      codeFlags,
      startLineIdx,
      parsed.indentWidth,
    );
    const lines = spans.map((span) => span.text);
    const updatedCodeFlags = [...codeFlags];
    lines[startLineIdx] = beforeCaret;
    lines.splice(insertAfterIdx + 1, 0, `${nextPrefix}${afterCaret}`);
    updatedCodeFlags.splice(insertAfterIdx + 1, 0, false);

    if (parsed.kind === "ordered") {
      renumberFollowingOrderedSiblings(
        lines,
        updatedCodeFlags,
        insertAfterIdx + 2,
        parsed.indentWidth,
        parsed.number + 2,
      );
    }

    const nextValue = lines.join("\n");
    const nextSpans = getLineSpans(nextValue);
    const nextCursor = nextSpans[insertAfterIdx + 1]!.start + nextPrefix.length;
    return {
      value: nextValue,
      selectionStart: nextCursor,
      selectionEnd: nextCursor,
    };
  }

  // 2. Tab / Shift+Tab on list line(s)
  if (event.key === "Tab") {
    const spans = getLineSpans(value);
    const codeFlags = getCodeBlockLineFlags(spans);
    const { startLine, endLine } = getSelectedLineRange(spans, selectionStart, selectionEnd);
    const parsedLines: ParsedListLine[] = [];
    for (let i = startLine; i <= endLine; i += 1) {
      const parsed = parseNonCodeListLine(spans, codeFlags, i);
      if (!parsed) return null;
      parsedLines.push(parsed);
    }

    const lines = spans.map((span) => span.text);
    const affectedOrderedIndents = new Set<number>();

    if (!event.shiftKey) {
      const firstParsed = parsedLines[0]!;
      const parentToNestUnder = findPrecedingSiblingToNestUnder(
        spans,
        codeFlags,
        startLine,
        firstParsed.indentWidth,
      );
      if (!parentToNestUnder) {
        // Cannot nest without a preceding sibling item; keep focus in the editor.
        return { value, selectionStart, selectionEnd };
      }

      const deltaSpaces = Math.max(
        INDENT_STEP.length,
        parentToNestUnder.contentIndentWidth - firstParsed.indentWidth,
      );
      const indentPrefix = " ".repeat(deltaSpaces);
      const lastSelectedParsed = parsedLines[parsedLines.length - 1]!;
      const expandedEndLine = findLastDescendantLine(
        spans,
        codeFlags,
        endLine,
        lastSelectedParsed.indentWidth,
      );

      for (let i = startLine; i <= expandedEndLine; i += 1) {
        const span = spans[i]!;
        if (span.text.trim() === "") continue;
        const oldParsed = parseNonCodeListLine(spans, codeFlags, i);
        lines[i] = `${indentPrefix}${span.text}`;
        if (oldParsed?.kind === "ordered") {
          affectedOrderedIndents.add(oldParsed.indentWidth);
          affectedOrderedIndents.add(oldParsed.indentWidth + deltaSpaces);
        }
      }
      renumberOrderedListFrom(lines, codeFlags, startLine, expandedEndLine, affectedOrderedIndents);
    } else {
      const lastSelectedParsed = parsedLines[parsedLines.length - 1]!;
      const expandedEndLine = findLastDescendantLine(
        spans,
        codeFlags,
        endLine,
        lastSelectedParsed.indentWidth,
      );

      let trailingChildDedentCols = 0;
      for (let i = startLine; i <= endLine; i += 1) {
        const span = spans[i]!;
        const parsed = parsedLines[i - startLine]!;
        let removed = 0;
        let removedCols = 0;
        if (parsed.indent.length > 0) {
          const dedented = dedentToAncestorLevel(spans, codeFlags, i, parsed);
          removed = dedented.removedChars;
          removedCols = dedented.removedCols;
          lines[i] = span.text.slice(removed);
          if (parsed.kind === "ordered") {
            affectedOrderedIndents.add(parsed.indentWidth);
            affectedOrderedIndents.add(Math.max(0, parsed.indentWidth - removedCols));
          }
        } else {
          removed = parsed.prefixLength;
          removedCols = parsed.markerWidth;
          lines[i] = span.text.slice(removed);
        }

        if (i === endLine) {
          trailingChildDedentCols = removedCols;
        }
      }

      // Move un-selected descendants along with the dedented/un-listed parent
      // so child relationships are preserved and no orphan indentation remains.
      for (let i = endLine + 1; i <= expandedEndLine; i += 1) {
        const span = spans[i]!;
        if (span.text.trim() === "") continue;
        const parsed = parseNonCodeListLine(spans, codeFlags, i);
        const leadingWs = parsed ? parsed.indent : (span.text.match(/^[ \t]*/)?.[0] ?? "");
        const { removedChars } = removeIndentColumns(leadingWs, trailingChildDedentCols);
        lines[i] = span.text.slice(removedChars);
        if (parsed?.kind === "ordered") {
          affectedOrderedIndents.add(parsed.indentWidth);
          affectedOrderedIndents.add(Math.max(0, parsed.indentWidth - trailingChildDedentCols));
        }
      }
      renumberOrderedListFrom(lines, codeFlags, startLine, expandedEndLine, affectedOrderedIndents);
    }

    // Recompute exact selection offsets from per-line length deltas.
    const nextValue = lines.join("\n");
    const nextSpans = getLineSpans(nextValue);
    const startDelta = nextSpans[startLine]!.text.length - spans[startLine]!.text.length;
    const endDelta = nextSpans[endLine]!.text.length - spans[endLine]!.text.length;
    const startCol = selectionStart - spans[startLine]!.start;
    const endCol = selectionEnd - spans[endLine]!.start;
    const nextStartCol = Math.max(0, Math.min(startCol + startDelta, nextSpans[startLine]!.text.length));
    const nextEndCol = Math.max(0, Math.min(endCol + endDelta, nextSpans[endLine]!.text.length));

    return {
      value: nextValue,
      selectionStart: nextSpans[startLine]!.start + nextStartCol,
      selectionEnd: nextSpans[endLine]!.start + nextEndCol,
    };
  }

  // 3. Backspace right after a list marker: dedent if nested, or remove the marker cleanly.
  if (event.key === "Backspace" && !event.shiftKey && selectionStart === selectionEnd) {
    const spans = getLineSpans(value);
    const codeFlags = getCodeBlockLineFlags(spans);
    const lineIdx = findLineIndexForOffset(spans, selectionStart);
    const lineSpan = spans[lineIdx]!;
    const parsed = parseNonCodeListLine(spans, codeFlags, lineIdx);
    if (!parsed) return null;

    const column = selectionStart - lineSpan.start;
    if (column !== parsed.prefixLength) return null;

    const lines = spans.map((span) => span.text);
    const expandedEndLine = findLastDescendantLine(
      spans,
      codeFlags,
      lineIdx,
      parsed.indentWidth,
    );
    const affectedOrderedIndents = new Set<number>();

    if (parsed.indent.length > 0) {
      const { removedChars, removedCols } = dedentToAncestorLevel(spans, codeFlags, lineIdx, parsed);
      lines[lineIdx] = lineSpan.text.slice(removedChars);
      if (parsed.kind === "ordered") {
        affectedOrderedIndents.add(parsed.indentWidth);
        affectedOrderedIndents.add(Math.max(0, parsed.indentWidth - removedCols));
      }
      for (let i = lineIdx + 1; i <= expandedEndLine; i += 1) {
        const text = spans[i]!.text;
        if (text.trim() === "") continue;
        const childParsed = parseNonCodeListLine(spans, codeFlags, i);
        const leadingWs = text.match(/^[ \t]*/)?.[0] ?? "";
        const childDedented = removeIndentColumns(leadingWs, removedCols);
        lines[i] = text.slice(childDedented.removedChars);
        if (childParsed?.kind === "ordered") {
          affectedOrderedIndents.add(childParsed.indentWidth);
          affectedOrderedIndents.add(Math.max(0, childParsed.indentWidth - removedCols));
        }
      }
      renumberOrderedListFrom(lines, codeFlags, lineIdx, expandedEndLine, affectedOrderedIndents);
      const nextValue = lines.join("\n");
      const nextSpans = getLineSpans(nextValue);
      const nextParsed = parseListLine(nextSpans[lineIdx]!.text);
      const nextCursor = nextSpans[lineIdx]!.start + (nextParsed?.prefixLength ?? 0);
      return {
        value: nextValue,
        selectionStart: nextCursor,
        selectionEnd: nextCursor,
      };
    }

    lines[lineIdx] = lineSpan.text.slice(parsed.prefixLength);
    if (parsed.kind === "ordered") {
      affectedOrderedIndents.add(parsed.indentWidth);
    }
    for (let i = lineIdx + 1; i <= expandedEndLine; i += 1) {
      const text = spans[i]!.text;
      if (text.trim() === "") continue;
      const childParsed = parseNonCodeListLine(spans, codeFlags, i);
      const leadingWs = text.match(/^[ \t]*/)?.[0] ?? "";
      const childDedented = removeIndentColumns(leadingWs, parsed.markerWidth);
      lines[i] = text.slice(childDedented.removedChars);
      if (childParsed?.kind === "ordered") {
        affectedOrderedIndents.add(childParsed.indentWidth);
        affectedOrderedIndents.add(Math.max(0, childParsed.indentWidth - parsed.markerWidth));
      }
    }
    renumberOrderedListFrom(lines, codeFlags, lineIdx, expandedEndLine, affectedOrderedIndents);
    const nextValue = lines.join("\n");
    const nextSpans = getLineSpans(nextValue);
    return {
      value: nextValue,
      selectionStart: nextSpans[lineIdx]!.start,
      selectionEnd: nextSpans[lineIdx]!.start,
    };
  }

  return null;
}
