import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import type { DocumentAnnotationThreadWithComments } from "@paperclipai/shared";
import type { DocumentSource } from "../markdown/document-source";
import { readPendingInput } from "../replace-document";
import { diffDocuments, mapThroughChanges } from "./diff-documents";
import { reviewPluginKey, type CommentAnchor, type ReviewUpdate, type SuggestionOverlay } from "./review-plugin";
import { resolveSuggestionChanges } from "./suggestion-changes";
import { locateQuote } from "./text-map";
import { threadKind } from "./types";

const REFRESH_DELAY_MS = 200;

export function dispatchReview(editor: Editor, update: ReviewUpdate) {
  if (editor.isDestroyed) return;
  readPendingInput(editor);
  editor.view.dispatch(editor.state.tr.setMeta(reviewPluginKey, update).setMeta("addToHistory", false));
}

export interface ReviewPlacement {
  missing: ReadonlySet<string>;
  positions: ReadonlyMap<string, number>;
}

const EMPTY_PLACEMENT: ReviewPlacement = { missing: new Set(), positions: new Map() };

function samePlacement(left: ReviewPlacement, right: ReviewPlacement): boolean {
  return left.missing.size === right.missing.size
    && left.positions.size === right.positions.size
    && [...left.missing].every((id) => right.missing.has(id))
    && [...left.positions].every(([id, position]) => right.positions.get(id) === position);
}

export function useReviewAnchors({
  editor,
  threads,
  isHidden,
  getSource,
  getBaseSource,
  ownSuggestionIds,
}: {
  editor: Editor | null;
  threads: readonly DocumentAnnotationThreadWithComments[];
  isHidden: boolean;
  getSource: () => DocumentSource;
  getBaseSource: () => DocumentSource | null;
  ownSuggestionIds: ReadonlySet<string>;
}): ReviewPlacement {
  const [placement, setPlacement] = useState<ReviewPlacement>(EMPTY_PLACEMENT);
  const inputs = useRef({ getSource, getBaseSource });
  inputs.current = { getSource, getBaseSource };
  const lastPositions = useRef<ReadonlyMap<string, number>>(new Map());

  useEffect(() => {
    if (!editor) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      timer = null;
      if (editor.isDestroyed) return;
      const { doc } = editor.state;
      const base = inputs.current.getBaseSource();
      const baseChanges = base ? diffDocuments(base.doc, doc) : null;
      const missing = new Set<string>();
      const positions = new Map<string, number>();
      const anchors: CommentAnchor[] = [];
      const overlays: SuggestionOverlay[] = [];
      for (const thread of threads) {
        if (thread.status !== "open") continue;
        const kind = threadKind(thread);
        if (kind === "comment") {
          const range = locateQuote(doc, {
            exact: thread.selectedText,
            prefix: thread.prefixText ?? "",
            suffix: thread.suffixText ?? "",
          });
          if (!range || thread.anchorState === "orphaned") {
            missing.add(thread.id);
            positions.set(thread.id, Math.min(lastPositions.current.get(thread.id) ?? 0, doc.content.size));
            continue;
          }
          anchors.push({ threadId: thread.id, ...range });
          positions.set(thread.id, range.from);
        } else if (kind === "document") {
          positions.set(thread.id, 0);
        } else if (kind === "suggestion" && thread.suggestion) {
          const changes = base
            ? resolveSuggestionChanges(base.doc, base, thread.suggestion)
            : resolveSuggestionChanges(doc, inputs.current.getSource(), thread.suggestion);
          if (!changes) {
            missing.add(thread.id);
            continue;
          }
          const clamp = (position: number) => Math.max(0, Math.min(doc.content.size, position));
          const placed = baseChanges
            ? changes.map((change) => {
              const from = clamp(mapThroughChanges(baseChanges, change.from));
              return { ...change, from, to: Math.max(from, clamp(mapThroughChanges(baseChanges, change.to))) };
            })
            : changes;
          if (placed[0]) positions.set(thread.id, placed[0].from);
          if (!ownSuggestionIds.has(thread.id)) overlays.push({ threadId: thread.id, changes: placed });
        }
      }
      dispatchReview(editor, isHidden ? { anchors: [], overlays: [] } : { anchors, overlays });
      const next = { missing, positions };
      lastPositions.current = positions;
      setPlacement((current) => (samePlacement(current, next) ? current : next));
    };
    const schedule = ({ transaction }: { transaction: { docChanged: boolean } }) => {
      if (!transaction.docChanged) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(refresh, REFRESH_DELAY_MS);
    };
    refresh();
    editor.on("transaction", schedule);
    return () => {
      editor.off("transaction", schedule);
      if (timer) clearTimeout(timer);
    };
  }, [editor, isHidden, ownSuggestionIds, threads]);

  return placement;
}
