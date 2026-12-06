import type { InvalidateOptions, InvalidateQueryFilters, QueryClient } from "@tanstack/react-query";
import type { LiveEvent } from "@paperclipai/shared";
import {
  classifyInboxMineActivityRefresh,
  classifyInboxMineHeartbeatRefresh,
  isAmbientCompanyQueryKey,
  isAttentionQueryKey,
  isInboxMineQueryKey,
  readString,
  type InboxMineRefreshUrgency,
} from "./live-invalidation-policy";
import {
  AMBIENT_INVALIDATION_SPACING_MS,
  CALM_INBOX_MINE_SPACING_MS,
  OFF_SURFACE_ATTENTION_SPACING_MS,
  createInvalidationBatcher,
  createMultiLaneBatcher,
  type InvalidationBatcher,
  type MultiLaneInvalidationBatcher,
} from "./query-invalidation-batcher";

export type LiveInvalidationLane =
  | "fast"
  | "ambient"
  | "inboxMine"
  | "calmAttention"
  | "calmInboxMine";

export interface LiveInvalidationEventMode {
  useCalmAttention: boolean;
  useCalmInboxMine: boolean;
}

const DEFAULT_EVENT_MODE: LiveInvalidationEventMode = {
  useCalmAttention: false,
  useCalmInboxMine: false,
};

export interface LiveInvalidationBatcher extends MultiLaneInvalidationBatcher<LiveInvalidationLane> {
  /**
   * Run a synchronous live-event handler under the given lane-routing mode so
   * a single coalescing QueryClient routes `attention` and `inbox/mine`
   * invalidations to their calm or prompt lanes without per-combination proxies.
   */
  withEventMode: <T>(mode: LiveInvalidationEventMode, run: () => T) => T;
  /**
   * Return a view bound to one event mode (convenience for callers/tests that
   * wire a dedicated coalescing client per mode).
   */
  forEvent: (mode: boolean | Partial<LiveInvalidationEventMode>) => InvalidationBatcher;
}

export function resolveInboxMineEventUrgency(
  queryClient: Pick<QueryClient, "getQueriesData">,
  companyId: string,
  event: LiveEvent,
  currentActor: { userId: string | null; agentId: string | null },
): InboxMineRefreshUrgency {
  const payload = event.payload ?? {};
  const toastEligible = typeof event.toastEligible === "boolean" ? event.toastEligible : undefined;
  if (event.type === "heartbeat.run.queued" || event.type === "heartbeat.run.status") {
    return classifyInboxMineHeartbeatRefresh(queryClient, companyId, payload, event.type, {
      toastEligible,
    });
  }
  if (event.type === "activity.logged" && readString(payload.entityType) === "issue") {
    const action = readString(payload.action);
    if (action === "issue.read_marked" || action === "issue.read_unmarked") {
      return "ambient";
    }
    return classifyInboxMineActivityRefresh(queryClient, companyId, payload, currentActor, {
      toastEligible,
    });
  }
  return "ambient";
}

function normalizeEventMode(
  mode: boolean | Partial<LiveInvalidationEventMode>,
): LiveInvalidationEventMode {
  if (typeof mode === "boolean") {
    return { useCalmAttention: mode, useCalmInboxMine: false };
  }
  return {
    useCalmAttention: Boolean(mode.useCalmAttention),
    useCalmInboxMine: Boolean(mode.useCalmInboxMine),
  };
}

export function createLiveInvalidationBatcher(
  queryClient: QueryClient,
  companyId: string | null,
  ambientSpacingMs: number = AMBIENT_INVALIDATION_SPACING_MS,
  options: {
    calmAttentionSpacingMs?: number;
    calmInboxMineSpacingMs?: number;
  } = {},
): LiveInvalidationBatcher {
  const fastLane = createInvalidationBatcher(queryClient);
  const ambientLane = createInvalidationBatcher(queryClient, undefined, { minSpacingMs: ambientSpacingMs });
  const inboxMineLane = createInvalidationBatcher(queryClient, undefined, { minSpacingMs: ambientSpacingMs });
  const calmAttentionLane = createInvalidationBatcher(queryClient, undefined, {
    minSpacingMs: options.calmAttentionSpacingMs ?? OFF_SURFACE_ATTENTION_SPACING_MS,
  });
  const calmInboxMineLane = createInvalidationBatcher(queryClient, undefined, {
    minSpacingMs: options.calmInboxMineSpacingMs ?? CALM_INBOX_MINE_SPACING_MS,
  });
  const baseBatcher = createMultiLaneBatcher<LiveInvalidationLane>(
    {
      fast: fastLane,
      ambient: ambientLane,
      inboxMine: inboxMineLane,
      calmAttention: calmAttentionLane,
      calmInboxMine: calmInboxMineLane,
    },
    (filters) => (filters.queryKey && isAmbientCompanyQueryKey(companyId, filters.queryKey) ? "ambient" : "fast"),
  );

  let activeMode: LiveInvalidationEventMode = DEFAULT_EVENT_MODE;

  const scheduleWithMode = (
    mode: LiveInvalidationEventMode,
    filters: InvalidateQueryFilters,
    invalidateOptions?: InvalidateOptions,
  ): Promise<void> => {
    const queryKey = filters.queryKey;
    if (queryKey && isAttentionQueryKey(companyId, queryKey)) {
      if (mode.useCalmAttention) {
        return calmAttentionLane.schedule(filters, { ...invalidateOptions, cancelRefetch: false });
      }
      // A direct or on-surface attention refresh supersedes any queued
      // off-surface refresh and restarts its spacing window.
      calmAttentionLane.clearPending?.();
      calmAttentionLane.markBaseline?.(Date.now());
      return fastLane.schedule(filters, invalidateOptions);
    }
    if (queryKey && isInboxMineQueryKey(companyId, queryKey)) {
      if (mode.useCalmInboxMine) {
        return calmInboxMineLane.schedule(filters, { ...invalidateOptions, cancelRefetch: false });
      }
      // A relevant/tracked Mine refresh supersedes any queued calm background
      // refresh and uses the dedicated Mine lane so unrelated ambient flushes
      // do not block its 300ms leading edge.
      calmInboxMineLane.clearPending?.();
      calmInboxMineLane.markBaseline?.(Date.now());
      return inboxMineLane.schedule(filters, invalidateOptions);
    }
    return baseBatcher.schedule(filters, invalidateOptions);
  };

  return {
    ...baseBatcher,
    schedule: (filters, invalidateOptions) => scheduleWithMode(activeMode, filters, invalidateOptions),
    withEventMode: (mode, run) => {
      const previous = activeMode;
      activeMode = mode;
      try {
        return run();
      } finally {
        activeMode = previous;
      }
    },
    forEvent: (mode) => {
      const fixedMode = normalizeEventMode(mode);
      return {
        schedule: (filters, invalidateOptions) => scheduleWithMode(fixedMode, filters, invalidateOptions),
        flush: baseBatcher.flush,
        markBaseline: baseBatcher.markBaseline,
        dispose: baseBatcher.dispose,
      };
    },
  };
}
