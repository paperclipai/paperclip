import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { isKeyboardShortcutTextInputTarget } from "@/lib/keyboardShortcuts";

function transcriptPath(pathname: string) {
  return /^\/[^/]+\/(?:issues|chats)\/[^/]+\/?$/i.test(pathname) ? pathname.replace(/\/$/, "") : null;
}

function createTranscriptEntry(path: string) {
  let active = false;
  let keyboardOpened = false;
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

    const focusMarker = keyboardOpened ? "keyboardEntryFocus" : "silentTaskFocus";
    element.dataset[focusMarker] = "true";
    element.focus({ preventScroll: true });
    if (doc.activeElement !== element) delete element.dataset[focusMarker];
  };
  return {
    activate(showKeyboardFocus: boolean) {
      active = true;
      keyboardOpened = showKeyboardFocus;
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
  const keyboardOpen = useRef<{ source: string; destination: string | null; timestamp: number } | null>(null);

  useLayoutEffect(() => {
    const clear = () => { keyboardOpen.current = null; };
    const captureEnter = (event: KeyboardEvent) => {
      clear();
      if (event.key !== "Enter" || event.repeat || event.isComposing || event.altKey || event.ctrlKey
        || event.metaKey || event.shiftKey || isKeyboardShortcutTextInputTarget(event.target)) return;
      const source = window.location.pathname;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      const destination = link?.origin === window.location.origin && (!link.target || link.target === "_self")
        ? transcriptPath(link.pathname) : null;
      if (destination || (!link && /^\/[^/]+\/issues\/?$/i.test(source))) {
        keyboardOpen.current = { source, destination, timestamp: performance.now() };
      }
    };
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    window.addEventListener("keydown", captureEnter, options);
    window.addEventListener("pointerdown", clear, options);
    window.addEventListener("wheel", clear, { ...options, passive: true });
    window.addEventListener("pagehide", clear, options);
    return () => controller.abort();
  }, []);

  useLayoutEffect(() => {
    const intent = keyboardOpen.current;
    keyboardOpen.current = null;
    const showKeyboardFocus = !!(path && intent && intent.source !== pathname
      && (!intent.destination || intent.destination === path) && performance.now() - intent.timestamp < 2_000);
    return entry?.activate(showKeyboardFocus);
  }, [entry, path, pathname]);
  return <TranscriptEntryFocus.Provider value={entry}>{children}</TranscriptEntryFocus.Provider>;
}

export function useTranscriptEntryFocus() {
  return useContext(TranscriptEntryFocus);
}
