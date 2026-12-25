import { useLayoutEffect, useRef, type RefObject } from "react";

interface FlipSnapshot {
  surfaceHeight: number;
  input: DOMRect | null;
  add: DOMRect | null;
  right: DOMRect | null;
}

const COMPACT_FLIP_DURATION_MS = 240;
const COMPACT_FLIP_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

function animateTranslateFlip(
  element: HTMLElement | null,
  before: DOMRect | null,
  after: DOMRect | null,
) {
  if (!element || !before || !after || typeof element.animate !== "function") return;
  const dx = before.left - after.left;
  const dy = before.top - after.top;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
  element.animate(
    [
      { transform: `translate(${dx}px, ${dy}px)` },
      { transform: "translate(0, 0)" },
    ],
    { duration: COMPACT_FLIP_DURATION_MS, easing: COMPACT_FLIP_EASING },
  );
}

/**
 * Smoothly FLIP-animates the task composer surface and its three primary slots
 * (+ button, editor input, right-side agent/action controls) between the
 * single-line empty bar and the full two-row composer.
 */
export function useCompactComposerFlip({
  isCompact,
  reducedMotion,
  surfaceRef,
  inputRef,
  addRef,
  rightRef,
  sendRef,
}: {
  isCompact: boolean;
  reducedMotion: boolean;
  surfaceRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLDivElement | null>;
  addRef: RefObject<HTMLDivElement | null>;
  rightRef: RefObject<HTMLDivElement | null>;
  sendRef: RefObject<HTMLButtonElement | null>;
}) {
  const prevCompactRef = useRef(isCompact);
  const snapshotRef = useRef<FlipSnapshot | null>(null);

  function captureSnapshot() {
    const surface = surfaceRef.current;
    if (!surface) return;
    snapshotRef.current = {
      surfaceHeight: surface.getBoundingClientRect().height,
      input: inputRef.current?.getBoundingClientRect() ?? null,
      add: addRef.current?.getBoundingClientRect() ?? null,
      right: rightRef.current?.getBoundingClientRect() ?? null,
    };
  }

  useLayoutEffect(() => {
    const wasCompact = prevCompactRef.current;
    prevCompactRef.current = isCompact;

    const surface = surfaceRef.current;
    if (!surface) return;

    const afterSurfaceHeight = surface.getBoundingClientRect().height;
    const afterInput = inputRef.current?.getBoundingClientRect() ?? null;
    const afterAdd = addRef.current?.getBoundingClientRect() ?? null;
    const afterRight = rightRef.current?.getBoundingClientRect() ?? null;

    const before = snapshotRef.current;
    snapshotRef.current = {
      surfaceHeight: afterSurfaceHeight,
      input: afterInput,
      add: afterAdd,
      right: afterRight,
    };

    if (wasCompact === isCompact || reducedMotion || !before) return;

    if (
      typeof surface.animate === "function" &&
      before.surfaceHeight > 0 &&
      afterSurfaceHeight > 0 &&
      Math.abs(before.surfaceHeight - afterSurfaceHeight) >= 1
    ) {
      surface.animate(
        [
          { height: `${before.surfaceHeight}px`, overflow: "hidden" },
          { height: `${afterSurfaceHeight}px`, overflow: "hidden" },
        ],
        { duration: COMPACT_FLIP_DURATION_MS, easing: COMPACT_FLIP_EASING },
      );
    }

    animateTranslateFlip(inputRef.current, before.input, afterInput);
    animateTranslateFlip(addRef.current, before.add, afterAdd);
    animateTranslateFlip(rightRef.current, before.right, afterRight);

    if (!isCompact && sendRef.current && typeof sendRef.current.animate === "function") {
      sendRef.current.animate(
        [
          { opacity: 0, transform: "scale(0.82)" },
          { opacity: 1, transform: "scale(1)" },
        ],
        {
          duration: 200,
          delay: 40,
          easing: COMPACT_FLIP_EASING,
          fill: "backwards",
        },
      );
    }
  }, [isCompact, reducedMotion, surfaceRef, inputRef, addRef, rightRef, sendRef]);

  return { captureSnapshot };
}
