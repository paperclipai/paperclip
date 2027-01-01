import { and, eq } from "drizzle-orm";
import { documentRevisions, type Db } from "@paperclipai/db";
import { documentLiveRooms } from "./document-live-rooms.js";
import { buildLineDiffOps, reconstructDocumentRevisionBodiesInTx } from "./document-revision-delta.js";

interface LineChange {
  start: number;
  end: number;
  lines: string[];
}

export const MERGED_EDITS_NOTICE =
  "People changed this document after the revision that you sent as baseRevisionId. Your change was merged into their text. The returned document holds the merged text. Start from that text for your next change.";

function findChanges(base: string[], next: string[]): LineChange[] | null {
  let first = 0;
  while (first < base.length && first < next.length && base[first] === next[first]) first += 1;
  let last = 0;
  while (last < base.length - first && last < next.length - first && base.at(-1 - last) === next.at(-1 - last)) last += 1;
  const removed = base.slice(first, base.length - last);
  const added = next.slice(first, next.length - last);
  if (removed.length === 0 && added.length === 0) return [];
  if (removed.length === 0 || added.length === 0) return [{ start: first, end: first + removed.length, lines: added }];
  const steps = buildLineDiffOps(removed, added);
  if (!steps) return null;
  const changes: LineChange[] = [];
  let at = first;
  let open: LineChange | null = null;
  for (const step of steps) {
    if (typeof step === "number" && step > 0) {
      at += step;
      open = null;
      continue;
    }
    if (!open) {
      open = { start: at, end: at, lines: [] };
      changes.push(open);
    }
    if (typeof step === "number") {
      at -= step;
      open.end = at;
    } else {
      open.lines.push(...step);
    }
  }
  return changes;
}

const isSame = (left: LineChange, right: LineChange) =>
  left.start === right.start && left.end === right.end && left.lines.join("\n") === right.lines.join("\n");

const removesLines = (change: LineChange) => change.end - change.start > change.lines.length;

function collides(left: LineChange, right: LineChange): boolean {
  if (left.start > right.end || right.start > left.end) return false;
  if (removesLines(left) || removesLines(right)) return true;
  return (left.start < right.end && right.start < left.end)
    || (left.start === left.end && right.start < left.start && left.start < right.end)
    || (right.start === right.end && left.start < right.start && right.start < left.end);
}

export function mergeDocumentBodies(base: string, own: string, latest: string): string | null {
  const lines = base.split("\n");
  const ownChanges = findChanges(lines, own.split("\n"));
  const latestChanges = findChanges(lines, latest.split("\n"));
  if (!ownChanges || !latestChanges) return null;
  const added = ownChanges.filter((change) => !latestChanges.some((other) => isSame(change, other)));
  if (added.some((change) => latestChanges.some((other) => collides(change, other)))) return null;
  const merged: string[] = [];
  let at = 0;
  const ordered = [...latestChanges.map((change) => ({ ...change, order: 0 })), ...added.map((change) => ({ ...change, order: 1 }))]
    .sort((left, right) => left.start - right.start || left.end - right.end || left.order - right.order);
  for (const change of ordered) {
    merged.push(...lines.slice(at, change.start), ...change.lines);
    at = Math.max(at, change.end);
  }
  merged.push(...lines.slice(at));
  return merged.join("\n");
}

export async function mergeIntoOpenDocument(
  tx: Db,
  document: { companyId: string; id: string; title: string | null; body: string },
  own: { baseRevisionId: string; title: string | null; body: string },
): Promise<{ title: string | null; body: string } | null> {
  if (!documentLiveRooms.isOpen(document.companyId, document.id)) return null;
  const [base] = await tx.select().from(documentRevisions).where(and(
    eq(documentRevisions.id, own.baseRevisionId),
    eq(documentRevisions.documentId, document.id),
    eq(documentRevisions.companyId, document.companyId),
  ));
  if (!base) return null;
  const isRenamed = own.title !== base.title;
  if (isRenamed && document.title !== base.title && document.title !== own.title) return null;
  const baseBody = (await reconstructDocumentRevisionBodiesInTx(tx, document.id, [base])).get(base.id) ?? base.body;
  const body = mergeDocumentBodies(baseBody, own.body, document.body);
  return body === null ? null : { title: isRenamed ? own.title : document.title, body };
}
