import { useLayoutEffect, useRef } from "react";

function bindMobileVisualViewport(shell: HTMLElement, viewport: VisualViewport) {
  const restoreDocumentPosition = () => {
    if (viewport.scale !== 1 || shell.dataset.keyboardOpen !== "true" || !shell.querySelector("[data-task-chat-shell]")) return;
    const page = document.scrollingElement ?? document.documentElement;
    if (page.scrollTop !== 0) page.scrollTop = 0;
  };
  const revealQuestionField = () => {
    if (shell.dataset.mobile !== "true" || shell.dataset.keyboardOpen !== "true") return;
    const field = document.activeElement;
    if (field instanceof HTMLElement && shell.contains(field) && field.closest(".tc-question-page")
      && field.matches("input, textarea, [contenteditable='true']")) {
      field.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };
  let previousHeight: number | undefined;
  const update = () => {
    if (viewport.scale !== 1) {
      delete shell.dataset.keyboardOpen;
      return;
    }
    if (!Number.isFinite(viewport.height) || viewport.height <= 0) return;
    // Read geometry before writing styles, avoiding a forced layout after our
    // own height update. Nothing here subscribes to input or thread updates.
    const keyboardOpen = document.documentElement.clientHeight - viewport.height > 120;
    shell.style.setProperty("--mobile-chat-viewport-height", `${viewport.height}px`);
    // innerHeight can shrink with visualViewport on iOS, so it is not the
    // keyboard-closed baseline. The layout viewport remains stable.
    if (keyboardOpen) {
      shell.dataset.keyboardOpen = "true";
    } else {
      delete shell.dataset.keyboardOpen;
    }
    if (viewport.height !== previousHeight) revealQuestionField();
    previousHeight = viewport.height;
    restoreDocumentPosition();
  };
  update();
  shell.addEventListener("focusin", revealQuestionField);
  viewport.addEventListener("resize", update);
  window.addEventListener("resize", update);
  // Safari can apply its pre-keyboard focus pan AFTER the resize. The fixed
  // document is not a scroll surface. Listen without capture so scrolls in
  // the message list/editor never reach this fallback.
  document.addEventListener("scroll", restoreDocumentPosition);
  return () => {
    shell.removeEventListener("focusin", revealQuestionField);
    viewport.removeEventListener("resize", update);
    window.removeEventListener("resize", update);
    document.removeEventListener("scroll", restoreDocumentPosition);
    shell.style.removeProperty("--mobile-chat-viewport-height");
    delete shell.dataset.keyboardOpen;
  };
}

/** Size a mobile conversation shell or portalled task sheet to the live visual
 * viewport, never translating it with Safari's pan. CSS owns the fixed shell
 * and its flex layout; messages own their scrolling. */
export function useMobileVisualViewportElement(shell: HTMLElement | null, enabled: boolean) {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!enabled || !shell || !viewport) return;
    return bindMobileVisualViewport(shell, viewport);
  }, [shell, enabled]);
}

export function useMobileVisualViewport(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const shell = ref.current;
    const viewport = window.visualViewport;
    if (!enabled || !shell || !viewport) return;
    return bindMobileVisualViewport(shell, viewport);
  }, [enabled]);
  return ref;
}
