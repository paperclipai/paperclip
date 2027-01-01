import { Extension } from "@tiptap/core";
import { DOMSerializer, type Node as ProseMirrorNode, type Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { diffDocuments, type DocumentChange } from "./diff-documents";
import { isFormatChange, type SuggestionChange } from "./suggestion-changes";
import type { TextRange } from "./text-map";

export interface CommentAnchor extends TextRange {
  threadId: string;
  isReaction?: boolean;
}

export interface SuggestionOverlay {
  threadId: string;
  changes: SuggestionChange[];
}

export interface ReviewState {
  suggestionBase: ProseMirrorNode | null;
  ownChanges: DocumentChange[];
  anchors: CommentAnchor[];
  overlays: SuggestionOverlay[];
  focusedThreadId: string | null;
  pendingRange: TextRange | null;
  decorations: DecorationSet;
}

export type ReviewUpdate = Partial<
  Pick<ReviewState, "suggestionBase" | "anchors" | "overlays" | "focusedThreadId" | "pendingRange">
>;

export const reviewPluginKey = new PluginKey<ReviewState>("documentReview");

function serializeSlice(slice: Slice, className: string, threadId: string | null): HTMLElement {
  const { firstChild, childCount } = slice.content;
  const isInline = !firstChild || firstChild.isInline || (childCount === 1 && firstChild.isTextblock && slice.openStart > 0);
  const element = document.createElement(isInline ? "span" : "div");
  element.className = className;
  element.contentEditable = "false";
  if (threadId) element.dataset.threadId = threadId;
  if (!firstChild) return element;
  const serializer = DOMSerializer.fromSchema(firstChild.type.schema);
  element.append(serializer.serializeFragment(isInline && !firstChild.isInline ? firstChild.content : slice.content));
  return element;
}

function rangeDecorations(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  attributes: Record<string, string>,
): Decoration[] {
  const decorations = [Decoration.inline(from, to, attributes)];
  doc.nodesBetween(from, to, (node, position) => {
    if (!node.isBlock || position < from || position + node.nodeSize > to) return true;
    if (!node.isLeaf && node.textContent) return true;
    decorations.push(Decoration.node(position, position + node.nodeSize, attributes));
    return false;
  });
  return decorations;
}

function ownChangeDecorations(base: ProseMirrorNode, doc: ProseMirrorNode, changes: DocumentChange[]): Decoration[] {
  return changes.flatMap((change) => {
    if (isFormatChange(base, doc, change)) {
      return rangeDecorations(doc, change.fromB, change.toB, { class: "document-suggestion-format" });
    }
    const decorations: Decoration[] = [];
    if (change.toB > change.fromB) {
      decorations.push(...rangeDecorations(doc, change.fromB, change.toB, { class: "document-suggestion-inserted" }));
    }
    if (change.toA > change.fromA) {
      const slice = base.slice(change.fromA, change.toA);
      if (slice.content.textBetween(0, slice.content.size, "\n", "\ufffc")) {
        decorations.push(
          Decoration.widget(change.toB, () => serializeSlice(slice, "document-suggestion-deleted", null), {
            side: 1,
            ignoreSelection: true,
            key: `own-deleted-${change.fromA}-${change.toA}`,
          }),
        );
      }
    }
    return decorations;
  });
}

function overlayDecorations(doc: ProseMirrorNode, overlay: SuggestionOverlay, isFocused: boolean): Decoration[] {
  const attributes = (className: string) => ({
    class: isFocused ? `${className} is-focused` : className,
    "data-thread-id": overlay.threadId,
  });
  return overlay.changes.flatMap((change) => {
    if (change.isFormatOnly) {
      return rangeDecorations(doc, change.from, change.to, attributes("document-suggestion-format"));
    }
    const decorations: Decoration[] = [];
    if (change.to > change.from) {
      decorations.push(...rangeDecorations(doc, change.from, change.to, attributes("document-suggestion-deleted")));
    }
    if (change.inserted) {
      const { inserted } = change;
      const className = `document-suggestion-inserted${isFocused ? " is-focused" : ""}`;
      decorations.push(
        Decoration.widget(change.to, () => serializeSlice(inserted, className, overlay.threadId), {
          side: -1,
          ignoreSelection: true,
          key: `overlay-${overlay.threadId}-${change.to}-${isFocused}-${inserted.content.textBetween(0, inserted.content.size)}`,
        }),
      );
    }
    return decorations;
  });
}

function buildDecorations(doc: ProseMirrorNode, state: Omit<ReviewState, "decorations">): DecorationSet {
  const decorations: Decoration[] = [];
  for (const anchor of state.anchors) {
    const isFocused = anchor.threadId === state.focusedThreadId;
    decorations.push(
      Decoration.inline(anchor.from, anchor.to, {
        class: `document-comment-anchor${isFocused ? " is-focused" : ""}`,
        "data-thread-id": anchor.threadId,
      }, { inclusiveEnd: false }),
    );
  }
  if (state.pendingRange && state.pendingRange.to > state.pendingRange.from) {
    decorations.push(
      Decoration.inline(state.pendingRange.from, state.pendingRange.to, { class: "document-comment-anchor is-focused" }),
    );
  }
  for (const overlay of state.overlays) {
    decorations.push(...overlayDecorations(doc, overlay, overlay.threadId === state.focusedThreadId));
  }
  if (state.suggestionBase) decorations.push(...ownChangeDecorations(state.suggestionBase, doc, state.ownChanges));
  return DecorationSet.create(doc, decorations);
}

function mapRange<T extends TextRange>(range: T, transaction: Transaction): T {
  return {
    ...range,
    from: transaction.mapping.map(range.from, 1),
    to: transaction.mapping.map(range.to, -1),
  };
}

function applyReview(transaction: Transaction, previous: ReviewState): ReviewState {
  const update = transaction.getMeta(reviewPluginKey) as ReviewUpdate | undefined;
  if (!update && !transaction.docChanged) return previous;
  const mapped = transaction.docChanged
    ? {
      ...previous,
      anchors: previous.anchors.map((anchor) => mapRange(anchor, transaction)).filter(({ from, to }) => to > from),
      overlays: previous.overlays.map((overlay) => ({
        ...overlay,
        changes: overlay.changes.map((change) => {
          const from = transaction.mapping.map(change.from, 1);
          return { ...change, from, to: Math.max(from, transaction.mapping.map(change.to, -1)) };
        }),
      })),
      pendingRange: previous.pendingRange ? mapRange(previous.pendingRange, transaction) : null,
    }
    : previous;
  const next = { ...mapped, ...update };
  next.ownChanges = next.suggestionBase ? diffDocuments(next.suggestionBase, transaction.doc) : [];
  next.decorations = buildDecorations(transaction.doc, next);
  return next;
}

export const DocumentReview = Extension.create({
  name: "documentReview",
  addProseMirrorPlugins() {
    return [
      new Plugin<ReviewState>({
        key: reviewPluginKey,
        state: {
          init: () => ({
            suggestionBase: null,
            ownChanges: [],
            anchors: [],
            overlays: [],
            focusedThreadId: null,
            pendingRange: null,
            decorations: DecorationSet.empty,
          }),
          apply: applyReview,
        },
        props: {
          decorations: (state) => reviewPluginKey.getState(state)?.decorations,
        },
      }),
    ];
  },
});

export function reviewState(state: EditorState): ReviewState {
  return reviewPluginKey.getState(state)!;
}
