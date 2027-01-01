import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { Fragment } from "@tiptap/pm/model";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Copy, GripVertical, Link2, MessageSquarePlus, Trash2 } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useCopyToast } from "@/lib/use-copy-action";
import { useDocumentEditorEnvironment } from "../document-editor-context";
import { collapsePluginKey, toggleHeading } from "../extensions/collapse";
import { readHeadings } from "../headings";
import { formatShortcut } from "./shortcut-label";

interface HoveredBlock {
  position: number;
  top: number;
  height: number;
  right: number;
  isHeading: boolean;
}

function topLevelPosition(editor: Editor, element: Element): number | null {
  let current: Element | null = element;
  const { dom } = editor.view;
  while (current && current.parentElement !== dom) current = current.parentElement;
  if (!current || current.classList.contains("ProseMirror-widget")) return null;
  let found: number | null = null;
  editor.state.doc.forEach((_node, position) => {
    if (found === null && editor.view.nodeDOM(position) === current) found = position;
  });
  return found;
}

function headingTextEnd(element: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(element);
  const rects = Array.from(range.getClientRects?.() ?? []);
  return rects.at(-1)?.right ?? element.getBoundingClientRect().right;
}

export function BlockHandle({
  editor,
  host,
  onComment,
}: {
  editor: Editor;
  host: HTMLElement;
  onComment?: (range: { from: number; to: number }) => void;
}) {
  const { isEditable, headingHref } = useDocumentEditorEnvironment();
  const [block, setBlock] = useState<HoveredBlock | null>(null);
  const isMenuOpen = useRef(false);
  const copyWithToast = useCopyToast();

  useEffect(() => {
    let element: HTMLElement | null = null;
    const show = (target: Element) => {
      const position = topLevelPosition(editor, target);
      if (position === null) return;
      element = editor.view.nodeDOM(position) as HTMLElement;
      const origin = host.getBoundingClientRect();
      const rect = element.getBoundingClientRect();
      const isHeading = editor.state.doc.nodeAt(position)?.type.name === "heading";
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight) || rect.height;
      setBlock({
        position,
        top: rect.top - origin.top,
        height: Math.min(rect.height, lineHeight),
        right: (isHeading ? headingTextEnd(element) : rect.right) - origin.left,
        isHeading,
      });
    };
    const onMove = (event: PointerEvent) => {
      if (isMenuOpen.current || event.buttons > 0 || event.pointerType === "touch") return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest("[data-document-block-handle]")) return;
      const content = editor.view.dom.getBoundingClientRect();
      const inside = editor.view.dom.contains(target)
        ? target
        : document.elementFromPoint(content.left + content.width / 2, event.clientY);
      if (inside && editor.view.dom.contains(inside) && inside !== editor.view.dom) show(inside);
    };
    const hide = () => {
      if (!isMenuOpen.current) setBlock(null);
    };
    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerleave", hide);
    editor.on("update", hide);
    return () => {
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerleave", hide);
      editor.off("update", hide);
    };
  }, [editor, host]);

  if (!block) return null;
  const node = editor.state.doc.nodeAt(block.position);
  if (!node) return null;
  const isCollapsed = collapsePluginKey.getState(editor.state)?.closedHeadings.includes(block.position) ?? false;
  const range = { from: block.position, to: block.position + node.nodeSize };
  const selectBlock = () => {
    const { doc, tr } = editor.state;
    const selection = node.isAtom || node.type.name === "table"
      ? NodeSelection.create(doc, block.position)
      : TextSelection.between(doc.resolve(range.from), doc.resolve(range.to));
    editor.view.dispatch(tr.setSelection(selection));
    editor.view.focus();
  };
  const copyHeadingLink = () => {
    const heading = readHeadings(editor.state.doc).find((entry) => entry.position === block.position);
    if (heading && headingHref) void copyWithToast(headingHref(heading.slug), "Link copied");
  };

  return (
    <div data-document-block-handle="" contentEditable={false}>
      <div className="document-block-handle" style={{ top: block.top, height: block.height }}>
        {isEditable || onComment ? (
          <DropdownMenu
            modal={false}
            onOpenChange={(open) => {
              isMenuOpen.current = open;
              if (open) selectBlock();
            }}
          >
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="More actions" title="More actions"><GripVertical aria-hidden /></button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="w-56"
              data-document-floating=""
              onCloseAutoFocus={(event) => event.preventDefault()}
            >
              {onComment ? (
                <DropdownMenuItem onSelect={() => onComment(range)}>
                  <MessageSquarePlus className="size-4" aria-hidden />Comment
                </DropdownMenuItem>
              ) : null}
              {isEditable ? (
                <>
                  <DropdownMenuItem onSelect={() => editor.view.dispatch(editor.state.tr.insert(range.to, Fragment.from(node)))}>
                    <Copy className="size-4" aria-hidden />Duplicate
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => editor.commands.moveBlock(-1)}>
                    <ArrowUp className="size-4" aria-hidden />Move up
                    <DropdownMenuShortcut>{formatShortcut("⌥⇧↑")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => editor.commands.moveBlock(1)}>
                    <ArrowDown className="size-4" aria-hidden />Move down
                    <DropdownMenuShortcut>{formatShortcut("⌥⇧↓")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={() => {
                      editor.view.dispatch(editor.state.tr.delete(range.from, range.to));
                      editor.commands.focus();
                    }}
                  >
                    <Trash2 className="size-4" aria-hidden />Delete
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {block.isHeading ? (
          <button
            type="button"
            aria-label={isCollapsed ? "Expand section" : "Collapse section"}
            title={isCollapsed ? "Expand section" : "Collapse section"}
            aria-expanded={!isCollapsed}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              toggleHeading(editor.view, block.position);
              setBlock({ ...block });
            }}
          >
            {isCollapsed ? <ChevronRight aria-hidden /> : <ChevronDown aria-hidden />}
          </button>
        ) : null}
      </div>
      {block.isHeading && headingHref ? (
        <button
          type="button"
          className="document-heading-link"
          style={{ top: block.top, height: block.height, left: block.right }}
          aria-label="Copy link to heading"
          title="Copy link to heading"
          onMouseDown={(event) => event.preventDefault()}
          onClick={copyHeadingLink}
        >
          <Link2 aria-hidden />
        </button>
      ) : null}
    </div>
  );
}
