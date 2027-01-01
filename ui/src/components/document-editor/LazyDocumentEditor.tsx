import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from "react";
import { MarkdownBody } from "@/components/MarkdownBody";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { DocumentEditorProps, DocumentEditorRef } from "./DocumentEditor";

export type { DocumentEditorProps, DocumentEditorRef };

type DocumentEditorComponent = typeof import("./DocumentEditor")["DocumentEditor"];

let loadedEditor: DocumentEditorComponent | null = null;
let pendingEditor: Promise<DocumentEditorComponent> | null = null;

export function loadDocumentEditor(): Promise<DocumentEditorComponent> {
  if (loadedEditor) return Promise.resolve(loadedEditor);
  pendingEditor ??= import("./DocumentEditor")
    .then((module) => {
      loadedEditor = module.DocumentEditor;
      return module.DocumentEditor;
    })
    .catch((error: unknown) => {
      pendingEditor = null;
      throw error;
    });
  return pendingEditor;
}

export interface LazyDocumentEditorProps extends DocumentEditorProps {
  autoFocus?: boolean;
  fallback?: ReactNode;
}

export const LazyDocumentEditor = forwardRef<DocumentEditorRef, LazyDocumentEditorProps>(
  function LazyDocumentEditor({ autoFocus = false, fallback, ...props }, ref) {
    const [Editor, setEditor] = useState<DocumentEditorComponent | null>(() => loadedEditor);
    const [hasFailed, setHasFailed] = useState(false);
    const editorRef = useRef<DocumentEditorRef>(null);
    const wantsFocus = useRef(autoFocus);
    const isMounted = useRef(true);

    const load = useCallback(() => {
      setHasFailed(false);
      loadDocumentEditor().then(
        (component) => {
          if (isMounted.current) setEditor(() => component);
        },
        () => {
          if (isMounted.current) setHasFailed(true);
        },
      );
    }, []);

    useEffect(() => {
      isMounted.current = true;
      if (!loadedEditor) load();
      return () => {
        isMounted.current = false;
      };
    }, [load]);

    useEffect(() => {
      if (!Editor || !wantsFocus.current) return;
      wantsFocus.current = false;
      editorRef.current?.focus();
    }, [Editor]);

    useImperativeHandle(ref, () => ({
      focus: () => {
        if (editorRef.current) editorRef.current.focus();
        else wantsFocus.current = true;
      },
      insertMarkdown: (markdown) => {
        if (editorRef.current) editorRef.current.insertMarkdown(markdown);
        else props.onChange(`${props.value}${markdown}`);
      },
      clear: () => {
        if (editorRef.current) editorRef.current.clear();
        else props.onChange("");
      },
    }), [props]);

    if (Editor) return <Editor ref={editorRef} {...props} />;
    return (
      <div className={cn("space-y-3", props.className)} aria-busy={!hasFailed} data-testid="document-editor-loading">
        {hasFailed ? (
          <div role="alert" className="flex items-center justify-between gap-3 text-sm text-destructive">
            <span>The editor could not be loaded. You can read the document, but not change it.</span>
            <Button type="button" variant="outline" size="sm" onClick={load}>Try again</Button>
          </div>
        ) : null}
        {fallback ?? <MarkdownBody replayContent="work">{props.value}</MarkdownBody>}
      </div>
    );
  },
);
