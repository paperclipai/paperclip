import {
  applyDocumentSuggestions,
  createDocumentSuggestionPatch,
  locateDocumentSuggestion,
  type DocumentSuggestionPatch,
} from "@paperclipai/shared";
import { diff3Merge, diffIndices } from "node-diff3";

export interface OwnSuggestion {
  id: string;
  patch: DocumentSuggestionPatch;
}

export interface SuggestionSyncPlan {
  create: DocumentSuggestionPatch[];
  update: { id: string; patch: DocumentSuggestionPatch }[];
  withdraw: string[];
}

interface TextHunk {
  start: number;
  end: number;
  replacement: string;
}

export const MAX_WORD_TOKENS = 4_000;
const MAX_SHORT_TEXT_WORDS = 2;
const MIN_KEPT_WORDS = 0.4;

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function splitWords(text: string): string[] {
  return text.match(/[\p{L}\p{N}_]+|\n+|[^\S\n]+|[^\p{L}\p{N}_\s]/gu) ?? [];
}

function offsetsOf(tokens: readonly string[]): number[] {
  const offsets = [0];
  for (const token of tokens) offsets.push(offsets.at(-1)! + token.length);
  return offsets;
}

function tokenHunks(before: string, after: string, split: (text: string) => string[]): TextHunk[] {
  const a = split(before);
  const b = split(after);
  const offsets = offsetsOf(a);
  return diffIndices(a, b).map(({ buffer1, buffer2Content }) => ({
    start: offsets[buffer1[0]]!,
    end: offsets[buffer1[0] + buffer1[1]]!,
    replacement: buffer2Content.join(""),
  }));
}

function mergeNearbyHunks(before: string, hunks: readonly TextHunk[]): TextHunk[] {
  const merged: TextHunk[] = [];
  for (const hunk of hunks) {
    const previous = merged.at(-1);
    const gap = previous ? before.slice(previous.end, hunk.start) : "";
    if (previous && !gap.includes("\n") && gap.length <= 24 && !/[\p{L}\p{N}]\s+[\p{L}\p{N}]+\s+[\p{L}\p{N}]/u.test(gap)) {
      previous.replacement += gap + hunk.replacement;
      previous.end = hunk.end;
    } else {
      merged.push({ ...hunk });
    }
  }
  return merged;
}

export function diffMarkdown(before: string, after: string): DocumentSuggestionPatch[] {
  if (before === after) return [];
  const hunks = tokenHunks(before, after, splitLines).flatMap((line) => {
    const original = before.slice(line.start, line.end);
    const isRewrite = !original.trim() || !line.replacement.trim();
    if (isRewrite || splitWords(original).length + splitWords(line.replacement).length > MAX_WORD_TOKENS) return [line];
    return tokenHunks(original, line.replacement, splitWords).map((word) => ({
      start: line.start + word.start,
      end: line.start + word.end,
      replacement: word.replacement,
    }));
  });
  return mergeNearbyHunks(before, hunks).map(({ start, end, replacement }) =>
    createDocumentSuggestionPatch(before, start, end, replacement),
  );
}

export function withSuggestions(markdown: string, suggestions: readonly OwnSuggestion[]): string {
  return applyDocumentSuggestions(markdown, suggestions.map(({ patch }) => patch)).markdown;
}

export function planSuggestionSync(
  before: string,
  after: string,
  existing: readonly OwnSuggestion[],
): SuggestionSyncPlan {
  const wanted = diffMarkdown(before, after);
  const placed = existing.map(({ id, patch }) => {
    const located = locateDocumentSuggestion(before, patch);
    return { id, patch: located.ok ? located.patch : null };
  });
  const free = new Map(placed.map((entry) => [entry.id, entry.patch]));
  const plan: SuggestionSyncPlan = { create: [], update: [], withdraw: [] };
  for (const patch of wanted) {
    const match = [...free].find(([, candidate]) =>
      candidate !== null
      && candidate.start <= patch.start + patch.original.length
      && patch.start <= candidate.start + candidate.original.length,
    );
    if (!match) {
      plan.create.push(patch);
      continue;
    }
    const [id, candidate] = match;
    free.delete(id);
    if (
      candidate!.start !== patch.start
      || candidate!.original !== patch.original
      || candidate!.replacement !== patch.replacement
    ) {
      plan.update.push({ id, patch });
    }
  }
  plan.withdraw.push(...[...free].filter(([, patch]) => patch !== null).map(([id]) => id));
  return plan;
}

type Join = (first: string, second: string) => string | null;

function joinBoth(first: string, second: string): string {
  if (/\n$/.test(second) && !/\n$/.test(first)) return `${first}\n${second}`;
  return /[\p{L}\p{N}]$/u.test(first) && /^[\p{L}\p{N}]/u.test(second) ? `${first} ${second}` : first + second;
}

export function keepLonger(first: string, second: string): string | null {
  if (first.startsWith(second)) return first;
  return second.startsWith(first) ? second : null;
}

function isRewritten(before: string, after: string): boolean {
  const isWord = (token: string) => /[\p{L}\p{N}]/u.test(token);
  const tokens = splitWords(before);
  const words = tokens.filter(isWord).length;
  if (words <= MAX_SHORT_TEXT_WORDS) return false;
  const removed = diffIndices(tokens, splitWords(after))
    .reduce((count, { buffer1Content }) => count + buffer1Content.filter(isWord).length, 0);
  return (words - removed) / words < MIN_KEPT_WORDS;
}

function isWithin(part: string, whole: string): boolean {
  const [words, all] = [part, whole].map((text) => splitWords(text).filter((token) => token.trim())) as [string[], string[]];
  if (words.length === 0) return part === "" || whole.includes(part);
  return all.some((_, start) => words.every((word, index) => all[start + index] === word));
}

function mergeWords(base: string, local: string, remote: string, join: Join | null): string | null {
  const merged = diff3Merge(splitWords(local), splitWords(base), splitWords(remote), { excludeFalseConflicts: true })
    .map(({ ok, conflict }) => {
      if (!conflict) return ok!.join("");
      const mine = conflict.a.join("");
      const theirs = conflict.b.join("");
      if (isWithin(mine, theirs)) return theirs;
      return isWithin(theirs, mine) ? mine : join?.(theirs, mine) ?? null;
    });
  return merged.includes(null) ? null : merged.join("");
}

export function mergeRemoteMarkdown(base: string, local: string, remote: string, join: Join | null = joinBoth): string | null {
  if (local === base) return remote;
  if (remote === base || remote === local) return local;
  const merged: string[] = [];
  for (const { ok, conflict } of diff3Merge(splitLines(local), splitLines(base), splitLines(remote), { excludeFalseConflicts: true })) {
    if (!conflict) {
      merged.push(...ok!);
      continue;
    }
    const [mine, original, theirs] = [conflict.a.join(""), conflict.o.join(""), conflict.b.join("")];
    if ([mine, original, theirs].some((text) => splitWords(text).length > MAX_WORD_TOKENS)) return null;
    if (isRewritten(original, mine) || isRewritten(original, theirs)) return null;
    const words = mergeWords(original, mine, theirs, join);
    if (words === null) return null;
    merged.push(words);
  }
  return merged.join("");
}
