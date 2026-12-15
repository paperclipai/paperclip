import type { LiveEvent, LiveEventType } from "@paperclipai/shared";
import {
  ingestCompanyResyncSignal,
  ingestRemoteLiveEvent,
  subscribeLocalOutboundLiveEvents,
  type CompanyLiveResyncSignal,
  type LiveEventResyncReason,
} from "./live-events.js";

export const PEER_LIVE_EVENTS_TOPIC = "live-events" as const;

export const DEFAULT_PEER_LIVE_EVENT_MAX_BATCH_ITEMS = 64;
export const DEFAULT_PEER_LIVE_EVENT_MAX_BATCH_BYTES = 256 * 1024;
export const DEFAULT_PEER_LIVE_EVENT_MAX_PENDING_BATCHES = 256;
export const DEFAULT_PEER_LIVE_EVENT_MAX_REORDER_ITEMS = 16;
export const DEFAULT_PEER_LIVE_EVENT_REORDER_TIMEOUT_MS = 150;
export const DEFAULT_PEER_LIVE_EVENT_MAX_TRACKED_ORIGINS = 128;
export const DEFAULT_PEER_LIVE_EVENT_ORIGIN_TTL_MS = 10 * 60 * 1000;

const MAX_ORIGIN_BOOT_ID_LENGTH = 256;
const ISO_TIMESTAMP_PLACEHOLDER = "2026-01-01T00:00:00.000Z";

export type PeerLiveEventFrame =
  | {
      kind: "event";
      originSeq: number;
      event: LiveEvent;
    }
  | {
      kind: "resync";
      originSeq: number;
      companyId: string;
      reason: LiveEventResyncReason;
    };

export interface PeerLiveEventBatchEnvelope {
  version: 1;
  originBootId: string;
  sentAt: string;
  frames: PeerLiveEventFrame[];
}

export interface PeerLiveEventTransport {
  localBootId: string;
  broadcast(envelope: PeerLiveEventBatchEnvelope): Promise<void> | void;
  onError?: (error: unknown, envelope: PeerLiveEventBatchEnvelope) => void;
}

export interface LiveEventPeerBridgeOptions {
  maxBatchItems?: number;
  maxBatchBytes?: number;
  maxPendingBatches?: number;
  maxReorderItems?: number;
  reorderTimeoutMs?: number;
  maxTrackedOrigins?: number;
  originTtlMs?: number;
  now?: () => number;
}

export interface CreateLiveEventPeerBridgeOptions extends LiveEventPeerBridgeOptions {
  localBootId?: string;
  transport?: PeerLiveEventTransport;
  ingestEvent?: (event: LiveEvent) => void;
  ingestResync?: (signal: CompanyLiveResyncSignal) => void;
  subscribeOutbound?: (listener: (event: LiveEvent) => void) => () => void;
}

export interface ReceivePeerLiveEventBatchResult {
  accepted: boolean;
  reason?: "invalid_envelope" | "self_origin";
  applied: number;
  droppedDuplicates: number;
  buffered: number;
  resyncs: number;
}

export interface LiveEventPeerBridgeMetrics {
  trackedOrigins: number;
  bufferedFrames: number;
  pendingOutboundFrames: number;
  inFlightBroadcasts: number;
  nextOriginSeq: number;
}

export interface LiveEventPeerBridge {
  enqueueOutbound(event: LiveEvent): void;
  flush(): Promise<void>;
  receiveBatch(
    envelope: unknown,
    options?: { localBootId?: string },
  ): ReceivePeerLiveEventBatchResult;
  metrics(): LiveEventPeerBridgeMetrics;
  dispose(): void;
}

interface OriginTracker {
  originBootId: string;
  lastAppliedSeq: number;
  lastSeenAt: number;
  buffered: Map<number, PeerLiveEventFrame>;
  gapTimer: ReturnType<typeof setTimeout> | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidOriginSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function normalizeIncomingFrame(raw: unknown): PeerLiveEventFrame | null {
  if (!isPlainRecord(raw) || !isValidOriginSeq(raw.originSeq)) {
    return null;
  }

  if (raw.kind === "resync") {
    if (
      typeof raw.companyId !== "string" ||
      raw.companyId.length === 0 ||
      typeof raw.reason !== "string" ||
      raw.reason.length === 0
    ) {
      return {
        kind: "resync",
        originSeq: raw.originSeq,
        companyId: typeof raw.companyId === "string" && raw.companyId.length > 0 ? raw.companyId : "*",
        reason: "peer_sequence_gap",
      };
    }
    return {
      kind: "resync",
      originSeq: raw.originSeq,
      companyId: raw.companyId,
      reason: raw.reason as LiveEventResyncReason,
    };
  }

  if (raw.kind === "event" && isPlainRecord(raw.event)) {
    const candidate = raw.event;
    if (
      typeof candidate.companyId === "string" &&
      candidate.companyId.length > 0 &&
      typeof candidate.type === "string" &&
      candidate.type.length > 0 &&
      isPlainRecord(candidate.payload)
    ) {
      return {
        kind: "event",
        originSeq: raw.originSeq,
        event: {
          id: typeof candidate.id === "number" && Number.isSafeInteger(candidate.id) ? candidate.id : raw.originSeq,
          companyId: candidate.companyId,
          type: candidate.type as LiveEventType,
          createdAt:
            typeof candidate.createdAt === "string" && candidate.createdAt.length > 0
              ? candidate.createdAt
              : new Date().toISOString(),
          payload: candidate.payload,
        },
      };
    }
    return {
      kind: "resync",
      originSeq: raw.originSeq,
      companyId: typeof candidate.companyId === "string" && candidate.companyId.length > 0 ? candidate.companyId : "*",
      reason: "peer_sequence_gap",
    };
  }

  // Preserve the sequence slot as a wildcard resync rather than silently dropping it.
  return {
    kind: "resync",
    originSeq: raw.originSeq,
    companyId: "*",
    reason: "peer_sequence_gap",
  };
}

export function isPeerLiveEventBatchEnvelope(value: unknown): value is PeerLiveEventBatchEnvelope {
  if (!isPlainRecord(value)) return false;
  if (value.version !== 1) return false;
  if (
    typeof value.originBootId !== "string" ||
    value.originBootId.length === 0 ||
    value.originBootId.length > MAX_ORIGIN_BOOT_ID_LENGTH
  ) {
    return false;
  }
  if (!Array.isArray(value.frames)) return false;
  return true;
}

function safeSerializeFrameBytes(frame: PeerLiveEventFrame): number | null {
  try {
    return Buffer.byteLength(JSON.stringify(frame));
  } catch {
    return null;
  }
}

export function createLiveEventPeerBridge(options: CreateLiveEventPeerBridgeOptions = {}): LiveEventPeerBridge {
  const transport = options.transport;
  const configuredLocalBootId = options.localBootId ?? transport?.localBootId ?? "";
  const maxBatchItems = Math.max(1, options.maxBatchItems ?? DEFAULT_PEER_LIVE_EVENT_MAX_BATCH_ITEMS);
  const maxBatchBytes = Math.max(256, options.maxBatchBytes ?? DEFAULT_PEER_LIVE_EVENT_MAX_BATCH_BYTES);
  const maxPendingBatches = Math.max(1, options.maxPendingBatches ?? DEFAULT_PEER_LIVE_EVENT_MAX_PENDING_BATCHES);
  const maxReorderItems = Math.max(1, options.maxReorderItems ?? DEFAULT_PEER_LIVE_EVENT_MAX_REORDER_ITEMS);
  const reorderTimeoutMs = Math.max(1, options.reorderTimeoutMs ?? DEFAULT_PEER_LIVE_EVENT_REORDER_TIMEOUT_MS);
  const maxTrackedOrigins = Math.max(1, options.maxTrackedOrigins ?? DEFAULT_PEER_LIVE_EVENT_MAX_TRACKED_ORIGINS);
  const originTtlMs = Math.max(1, options.originTtlMs ?? DEFAULT_PEER_LIVE_EVENT_ORIGIN_TTL_MS);
  const now = options.now ?? (() => Date.now());

  const ingestEvent = options.ingestEvent ?? ((event: LiveEvent) => {
    ingestRemoteLiveEvent(event);
  });
  const ingestResync = options.ingestResync ?? ((signal: CompanyLiveResyncSignal) => {
    ingestCompanyResyncSignal(signal);
  });

  const baseEnvelopeBytes = Buffer.byteLength(
    JSON.stringify({
      version: 1,
      originBootId: configuredLocalBootId,
      sentAt: ISO_TIMESTAMP_PLACEHOLDER,
      frames: [],
    }),
  );

  let disposed = false;
  let nextOriginSeq = 0;
  let pendingFrames: PeerLiveEventFrame[] = [];
  let pendingBytes = baseEnvelopeBytes;
  const readyBatches: PeerLiveEventBatchEnvelope[] = [];
  let microtaskScheduled = false;
  const inFlightBroadcasts = new Set<Promise<void>>();
  const origins = new Map<string, OriginTracker>();

  function buildEnvelope(frames: PeerLiveEventFrame[]): PeerLiveEventBatchEnvelope {
    return {
      version: 1,
      originBootId: configuredLocalBootId,
      sentAt: new Date(now()).toISOString(),
      frames,
    };
  }

  function sealPendingBatch() {
    if (pendingFrames.length === 0) return;
    if (readyBatches.length >= maxPendingBatches) {
      // Bound outbound memory under extreme synchronous floods by collapsing
      // the oldest queued prefix into one wildcard resync while preserving
      // readyBatches.length <= maxPendingBatches.
      let lastDroppedSeq: number | undefined;
      while (readyBatches.length >= Math.max(1, maxPendingBatches - 1)) {
        const dropped = readyBatches.shift();
        const seq = dropped?.frames.at(-1)?.originSeq;
        if (seq !== undefined) {
          lastDroppedSeq = seq;
        }
        if (maxPendingBatches === 1) break;
      }
      if (lastDroppedSeq !== undefined && maxPendingBatches > 1) {
        readyBatches.unshift(
          buildEnvelope([
            {
              kind: "resync",
              originSeq: lastDroppedSeq,
              companyId: "*",
              reason: "delivery_overflow",
            },
          ]),
        );
      }
    }
    readyBatches.push(buildEnvelope(pendingFrames));
    pendingFrames = [];
    pendingBytes = baseEnvelopeBytes;
  }

  function dispatchQueuedBatches() {
    microtaskScheduled = false;
    if (disposed || !transport) {
      pendingFrames = [];
      pendingBytes = baseEnvelopeBytes;
      readyBatches.length = 0;
      return;
    }

    sealPendingBatch();
    if (readyBatches.length === 0) return;

    const batches = readyBatches.splice(0, readyBatches.length);
    for (const envelope of batches) {
      let broadcastPromise: Promise<void>;
      try {
        broadcastPromise = Promise.resolve(transport.broadcast(envelope)).catch((error) => {
          transport.onError?.(error, envelope);
        });
      } catch (error) {
        transport.onError?.(error, envelope);
        continue;
      }
      inFlightBroadcasts.add(broadcastPromise);
      void broadcastPromise.finally(() => {
        inFlightBroadcasts.delete(broadcastPromise);
      });
    }
  }

  function enqueueOutbound(event: LiveEvent) {
    if (disposed || !transport) return;

    nextOriginSeq += 1;
    const originSeq = nextOriginSeq;
    const candidate: PeerLiveEventFrame = {
      kind: "event",
      originSeq,
      event,
    };

    let frame: PeerLiveEventFrame = candidate;
    let frameBytes = safeSerializeFrameBytes(candidate);
    if (frameBytes === null) {
      frame = {
        kind: "resync",
        originSeq,
        companyId: event.companyId,
        reason: "unserializable_peer_event",
      };
      frameBytes = Buffer.byteLength(JSON.stringify(frame));
    } else if (baseEnvelopeBytes + frameBytes > maxBatchBytes) {
      frame = {
        kind: "resync",
        originSeq,
        companyId: event.companyId,
        reason: "oversized_peer_event",
      };
      frameBytes = Buffer.byteLength(JSON.stringify(frame));
    }

    const separatorBytes = pendingFrames.length > 0 ? 1 : 0;
    if (
      pendingFrames.length > 0 &&
      (pendingFrames.length >= maxBatchItems || pendingBytes + separatorBytes + frameBytes > maxBatchBytes)
    ) {
      sealPendingBatch();
    }

    const nextSeparator = pendingFrames.length > 0 ? 1 : 0;
    pendingFrames.push(frame);
    pendingBytes += nextSeparator + frameBytes;

    if (!microtaskScheduled) {
      microtaskScheduled = true;
      queueMicrotask(dispatchQueuedBatches);
    }
  }

  async function flush(): Promise<void> {
    if (microtaskScheduled || pendingFrames.length > 0 || readyBatches.length > 0) {
      dispatchQueuedBatches();
    }
    while (inFlightBroadcasts.size > 0) {
      await Promise.all([...inFlightBroadcasts]);
    }
  }

  function applyFrame(frame: PeerLiveEventFrame, originBootId: string): boolean {
    if (frame.kind === "event") {
      ingestEvent(frame.event);
      return false;
    }
    ingestResync({
      companyId: frame.companyId,
      reason: frame.reason,
      originBootId,
      createdAt: new Date(now()).toISOString(),
    });
    return true;
  }

  function drainContiguous(tracker: OriginTracker): { applied: number; resyncs: number } {
    let applied = 0;
    let resyncs = 0;
    while (tracker.buffered.has(tracker.lastAppliedSeq + 1)) {
      const nextSeq = tracker.lastAppliedSeq + 1;
      const frame = tracker.buffered.get(nextSeq)!;
      tracker.buffered.delete(nextSeq);
      tracker.lastAppliedSeq = nextSeq;
      const wasResync = applyFrame(frame, tracker.originBootId);
      applied += 1;
      if (wasResync) resyncs += 1;
    }
    return { applied, resyncs };
  }

  function clearGapTimer(tracker: OriginTracker) {
    if (tracker.gapTimer !== null) {
      clearTimeout(tracker.gapTimer);
      tracker.gapTimer = null;
    }
  }

  function armGapTimer(tracker: OriginTracker) {
    if (disposed || tracker.buffered.size === 0 || tracker.gapTimer !== null) return;
    tracker.gapTimer = setTimeout(() => {
      tracker.gapTimer = null;
      if (disposed || tracker.buffered.size === 0) return;
      recoverBufferedGap(tracker);
    }, reorderTimeoutMs);
    tracker.gapTimer.unref?.();
  }

  function findMinBufferedSeq(buffered: Map<number, PeerLiveEventFrame>): number | null {
    let minSeq: number | null = null;
    for (const seq of buffered.keys()) {
      if (minSeq === null || seq < minSeq) {
        minSeq = seq;
      }
    }
    return minSeq;
  }

  function recoverBufferedGap(tracker: OriginTracker): { applied: number; resyncs: number } {
    clearGapTimer(tracker);
    if (tracker.buffered.size === 0) {
      return { applied: 0, resyncs: 0 };
    }

    // Emit one wildcard resync covering the missing sequence slot(s) before
    // advancing past the gap so connected WebSocket clients never silently miss
    // state transitions belonging to an unknown company.
    ingestResync({
      companyId: "*",
      reason: "peer_sequence_gap",
      originBootId: tracker.originBootId,
      createdAt: new Date(now()).toISOString(),
    });

    let applied = 0;
    let resyncs = 1;

    do {
      const minSeq = findMinBufferedSeq(tracker.buffered);
      if (minSeq === null) break;
      tracker.lastAppliedSeq = minSeq - 1;
      const drained = drainContiguous(tracker);
      applied += drained.applied;
      resyncs += drained.resyncs;
    } while (tracker.buffered.size > maxReorderItems);

    if (tracker.buffered.size > 0) {
      armGapTimer(tracker);
    }

    return { applied, resyncs };
  }

  function pruneStaleOriginsLazily(nowMs: number) {
    for (const [originBootId, tracker] of origins) {
      if (tracker.buffered.size === 0 && nowMs - tracker.lastSeenAt >= originTtlMs) {
        clearGapTimer(tracker);
        origins.delete(originBootId);
      }
    }
  }

  function evictOldestOriginIfFull() {
    while (origins.size >= maxTrackedOrigins) {
      const oldestKey = origins.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = origins.get(oldestKey)!;
      origins.delete(oldestKey);
      clearGapTimer(oldest);
      if (oldest.buffered.size > 0) {
        ingestResync({
          companyId: "*",
          reason: "peer_sequence_gap",
          originBootId: oldest.originBootId,
          createdAt: new Date(now()).toISOString(),
        });
        oldest.buffered.clear();
      }
    }
  }

  function getOrCreateOriginTracker(originBootId: string, firstSeq: number, nowMs: number): OriginTracker {
    const existing = origins.get(originBootId);
    if (existing) {
      existing.lastSeenAt = nowMs;
      // Refresh insertion order for LRU eviction.
      origins.delete(originBootId);
      origins.set(originBootId, existing);
      return existing;
    }

    pruneStaleOriginsLazily(nowMs);
    evictOldestOriginIfFull();

    // If a brand-new origin starts with a small seq (e.g., seq 2 arriving 1ms
    // before seq 1 right after worker startup), anchor at 0 so the reorder
    // buffer can wait briefly for seq 1. If a newly scaled-up receiver joins a
    // long-running origin mid-stream (e.g., seq 5001), anchor at firstSeq - 1
    // so it applies immediately without a false resync.
    const initialLastAppliedSeq = firstSeq <= maxReorderItems + 1 ? 0 : firstSeq - 1;
    const created: OriginTracker = {
      originBootId,
      lastAppliedSeq: initialLastAppliedSeq,
      lastSeenAt: nowMs,
      buffered: new Map(),
      gapTimer: null,
    };
    origins.set(originBootId, created);
    return created;
  }

  function receiveBatch(
    envelope: unknown,
    receiveOptions?: { localBootId?: string },
  ): ReceivePeerLiveEventBatchResult {
    if (disposed || !isPeerLiveEventBatchEnvelope(envelope)) {
      return {
        accepted: false,
        reason: "invalid_envelope",
        applied: 0,
        droppedDuplicates: 0,
        buffered: 0,
        resyncs: 0,
      };
    }

    const selfBootId = receiveOptions?.localBootId ?? configuredLocalBootId;
    if (selfBootId && envelope.originBootId === selfBootId) {
      return {
        accepted: false,
        reason: "self_origin",
        applied: 0,
        droppedDuplicates: 0,
        buffered: 0,
        resyncs: 0,
      };
    }

    if (envelope.frames.length === 0) {
      return {
        accepted: true,
        applied: 0,
        droppedDuplicates: 0,
        buffered: 0,
        resyncs: 0,
      };
    }

    const normalizedFrames: PeerLiveEventFrame[] = [];
    for (const rawFrame of envelope.frames) {
      const normalized = normalizeIncomingFrame(rawFrame);
      if (normalized) {
        normalizedFrames.push(normalized);
      }
    }

    if (normalizedFrames.length === 0) {
      return {
        accepted: false,
        reason: "invalid_envelope",
        applied: 0,
        droppedDuplicates: 0,
        buffered: 0,
        resyncs: 0,
      };
    }

    normalizedFrames.sort((a, b) => a.originSeq - b.originSeq);

    const tracker = getOrCreateOriginTracker(envelope.originBootId, normalizedFrames[0]!.originSeq, now());

    let applied = 0;
    let droppedDuplicates = 0;
    let resyncs = 0;

    for (const frame of normalizedFrames) {
      if (frame.originSeq <= tracker.lastAppliedSeq || tracker.buffered.has(frame.originSeq)) {
        droppedDuplicates += 1;
        continue;
      }

      if (frame.originSeq === tracker.lastAppliedSeq + 1) {
        tracker.lastAppliedSeq = frame.originSeq;
        const wasResync = applyFrame(frame, tracker.originBootId);
        applied += 1;
        if (wasResync) resyncs += 1;

        const drained = drainContiguous(tracker);
        applied += drained.applied;
        resyncs += drained.resyncs;
        continue;
      }

      tracker.buffered.set(frame.originSeq, frame);
    }

    if (tracker.buffered.size > maxReorderItems) {
      const recovered = recoverBufferedGap(tracker);
      applied += recovered.applied;
      resyncs += recovered.resyncs;
    } else if (tracker.buffered.size > 0) {
      armGapTimer(tracker);
    } else {
      clearGapTimer(tracker);
    }

    return {
      accepted: true,
      applied,
      droppedDuplicates,
      buffered: tracker.buffered.size,
      resyncs,
    };
  }

  const unsubscribeOutbound =
    transport && options.subscribeOutbound ? options.subscribeOutbound(enqueueOutbound) : undefined;

  function metrics(): LiveEventPeerBridgeMetrics {
    let bufferedFrames = 0;
    for (const tracker of origins.values()) {
      bufferedFrames += tracker.buffered.size;
    }
    const pendingOutboundFrames =
      pendingFrames.length + readyBatches.reduce((total, batch) => total + batch.frames.length, 0);
    return {
      trackedOrigins: origins.size,
      bufferedFrames,
      pendingOutboundFrames,
      inFlightBroadcasts: inFlightBroadcasts.size,
      nextOriginSeq,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubscribeOutbound?.();
    pendingFrames = [];
    pendingBytes = baseEnvelopeBytes;
    readyBatches.length = 0;
    for (const tracker of origins.values()) {
      clearGapTimer(tracker);
      tracker.buffered.clear();
    }
    origins.clear();
  }

  return {
    enqueueOutbound,
    flush,
    receiveBatch,
    metrics,
    dispose,
  };
}

let defaultBridge: LiveEventPeerBridge | null = null;

function ensureDefaultBridge(): LiveEventPeerBridge {
  if (!defaultBridge) {
    defaultBridge = createLiveEventPeerBridge();
  }
  return defaultBridge;
}

/**
 * Attach a peer IPC transport to the process-wide live-events bus.
 * Returns an idempotent detach function that restores the zero-overhead N=1 fast path.
 */
export function attachLiveEventPeerTransport(
  transport: PeerLiveEventTransport,
  options: LiveEventPeerBridgeOptions = {},
): () => void {
  detachLiveEventPeerTransport();
  const bridge = createLiveEventPeerBridge({
    ...options,
    localBootId: transport.localBootId,
    transport,
    subscribeOutbound: subscribeLocalOutboundLiveEvents,
  });
  defaultBridge = bridge;
  return () => {
    if (defaultBridge === bridge) {
      defaultBridge = null;
    }
    bridge.dispose();
  };
}

export function detachLiveEventPeerTransport(): void {
  const current = defaultBridge;
  defaultBridge = null;
  current?.dispose();
}

export async function flushLiveEventPeerTransport(): Promise<void> {
  if (!defaultBridge) return;
  await defaultBridge.flush();
}

export function receivePeerLiveEventBatch(
  envelope: unknown,
  options?: { localBootId?: string },
): ReceivePeerLiveEventBatchResult {
  return ensureDefaultBridge().receiveBatch(envelope, options);
}
