import type { LiveEvent } from "@paperclipai/shared";
import { subscribeCompanyResyncSignals } from "../services/live-events.js";
import { beginIdleTrackedWork } from "../services/task-admission.js";

export const LIVE_DELIVERY_MAX_ITEMS = 1_000;
export const LIVE_DELIVERY_MAX_BYTES = 1024 * 1024;
const CONGESTION_DEADLINE_MS = 5_000;
const SHARED_READS_MAX_AGE_MS = 250;
const SHARED_READS_MAX_EVENTS = 100;
export type LiveDeliveryReads = Map<string, Promise<unknown>>;
export function sharedDeliveryRead<T>(reads: LiveDeliveryReads | undefined, key: string, read: () => Promise<T>): Promise<T> {
  if (!reads) return read();
  const existing = reads.get(key);
  if (existing) return existing as Promise<T>;
  const pending = read();
  reads.set(key, pending);
  pending.catch(() => { if (reads.get(key) === pending) reads.delete(key); });
  return pending;
}
// Per-run streams: sent only to clients that asked for the run. Tool progress
// follows its run's transcript, since only an open transcript shows it.
const transcript = (event: LiveEvent) => event.type === "heartbeat.run.event" || event.type === "heartbeat.run.log"
  || event.type === "heartbeat.run.tool_progress";
const runId = (event: LiveEvent) => typeof event.payload.runId === "string" ? event.payload.runId : null;
interface Socket {
  readyState: number;
  bufferedAmount?: number;
  send(data: string, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
}

export function createLiveEventDelivery(input: {
  socket: Socket;
  companyId?: string;
  authorize(event: LiveEvent, reads: LiveDeliveryReads): Promise<LiveEvent | null>;
  decorate(event: LiveEvent): Promise<LiveEvent>;
  onError(error: unknown): void;
}) {
  const { socket } = input;
  let negotiated = false;
  let revision = 0;
  let interests = new Set<string>();
  let queued: Array<{ event: LiveEvent; encoded: string; bytes: number; epoch: number; seq: number }> = [];
  let queuedHead = 0;
  let enqueuedSeq = 0;
  let reads: LiveDeliveryReads = new Map();
  let readsCoverSeq = 0;
  let readsOpenedAt = 0;
  let readsServed = 0;
  function readsFor(seq: number) {
    const now = Date.now();
    if (seq > readsCoverSeq || readsServed >= SHARED_READS_MAX_EVENTS || now - readsOpenedAt >= SHARED_READS_MAX_AGE_MS) {
      reads = new Map(); readsCoverSeq = enqueuedSeq; readsOpenedAt = now; readsServed = 0;
    }
    readsServed += 1;
    return reads;
  }
  function closeReads() { reads = new Map(); readsCoverSeq = 0; }
  let retainedBytes = 0;
  let retainedItems = 0;
  let epoch = 0;
  let draining = false;
  let disposed = false;
  let needsResync = false;
  let resyncReason = "delivery_overflow";
  let notifiedRevision = -1;
  let congestionTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingReadTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeResync: (() => void) | undefined;
  const activityAt = new Map<string, number>();
  const isOpen = () => !disposed && socket.readyState === 1;
  const room = (bytes: number, items = 1) => retainedItems + items <= LIVE_DELIVERY_MAX_ITEMS
    && retainedBytes + bytes + (socket.bufferedAmount ?? 0) <= LIVE_DELIVERY_MAX_BYTES;
  const wants = (event: LiveEvent) => !negotiated || !transcript(event) || interests.has(runId(event) ?? "");
  function dispose() {
    disposed = true; epoch += 1;
    const stopResync = unsubscribeResync;
    unsubscribeResync = undefined;
    stopResync?.();
    for (let i = queuedHead; i < queued.length; i += 1) {
      const item = queued[i]!;
      retainedBytes -= item.bytes; retainedItems -= 1;
    }
    queued = []; queuedHead = 0; activityAt.clear(); closeReads();
    if (congestionTimer) clearTimeout(congestionTimer);
    if (pendingReadTimer) clearTimeout(pendingReadTimer);
    congestionTimer = pendingReadTimer = undefined;
  }
  function closeBacklog() {
    dispose();
    socket.close(1013, "persistent event backlog");
  }
  function control(value: object): boolean {
    const encoded = JSON.stringify(value);
    if (!isOpen() || !room(Buffer.byteLength(encoded))) return false;
    socket.send(encoded, error => { if (error) socket.close(1011, "live delivery failed"); });
    return true;
  }
  function resync() {
    if (!needsResync || !isOpen() || notifiedRevision === revision) return;
    if (control({ type: "live.resync", version: 1, revision, reason: resyncReason })) notifiedRevision = revision;
  }
  function overflow(reason = "delivery_overflow") {
    if (!isOpen()) return;
    if (!negotiated) { socket.close(1013, "event backlog"); return; }
    epoch += 1;
    for (let i = queuedHead; i < queued.length; i += 1) {
      const item = queued[i]!;
      retainedBytes -= item.bytes; retainedItems -= 1;
    }
    queued = []; queuedHead = 0;
    needsResync = true;
    resyncReason = reason;
    if (!congestionTimer) {
      congestionTimer = setTimeout(() => {
        congestionTimer = undefined;
        if (needsResync || draining || (socket.bufferedAmount ?? 0) >= LIVE_DELIVERY_MAX_BYTES / 2) closeBacklog();
      }, CONGESTION_DEADLINE_MS);
      congestionTimer.unref?.();
    }
    resync();
  }
  if (input.companyId) {
    unsubscribeResync = subscribeCompanyResyncSignals(input.companyId, signal => overflow(signal.reason));
  }
  function project(event: LiveEvent): LiveEvent | null {
    if (wants(event)) return event;
    const id = runId(event);
    if (!id) return null;
    const now = Date.now();
    if (now - (activityAt.get(id) ?? -Infinity) < 1_000) return null;
    if (activityAt.size >= LIVE_DELIVERY_MAX_ITEMS) activityAt.delete(activityAt.keys().next().value!);
    activityAt.set(id, now);
    return { ...event, type: "heartbeat.run.activity", payload: { runId: id, agentId: event.payload.agentId,
      lastOutputAt: event.createdAt } };
  }
  async function drain() {
    if (draining) return;
    draining = true;
    const finishIdleWork = beginIdleTrackedWork();
    try {
      while (queuedHead < queued.length && isOpen()) {
        const item = queued[queuedHead++]!;
        if (queuedHead === queued.length) {
          queued = [];
          queuedHead = 0;
        } else if (queuedHead >= 64) {
          queued = queued.slice(queuedHead);
          queuedHead = 0;
        }
        try {
          if (item.epoch !== epoch || !wants(item.event)) continue;
          pendingReadTimer = setTimeout(closeBacklog, CONGESTION_DEADLINE_MS);
          pendingReadTimer.unref?.();
          const visible = await input.authorize(item.event, readsFor(item.seq));
          if (!visible || item.epoch !== epoch || !wants(item.event) || !isOpen()) continue;
          const decorated = transcript(visible) || visible.type === "heartbeat.run.activity"
            ? visible : await input.decorate(visible);
          if (item.epoch !== epoch || !wants(item.event) || !isOpen()) continue;
          const encoded = decorated === item.event ? item.encoded : JSON.stringify(decorated);
          const bytes = decorated === item.event ? item.bytes : Buffer.byteLength(encoded);
          if (bytes > LIVE_DELIVERY_MAX_BYTES || retainedBytes - item.bytes + bytes + (socket.bufferedAmount ?? 0) > LIVE_DELIVERY_MAX_BYTES) {
            overflow(); continue;
          }
          socket.send(encoded, error => {
            if (error) socket.close(1011, "live delivery failed");
            else resync();
          });
        } catch (error) {
          if (!isOpen()) continue;
          input.onError(error);
          if (negotiated) overflow();
        } finally {
          if (pendingReadTimer) clearTimeout(pendingReadTimer);
          pendingReadTimer = undefined;
          retainedBytes -= item.bytes; retainedItems -= 1;
        }
      }
    } finally {
      closeReads();
      try { draining = false; resync(); }
      finally { finishIdleWork(); }
    }
  }
  return {
    receive(raw: string) {
      if (!isOpen()) return;
      if (Buffer.byteLength(raw) > 64 * 1024) { socket.close(1009, "interest message too large"); return; }
      let value: unknown;
      try { value = JSON.parse(raw); } catch { return; }
      if (!value || typeof value !== "object") return;
      if ((value as { type?: unknown }).type === "live.hello") {
        if ((value as { version?: unknown }).version === 1) control({ type: "live.capabilities", version: 1, capabilities: ["run-interests"] });
        return;
      }
      if ((value as { type?: unknown }).type !== "live.interests") return;
      const message = value as { version?: unknown; revision?: unknown; runIds?: unknown };
      if (message.version !== 1 || !Number.isSafeInteger(message.revision) || Number(message.revision) <= revision
        || !Array.isArray(message.runIds) || message.runIds.length > LIVE_DELIVERY_MAX_ITEMS
        || message.runIds.some(id => typeof id !== "string" || id.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(id))) {
        socket.close(1008, "invalid run interests"); return;
      }
      negotiated = true;
      const unnotifiedGap = needsResync && notifiedRevision !== revision;
      revision = Number(message.revision);
      interests = new Set(message.runIds);
      needsResync = unnotifiedGap;
      if (control({ type: "live.subscribed", version: 1, revision })) {
        resync();
        if (!needsResync && !draining && (socket.bufferedAmount ?? 0) < LIVE_DELIVERY_MAX_BYTES / 2 && congestionTimer) {
          clearTimeout(congestionTimer); congestionTimer = undefined;
        }
      } else overflow();
    },
    enqueue(source: LiveEvent) {
      if (!isOpen()) return;
      if (source.type === "heartbeat.run.status") activityAt.delete(runId(source) ?? "");
      if (needsResync) return;
      const event = project(source);
      if (!event) return;
      const encoded = JSON.stringify(event);
      const bytes = Buffer.byteLength(encoded);
      if (!room(bytes)) { overflow(); return; }
      queued.push({ event, encoded, bytes, epoch, seq: ++enqueuedSeq }); retainedBytes += bytes; retainedItems += 1;
      void drain();
    },
    requestResync: (reason?: string) => overflow(typeof reason === "string" && reason.length > 0 ? reason : "controller_change"),
    dispose,
    metrics: () => ({ retainedBytes, retainedItems, negotiated, revision, needsResync }),
  };
}
