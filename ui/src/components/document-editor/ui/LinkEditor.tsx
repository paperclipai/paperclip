import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import { getMarkRange } from "@tiptap/core";
import { Check, Copy, ExternalLink, Hash, Pencil, Unlink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCopyAction } from "@/lib/use-copy-action";
import { readHeadings } from "../headings";
import { DestinationLink } from "./DestinationLink";
import { FloatingMenu } from "./FloatingMenu";
import { selectionRect } from "./toolbar-state";

function normalizeHref(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(trimmed)) return trimmed;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return `mailto:${trimmed}`;
  return `https://${trimmed}`;
}

export function isSafeHref(href: string): boolean {
  return !/^\s*(?:javascript|data|vbscript):/i.test(href);
}

function LinkForm({ editor, initialHref, onDone }: { editor: Editor; initialHref: string; onDone: () => void }) {
  const [value, setValue] = useState(initialHref);
  const inputRef = useRef<HTMLInputElement>(null);
  const needle = value.trim().replace(/^#/, "").toLowerCase();
  const headings = readHeadings(editor.state.doc)
    .filter((heading) => !/^[a-z]+:|\//i.test(value) && heading.text.toLowerCase().includes(needle))
    .slice(0, 6);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, []);

  const apply = (target: string) => {
    const href = normalizeHref(target);
    const chain = editor.chain().focus().extendMarkRange("link");
    if (!href) {
      chain.unsetLink().run();
    } else if (isSafeHref(href)) {
      if (editor.state.selection.empty && !editor.isActive("link")) {
        chain.insertContent({ type: "text", text: target.trim(), marks: [{ type: "link", attrs: { href } }] }).run();
      } else {
        chain.setLink({ href }).run();
      }
    }
    onDone();
  };

  return (
    <form
      className="w-80 p-1"
      onSubmit={(event) => {
        event.preventDefault();
        apply(value);
      }}
    >
      <div className="flex items-center gap-1">
        <input
          ref={inputRef}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="Paste a link, or search headings"
          aria-label="Link"
          className="h-8 min-w-0 flex-1 rounded-md bg-transparent px-2 text-sm outline-none"
        />
        <Button type="submit" variant="ghost" size="icon-xs" className="size-8" aria-label="Apply link">
          <Check aria-hidden />
        </Button>
      </div>
      {headings.length > 0 ? (
        <ul className="mt-1 border-t pt-1" aria-label="Headings">
          {headings.map((heading) => (
            <li key={heading.position}>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => apply(`#${heading.slug}`)}
              >
                <Hash className="size-4 text-muted-foreground" aria-hidden />
                <span className="truncate">{heading.text}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </form>
  );
}

export function LinkEditor({
  editor,
  isEditable,
  isOpen,
  onOpenChange,
}: {
  editor: Editor;
  isEditable: boolean;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { href, isCursor, isFocused, from } = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      href: (current.getAttributes("link").href as string | undefined) ?? null,
      isCursor: current.state.selection.empty,
      isFocused: current.isFocused,
      from: current.state.selection.from,
    }),
  });
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const { copy, status } = useCopyAction();
  const showsPreview = !isOpen && href !== null && isCursor && isFocused && dismissedAt !== from;
  if (!isOpen && !showsPreview) return null;

  const anchor = () => {
    if (!isCursor) return selectionRect(editor);
    const range = getMarkRange(editor.state.selection.$from, editor.schema.marks.link!);
    if (!range) return selectionRect(editor);
    const start = editor.view.coordsAtPos(range.from);
    return new DOMRect(start.left, start.top, 1, start.bottom - start.top);
  };
  const close = () => {
    onOpenChange(false);
    editor.commands.focus();
  };

  return (
    <FloatingMenu
      anchor={anchor}
      data-testid="document-link-editor"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        close();
      }}
      onBlur={(event) => {
        if (isOpen && !event.currentTarget.contains(event.relatedTarget)) onOpenChange(false);
      }}
    >
      {isOpen ? (
        <LinkForm editor={editor} initialHref={href ?? ""} onDone={() => onOpenChange(false)} />
      ) : (
        <div className="flex max-w-80 items-center gap-0.5 p-1" onMouseDown={(event) => event.preventDefault()}>
          <DestinationLink
            destination={href!}
            className="min-w-0 truncate rounded-md px-2 py-1 text-sm text-info outline-none hover:underline"
          >
            {href}
          </DestinationLink>
          <Button asChild variant="ghost" size="icon-xs">
            <DestinationLink destination={href!} aria-label="Open link" title="Open link"><ExternalLink aria-hidden /></DestinationLink>
          </Button>
          {([
            [status === "copied" ? "Copied" : "Copy link", status === "copied" ? Check : Copy, () => void copy(href!)],
            ...(isEditable
              ? [
                ["Edit link", Pencil, () => onOpenChange(true)],
                ["Remove link", Unlink, () => {
                  editor.chain().focus().extendMarkRange("link").unsetLink().run();
                  setDismissedAt(from);
                }],
              ] as const
              : []),
          ] as const).map(([label, Icon, run]) => (
            <Button key={label} type="button" variant="ghost" size="icon-xs" aria-label={label} title={label} onClick={run}>
              <Icon aria-hidden />
            </Button>
          ))}
        </div>
      )}
    </FloatingMenu>
  );
}
