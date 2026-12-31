import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isUuidLike, type Issue } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

type Seen = { id: string; at: number };
type ChatReadController = {
  seen: (message: Seen) => void;
  scheduleFrameCheck: (check: () => void, candidateId?: string) => () => void;
  observeIntersection: (viewport: Element | null, element: Element, check: () => void) => () => void;
  observeInertReveal: (inertElement: Element, check: () => void) => () => void;
};
const READ_RETRY_DELAYS = [500, 1_500];
const ChatReadContext = createContext<ChatReadController | null>(null);

function parseReadTimestamp(value: Date | string | number | null | undefined): number {
  if (value == null) return -Infinity;
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : -Infinity;
}

export function AgentChatReadProvider({
  issueId,
  companyId,
  userId,
  initialLastReadAt,
  isUnreadForMe,
  children,
}: {
  issueId?: string;
  companyId: string;
  userId: string | null;
  initialLastReadAt?: Date | string | number | null;
  isUnreadForMe?: boolean;
  children: ReactNode;
}) {
  const client = useQueryClient();
  const [error, setError] = useState(false);
  const parsedInitialReadAt = parseReadTimestamp(initialLastReadAt);
  const isUnreadRef = useRef(isUnreadForMe);
  isUnreadRef.current = isUnreadForMe;
  const scope = useMemo(
    () => ({
      active: true,
      pending: null as Seen | null,
      seenIds: new Set<string>(),
      initialCandidateIds: new Set<string>(),
      initialCommitSealed: false,
      initialReadAt: parsedInitialReadAt,
      initialFrameSettled: false,
      sentAt: parsedInitialReadAt,
      busy: false,
      failures: 0,
      exhausted: false,
      retryableExhausted: false,
      retryTimer: null as ReturnType<typeof setTimeout> | null,
      frameId: null as number | null,
      flushFrameId: null as number | null,
      settleFrameId: null as number | null,
      frameChecks: new Set<() => void>(),
      observers: new WeakMap<Element, { observer: IntersectionObserver; targets: Map<Element, () => void> }>(),
      inertObservers: new Map<Element, { observer: MutationObserver; checks: Set<() => void> }>(),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [issueId, companyId, userId],
  );
  if (parsedInitialReadAt > scope.initialReadAt && scope.pending === null && !scope.busy) {
    scope.initialReadAt = parsedInitialReadAt;
    scope.sentAt = Math.max(scope.sentAt, parsedInitialReadAt);
  }
  const flush = useCallback(async function flush(): Promise<void> {
    if (!issueId || !scope.active || scope.busy || scope.retryTimer !== null || scope.exhausted) return;
    scope.busy = true;
    try {
      while (scope.active && scope.pending) {
        const next = scope.pending;
        let receipt: { id?: string; lastReadAt?: Date | string } | undefined;
        try {
          receipt = await issuesApi.markRead(issueId, next.id);
        } catch (cause) {
          if (!scope.active) return;
          const retryable = !(cause instanceof ApiError) || cause.status === 408 || cause.status === 429 || cause.status >= 500;
          const delay = READ_RETRY_DELAYS[scope.failures];
          if (retryable && delay !== undefined) {
            scope.failures += 1;
            scope.retryTimer = setTimeout(() => { scope.retryTimer = null; void flush(); },
              Math.max(delay, cause instanceof ApiError ? cause.retryAfterMs ?? 0 : 0));
          } else {
            scope.exhausted = true;
            scope.retryableExhausted = retryable;
            setError(true);
          }
          return;
        }
        if (!scope.active) return;
        if (scope.pending?.id === next.id) scope.pending = null;
        const confirmedAt = Math.max(next.at, parseReadTimestamp(receipt?.lastReadAt));
        scope.sentAt = Math.max(scope.sentAt, confirmedAt);
        scope.failures = 0;
        setError(false);
        const confirmedMs = Number.isFinite(confirmedAt) ? confirmedAt : Date.now();
        let uncoveredNewerReply = false;
        const patchChatRead = (chat: Issue): Issue => {
          const latestExternalMs = parseReadTimestamp(chat.lastExternalCommentAt);
          const nextTouchMs = Math.max(parseReadTimestamp(chat.myLastTouchAt), confirmedMs);
          const nextTouchAt = new Date(Number.isFinite(nextTouchMs) ? nextTouchMs : confirmedMs);
          if (Number.isFinite(latestExternalMs) && latestExternalMs > confirmedMs) {
            uncoveredNewerReply = true;
            return { ...chat, myLastTouchAt: nextTouchAt };
          }
          return { ...chat, isUnreadForMe: false, unreadMessageCount: 0, myLastTouchAt: nextTouchAt };
        };
        client.setQueryData<Issue[]>(queryKeys.agentChats.list(companyId, userId), (previous) =>
          previous?.map((chat) => (chat.id === issueId ? patchChatRead(chat) : chat)),
        );
        client.setQueriesData<Issue | null>({ queryKey: ["agent-chat", companyId, userId] }, (previous) =>
          previous && previous.id === issueId ? patchChatRead(previous) : previous,
        );
        if (uncoveredNewerReply) {
          void client.invalidateQueries({ queryKey: queryKeys.agentChats.list(companyId, userId) });
        }
      }
    } finally { scope.busy = false; }
  }, [issueId, companyId, userId, client, scope]);
  const scheduleFlush = useCallback(() => {
    if (scope.busy || scope.retryTimer !== null || scope.flushFrameId !== null) return;
    scope.flushFrameId = requestAnimationFrame(() => {
      scope.flushFrameId = null;
      void flush();
    });
  }, [scope, flush]);
  const scheduleInitialSettle = useCallback(() => {
    if (scope.initialFrameSettled || scope.settleFrameId !== null) return;
    scope.settleFrameId = requestAnimationFrame(() => {
      scope.settleFrameId = null;
      scope.initialFrameSettled = true;
    });
  }, [scope]);
  useEffect(() => {
    scope.active = true;
    scope.initialCommitSealed = true;
    if (scope.initialCandidateIds.size === 0) {
      scope.initialFrameSettled = true;
    }
    setError(false);
    if (scope.pending) {
      scope.exhausted = false;
      scope.failures = 0;
      scheduleFlush();
    }
    return () => {
      scope.active = false;
      if (scope.retryTimer !== null) { clearTimeout(scope.retryTimer); scope.retryTimer = null; }
      if (scope.frameId !== null) { cancelAnimationFrame(scope.frameId); scope.frameId = null; }
      if (scope.flushFrameId !== null) { cancelAnimationFrame(scope.flushFrameId); scope.flushFrameId = null; }
      if (scope.settleFrameId !== null) { cancelAnimationFrame(scope.settleFrameId); scope.settleFrameId = null; }
      scope.frameChecks.clear();
      for (const entry of scope.inertObservers.values()) {
        entry.observer.disconnect();
        entry.checks.clear();
      }
      scope.inertObservers.clear();
    };
  }, [scope, scheduleFlush]);
  useEffect(() => {
    const retry = () => {
      if (document.visibilityState !== "visible" || !scope.active || !scope.exhausted || !scope.retryableExhausted || !scope.pending) return;
      scope.exhausted = false;
      scope.retryableExhausted = false;
      scope.failures = 0;
      setError(false);
      void flush();
    };
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [scope, flush]);
  const seen = useCallback((message: Seen) => {
    if (!issueId || !scope.active || scope.seenIds.has(message.id) || message.at < scope.sentAt) return;
    const coveredByInitialReadState =
      message.at <= scope.initialReadAt ||
      (!scope.initialFrameSettled &&
        isUnreadRef.current === false &&
        scope.initialReadAt === -Infinity &&
        scope.initialCandidateIds.has(message.id));
    scheduleInitialSettle();
    if (coveredByInitialReadState) {
      scope.seenIds.add(message.id);
      scope.sentAt = Math.max(scope.sentAt, message.at);
      return;
    }
    scope.seenIds.add(message.id);
    if (!scope.pending || message.at >= scope.pending.at) scope.pending = message;
    if (scope.exhausted) { scope.exhausted = false; scope.retryableExhausted = false; scope.failures = 0; setError(false); }
    scheduleFlush();
  }, [issueId, scope, scheduleFlush, scheduleInitialSettle]);
  const scheduleFrameCheck = useCallback((check: () => void, candidateId?: string) => {
    if (candidateId && !scope.initialCommitSealed) {
      scope.initialCandidateIds.add(candidateId);
    }
    scope.frameChecks.add(check);
    if (scope.frameId === null) {
      scope.frameId = requestAnimationFrame(() => {
        scope.frameId = null;
        const batch = [...scope.frameChecks];
        scope.frameChecks.clear();
        for (const fn of batch) fn();
      });
    }
    return () => {
      scope.frameChecks.delete(check);
      if (scope.frameChecks.size === 0 && scope.frameId !== null) {
        cancelAnimationFrame(scope.frameId);
        scope.frameId = null;
      }
    };
  }, [scope]);
  const observeIntersection = useCallback((viewport: Element | null, element: Element, check: () => void) => {
    if (!viewport || typeof IntersectionObserver === "undefined") return () => {};
    let entry = scope.observers.get(viewport);
    if (!entry) {
      const targets = new Map<Element, () => void>();
      const observer = new IntersectionObserver((records) => {
        for (const record of records) targets.get(record.target)?.();
      }, { root: viewport });
      entry = { observer, targets };
      scope.observers.set(viewport, entry);
    }
    entry.targets.set(element, check);
    entry.observer.observe(element);
    return () => {
      const current = scope.observers.get(viewport);
      if (!current) return;
      current.targets.delete(element);
      current.observer.unobserve(element);
      if (current.targets.size === 0) {
        current.observer.disconnect();
        scope.observers.delete(viewport);
      }
    };
  }, [scope]);
  const observeInertReveal = useCallback((inertElement: Element, check: () => void) => {
    if (typeof MutationObserver === "undefined") return () => {};
    let entry = scope.inertObservers.get(inertElement);
    if (!entry) {
      const checks = new Set<() => void>();
      const observer = new MutationObserver(() => {
        if (inertElement.hasAttribute("inert")) return;
        const current = scope.inertObservers.get(inertElement);
        if (!current) return;
        current.observer.disconnect();
        scope.inertObservers.delete(inertElement);
        for (const fn of current.checks) scheduleFrameCheck(fn);
        current.checks.clear();
      });
      observer.observe(inertElement, { attributes: true, attributeFilter: ["inert"] });
      entry = { observer, checks };
      scope.inertObservers.set(inertElement, entry);
    }
    entry.checks.add(check);
    return () => {
      const current = scope.inertObservers.get(inertElement);
      if (!current) return;
      current.checks.delete(check);
      if (current.checks.size === 0) {
        current.observer.disconnect();
        scope.inertObservers.delete(inertElement);
      }
    };
  }, [scope, scheduleFrameCheck]);
  const controller = useMemo<ChatReadController | null>(
    () => (issueId ? { seen, scheduleFrameCheck, observeIntersection, observeInertReveal } : null),
    [issueId, seen, scheduleFrameCheck, observeIntersection, observeInertReveal],
  );
  return <ChatReadContext.Provider value={controller}>
    {error && <p role="alert" className="text-sm text-destructive">Couldn’t mark this chat read.</p>}
    {children}
  </ChatReadContext.Provider>;
}

export function useAgentChatRead(id: string, createdAt: string | undefined, enabled: boolean) {
  const controller = useContext(ChatReadContext);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!controller || !enabled || !element || !isUuidLike(id) || !createdAt) return;
    const at = new Date(createdAt).getTime();
    if (!Number.isFinite(at)) return;
    const viewport = element.closest<HTMLElement>(".task-chat-scroll-viewport");
    let unobserveInert: (() => void) | null = null;
    const check = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus() || !viewport) return;
      const inertAncestor = viewport.closest("[inert]");
      if (inertAncestor) {
        unobserveInert?.();
        unobserveInert = controller.observeInertReveal(inertAncestor, check);
        return;
      }
      if (unobserveInert) {
        unobserveInert();
        unobserveInert = null;
      }
      if (element.closest("[data-offscreen-row]")) return;
      if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 1) return;
      const message = element.getBoundingClientRect(), bounds = viewport.getBoundingClientRect();
      if (message.height > 0 && message.bottom <= bounds.bottom + 1 && message.bottom > bounds.top) controller.seen({ id, at });
    };
    const unobserve = controller.observeIntersection(viewport, element, check);
    viewport?.addEventListener("scroll", check, { passive: true });
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    const cancelFrame = controller.scheduleFrameCheck(check, id);
    return () => {
      cancelFrame(); unobserve(); unobserveInert?.();
      viewport?.removeEventListener("scroll", check);
      document.removeEventListener("visibilitychange", check); window.removeEventListener("focus", check);
    };
  }, [controller, id, createdAt, enabled]);
  return ref;
}
