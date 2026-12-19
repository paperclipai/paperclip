import { useContext, useEffect, useState } from "react";
import { UNSAFE_LocationContext } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { whenPageSettles } from "@/lib/when-page-settles";

/** Matches `/:prefix/chats/:agentRef` and `/chats/:agentRef` (with optional trailing slash). */
const AGENT_CHAT_ROUTE_RE = /^\/(?:[^/]+\/)?chats\/[^/]+\/?$/;

/** Upper bound for deferring non-critical chrome queries on an agent chat load. */
export const CHAT_CHROME_SETTLE_MAX_WAIT_MS = 1_500;

export function isAgentChatRoute(pathname: string): boolean {
  return AGENT_CHAT_ROUTE_RE.test(pathname);
}

/**
 * Returns `false` on initial mount of an agent chat route (`/:prefix/chats/:agentRef`)
 * until the page has painted and its primary reads have settled (or `maxWaitMs` elapses),
 * so non-critical sidebar/chrome/browser queries do not compete with the active chat's
 * first-paint reads. Returns `true` immediately on all non-chat routes or once settled.
 */
export function useChatInitialLoadSettled(maxWaitMs = CHAT_CHROME_SETTLE_MAX_WAIT_MS): boolean {
  const queryClient = useQueryClient();
  const locationContext = useContext(UNSAFE_LocationContext);
  const pathname = locationContext?.location?.pathname
    ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const onAgentChatRoute = isAgentChatRoute(pathname);
  const [settled, setSettled] = useState(() => !onAgentChatRoute);

  useEffect(() => {
    if (settled) return;
    if (!onAgentChatRoute) {
      setSettled(true);
      return;
    }
    const done = () => setSettled(true);
    const cancel = whenPageSettles(queryClient, done);
    const timer = window.setTimeout(done, maxWaitMs);
    return () => {
      cancel();
      window.clearTimeout(timer);
    };
  }, [queryClient, onAgentChatRoute, settled, maxWaitMs]);

  return settled || !onAgentChatRoute;
}
