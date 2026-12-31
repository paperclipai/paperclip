import { parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { motionMilliseconds } from "@/lib/onboarding-motion-tokens";
import { type ThreadScrollAnchor, threadScrollAnchorDelta } from "./scroll-anchor";
import { createContext, useContext } from "react";

export const TaskChatScrollNavigation = createContext<{
  key: string;
  restore: boolean;
  hash: string;
  pathname?: string;
  startAtTitle?: boolean;
} | null>(null);
export const TaskChatScrollReady = createContext(true);

/**
 * Find an element by ID within a specific root container. Falls back to a scoped
 * search when another pane (such as a coordinator chat beside a right-hand task
 * drawer) renders an element with the same ID earlier in DOM order.
 */
export function findElementByIdWithin(root: Element | null, id: string): HTMLElement | null {
  if (!root || !id) return null;
  const direct = document.getElementById(id);
  if (direct && root.contains(direct)) return direct;
  for (const candidate of root.querySelectorAll<HTMLElement>("[id]")) {
    if (candidate.id === id) return candidate;
  }
  return null;
}

/** Decision links name the conversation anchor separately from the artifact. */
export function taskChatHashAnchor(hash: string): string | null {
  const documentTarget = parseDocumentAnnotationHash(hash);
  if (documentTarget?.interactionId) return `interaction-${documentTarget.interactionId}`;
  if (documentTarget) return null;
  try { return hash ? decodeURIComponent(hash.slice(1).split("&")[0]!) : null; } catch { return null; }
}

const DEEP_LINK_HIGHLIGHT_TOKEN = "--motion-deep-link-highlight";
const deepLinkHighlightTimers = new WeakMap<HTMLElement, number>();

/** Briefly highlight a deep-linked message element without re-rendering the thread. */
export function highlightDeepLinkedMessage(target: HTMLElement): () => void {
  const existing = deepLinkHighlightTimers.get(target);
  if (existing !== undefined) window.clearTimeout(existing);
  delete target.dataset.deepLinkHighlighted;
  // Trigger reflow so re-linking the same message restarts the CSS highlight animation.
  void target.offsetWidth;
  target.dataset.deepLinkHighlighted = "true";
  const timer = window.setTimeout(() => {
    delete target.dataset.deepLinkHighlighted;
    deepLinkHighlightTimers.delete(target);
  }, motionMilliseconds(DEEP_LINK_HIGHLIGHT_TOKEN));
  deepLinkHighlightTimers.set(target, timer);
  return () => {
    if (deepLinkHighlightTimers.get(target) === timer) {
      window.clearTimeout(timer);
      deepLinkHighlightTimers.delete(target);
      delete target.dataset.deepLinkHighlighted;
    }
  };
}

/** Document navigation opens a pane without starting a new thread reading. */
export function taskChatScrollEntry(location: { key: string; hash: string; pathname: string; state: unknown }): { key: string; hash: string; pathname: string } {
  if (parseDocumentAnnotationHash(location.hash)?.interactionId) {
    return { key: location.key, hash: location.hash, pathname: location.pathname };
  }
  const saved = location.state && typeof location.state === "object" && "taskDocumentScrollEntry" in location.state
    ? location.state.taskDocumentScrollEntry : null;
  if (saved && typeof saved === "object" && "key" in saved && "hash" in saved && "pathname" in saved && saved.pathname === location.pathname && typeof saved.key === "string" && typeof saved.hash === "string") {
    return { key: saved.key, hash: saved.hash, pathname: location.pathname };
  }
  return { key: location.key, hash: location.hash, pathname: location.pathname };
}

// Scoped to browser-history entries, not issues: opening the same task from a
// new Inbox click starts at latest, while Back restores the previous reading.
const positions = new Map<string, { top: number; anchor: ThreadScrollAnchor | null; followBottom: boolean; startAtTitle: boolean }>();

export function useTaskChatScrollNavigation() {
  const navigation = useContext(TaskChatScrollNavigation);
  const ready = useContext(TaskChatScrollReady);
  // Native hash links can reuse React Router's history key. Keep those entries
  // separate so their POP event does not restore the previous hash's position.
  const positionKey = navigation ? JSON.stringify([navigation.key, navigation.hash]) : null;
  const saved = navigation?.restore && positionKey ? positions.get(positionKey) : undefined;
  const startAtTitle = saved
    ? saved.startAtTitle && !saved.followBottom
    : Boolean(navigation?.startAtTitle && !navigation.hash && !navigation.restore);
  return {
    startAtTitle,
    key: navigation?.key,
    hash: navigation?.hash,
    pathname: navigation?.pathname,
    ready,
    hasSavedPosition: Boolean(saved),
    initialPosition(root: Element, viewportTop: number, scrollTop: number, options?: { restore?: boolean }): number | null {
      if (!navigation) return null;
      if (options?.restore !== false && saved) {
        // A saved pixel offset goes stale when rotation changes text wrapping.
        // Bottom-follow needs no row measurements, even across navigation.
        if (saved.followBottom) return Math.max(0, root.scrollHeight - root.clientHeight);
        if (saved.anchor && [...root.querySelectorAll<HTMLElement>("[data-thread-anchor]")].some((row) => row.dataset.threadAnchor === saved.anchor?.id)) {
          return scrollTop + threadScrollAnchorDelta(root, saved.anchor, viewportTop);
        }
        return saved.top;
      }
      if (navigation.hash) {
        const id = taskChatHashAnchor(navigation.hash);
        const target = id ? findElementByIdWithin(root, id) : null;
        if (target) return scrollTop + target.getBoundingClientRect().top - viewportTop;
      }
      return startAtTitle ? 0 : null;
    },
    remember(top: number, anchor: ThreadScrollAnchor | null, followBottom: boolean) {
      if (!positionKey || !ready) return;
      positions.set(positionKey, { top, anchor, followBottom, startAtTitle });
      if (positions.size > 100) positions.delete(positions.keys().next().value!);
    },
  };
}
