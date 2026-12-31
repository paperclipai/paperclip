import { useState } from "react";
import { NodeViewWrapper, useEditorState, type NodeViewProps } from "@tiptap/react";
import { FileCode2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useDocumentEditorEnvironment } from "../document-editor-context";
import { revealPosition } from "../extensions/collapse";
import { readHeadings, sameHeadings } from "../headings";

export function TableOfContentsView({ editor, selected }: NodeViewProps) {
  const headings = useEditorState({
    editor,
    selector: (snapshot) => readHeadings(snapshot.editor.state.doc),
    equalityFn: (left, right) => right !== null && sameHeadings(left, right),
  });
  const topLevel = Math.min(...headings.map((heading) => heading.level));
  return (
    <NodeViewWrapper as="nav" className="document-toc" data-selected={selected || undefined} aria-label="Table of contents">
      <div contentEditable={false}>
        {headings.length === 0 ? <p className="text-sm text-muted-foreground">Add headings to fill this list.</p> : null}
        <ul>
          {headings.map((heading) => (
            <li key={heading.position} data-level={heading.level - topLevel}>
              <button
                type="button"
                onClick={() => {
                  revealPosition(editor.view, heading.position);
                  (editor.view.nodeDOM(heading.position) as HTMLElement | null)?.scrollIntoView({ block: "start", behavior: "smooth" });
                }}
              >
                {heading.text}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </NodeViewWrapper>
  );
}

const RAW_LABELS: Record<string, string> = {
  html: "HTML",
  comment: "Hidden comment",
  definition: "Link definition",
  frontmatter: "Properties",
};

export function RawBlockView({ node, updateAttributes, selected }: NodeViewProps) {
  const { isEditable } = useDocumentEditorEnvironment();
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <NodeViewWrapper className="document-raw-block" data-selected={selected || undefined} data-kind={node.attrs.kind}>
      <div contentEditable={false}>
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <FileCode2 className="size-3.5" aria-hidden />
            {RAW_LABELS[node.attrs.kind] ?? "HTML"}
          </span>
          {isEditable && draft === null ? (
            <Button type="button" variant="ghost" size="xs" onClick={() => setDraft(node.attrs.source)}>Edit</Button>
          ) : null}
        </div>
        {draft === null ? (
          <pre>{node.attrs.source}</pre>
        ) : (
          <div className="mt-2 space-y-2">
            <Textarea
              value={draft}
              aria-label="Source"
              className="font-mono text-xs"
              onChange={(event) => setDraft(event.target.value)}
            />
            <div className="flex items-center justify-between gap-2">
              <Button type="button" variant="ghost" size="xs" onClick={() => setDraft(null)}>Cancel</Button>
              <Button
                type="button"
                size="xs"
                onClick={() => {
                  updateAttributes({ source: draft });
                  setDraft(null);
                }}
              >
                Save
              </Button>
            </div>
          </div>
        )}
      </div>
    </NodeViewWrapper>
  );
}
