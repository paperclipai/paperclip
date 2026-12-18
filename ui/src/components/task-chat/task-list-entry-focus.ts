import type { MouseEvent } from "react";

interface PendingTaskEntryFocus {
  pathname: string;
  source: HTMLAnchorElement;
  cancel: () => void;
}

let pending: PendingTaskEntryFocus | undefined;

export function requestTaskListEntryFocus(event: Pick<MouseEvent<HTMLAnchorElement>,
  "currentTarget" | "defaultPrevented" | "button" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">) {
  const source = event.currentTarget;
  if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey
    || event.metaKey || event.shiftKey || (source.target && source.target !== "_self")
    || source.origin !== window.location.origin || source.search || source.hash) return;

  pending?.cancel();
  const controller = new AbortController();
  const cancel = () => {
    controller.abort();
    window.clearTimeout(timeout);
    if (pending?.cancel === cancel) pending = undefined;
  };
  const timeout = window.setTimeout(cancel, 10_000);
  pending = { pathname: source.pathname, source, cancel };

  const capture = { capture: true, signal: controller.signal };
  window.addEventListener("pointerdown", cancel, capture);
  window.addEventListener("keydown", cancel, capture);
  window.addEventListener("wheel", cancel, { ...capture, passive: true });
  window.addEventListener("focusin", (next) => {
    if (next.target !== source) cancel();
  }, capture);
  window.addEventListener("pagehide", cancel, { signal: controller.signal });
}

export function focusTaskListEntry(pathname: string, transcript: HTMLDivElement) {
  const intent = pending;
  if (!intent || intent.pathname !== pathname || transcript.closest("[inert]")) return false;
  intent.cancel();

  const doc = transcript.ownerDocument;
  const focused = doc.activeElement;
  if ((focused && focused !== doc.body && focused !== doc.documentElement && focused !== intent.source)
    || doc.querySelector(':modal, [aria-modal="true"][data-state="open"]')) return false;

  transcript.focus({ preventScroll: true });
  return doc.activeElement === transcript;
}
