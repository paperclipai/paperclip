import { useLayoutEffect, useRef, type RefObject } from "react";
import { motionTokenMs } from "./motion-tokens";

interface FlipSnapshot {
  surfaceHeight: number;
  input: DOMRect | null;
  add: DOMRect | null;
  right: DOMRect | null;
}

function readCompactMotion() {
  const easing =
    typeof document !== "undefined"
      ? getComputedStyle(document.documentElement)
          .getPropertyValue("--motion-ease-out-expo")
          .trim() || "cubic-bezier(0.16, 1, 0.3, 1)"
      : "cubic-bezier(0.16, 1, 0.3, 1)";
  const flipDuration =
    typeof document !== "undefined"
      ? motionTokenMs("--motion-duration-base") || 240
      : 240;
  const sendDuration =
    typeof document !== "undefined"
      ? motionTokenMs("--motion-duration-fast") || 160
      : 160;
  const sendDelay =
    typeof document !== "undefined"
      ? motionTokenMs("--motion-cot-line-stagger") || 40
      : 40;
  return { easing, flipDuration, sendDuration, sendDelay };
}

function animateTranslateFlip(
  element: HTMLElement | null,
  before: DOMRect | null,
  after: DOMRect | null,
  duration: number,
  easing: string,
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
    { duration, easing },
  );
}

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

    const { easing, flipDuration, sendDuration, sendDelay } = readCompactMotion();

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
        { duration: flipDuration, easing },
      );
    }

    animateTranslateFlip(inputRef.current, before.input, afterInput, flipDuration, easing);
    animateTranslateFlip(addRef.current, before.add, afterAdd, flipDuration, easing);
    animateTranslateFlip(rightRef.current, before.right, afterRight, flipDuration, easing);

    if (!isCompact && sendRef.current && typeof sendRef.current.animate === "function") {
      sendRef.current.animate(
        [
          { opacity: 0, transform: "scale(0.82)" },
          { opacity: 1, transform: "scale(1)" },
        ],
        {
          duration: sendDuration,
          delay: sendDelay,
          easing,
          fill: "backwards",
        },
      );
    }
  }, [isCompact, reducedMotion, surfaceRef, inputRef, addRef, rightRef, sendRef]);

  return { captureSnapshot };
}
