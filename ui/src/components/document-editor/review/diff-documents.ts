import { ChangeSet, simplifyChanges, type Change, type TokenEncoder } from "@tiptap/pm/changeset";
import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { StepMap } from "@tiptap/pm/transform";
import { diffIndices } from "node-diff3";
import { MAX_WORD_TOKENS, splitWords } from "./suggestion-patches";

export interface DocumentChange {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

const markKeys = new WeakMap<readonly Mark[], string>();

function markKey(marks: readonly Mark[]): string {
  if (marks.length === 0) return "";
  const known = markKeys.get(marks);
  if (known !== undefined) return known;
  const key = marks.map((mark) => `${mark.type.name}${JSON.stringify(mark.attrs)}`).join();
  markKeys.set(marks, key);
  return key;
}

const HIDDEN_ATTRIBUTES = new Set(["marker", "spread", "page"]);

function nodeKey(node: ProseMirrorNode): string {
  const attrs = Object.entries(node.attrs).filter(([name, value]) => value !== null && !HIDDEN_ATTRIBUTES.has(name));
  return `${node.type.name}${attrs.length > 0 ? JSON.stringify(attrs) : ""}${markKey(node.marks)}`;
}

const encoder: TokenEncoder<string | number> = {
  encodeCharacter: (char, marks) => (marks.length === 0 ? char : `${char}:${markKey(marks)}`),
  encodeNodeStart: nodeKey,
  encodeNodeEnd: () => -1,
  compareTokens: (left, right) => left === right,
};

const MAX_ALIGNED_CELLS = 250_000;

type AlignedRun = { a0: number; a1: number; b0: number; b1: number };

function changedRuns(a: readonly ProseMirrorNode[], b: readonly ProseMirrorNode[]): AlignedRun[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start]!.eq(b[start]!)) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1]!.eq(b[endB - 1]!)) {
    endA -= 1;
    endB -= 1;
  }
  if (start === endA && start === endB) return [];
  const rows = endA - start;
  const columns = endB - start;
  if (rows === 0 || columns === 0 || rows * columns > MAX_ALIGNED_CELLS) {
    return [{ a0: start, a1: endA, b0: start, b1: endB }];
  }
  const lengths = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1));
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = columns - 1; column >= 0; column -= 1) {
      lengths[row]![column] = a[start + row]!.eq(b[start + column]!)
        ? lengths[row + 1]![column + 1]! + 1
        : Math.max(lengths[row + 1]![column]!, lengths[row]![column + 1]!);
    }
  }
  const runs: AlignedRun[] = [];
  let row = 0;
  let column = 0;
  let open: AlignedRun | null = null;
  while (row < rows || column < columns) {
    if (row < rows && column < columns && a[start + row]!.eq(b[start + column]!)) {
      if (open) runs.push(open);
      open = null;
      row += 1;
      column += 1;
      continue;
    }
    open ??= { a0: start + row, a1: start + row, b0: start + column, b1: start + column };
    if (column >= columns || (row < rows && lengths[row + 1]![column]! >= lengths[row]![column + 1]!)) {
      row += 1;
      open.a1 = start + row;
    } else {
      column += 1;
      open.b1 = start + column;
    }
  }
  if (open) runs.push(open);
  return runs;
}

const MIN_SHARED_TEXT = 0.3;

function sharedText(a: ProseMirrorNode, b: ProseMirrorNode): number {
  if (a.type !== b.type) return 0;
  const [left, right] = [a.textContent, b.textContent];
  const shorter = Math.min(left.length, right.length);
  if (shorter === 0) return left.length === right.length ? 1 : 0;
  let start = 0;
  while (start < shorter && left[start] === right[start]) start += 1;
  let end = 0;
  while (end < shorter - start && left.at(-1 - end) === right.at(-1 - end)) end += 1;
  return (start + end) / shorter;
}

function pairRun(run: AlignedRun, a: readonly ProseMirrorNode[], b: readonly ProseMirrorNode[]): AlignedRun[] {
  const paired: AlignedRun[] = [];
  let { a0, b0 } = run;
  if (run.a1 - a0 === run.b1 - b0) {
    for (; a0 < run.a1; a0 += 1, b0 += 1) paired.push({ a0, a1: a0 + 1, b0, b1: b0 + 1 });
    return paired;
  }
  for (let row = a0; row < run.a1 && (run.a1 - run.a0) * (run.b1 - run.b0) <= MAX_ALIGNED_CELLS; row += 1) {
    let best = -1;
    let bestShare = MIN_SHARED_TEXT;
    for (let column = b0; column < run.b1; column += 1) {
      const share = sharedText(a[row]!, b[column]!);
      if (share <= bestShare) continue;
      best = column;
      bestShare = share;
    }
    if (best < 0) continue;
    if (row > a0 || best > b0) paired.push({ a0, a1: row, b0, b1: best });
    paired.push({ a0: row, a1: row + 1, b0: best, b1: best + 1 });
    a0 = row + 1;
    b0 = best + 1;
  }
  if (a0 < run.a1 || b0 < run.b1) paired.push({ a0, a1: run.a1, b0, b1: run.b1 });
  return paired;
}

export interface ChangedBlocks {
  before: readonly ProseMirrorNode[];
  after: readonly ProseMirrorNode[];
  from: number;
  to: number;
}

export function changedBlocks(before: ProseMirrorNode, after: ProseMirrorNode): ChangedBlocks[] {
  const a = childrenOf(before);
  const b = childrenOf(after);
  return changedRuns(a.nodes, b.nodes).flatMap((run) => pairRun(run, a.nodes, b.nodes)).map((run) => ({
    before: a.nodes.slice(run.a0, run.a1),
    after: b.nodes.slice(run.b0, run.b1),
    from: a.offsets[run.a0]!,
    to: a.offsets[run.a1]!,
  }));
}

export function withUnchangedBlocks(doc: ProseMirrorNode, parsed: ProseMirrorNode, next: ProseMirrorNode): ProseMirrorNode {
  if (doc.childCount !== parsed.childCount) return next;
  const [shown, before, after] = [doc, parsed, next].map((node) => childrenOf(node).nodes) as [ProseMirrorNode[], ProseMirrorNode[], ProseMirrorNode[]];
  const blocks: ProseMirrorNode[] = [];
  let index = 0;
  for (const run of changedRuns(before, after)) {
    blocks.push(...shown.slice(index, run.a0), ...after.slice(run.b0, run.b1));
    index = run.a1;
  }
  blocks.push(...shown.slice(index));
  return next.type.create(next.attrs, blocks);
}

function childrenOf(node: ProseMirrorNode): { nodes: ProseMirrorNode[]; offsets: number[] } {
  const nodes: ProseMirrorNode[] = [];
  const offsets: number[] = [];
  let offset = 0;
  node.forEach((child) => {
    nodes.push(child);
    offsets.push(offset);
    offset += child.nodeSize;
  });
  offsets.push(offset);
  return { nodes, offsets };
}

export function diffBlocks(before: readonly ProseMirrorNode[], after: readonly ProseMirrorNode[], doc: ProseMirrorNode): readonly Change[] {
  const docA = doc.type.create(null, before);
  const docB = doc.type.create(null, after);
  const map = new StepMap([0, docA.content.size, docB.content.size]);
  return ChangeSet.create(docA, undefined, encoder).addSteps(docB, [map], null).changes;
}

interface InlineToken {
  key: string;
  marks: string | null;
  text: string;
  size: number;
}

function inlineTokens(node: ProseMirrorNode): InlineToken[] {
  return node.children.flatMap((child): InlineToken | InlineToken[] => {
    if (!child.isText) return { key: JSON.stringify(child.toJSON()), marks: null, text: "", size: child.nodeSize } satisfies InlineToken;
    const marks = markKey(child.marks);
    return splitWords(child.text!).map((text) => ({ key: `${marks}\n${text}`, marks, text, size: text.length }));
  });
}

const sizeOf = (tokens: readonly InlineToken[]) => tokens.reduce((size, token) => size + token.size, 0);

export function diffWords(before: ProseMirrorNode, after: ProseMirrorNode): readonly DocumentChange[] {
  const [a, b] = [inlineTokens(before), inlineTokens(after)];
  if (a.length + b.length > MAX_WORD_TOKENS) return diffBlocks(before.children, after.children, before);
  return diffIndices(a.map(({ key }) => key), b.map(({ key }) => key)).map(({ buffer1, buffer2 }) => {
    const [removed, added] = [a.slice(buffer1[0], buffer1[0] + buffer1[1]), b.slice(buffer2[0], buffer2[0] + buffer2[1])];
    const fromA = sizeOf(a.slice(0, buffer1[0]));
    const fromB = sizeOf(b.slice(0, buffer2[0]));
    const [old, next] = [removed, added].map((tokens) => tokens.map(({ text }) => text).join("")) as [string, string];
    const [first] = removed;
    const isPlain = first !== undefined && first.marks !== null && [...removed, ...added].every(({ marks }) => marks === first.marks);
    const limit = isPlain ? Math.min(old.length, next.length) : 0;
    let start = 0;
    while (start < limit && old[start] === next[start]) start += 1;
    let end = 0;
    while (end < limit - start && old.at(-1 - end) === next.at(-1 - end)) end += 1;
    return { fromA: fromA + start, toA: fromA + sizeOf(removed) - end, fromB: fromB + start, toB: fromB + sizeOf(added) - end };
  });
}

export function diffDocuments(before: ProseMirrorNode, after: ProseMirrorNode): DocumentChange[] {
  if (before === after) return [];
  const a = childrenOf(before);
  const b = childrenOf(after);
  const changes: DocumentChange[] = [];
  for (const run of changedRuns(a.nodes, b.nodes).flatMap((run) => pairRun(run, a.nodes, b.nodes))) {
    const offsetA = a.offsets[run.a0]!;
    const offsetB = b.offsets[run.b0]!;
    if (run.a0 === run.a1 || run.b0 === run.b1) {
      changes.push({ fromA: offsetA, toA: a.offsets[run.a1]!, fromB: offsetB, toB: b.offsets[run.b1]! });
      continue;
    }
    const [blocksA, blocksB] = [a.nodes.slice(run.a0, run.a1), b.nodes.slice(run.b0, run.b1)];
    for (const change of simplifyChanges(diffBlocks(blocksA, blocksB, before), before.type.create(null, blocksB))) {
      changes.push({
        fromA: offsetA + change.fromA,
        toA: offsetA + change.toA,
        fromB: offsetB + change.fromB,
        toB: offsetB + change.toB,
      });
    }
  }
  return changes;
}

export function mapThroughChanges(changes: readonly DocumentChange[], position: number): number {
  let shift = 0;
  for (const change of changes) {
    if (position <= change.fromA) break;
    if (position < change.toA) return change.toB;
    shift = change.toB - change.toA;
  }
  return position + shift;
}
