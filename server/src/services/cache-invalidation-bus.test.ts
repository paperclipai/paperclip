import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CACHE_INVALIDATION_PEER_TOPIC,
  cacheInvalidationBus,
  createCacheInvalidationBus,
  parsePeerCacheInvalidationEnvelope,
  type PeerCacheInvalidationEnvelope,
} from "./cache-invalidation-bus.js";

async function startPeerHttpServer(
  onMessage: (topic: string, envelope: unknown) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST" || req.url !== "/internal/peer/v1/messages") {
      res.statusCode = 404;
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          topic: string;
          payload: unknown;
        };
        onMessage(parsed.topic, parsed.payload);
        res.statusCode = 204;
        res.end();
      } catch {
        res.statusCode = 400;
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/internal/peer/v1/messages`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("cache-invalidation-bus", () => {
  afterEach(() => {
    cacheInvalidationBus.resetForTests();
  });

  it("operates as a zero-timer no-op broadcast when no peer transport is attached (N=1)", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
    try {
      const bus = createCacheInvalidationBus();
      const remoteOnlySpy = vi.fn();
      const localInclusiveSpy = vi.fn();
      bus.subscribe("company_memberships", remoteOnlySpy);
      bus.subscribe("assigned_mcp_tools", localInclusiveSpy, { includeLocal: true });

      const envA = bus.publish({
        scope: "company_memberships",
        companyId: "co-1",
        principalType: "user",
        principalId: "u-1",
      });
      expect(envA).toBeNull();
      expect(remoteOnlySpy).not.toHaveBeenCalled();

      const envB = bus.publish({ scope: "assigned_mcp_tools", companyId: "co-1" });
      expect(envB).toBeNull();
      expect(localInclusiveSpy).toHaveBeenCalledTimes(1);
      expect(localInclusiveSpy).toHaveBeenCalledWith(
        { scope: "assigned_mcp_tools", companyId: "co-1" },
        { source: "local" },
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prevents self-origin loops and rebroadcast cascades across HTTP peers", async () => {
    const busA = createCacheInvalidationBus();
    const busB = createCacheInvalidationBus();
    const deliveredToA: PeerCacheInvalidationEnvelope[] = [];
    const deliveredToB: PeerCacheInvalidationEnvelope[] = [];
    const broadcastsFromB: PeerCacheInvalidationEnvelope[] = [];

    const serverA = await startPeerHttpServer((topic, payload) => {
      expect(topic).toBe(CACHE_INVALIDATION_PEER_TOPIC);
      busA.receivePeerInvalidation(payload);
    });
    const serverB = await startPeerHttpServer((topic, payload) => {
      expect(topic).toBe(CACHE_INVALIDATION_PEER_TOPIC);
      busB.receivePeerInvalidation(payload);
    });

    try {
      const sendTo = (urls: string[]) => async (envelope: PeerCacheInvalidationEnvelope) => {
        await Promise.all(
          urls.map((url) =>
            fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ topic: CACHE_INVALIDATION_PEER_TOPIC, payload: envelope }),
            }),
          ),
        );
      };

      // Intentionally include self URL in fanout to prove self-origin suppression.
      busA.attachPeerTransport({
        localBootId: "boot-web-1",
        broadcast: sendTo([serverA.url, serverB.url]),
      });
      busB.attachPeerTransport({
        localBootId: "boot-worker-1",
        broadcast: async (envelope) => {
          broadcastsFromB.push(envelope);
          await sendTo([serverA.url, serverB.url])(envelope);
        },
      });

      busA.subscribe("company_memberships", (event, meta) => {
        deliveredToA.push({
          ...event,
          version: 1,
          originBootId: meta.originBootId ?? "",
          originSeq: meta.originSeq ?? 0,
          emittedAtMs: 0,
        });
      });
      busB.subscribe("company_memberships", (event, meta) => {
        deliveredToB.push({
          ...event,
          version: 1,
          originBootId: meta.originBootId ?? "",
          originSeq: meta.originSeq ?? 0,
          emittedAtMs: 0,
        });
        // Even if a subscriber erroneously invokes publish() during remote dispatch,
        // the bus must refuse to rebroadcast.
        busB.publish(event, { skipLocalSubscribers: true });
      });

      const pendingDelivery = new Promise<void>((resolve) => {
        const unsub = busB.subscribe("company_memberships", () => {
          unsub();
          resolve();
        });
      });

      const published = busA.publish({
        scope: "company_memberships",
        companyId: "co-42",
        principalType: "user",
        principalId: "user-9",
      });
      expect(published).not.toBeNull();
      expect(published?.originBootId).toBe("boot-web-1");
      expect(published?.originSeq).toBe(1);

      await pendingDelivery;
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(deliveredToB).toHaveLength(1);
      expect(deliveredToB[0]?.companyId).toBe("co-42");
      expect(deliveredToB[0]?.principalId).toBe("user-9");
      expect(deliveredToA).toHaveLength(0);
      expect(broadcastsFromB).toHaveLength(0);
    } finally {
      await Promise.all([serverA.close(), serverB.close()]);
    }
  });

  it("applies out-of-order unseen sequences and fresh bursts beyond seqWindowSize, drops exact duplicates and ancient replays, and bounds origin map size", () => {
    let fakeNow = 1_000_000;
    const bus = createCacheInvalidationBus({
      maxTrackedOrigins: 4,
      seqWindowSize: 4,
      maxStaleEnvelopeAgeMs: 60_000,
      now: () => fakeNow,
    });
    const received: number[] = [];
    bus.subscribe("principal_permission_grants", (_event, meta) => {
      received.push(meta.originSeq ?? -1);
    });

    const mk = (
      originBootId: string,
      originSeq: number,
      emittedAtMs = fakeNow,
    ): PeerCacheInvalidationEnvelope => ({
      version: 1,
      originBootId,
      originSeq,
      emittedAtMs,
      scope: "principal_permission_grants",
      companyId: "co-1",
    });

    // Seq 3 arrives before seq 1 and seq 2 — all unseen within window must be applied!
    expect(bus.receivePeerInvalidation(mk("peer-a", 3)).applied).toBe(true);
    expect(bus.receivePeerInvalidation(mk("peer-a", 1)).applied).toBe(true);
    expect(bus.receivePeerInvalidation(mk("peer-a", 2)).applied).toBe(true);
    expect(received).toEqual([3, 1, 2]);

    // Exact duplicate must be dropped.
    expect(bus.receivePeerInvalidation(mk("peer-a", 2))).toEqual({
      applied: false,
      reason: "duplicate",
    });

    // Fresh concurrent burst > seqWindowSize: high seq 10 arrives before fresh seq 4 & 5.
    // All fresh revocations MUST fail-closed apply (never dropped as stale_sequence)!
    expect(bus.receivePeerInvalidation(mk("peer-a", 10, fakeNow)).applied).toBe(true);
    expect(bus.receivePeerInvalidation(mk("peer-a", 4, fakeNow - 5)).applied).toBe(true);
    expect(bus.receivePeerInvalidation(mk("peer-a", 5, fakeNow - 3)).applied).toBe(true);
    // Unseen seq inside [7..10] also applies.
    expect(bus.receivePeerInvalidation(mk("peer-a", 8, fakeNow)).applied).toBe(true);
    expect(received).toEqual([3, 1, 2, 10, 4, 5, 8]);

    // Genuine ancient replay outside seqWindowSize (older than maxStaleEnvelopeAgeMs) is rejected.
    expect(bus.receivePeerInvalidation(mk("peer-a", 2, fakeNow - 60_001))).toEqual({
      applied: false,
      reason: "stale_sequence",
    });

    // Tracked origin map stays strictly bounded with zero timers.
    for (let i = 0; i < 20; i += 1) {
      bus.receivePeerInvalidation(mk(`peer-evict-${i}`, 1));
    }
    expect(bus.trackedOriginCount()).toBe(4);
  });

  it("rejects malformed envelopes cleanly and isolates broadcast failures", async () => {
    expect(parsePeerCacheInvalidationEnvelope(null)).toBeNull();
    expect(parsePeerCacheInvalidationEnvelope([])).toBeNull();
    expect(parsePeerCacheInvalidationEnvelope({ version: 2 })).toBeNull();
    expect(
      parsePeerCacheInvalidationEnvelope({
        version: 1,
        originBootId: "peer-1",
        originSeq: 1,
        emittedAtMs: Date.now(),
        scope: "unknown_scope",
      }),
    ).toBeNull();
    expect(
      parsePeerCacheInvalidationEnvelope({
        version: 1,
        originBootId: "peer-1",
        originSeq: 1,
        emittedAtMs: Date.now(),
        scope: "company_memberships",
        principalType: "invalid_principal",
      }),
    ).toBeNull();

    const bus = createCacheInvalidationBus();
    const errors: unknown[] = [];
    const detach = bus.attachPeerTransport({
      localBootId: "boot-1",
      broadcast: async () => {
        throw new Error("peer unreachable");
      },
      onBroadcastError: (error) => {
        errors.push(error);
      },
    });

    expect(() =>
      bus.publish({ scope: "instance_user_roles", userId: "u-1" }),
    ).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("peer unreachable");

    detach();
    expect(bus.getAttachedPeerTransport()).toBeNull();

    // Self-origin filtering also works via explicit localBootId when detached.
    expect(
      bus.receivePeerInvalidation(
        {
          version: 1,
          originBootId: "boot-detached",
          originSeq: 1,
          emittedAtMs: Date.now(),
          scope: "company_memberships",
          companyId: "co-1",
        },
        { localBootId: "boot-detached" },
      ),
    ).toEqual({ applied: false, reason: "self_origin" });
  });
});
