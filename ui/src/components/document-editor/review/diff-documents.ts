import { ChangeSet, simplifyChanges, type Change, type TokenEncoder } from "@tiptap/pm/changeset";
import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { StepMap } from "@tiptap/pm/transform";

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

function pairRun(run: AlignedRun): AlignedRun[] {
  const rows = run.a1 - run.a0;
  const columns = run.b1 - run.b0;
  if (rows !== columns || rows === 0) return [run];
  return Array.from({ length: rows }, (_, index) => ({
    a0: run.a0 + index,
    a1: run.a0 + index + 1,
    b0: run.b0 + index,
    b1: run.b0 + index + 1,
  }));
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

function diffRun(before: readonly ProseMirrorNode[], after: readonly ProseMirrorNode[], doc: ProseMirrorNode): readonly Change[] {
  const docA = doc.type.create(null, before);
  const docB = doc.type.create(null, after);
  const map = new StepMap([0, docA.content.size, docB.content.size]);
  const changes = ChangeSet.create(docA, undefined, encoder).addSteps(docB, [map], null).changes;
  return simplifyChanges(changes, docB);
}

export function diffDocuments(before: ProseMirrorNode, after: ProseMirrorNode): DocumentChange[] {
  if (before === after) return [];
  const a = childrenOf(before);
  const b = childrenOf(after);
  const changes: DocumentChange[] = [];
  for (const run of changedRuns(a.nodes, b.nodes).flatMap(pairRun)) {
    const offsetA = a.offsets[run.a0]!;
    const offsetB = b.offsets[run.b0]!;
    if (run.a0 === run.a1 || run.b0 === run.b1) {
      changes.push({ fromA: offsetA, toA: a.offsets[run.a1]!, fromB: offsetB, toB: b.offsets[run.b1]! });
      continue;
    }
    for (const change of diffRun(a.nodes.slice(run.a0, run.a1), b.nodes.slice(run.b0, run.b1), before)) {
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
