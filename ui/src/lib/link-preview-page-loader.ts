import type { QueryClient } from "@tanstack/react-query";
import {
  LINK_PREVIEW_BATCH_LIMIT,
  type LinkPreviewBatchResult,
  type LinkPreviewResult,
  type LinkPreviewState,
  type LinkPreviewTarget,
} from "@paperclipai/shared";
import { linkPreviewQueryOptions, type LinkPreviewLoader } from "./link-preview-query";
import { subscribeToQueryState } from "./query-cache-events";

export const MAX_PAGE_LINK_PREVIEWS = 200;
const PAGE_CONCURRENCY = 3;
const VIEWPORT_ROOT_MARGIN = "200px";
const SWR_FOLLOWUP_DELAY_MS = 2_000;

export type LinkPreviewRegistrationTarget = LinkPreviewTarget & {
  readonly knownState?: LinkPreviewState;
};

export function isTerminalLinkPreviewState(state: LinkPreviewState | undefined): state is "merged" | "closed" {
  return state === "merged" || state === "closed";
}

/**
 * Keeps an authoritative terminal `knownState` ("merged" or "closed") when a
 * cached preview still holds an older non-terminal state (such as "open").
 */
export function resolveLinkPreviewDisplayState(
  knownState: LinkPreviewState | undefined,
  previewState: LinkPreviewState | undefined,
): LinkPreviewState {
  if (isTerminalLinkPreviewState(knownState) && previewState && previewState !== knownState && !isTerminalLinkPreviewState(previewState)) {
    return knownState;
  }
  return previewState ?? knownState ?? "unknown";
}

function hasExpiredTerminalStateConflict(
  terminalKnownState: LinkPreviewState | undefined,
  saved: LinkPreviewResult | undefined,
): boolean {
  return Boolean(
    isTerminalLinkPreviewState(terminalKnownState)
      && saved
      && saved.maxAgeMs <= 0
      && saved.preview?.state
      && saved.preview.state !== terminalKnownState,
  );
}

type SharedViewportObserver = {
  observer: IntersectionObserver;
  callbacks: Map<Element, () => void>;
};

const sharedViewportObservers = new WeakMap<object, SharedViewportObserver>();

/**
 * Registers a link preview once its anchor enters within 200px of the viewport.
 * Falls back to immediate registration in environments without IntersectionObserver (such as JSDOM).
 */
export function observeLinkPreviewNearViewport(
  element: Element | null,
  register: () => () => void,
): () => void {
  const ObserverCtor = typeof IntersectionObserver !== "undefined" ? IntersectionObserver : undefined;
  if (!ObserverCtor || !element) {
    return register();
  }

  let unregister: (() => void) | undefined;
  let stopped = false;

  let shared = sharedViewportObservers.get(ObserverCtor);
  if (!shared) {
    const callbacks = new Map<Element, () => void>();
    const observer = new ObserverCtor(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting && entry.intersectionRatio <= 0) continue;
          const callback = callbacks.get(entry.target);
          if (!callback) continue;
          callbacks.delete(entry.target);
          observer.unobserve(entry.target);
          if (callbacks.size === 0) {
            observer.disconnect();
            sharedViewportObservers.delete(ObserverCtor);
          }
          callback();
        }
      },
      { rootMargin: VIEWPORT_ROOT_MARGIN },
    );
    shared = { observer, callbacks };
    sharedViewportObservers.set(ObserverCtor, shared);
  }

  const activeShared = shared;
  activeShared.callbacks.set(element, () => {
    if (stopped) return;
    unregister = register();
  });
  activeShared.observer.observe(element);

  return () => {
    stopped = true;
    if (activeShared.callbacks.delete(element)) {
      activeShared.observer.unobserve(element);
      if (activeShared.callbacks.size === 0) {
        activeShared.observer.disconnect();
        if (sharedViewportObservers.get(ObserverCtor) === activeShared) {
          sharedViewportObservers.delete(ObserverCtor);
        }
      }
    }
    unregister?.();
    unregister = undefined;
  };
}

export interface LinkPreviewPageEnvironment {
  loaded(): boolean;
  onLoad(callback: () => void): () => void;
  idle(callback: () => void): () => void;
}

export const browserLinkPreviewEnvironment: LinkPreviewPageEnvironment = {
  loaded: () => document.readyState === "complete" && document.visibilityState !== "hidden",
  onLoad: callback => {
    window.addEventListener("load", callback);
    document.addEventListener("visibilitychange", callback);
    return () => { window.removeEventListener("load", callback); document.removeEventListener("visibilitychange", callback); };
  },
  idle: callback => {
    // Let input, paint and the initial task requests finish. This is a one-shot
    // page event, not a recurring refresh loop.
    let cancel = () => {};
    const timer = setTimeout(() => {
      if (window.requestIdleCallback) {
        const id = window.requestIdleCallback(callback, { timeout: 2_000 });
        cancel = () => window.cancelIdleCallback(id);
      } else {
        const id = setTimeout(callback, 0);
        cancel = () => clearTimeout(id);
      }
    }, 500);
    return () => { clearTimeout(timer); cancel(); };
  },
};

type RegisteredLinkEntry = {
  target: LinkPreviewTarget;
  count: number;
  eagerCount: number;
  terminalKnownState?: LinkPreviewState;
  staleConflict: boolean;
  hydrated: boolean;
  attempted: boolean;
  swrFollowupAttempted: boolean;
};

/** One registry per authenticated company. Work is proportional to mounted unique links. */
export function createLinkPreviewPageLoader(client: QueryClient, context: LinkPreviewLoader & {
  readCached(targets: LinkPreviewTarget[]): Promise<LinkPreviewBatchResult>;
}, environment: LinkPreviewPageEnvironment = browserLinkPreviewEnvironment) {
  const links = new Map<string, RegisteredLinkEntry>();
  const pendingFollowups = new Set<string>();
  let disposed = false;
  let hydrationTimer: ReturnType<typeof setTimeout> | undefined;
  let followupTimer: ReturnType<typeof setTimeout> | undefined;
  let hydrating = false;
  let active = 0;
  let cancelIdle: (() => void) | undefined;

  const shouldRefreshOnIdle = (link: RegisteredLinkEntry) =>
    link.hydrated && !link.attempted && (link.eagerCount > 0 || link.staleConflict);

  function scheduleSwrFollowup(canonicalUrl: string) {
    if (disposed) return;
    const link = links.get(canonicalUrl);
    if (!link || link.swrFollowupAttempted) return;
    link.swrFollowupAttempted = true;
    pendingFollowups.add(canonicalUrl);
    if (followupTimer !== undefined) return;
    followupTimer = setTimeout(() => {
      followupTimer = undefined;
      if (disposed) {
        pendingFollowups.clear();
        return;
      }
      const urls = [...pendingFollowups];
      pendingFollowups.clear();
      const targets: LinkPreviewTarget[] = [];
      for (const url of urls) {
        const mounted = links.get(url);
        if (mounted) targets.push(mounted.target);
      }
      if (!targets.length) return;
      const startedAt = Date.now();
      for (let i = 0; i < targets.length; i += LINK_PREVIEW_BATCH_LIMIT) {
        const batchTargets = targets.slice(i, i + LINK_PREVIEW_BATCH_LIMIT);
        void context.readCached(batchTargets).then(({ results }) => {
          if (disposed) return;
          for (const target of batchTargets) {
            if (!links.has(target.canonicalUrl)) continue;
            const saved = results[target.canonicalUrl];
            if (!saved) continue;
            const options = linkPreviewQueryOptions(context, target);
            const state = client.getQueryState<LinkPreviewResult>(options.queryKey);
            if (state?.fetchStatus !== "fetching" && (!state || state.dataUpdatedAt <= startedAt)
              && (!state?.data || state.dataUpdatedAt + state.data.maxAgeMs <= Date.now() + saved.maxAgeMs)) {
              client.setQueryData(options.queryKey, saved);
            }
          }
        }).catch(() => {});
      }
    }, SWR_FOLLOWUP_DELAY_MS);
  }

  const busy = () => client.isFetching({ predicate: query => query.queryKey[0] !== "link-preview" }) > 0;
  function scheduleIdle() {
    if (disposed || cancelIdle || hydrating || active >= PAGE_CONCURRENCY || !environment.loaded()
      || ![...links.values()].some(shouldRefreshOnIdle) || busy()) return;
    cancelIdle = environment.idle(() => {
      cancelIdle = undefined;
      if (disposed || !environment.loaded() || busy()) return;
      for (const link of links.values()) {
        if (!shouldRefreshOnIdle(link)) continue;
        if (active >= PAGE_CONCURRENCY) break;
        link.attempted = true;
        active++;
        void client.fetchQuery(linkPreviewQueryOptions(context, link.target)).catch(() => {}).finally(() => { active--; scheduleIdle(); });
      }
    });
  }
  function scheduleHydration() {
    if (disposed || hydrating || hydrationTimer !== undefined) return;
    hydrationTimer = setTimeout(() => {
      hydrationTimer = undefined;
      for (const link of links.values()) {
        if (!link.hydrated) {
          const existing = client.getQueryData<LinkPreviewResult>(linkPreviewQueryOptions(context, link.target).queryKey);
          if (existing !== undefined) {
            link.hydrated = true;
            if (hasExpiredTerminalStateConflict(link.terminalKnownState, existing)) {
              link.staleConflict = true;
            }
          }
        }
      }
      const batch: RegisteredLinkEntry[] = [];
      let bytes = 0;
      for (const link of links.values()) {
        if (link.hydrated) continue;
        const size = encodeURIComponent(link.target.canonicalUrl).length + 5;
        if (batch.length >= LINK_PREVIEW_BATCH_LIMIT || bytes + size > 6_000) break;
        batch.push(link); bytes += size;
      }
      if (!batch.length) { scheduleIdle(); return; }
      hydrating = true;
      const startedAt = Date.now();
      for (const link of batch) link.hydrated = true;
      const targets = batch.map(link => link.target);
      // A renderer can remount while a batch is pending. Keep the read on the
      // shared client so both lifetimes reuse the same HTTP request.
      void client.fetchQuery({
        queryKey: ["link-preview", context.companyId, context.userId, "cached-batch", targets.map(target => target.canonicalUrl).sort()],
        queryFn: () => context.readCached(targets), staleTime: 0, gcTime: 0,
        retry: false, // query-error-ok: Optional hydration must settle within one deadline so idle enrichment can continue when the cache is unavailable.
      }).then(({ results }) => {
        if (disposed) return;
        for (const link of batch) {
          const mounted = links.get(link.target.canonicalUrl);
          if (!mounted) continue;
          mounted.hydrated = true;
          const options = linkPreviewQueryOptions(context, link.target);
          const state = client.getQueryState<LinkPreviewResult>(options.queryKey);
          const saved = results[link.target.canonicalUrl];
          if (hasExpiredTerminalStateConflict(mounted.terminalKnownState, saved)) {
            mounted.staleConflict = true;
          }
          // Never replace a hover result that arrived during the database read.
          if (saved && state?.fetchStatus !== "fetching" && (!state || state.dataUpdatedAt <= startedAt)
            && (!state?.data || state.dataUpdatedAt + state.data.maxAgeMs <= Date.now() + saved.maxAgeMs)) {
            client.setQueryData(options.queryKey, saved);
          }
        }
      }).catch(() => {}).finally(() => {
        hydrating = false;
        scheduleHydration();
        scheduleIdle();
      });
    }, 0);
  }
  const unsubscribe = subscribeToQueryState(client, event => {
    if (event.query.queryKey[0] !== "link-preview") {
      if (event.type === "removed" || event.query.state.fetchStatus !== "fetching") scheduleIdle();
      return;
    }
    if (
      event.type === "updated"
      && event.action.type === "success"
      && event.query.queryKey.length === 4
      && event.query.queryKey[1] === context.companyId
      && event.query.queryKey[2] === context.userId
      && typeof event.query.queryKey[3] === "string"
    ) {
      const data = event.query.state.data as LinkPreviewResult | undefined;
      if (data?.preview && data.maxAgeMs <= 0) {
        scheduleSwrFollowup(event.query.queryKey[3]);
      }
    }
  });
  const offLoad = environment.onLoad(scheduleIdle);
  return {
    register(rawTarget: LinkPreviewRegistrationTarget) {
      const { knownState, ...cleanTarget } = rawTarget;
      const eager = !isTerminalLinkPreviewState(knownState);
      let link = links.get(cleanTarget.canonicalUrl);
      if (!link && links.size < MAX_PAGE_LINK_PREVIEWS) {
        link = {
          target: cleanTarget,
          count: 0,
          eagerCount: 0,
          staleConflict: false,
          hydrated: false,
          attempted: false,
          swrFollowupAttempted: false,
        };
        links.set(cleanTarget.canonicalUrl, link);
      }
      if (!link) return () => {};
      link.count++;
      if (eager) {
        link.eagerCount++;
      } else if (isTerminalLinkPreviewState(knownState)) {
        link.terminalKnownState = knownState;
        const existing = client.getQueryData<LinkPreviewResult>(linkPreviewQueryOptions(context, cleanTarget).queryKey);
        if (hasExpiredTerminalStateConflict(knownState, existing)) {
          link.staleConflict = true;
        }
      }
      scheduleHydration();
      if (shouldRefreshOnIdle(link)) scheduleIdle();
      return () => {
        if (eager && link.eagerCount > 0) link.eagerCount--;
        if (--link.count === 0) {
          links.delete(cleanTarget.canonicalUrl);
          pendingFollowups.delete(cleanTarget.canonicalUrl);
          if (pendingFollowups.size === 0 && followupTimer !== undefined) {
            clearTimeout(followupTimer);
            followupTimer = undefined;
          }
        }
        if (!links.size) { cancelIdle?.(); cancelIdle = undefined; }
      };
    },
    dispose() {
      disposed = true;
      clearTimeout(hydrationTimer);
      clearTimeout(followupTimer);
      followupTimer = undefined;
      pendingFollowups.clear();
      cancelIdle?.();
      unsubscribe(); offLoad(); links.clear();
    },
  };
}
