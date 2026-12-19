import { useContext, useEffect, useState } from "react";
import { UNSAFE_LocationContext } from "react-router-dom";

/** Matches `/:prefix/chats/:agentRef` and `/chats/:agentRef` (with optional trailing slash). */
const AGENT_CHAT_ROUTE_RE = /^\/(?:[^/]+\/)?chats\/[^/]+\/?$/;

/**
 * Safe upper bound for deferring non-critical chrome queries on an agent chat
 * load when conversation paint never signals (e.g. error or 404 route).
 */
export const CHAT_CHROME_SETTLE_MAX_WAIT_MS = 5_000;

let agentChatPainted = false;
const agentChatPaintListeners = new Set<() => void>();

export function isAgentChatRoute(pathname: string): boolean {
  return AGENT_CHAT_ROUTE_RE.test(pathname);
}

export function hasAgentChatPainted(): boolean {
  return agentChatPainted;
}

/**
 * Signal that the active agent chat conversation (`Conversation messages`) has
 * visibly committed on the current page load. Unblocks deferred non-critical
 * chrome/sidebar/browser/warmup queries on the next animation frame.
 */
export function markAgentChatPainted(): void {
  if (agentChatPainted) return;
  agentChatPainted = true;
  for (const listener of [...agentChatPaintListeners]) {
    listener();
  }
}

export function resetAgentChatPaintedForTest(): void {
  agentChatPainted = false;
  agentChatPaintListeners.clear();
}

/**
 * Invoke `callback` on the next animation frame after the active agent chat has
 * visibly committed/painted (or after `maxWaitMs` as a safety fallback).
 * Returns a cancel function.
 */
export function whenAgentChatPainted(
  callback: () => void,
  maxWaitMs = CHAT_CHROME_SETTLE_MAX_WAIT_MS,
): () => void {
  let frameId: number | null = null;
  let fallbackTimer: number | null = null;
  let cancelled = false;
  const finish = () => {
    if (cancelled) return;
    cancelled = true;
    agentChatPaintListeners.delete(scheduleNextFrame);
    if (frameId !== null) {
      window.cancelAnimationFrame(frameId);
      frameId = null;
    }
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    callback();
  };
  const scheduleNextFrame = () => {
    if (cancelled || frameId !== null) return;
    if (typeof window.requestAnimationFrame === "function") {
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        finish();
      });
    } else {
      finish();
    }
  };
  if (agentChatPainted) {
    scheduleNextFrame();
  } else {
    agentChatPaintListeners.add(scheduleNextFrame);
  }
  fallbackTimer = window.setTimeout(finish, maxWaitMs);
  return () => {
    cancelled = true;
    agentChatPaintListeners.delete(scheduleNextFrame);
    if (frameId !== null) window.cancelAnimationFrame(frameId);
    if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
  };
}

/**
 * Returns `false` on initial mount of an agent chat route (`/:prefix/chats/:agentRef`)
 * until the active conversation has visibly painted (`markAgentChatPainted()`, flipping
 * on the immediately following animation frame) or `maxWaitMs` elapses as a safety fallback,
 * so non-critical sidebar/chrome/browser/warmup queries never compete with first paint and
 * never stall for a fixed timeout after a fast paint. Returns `true` immediately on all
 * non-chat routes or once settled.
 */
export function useChatInitialLoadSettled(maxWaitMs = CHAT_CHROME_SETTLE_MAX_WAIT_MS): boolean {
  const locationContext = useContext(UNSAFE_LocationContext);
  const pathname = locationContext?.location?.pathname
    ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const onAgentChatRoute = isAgentChatRoute(pathname);
  const [settled, setSettled] = useState(() => !onAgentChatRoute || agentChatPainted);

  useEffect(() => {
    if (settled) return;
    if (!onAgentChatRoute) {
      setSettled(true);
      return;
    }
    return whenAgentChatPainted(() => setSettled(true), maxWaitMs);
  }, [onAgentChatRoute, settled, maxWaitMs]);

  return settled || !onAgentChatRoute;
}
