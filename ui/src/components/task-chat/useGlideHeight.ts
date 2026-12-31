import { useLayoutEffect, useRef, type RefObject } from "react";
import { motionTokenMs } from "./motion-tokens";

/**
 * Glides an element to its new height when `state` changes. Any scroller in
 * `clipRefs` is clipped for the glide, so a scrollbar never flashes while the
 * element is still shorter than its content.
 */
export function useGlideHeight({
  state,
  ref,
  clipRefs,
  fade = false,
  enabled,
}: {
  state: string;
  ref: RefObject<HTMLElement | null>;
  clipRefs?: readonly RefObject<HTMLElement | null>[];
  /** Fade the new content in as well. */
  fade?: boolean;
  enabled: boolean;
}) {
  // The observer runs after layout, so a layout effect still sees the height
  // from before the change without measuring on every render.
  const heightRef = useRef(0);
  const previousStateRef = useRef(state);
  const glideRef = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      heightRef.current = element.offsetHeight;
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      heightRef.current = 0;
    };
  }, [enabled, ref]);

  useLayoutEffect(() => {
    if (previousStateRef.current === state) return;
    previousStateRef.current = state;
    const element = ref.current;
    const from = heightRef.current;
    if (!enabled || !element || typeof element.animate !== "function" || from <= 0) return;
    // A second change can follow at once. A running glide would hide its real height.
    for (const animation of glideRef.current) animation.cancel();
    glideRef.current = [];
    const to = element.offsetHeight;
    const timing = {
      duration: motionTokenMs("--motion-duration-base"),
      easing: getComputedStyle(document.documentElement).getPropertyValue("--motion-ease-standard").trim() || "ease",
    };
    if (Math.abs(from - to) >= 1) {
      glideRef.current.push(element.animate([
        { height: `${from}px`, overflow: "clip" },
        { height: `${to}px`, overflow: "clip" },
      ], timing));
      for (const clip of clipRefs ?? []) {
        if (clip.current) glideRef.current.push(clip.current.animate([{ overflow: "clip" }, { overflow: "clip" }], timing));
      }
    }
    if (fade) glideRef.current.push(element.animate([{ opacity: 0.3 }, { opacity: 1 }], timing));
  });
}
