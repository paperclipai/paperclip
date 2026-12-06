import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { List } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { FoldCurtain, type FoldCurtainHandle } from "./FoldCurtain";

type Section = { heading: HTMLHeadingElement; title: string; level: number };
const READING_OFFSET = 16;
const HOVER_CLOSE_DELAY = 180;

function scrollOwner(element: HTMLElement): HTMLElement | Window {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) return parent;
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

export function MarkdownDocumentOutline({ children, fold = false }: { children: ReactNode; fold?: boolean }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const foldRef = useRef<FoldCurtainHandle>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const sectionListRef = useRef<HTMLElement>(null);
  const hoverOpen = useRef(false);
  const jumped = useRef(false);
  const closeTimer = useRef<number | undefined>(undefined);
  const [sections, setSections] = useState<Section[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<HTMLHeadingElement>();
  const [breadcrumbHeight, setBreadcrumbHeight] = useState(0);

  const hasOutline = sections.length > 1;

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const next: Section[] = [];
    for (const heading of body.querySelectorAll<HTMLHeadingElement>(".paperclip-markdown :is(h1,h2,h3,h4,h5,h6)")) {
      if (heading.closest("blockquote, [hidden], [aria-hidden=true]")) continue;
      const title = heading.textContent?.trim().replace(/\s+/g, " ");
      if (title) next.push({ heading, title, level: Number(heading.tagName.slice(1)) });
    }
    if (next.length < 2) setOpen(false);
    setSections(previous => previous.length === next.length && previous.every((section, index) =>
      section.heading === next[index]?.heading && section.title === next[index]?.title) ? previous : next);
  }, [children]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !hasOutline) return;
    const header = body.closest(".app-content-column")?.querySelector<HTMLElement>(":scope > .app-breadcrumb");
    const measure = () => setBreadcrumbHeight(windowBreadcrumb(body, scrollOwner(body))?.getBoundingClientRect().height ?? 0);
    const observer = new ResizeObserver(measure);
    if (header) observer.observe(header);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [hasOutline]);

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  useEffect(() => {
    if (!open || sections.length < 2) return;
    const owner = scrollOwner(sections[0]!.heading);
    let frame = 0;
    const update = (revealCurrent = false) => {
      const line = readingEdge(sections[0]!.heading, owner) + READING_OFFSET + 12;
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
  }, [open, sections]);

  const openByHover = (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse") return;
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
    window.clearTimeout(closeTimer.current);
    if (value) hoverOpen.current = false;
    setOpen(value);
  };

  const keepOpenOnClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!open || !hoverOpen.current) return;
    event.preventDefault();
    window.clearTimeout(closeTimer.current);
    hoverOpen.current = false;
    const list = sectionListRef.current;
    (list?.querySelector<HTMLButtonElement>('[aria-current="location"]') ?? list?.querySelector("button"))?.focus({ preventScroll: true });
  };

  const jump = (heading: HTMLHeadingElement) => {
    jumped.current = true;
    changeOpen(false);
    if (foldRef.current) flushSync(() => foldRef.current?.reveal(heading));
    const owner = scrollOwner(heading);
    const distance = heading.getBoundingClientRect().top - readingEdge(heading, owner) - READING_OFFSET;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    owner.scrollBy({ top: distance, behavior: "instant" });
  };

  const firstLevel = hasOutline ? Math.min(...sections.map(section => section.level)) : 1;

  return (
    <div className={cn("min-w-0", hasOutline && "flex items-start gap-2")}>
      <div ref={bodyRef} className="min-w-0 flex-1">
        {fold ? <FoldCurtain revealRef={foldRef}>{children}</FoldCurtain> : children}
      </div>
      {hasOutline && (
        <div className="sticky top-3 z-10 shrink-0 print:hidden"
          style={breadcrumbHeight ? { top: `calc(var(--spacing) * 3 + ${breadcrumbHeight}px)` } : undefined}>
          <Popover open={open} onOpenChange={changeOpen}>
            <PopoverTrigger asChild>
              <Button type="button" variant="outline" size="icon-sm"
                className="text-muted-foreground shadow-none pointer-coarse:size-(--sz-44px)"
                aria-label="Document contents"
                onPointerEnter={openByHover}
                onPointerLeave={closeByHover}
                onClick={keepOpenOnClick}>
                <List aria-hidden />
              </Button>
            </PopoverTrigger>
            <PopoverContent ref={contentRef} side="left" align="start" sideOffset={6} collisionPadding={12}
              aria-label="Document contents"
              className={cn(ANALYTICS_MASK_CLASS, "paperclip-document-outline-popover w-64 overflow-hidden p-0")}
              onPointerEnter={(event) => { if (event.pointerType === "mouse") window.clearTimeout(closeTimer.current); }}
              onPointerLeave={closeByHover}
              onOpenAutoFocus={(event) => { if (hoverOpen.current) event.preventDefault(); }}
              onCloseAutoFocus={(event) => {
                if (jumped.current || (hoverOpen.current && !contentRef.current?.contains(document.activeElement))) event.preventDefault();
                jumped.current = false;
              }}>
              <p className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">Contents</p>
              <nav ref={sectionListRef} aria-label="Sections" className="paperclip-document-outline-sections overflow-y-auto overscroll-contain p-1.5">
                <ul className="space-y-0.5">
                  {sections.map(({ heading, title, level }, index) => (
                    <li key={index} style={{ paddingInlineStart: `calc(${(level - firstLevel) * 3} * var(--spacing))` }}>
                      <Button type="button" variant="ghost" size="sm"
                        className="h-auto min-h-8 w-full justify-start whitespace-normal wrap-anywhere px-2 py-1.5 text-left text-sm font-normal pointer-coarse:min-h-(--sz-44px) aria-[current=location]:bg-accent aria-[current=location]:font-medium"
                        aria-current={active === heading ? "location" : undefined}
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
