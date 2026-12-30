import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

const DockHiddenContext = createContext(false);

/**
 * Whether the dock this component sits in is hidden. A composer inside a
 * hidden dock stops the work that sizes the thread around it, so the dock
 * shown in its place can report its own height.
 */
export function useTaskChatDockHidden(): boolean {
  return useContext(DockHiddenContext);
}

interface TaskChatComposerDockProps {
  children: ReactNode;
  mobile: boolean;
  streamlined: boolean;
  concealed?: boolean;
  placeholder?: boolean;
  /**
   * Takes the dock out of the layout while it stays mounted, so its children
   * keep their state. Chat sharing uses it while its own dock is shown.
   */
  hidden?: boolean;
  /** Keeps the dock on screen on mobile when a scroll hides the navigation bar and the composer. */
  pinned?: boolean;
  docked?: boolean;
  waiting?: boolean;
}

export function TaskChatComposerDock({ children, mobile, streamlined, concealed = false, placeholder = false, hidden = false, pinned = false, docked = true, waiting = false }: TaskChatComposerDockProps) {
  const dockRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (placeholder || !docked) return;
    const dock = dockRef.current;
    const thread = dock?.closest<HTMLElement>('[data-testid="task-chat-thread"]');
    if (!dock || !thread) return;
    const coordinator = thread.closest(".coordinator-workspace") !== null;
    // Coordinator overlays the dock on the thread; mobile collapses it while
    // the auto-hiding chrome is tucked away. Both need its measured height.
    if (!coordinator && !mobile) return;
    const forwardGapWheel = (event: WheelEvent) => {
      if (event.target !== dock || event.ctrlKey || event.defaultPrevented) return;
      const scroller = thread.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]');
      if (!scroller) return;
      event.preventDefault();
      const { deltaX, deltaY, deltaMode, altKey, ctrlKey, metaKey, shiftKey } = event;
      if (!scroller.dispatchEvent(new WheelEvent("wheel", {
        deltaX, deltaY, deltaMode, altKey, ctrlKey, metaKey, shiftKey, bubbles: true, cancelable: true,
      }))) return;
      const style = window.getComputedStyle(scroller);
      const fontSize = Number.parseFloat(style.fontSize);
      const lineHeight = Number.parseFloat(style.lineHeight) || fontSize;
      const verticalUnit = deltaMode === WheelEvent.DOM_DELTA_LINE ? lineHeight
        : deltaMode === WheelEvent.DOM_DELTA_PAGE ? scroller.clientHeight : 1;
      const horizontalUnit = deltaMode === WheelEvent.DOM_DELTA_LINE ? fontSize / 2
        : deltaMode === WheelEvent.DOM_DELTA_PAGE ? scroller.clientWidth : 1;
      scroller.scrollBy({ left: deltaX * horizontalUnit, top: deltaY * verticalUnit, behavior: "instant" });
    };
    if (coordinator) dock.addEventListener("wheel", forwardGapWheel, { passive: false });
    const measure = () => {
      // A hidden dock has no height; the dock shown in its place reports its own.
      if (dock.dataset.dockHidden === "true") return;
      // An open question sizes the thread itself. While its dock is hidden
      // that sizing is suspended, and this dock reports its height.
      if (thread.dataset.takeoverScrollScrub === "true" && !thread.querySelector('[data-dock-hidden="true"]')) return;
      thread.style.setProperty("--task-composer-dock-height", `${dock.getBoundingClientRect().height}px`);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(dock);
    return () => {
      dock.removeEventListener("wheel", forwardGapWheel);
      observer?.disconnect();
      queueMicrotask(() => {
        if (thread.querySelector('[data-testid="task-chat-composer-dock"]:not([aria-hidden])')) return;
        thread.style.removeProperty("--task-composer-dock-height");
      });
    };
  }, [placeholder, mobile, docked]);
  return <div
    ref={dockRef}
    data-testid={placeholder ? "task-chat-loading-composer" : "task-chat-composer-dock"}
    data-conversation-typography=""
    data-dock-hidden={hidden ? "true" : undefined}
    data-dock-pinned={pinned ? "true" : undefined}
    inert={concealed || placeholder || !docked || waiting}
    aria-hidden={concealed || placeholder || !docked || undefined}
    className={cn(
      "task-chat-composer-dock flex max-w-(--tc-shell-max-w) shrink-0 flex-col gap-2",
      // Customer content (queued messages, turn status, drafts): masked in
      // session replay. The task chat container itself carries no mask.
      ANALYTICS_MASK_CLASS,
      concealed && "invisible",
      (hidden || !docked) && "hidden",
      mobile
        ? cn("w-auto px-1 pb-1", streamlined ? "-mx-2" : "mx-2")
        : "mx-auto w-full px-1 pb-1 md:px-4 md:pb-2",
      streamlined && "md:px-0 md:pb-0",
      (!streamlined || mobile) &&
        "bg-background/80 pt-1 backdrop-blur supports-[backdrop-filter]:bg-background/60 dark:bg-transparent dark:backdrop-blur-none dark:supports-[backdrop-filter]:bg-transparent",
    )}
  >
    <DockHiddenContext.Provider value={hidden}>{children}</DockHiddenContext.Provider>
  </div>;
}
