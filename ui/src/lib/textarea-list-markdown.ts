export interface ParsedListLineBase {
  indent: string;
  indentWidth: number;
  /** Width of the CommonMark list marker + following space (content column offset from indent). */
  markerWidth: number;
  /** Column where list item content begins (`indentWidth + markerWidth`). */
  contentIndentWidth: number;
  prefixLength: number;
  content: string;
}

export interface ParsedUnorderedListLine extends ParsedListLineBase {
  kind: "unordered";
  marker: string;
  checkbox: string | null;
  space: string;
}

export interface ParsedOrderedListLine extends ParsedListLineBase {
  kind: "ordered";
  number: number;
  space: string;
}

export type ParsedListLine = ParsedUnorderedListLine | ParsedOrderedListLine;

export interface LineSpan {
  index: number;
  start: number;
  end: number;
  text: string;
}

const UNORDERED_LIST_LINE_RE = /^([ \t]*)([-*+])([ \t]+\[[ xX]\])?([ \t]+)(.*)$/;
const ORDERED_LIST_LINE_RE = /^([ \t]*)(\d+)\.([ \t]+)(.*)$/;
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
export const INDENT_STEP = "  ";
const TAB_WIDTH = 4;

function measureWhitespaceWidth(whitespace: string, startColumn: number): number {
  let column = startColumn;
  for (const ch of whitespace) {
    if (ch === "\t") {
      column += TAB_WIDTH - (column % TAB_WIDTH);
    } else {
      column += 1;
    }
  }
  return column - startColumn;
}

export function measureIndentWidth(indent: string): number {
  return measureWhitespaceWidth(indent, 0);
}

export function measureLineIndentWidth(line: string): number {
  const leadingWs = line.match(/^[ \t]*/)?.[0] ?? "";
  return measureIndentWidth(leadingWs);
}

export function parseListLine(line: string): ParsedListLine | null {
  const unordered = UNORDERED_LIST_LINE_RE.exec(line);
  if (unordered) {
    const [, indent, marker, checkbox, space, content] = unordered;
    const indentWidth = measureIndentWidth(indent);
    const spaceAfterMarker = checkbox
      ? (checkbox.match(/^[ \t]+/)?.[0] ?? " ")
      : space;
    const markerWidth = marker.length + measureWhitespaceWidth(spaceAfterMarker, indentWidth + marker.length);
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
    const markerLength = numberText.length + 1;
    const markerWidth = markerLength + measureWhitespaceWidth(space, indentWidth + markerLength);
    const prefixLength = indent.length + markerLength + space.length;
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

export function getLineSpans(value: string): LineSpan[] {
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

export function findLineIndexForOffset(spans: readonly LineSpan[], offset: number): number {
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    if (offset <= span.end) return i;
  }
  return spans.length - 1;
}

export function getSelectedLineRange(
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
export function getCodeBlockLineFlags(spans: readonly LineSpan[]): boolean[] {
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

export function parseNonCodeListLine(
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
export function findPrecedingSiblingToNestUnder(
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

export function removeIndentColumns(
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

export function dedentToAncestorLevel(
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
export function findLastDescendantLine(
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

export function formatListItemPrefix(
  parsed: ParsedListLine,
  options?: { indent?: string; number?: number; uncheckCheckbox?: boolean },
): string {
  const indent = options?.indent ?? parsed.indent;
  if (parsed.kind === "unordered") {
    const checkbox = options?.uncheckCheckbox
      ? (parsed.checkbox ? " [ ]" : "")
      : (parsed.checkbox ?? "");
    return `${indent}${parsed.marker}${checkbox}${parsed.space}`;
  }
  const number = options?.number ?? parsed.number;
  return `${indent}${number}.${parsed.space}`;
}

export function dedentDescendantBlock(
  lines: string[],
  spans: readonly LineSpan[],
  codeFlags: readonly boolean[],
  startLine: number,
  endLine: number,
  removedCols: number,
  affectedOrderedIndents: Set<number>,
): void {
  for (let i = startLine; i <= endLine; i += 1) {
    const text = spans[i]!.text;
    if (text.trim() === "") continue;
    const childParsed = parseNonCodeListLine(spans, codeFlags, i);
    const leadingWs = text.match(/^[ \t]*/)?.[0] ?? "";
    const { removedChars } = removeIndentColumns(leadingWs, removedCols);
    lines[i] = text.slice(removedChars);
    if (childParsed?.kind === "ordered") {
      affectedOrderedIndents.add(childParsed.indentWidth);
      affectedOrderedIndents.add(measureLineIndentWidth(lines[i]!));
    }
  }
}
