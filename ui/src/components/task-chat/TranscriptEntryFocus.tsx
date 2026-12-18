import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from "react";

function transcriptPath(pathname: string) {
  return /^\/[^/]+\/(?:issues|chats)\/[^/]+\/?$/i.test(pathname) ? pathname.replace(/\/$/, "") : null;
}

function createTranscriptEntry(path: string) {
  let active = false;
  let settled = false;
  let candidate: HTMLDivElement | undefined;
  let stopWatching: (() => void) | undefined;
  const settle = () => {
    settled = true;
    stopWatching?.();
  };
  const focusIfReady = () => {
    const element = candidate;
    if (!active || settled || !element?.isConnected || element.closest("[inert]")) return;
    settle();

    const doc = element.ownerDocument;
    const previous = doc.activeElement;
    const activeLink = previous instanceof HTMLAnchorElement && previous.origin === doc.location.origin
      && transcriptPath(previous.pathname) === path;
    if ((previous && previous !== doc.body && previous !== doc.documentElement && previous !== doc.getElementById("main-content") && !activeLink)
      || doc.querySelector(':modal, [aria-modal="true"][data-state="open"]')) return;

    element.dataset.silentTaskFocus = "true";
    element.focus({ preventScroll: true });
    if (doc.activeElement !== element) delete element.dataset.silentTaskFocus;
  };
  return {
    activate() {
      active = true;
      focusIfReady();
      if (!settled) {
        const controller = new AbortController();
        const timer = window.setTimeout(settle, 10_000);
        stopWatching = () => {
          controller.abort();
          window.clearTimeout(timer);
        };
        const capture = { capture: true, signal: controller.signal };
        window.addEventListener("pointerdown", settle, capture);
        window.addEventListener("keydown", settle, capture);
        window.addEventListener("focusin", event => {
          if (event.target !== document.getElementById("main-content")) settle();
        }, capture);
        window.addEventListener("wheel", settle, { ...capture, passive: true });
      }
      return () => {
        active = false;
        stopWatching?.();
      };
    },
    register(element: HTMLDivElement, pathname: string, blocked: boolean) {
      if (transcriptPath(pathname) !== path || element.closest("[inert]")) return;
      if (blocked) { settle(); return; }
      candidate = element;
      focusIfReady();
      return () => {
        if (candidate === element) candidate = undefined;
      };
    },
  };
}

const TranscriptEntryFocus = createContext<ReturnType<typeof createTranscriptEntry> | null>(null);

export function TranscriptEntryFocusProvider({ pathname, children }: { pathname: string; children: ReactNode }) {
  const path = transcriptPath(pathname);
  const entry = useMemo(() => path ? createTranscriptEntry(path) : null, [path]);
  useLayoutEffect(() => entry?.activate(), [entry]);
  return <TranscriptEntryFocus.Provider value={entry}>{children}</TranscriptEntryFocus.Provider>;
}

export function useTranscriptEntryFocus() {
  return useContext(TranscriptEntryFocus);
}
