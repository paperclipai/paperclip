import { TranscriptSequence } from "../../lib/transcript-sequence";
import { useTranscriptLiveStream } from "../../context/LiveUpdatesProvider";
import { usePageVisibility } from "../../lib/page-visibility";
import { liveRunEvent, mergeRunEvents } from "../../lib/live-run-event";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import type { HeartbeatRunEvent } from "@paperclipai/shared";
import type { TranscriptEntry } from "@/adapters";
import { heartbeatsApi } from "@/api/heartbeats";
import { nativeRunEventsToTranscript } from "./native-run-events";
import { steeringReceiptsFromEvents, type SteeringReceipt } from "@/lib/steering-receipts";
import { readTranscriptRequest } from "./read-transcript-request";

const EVENT_PAGE_SIZE = 1_000;
const EVENT_POLL_INTERVAL_MS = 2_000;

interface SavedNativeHistory {
  events: HeartbeatRunEvent[];
  cursor: number;
}

const historyKey = (companyId: string, run: NativeRunTranscriptSource) =>
  ["native-run-transcript", companyId, run.id, Boolean(run.conversationOnly), run.status] as const;

export interface NativeRunTranscriptSource {
  id: string;
  status: string;
  conversationOnly?: boolean;
  runtimeMode?: "legacy" | "native";
}

export interface NativeRunTranscriptError {
  message: string;
  failedAt: string;
}

function isLive(status: string): boolean {
  return status === "queued" || status === "running";
}

export function useNativeRunTranscripts(runs: readonly NativeRunTranscriptSource[], options: { companyId?: string | null; enabled?: boolean } = {}) {
  const queryClient = useContext(QueryClientContext);
  const { visible } = usePageVisibility();
  const nativeRunsKey = runs
    .filter((run) => run.runtimeMode === "native")
    .map((run) => `${run.id}:${run.status}:${Boolean(run.conversationOnly)}`)
    .sort()
    .join(",");
  const nativeRuns = useMemo(
    () => runs.filter((run) => run.runtimeMode === "native").map((run) => ({ ...run })),
    // The key carries every field this hook consumes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nativeRunsKey],
  );
  const savedHistory = useMemo(() => {
    const saved = new Map<string, SavedNativeHistory>();
    if (queryClient && options.companyId && options.enabled !== false) {
      for (const run of nativeRuns) {
        if (isLive(run.status)) continue;
        const history = queryClient.getQueryData<SavedNativeHistory>(historyKey(options.companyId, run));
        if (history) saved.set(run.id, history);
      }
    }
    return saved;
  }, [queryClient, options.companyId, options.enabled, nativeRuns]);
  const [eventsByRun, setEventsByRun] = useState<Map<string, HeartbeatRunEvent[]>>(new Map());
  const persistedEventsByRunRef = useRef(new Map<string, HeartbeatRunEvent[]>());
  const [errorsByRun, setErrorsByRun] = useState<Map<string, NativeRunTranscriptError>>(new Map());
  const [hydratedRunIds, setHydratedRunIds] = useState<ReadonlySet<string>>(new Set());
  const [hydratedStatusByRun, setHydratedStatusByRun] = useState(new Map<string, string>());
  const [retryGeneration, setRetryGeneration] = useState(0);
  const retry = useCallback(() => setRetryGeneration((value) => value + 1), []);
  const projectionCacheRef = useRef(new Map<string, { events: HeartbeatRunEvent[]; transcript: TranscriptEntry[] }>());
  const receiptCacheRef = useRef(new Map<string, { events: HeartbeatRunEvent[]; receipts: Map<string, SteeringReceipt> }>());
  const cursorByRunRef = useRef(new Map<string, number>());
  const conversationOnlyByRunRef = useRef(new Map<string, boolean>());

  const sequencesRef = useRef(new Map<string, TranscriptSequence>());
  const sequence = (id: string) => {
    let value = sequencesRef.current.get(id);
    if (!value) { value = new TranscriptSequence(); sequencesRef.current.set(id, value); }
    return value;
  };
  const gapPendingRef = useRef(new Set<string>());
  const historyReadsRef = useRef(new Map<string, AbortSignal>());
  const inFlightStatusByRunRef = useRef(new Map<string, string>());
  const latestRunByIdRef = useRef(new Map<string, NativeRunTranscriptSource>());
  const controllersByRunRef = useRef(new Map<string, AbortController>());
  const timersByRunRef = useRef(new Map<string, number>());
  const pendingRefreshRef = useRef(new Set<string>());
  const interruptedReadsRef = useRef(new Set<string>());
  const refreshByRunRef = useRef(new Map<string, (force?: boolean) => void>());
  const hydratedStatusByRunRef = useRef(new Map<string, string>());
  const errorsByRunRef = useRef(new Map<string, NativeRunTranscriptError>());
  const streamHealthyRef = useRef(false);
  const mountedRef = useRef(true);
  const previousCompanyRef = useRef(options.companyId);
  const previousContextRef = useRef<{
    retryGeneration: number;
    visible: boolean;
    enabled: boolean | undefined;
    companyId: string | null | undefined;
    streamHealthy: boolean;
    streamEpoch: number;
  } | null>(null);

  const abortRun = useCallback((runId: string, markInterrupted: boolean) => {
    const timer = timersByRunRef.current.get(runId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersByRunRef.current.delete(runId);
    }
    const controller = controllersByRunRef.current.get(runId);
    if (controller) {
      if (historyReadsRef.current.get(runId) === controller.signal) {
        if (markInterrupted) interruptedReadsRef.current.add(runId);
        historyReadsRef.current.delete(runId);
        inFlightStatusByRunRef.current.delete(runId);
      }
      controllersByRunRef.current.delete(runId);
      controller.abort();
    }
    pendingRefreshRef.current.delete(runId);
    refreshByRunRef.current.delete(runId);
  }, []);

  const abortAllRuns = useCallback((markInterrupted: boolean) => {
    for (const runId of [...new Set([...controllersByRunRef.current.keys(), ...timersByRunRef.current.keys(), ...refreshByRunRef.current.keys()])]) {
      abortRun(runId, markInterrupted);
    }
  }, [abortRun]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortAllRuns(false);
    };
  }, [abortAllRuns]);

  useEffect(() => {
    if (previousCompanyRef.current === options.companyId) return;
    previousCompanyRef.current = options.companyId;
    abortAllRuns(false);
    setEventsByRun(new Map()); setErrorsByRun(new Map()); setHydratedRunIds(new Set()); setHydratedStatusByRun(new Map());
    hydratedStatusByRunRef.current.clear(); errorsByRunRef.current.clear();
    inFlightStatusByRunRef.current.clear(); latestRunByIdRef.current.clear();
    projectionCacheRef.current.clear(); cursorByRunRef.current.clear(); conversationOnlyByRunRef.current.clear();
    persistedEventsByRunRef.current.clear();
    sequencesRef.current.clear(); gapPendingRef.current.clear(); interruptedReadsRef.current.clear();
  }, [options.companyId, abortAllRuns]);
  const stream = useTranscriptLiveStream(nativeRuns.filter(run => isLive(run.status)).map(run => run.id), options, event => {
    const runId = typeof event.payload.runId === "string" ? event.payload.runId : null;
    if (!runId || !nativeRuns.some(run => run.id === runId)) return;
    if (event.type === "heartbeat.run.status" && typeof event.payload.status === "string" && !isLive(event.payload.status)) {
      refreshByRunRef.current.get(runId)?.(true); return;
    }
    const row = liveRunEvent(event);
    if (!row) return;
    const cursor = sequence(runId);
    const envelope = row.payload?.prpEvent;
    const hasTranscriptBody = envelope !== null && typeof envelope === "object" && !Array.isArray(envelope);
    if (!hasTranscriptBody) cursor.requireHistory(row.seq);
    if (cursor.observe(row.seq) && !gapPendingRef.current.has(runId)) {
      gapPendingRef.current.add(runId);
      refreshByRunRef.current.get(runId)?.();
    }
    if (hasTranscriptBody) setEventsByRun(previous => new Map(previous).set(runId, mergeRunEvents(previous.get(runId) ?? [], [row])));
  });


  streamHealthyRef.current = stream.healthy;

  useEffect(() => {
    const prev = previousContextRef.current;
    const retryChanged = prev !== null && prev.retryGeneration !== retryGeneration;
    const companyChanged = prev !== null && prev.companyId !== options.companyId;
    const becameActive = prev !== null && ((!prev.visible && visible) || (prev.enabled === false && options.enabled !== false));
    previousContextRef.current = {
      retryGeneration,
      visible,
      enabled: options.enabled,
      companyId: options.companyId,
      streamHealthy: stream.healthy,
      streamEpoch: stream.epoch,
    };
    if (!visible || options.enabled === false) {
      abortAllRuns(true);
      return;
    }
    const nextLatestById = new Map<string, NativeRunTranscriptSource>();
    for (const run of nativeRuns) nextLatestById.set(run.id, run);
    latestRunByIdRef.current = nextLatestById;
    const changedModes = new Set<string>();
    for (const run of nativeRuns) {
      const mode = Boolean(run.conversationOnly);
      if (conversationOnlyByRunRef.current.get(run.id) !== mode) {
        changedModes.add(run.id); cursorByRunRef.current.delete(run.id); sequencesRef.current.delete(run.id);
        abortRun(run.id, false);
      }
      if (changedModes.has(run.id) || !persistedEventsByRunRef.current.has(run.id)) {
        persistedEventsByRunRef.current.set(run.id, savedHistory.get(run.id)?.events ?? []);
      }
      conversationOnlyByRunRef.current.set(run.id, mode);
    }
    const retainedIds = new Set(nativeRuns.map((run) => run.id));
    for (const id of [...controllersByRunRef.current.keys()]) {
      if (!retainedIds.has(id)) abortRun(id, false);
    }
    for (const id of [...timersByRunRef.current.keys()]) {
      if (!retainedIds.has(id)) abortRun(id, false);
    }
    for (const id of [...refreshByRunRef.current.keys()]) {
      if (!retainedIds.has(id)) refreshByRunRef.current.delete(id);
    }
    for (const id of interruptedReadsRef.current) if (!retainedIds.has(id)) interruptedReadsRef.current.delete(id);
    const retainMap = <T,>(previous: Map<string, T>) => {
      const next = new Map([...previous].filter(([id]) => retainedIds.has(id)));
      return next.size === previous.size ? previous : next;
    };
    setEventsByRun(previous => {
      let next = retainMap(previous);
      for (const [id, saved] of savedHistory) {
        if (!next.has(id) || changedModes.has(id)) {
          if (next === previous) next = new Map(next);
          next.set(id, mergeRunEvents(saved.events, next.get(id) ?? []));
        }
      }
      return next;
    });
    setErrorsByRun((previous) => {
      const next = retainMap(previous);
      errorsByRunRef.current = next;
      return next;
    });
    setHydratedStatusByRun((previous) => {
      const next = retainMap(previous);
      hydratedStatusByRunRef.current = next;
      return next;
    });
    setHydratedRunIds((previous) => {
      const next = new Set([...previous].filter((id) => retainedIds.has(id)));
      return next.size === previous.size ? previous : next;
    });
    for (const id of cursorByRunRef.current.keys()) {
      if (!retainedIds.has(id)) {
        cursorByRunRef.current.delete(id); sequencesRef.current.delete(id); gapPendingRef.current.delete(id);
      }
    }
    for (const id of persistedEventsByRunRef.current.keys()) {
      if (!retainedIds.has(id)) persistedEventsByRunRef.current.delete(id);
    }

    const refreshRun = async (run: NativeRunTranscriptSource) => {
      if (!mountedRef.current || historyReadsRef.current.has(run.id)) return;
      pendingRefreshRef.current.delete(run.id);
      const existingTimer = timersByRunRef.current.get(run.id);
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
        timersByRunRef.current.delete(run.id);
      }
      const controller = new AbortController();
      controllersByRunRef.current.set(run.id, controller);
      historyReadsRef.current.set(run.id, controller.signal);
      inFlightStatusByRunRef.current.set(run.id, run.status);
      let failed = false;
      try {
        const saved = savedHistory.get(run.id);
        let cursor = cursorByRunRef.current.get(run.id) ?? saved?.cursor ?? 0;
        const observedBeforeRead = sequence(run.id).observed;
        const incoming: HeartbeatRunEvent[] = [];
        for (;;) {
          const page = await readTranscriptRequest(
            (signal) => (run.conversationOnly ? heartbeatsApi.conversationEvents : heartbeatsApi.events)(run.id, cursor, EVENT_PAGE_SIZE, { signal }),
            controller.signal,
          );
          if (!mountedRef.current || controller.signal.aborted) return;
          const last = page.at(-1);
          const nextCursor = last ? Math.max(cursor, last.seq) : cursor;
          incoming.push(...page.filter((event) => event.seq > cursor));
          if (page.length < EVENT_PAGE_SIZE || nextCursor === cursor) {
            cursor = nextCursor;
            break;
          }
          cursor = nextCursor;
        }
        // Commit this run's cursor with its rows. A slow sibling must neither
        // hold its readiness hostage nor stall live polling for this run.
        const coveredCursor = run.conversationOnly ? Math.max(cursor, observedBeforeRead) : cursor;
        cursorByRunRef.current.set(run.id, coveredCursor);
        sequence(run.id).confirm(coveredCursor);
        failed = sequence(run.id).needsCatchup;
        if (!failed) gapPendingRef.current.delete(run.id);
        if (incoming.length > 0) setEventsByRun((previous) => {
          const next = new Map(previous);
          next.set(run.id, mergeRunEvents(previous.get(run.id) ?? saved?.events ?? [], incoming));
          return next;
        });
        const previousEvents = persistedEventsByRunRef.current.get(run.id) ?? [];
        const persistedEvents = incoming.length ? mergeRunEvents(previousEvents, incoming) : previousEvents;
        persistedEventsByRunRef.current.set(run.id, persistedEvents);
        if (!failed && !isLive(run.status) && queryClient && options.companyId) {
          const key = historyKey(options.companyId, run);
          queryClient.setQueryData<SavedNativeHistory>(key, {
            events: persistedEvents,
            cursor: coveredCursor,
          });
        }
        setErrorsByRun((previous) => {
          if (!previous.has(run.id)) return previous;
          const next = new Map(previous);
          next.delete(run.id);
          errorsByRunRef.current = next;
          return next;
        });
        interruptedReadsRef.current.delete(run.id);
        setHydratedStatusByRun((previous) => {
          if (previous.get(run.id) === run.status) return previous;
          const next = new Map(previous).set(run.id, run.status);
          hydratedStatusByRunRef.current = next;
          return next;
        });
      } catch (error) {
        if (!mountedRef.current || controller.signal.aborted) return;
        failed = true;
        setErrorsByRun((previous) => {
          if (previous.has(run.id)) return previous;
          const next = new Map(previous);
          next.set(run.id, {
            message: error instanceof Error ? error.message : "Native run activity could not be loaded",
            failedAt: new Date().toISOString(),
          });
          errorsByRunRef.current = next;
          return next;
        });
      }
      if (historyReadsRef.current.get(run.id) === controller.signal) {
        historyReadsRef.current.delete(run.id);
        inFlightStatusByRunRef.current.delete(run.id);
      }
      if (controllersByRunRef.current.get(run.id) === controller) controllersByRunRef.current.delete(run.id);
      if (!mountedRef.current || controller.signal.aborted) return;
      setHydratedRunIds((previous) => previous.has(run.id) ? previous : new Set([...previous, run.id]));
      const latestRun = latestRunByIdRef.current.get(run.id);
      if (!latestRun) return;
      if (pendingRefreshRef.current.has(run.id)) {
        void refreshRun(latestRun);
      } else if ((isLive(latestRun.status) && !streamHealthyRef.current) || failed) {
        const timer = window.setTimeout(() => {
          timersByRunRef.current.delete(run.id);
          const currentRun = latestRunByIdRef.current.get(run.id);
          if (currentRun) void refreshRun(currentRun);
        }, EVENT_POLL_INTERVAL_MS);
        timersByRunRef.current.set(run.id, timer);
      }
    };
    for (const run of nativeRuns) {
      refreshByRunRef.current.set(run.id, (force = false) => {
        if (force) pendingRefreshRef.current.add(run.id);
        void refreshRun(latestRunByIdRef.current.get(run.id) ?? run);
      });
      // Do not abort sibling in-flight reads or re-fetch already-hydrated
      // terminal runs merely because another run arrived or the live stream
      // transitioned state; only live/unhydrated/errored/explicitly-retried
      // runs need a fetch.
      const needsRefresh =
        retryChanged ||
        companyChanged ||
        becameActive ||
        changedModes.has(run.id) ||
        interruptedReadsRef.current.has(run.id) ||
        isLive(run.status) ||
        hydratedStatusByRunRef.current.get(run.id) !== run.status ||
        errorsByRunRef.current.has(run.id) ||
        sequence(run.id).needsCatchup;
      if (needsRefresh) {
        if (historyReadsRef.current.has(run.id)) {
          if (
            retryChanged ||
            companyChanged ||
            becameActive ||
            inFlightStatusByRunRef.current.get(run.id) !== run.status ||
            sequence(run.id).needsCatchup
          ) {
            pendingRefreshRef.current.add(run.id);
          }
        } else {
          void refreshRun(run);
        }
      }
    }
  }, [nativeRuns, retryGeneration, visible, options.enabled, options.companyId, stream.healthy, stream.epoch, queryClient, savedHistory, abortRun, abortAllRuns]);

  const transcriptByRun = useMemo(() => {
    const transcripts = new Map<string, TranscriptEntry[]>();
    for (const run of nativeRuns) {
      const events = eventsByRun.get(run.id) ?? savedHistory.get(run.id)?.events;
      if (!events) continue;
      let cached = projectionCacheRef.current.get(run.id);
      if (!cached || cached.events !== events) {
        cached = { events, transcript: nativeRunEventsToTranscript(events) };
        projectionCacheRef.current.set(run.id, cached);
      }
      transcripts.set(run.id, cached.transcript);
    }
    for (const id of projectionCacheRef.current.keys()) {
      if (!transcripts.has(id)) projectionCacheRef.current.delete(id);
    }
    return transcripts;
  }, [eventsByRun, nativeRuns, savedHistory]);

  const steeringReceiptsByRun = useMemo(() => {
    const receipts = new Map<string, Map<string, SteeringReceipt>>();
    for (const run of nativeRuns) {
      const events = isLive(run.status) ? eventsByRun.get(run.id) : undefined;
      if (!events) continue;
      let cached = receiptCacheRef.current.get(run.id);
      if (cached?.events !== events) {
        cached = { events, receipts: steeringReceiptsFromEvents(events) };
        receiptCacheRef.current.set(run.id, cached);
      }
      receipts.set(run.id, cached.receipts);
    }
    for (const id of receiptCacheRef.current.keys()) {
      if (!receipts.has(id)) receiptCacheRef.current.delete(id);
    }
    return receipts;
  }, [eventsByRun, nativeRuns]);

  const terminalHydratedRunIds = useMemo(() => new Set(nativeRuns
    .filter((run) => !isLive(run.status) && hydratedStatusByRun.get(run.id) === run.status)
    .map((run) => run.id)), [nativeRuns, hydratedStatusByRun]);

  const availableRunIds = useMemo(() => new Set([...savedHistory.keys(), ...hydratedRunIds]), [savedHistory, hydratedRunIds]);
  const availableTerminalRunIds = useMemo(() => new Set([...savedHistory.keys(), ...terminalHydratedRunIds]), [savedHistory, terminalHydratedRunIds]);
  return {
    transcriptByRun, steeringReceiptsByRun, errorsByRun, hydratedRunIds: availableRunIds, terminalHydratedRunIds: availableTerminalRunIds, retry,
    isInitialHydrating: nativeRuns.some((run) => !availableRunIds.has(run.id)),
  };
}
