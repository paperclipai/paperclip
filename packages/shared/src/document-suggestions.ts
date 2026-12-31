import type { DocumentSuggestionPatch, DocumentSuggestionPatchInput } from "./types/document-annotation.js";

const CONTEXT_LENGTH = 64;

export type LocateDocumentSuggestionResult =
  | { ok: true; patch: DocumentSuggestionPatch }
  | { ok: false; reason: "missing" | "ambiguous" };

function sharedSuffixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let length = 0;
  while (length < limit && left[left.length - 1 - length] === right[right.length - 1 - length]) length += 1;
  return length;
}

function sharedPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let length = 0;
  while (length < limit && left[length] === right[length]) length += 1;
  return length;
}

function occurrences(source: string, search: string): number[] {
  const starts: number[] = [];
  let index = source.indexOf(search);
  while (index !== -1) {
    starts.push(index);
    index = source.indexOf(search, index + 1);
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

  const candidates = original
    ? occurrences(markdown, original)
    : prefix
      ? occurrences(markdown, prefix).map((index) => index + prefix.length)
      : occurrences(markdown, suffix);
  if (!original && candidates.length === 0) {
    const shortPrefix = prefix.slice(-24);
    const shortSuffix = suffix.slice(0, 24);
    if (shortPrefix.trim().length >= 6) {
      candidates.push(...occurrences(markdown, shortPrefix).map((index) => index + shortPrefix.length));
    }
    if (candidates.length === 0 && shortSuffix.trim().length >= 6) {
      candidates.push(...occurrences(markdown, shortSuffix));
    }
  }
  if (candidates.length === 0) return { ok: false, reason: "missing" };
  if (candidates.length === 1) return found(candidates[0]!);

  const scored = candidates
    .map((at) => ({
      at,
      score:
        sharedSuffixLength(prefix, markdown.slice(0, at))
        + sharedPrefixLength(suffix, markdown.slice(at + original.length)),
      distance: start === undefined ? 0 : Math.abs(at - start),
    }))
    .sort((left, right) => right.score - left.score || left.distance - right.distance);
  const [best, second] = scored;
  if (best && second && best.score === second.score && best.distance === second.distance) {
    return { ok: false, reason: "ambiguous" };
  }
  return found(best!.at);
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
): { markdown: string; appliedIndexes: number[] } {
  const located = inputs
    .map((input, index) => ({ index, result: locateDocumentSuggestion(markdown, input) }))
    .flatMap(({ index, result }) => (result.ok ? [{ index, patch: result.patch }] : []))
    .sort((left, right) => left.patch.start - right.patch.start || left.index - right.index);
  const appliedIndexes: number[] = [];
  let output = "";
  let cursor = 0;
  for (const { index, patch } of located) {
    if (patch.start < cursor) continue;
    output += markdown.slice(cursor, patch.start) + patch.replacement;
    cursor = patch.start + patch.original.length;
    appliedIndexes.push(index);
  }
  return { markdown: output + markdown.slice(cursor), appliedIndexes };
}
