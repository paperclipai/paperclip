import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { controllerInstances, createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import {
  createAgentDispatchAffinity,
  listLiveDispatchingBootIds,
  rankDispatchBootIds,
  resolveAgentDispatchAffinity,
  scoreAgentDispatchAffinity,
  selectPreferredDispatchBootId,
} from "./agent-dispatch-affinity.js";

describe("agent dispatch affinity (Rendezvous / HRW hashing)", () => {
  it("selects deterministically regardless of candidate order and deduplicates inputs", () => {
    const agentId = "agent-alpha-01";
    const boots = ["boot-a", "boot-b", "boot-c"];
    const chosen = selectPreferredDispatchBootId(agentId, boots);
    expect(chosen).not.toBeNull();
    expect(selectPreferredDispatchBootId(agentId, ["boot-c", "boot-a", "boot-b"])).toBe(chosen);
    expect(selectPreferredDispatchBootId(agentId, ["boot-b", "boot-b", "boot-c", "boot-a", ""])).toBe(chosen);
    expect(rankDispatchBootIds(agentId, boots)[0]).toBe(chosen);
    expect(scoreAgentDispatchAffinity(agentId, chosen!)).toBeTypeOf("bigint");
  });

  it("handles empty and single-worker candidate sets immediately", () => {
    expect(selectPreferredDispatchBootId("agent-1", [])).toBeNull();
    expect(selectPreferredDispatchBootId("agent-1", ["boot-only"])).toBe("boot-only");
    expect(rankDispatchBootIds("agent-1", ["boot-only"])).toEqual(["boot-only"]);
  });

  it("distributes agents evenly across N=3 workers and exhibits minimal disruption on worker removal", () => {
    const boots4 = ["boot-1", "boot-2", "boot-3", "boot-4"];
    const boots3 = ["boot-1", "boot-2", "boot-3"];
    const counts = new Map<string, number>(boots3.map((b) => [b, 0]));
    let unaffectedMoved = 0;
    let removedReassigned = 0;

    for (let i = 0; i < 300; i += 1) {
      const agentId = `agent-${i}`;
      const owner4 = selectPreferredDispatchBootId(agentId, boots4)!;
      const owner3 = selectPreferredDispatchBootId(agentId, boots3)!;
      counts.set(owner3, (counts.get(owner3) ?? 0) + 1);
      if (owner4 === "boot-4") {
        expect(owner3).toBe(rankDispatchBootIds(agentId, boots4)[1]);
        removedReassigned += 1;
      } else if (owner4 !== owner3) {
        unaffectedMoved += 1;
      }
    }

    // Minimal disruption invariant of Rendezvous hashing: 0 agents on surviving workers move.
    expect(unaffectedMoved).toBe(0);
    expect(removedReassigned).toBeGreaterThan(30);
    for (const boot of boots3) {
      const count = counts.get(boot) ?? 0;
      expect(count).toBeGreaterThan(60);
      expect(count).toBeLessThan(140);
    }
  });
});

const support = await getEmbeddedPostgresTestSupport();
const dbSuite = support.supported ? describe : describe.skip;

dbSuite("agent dispatch affinity against controller_instances", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-agent-dispatch-affinity-");
    db = createDb(temporary.connectionString);
  }, 30_000);

  afterEach(async () => {
    vi.useRealTimers();
    await db.delete(controllerInstances);
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  async function insertWorker(input: {
    bootId: string;
    processSpace?: string;
    dispatching?: boolean;
    dispatchLeaseMs?: number | null;
    leaseMs?: number;
    stopped?: boolean;
    fenced?: boolean;
  }) {
    const now = Date.now();
    const leaseExpiresAt = new Date(now + (input.leaseMs ?? 60_000));
    const dispatchingAt = input.dispatching === false ? null : new Date(now);
    const dispatchLeaseExpiresAt =
      input.dispatching === false || input.dispatchLeaseMs === null
        ? null
        : new Date(now + (input.dispatchLeaseMs ?? 20_000));
    await db.insert(controllerInstances).values({
      bootId: input.bootId,
      processSpace: input.processSpace ?? "container-a",
      pid: 1001,
      leaseExpiresAt,
      dispatchingAt,
      dispatchLeaseExpiresAt,
      stoppedAt: input.stopped ? new Date(now) : null,
      fencedAt: input.fenced ? new Date(now) : null,
    });
  }

  it("returns local bootId immediately at N=1 (empty table or only local boot live)", async () => {
    const localBootId = `boot-local-${randomUUID()}`;
    const agentId = randomUUID();

    // Empty controller_instances table (standalone / N=1 before registration)
    const emptyDecision = await resolveAgentDispatchAffinity(db, agentId, { bootId: localBootId });
    expect(emptyDecision).toMatchObject({
      agentId,
      localBootId,
      preferredBootId: localBootId,
      isLocal: true,
      singleWorkerFastPath: true,
    });

    // Only local boot live
    await insertWorker({ bootId: localBootId });
    const singleDecision = await resolveAgentDispatchAffinity(db, agentId, { bootId: localBootId });
    expect(singleDecision).toMatchObject({
      preferredBootId: localBootId,
      isLocal: true,
      liveBootIds: [localBootId],
      singleWorkerFastPath: true,
    });
  });

  it("shards deterministically across N=3 live dispatching boots and ignores web-only, stopped, fenced, drained, and expired rows", async () => {
    const boots = ["boot-w1", "boot-w2", "boot-w3"];
    await insertWorker({ bootId: "boot-w1", dispatchLeaseMs: 20_000, leaseMs: 0 }); // freshly started handover lease
    await insertWorker({ bootId: "boot-w2", dispatchLeaseMs: -5_000, leaseMs: 60_000 }); // steady-state worker with active controller lease
    await insertWorker({ bootId: "boot-w3", dispatchLeaseMs: 20_000, leaseMs: 60_000 });
    // Non-dispatching / dead rows that MUST be excluded:
    await insertWorker({ bootId: "boot-web", dispatching: false, leaseMs: 60_000 });
    await insertWorker({ bootId: "boot-drained", dispatchLeaseMs: null, leaseMs: 60_000 });
    await insertWorker({ bootId: "boot-stopped", stopped: true, dispatchLeaseMs: 20_000, leaseMs: 60_000 });
    await insertWorker({ bootId: "boot-fenced", fenced: true, dispatchLeaseMs: 20_000, leaseMs: 60_000 });
    await insertWorker({ bootId: "boot-expired", dispatchLeaseMs: -10_000, leaseMs: -10_000 });

    const live = await listLiveDispatchingBootIds(db);
    expect(live).toEqual(boots);

    // Every worker agrees on the exact same preferred boot for any agent.
    const agentId = "agent-shared-42";
    const expectedOwner = selectPreferredDispatchBootId(agentId, boots)!;
    for (const viewer of boots) {
      const decision = await resolveAgentDispatchAffinity(db, agentId, { bootId: viewer });
      expect(decision.preferredBootId).toBe(expectedOwner);
      expect(decision.isLocal).toBe(viewer === expectedOwner);
      expect(decision.singleWorkerFastPath).toBe(false);
    }
  });

  it("instantly fails over to the next HRW boot when the preferred worker stops, fences, drains, or expires", async () => {
    const boots = ["boot-fail-1", "boot-fail-2", "boot-fail-3"];
    for (const bootId of boots) await insertWorker({ bootId });

    // Pick an agent currently owned by boot-fail-1
    let agentForW1 = "";
    for (let i = 0; i < 200; i += 1) {
      const candidate = `agent-failover-${i}`;
      if (selectPreferredDispatchBootId(candidate, boots) === "boot-fail-1") {
        agentForW1 = candidate;
        break;
      }
    }
    expect(agentForW1).not.toBe("");
    const ranked = rankDispatchBootIds(agentForW1, boots);
    expect(ranked[0]).toBe("boot-fail-1");
    const secondChoice = ranked[1]!;
    const thirdChoice = ranked[2]!;

    // 1. Stop boot-fail-1 -> instant failover to secondChoice
    await db.update(controllerInstances).set({ stoppedAt: sql`now()` }).where(eq(controllerInstances.bootId, "boot-fail-1"));
    const afterStop = await resolveAgentDispatchAffinity(db, agentForW1, { bootId: secondChoice });
    expect(afterStop.preferredBootId).toBe(secondChoice);
    expect(afterStop.isLocal).toBe(true);

    // 2. Fence secondChoice -> instant failover to thirdChoice (now sole live worker)
    await db.update(controllerInstances).set({ fencedAt: sql`now()` }).where(eq(controllerInstances.bootId, secondChoice));
    const afterFence = await resolveAgentDispatchAffinity(db, agentForW1, { bootId: thirdChoice });
    expect(afterFence.preferredBootId).toBe(thirdChoice);
    expect(afterFence.isLocal).toBe(true);
    expect(afterFence.singleWorkerFastPath).toBe(true);

    // 3. Re-add secondChoice live, then expire both leases -> fails back over to thirdChoice
    await db
      .update(controllerInstances)
      .set({
        fencedAt: null,
        dispatchLeaseExpiresAt: sql`now() - interval '5 seconds'`,
        leaseExpiresAt: sql`now() - interval '5 seconds'`,
      })
      .where(eq(controllerInstances.bootId, secondChoice));
    const afterExpire = await resolveAgentDispatchAffinity(db, agentForW1, { bootId: thirdChoice });
    expect(afterExpire.preferredBootId).toBe(thirdChoice);
    expect(afterExpire.liveBootIds).toEqual([thirdChoice]);
  });

  it("caches lazily on demand with zero background timers, deduplicates concurrent reads, and fails open on DB error", async () => {
    let nowMs = 1_000_000;
    await insertWorker({ bootId: "boot-cache-1" });
    await insertWorker({ bootId: "boot-cache-2" });

    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const executeSpy = vi.spyOn(db, "execute");
    try {
      const affinity = createAgentDispatchAffinity({
        db,
        bootId: "boot-cache-1",
        cacheTtlMs: 2_000,
        now: () => nowMs,
      });

      // Zero background intervals or SQL when idle
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();

      // Concurrent calls share one single-flight DB query
      const [d1, d2, d3] = await Promise.all([
        affinity.resolve("agent-1"),
        affinity.resolve("agent-2"),
        affinity.resolve("agent-3"),
      ]);
      expect(d1.liveBootIds).toEqual(["boot-cache-1", "boot-cache-2"]);
      expect(d2.liveBootIds).toEqual(["boot-cache-1", "boot-cache-2"]);
      expect(d3.liveBootIds).toEqual(["boot-cache-1", "boot-cache-2"]);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy).not.toHaveBeenCalled();

      // Within TTL: 0 additional SQL
      nowMs += 1_500;
      await affinity.resolve("agent-4");
      expect(executeSpy).toHaveBeenCalledTimes(1);

      // Past TTL: refreshes lazily on next demand
      nowMs += 1_000;
      await affinity.resolve("agent-4");
      expect(executeSpy).toHaveBeenCalledTimes(2);

      // Explicit invalidate refreshes on next demand
      affinity.invalidate();
      await affinity.resolve("agent-4");
      expect(executeSpy).toHaveBeenCalledTimes(3);
      expect(setIntervalSpy).not.toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
      executeSpy.mockRestore();
    }

    // DB failure fails open to local bootId so dispatch never stalls
    const brokenDb = {
      execute: vi.fn().mockRejectedValue(new Error("db offline")),
    } as unknown as ReturnType<typeof createDb>;
    const brokenAffinity = createAgentDispatchAffinity({ db: brokenDb, bootId: "boot-fallback" });
    const fallback = await brokenAffinity.resolve("agent-99");
    expect(fallback).toMatchObject({
      preferredBootId: "boot-fallback",
      isLocal: true,
      singleWorkerFastPath: true,
    });
  });
});
