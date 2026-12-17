import { uiStyle } from "@/lib/ui-refresh";
import { useResilientFetch } from "@/hooks/useResilientFetch";
import { QueryErrorState } from "@/components/QueryView";
import { isTransientError } from "@/api/errors";
import { useConnectivityStore } from "@/lib/connectivity";
import { TranscriptSequence } from "../../lib/transcript-sequence";
import { readTranscriptRequest } from "../transcript/read-transcript-request";
import { useTranscriptLiveStream } from "../../context/LiveUpdatesProvider";
import { liveRunEvent, mergeRunEvents } from "../../lib/live-run-event";
import { mergeRunLogChunks, readChunkSeq } from "../../lib/run-log-chunks";
import { usePageVisibility } from "../../lib/page-visibility";
import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { heartbeatsApi } from "../../api/heartbeats";
import {
  consumeRunObservedLive,
  isTerminalRunStatus,
  markRunObservedLive,
  runEventsQueryKey,
  runLogPageQueryKey,
  runLogPagesQueryKeyPrefix,
} from "../../lib/heartbeat-run-cache";
import { accessApi, evaluateBoardAccessPermission } from "../../api/access";
import { instanceSettingsApi } from "../../api/instanceSettings";
import { ApiError } from "../../api/api-error";
import { queryKeys } from "../../lib/queryKeys";
import { toolsApi } from "../../api/tools";
import { getUIAdapter, buildTranscript, onAdapterChange } from "../../adapters";
import { cn } from "../../lib/utils";
import { ProviderLimitMessage } from "../ProviderLimitMessage";
import { Button } from "@/components/ui/button";
import { RunTranscriptView, type TranscriptMode } from "../transcript/RunTranscriptView";
import { LIVE_TRANSCRIPT_RENDER_LIMIT, MAX_LIVE_EVENTS, MAX_LIVE_LOG_LINES } from "../../lib/live-log-buffer";
import { type HeartbeatRun, type HeartbeatRunEvent } from "@paperclipai/shared";
import {
  type RunLogChunk,
  type ScrollContainer,
  shouldPollRunShellLog,
  asRecord,
  asNonEmptyString,
  buildHeartbeatProgressLogLine,
  heartbeatProgressLogLineKey,
  findScrollContainer,
  readScrollMetrics,
  LIVE_SCROLL_BOTTOM_TOLERANCE_PX,
  scrollToContainerBottom,
  RUN_LOG_PAGE_BYTES,
  redactPathValue,
  WorkspaceOperationsSection,
  RunInvocationCard,
  redactPathText,
} from "./RunDetails";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

const TERMINAL_RUN_EVENTS_GC_TIME_MS = 10 * 60_000;

export function LogViewer({ run, adapterType }: { run: HeartbeatRun; adapterType: string }) {
  const queryClient = useQueryClient();
  const { visible } = usePageVisibility();
  const connection = useConnectivityStore();
  const [events, setEvents] = useState<HeartbeatRunEvent[]>([]);
  const [hasMoreEvents, setHasMoreEvents] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const hasMoreEventsRef = useRef(false);
  const [loadingMoreEvents, setLoadingMoreEvents] = useState(false);
  const loadMoreEventsRef = useRef<(() => void) | null>(null);
  const [logLines, setLogLines] = useState<RunLogChunk[]>([]);
  const [loading, setLoading] = useState(true);
  const [logOffset, setLogOffsetState] = useState(0);
  const logOffsetRef = useRef(0);
  const setLogOffset = useCallback((next: number | ((previous: number) => number)) => {
    logOffsetRef.current = typeof next === "function" ? next(logOffsetRef.current) : next;
    setLogOffsetState(logOffsetRef.current);
  }, []);
  const logMergeRefs = useRef({ seenChunkKeys: new Set<string>(), trimmedSeqFloorByRun: new Map<string, number>() });
  const [hasMoreLog, setHasMoreLog] = useState(false);
  const [isFollowing, setIsFollowing] = useState(false);
  const [transcriptMode, setTranscriptMode] = useState<TranscriptMode>("nice");
  const logEndRef = useRef<HTMLDivElement>(null);
  const pendingLogLineRef = useRef("");
  const seenProgressLogLineKeysRef = useRef<Set<string>>(new Set());
  const scrollContainerRef = useRef<ScrollContainer | null>(null);
  const isFollowingRef = useRef(false);
  const lastMetricsRef = useRef<{ scrollHeight: number; distanceFromBottom: number }>({
    scrollHeight: 0,
    distanceFromBottom: Number.POSITIVE_INFINITY,
  });
  const isLive = run.status === "running" || run.status === "queued";
  const isTerminalRun = isTerminalRunStatus(run.status);
  const shouldPollShellLog = shouldPollRunShellLog(run.status);
  const { data: workspaceOperations = [] } = useQuery({
    queryKey: queryKeys.runWorkspaceOperations(run.id),
    queryFn: ({ signal }) => heartbeatsApi.workspaceOperations(run.id, { signal }),
    refetchInterval: isLive ? 10_000 : false,
    staleTime: isTerminalRun ? Infinity : 5_000,
    refetchOnWindowFocus: false,
  });

  function isRunLogUnavailable(err: unknown): boolean {
    return err instanceof ApiError && err.status === 404;
  }

  function appendLogLines(incoming: RunLogChunk[]) {
    setLogLines((previous) => mergeRunLogChunks(run.id, previous, incoming.map((line) => ({
      ...line, dedupeKey: `log:${run.id}:${line.ts}:${line.stream}:${line.chunk}`,
    })), logMergeRefs.current, isLive ? MAX_LIVE_LOG_LINES : Number.POSITIVE_INFINITY).chunks);
  }

  function appendLogContent(content: string, finalize = false) {
    if (!content && !finalize) return;
    const combined = `${pendingLogLineRef.current}${content}`;
    const split = combined.split("\n");
    pendingLogLineRef.current = split.pop() ?? "";
    if (finalize && pendingLogLineRef.current) {
      split.push(pendingLogLineRef.current);
      pendingLogLineRef.current = "";
    }

    const parsed: RunLogChunk[] = [];
    for (const line of split) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const raw = JSON.parse(trimmed) as { ts?: unknown; stream?: unknown; chunk?: unknown; seq?: unknown };
        const stream =
          raw.stream === "stderr" || raw.stream === "system" ? raw.stream : "stdout";
        const chunk = typeof raw.chunk === "string" ? raw.chunk : "";
        const ts = typeof raw.ts === "string" ? raw.ts : new Date().toISOString();
        if (!chunk) continue;
        const seq = readChunkSeq(raw.seq);
        logSequenceRef.current.confirm(seq);
        parsed.push({ ts, stream, chunk, seq });
      } catch {
        // ignore malformed lines
      }
    }

    if (parsed.length > 0) {
      // Live runs stream forever, so cap the retained tail. Terminated runs are
      // paginated by the user via "Load more log" and keep their full history.
      appendLogLines(parsed);
    }
  }

  const refreshEventsRef = useRef<((force?: boolean) => void) | null>(null);
  const refreshLogRef = useRef<((force?: boolean) => void) | null>(null);
  const eventSequenceRef = useRef(new TranscriptSequence());
  const logSequenceRef = useRef(new TranscriptSequence());
  const eventsReadCursorRef = useRef(0);
  const eventsCatchupCursorRef = useRef(0);
  const retainedEventHistoryThroughRef = useRef(0);
  const logIdentityRef = useRef<string | null>(run.logRef ?? null);
  const retiredLogRefs = useRef(new Set<string>());
  const [discoveredLogRef, setDiscoveredLogRef] = useState<string | null>(null);
  const [logUnavailableWithoutRef, setLogUnavailableWithoutRef] = useState(false);
  const wasLiveRef = useRef(isLive);
  const bindLog = (ref: unknown): "same" | "changed" | "stale" => {
    if (typeof ref !== "string" || !ref) return "same";
    if (retiredLogRefs.current.has(ref)) return "stale";
    setDiscoveredLogRef((current) => (current === ref ? current : ref));
    setLogUnavailableWithoutRef(false);
    if (ref === logIdentityRef.current) return "same";
    const prior = logIdentityRef.current;
    logIdentityRef.current = ref;
    if (!prior) return "same";
    retiredLogRefs.current.add(prior);
    if (retiredLogRefs.current.size > 8) retiredLogRefs.current.delete(retiredLogRefs.current.values().next().value!);
    pendingLogLineRef.current = "";
    logMergeRefs.current = { seenChunkKeys: new Set(), trimmedSeqFloorByRun: new Map() };
    logSequenceRef.current = new TranscriptSequence();
    setLogLines([]); setLogOffset(0);
    return "changed";
  };
  useEffect(() => {
    eventsReadCursorRef.current = 0; eventsCatchupCursorRef.current = 0; retainedEventHistoryThroughRef.current = 0; eventSequenceRef.current = new TranscriptSequence(); logSequenceRef.current = new TranscriptSequence();
    wasLiveRef.current = isLive;
    logIdentityRef.current = run.logRef ?? null; retiredLogRefs.current.clear();
    setDiscoveredLogRef(null);
    hasMoreEventsRef.current = false; setHasMoreEvents(false); setLoadingMoreEvents(false); setEventsError(null);
    setEvents([]); setLoading(true);
  }, [run.id, run.companyId]);
  useEffect(() => {
    setLogUnavailableWithoutRef(false);
  }, [run.id, run.logRef, run.status]);
  useEffect(() => {
    if (isLive) {
      wasLiveRef.current = true;
      markRunObservedLive(queryClient, "log-viewer", run.id);
      return;
    }
    if (isTerminalRun && consumeRunObservedLive(queryClient, "log-viewer", run.id)) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.runWorkspaceOperations(run.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tools.runDecisions(run.companyId, run.id) });
      queryClient.removeQueries({ queryKey: runLogPagesQueryKeyPrefix(run.id) });
    }
  }, [isLive, isTerminalRun, queryClient, run.companyId, run.id]);

  function appendEvents(rows: HeartbeatRunEvent[], retainHistory = false) {
    if (retainHistory) retainedEventHistoryThroughRef.current = Math.max(
      retainedEventHistoryThroughRef.current, rows.at(-1)?.seq ?? 0,
    );
    setEvents(previous => {
      const merged = mergeRunEvents(previous, rows);
      if (!isLive && !wasLiveRef.current) return merged;
      const retainedThrough = Math.max(200, retainedEventHistoryThroughRef.current);
      const prefix = merged.filter(row => row.seq <= retainedThrough);
      const tail = merged.filter(row => row.seq > retainedThrough);
      return [...prefix, ...tail.slice(-MAX_LIVE_EVENTS)];
    });
  }

  const stream = useTranscriptLiveStream(isLive ? [run.id] : [], { companyId: run.companyId, enabled: visible }, event => {
    if (event.companyId !== run.companyId) return;
    const payload = asRecord(event.payload);
    if (!payload || payload.runId !== run.id) return;
    if (event.type === "heartbeat.run.log") {
      const binding = bindLog(payload.logRef);
      if (binding === "stale") return;
      const seq = readChunkSeq(payload.seq);
      if (payload.truncated === true) logSequenceRef.current.requireHistory(seq);
      const gap = logSequenceRef.current.observe(seq);
      if (binding === "changed" || payload.truncated === true || gap) refreshLogRef.current?.();
      if (payload.truncated === true) return;
      const chunk = typeof payload.chunk === "string" ? payload.chunk : "";
      if (!chunk) return;
      const channel = payload.stream === "stderr" || payload.stream === "system" ? payload.stream : "stdout";
      appendLogLines([{ ts: asNonEmptyString(payload.ts) ?? event.createdAt, stream: channel, chunk, seq }]);
      return;
    }
    if (event.type === "heartbeat.run.progress") {
      const line = buildHeartbeatProgressLogLine(payload, event.createdAt);
      if (!line) return;
      const key = heartbeatProgressLogLineKey(line);
      if (seenProgressLogLineKeysRef.current.has(key)) return;
      seenProgressLogLineKeysRef.current.add(key); appendLogLines([line]);
      return;
    }
    if (event.type === "heartbeat.run.status") {
      refreshEventsRef.current?.(true); refreshLogRef.current?.(true); return;
    }
    const row = liveRunEvent(event);
    if (!row) return;
    const commitSignal = row.message === null && row.payload === null;
    if (commitSignal) eventSequenceRef.current.requireHistory(row.seq);
    if (eventSequenceRef.current.observe(row.seq)) refreshEventsRef.current?.();
    if (commitSignal) return;
    appendEvents([row]);
  });

  useEffect(() => {
    setLoadingMoreEvents(false);
    if (!visible) return;
    let cancelled = false;
    let timer: number | undefined;
    const abort = new AbortController();
    let reading = false;
    let pendingRefresh = false;
    let failedRead: { requested: boolean; catchup: boolean } | null = null;
    const read = async (requested = false, catchup = false) => {
      if (cancelled) return;
      if (reading) { if (catchup) pendingRefresh = true; return; }
      if (hasMoreEventsRef.current && !requested && !catchup) return;
      reading = true; pendingRefresh = false; setLoadingMoreEvents(true); setEventsError(null);
      window.clearTimeout(timer); timer = undefined;
      let failed = false;
      try {
        const cursor = catchup ? Math.max(eventsCatchupCursorRef.current, eventsReadCursorRef.current) : eventsReadCursorRef.current;
        const initializesHistory = eventsReadCursorRef.current === 0;
        let rows: HeartbeatRunEvent[];
        if (isTerminalRun) {
          const eventsKey = runEventsQueryKey(run.id, cursor, 1000);
          const onAbort = () => {
            void queryClient.cancelQueries({ queryKey: eventsKey, exact: true });
          };
          abort.signal.addEventListener("abort", onAbort, { once: true });
          try {
            rows = await queryClient.fetchQuery({
              queryKey: eventsKey,
              queryFn: ({ signal }) =>
                readTranscriptRequest(
                  (reqSignal) => heartbeatsApi.events(run.id, cursor, 1000, { signal: reqSignal }),
                  signal,
                ),
              staleTime: Infinity,
              gcTime: TERMINAL_RUN_EVENTS_GC_TIME_MS,
            });
          } finally {
            abort.signal.removeEventListener("abort", onAbort);
          }
        } else {
          rows = await readTranscriptRequest(signal => heartbeatsApi.events(run.id, cursor, 1000, { signal }), abort.signal);
        }
        if (cancelled) return;
        appendEvents(rows, !catchup || initializesHistory);
        setLoading(false);
        const next = Math.max(cursor, rows.at(-1)?.seq ?? cursor);
        eventsCatchupCursorRef.current = Math.max(eventsCatchupCursorRef.current, next);
        eventSequenceRef.current.confirm(next);
        if (catchup) {
          if (rows.length === 1000 && next > cursor) pendingRefresh = true;
        }
        if (!catchup || initializesHistory) {
          eventsReadCursorRef.current = next;
          hasMoreEventsRef.current = rows.length === 1000 && next > cursor;
          setHasMoreEvents(hasMoreEventsRef.current);
        }
        failed = eventSequenceRef.current.needsCatchup;
        failedRead = null;
      } catch (error) {
        failed = true; failedRead = { requested, catchup };
        connection.reportError(error);
        if (!cancelled && !isTransientError(error)) setEventsError("Could not load events. Try again.");
      }
      if (cancelled) return;
      reading = false; setLoadingMoreEvents(false);
      if (pendingRefresh) void read(false, true);
      else if (failed || (isLive && !stream.healthy && !hasMoreEventsRef.current)) {
        timer = window.setTimeout(() => void read(requested, catchup || eventSequenceRef.current.needsCatchup), 2000);
      }
    };
    refreshEventsRef.current = () => { void read(false, wasLiveRef.current); };
    loadMoreEventsRef.current = () => { void read(failedRead?.requested ?? true, failedRead?.catchup ?? false); };
    const terminalHistoryComplete =
      isTerminalRun
      && !wasLiveRef.current
      && eventsReadCursorRef.current > 0
      && !hasMoreEventsRef.current
      && !eventSequenceRef.current.needsCatchup;
    if (!terminalHistoryComplete) {
      void read(false, wasLiveRef.current && (stream.healthy || eventsReadCursorRef.current > 0));
    }
    return () => {
      cancelled = true; refreshEventsRef.current = null; loadMoreEventsRef.current = null;
      abort.abort(); if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [visible, run.id, run.companyId, run.status, stream.healthy, stream.epoch]);

  const getScrollContainer = useCallback((): ScrollContainer => {
    if (scrollContainerRef.current) return scrollContainerRef.current;
    const container = findScrollContainer(logEndRef.current);
    scrollContainerRef.current = container;
    return container;
  }, []);

  const updateFollowingState = useCallback(() => {
    const container = getScrollContainer();
    const metrics = readScrollMetrics(container);
    lastMetricsRef.current = metrics;
    const nearBottom = metrics.distanceFromBottom <= LIVE_SCROLL_BOTTOM_TOLERANCE_PX;
    isFollowingRef.current = nearBottom;
    setIsFollowing((prev) => (prev === nearBottom ? prev : nearBottom));
  }, [getScrollContainer]);

  useEffect(() => {
    scrollContainerRef.current = null;
    lastMetricsRef.current = {
      scrollHeight: 0,
      distanceFromBottom: Number.POSITIVE_INFINITY,
    };

    if (!isLive) {
      isFollowingRef.current = false;
      setIsFollowing(false);
      return;
    }

    updateFollowingState();
  }, [isLive, run.id, updateFollowingState]);

  useEffect(() => {
    if (!isLive) return;
    const container = getScrollContainer();
    updateFollowingState();

    if (container === window) {
      window.addEventListener("scroll", updateFollowingState, { passive: true });
    } else {
      container.addEventListener("scroll", updateFollowingState, { passive: true });
    }
    window.addEventListener("resize", updateFollowingState);
    return () => {
      if (container === window) {
        window.removeEventListener("scroll", updateFollowingState);
      } else {
        container.removeEventListener("scroll", updateFollowingState);
      }
      window.removeEventListener("resize", updateFollowingState);
    };
  }, [isLive, run.id, getScrollContainer, updateFollowingState]);

  // Auto-scroll only for live runs when following
  useEffect(() => {
    if (!isLive || !isFollowingRef.current) return;

    const container = getScrollContainer();
    const previous = lastMetricsRef.current;
    const current = readScrollMetrics(container);
    const growth = Math.max(0, current.scrollHeight - previous.scrollHeight);
    const expectedDistance = previous.distanceFromBottom + growth;
    const movedAwayBy = current.distanceFromBottom - expectedDistance;

    // If user moved away from bottom between updates, release auto-follow immediately.
    if (movedAwayBy > LIVE_SCROLL_BOTTOM_TOLERANCE_PX) {
      isFollowingRef.current = false;
      setIsFollowing(false);
      lastMetricsRef.current = current;
      return;
    }

    scrollToContainerBottom(container, "auto");
    const after = readScrollMetrics(container);
    lastMetricsRef.current = after;
    if (!isFollowingRef.current) {
      isFollowingRef.current = true;
    }
    setIsFollowing((prev) => (prev ? prev : true));
  }, [events.length, logLines.length, isLive, getScrollContainer]);

  // Reset only when the log source changes, never when visibility changes.
  useEffect(() => {
    pendingLogLineRef.current = "";
    logMergeRefs.current = { seenChunkKeys: new Set(), trimmedSeqFloorByRun: new Map() };
    seenProgressLogLineKeysRef.current = new Set();
    setLogLines([]);
    setLogOffset(0);
    setHasMoreLog(false);
  }, [run.id, run.logRef, setLogOffset]);

  const pendingLogRefresh = useRef(false);
  const hasLogRef = Boolean(run.logRef || discoveredLogRef);
  const canProbeShellLog = shouldPollShellLog && !stream.healthy && !logUnavailableWithoutRef;
  const logSourceEnabled = hasLogRef || canProbeShellLog;
  const persistedLog = useResilientFetch({
    key: ["run-log", run.companyId, run.id, run.logRef ?? null, isLive ? null : run.logBytes, shouldPollShellLog],
    enabled: visible && logSourceEnabled,
    refetchInterval: logSequenceRef.current.needsCatchup || (shouldPollShellLog && !stream.healthy && !logUnavailableWithoutRef) ? 2000 : false,
    fetcher: async (signal) => {
      const offset = logOffsetRef.current;
      try {
        let result;
        if (isTerminalRun && !wasLiveRef.current && Boolean(run.logRef) && typeof run.logBytes === "number") {
          if (signal.aborted) {
            throw new DOMException("History read cancelled", "AbortError");
          }
          const logPageKey = runLogPageQueryKey(run.id, run.logRef, run.logBytes, offset, RUN_LOG_PAGE_BYTES);
          const onAbort = () => {
            void queryClient.cancelQueries({ queryKey: logPageKey, exact: true });
          };
          signal.addEventListener("abort", onAbort, { once: true });
          try {
            result = await queryClient.fetchQuery({
              queryKey: logPageKey,
              queryFn: ({ signal: querySignal }) =>
                readTranscriptRequest(
                  (reqSignal) => heartbeatsApi.log(run.id, offset, RUN_LOG_PAGE_BYTES, { signal: reqSignal }),
                  querySignal,
                ),
              staleTime: Infinity,
              gcTime: TERMINAL_RUN_EVENTS_GC_TIME_MS,
            });
          } finally {
            signal.removeEventListener("abort", onAbort);
          }
        } else {
          result = await readTranscriptRequest(
            (reqSignal) => heartbeatsApi.log(run.id, offset, RUN_LOG_PAGE_BYTES, { signal: reqSignal }),
            signal,
          );
        }
        return { offset, result };
      } catch (error) {
        if (shouldPollShellLog && isRunLogUnavailable(error)) {
          if (!hasLogRef) setLogUnavailableWithoutRef(true);
          return { offset, result: null };
        }
        throw error;
      }
    },
    onSuccess: ({ offset, result }) => {
      if (!result) return;
      const binding = bindLog(result.logRef);
      if (binding === "stale") return;
      if (binding === "changed" && offset !== 0) {
        queueMicrotask(() => persistedLog.refetch());
        return;
      }
      appendLogContent(result.content, result.nextOffset === undefined);
      const next = result.nextOffset ?? offset + new TextEncoder().encode(result.content).byteLength;
      setLogOffset(next);
      setHasMoreLog(!wasLiveRef.current && result.nextOffset !== undefined && !!result.content);
      if (pendingLogRefresh.current || (wasLiveRef.current && result.nextOffset !== undefined && !!result.content && next > offset)) {
        pendingLogRefresh.current = false;
        queueMicrotask(() => persistedLog.refetch());
      }
    },
  });
  const logLoading = logSourceEnabled && ["loading", "reconnecting"].includes(persistedLog.view.kind);
  const logError = persistedLog.view.kind === "error" ? persistedLog.error : null;
  const loadingMoreLog = persistedLog.isFetching;
  useEffect(() => {
    refreshLogRef.current = () => {
      if (!visible || !logSourceEnabled) return;
      if (persistedLog.isFetching) pendingLogRefresh.current = true;
      else persistedLog.refetch();
    };
    return () => { refreshLogRef.current = null; };
  }, [visible, logSourceEnabled, persistedLog.refetch, persistedLog.isFetching]);
  const previousStream = useRef({ runId: run.id, epoch: stream.epoch });
  useEffect(() => {
    const previous = previousStream.current;
    previousStream.current = { runId: run.id, epoch: stream.epoch };
    if (visible && logSourceEnabled && previous.runId === run.id && previous.epoch !== stream.epoch) refreshLogRef.current?.();
  }, [run.id, stream.epoch, visible, logSourceEnabled]);
  useEffect(() => connection.onRecover(() => refreshEventsRef.current?.(true)), [connection]);

  const censorUsernameInLogs = useQuery({
    queryKey: queryKeys.instance.generalSettings,
    queryFn: () => instanceSettingsApi.getGeneral(),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  }).data?.censorUsernameInLogs === true;

  const adapterInvokePayload = useMemo(() => {
    const evt = events.find((e) => e.eventType === "adapter.invoke");
    return redactPathValue(asRecord(evt?.payload ?? null), censorUsernameInLogs);
  }, [censorUsernameInLogs, events]);

  // NOTE: adapter is NOT memoized because external adapters replace their
  // parseStdoutLine asynchronously after dynamic parser loading. Memoizing
  // on adapterType alone would stale the transcript with the fallback parser.
  // We subscribe to adapter registry changes to force transcript recomputation.
  const [parserTick, setParserTick] = useState(0);
  const adapter = getUIAdapter(adapterType);

  useEffect(() => {
    return onAdapterChange(() => setParserTick((t) => t + 1));
  }, []);

  const transcript = useMemo(
    () => buildTranscript(logLines, adapter, { censorUsernameInLogs }),
    [adapter, censorUsernameInLogs, logLines, parserTick],
  );
  const boardAccess = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: Boolean(run.companyId && run.id),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const decisionPermission = evaluateBoardAccessPermission(boardAccess.data, run.companyId, "tools:view_audit");
  const canReadToolDecisions = useMemo(() => {
    if (!run.companyId || !run.id) return false;
    if (boardAccess.isLoading) return false;
    if (decisionPermission === "granted") return true;
    if (decisionPermission === "denied") return false;
    if (boardAccess.isError || !boardAccess.data || !Array.isArray(boardAccess.data.memberships)) return true;
    const membership =
      boardAccess.data.memberships.find((m) => m.companyId === run.companyId && m.status === "active") ?? null;
    return Boolean(membership && membership.membershipRole !== "viewer");
  }, [boardAccess.data, boardAccess.isError, boardAccess.isLoading, decisionPermission, run.companyId, run.id]);

  const toolDecisionLookup = useQuery({
    queryKey: queryKeys.tools.runDecisions(run.companyId, run.id),
    queryFn: () => toolsApi.getRunDecisionLookup(run.companyId, run.id),
    enabled: canReadToolDecisions,
    retry: (failureCount, error) => {
      if (error instanceof ApiError && (error.status === 403 || error.status === 401)) {
        return false;
      }
      return failureCount < 2;
    },
    refetchInterval: (query) =>
      isLive &&
      !(
        query.state.error instanceof ApiError &&
        (query.state.error.status === 403 || query.state.error.status === 401)
      )
        ? 3000
        : false,
    staleTime: isTerminalRun ? Infinity : isLive ? 1000 : 30_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    setTranscriptMode("nice");
  }, [run.id]);

  if (loading && logLoading && !eventsError && !logError) {
    return <p className="text-xs text-muted-foreground">Loading run logs...</p>;
  }

  if (events.length === 0 && logLines.length === 0 && !logError && !eventsError) {
    return <p className="text-xs text-muted-foreground">{loading || logLoading ? "Loading run logs..." : "No log events."}</p>;
  }

  const levelColors: Record<string, string> = {
    info: "text-foreground",
    warn: uiStyle("text-yellow-600 dark:text-yellow-400", "text-warning"),
    error: uiStyle("text-red-600 dark:text-red-400", "text-destructive"),
  };

  const streamColors: Record<string, string> = {
    stdout: "text-foreground",
    stderr: uiStyle("text-red-600 dark:text-red-300", "text-destructive"),
    system: uiStyle("text-blue-600 dark:text-blue-300", "text-info"),
  };

  return (
    <div className="space-y-3">
      <WorkspaceOperationsSection
        operations={workspaceOperations}
        censorUsernameInLogs={censorUsernameInLogs}
      />
      {adapterInvokePayload && (
        <RunInvocationCard payload={adapterInvokePayload} censorUsernameInLogs={censorUsernameInLogs} />
      )}

      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">
          Transcript ({transcript.length})
        </span>
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-border/70 bg-background/70 p-0.5">
            {(["nice", "raw"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className={cn(
                  "rounded-md px-2.5 py-1 text-(length:--text-micro) font-medium capitalize transition-colors",
                  transcriptMode === mode
                    ? "bg-accent text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setTranscriptMode(mode)}
              >
                {mode}
              </button>
            ))}
          </div>
          {isLive && !isFollowing && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                const container = getScrollContainer();
                isFollowingRef.current = true;
                setIsFollowing(true);
                scrollToContainerBottom(container, "auto");
                lastMetricsRef.current = readScrollMetrics(container);
              }}
            >
              Jump to live
            </Button>
          )}
          {isLive && (
            <span className={uiStyle("flex items-center gap-1 text-xs text-blue-600 dark:text-blue-400", "flex items-center gap-1 text-xs text-info")}>
              <span className="relative flex h-2 w-2">
                <span className={`animate-pulse absolute inline-flex h-full w-full rounded-full ${uiStyle("bg-blue-400", "bg-interactive")} opacity-75`} />
                <span className={uiStyle("relative inline-flex rounded-full h-2 w-2 bg-blue-500", "relative inline-flex rounded-full h-2 w-2 bg-interactive")} />
              </span>
              Live
            </span>
          )}
        </div>
      </div>
      <div className="max-h-(--sz-38rem) overflow-y-auto rounded-2xl border border-border/70 bg-background/40 p-3 sm:p-4">
        <RunTranscriptView
          entries={transcript}
          toolDecisions={toolDecisionLookup.data?.decisions ?? []}
          mode={transcriptMode}
          streaming={isLive}
          limit={isLive ? LIVE_TRANSCRIPT_RENDER_LIMIT : undefined}
          emptyMessage={run.logRef ? "Waiting for transcript..." : "No persisted transcript for this run."}
        />
        {hasMoreLog && (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={persistedLog.view.retry}
              disabled={loadingMoreLog}
            >
              {loadingMoreLog ? "Loading..." : "Load more log"}
            </Button>
            <span className="text-xs text-muted-foreground">
              Showing the first {Math.round(logOffset / 1024).toLocaleString("en-US")} KB
              {typeof run.logBytes === "number" && run.logBytes > 0
                ? ` of ${Math.round(run.logBytes / 1024).toLocaleString("en-US")} KB`
                : ""}
            </span>
          </div>
        )}
        {logError != null && <QueryErrorState className="mt-3" error={logError} action="load the run log" onRetry={persistedLog.view.retry} retrying={loadingMoreLog} />}
        <div ref={logEndRef} />
      </div>

      {(run.status === "failed" || run.status === "timed_out") && (
        <div className={cn(`rounded-lg border ${uiStyle("border-red-300 dark:border-red-500/30 bg-red-50 dark:bg-red-950/20", "border-destructive/30 bg-danger-surface")} p-3 space-y-2`, ANALYTICS_MASK_CLASS)}>
          <div className={uiStyle("text-xs font-medium text-red-700 dark:text-red-300", "text-xs font-medium text-destructive")}>Failure details</div>
          {run.error && (
            <div className={uiStyle("text-xs text-red-600 dark:text-red-200", "text-xs text-destructive")}>
              <span className={uiStyle("text-red-700 dark:text-red-300", "text-destructive")}>Error: </span>
              <ProviderLimitMessage>{redactPathText(run.error, censorUsernameInLogs)}</ProviderLimitMessage>
            </div>
          )}
          {run.stderrExcerpt && run.stderrExcerpt.trim() && (
            <div>
              <div className={uiStyle("text-xs text-red-700 dark:text-red-300 mb-1", "text-xs text-destructive mb-1")}>stderr excerpt</div>
              <pre className={cn(uiStyle("bg-red-50 dark:bg-neutral-950 rounded-md p-2 text-xs overflow-x-auto whitespace-pre-wrap text-red-800 dark:text-red-100", "bg-danger-surface rounded-md p-2 text-xs overflow-x-auto whitespace-pre-wrap text-destructive"), ANALYTICS_MASK_CLASS)}>
                {redactPathText(run.stderrExcerpt, censorUsernameInLogs)}
              </pre>
            </div>
          )}
          {run.resultJson && (
            <div>
              <div className={uiStyle("text-xs text-red-700 dark:text-red-300 mb-1", "text-xs text-destructive mb-1")}>adapter result JSON</div>
              <pre className={cn(uiStyle("bg-red-50 dark:bg-neutral-950 rounded-md p-2 text-xs overflow-x-auto whitespace-pre-wrap text-red-800 dark:text-red-100", "bg-danger-surface rounded-md p-2 text-xs overflow-x-auto whitespace-pre-wrap text-destructive"), ANALYTICS_MASK_CLASS)}>
                {JSON.stringify(redactPathValue(run.resultJson, censorUsernameInLogs), null, 2)}
              </pre>
            </div>
          )}
          {run.stdoutExcerpt && run.stdoutExcerpt.trim() && !run.resultJson && (
            <div>
              <div className={uiStyle("text-xs text-red-700 dark:text-red-300 mb-1", "text-xs text-destructive mb-1")}>stdout excerpt</div>
              <pre className={cn(uiStyle("bg-red-50 dark:bg-neutral-950 rounded-md p-2 text-xs overflow-x-auto whitespace-pre-wrap text-red-800 dark:text-red-100", "bg-danger-surface rounded-md p-2 text-xs overflow-x-auto whitespace-pre-wrap text-destructive"), ANALYTICS_MASK_CLASS)}>
                {redactPathText(run.stdoutExcerpt, censorUsernameInLogs)}
              </pre>
            </div>
          )}
        </div>
      )}

      {(events.length > 0 || eventsError) && (
        <div>
          <div className="mb-2 text-xs font-medium text-muted-foreground">Events ({events.length})</div>
          {eventsError && <p className="text-sm text-destructive">{eventsError}</p>}
          {(hasMoreEvents || eventsError) && (
            <Button variant="outline" size="sm" disabled={loadingMoreEvents} onClick={() => loadMoreEventsRef.current?.()}>
              {loadingMoreEvents ? "Loading..." : eventsError ? "Retry events" : "Load more events"}
            </Button>
          )}
          <div className={cn(`${uiStyle("bg-neutral-100 dark:bg-neutral-950", "bg-muted")} rounded-lg p-3 font-mono text-xs space-y-0.5`, ANALYTICS_MASK_CLASS)}>
            {events.map((evt) => {
              const color = evt.color
                ?? (evt.level ? levelColors[evt.level] : null)
                ?? (evt.stream ? streamColors[evt.stream] : null)
                ?? "text-foreground";

              return (
                <div key={`${evt.runId}:${evt.seq}`} className="flex gap-2">
                  <span className={`${uiStyle("text-neutral-400 dark:text-neutral-600", "text-muted-foreground")} shrink-0 select-none w-16`}>
                    {new Date(evt.createdAt).toLocaleTimeString("en-US", { hour12: false })}
                  </span>
                  <span className={cn("shrink-0 w-14", evt.stream ? (streamColors[evt.stream] ?? uiStyle("text-neutral-500", "text-muted-foreground")) : uiStyle("text-neutral-500", "text-muted-foreground"))}>
                    {evt.stream ? `[${evt.stream}]` : ""}
                  </span>
                  <span className={cn("break-all", color)}>
                    {evt.message
                      ? <ProviderLimitMessage>{redactPathText(evt.message, censorUsernameInLogs)}</ProviderLimitMessage>
                      : evt.payload
                        ? JSON.stringify(redactPathValue(evt.payload, censorUsernameInLogs))
                        : ""}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
