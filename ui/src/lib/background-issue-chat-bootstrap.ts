import type { QueryClient } from "@tanstack/react-query";
import {
  awaitEarlyAgentChatBootstrap,
  getInFlightEarlyAgentChatBootstrapPromise,
  hasActiveEarlyAgentChatBootstrap,
} from "@/lib/early-agent-chat-bootstrap";
import { whenPageSettles } from "@/lib/when-page-settles";
import { hasAgentChatPainted, whenAgentChatPainted } from "@/hooks/useChatInitialLoadSettled";

/**
 * Post-settle grace window for background chat-bootstrap warmups on `/chats`
 * routes (or right after an early agent-chat bootstrap) so background Recents
 * and conversation-list preloads never compete with initial chat load.
 */
export const CHAT_BACKGROUND_WARMUP_DEFER_MS = 2_500;

export type BackgroundBootstrapPriority = "page" | "sidebar";

export type BackgroundWarmupSource<TTarget> = {
  companyId: string;
  priority: BackgroundBootstrapPriority;
  deferMs?: number;
  waitForAgentChatPaint?: boolean;
  getTargets: () => readonly TTarget[];
};

type BackgroundWarmupState<TTarget> = {
  sources: Set<BackgroundWarmupSource<TTarget>>;
  cancelSettle: (() => void) | null;
  controllers: Set<AbortController>;
  stalledEarlyPromise: Promise<unknown> | null;
  agentChatPaintSettled: boolean;
};

export function createBackgroundWarmupScheduler<TTarget>(options: {
  earlyWaitDeadlineMs: number;
  runForSources: (
    queryClient: QueryClient,
    companyId: string,
    sources: ReadonlySet<BackgroundWarmupSource<TTarget>>,
    signal: AbortSignal,
  ) => Promise<void>;
}) {
  let backgroundWarmups = new WeakMap<QueryClient, Map<string, BackgroundWarmupState<TTarget>>>();
  const activeStates = new Set<BackgroundWarmupState<TTarget>>();

  function schedule(
    queryClient: QueryClient,
    source: BackgroundWarmupSource<TTarget>,
  ): () => void {
    let byCompany = backgroundWarmups.get(queryClient);
    if (!byCompany) backgroundWarmups.set(queryClient, byCompany = new Map());
    let state = byCompany.get(source.companyId);
    if (!state) {
      state = {
        sources: new Set(),
        cancelSettle: null,
        controllers: new Set(),
        stalledEarlyPromise: null,
        agentChatPaintSettled: false,
      };
      byCompany.set(source.companyId, state);
      activeStates.add(state);
    }
    state.sources.add(source);
    if (!state.cancelSettle) {
      const companyId = source.companyId;
      const currentState = state;
      const getPendingEarly = () => {
        const promise = getInFlightEarlyAgentChatBootstrapPromise();
        if (!promise || promise === currentState.stalledEarlyPromise) return null;
        return promise;
      };
      const dispatch = () => {
        currentState.cancelSettle = null;
        if (currentState.sources.size === 0) return;
        const controller = new AbortController();
        currentState.controllers.add(controller);
        void options
          .runForSources(queryClient, companyId, currentState.sources, controller.signal)
          .finally(() => {
            currentState.controllers.delete(controller);
          });
      };
      const armSettle = () => {
        if (currentState.sources.size === 0) {
          currentState.cancelSettle = null;
          return;
        }
        const needsAgentChatPaint =
          !currentState.agentChatPaintSettled &&
          !hasAgentChatPainted() &&
          Array.from(currentState.sources).some((registered) => registered.waitForAgentChatPaint);
        if (needsAgentChatPaint) {
          currentState.cancelSettle = whenAgentChatPainted(() => {
            currentState.agentChatPaintSettled = true;
            currentState.cancelSettle = null;
            if (currentState.sources.size === 0) return;
            armSettle();
          });
          return;
        }
        const inFlightEarly = getPendingEarly();
        if (inFlightEarly) {
          const waitController = new AbortController();
          currentState.cancelSettle = () => waitController.abort();
          void awaitEarlyAgentChatBootstrap(
            inFlightEarly,
            options.earlyWaitDeadlineMs,
            waitController.signal,
          ).then(
            (result) => {
              if (waitController.signal.aborted || currentState.sources.size === 0) return;
              if (result === "stalled") {
                currentState.stalledEarlyPromise = inFlightEarly;
              }
              armSettle();
            },
            () => {
              // Aborted on cleanup; leave cancelled.
            },
          );
          return;
        }
        currentState.cancelSettle = whenPageSettles(queryClient, () => {
          currentState.cancelSettle = null;
          if (currentState.sources.size === 0) return;
          if (getPendingEarly()) {
            armSettle();
            return;
          }
          let effectiveDeferMs = hasActiveEarlyAgentChatBootstrap() ? CHAT_BACKGROUND_WARMUP_DEFER_MS : 0;
          for (const registered of currentState.sources) {
            if (registered.deferMs && registered.deferMs > effectiveDeferMs) {
              effectiveDeferMs = registered.deferMs;
            }
          }
          if (effectiveDeferMs > 0) {
            const timer = setTimeout(() => {
              currentState.cancelSettle = null;
              if (currentState.sources.size === 0) return;
              if (
                (typeof document !== "undefined" && document.visibilityState !== "visible") ||
                queryClient.isFetching() > 0 ||
                getPendingEarly() !== null
              ) {
                armSettle();
                return;
              }
              dispatch();
            }, effectiveDeferMs);
            currentState.cancelSettle = () => clearTimeout(timer);
            return;
          }
          dispatch();
        });
      };
      armSettle();
    }
    return () => {
      state!.sources.delete(source);
      if (state!.sources.size > 0) return;
      state!.cancelSettle?.();
      state!.cancelSettle = null;
      for (const controller of state!.controllers) controller.abort();
      state!.controllers.clear();
      activeStates.delete(state!);
      byCompany?.delete(source.companyId);
    };
  }

  function reset() {
    for (const state of activeStates) {
      state.cancelSettle?.();
      state.cancelSettle = null;
      for (const controller of state.controllers) controller.abort();
      state.controllers.clear();
      state.sources.clear();
    }
    activeStates.clear();
    backgroundWarmups = new WeakMap();
  }

  return { schedule, reset };
}
