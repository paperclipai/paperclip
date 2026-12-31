import type { DocumentSuggestionPatch, DocumentSuggestionPatchInput } from "./types/document-annotation.js";

const CONTEXT_LENGTH = 64;
const SUPPORTING_CONTEXT_LENGTH = 24;

export type LocateDocumentSuggestionResult =
  | { ok: true; patch: DocumentSuggestionPatch }
  | { ok: false; reason: "missing" | "ambiguous" };

function codeUnits(value: string, reversed: boolean): Uint16Array {
  const units = new Uint16Array(value.length);
  for (let index = 0; index < value.length; index += 1) {
    units[index] = value.charCodeAt(reversed ? value.length - 1 - index : index);
  }
  return units;
}

function prefixMatchLengths(source: string, search: string, reversed = false): Int32Array {
  const separator = -1;
  const offset = search.length + 1;
  const units = new Int32Array(offset + source.length);
  units.set(codeUnits(search, reversed));
  units[search.length] = separator;
  units.set(codeUnits(source, reversed), offset);
  const lengths = new Int32Array(units.length);
  let windowStart = 0;
  let windowEnd = 0;
  for (let index = 1; index < units.length; index += 1) {
    let length = index < windowEnd ? Math.min(windowEnd - index, lengths[index - windowStart]!) : 0;
    while (index + length < units.length && units[length] === units[index + length]) length += 1;
    lengths[index] = length;
    if (index + length > windowEnd) {
      windowStart = index;
      windowEnd = index + length;
    }
  }
  return lengths.subarray(offset);
}

function occurrences(source: string, search: string): number[] {
  const lengths = prefixMatchLengths(source, search);
  const starts: number[] = [];
  for (let index = 0; index < lengths.length; index += 1) {
    if (lengths[index] === search.length) starts.push(index);
  }
  return starts;
}

export function createDocumentSuggestionPatch(
  markdown: string,
  start: number,
  end: number,
  replacement: string,
): DocumentSuggestionPatch {
  return {
    original: markdown.slice(start, end),
    replacement,
    prefix: markdown.slice(Math.max(0, start - CONTEXT_LENGTH), start),
    suffix: markdown.slice(end, end + CONTEXT_LENGTH),
    start,
  };
}

export function locateDocumentSuggestion(
  markdown: string,
  input: DocumentSuggestionPatchInput,
): LocateDocumentSuggestionResult {
  const prefix = input.prefix ?? "";
  const suffix = input.suffix ?? "";
  const { original, replacement, start } = input;
  const found = (at: number): LocateDocumentSuggestionResult => ({
    ok: true,
    patch: createDocumentSuggestionPatch(markdown, at, at + original.length, replacement),
  });
  const contextMatches = (at: number) =>
    markdown.slice(Math.max(0, at - prefix.length), at) === prefix
    && markdown.slice(at + original.length, at + original.length + suffix.length) === suffix;

  if (
    start !== undefined
    && start <= markdown.length
    && markdown.startsWith(original, start)
    && contextMatches(start)
  ) {
    return found(start);
  }

  if (!original && !prefix && !suffix) {
    return markdown.trim() === "" ? found(0) : { ok: false, reason: "ambiguous" };
  }

  let candidates = original
    ? occurrences(markdown, original)
    : prefix
      ? occurrences(markdown, prefix).map((index) => index + prefix.length)
      : occurrences(markdown, suffix);
  if (!original && candidates.length === 0) {
    const shortPrefix = prefix.slice(-24);
    const shortSuffix = suffix.slice(0, 24);
    if (shortPrefix.trim().length >= 6) {
      candidates = occurrences(markdown, shortPrefix).map((index) => index + shortPrefix.length);
    }
    if (candidates.length === 0 && shortSuffix.trim().length >= 6) {
      candidates = occurrences(markdown, shortSuffix);
    }
  }
  if (candidates.length === 0) return { ok: false, reason: "missing" };

  const beforeLengths = prefixMatchLengths(markdown, prefix, true);
  const afterLengths = prefixMatchLengths(markdown, suffix);
  let best = { at: candidates[0]!, score: -1, distance: 0 };
  let tied = false;
  for (const at of candidates) {
    const score = (beforeLengths[markdown.length - at] ?? 0) + (afterLengths[at + original.length] ?? 0);
    const distance = start === undefined ? 0 : Math.abs(at - start);
    if (score > best.score || (score === best.score && distance < best.distance)) {
      best = { at, score, distance };
      tied = false;
    } else if (score === best.score && distance === best.distance) {
      tied = true;
    }
  }
  const supportingLength = Math.min(SUPPORTING_CONTEXT_LENGTH, Math.ceil((prefix.length + suffix.length) / 2));
  if (best.score < supportingLength) return { ok: false, reason: "missing" };
  return tied ? { ok: false, reason: "ambiguous" } : found(best.at);
}

export function applyDocumentSuggestion(
  markdown: string,
  input: DocumentSuggestionPatchInput,
): string | null {
  const located = locateDocumentSuggestion(markdown, input);
  if (!located.ok) return null;
  const { start, original, replacement } = located.patch;
  return `${markdown.slice(0, start)}${replacement}${markdown.slice(start + original.length)}`;
}

export function applyDocumentSuggestions(
  markdown: string,
  inputs: readonly DocumentSuggestionPatchInput[],
): { markdown: string; applied: { index: number; start: number }[] } {
  const located = inputs
    .map((input, index) => ({ index, result: locateDocumentSuggestion(markdown, input) }))
    .flatMap(({ index, result }) => (result.ok ? [{ index, patch: result.patch }] : []))
    .sort((left, right) => left.patch.start - right.patch.start || left.index - right.index);
  const applied: { index: number; start: number }[] = [];
  let output = "";
  let cursor = 0;
  for (const { index, patch } of located) {
    if (patch.start < cursor) continue;
    output += markdown.slice(cursor, patch.start) + patch.replacement;
    cursor = patch.start + patch.original.length;
    applied.push({ index, start: patch.start });
  }
  return { markdown: output + markdown.slice(cursor), applied };
}
