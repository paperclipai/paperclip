import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { Editor, Extensions } from "@tiptap/core";
import { useEditor } from "@tiptap/react";
import { withCollab } from "./live/collab";
import type { LiveContentHost } from "./live/live-document-session";
import { DocumentSource } from "./markdown/document-source";
import { changeMarkdown, readPendingInput, REMOTE_UPDATE, replaceDocument } from "./replace-document";
import type { DocumentEditorMode } from "./review/types";
import type { OwnSuggestion } from "./review/suggestion-patches";
import { withSuggestions } from "./review/suggestion-patches";
import { dispatchReview } from "./review/use-review-anchors";
import type { useSuggestionSync } from "./review/use-suggestion-sync";

export function useDocumentContent({
  value,
  onChange,
  mode,
  isEditable,
  ariaLabel,
  own,
  sync,
  extensions,
  isLive,
}: {
  value: string;
  onChange: (markdown: string, previous: string) => void;
  mode: DocumentEditorMode;
  isEditable: boolean;
  ariaLabel: string;
  own: readonly OwnSuggestion[];
  sync: ReturnType<typeof useSuggestionSync>;
  extensions: Extensions;
  isLive: () => boolean;
}) {
  const isSuggesting = mode === "suggesting";
  const wanted = isSuggesting ? withSuggestions(value, own) : value;
  const source = useRef<DocumentSource | null>(null);
  const base = useRef<DocumentSource | null>(null);
  const shown = useRef(wanted);
  const lastWanted = useRef(wanted);
  const latest = useRef({ onChange, isSuggesting, value });
  latest.current = { onChange, isSuggesting, value };

  const publish = useCallback((markdown: string) => {
    if (markdown === shown.current) return;
    const previous = shown.current;
    shown.current = markdown;
    latest.current.onChange(markdown, previous);
  }, []);

  const editor = useEditor({
    extensions,
    enableCoreExtensions: { delete: false },
    editable: isEditable,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: {
        class: "document-content",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": ariaLabel,
      },
    },
    onBeforeCreate: ({ editor: created }: { editor: Editor }) => {
      source.current = new DocumentSource(created.schema, wanted);
      created.options.content = source.current.doc as never;
    },
    onUpdate: ({ editor: updated, transaction }) => {
      if (transaction.getMeta(REMOTE_UPDATE)) return;
      const markdown = source.current!.serialize(updated.state.doc);
      if (!latest.current.isSuggesting) {
        publish(markdown);
      } else if (markdown !== shown.current) {
        shown.current = markdown;
        sync.schedule(base.current?.markdown ?? latest.current.value, markdown);
      }
    },
  });

  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editor.isEditable !== isEditable) editor.setEditable(isEditable, false);
  }, [editor, isEditable]);

  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (isLive()) {
      lastWanted.current = wanted;
      return;
    }
    const shownBefore = shown.current;
    if (wanted !== shownBefore) readPendingInput(editor);
    if (sync.hasPending() || shown.current !== shownBefore) return;
    if (isSuggesting) {
      if (base.current?.markdown !== value) base.current = new DocumentSource(editor.schema, value);
    } else {
      base.current = null;
    }
    const isStale = wanted !== shown.current && wanted !== lastWanted.current;
    lastWanted.current = wanted;
    if (isStale) {
      const next = new DocumentSource(editor.schema, wanted);
      source.current = next;
      shown.current = wanted;
      replaceDocument(editor, next.doc);
    }
    dispatchReview(editor, { suggestionBase: base.current?.doc ?? null });
  }, [editor, isLive, isSuggesting, sync, sync.status, value, wanted]);

  const host = useMemo<LiveContentHost | null>(() => editor && {
    editor,
    getText: () => {
      readPendingInput(editor);
      return shown.current;
    },
    textOf: (doc) => source.current!.serialize(doc),
    adopt: (doc, stamp) => {
      replaceDocument(editor, doc, { prepare: (transaction) => withCollab(transaction, { stamp, pending: [] }) });
      publish(source.current!.serialize(editor.state.doc));
    },
    replaceDoc: (doc) => {
      replaceDocument(editor, doc);
      publish(source.current!.serialize(editor.state.doc));
    },
    replaceText: (markdown) => {
      readPendingInput(editor);
      changeMarkdown(editor, shown.current, markdown);
      publish(source.current!.serialize(editor.state.doc));
    },
    useSource: (markdown) => {
      if (source.current!.markdown === markdown) return;
      source.current = new DocumentSource(editor.schema, markdown);
      publish(source.current.serialize(editor.state.doc));
    },
  }, [editor, publish]);

  return {
    editor,
    host,
    getSource: useCallback(() => source.current!, []),
    getBase: useCallback(() => base.current, []),
    getMarkdown: useCallback(() => shown.current, []),
  };
}
