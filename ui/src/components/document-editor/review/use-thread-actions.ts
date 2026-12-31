import { useCallback, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { applyDocumentSuggestions, type DocumentAnnotationComment, type DocumentAnnotationThreadWithComments } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import type { DocumentSource } from "../markdown/document-source";
import { diffDocuments, mapThroughChanges } from "./diff-documents";
import { reviewState } from "./review-plugin";
import { createSelectorForRange, type TextRange } from "./text-map";
import type { DocumentReviewController } from "./types";
import { dispatchReview } from "./use-review-anchors";

const MAX_CREATE_ATTEMPTS = 4;

export interface ThreadDraft {
  body: string;
  agentId: string | null;
}

function rangeInBase(editor: Editor, base: DocumentSource, range: TextRange): TextRange {
  const inverse = diffDocuments(base.doc, editor.state.doc).map(({ fromA, toA, fromB, toB }) => ({
    fromA: fromB,
    toA: toB,
    fromB: fromA,
    toB: toA,
  }));
  return { from: mapThroughChanges(inverse, range.from), to: mapThroughChanges(inverse, range.to) };
}

export function useThreadActions({
  editor,
  review,
  getValue,
  getMarkdown,
  getBase,
  flush,
  onFocusThread,
}: {
  editor: Editor | null;
  review: DocumentReviewController | undefined;
  getValue: () => string;
  getMarkdown: () => string;
  getBase: () => DocumentSource | null;
  flush: () => Promise<boolean>;
  onFocusThread: (threadId: string | null) => void;
}) {
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const latest = useRef({ review, getValue, getMarkdown, getBase, flush, onFocusThread });
  latest.current = { review, getValue, getMarkdown, getBase, flush, onFocusThread };

  const actions = useMemo(() => {
    const requireSaved = async () => {
      if (!(await latest.current.flush())) throw new Error("Save the document first, then try again.");
    };
    const commentBody = ({ agentId, body }: ThreadDraft) => {
      const { askAgent } = latest.current.review!;
      return agentId && askAgent ? askAgent.address(agentId, body) : body;
    };
    const askedAgentId = ({ agentId }: ThreadDraft) => (latest.current.review!.askAgent && agentId) || undefined;
    const ask = async (thread: DocumentAnnotationThreadWithComments, comment: DocumentAnnotationComment | undefined) => {
      if (comment?.askedAgentId) await latest.current.review!.askAgent?.send(thread, comment);
    };
    const createThread = async (range: TextRange | null, draft: ThreadDraft) => {
      await requireSaved();
      const { review: controller, getBase: base, getMarkdown: markdown } = latest.current;
      const source = base();
      const selector = !range || !editor
        ? null
        : source
          ? createSelectorForRange(source.doc, rangeInBase(editor, source, range), source.markdown)
          : createSelectorForRange(editor.state.doc, range, markdown());
      if (range && !selector) throw new Error("Comments can't be placed here. Select some text that is already in the document.");
      return controller!.createComment({ selector, body: commentBody(draft), askedAgentId: askedAgentId(draft) });
    };
    const create = async (readRange: () => TextRange | null, draft: ThreadDraft) => {
      let thread: DocumentAnnotationThreadWithComments | null = null;
      for (let attempt = 1; !thread; attempt += 1) {
        try {
          thread = await createThread(readRange(), draft);
        } catch (error) {
          const { refreshDocument } = latest.current.review!;
          if (!(error instanceof ApiError) || error.status !== 409 || attempt === MAX_CREATE_ATTEMPTS || !refreshDocument) throw error;
          await refreshDocument();
        }
      }
      latest.current.onFocusThread(thread.id);
      await ask(thread, thread.comments[0]);
    };
    return {
      commentOnSelection: async (draft: ThreadDraft) => {
        await create(() => (editor ? reviewState(editor.state).pendingRange : null), draft);
        if (editor) dispatchReview(editor, { pendingRange: null });
      },
      commentOnRange: (range: TextRange, body: string) => create(() => range, { body, agentId: null }),
      commentOnDocument: (draft: ThreadDraft) => create(() => null, draft),
      reply: async (thread: DocumentAnnotationThreadWithComments, draft: ThreadDraft) => {
        await ask(thread, await latest.current.review!.reply(thread.id, commentBody(draft), askedAgentId(draft)));
      },
      accept: async (threadIds: readonly string[]) => {
        await requireSaved();
        const { review: controller, getValue: value } = latest.current;
        const threads = controller!.threads.filter(({ id, suggestion }) => threadIds.includes(id) && suggestion);
        const { markdown, applied } = applyDocumentSuggestions(value(), threads.map(({ suggestion }) => suggestion!));
        const accepted = applied.map(({ index, start }) => {
          const { id, suggestion } = threads[index]!;
          return { id, original: suggestion!.original, replacement: suggestion!.replacement, start };
        });
        const ids = accepted.map(({ id }) => id);
        if (ids.length === 0) throw new Error("The text this suggestion changes is gone.");
        setSettled((current) => new Set([...current, ...ids]));
        const unsettle = () => setSettled((current) => new Set([...current].filter((id) => !ids.includes(id))));
        try {
          if (!(await controller!.acceptSuggestions!(accepted, markdown))) throw new Error("The document or the suggestion changed. Check it and try again.");
        } catch (error) {
          unsettle();
          throw error;
        }
      },
    };
  }, [editor]);

  const isUnsettled = useCallback((thread: DocumentAnnotationThreadWithComments) => !settled.has(thread.id), [settled]);
  return { ...actions, isUnsettled };
}
