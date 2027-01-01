import { useCallback, useLayoutEffect, useRef } from "react";
import type { Editor, Extensions } from "@tiptap/core";
import { useEditor } from "@tiptap/react";
import { DocumentSource } from "./markdown/document-source";
import { readPendingInput, REMOTE_UPDATE, replaceDocument } from "./replace-document";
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
}: {
  value: string;
  onChange: (markdown: string, previous: string) => void;
  mode: DocumentEditorMode;
  isEditable: boolean;
  ariaLabel: string;
  own: readonly OwnSuggestion[];
  sync: ReturnType<typeof useSuggestionSync>;
  extensions: Extensions;
}) {
  const isSuggesting = mode === "suggesting";
  const wanted = isSuggesting ? withSuggestions(value, own) : value;
  const source = useRef<DocumentSource | null>(null);
  const base = useRef<DocumentSource | null>(null);
  const shown = useRef(wanted);
  const lastWanted = useRef(wanted);
  const latest = useRef({ onChange, isSuggesting, value });
  latest.current = { onChange, isSuggesting, value };

  const editor = useEditor({
    extensions,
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
      if (markdown === shown.current) return;
      const previous = shown.current;
      shown.current = markdown;
      if (latest.current.isSuggesting) sync.schedule(base.current?.markdown ?? latest.current.value, markdown);
      else latest.current.onChange(markdown, previous);
    },
  });

  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editor.isEditable !== isEditable) editor.setEditable(isEditable, false);
  }, [editor, isEditable]);

  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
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
  }, [editor, isSuggesting, sync, sync.status, value, wanted]);

  return {
    editor,
    getSource: useCallback(() => source.current!, []),
    getBase: useCallback(() => base.current, []),
    getMarkdown: useCallback(() => shown.current, []),
  };
}
