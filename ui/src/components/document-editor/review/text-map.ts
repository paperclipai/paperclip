import {
  createDocumentAnchorSelector,
  normalizeAnchorText,
  projectMarkdownToText,
  resolveProjectionRange,
  type DocumentAnnotationAnchorSelector,
} from "@paperclipai/shared";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { formatChipDate } from "../schema/inline-nodes";

export interface DocumentTextMap {
  text: string;
  positions: number[];
  ends: number[];
}

export interface TextRange {
  from: number;
  to: number;
}

const CONTEXT_LENGTH = 48;
const textMaps = new WeakMap<ProseMirrorNode, DocumentTextMap>();

function atomText(node: ProseMirrorNode): string {
  switch (node.type.name) {
    case "rawBlock":
    case "rawInline":
      return node.attrs.source;
    case "image":
      return node.attrs.alt ?? "";
    case "hardBreak":
      return " ";
    case "dropdownChip":
      return node.attrs.value;
    case "dateChip":
      return node.attrs.label ?? formatChipDate(node.attrs.date);
    case "mentionChip":
      return node.attrs.label;
    default:
      return "";
  }
}

export function buildTextMap(doc: ProseMirrorNode): DocumentTextMap {
  const known = textMaps.get(doc);
  if (known) return known;
  const characters: string[] = [];
  const positions: number[] = [];
  const ends: number[] = [];
  let pendingSpace: { from: number; to: number } | null = null;
  const push = (char: string, from: number, to: number) => {
    if (/\s/.test(char)) {
      if (characters.length > 0) pendingSpace ??= { from, to };
      return;
    }
    if (pendingSpace) {
      characters.push(" ");
      positions.push(pendingSpace.from);
      ends.push(pendingSpace.to);
      pendingSpace = null;
    }
    characters.push(char);
    positions.push(from);
    ends.push(to);
  };
  doc.descendants((node, position) => {
    if (node.isText) {
      const text = node.text ?? "";
      for (let index = 0; index < text.length; index += 1) push(text[index]!, position + index, position + index + 1);
      return false;
    }
    if (node.isLeaf) {
      for (const char of atomText(node)) {
        for (const unit of char.split("")) push(unit, position, position + node.nodeSize);
      }
      return false;
    }
    if (node.isBlock) push(" ", position, position + 1);
    return true;
  });
  const map = { text: characters.join(""), positions, ends };
  textMaps.set(doc, map);
  return map;
}

function occurrences(text: string, search: string): number[] {
  const found: number[] = [];
  if (!search) return found;
  let index = text.indexOf(search);
  while (index !== -1) {
    found.push(index);
    index = text.indexOf(search, index + 1);
  }
  return found;
}

function sharedLength(left: string, right: string, fromEnd: boolean): number {
  const limit = Math.min(left.length, right.length);
  let length = 0;
  while (length < limit) {
    const leftChar = fromEnd ? left[left.length - 1 - length] : left[length];
    const rightChar = fromEnd ? right[right.length - 1 - length] : right[length];
    if (leftChar !== rightChar) break;
    length += 1;
  }
  return length;
}

export function findQuote(
  text: string,
  quote: { exact: string; prefix: string; suffix: string },
  ratio: number | null,
): number | null {
  const candidates = occurrences(text, normalizeAnchorText(quote.exact));
  if (candidates.length === 0) return null;
  const length = normalizeAnchorText(quote.exact).length;
  const expected = ratio === null ? null : ratio * text.length;
  return candidates
    .map((start) => ({
      start,
      score:
        sharedLength(quote.prefix.trimEnd(), text.slice(0, start).trimEnd(), true)
        + sharedLength(quote.suffix.trimStart(), text.slice(start + length).trimStart(), false),
      distance: expected === null ? 0 : Math.abs(start - expected),
    }))
    .sort((left, right) => right.score - left.score || left.distance - right.distance)[0]!.start;
}

export function locateQuote(
  doc: ProseMirrorNode,
  quote: { exact: string; prefix: string; suffix: string },
  ratio: number | null = null,
): TextRange | null {
  const map = buildTextMap(doc);
  const start = findQuote(map.text, quote, ratio);
  if (start === null) return null;
  const end = start + normalizeAnchorText(quote.exact).length - 1;
  return { from: map.positions[start]!, to: map.ends[end]! };
}

function normalizedSpan(map: DocumentTextMap, range: TextRange): { start: number; end: number } | null {
  let start = -1;
  let end = -1;
  for (let index = 0; index < map.positions.length; index += 1) {
    if (map.ends[index]! <= range.from) continue;
    if (map.positions[index]! >= range.to) break;
    if (map.text[index] === " ") continue;
    if (start === -1) start = index;
    end = index + 1;
  }
  return start === -1 ? null : { start, end };
}

export function selectedQuote(doc: ProseMirrorNode, range: TextRange): string {
  const map = buildTextMap(doc);
  const span = normalizedSpan(map, range);
  return span ? map.text.slice(span.start, span.end) : "";
}

export function createSelectorForRange(
  doc: ProseMirrorNode,
  range: TextRange,
  markdown: string,
): DocumentAnnotationAnchorSelector | null {
  const map = buildTextMap(doc);
  const span = normalizedSpan(map, range);
  if (!span) return null;
  const projection = projectMarkdownToText(markdown);
  const quote = {
    exact: map.text.slice(span.start, span.end),
    prefix: map.text.slice(Math.max(0, span.start - CONTEXT_LENGTH), span.start),
    suffix: map.text.slice(span.end, span.end + CONTEXT_LENGTH),
  };
  const candidates = [quote.exact, ...quote.exact.split(/(?<=[.!?])\s+/).sort((left, right) => right.length - left.length)];
  for (const exact of candidates) {
    const offset = quote.exact.indexOf(exact);
    const start = findQuote(
      projection.text,
      {
        exact,
        prefix: `${quote.prefix}${quote.exact.slice(0, offset)}`.slice(-CONTEXT_LENGTH),
        suffix: `${quote.exact.slice(offset + exact.length)}${quote.suffix}`.slice(0, CONTEXT_LENGTH),
      },
      span.start / Math.max(1, map.text.length),
    );
    if (start === null) continue;
    const resolved = resolveProjectionRange(projection, start, start + exact.length);
    if (resolved) return createDocumentAnchorSelector(projection, resolved);
  }
  return null;
}
