import type { ComposerSubmitKey } from "./list-selection";
import {
  INDENT_STEP,
  dedentDescendantBlock,
  dedentToAncestorLevel,
  findLastDescendantLine,
  findLineIndexForOffset,
  findPrecedingSiblingToNestUnder,
  formatListItemPrefix,
  getCodeBlockLineFlags,
  getLineSpans,
  getSelectedLineRange,
  measureIndentWidth,
  measureLineIndentWidth,
  parseListLine,
  parseNonCodeListLine,
  removeIndentColumns,
  type ParsedListLine,
} from "./textarea-list-markdown";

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
  submitKey: ComposerSubmitKey;
  singleLine?: boolean;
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
  oldContentIndentWidth: number,
  deltaCols: number,
  affectedIndents?: ReadonlySet<number>,
  shiftedOrderedLines?: Set<number>,
): void {
  if (deltaCols === 0) return;
  for (let j = parentIndex + 1; j < lines.length; j += 1) {
    const text = lines[j]!;
    if (text.trim() === "") continue;
    const parsed = codeFlags[j] ? null : parseListLine(text);
    const indentWidth = parsed ? parsed.indentWidth : measureLineIndentWidth(text);
    if (indentWidth <= parentIndentWidth) break;
    // When shrinking a parent marker, only lines indented to at least the old
    // content column belonged to that parent; stop at shallower siblings so we
    // never pull them below the new parent's content column.
    if (deltaCols < 0 && indentWidth < oldContentIndentWidth) break;
    if (deltaCols > 0) {
      lines[j] = `${" ".repeat(deltaCols)}${text}`;
    } else {
      const leadingWs = text.match(/^[ \t]*/)?.[0] ?? "";
      const { removedChars } = removeIndentColumns(leadingWs, -deltaCols);
      lines[j] = text.slice(removedChars);
    }
    if (
      shiftedOrderedLines &&
      affectedIndents &&
      parsed?.kind === "ordered" &&
      affectedIndents.has(indentWidth)
    ) {
      shiftedOrderedLines.add(j);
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
  const shiftedOrderedLines = new Set<number>();
  const pruneIndents = (threshold: number, inclusive: boolean) => {
    for (const indent of activeIndents) {
      if (inclusive ? indent >= threshold : indent > threshold) {
        activeIndents.delete(indent);
      }
    }
  };
  const hasPendingTargets = (lineIdx: number) => {
    if (activeIndents.size > 0) return true;
    for (const shiftedLine of shiftedOrderedLines) {
      if (shiftedLine >= lineIdx) return true;
    }
    return false;
  };
  for (let i = startLine; i < lines.length; i += 1) {
    const text = lines[i]!;
    if (text.trim() === "") {
      continue;
    }
    if (codeFlags[i]) {
      if (i > endLine) {
        pruneIndents(measureLineIndentWidth(text), true);
        if (!hasPendingTargets(i + 1)) break;
      }
      continue;
    }
    const parsed = parseListLine(text);
    if (!parsed) {
      if (i > endLine) {
        pruneIndents(measureLineIndentWidth(text), true);
        if (!hasPendingTargets(i + 1)) break;
      }
      continue;
    }
    if (parsed.kind !== "ordered") {
      if (i > endLine) {
        pruneIndents(parsed.indentWidth, true);
        if (!hasPendingTargets(i + 1)) break;
      }
      continue;
    }
    if (i > endLine) {
      pruneIndents(parsed.indentWidth, false);
      if (!hasPendingTargets(i)) break;
    }
    if (!activeIndents.has(parsed.indentWidth) && !shiftedOrderedLines.has(i)) continue;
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
          parsed.contentIndentWidth,
          markerDelta,
          activeIndents,
          shiftedOrderedLines,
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
      shiftFollowingDescendants(
        lines,
        codeFlags,
        i,
        parsed.indentWidth,
        parsed.contentIndentWidth,
        markerDelta,
      );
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
        lines[startLineIdx] = formatListItemPrefix(parsed, { indent: nextIndent });
        if (parsed.kind === "ordered") {
          affectedOrderedIndents.add(parsed.indentWidth);
          affectedOrderedIndents.add(nextIndentWidth);
        }
        dedentDescendantBlock(
          lines,
          spans,
          codeFlags,
          startLineIdx + 1,
          expandedEndLine,
          removedCols,
          affectedOrderedIndents,
        );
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
      dedentDescendantBlock(
        lines,
        spans,
        codeFlags,
        startLineIdx + 1,
        expandedEndLine,
        parsed.markerWidth,
        affectedOrderedIndents,
      );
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
      const emptyPrefix = formatListItemPrefix(parsed, { uncheckCheckbox: true });
      const movedLine = `${formatListItemPrefix(parsed)}${remainingContent}`;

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
    const nextPrefix = formatListItemPrefix(parsed, {
      number: parsed.kind === "ordered" ? parsed.number + 1 : undefined,
      uncheckCheckbox: true,
    });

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
      dedentDescendantBlock(
        lines,
        spans,
        codeFlags,
        endLine + 1,
        expandedEndLine,
        trailingChildDedentCols,
        affectedOrderedIndents,
      );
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
      dedentDescendantBlock(
        lines,
        spans,
        codeFlags,
        lineIdx + 1,
        expandedEndLine,
        removedCols,
        affectedOrderedIndents,
      );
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
    dedentDescendantBlock(
      lines,
      spans,
      codeFlags,
      lineIdx + 1,
      expandedEndLine,
      parsed.markerWidth,
      affectedOrderedIndents,
    );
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
