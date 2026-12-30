import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authUsers,
  companyMemberships,
  instanceUserRoles,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  CACHE_INVALIDATION_PEER_TOPIC,
  attachCacheInvalidationPeerTransport,
  cacheInvalidationBus,
  createCacheInvalidationBus,
  receivePeerCacheInvalidation,
  type PeerCacheInvalidationEnvelope,
} from "./cache-invalidation-bus.js";
import {
  MEMBERSHIP_READ_CACHE_SAFETY_TTL_MS,
  applyRemoteMembershipCacheInvalidation,
  ensureMembershipReadCacheHooks,
  invalidateInstanceAdminReadCache,
  invalidateMembershipReadCache,
  invalidatePermissionGrantReadCache,
  membershipReadCacheLiveDbCount,
  readCachedActiveMembership,
  readCachedInstanceAdmin,
  readCachedPermissionGrant,
  readCachedResponsibleUserMemberships,
  withScopedMembershipCacheInvalidation,
} from "./membership-read-cache.js";

async function startPeerReceiverServer(
  onEnvelope: (envelope: unknown) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        topic: string;
        payload: unknown;
      };
      if (parsed.topic === CACHE_INVALIDATION_PEER_TOPIC) {
        onEnvelope(parsed.payload);
      }
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/internal/peer/v1/messages`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function collectGarbage(): () => void {
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
}

describe("membership-read-cache cross-process invalidation and safety fences", () => {
  afterEach(() => {
    vi.useRealTimers();
    cacheInvalidationBus.resetForTests();
    delete process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS;
    delete process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_MAX_TTL_MS;
  });

  it("propagates revocations between two independent Db instances over HTTP peer transport on write settlement", async () => {
    let resolveUpdate!: () => void;
    const dbWeb = {
      name: "web-db",
      update: (_table: unknown) => ({
        set: () => ({
          then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            new Promise<void>((resolve) => {
              resolveUpdate = resolve;
            }).then(onFulfilled, onRejected),
        }),
      }),
      delete: (_table: unknown) => ({
        then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          Promise.resolve().then(onFulfilled, onRejected),
      }),
    };
    const dbWorker = { name: "worker-db" };

    // Simulate worker process's independent peer bus receiving HTTP pushes and
    // applying remote invalidations to worker's Db handle.
    const workerBus = createCacheInvalidationBus();
    const receivedEnvelopes: PeerCacheInvalidationEnvelope[] = [];
    let notifyNextDelivery: (() => void) | null = null;
    const waitForDelivery = () =>
      new Promise<void>((resolve) => {
        notifyNextDelivery = resolve;
      });

    for (const scope of [
      "company_memberships",
      "principal_permission_grants",
      "instance_user_roles",
      "auth_users",
    ] as const) {
      workerBus.subscribe(scope, (event, meta) => {
        receivedEnvelopes.push({
          ...event,
          version: 1,
          originBootId: meta.originBootId ?? "",
          originSeq: meta.originSeq ?? 0,
          emittedAtMs: 0,
        });
        applyRemoteMembershipCacheInvalidation(event, [dbWorker]);
        notifyNextDelivery?.();
        notifyNextDelivery = null;
      });
    }

    const workerServer = await startPeerReceiverServer((payload) => {
      workerBus.receivePeerInvalidation(payload);
    });

    try {
      attachCacheInvalidationPeerTransport({
        localBootId: "boot-web-1",
        broadcast: async (envelope) => {
          await fetch(workerServer.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ topic: CACHE_INVALIDATION_PEER_TOPIC, payload: envelope }),
          });
        },
      });

      // Warm worker cache for two users and a permission grant + instance admin + responsible user.
      const keyUserA = { companyId: "co-1", principalType: "user" as const, principalId: "user-a" };
      const keyUserB = { companyId: "co-1", principalType: "user" as const, principalId: "user-b" };
      const grantKeyA = { ...keyUserA, permissionKey: "tasks:assign" as const };

      let workerMembershipLoadsA = 0;
      let workerMembershipLoadsB = 0;
      let workerGrantLoadsA = 0;
      let workerAdminLoads = 0;
      let workerResponsibleLoads = 0;

      expect(await readCachedActiveMembership(dbWorker, keyUserA, async () => `active-${++workerMembershipLoadsA}`)).toBe("active-1");
      expect(await readCachedActiveMembership(dbWorker, keyUserB, async () => `active-${++workerMembershipLoadsB}`)).toBe("active-1");
      expect(await readCachedPermissionGrant(dbWorker, grantKeyA, async () => `grant-${++workerGrantLoadsA}`)).toBe("grant-1");
      expect(await readCachedInstanceAdmin(dbWorker, "user-a", async () => (++workerAdminLoads, true))).toBe(true);
      expect(await readCachedResponsibleUserMemberships(dbWorker, { companyId: "co-1", userId: "user-a" }, async () => [`resp-${++workerResponsibleLoads}`])).toEqual(["resp-1"]);

      // 1. Scoped Drizzle update on dbWeb (even before dbWeb ever cached a read!):
      //    Must NOT broadcast before DB write settles, and MUST broadcast immediately on settlement.
      const membershipDelivered = waitForDelivery();
      const updatePromise = withScopedMembershipCacheInvalidation(dbWeb, keyUserA, async () => {
        await dbWeb.update(companyMemberships).set();
      });

      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(receivedEnvelopes).toHaveLength(0);

      resolveUpdate();
      await updatePromise;
      await membershipDelivered;

      // Worker immediately sees fresh value for user-a, while unrelated user-b remains cached!
      expect(await readCachedActiveMembership(dbWorker, keyUserA, async () => `suspended-${++workerMembershipLoadsA}`)).toBe("suspended-2");
      expect(await readCachedActiveMembership(dbWorker, keyUserB, async () => `active-${++workerMembershipLoadsB}`)).toBe("active-1");
      expect(workerMembershipLoadsA).toBe(2);
      expect(workerMembershipLoadsB).toBe(1);

      // 2. Explicit grant revocation from a write-only Db (no local store yet on dbWebWriteOnly).
      const dbWebWriteOnly = { name: "web-write-only" };
      const grantDelivered = waitForDelivery();
      invalidatePermissionGrantReadCache(dbWebWriteOnly, keyUserA);
      await grantDelivered;
      expect(await readCachedPermissionGrant(dbWorker, grantKeyA, async () => `revoked-${++workerGrantLoadsA}`)).toBe("revoked-2");

      // 3. Explicit instance admin demotion.
      const adminDelivered = waitForDelivery();
      invalidateInstanceAdminReadCache(dbWebWriteOnly, "user-a");
      await adminDelivered;
      expect(await readCachedInstanceAdmin(dbWorker, "user-a", async () => (++workerAdminLoads, false))).toBe(false);

      // 4. authUsers delete propagates to responsibleUserMemberships on peers.
      ensureMembershipReadCacheHooks(dbWeb);
      const authDeleteDelivered = waitForDelivery();
      await dbWeb.delete(authUsers);
      await authDeleteDelivered;
      expect(await readCachedResponsibleUserMemberships(dbWorker, { companyId: "co-1", userId: "user-a" }, async () => [`resp-${++workerResponsibleLoads}`])).toEqual(["resp-2"]);
    } finally {
      await workerServer.close();
    }
  });

  it("blocks stale pre-revocation in-flight reads from populating cache when remote peer invalidation arrives mid-flight", async () => {
    const dbWorker = { name: "worker-db" };
    attachCacheInvalidationPeerTransport({
      localBootId: "boot-worker-2",
      broadcast: () => {},
    });

    const key = { companyId: "co-9", principalType: "user" as const, principalId: "user-race" };
    let resolveSlowRead!: (value: string) => void;
    const slowReadPromise = readCachedActiveMembership(
      dbWorker,
      key,
      () =>
        new Promise<string>((resolve) => {
          resolveSlowRead = resolve;
        }),
    );

    // Remote peer invalidation arrives on the default singleton bus while slowReadPromise is in flight!
    const recv = receivePeerCacheInvalidation({
      version: 1,
      originBootId: "boot-web-1",
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "company_memberships",
      companyId: key.companyId,
      principalType: key.principalType,
      principalId: key.principalId,
    });
    expect(recv.applied).toBe(true);

    // A newer post-revocation read starts and completes before the slow pre-revocation read resolves.
    let freshLoads = 0;
    const postRevocationRead = await readCachedActiveMembership(dbWorker, key, async () => {
      freshLoads += 1;
      return "revoked-fresh";
    });
    expect(postRevocationRead).toBe("revoked-fresh");
    expect(freshLoads).toBe(1);

    // Now the stale pre-revocation read finally resolves: generation fence MUST stop it from overwriting the cache!
    resolveSlowRead("stale-active");
    expect(await slowReadPromise).toBe("stale-active");

    // Subsequent reads MUST still see the fresh post-revocation value, never "stale-active".
    const verified = await readCachedActiveMembership(dbWorker, key, async () => {
      freshLoads += 1;
      return "should-not-reload";
    });
    expect(verified).toBe("revoked-fresh");
    expect(freshLoads).toBe(1);

    // Also verify default singleton ignores self-origin envelopes.
    const selfRecv = receivePeerCacheInvalidation({
      version: 1,
      originBootId: "boot-worker-2",
      originSeq: 2,
      emittedAtMs: Date.now(),
      scope: "company_memberships",
      companyId: key.companyId,
    });
    expect(selfRecv).toEqual({ applied: false, reason: "self_origin" });
  });

  it("self-heals after a dropped peer packet via bounded lazy safety TTL with zero background timers", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "setInterval"] });
    // Configure an overly long TTL to prove the 30s safety cap still bounds staleness.
    process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS = "300000";

    const dbWeb = { name: "web-drop" };
    const dbWorker = { name: "worker-drop" };
    let droppedPackets = 0;

    attachCacheInvalidationPeerTransport({
      localBootId: "boot-web-drop",
      broadcast: () => {
        // Simulate dropped HTTP packet (never delivered to dbWorker).
        droppedPackets += 1;
      },
    });

    const key = { companyId: "co-ttl", principalType: "user" as const, principalId: "user-ttl" };
    let loads = 0;

    expect(await readCachedActiveMembership(dbWorker, key, async () => `v-${++loads}`)).toBe("v-1");
    expect(vi.getTimerCount()).toBe(0);

    // Web revokes membership, but packet is dropped.
    invalidateMembershipReadCache(dbWeb, key);
    expect(droppedPackets).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    // Before safety TTL cap (29s), worker still serves cached entry.
    vi.setSystemTime(Date.now() + MEMBERSHIP_READ_CACHE_SAFETY_TTL_MS - 1_000);
    expect(await readCachedActiveMembership(dbWorker, key, async () => `v-${++loads}`)).toBe("v-1");
    expect(loads).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    // Once safety TTL cap elapses (30s+), lazy check on read self-heals with 0 timers ever scheduled.
    vi.setSystemTime(Date.now() + 1_001);
    expect(await readCachedActiveMembership(dbWorker, key, async () => `v-${++loads}`)).toBe("v-2");
    expect(loads).toBe(2);
    expect(vi.getTimerCount()).toBe(0);

    // Also prove a stalled DB read that took longer than the safety TTL never enters the cache.
    let resolveStalled!: (value: string) => void;
    const stalled = readCachedActiveMembership(
      dbWorker,
      { companyId: "co-ttl", principalType: "user", principalId: "user-stalled" },
      () => new Promise<string>((resolve) => { resolveStalled = resolve; }),
    );
    vi.setSystemTime(Date.now() + MEMBERSHIP_READ_CACHE_SAFETY_TTL_MS + 1);
    resolveStalled("too-old-snapshot");
    expect(await stalled).toBe("too-old-snapshot");

    let afterStalledLoads = 0;
    expect(
      await readCachedActiveMembership(
        dbWorker,
        { companyId: "co-ttl", principalType: "user", principalId: "user-stalled" },
        async () => `fresh-${++afterStalledLoads}`,
      ),
    ).toBe("fresh-1");
    expect(afterStalledLoads).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("prunes dead WeakRef Db handles lazily without retaining garbage-collected handles", async () => {
    const gc = collectGarbage();
    const key = { companyId: "co-gc", principalType: "user" as const, principalId: "user-gc" };

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      gc();
    }
    const baseline = membershipReadCacheLiveDbCount();

    // Allocate transient Db handles inside a helper function frame so V8's async
    // generator frame for this test never retains the last loop iteration's handle.
    async function populateTransientDbs(count: number): Promise<Array<WeakRef<object>>> {
      const refs: Array<WeakRef<object>> = [];
      for (let i = 0; i < count; i += 1) {
        const transientDb: object = { id: `transient-${i}` };
        refs.push(new WeakRef(transientDb));
        await readCachedActiveMembership(transientDb, key, async () => `val-${i}`);
      }
      return refs;
    }

    const transientRefs = await populateTransientDbs(40);
    expect(membershipReadCacheLiveDbCount()).toBeGreaterThanOrEqual(baseline + 40);

    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      gc();
      if (transientRefs.every((ref) => ref.deref() === undefined)) break;
    }

    // Trigger remote invalidation to also exercise lazy pruning during iteration.
    receivePeerCacheInvalidation({
      version: 1,
      originBootId: "boot-gc-peer",
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "instance_user_roles",
      userId: "someone",
    });

    expect(transientRefs.every((ref) => ref.deref() === undefined)).toBe(true);
    expect(membershipReadCacheLiveDbCount()).toBeLessThanOrEqual(baseline);
  }, 30_000);

  it("publishes transaction invalidation only after transaction settles", async () => {
    let resolveTx!: () => void;
    const db = {
      transaction: (callback: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          insert: () => ({ values: async () => undefined }),
          rollback: () => {},
        };
        return callback(tx).then(
          () =>
            new Promise<void>((resolve) => {
              resolveTx = resolve;
            }),
        );
      },
    };

    const broadcasted: PeerCacheInvalidationEnvelope[] = [];
    attachCacheInvalidationPeerTransport({
      localBootId: "boot-tx-web",
      broadcast: (envelope) => {
        broadcasted.push(envelope);
      },
    });

    const txPromise = withScopedMembershipCacheInvalidation(
      db,
      { companyId: "co-tx", principalType: "user", principalId: "u-tx" },
      () =>
        db.transaction(async (tx) => {
          (tx as { insert: (table: unknown) => unknown }).insert(instanceUserRoles);
        }),
    );

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(broadcasted).toHaveLength(0);

    resolveTx();
    await txPromise;

    expect(broadcasted).toHaveLength(1);
    expect(broadcasted[0]).toMatchObject({
      scope: "instance_user_roles",
      userId: "u-tx",
      originBootId: "boot-tx-web",
    });
  });
});
