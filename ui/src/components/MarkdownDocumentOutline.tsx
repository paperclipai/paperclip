import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { List } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { FoldCurtain, type FoldCurtainHandle } from "./FoldCurtain";

type Section = { heading: HTMLHeadingElement; title: string; level: number };
type EditPosition = { offset: number; width: number; height: number };
type EditorSelection = { editor: HTMLElement; anchor: Node; anchorOffset: number; focus: Node; focusOffset: number };
const EDITOR_CONTENT = ".paperclip-mdxeditor-content";
const FORMAT_TOOLBAR = ".paperclip-document-format-toolbar";
const HEADING = ":is(h1,h2,h3,h4,h5,h6)";
const READING_OFFSET = 16;
const HOVER_CLOSE_DELAY = 180;

function scrollOwner(element: HTMLElement, considerEmpty = false): HTMLElement | Window {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if ((considerEmpty || parent.scrollHeight > parent.clientHeight) && /^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return window;
}

function scrollTopEdge(owner: HTMLElement | Window) {
  return owner instanceof HTMLElement ? owner.getBoundingClientRect().top + owner.clientTop : 0;
}

function windowBreadcrumb(element: HTMLElement, owner: HTMLElement | Window) {
  if (owner !== window) return null;
  const header = element.closest(".app-content-column")?.querySelector<HTMLElement>(":scope > .app-breadcrumb");
  return header && getComputedStyle(header).position === "sticky" ? header : null;
}

function readingEdge(element: HTMLElement, owner: HTMLElement | Window) {
  return Math.max(scrollTopEdge(owner), windowBreadcrumb(element, owner)?.getBoundingClientRect().bottom ?? 0);
}

function editReadingEdge(body: HTMLElement, scroll: HTMLElement | Window) {
  const toolbar = body.querySelector(FORMAT_TOOLBAR);
  const header = body.closest("[data-document-edit-surface]")?.querySelector("[data-document-edit-header]");
  return Math.max(readingEdge(body, scroll), toolbar?.getBoundingClientRect().bottom ?? 0, header?.getBoundingClientRect().bottom ?? 0);
}

export function MarkdownDocumentOutline({ children, fold = false, editScope }: { children: ReactNode; fold?: boolean; editScope?: string }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const foldRef = useRef<FoldCurtainHandle>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const sectionListRef = useRef<HTMLElement>(null);
  const hoverOpen = useRef(false);
  const jumped = useRef(false);
  const editorSelection = useRef<EditorSelection | null>(null);
  const keyboardOpen = useRef(false);
  const closeTimer = useRef<number | undefined>(undefined);
  const [sections, setSections] = useState<Section[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<HTMLHeadingElement>();
  const [breadcrumbHeight, setBreadcrumbHeight] = useState(0);
  const [editPosition, setEditPosition] = useState<EditPosition>();
  const hasOutline = sections.length > 1;

  const restoreOutlineFocus = useCallback(() => {
    const trigger = triggerRef.current;
    if (document.activeElement !== trigger && !contentRef.current?.contains(document.activeElement)) return;
    const saved = editorSelection.current;
    if (!saved || !saved.editor.isConnected || !saved.editor.contains(saved.anchor) || !saved.editor.contains(saved.focus)) {
      trigger?.focus({ preventScroll: true });
      return;
    }
    saved.editor.focus({ preventScroll: true });
    const offset = (node: Node, value: number) => Math.min(value, node.nodeType === Node.TEXT_NODE ? node.textContent?.length ?? 0 : node.childNodes.length);
    saved.editor.ownerDocument.getSelection()?.setBaseAndExtent(saved.anchor, offset(saved.anchor, saved.anchorOffset), saved.focus, offset(saved.focus, saved.focusOffset));
  }, []);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const collect = () => {
      const next: Section[] = [];
      const selector = `${editScope ? EDITOR_CONTENT : ".paperclip-markdown"} ${HEADING}`;
      for (const heading of body.querySelectorAll<HTMLHeadingElement>(selector)) {
        if (heading.closest(editScope ? "blockquote, pre, [hidden], [aria-hidden=true]" : "blockquote, [hidden], [aria-hidden=true]")) continue;
        const title = heading.textContent?.trim().replace(/\s+/g, " ");
        if (title) next.push({ heading, title, level: Number(heading.tagName.slice(1)) });
      }
      if (next.length < 2) {
        if (editScope) restoreOutlineFocus();
        setOpen(false);
      }
      setSections(previous => previous.length === next.length && previous.every((section, index) =>
        section.heading === next[index]?.heading && section.title === next[index]?.title) ? previous : next);
    };
    collect();
    if (!editScope) return;
    const observer = new MutationObserver(collect);
    observer.observe(body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "aria-hidden"] });
    return () => observer.disconnect();
  }, [children, editScope, restoreOutlineFocus]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    const rail = railRef.current;
    if (!editScope || !hasOutline || !body || !rail) return;
    const owner = scrollOwner(body, true);
    const editableHeader = body.closest("[data-document-edit-surface]")?.querySelector("[data-document-edit-header]");
    const measure = () => {
      const ownerBounds = owner instanceof HTMLElement ? owner.getBoundingClientRect() : null;
      const top = scrollTopEdge(owner);
      const edge = Math.ceil(editReadingEdge(body, owner));
      const left = Math.max(ownerBounds?.left ?? 0, 0);
      const bottom = Math.min(ownerBounds?.bottom ?? innerHeight, innerHeight);
      const next = {
        offset: edge - top + 8,
        width: Math.max(0, Math.floor(Math.min(256, rail.getBoundingClientRect().left - left - 14))),
        height: Math.max(0, Math.floor(Math.min(innerHeight * .48, bottom - Math.max(edge + 8, body.getBoundingClientRect().top) - 8))),
      };
      setEditPosition(current => current && current.offset === next.offset && current.width === next.width && current.height === next.height ? current : next);
      if (next.height < 76 || next.width < 120) {
        restoreOutlineFocus();
        setOpen(false);
      }
    };
    let frame = 0;
    const schedule = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(measure);
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(body);
    if (editableHeader) observer?.observe(editableHeader);
    const toolbar = body.querySelector(FORMAT_TOOLBAR);
    if (toolbar) observer?.observe(toolbar);
    if (owner instanceof HTMLElement) observer?.observe(owner);
    owner.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    measure();
    return () => {
      observer?.disconnect();
      window.cancelAnimationFrame(frame);
      owner.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [editScope, hasOutline, restoreOutlineFocus]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !hasOutline) return;
    const header = body.closest(".app-content-column")?.querySelector<HTMLElement>(":scope > .app-breadcrumb");
    const measure = () => setBreadcrumbHeight(windowBreadcrumb(body, scrollOwner(body))?.getBoundingClientRect().height ?? 0);
    const observer = header && typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (header) observer?.observe(header);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [hasOutline]);

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  useEffect(() => {
    if (!open || sections.length < 2) return;
    const owner = scrollOwner(sections[0]!.heading, Boolean(editScope));
    let frame = 0;
    const update = (revealCurrent = false) => {
      const line = (editScope ? editReadingEdge(bodyRef.current!, owner) : readingEdge(sections[0]!.heading, owner)) + READING_OFFSET + 12;
      let current = sections[0]!.heading;
      for (const { heading } of sections) {
        if (heading.getBoundingClientRect().top > line) break;
        current = heading;
      }
      setActive(current);
      if (revealCurrent) {
        const index = sections.findIndex(({ heading }) => heading === current);
        const list = sectionListRef.current;
        const item = list?.querySelectorAll("button")[index];
        if (list && item) {
          const viewport = list.getBoundingClientRect();
          const row = item.getBoundingClientRect();
          if (row.top < viewport.top || row.bottom > viewport.bottom) {
            list.scrollTop += row.top - viewport.top - list.clientHeight / 3;
          }
        }
      }
    };
    const onScroll = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => update());
    };
    const initial = window.requestAnimationFrame(() => update(true));
    owner.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    return () => {
      owner.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      window.cancelAnimationFrame(frame);
      window.cancelAnimationFrame(initial);
    };
  }, [editScope, open, sections]);

  const canOpen = !editScope || Boolean(editPosition && editPosition.width >= 120 && editPosition.height >= 76);

  const openByHover = (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse" || !canOpen) return;
    window.clearTimeout(closeTimer.current);
    if (open) return;
    hoverOpen.current = true;
    setOpen(true);
  };

  const closeByHover = (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse" || !hoverOpen.current) return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      if (contentRef.current?.contains(document.activeElement)) return;
      setOpen(false);
    }, HOVER_CLOSE_DELAY);
  };

  const changeOpen = (value: boolean) => {
    if (value && !canOpen) return;
    window.clearTimeout(closeTimer.current);
    if (value) hoverOpen.current = false;
    setOpen(value);
  };

  const keepOpenOnClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    keyboardOpen.current = event.detail === 0;
    if (!open || !hoverOpen.current) return;
    event.preventDefault();
    window.clearTimeout(closeTimer.current);
    hoverOpen.current = false;
    if (!editScope || keyboardOpen.current) focusCurrentSection();
  };

  function focusCurrentSection() {
    const list = sectionListRef.current;
    (list?.querySelector<HTMLButtonElement>('[aria-current="location"]') ?? list?.querySelector("button"))?.focus({ preventScroll: true });
  }

  function preservePointerSelection(event: MouseEvent) {
    if (editScope) event.preventDefault();
  }

  const jump = (heading: HTMLHeadingElement) => {
    jumped.current = true;
    changeOpen(false);
    if (foldRef.current) flushSync(() => foldRef.current?.reveal(heading));
    const owner = scrollOwner(heading, Boolean(editScope));
    if (editScope) {
      restoreOutlineFocus();
    } else {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    const scrollToHeading = () => {
      const body = bodyRef.current;
      if (!body?.contains(heading)) return;
      const edge = editScope ? editReadingEdge(body, owner) : readingEdge(heading, owner);
      const distance = heading.getBoundingClientRect().top - edge - READING_OFFSET;
      owner.scrollBy({ top: distance, behavior: "instant" });
    };
    scrollToHeading();
    if (editScope) scrollToHeading();
  };

  const firstLevel = hasOutline ? Math.min(...sections.map(section => section.level)) : 1;

  return (
    <div className={cn("min-w-0", hasOutline && (editScope ? "grid grid-cols-[minmax(0,1fr)_auto] gap-2" : "flex items-start gap-2"))}
      onKeyDown={editScope && open ? (event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (event.target instanceof Element && event.target.closest(".mdxeditor-popup-container")) return;
        event.preventDefault();
        event.stopPropagation();
        restoreOutlineFocus();
        changeOpen(false);
      } : undefined}>
      <div ref={bodyRef} className={cn("min-w-0", !editScope && "flex-1")} onBlurCapture={editScope ? ({ target }) => {
        const editor = target instanceof HTMLElement ? target.closest<HTMLElement>(EDITOR_CONTENT) : null;
        const selection = editor?.ownerDocument.getSelection();
        if (editor && selection?.anchorNode && selection.focusNode && editor.contains(selection.anchorNode) && editor.contains(selection.focusNode)) {
          editorSelection.current = { editor, anchor: selection.anchorNode, anchorOffset: selection.anchorOffset, focus: selection.focusNode, focusOffset: selection.focusOffset };
        }
      } : undefined}>
        {fold ? <FoldCurtain revealRef={foldRef}>{children}</FoldCurtain> : children}
      </div>
      {hasOutline && (
        <div ref={railRef} className="sticky top-3 z-10 shrink-0 self-start print:hidden" style={editPosition ? { top: editPosition.offset } : breadcrumbHeight ? { top: `calc(var(--spacing) * 3 + ${breadcrumbHeight}px)` } : undefined}>
          <Popover open={open} onOpenChange={changeOpen}>
            <PopoverTrigger asChild>
              <Button type="button" variant="outline" size="icon-sm"
                ref={triggerRef}
                className="text-muted-foreground shadow-none pointer-coarse:size-(--sz-44px)"
                aria-label="Document contents"
                aria-disabled={!canOpen || undefined}
                data-document-outline-control={editScope}
                onPointerEnter={openByHover}
                onPointerLeave={closeByHover}
                onMouseDown={preservePointerSelection}
                onClick={keepOpenOnClick}>
                <List aria-hidden />
              </Button>
            </PopoverTrigger>
            <PopoverContent ref={contentRef} side="left" align="start" sideOffset={6} collisionPadding={12}
              aria-label="Document contents"
              data-document-outline-control={editScope}
              avoidCollisions={!editScope}
              style={editPosition ? { width: editPosition.width, maxHeight: editPosition.height } : undefined}
              className={cn(ANALYTICS_MASK_CLASS, "w-64 overflow-hidden p-0", editScope ? "flex flex-col" : "paperclip-document-outline-popover")}
              onPointerEnter={(event) => { if (event.pointerType === "mouse") window.clearTimeout(closeTimer.current); }}
              onPointerLeave={closeByHover}
              onOpenAutoFocus={(event) => {
                if (editScope) {
                  event.preventDefault();
                  if (keyboardOpen.current && !hoverOpen.current) focusCurrentSection();
                } else if (hoverOpen.current) event.preventDefault();
              }}
              onEscapeKeyDown={editScope ? (event) => {
                if (event.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                restoreOutlineFocus();
                changeOpen(false);
              } : undefined}
              onCloseAutoFocus={(event) => {
                if (editScope || jumped.current || (hoverOpen.current && !contentRef.current?.contains(document.activeElement))) event.preventDefault();
                jumped.current = false;
              }}>
              <p className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">Contents</p>
              <nav ref={sectionListRef} aria-label="Sections" className={cn("paperclip-document-outline-sections overflow-y-auto overscroll-contain p-1.5", editScope && "min-h-0")}>
                <ul className="space-y-0.5">
                  {sections.map(({ heading, title, level }, index) => (
                    <li key={index} style={{ paddingInlineStart: `calc(${(level - firstLevel) * 3} * var(--spacing))` }}>
                      <Button type="button" variant="ghost" size="sm"
                        className="h-auto min-h-8 w-full justify-start whitespace-normal wrap-anywhere px-2 py-1.5 text-left text-sm font-normal pointer-coarse:min-h-(--sz-44px) aria-[current=location]:bg-accent aria-[current=location]:font-medium"
                        aria-current={active === heading ? "location" : undefined}
                        onMouseDown={preservePointerSelection}
                        onClick={() => jump(heading)}>
                        {title}
                      </Button>
                    </li>
                  ))}
                </ul>
              </nav>
            </PopoverContent>
          </Popover>
        </div>
      )}
    </div>
  );
}
