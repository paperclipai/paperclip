import { locateDocumentSuggestion, type DocumentSuggestionPatch } from "@paperclipai/shared";
import type { Node as ProseMirrorNode, Slice } from "@tiptap/pm/model";
import type { DocumentSource } from "../markdown/document-source";
import { parseMarkdownBlocks } from "../markdown/parse-markdown";
import { diffDocuments } from "./diff-documents";

export interface SuggestionChange {
  from: number;
  to: number;
  inserted: Slice | null;
  isFormatOnly: boolean;
}

export function isFormatChange(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
  change: { fromA: number; toA: number; fromB: number; toB: number },
): boolean {
  const text = before.textBetween(change.fromA, change.toA, "\n", "\ufffc");
  return Boolean(text) && text === after.textBetween(change.fromB, change.toB, "\n", "\ufffc");
}

export function resolveSuggestionChanges(
  doc: ProseMirrorNode,
  source: DocumentSource,
  patch: DocumentSuggestionPatch,
): SuggestionChange[] | null {
  const { markdown, blocks } = source.serializeWithBlocks(doc);
  const located = locateDocumentSuggestion(markdown, patch);
  if (!located.ok) return null;
  const start = located.patch.start;
  const end = start + located.patch.original.length;
  const { schema } = doc.type;
  if (blocks.length === 0) {
    const inserted = parseMarkdownBlocks(schema, located.patch.replacement).blocks.map(({ node }) => node);
    if (inserted.length === 0) return [];
    const target = doc.type.create(null, inserted);
    return [{ from: 0, to: 0, inserted: target.slice(0, target.content.size), isFormatOnly: false }];
  }
  let first = 0;
  while (first + 1 < blocks.length && blocks[first + 1]!.start <= start) first += 1;
  let last = blocks.length - 1;
  while (last > first && blocks[last - 1]!.end >= end) last -= 1;
  const regionStart = Math.min(start, blocks[first]!.start);
  const regionEnd = Math.max(end, blocks[last]!.end);
  const patched = markdown.slice(regionStart, start) + located.patch.replacement + markdown.slice(end, regionEnd);
  const before: ProseMirrorNode[] = [];
  let offset = 0;
  doc.forEach((node, position, index) => {
    if (index === blocks[first]!.index) offset = position;
    if (index >= blocks[first]!.index && index <= blocks[last]!.index) before.push(node);
  });
  const docA = doc.type.create(null, before);
  const docB = doc.type.create(
    null,
    parseMarkdownBlocks(schema, patched).blocks.map(({ node }) => node),
  );
  return diffDocuments(docA, docB)
    .filter((change) => change.toA > change.fromA || change.toB > change.fromB)
    .map((change) => ({
      from: offset + change.fromA,
      to: offset + change.toA,
      inserted: change.toB > change.fromB ? docB.slice(change.fromB, change.toB) : null,
      isFormatOnly: isFormatChange(docA, docB, change),
    }));
}
