import { useEffect, useState } from "react";
import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import { cn } from "@/lib/utils";
import { revealPosition } from "../extensions/collapse";
import { readHeadings, sameHeadings, type DocumentHeading } from "../headings";

export function useDocumentHeadings(editor: Editor): DocumentHeading[] {
  return useEditorState({
    editor,
    selector: ({ editor: current }) => readHeadings(current.state.doc),
    equalityFn: (left, right) => right !== null && sameHeadings(left, right),
  });
}

export function scrollToPosition(editor: Editor, position: number, block: ScrollLogicalPosition = "start") {
  revealPosition(editor.view, position);
  const dom = editor.view.nodeDOM(position) ?? editor.view.domAtPos(position).node;
  const element = dom instanceof HTMLElement ? dom : dom.parentElement;
  const reducesMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  element?.scrollIntoView({ block, behavior: reducesMotion ? "auto" : "smooth" });
}

export function useActiveHeading(editor: Editor, headings: readonly DocumentHeading[]): number | null {
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      if (editor.isDestroyed) return;
      const threshold = 120;
      let current: number | null = headings[0]?.position ?? null;
      for (const heading of headings) {
        const dom = editor.view.nodeDOM(heading.position);
        if (!(dom instanceof HTMLElement) || dom.offsetParent === null) continue;
        if (dom.getBoundingClientRect().top > threshold) break;
        current = heading.position;
      }
      setActive(current);
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, true);
    return () => {
      window.removeEventListener("scroll", schedule, true);
      cancelAnimationFrame(frame);
    };
  }, [editor, headings]);
  return active;
}

export function HeadingRail({ editor }: { editor: Editor }) {
  const headings = useDocumentHeadings(editor);
  const active = useActiveHeading(editor, headings);
  if (headings.length < 2) return null;
  const topLevel = Math.min(...headings.map(({ level }) => level));
  return (
    <nav className="document-heading-rail" aria-label="Headings">
      <ul>
        {headings.map((heading) => (
          <li key={heading.position}>
            <button
              type="button"
              aria-current={heading.position === active ? "location" : undefined}
              data-level={Math.min(3, heading.level - topLevel)}
              onClick={() => scrollToPosition(editor, heading.position)}
            >
              <span className="document-heading-rail-line" aria-hidden />
              <span className="document-heading-rail-label">{heading.text}</span>
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function OutlineList({
  editor,
  className,
  onNavigate,
}: {
  editor: Editor;
  className?: string;
  onNavigate?: () => void;
}) {
  const headings = useDocumentHeadings(editor);
  const active = useActiveHeading(editor, headings);
  if (headings.length === 0) return null;
  const topLevel = Math.min(...headings.map(({ level }) => level));
  return (
    <ul className={cn("space-y-0.5", className)} aria-label="Headings">
      {headings.map((heading) => (
        <li key={heading.position}>
          <button
            type="button"
            data-level={Math.min(3, heading.level - topLevel)}
            aria-current={heading.position === active ? "location" : undefined}
            className="document-outline-item"
            onClick={() => {
              scrollToPosition(editor, heading.position);
              onNavigate?.();
            }}
          >
            {heading.text}
          </button>
        </li>
      ))}
    </ul>
  );
}
