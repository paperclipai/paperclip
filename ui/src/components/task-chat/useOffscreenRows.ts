import { useLayoutEffect, useRef, type RefObject } from "react";

const OFFSCREEN_ROW_MARGIN = "1200px 0px";

export function useOffscreenRows(bodyRef: RefObject<HTMLElement | null>, rows: unknown): void {
  const observerRef = useRef<IntersectionObserver | null>(null);

  useLayoutEffect(() => {
    const root = bodyRef.current?.closest(".task-chat-scroll-viewport");
    if (!root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting, boundingClientRect } of entries) {
        target.toggleAttribute("data-offscreen-row", !isIntersecting && boundingClientRect.height > 0);
      }
    }, { root, rootMargin: OFFSCREEN_ROW_MARGIN });
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, [bodyRef]);

  useLayoutEffect(() => {
    const observer = observerRef.current;
    if (!observer) return;
    for (const row of bodyRef.current?.querySelectorAll(":scope > [data-thread-anchor]") ?? []) observer.observe(row);
  }, [bodyRef, rows]);
}
