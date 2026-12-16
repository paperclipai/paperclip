import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@paperclipai/shared";
import { createLiveEventDelivery } from "../realtime/live-event-delivery.js";
import {
  hasLocalOutboundLiveEventListeners,
  publishLiveEvent,
  subscribeCompanyLiveEvents,
  subscribeCompanyResyncSignals,
  type CompanyLiveResyncSignal,
} from "./live-events.js";
import {
  attachLiveEventPeerTransport,
  createLiveEventPeerBridge,
  detachLiveEventPeerTransport,
  flushLiveEventPeerTransport,
  PEER_LIVE_EVENTS_TOPIC,
  receivePeerLiveEventBatch,
  type PeerLiveEventBatchEnvelope,
} from "./live-events-peer-bridge.js";

interface HttpPeerServer {
  url: string;
  receivedEnvelopes: PeerLiveEventBatchEnvelope[];
  close: () => Promise<void>;
}

async function startPeerHttpServer(
  onEnvelope: (envelope: PeerLiveEventBatchEnvelope) => void,
): Promise<HttpPeerServer> {
  const receivedEnvelopes: PeerLiveEventBatchEnvelope[] = [];
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== `/internal/peer/v1/messages/${PEER_LIVE_EVENTS_TOPIC}`) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      try {
        const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8")) as PeerLiveEventBatchEnvelope;
        receivedEnvelopes.push(envelope);
        onEnvelope(envelope);
        res.statusCode = 202;
        res.setHeader("connection", "close");
        res.end();
      } catch (error) {
        res.statusCode = 400;
        res.setHeader("connection", "close");
        res.end(error instanceof Error ? error.message : "bad request");
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/internal/peer/v1/messages/${PEER_LIVE_EVENTS_TOPIC}`,
    receivedEnvelopes,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function postEnvelope(url: string, envelope: PeerLiveEventBatchEnvelope): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close" },
    body: JSON.stringify(envelope),
  });
  await response.arrayBuffer();
  if (!response.ok) {
    throw new Error(`peer POST failed with status ${response.status}`);
  }
}

function createWsDeliveryFixture(companyId: string, runIds: string[] = ["run-1"]) {
  const frames: Array<Record<string, unknown>> = [];
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: vi.fn((text: string, callback?: (error?: Error) => void) => {
      frames.push(JSON.parse(text) as Record<string, unknown>);
      callback?.();
    }),
    close: vi.fn(() => {
      socket.readyState = 3;
    }),
  };
  const delivery = createLiveEventDelivery({
    socket,
    companyId,
    authorize: async (event) => event,
    decorate: async (event) => event,
    onError: (error) => {
      throw error;
    },
  });
  const subscribeInterests = (nextRunIds: string[], revision = 1) => {
    delivery.receive(JSON.stringify({ type: "live.interests", version: 1, revision, runIds: nextRunIds }));
  };
  subscribeInterests(runIds, 1);
  return { socket, frames, delivery, subscribeInterests };
}

const settleMicrotasks = async () => {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve();
  }
};

function makeEvent(id: number, companyId = "company-1", chunk = "ok"): LiveEvent {
  return {
    id,
    companyId,
    type: "heartbeat.run.log",
    createdAt: "2026-10-24T00:00:00.000Z",
    payload: { runId: "run-1", agentId: "agent-1", seq: id, chunk },
  };
}

afterEach(() => {
  detachLiveEventPeerTransport();
  vi.useRealTimers();
});

describe("live-events-peer-bridge", () => {
  it("prevents infinite rebroadcast loops across two bidirectional real HTTP peers", async () => {
    const peerAEvents: LiveEvent[] = [];
    const peerBEvents: LiveEvent[] = [];

    let peerBServer!: HttpPeerServer;
    let peerAServer!: HttpPeerServer;

    const peerABridge = createLiveEventPeerBridge({
      localBootId: "peer-a",
      transport: {
        localBootId: "peer-a",
        broadcast: (envelope) => postEnvelope(peerBServer.url, envelope),
      },
      ingestEvent: (event) => {
        peerAEvents.push(event);
      },
      ingestResync: () => {},
    });

    const peerBBridge = createLiveEventPeerBridge({
      localBootId: "peer-b",
      transport: {
        localBootId: "peer-b",
        broadcast: (envelope) => postEnvelope(peerAServer.url, envelope),
      },
      ingestEvent: (event) => {
        peerBEvents.push(event);
        // Simulate receiving through the real process bus: ingesting a remote
        // event MUST NOT re-enter peerBBridge.enqueueOutbound.
      },
      ingestResync: () => {},
    });

    peerAServer = await startPeerHttpServer((envelope) => {
      peerABridge.receiveBatch(envelope);
    });
    peerBServer = await startPeerHttpServer((envelope) => {
      peerBBridge.receiveBatch(envelope);
    });

    try {
      // Also attach process-wide transport on peer-a to prove publish -> ingest -> no loop.
      const detach = attachLiveEventPeerTransport({
        localBootId: "peer-a",
        broadcast: (envelope) => postEnvelope(peerBServer.url, envelope),
      });
      try {
        publishLiveEvent({
          companyId: "company-loop",
          type: "heartbeat.run.status",
          payload: { runId: "run-1", status: "running" },
        });
        await flushLiveEventPeerTransport();
      } finally {
        detach();
      }

      // Peer B received exactly 1 envelope with 1 event and never echoed it back to Peer A.
      expect(peerBServer.receivedEnvelopes).toHaveLength(1);
      expect(peerBEvents).toHaveLength(1);
      expect(peerAServer.receivedEnvelopes).toHaveLength(0);
      expect(peerAEvents).toHaveLength(0);

      // Even if a misbehaving proxy echoes peer-a's own envelope back, self-origin is ignored.
      const selfResult = peerABridge.receiveBatch(peerBServer.receivedEnvelopes[0]!);
      expect(selfResult).toMatchObject({ accepted: false, reason: "self_origin", applied: 0 });
      expect(peerAEvents).toHaveLength(0);
    } finally {
      peerABridge.dispose();
      peerBBridge.dispose();
      await Promise.all([peerAServer.close(), peerBServer.close()]);
    }
  });

  it("streams bursty events from two real HTTP worker peers into createLiveEventDelivery WebSocket clients", async () => {
    const wsCompany1 = createWsDeliveryFixture("company-1", ["run-1"]);
    const wsCompany2 = createWsDeliveryFixture("company-2", ["run-2"]);
    const unsub1 = subscribeCompanyLiveEvents("company-1", (event) => wsCompany1.delivery.enqueue(event));
    const unsub2 = subscribeCompanyLiveEvents("company-2", (event) => wsCompany2.delivery.enqueue(event));

    // Web server receives peer batches from worker-1 and worker-2 over real HTTP.
    const webServer = await startPeerHttpServer((envelope) => {
      receivePeerLiveEventBatch(envelope, { localBootId: "web-boot-1" });
    });

    const worker1Bridge = createLiveEventPeerBridge({
      localBootId: "worker-1",
      maxBatchItems: 10,
      transport: {
        localBootId: "worker-1",
        broadcast: (envelope) => postEnvelope(webServer.url, envelope),
      },
    });
    const worker2Bridge = createLiveEventPeerBridge({
      localBootId: "worker-2",
      maxBatchItems: 10,
      transport: {
        localBootId: "worker-2",
        broadcast: (envelope) => postEnvelope(webServer.url, envelope),
      },
    });

    try {
      // Burst 25 synchronous events from worker-1 (company-1) and 15 from worker-2 (company-2).
      for (let i = 1; i <= 25; i += 1) {
        worker1Bridge.enqueueOutbound(makeEvent(i, "company-1", `w1-${i}`));
      }
      for (let i = 1; i <= 15; i += 1) {
        worker2Bridge.enqueueOutbound({
          id: i,
          companyId: "company-2",
          type: "heartbeat.run.log",
          createdAt: "2026-10-24T00:00:00.000Z",
          payload: { runId: "run-2", agentId: "agent-2", seq: i, chunk: `w2-${i}` },
        });
      }

      await Promise.all([worker1Bridge.flush(), worker2Bridge.flush()]);
      await settleMicrotasks();

      // Coalesced into bounded batches (25 / 10 = 3 batches for worker-1, 15 / 10 = 2 batches for worker-2).
      expect(webServer.receivedEnvelopes).toHaveLength(5);

      const delivered1 = wsCompany1.frames.filter((f) => f.type === "heartbeat.run.log");
      const delivered2 = wsCompany2.frames.filter((f) => f.type === "heartbeat.run.log");

      expect(delivered1.map((f) => (f.payload as { seq: number }).seq)).toEqual(
        Array.from({ length: 25 }, (_, i) => i + 1),
      );
      expect(delivered2.map((f) => (f.payload as { seq: number }).seq)).toEqual(
        Array.from({ length: 15 }, (_, i) => i + 1),
      );
      expect(wsCompany1.frames.some((f) => f.type === "live.resync")).toBe(false);
      expect(wsCompany2.frames.some((f) => f.type === "live.resync")).toBe(false);
    } finally {
      worker1Bridge.dispose();
      worker2Bridge.dispose();
      unsub1();
      unsub2();
      wsCompany1.delivery.dispose();
      wsCompany2.delivery.dispose();
      await webServer.close();
    }
  });

  it("drops duplicate and stale replayed sequence numbers without duplicate delivery", () => {
    const delivered: LiveEvent[] = [];
    const resyncs: CompanyLiveResyncSignal[] = [];
    const bridge = createLiveEventPeerBridge({
      localBootId: "web-1",
      ingestEvent: (event) => delivered.push(event),
      ingestResync: (signal) => resyncs.push(signal),
    });

    try {
      const batch1: PeerLiveEventBatchEnvelope = {
        version: 1,
        originBootId: "worker-1",
        sentAt: "2026-10-24T00:00:00.000Z",
        frames: [
          { kind: "event", originSeq: 1, event: makeEvent(1) },
          { kind: "event", originSeq: 2, event: makeEvent(2) },
        ],
      };

      expect(bridge.receiveBatch(batch1)).toMatchObject({
        accepted: true,
        applied: 2,
        droppedDuplicates: 0,
      });

      // Exact replay of batch1 + overlapping batch containing seq 2 and new seq 3.
      expect(bridge.receiveBatch(batch1)).toMatchObject({
        accepted: true,
        applied: 0,
        droppedDuplicates: 2,
      });

      const batch2: PeerLiveEventBatchEnvelope = {
        version: 1,
        originBootId: "worker-1",
        sentAt: "2026-10-24T00:00:01.000Z",
        frames: [
          { kind: "event", originSeq: 2, event: makeEvent(2) },
          { kind: "event", originSeq: 3, event: makeEvent(3) },
        ],
      };
      expect(bridge.receiveBatch(batch2)).toMatchObject({
        accepted: true,
        applied: 1,
        droppedDuplicates: 1,
      });

      expect(delivered.map((event) => event.payload.seq)).toEqual([1, 2, 3]);
      expect(resyncs).toEqual([]);
    } finally {
      bridge.dispose();
    }
  });

  it("reorders small out-of-order HTTP bursts and flushes immediately once contiguous with zero lingering timers", () => {
    vi.useFakeTimers();
    const delivered: LiveEvent[] = [];
    const resyncs: CompanyLiveResyncSignal[] = [];
    const bridge = createLiveEventPeerBridge({
      localBootId: "web-1",
      maxReorderItems: 16,
      reorderTimeoutMs: 150,
      ingestEvent: (event) => delivered.push(event),
      ingestResync: (signal) => resyncs.push(signal),
    });

    try {
      // Startup reorder: seq 2 and 3 arrive before seq 1.
      const res23 = bridge.receiveBatch({
        version: 1,
        originBootId: "worker-1",
        sentAt: "2026-10-24T00:00:00.000Z",
        frames: [
          { kind: "event", originSeq: 2, event: makeEvent(2) },
          { kind: "event", originSeq: 3, event: makeEvent(3) },
        ],
      });
      expect(res23).toMatchObject({ accepted: true, applied: 0, buffered: 2 });
      expect(delivered).toEqual([]);
      expect(vi.getTimerCount()).toBe(1);

      // Missing seq 1 arrives before deadline -> immediately flushes [1, 2, 3] and clears timer!
      const res1 = bridge.receiveBatch({
        version: 1,
        originBootId: "worker-1",
        sentAt: "2026-10-24T00:00:00.010Z",
        frames: [{ kind: "event", originSeq: 1, event: makeEvent(1) }],
      });
      expect(res1).toMatchObject({ accepted: true, applied: 3, buffered: 0 });
      expect(delivered.map((e) => e.payload.seq)).toEqual([1, 2, 3]);
      expect(resyncs).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);

      // Mid-stream scale-up join from a long-running worker at seq 5001 applies immediately.
      const resJoin = bridge.receiveBatch({
        version: 1,
        originBootId: "worker-existing",
        sentAt: "2026-10-24T00:01:00.000Z",
        frames: [{ kind: "event", originSeq: 5001, event: makeEvent(5001) }],
      });
      expect(resJoin).toMatchObject({ accepted: true, applied: 1, buffered: 0 });
      expect(resyncs).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      bridge.dispose();
    }
  });

  it("triggers live.resync on connected createLiveEventDelivery clients when a sequence gap remains unfillable", async () => {
    vi.useFakeTimers();
    const ws = createWsDeliveryFixture("company-gap", ["run-1"]);
    const unsubEvents = subscribeCompanyLiveEvents("company-gap", (event) => ws.delivery.enqueue(event));

    try {
      // Seq 1 arrives in order.
      receivePeerLiveEventBatch(
        {
          version: 1,
          originBootId: "worker-gap",
          sentAt: "2026-10-24T00:00:00.000Z",
          frames: [{ kind: "event", originSeq: 1, event: makeEvent(1, "company-gap") }],
        },
        { localBootId: "web-1" },
      );
      await settleMicrotasks();
      expect(ws.frames.filter((f) => f.type === "heartbeat.run.log")).toHaveLength(1);

      // Seq 2 is dropped permanently; seq 3 arrives and waits up to reorderTimeoutMs.
      receivePeerLiveEventBatch(
        {
          version: 1,
          originBootId: "worker-gap",
          sentAt: "2026-10-24T00:00:00.050Z",
          frames: [{ kind: "event", originSeq: 3, event: makeEvent(3, "company-gap") }],
        },
        { localBootId: "web-1" },
      );
      expect(ws.frames.some((f) => f.type === "live.resync")).toBe(false);

      // Advance past reorder timeout -> client receives live.resync with reason peer_sequence_gap!
      await vi.advanceTimersByTimeAsync(200);
      await settleMicrotasks();

      const resyncFrame = ws.frames.find((f) => f.type === "live.resync");
      expect(resyncFrame).toMatchObject({
        type: "live.resync",
        version: 1,
        revision: 1,
        reason: "peer_sequence_gap",
      });
      expect(ws.delivery.metrics().needsResync).toBe(true);

      // Client acknowledges resync with revision 2 and resumes normal streaming at seq 4.
      ws.subscribeInterests(["run-1"], 2);
      expect(ws.delivery.metrics().needsResync).toBe(false);

      receivePeerLiveEventBatch(
        {
          version: 1,
          originBootId: "worker-gap",
          sentAt: "2026-10-24T00:00:01.000Z",
          frames: [{ kind: "event", originSeq: 4, event: makeEvent(4, "company-gap") }],
        },
        { localBootId: "web-1" },
      );
      await settleMicrotasks();

      const logSeqs = ws.frames
        .filter((f) => f.type === "heartbeat.run.log")
        .map((f) => (f.payload as { seq: number }).seq);
      expect(logSeqs).toEqual([1, 4]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      unsubEvents();
      ws.delivery.dispose();
    }
  });

  it("triggers immediate live.resync when out-of-order frames overflow the bounded reorder window", () => {
    const delivered: LiveEvent[] = [];
    const resyncs: CompanyLiveResyncSignal[] = [];
    const bridge = createLiveEventPeerBridge({
      localBootId: "web-1",
      maxReorderItems: 4,
      reorderTimeoutMs: 500,
      ingestEvent: (event) => delivered.push(event),
      ingestResync: (signal) => resyncs.push(signal),
    });

    try {
      bridge.receiveBatch({
        version: 1,
        originBootId: "worker-burst",
        sentAt: "2026-10-24T00:00:00.000Z",
        frames: [{ kind: "event", originSeq: 1, event: makeEvent(1) }],
      });

      // Seq 2 is missing; 5 frames (3..7) exceed maxReorderItems=4 -> immediate recovery.
      const res = bridge.receiveBatch({
        version: 1,
        originBootId: "worker-burst",
        sentAt: "2026-10-24T00:00:00.010Z",
        frames: [3, 4, 5, 6, 7].map((seq) => ({ kind: "event" as const, originSeq: seq, event: makeEvent(seq) })),
      });

      expect(res.resyncs).toBe(1);
      expect(resyncs).toHaveLength(1);
      expect(resyncs[0]).toMatchObject({
        companyId: "*",
        reason: "peer_sequence_gap",
        originBootId: "worker-burst",
      });
      expect(bridge.metrics().bufferedFrames).toBeLessThanOrEqual(4);
      expect(delivered.map((e) => e.payload.seq)).toEqual([1, 3, 4, 5, 6, 7]);
    } finally {
      bridge.dispose();
    }
  });

  it("replaces oversized outbound events with company-scoped oversized_peer_event resync frames in sequence", async () => {
    const sentEnvelopes: PeerLiveEventBatchEnvelope[] = [];
    const wsBig = createWsDeliveryFixture("company-big", ["run-1"]);
    const wsSmall = createWsDeliveryFixture("company-small", ["run-2"]);
    const unsubBig = subscribeCompanyLiveEvents("company-big", (event) => wsBig.delivery.enqueue(event));
    const unsubSmall = subscribeCompanyLiveEvents("company-small", (event) => wsSmall.delivery.enqueue(event));

    const workerBridge = createLiveEventPeerBridge({
      localBootId: "worker-oversized",
      maxBatchBytes: 2_048,
      transport: {
        localBootId: "worker-oversized",
        broadcast: (envelope) => {
          sentEnvelopes.push(envelope);
          receivePeerLiveEventBatch(envelope, { localBootId: "web-1" });
        },
      },
    });

    try {
      workerBridge.enqueueOutbound(makeEvent(1, "company-big", "normal-1"));
      workerBridge.enqueueOutbound(makeEvent(2, "company-big", "X".repeat(4_096)));
      workerBridge.enqueueOutbound({
        id: 3,
        companyId: "company-small",
        type: "heartbeat.run.log",
        createdAt: "2026-10-24T00:00:00.000Z",
        payload: { runId: "run-2", agentId: "agent-2", seq: 3, chunk: "unrelated-company" },
      });

      await workerBridge.flush();
      await settleMicrotasks();

      const allFrames = sentEnvelopes.flatMap((envelope) => envelope.frames);
      expect(allFrames.map((f) => f.originSeq)).toEqual([1, 2, 3]);
      expect(allFrames[1]).toEqual({
        kind: "resync",
        originSeq: 2,
        companyId: "company-big",
        reason: "oversized_peer_event",
      });

      // Every serialized envelope stayed within maxBatchBytes.
      for (const envelope of sentEnvelopes) {
        expect(Buffer.byteLength(JSON.stringify(envelope))).toBeLessThanOrEqual(2_048);
      }

      // Affected company received live.resync with reason oversized_peer_event.
      expect(wsBig.frames.find((f) => f.type === "live.resync")).toMatchObject({
        type: "live.resync",
        version: 1,
        revision: 1,
        reason: "oversized_peer_event",
      });

      // Unrelated company was NOT disrupted and received its event normally!
      expect(wsSmall.frames.some((f) => f.type === "live.resync")).toBe(false);
      expect(wsSmall.frames.filter((f) => f.type === "heartbeat.run.log")).toHaveLength(1);
    } finally {
      workerBridge.dispose();
      unsubBig();
      unsubSmall();
      wsBig.delivery.dispose();
      wsSmall.delivery.dispose();
    }
  });

  it("evicts stale and LRU origins lazily with zero background timers", () => {
    vi.useFakeTimers();
    let now = 1_000_000;
    const bridge = createLiveEventPeerBridge({
      localBootId: "web-1",
      maxTrackedOrigins: 3,
      originTtlMs: 60_000,
      now: () => now,
      ingestEvent: () => {},
      ingestResync: () => {},
    });

    try {
      for (let i = 1; i <= 5; i += 1) {
        bridge.receiveBatch({
          version: 1,
          originBootId: `worker-${i}`,
          sentAt: "2026-10-24T00:00:00.000Z",
          frames: [{ kind: "event", originSeq: 1, event: makeEvent(1) }],
        });
        now += 1_000;
      }

      expect(bridge.metrics().trackedOrigins).toBeLessThanOrEqual(3);
      expect(vi.getTimerCount()).toBe(0);

      // Advance past TTL and insert a fresh origin -> expired origins are lazily pruned.
      now += 120_000;
      bridge.receiveBatch({
        version: 1,
        originBootId: "worker-fresh",
        sentAt: "2026-10-24T00:05:00.000Z",
        frames: [{ kind: "event", originSeq: 1, event: makeEvent(1) }],
      });
      expect(bridge.metrics().trackedOrigins).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      bridge.dispose();
    }
  });

  it("isolates malformed envelopes and transport errors, and leaves N=1 fast path clean on detach", async () => {
    const onError = vi.fn();
    const resyncs: CompanyLiveResyncSignal[] = [];
    const unsubResync = subscribeCompanyResyncSignals("company-err", (signal) => resyncs.push(signal));

    try {
      expect(receivePeerLiveEventBatch(null)).toMatchObject({ accepted: false, reason: "invalid_envelope" });
      expect(receivePeerLiveEventBatch({ version: 2, originBootId: "x", frames: [] })).toMatchObject({
        accepted: false,
        reason: "invalid_envelope",
      });

      const detach = attachLiveEventPeerTransport({
        localBootId: "worker-err",
        broadcast: async () => {
          throw new Error("peer unreachable");
        },
        onError,
      });

      expect(hasLocalOutboundLiveEventListeners()).toBe(true);
      publishLiveEvent({
        companyId: "company-err",
        type: "agent.status",
        payload: { agentId: "a1", status: "idle" },
      });
      await flushLiveEventPeerTransport();

      expect(onError).toHaveBeenCalledOnce();
      expect(resyncs).toEqual([]);

      detach();
      expect(hasLocalOutboundLiveEventListeners()).toBe(false);
    } finally {
      unsubResync();
    }
  });

  it("bounds queued outbound batches under synchronous floods and advances receiver immediately in one resync", async () => {
    vi.useFakeTimers();
    const sent: PeerLiveEventBatchEnvelope[] = [];
    const receivedEvents: LiveEvent[] = [];
    const receivedResyncs: CompanyLiveResyncSignal[] = [];
    const receiver = createLiveEventPeerBridge({
      localBootId: "web-flood",
      reorderTimeoutMs: 500,
      ingestEvent: (event) => receivedEvents.push(event),
      ingestResync: (signal) => receivedResyncs.push(signal),
    });
    const bridge = createLiveEventPeerBridge({
      localBootId: "worker-flood",
      maxBatchItems: 2,
      maxPendingBatches: 3,
      transport: {
        localBootId: "worker-flood",
        broadcast: (envelope) => {
          sent.push(envelope);
          receiver.receiveBatch(envelope);
          // Verify non-void return values (e.g., broadcastToPeers delivery summaries) are accepted.
          return { delivered: 1, failed: 0 };
        },
      },
    });

    try {
      // Enqueue 12 synchronous events -> 6 batches of 2, exceeding maxPendingBatches=3.
      for (let i = 1; i <= 12; i += 1) {
        bridge.enqueueOutbound(makeEvent(i, "company-flood", `msg-${i}`));
      }
      await bridge.flush();

      // Strictly bounded to maxPendingBatches envelopes.
      expect(sent.length).toBeLessThanOrEqual(3);
      expect(sent[0]?.frames).toEqual([
        {
          kind: "resync",
          originSeq: 8,
          coversFromSeq: 1,
          companyId: "*",
          reason: "delivery_overflow",
        },
      ]);
      // Final events remain intact in sequence.
      expect(sent.at(-1)?.frames.map((f) => f.originSeq)).toEqual([11, 12]);

      // Receiver applied the coalesced overflow resync + trailing events immediately
      // with zero stall timer and zero double-resync.
      expect(receivedResyncs).toHaveLength(1);
      expect(receivedResyncs[0]).toMatchObject({
        companyId: "*",
        reason: "delivery_overflow",
        originBootId: "worker-flood",
      });
      expect(receivedEvents.map((e) => e.payload.seq)).toEqual([9, 10, 11, 12]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      bridge.dispose();
      receiver.dispose();
    }
  });

  it("preserves delivery_overflow resync even when maxPendingBatches is 1", async () => {
    vi.useFakeTimers();
    const receivedEvents: LiveEvent[] = [];
    const receivedResyncs: CompanyLiveResyncSignal[] = [];
    const receiver = createLiveEventPeerBridge({
      localBootId: "web-cap1",
      reorderTimeoutMs: 500,
      ingestEvent: (event) => receivedEvents.push(event),
      ingestResync: (signal) => receivedResyncs.push(signal),
    });
    const bridge = createLiveEventPeerBridge({
      localBootId: "worker-cap1",
      maxBatchItems: 2,
      maxPendingBatches: 1,
      transport: {
        localBootId: "worker-cap1",
        broadcast: (envelope) => {
          receiver.receiveBatch(envelope);
        },
      },
    });

    try {
      for (let i = 1; i <= 6; i += 1) {
        bridge.enqueueOutbound(makeEvent(i, "company-cap1", `msg-${i}`));
      }
      await bridge.flush();

      expect(receivedResyncs).toHaveLength(1);
      expect(receivedResyncs[0]).toMatchObject({
        companyId: "*",
        reason: "delivery_overflow",
        originBootId: "worker-cap1",
      });
      expect(receivedEvents.map((e) => e.payload.seq)).toEqual([5, 6]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      bridge.dispose();
      receiver.dispose();
    }
  });

  it("serializes outbound broadcasts per bridge and reorders a full default 64-item out-of-order batch without false resync", async () => {
    let activeBroadcasts = 0;
    let peakConcurrentBroadcasts = 0;
    const dispatchedFirstSeqs: number[] = [];
    const releases: Array<() => void> = [];

    const sender = createLiveEventPeerBridge({
      localBootId: "worker-serial",
      maxBatchItems: 2,
      transport: {
        localBootId: "worker-serial",
        broadcast: async (envelope) => {
          activeBroadcasts += 1;
          peakConcurrentBroadcasts = Math.max(peakConcurrentBroadcasts, activeBroadcasts);
          dispatchedFirstSeqs.push(envelope.frames[0]!.originSeq);
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
          activeBroadcasts -= 1;
          return { delivered: 1 };
        },
      },
    });

    // Also prove default maxBatchItems (64) <= default maxReorderItems (128):
    // a full 64-item Batch 2 arriving before Batch 1 reorders cleanly with 0 resyncs.
    const defaultDelivered: LiveEvent[] = [];
    const defaultResyncs: CompanyLiveResyncSignal[] = [];
    const defaultReceiver = createLiveEventPeerBridge({
      localBootId: "web-default-window",
      ingestEvent: (event) => defaultDelivered.push(event),
      ingestResync: (signal) => defaultResyncs.push(signal),
    });

    try {
      for (let i = 1; i <= 6; i += 1) {
        sender.enqueueOutbound(makeEvent(i));
      }
      const flushPromise = sender.flush();
      await settleMicrotasks();

      // Only Batch 1 is in flight while its HTTP request is unresolved.
      expect(peakConcurrentBroadcasts).toBe(1);
      expect(dispatchedFirstSeqs).toEqual([1]);

      releases.shift()!();
      await settleMicrotasks();
      expect(peakConcurrentBroadcasts).toBe(1);
      expect(dispatchedFirstSeqs).toEqual([1, 3]);

      releases.shift()!();
      await settleMicrotasks();
      expect(peakConcurrentBroadcasts).toBe(1);
      expect(dispatchedFirstSeqs).toEqual([1, 3, 5]);

      releases.shift()!();
      await flushPromise;
      expect(peakConcurrentBroadcasts).toBe(1);

      const batch1: PeerLiveEventBatchEnvelope = {
        version: 1,
        originBootId: "worker-64",
        sentAt: "2026-10-24T00:00:00.000Z",
        frames: Array.from({ length: 64 }, (_, i) => ({
          kind: "event" as const,
          originSeq: i + 1,
          event: makeEvent(i + 1),
        })),
      };
      const batch2: PeerLiveEventBatchEnvelope = {
        version: 1,
        originBootId: "worker-64",
        sentAt: "2026-10-24T00:00:00.005Z",
        frames: Array.from({ length: 64 }, (_, i) => ({
          kind: "event" as const,
          originSeq: i + 65,
          event: makeEvent(i + 65),
        })),
      };

      const res2 = defaultReceiver.receiveBatch(batch2);
      expect(res2).toMatchObject({ accepted: true, applied: 0, buffered: 64, resyncs: 0 });
      const res1 = defaultReceiver.receiveBatch(batch1);
      expect(res1).toMatchObject({ accepted: true, applied: 128, buffered: 0, resyncs: 0 });
      expect(defaultResyncs).toEqual([]);
      expect(defaultDelivered.map((e) => e.payload.seq)).toEqual(
        Array.from({ length: 128 }, (_, i) => i + 1),
      );
    } finally {
      sender.dispose();
      defaultReceiver.dispose();
    }
  });

  it("emits a one-time peer_sequence_gap resync when a pre-anchor frame arrives out of order after TTL eviction", () => {
    let now = 1_000_000;
    const delivered: LiveEvent[] = [];
    const resyncs: CompanyLiveResyncSignal[] = [];
    const bridge = createLiveEventPeerBridge({
      localBootId: "web-ttl",
      originTtlMs: 60_000,
      now: () => now,
      ingestEvent: (event) => delivered.push(event),
      ingestResync: (signal) => resyncs.push(signal),
    });

    try {
      // Initial traffic from worker-ttl, then idle past originTtlMs and evicted on another origin insert.
      bridge.receiveBatch({
        version: 1,
        originBootId: "worker-ttl",
        sentAt: "2026-10-24T00:00:00.000Z",
        frames: [{ kind: "event", originSeq: 1, event: makeEvent(1) }],
      });
      now += 120_000;
      bridge.receiveBatch({
        version: 1,
        originBootId: "worker-other",
        sentAt: "2026-10-24T00:02:00.000Z",
        frames: [{ kind: "event", originSeq: 1, event: makeEvent(1) }],
      });
      expect(bridge.metrics().trackedOrigins).toBe(1);

      // Worker wakes at seq 1001 & 1002, and seq 1002 arrives before seq 1001.
      const res1002 = bridge.receiveBatch({
        version: 1,
        originBootId: "worker-ttl",
        sentAt: "2026-10-24T00:02:01.000Z",
        frames: [{ kind: "event", originSeq: 1002, event: makeEvent(1002) }],
      });
      expect(res1002).toMatchObject({ accepted: true, applied: 1, resyncs: 0 });

      // Duplicate replay of 1002 is ignored without resync.
      const dup1002 = bridge.receiveBatch({
        version: 1,
        originBootId: "worker-ttl",
        sentAt: "2026-10-24T00:02:01.001Z",
        frames: [{ kind: "event", originSeq: 1002, event: makeEvent(1002) }],
      });
      expect(dup1002).toMatchObject({ accepted: true, applied: 0, droppedDuplicates: 1, resyncs: 0 });
      expect(resyncs).toEqual([]);

      // Late pre-anchor seq 1001 triggers one peer_sequence_gap resync (never silent drop!).
      const late1001 = bridge.receiveBatch({
        version: 1,
        originBootId: "worker-ttl",
        sentAt: "2026-10-24T00:02:01.002Z",
        frames: [{ kind: "event", originSeq: 1001, event: makeEvent(1001) }],
      });
      expect(late1001).toMatchObject({ accepted: true, applied: 0, droppedDuplicates: 1, resyncs: 1 });
      expect(resyncs).toHaveLength(1);
      expect(resyncs[0]).toMatchObject({
        companyId: "*",
        reason: "peer_sequence_gap",
        originBootId: "worker-ttl",
      });

      // Another even-older pre-anchor frame does not double-resync.
      const late1000 = bridge.receiveBatch({
        version: 1,
        originBootId: "worker-ttl",
        sentAt: "2026-10-24T00:02:01.003Z",
        frames: [{ kind: "event", originSeq: 1000, event: makeEvent(1000) }],
      });
      expect(late1000).toMatchObject({ accepted: true, applied: 0, droppedDuplicates: 1, resyncs: 0 });
      expect(resyncs).toHaveLength(1);
    } finally {
      bridge.dispose();
    }
  });

  it("preserves monotonic originSeq when a transport is reattached with the same localBootId", async () => {
    const delivered: LiveEvent[] = [];
    const receiver = createLiveEventPeerBridge({
      localBootId: "web-reattach",
      ingestEvent: (event) => delivered.push(event),
      ingestResync: () => {},
    });
    const sentSeqs: number[] = [];

    try {
      const detach1 = attachLiveEventPeerTransport({
        localBootId: "worker-reattach-same-boot",
        broadcast: (envelope) => {
          for (const frame of envelope.frames) sentSeqs.push(frame.originSeq);
          receiver.receiveBatch(envelope);
        },
      });
      publishLiveEvent({ companyId: "company-r", type: "agent.status", payload: { step: 1 } });
      publishLiveEvent({ companyId: "company-r", type: "agent.status", payload: { step: 2 } });
      await flushLiveEventPeerTransport();
      detach1();

      // Reattach with the exact same localBootId -> originSeq must continue at 3, not reset to 1.
      const detach2 = attachLiveEventPeerTransport({
        localBootId: "worker-reattach-same-boot",
        broadcast: (envelope) => {
          for (const frame of envelope.frames) sentSeqs.push(frame.originSeq);
          const result = receiver.receiveBatch(envelope);
          expect(result.droppedDuplicates).toBe(0);
        },
      });
      publishLiveEvent({ companyId: "company-r", type: "agent.status", payload: { step: 3 } });
      publishLiveEvent({ companyId: "company-r", type: "agent.status", payload: { step: 4 } });
      await flushLiveEventPeerTransport();
      detach2();

      expect(sentSeqs).toEqual([1, 2, 3, 4]);
      expect(delivered.map((e) => e.payload.step)).toEqual([1, 2, 3, 4]);
    } finally {
      receiver.dispose();
    }
  });

  it("bounds in-flight broadcasts and queued batches across multiple microtasks when a peer is slow", async () => {
    let releaseFirst!: () => void;
    const sent: PeerLiveEventBatchEnvelope[] = [];
    let callCount = 0;

    const bridge = createLiveEventPeerBridge({
      localBootId: "worker-slow-peer",
      maxBatchItems: 2,
      maxPendingBatches: 2,
      transport: {
        localBootId: "worker-slow-peer",
        broadcast: async (envelope) => {
          callCount += 1;
          sent.push(envelope);
          if (callCount === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
        },
      },
    });

    try {
      // Batch 1 starts in flight on microtask 1.
      bridge.enqueueOutbound(makeEvent(1));
      bridge.enqueueOutbound(makeEvent(2));
      await settleMicrotasks();
      expect(bridge.metrics().inFlightBroadcasts).toBe(1);

      // While Batch 1 is still stuck in flight, enqueue 5 more batches across separate microtasks.
      for (let seq = 3; seq <= 12; seq += 2) {
        bridge.enqueueOutbound(makeEvent(seq));
        bridge.enqueueOutbound(makeEvent(seq + 1));
        await settleMicrotasks();
        // Still only 1 active broadcast in flight; waiting batches stay bounded!
        expect(bridge.metrics().inFlightBroadcasts).toBe(1);
      }

      releaseFirst();
      await bridge.flush();

      // Batch 1 + at most maxPendingBatches (2) + final pending batch sealed on drain.
      expect(sent.length).toBeLessThanOrEqual(4);
      expect(sent[0]?.frames.map((f) => f.originSeq)).toEqual([1, 2]);
      expect(sent.some((env) => env.frames.some((f) => f.kind === "resync" && f.reason === "delivery_overflow"))).toBe(true);
      expect(sent.at(-1)?.frames.map((f) => f.originSeq)).toEqual([11, 12]);
      expect(bridge.metrics().inFlightBroadcasts).toBe(0);
    } finally {
      bridge.dispose();
    }
  });

  it("recovers cleanly when transport.broadcast throws synchronously without stalling flush or future sends", async () => {
    const onError = vi.fn();
    const sent: PeerLiveEventBatchEnvelope[] = [];
    let attempt = 0;

    const bridge = createLiveEventPeerBridge({
      localBootId: "worker-sync-throw",
      transport: {
        localBootId: "worker-sync-throw",
        broadcast: (envelope) => {
          attempt += 1;
          if (attempt === 1) {
            throw new Error("synchronous transport failure");
          }
          sent.push(envelope);
        },
        onError,
      },
    });

    try {
      bridge.enqueueOutbound(makeEvent(1, "company-sync-throw", "first"));
      await bridge.flush();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(sent).toHaveLength(0);
      expect(bridge.metrics().inFlightBroadcasts).toBe(0);

      // Subsequent batch must still dispatch and flush normally.
      bridge.enqueueOutbound(makeEvent(2, "company-sync-throw", "second"));
      await bridge.flush();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.frames.map((f) => f.originSeq)).toEqual([2]);
      expect(bridge.metrics().inFlightBroadcasts).toBe(0);
    } finally {
      bridge.dispose();
    }
  });
});
