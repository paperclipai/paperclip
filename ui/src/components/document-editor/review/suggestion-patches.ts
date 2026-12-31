import {
  applyDocumentSuggestions,
  createDocumentSuggestionPatch,
  locateDocumentSuggestion,
  type DocumentSuggestionPatch,
} from "@paperclipai/shared";
import { diffIndices, mergeDiff3 } from "node-diff3";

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

const MAX_WORD_TOKENS = 4_000;

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function splitWords(text: string): string[] {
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

export function mergeRemoteMarkdown(base: string, local: string, remote: string): string | null {
  if (local === base) return remote;
  if (remote === base || remote === local) return local;
  const { conflict, result } = mergeDiff3(splitLines(local), splitLines(base), splitLines(remote), {
    excludeFalseConflicts: true,
  });
  return conflict ? null : result.join("");
}
