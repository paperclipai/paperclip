import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import {
  AGENT_DISPATCH_PASS_DEADLINE_MS,
  agentDispatchLockKey,
  dispatchForAgent,
  getRegisteredAgentDispatchAffinity,
  getRegisteredAgentDispatchDb,
  isAgentDispatchActive,
  registerAgentDispatchAffinity,
  registerAgentDispatchDb,
  tryAcquireAgentDispatchDbLock,
  type AgentDispatchPass,
} from "./agent-start-lock.js";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

function meter() {
  const stats = { passes: 0, active: 0, peak: 0, requests: [] as boolean[] };
  const spec = (attach: boolean, body: (signal: AbortSignal) => Promise<void>): AgentDispatchPass<boolean, number> => ({
    request: attach,
    idle: -1,
    merge: (current, next) => current || next,
    async run(request, signal) {
      stats.passes += 1;
      stats.active += 1;
      stats.peak = Math.max(stats.peak, stats.active);
      stats.requests.push(request);
      const pass = stats.passes;
      try {
        await body(signal);
      } finally {
        stats.active -= 1;
      }
      return { value: pass };
    },
  });
  return { stats, spec };
}

describe("agent dispatch passes", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs one pass per agent and folds every trigger that arrives during it into one follow-up pass", async () => {
    const agentId = randomUUID();
    const { stats, spec } = meter();
    const first = gate();
    const firstPass = dispatchForAgent(agentId, spec(false, () => first.opened));
    const burst = Array.from({ length: 50 }, (_, index) =>
      dispatchForAgent(agentId, spec(index === 7, async () => undefined)));
    expect(stats).toMatchObject({ passes: 1, peak: 1 });
    first.open();
    expect(await firstPass).toBe(1);
    expect(new Set(await Promise.all(burst))).toEqual(new Set([2]));
    expect(stats).toMatchObject({ passes: 2, peak: 1, requests: [false, true] });
    expect(isAgentDispatchActive(agentId)).toBe(false);
  });

  it("gives a waiting request its own pass without merging a competing selection", async () => {
    const agentId = randomUUID();
    const { stats, spec } = meter();
    const first = gate();
    const selected = gate();
    const active = dispatchForAgent(agentId, spec(false, () => first.opened));
    const a = dispatchForAgent(agentId, { ...spec(false, () => selected.opened), waitForIdleMs: 2_000 });
    const b = dispatchForAgent(agentId, { ...spec(true, async () => undefined), waitForIdleMs: 2_000 });
    first.open();
    await active;
    selected.open();
    expect(await Promise.all([a, b])).toEqual([2, -1]);
    expect(stats).toMatchObject({ peak: 1, requests: [false, false] });
    expect(isAgentDispatchActive(agentId)).toBe(false);
  });

  it("never starts a timed-out request after the active pass releases", async () => {
    vi.useFakeTimers();
    const agentId = randomUUID();
    const { stats, spec } = meter();
    const first = gate();
    const active = dispatchForAgent(agentId, spec(false, () => first.opened));
    const waiting = dispatchForAgent(agentId, { ...spec(true, async () => undefined), waitForIdleMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    first.open();
    expect(await waiting).toBe(-1);
    await active;
    expect(stats.requests).toEqual([false]);
    expect(isAgentDispatchActive(agentId)).toBe(false);
  });

  it("keeps a second pass out while a slow pass runs past the old 30 second stale limit", async () => {
    vi.useFakeTimers();
    const agentId = randomUUID();
    const { stats, spec } = meter();
    const slow = gate();
    const firstPass = dispatchForAgent(agentId, spec(false, () => slow.opened));
    const triggers: Array<Promise<number>> = [];
    for (let second = 0; second < 45; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      triggers.push(dispatchForAgent(agentId, spec(false, async () => undefined)));
    }
    expect(stats).toMatchObject({ passes: 1, peak: 1 });
    slow.open();
    await firstPass;
    await Promise.all(triggers);
    expect(stats).toMatchObject({ passes: 2, peak: 1 });
  });

  it("stops a hung pass at its deadline and lets the waiting trigger run without overlapping it", async () => {
    vi.useFakeTimers();
    const agentId = randomUUID();
    const { stats, spec } = meter();
    let hungSignal: AbortSignal | null = null;
    void dispatchForAgent(agentId, spec(false, (signal) => {
      hungSignal = signal;
      return new Promise<void>(() => undefined);
    }));
    const waiting = dispatchForAgent(agentId, spec(false, async () => undefined));
    await vi.advanceTimersByTimeAsync(AGENT_DISPATCH_PASS_DEADLINE_MS - 1);
    expect(stats.passes).toBe(1);
    expect(hungSignal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(hungSignal!.aborted).toBe(true);
    expect(await waiting).toBe(2);
    expect(stats.passes).toBe(2);
    expect(isAgentDispatchActive(agentId)).toBe(false);
    expect(await dispatchForAgent(agentId, spec(false, async () => undefined))).toBe(3);
  });

  it("lets a trigger stop a hung pass by the pass's start time when its deadline timer has not run", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const agentId = randomUUID();
    const { stats, spec } = meter();
    let hungSignal: AbortSignal | null = null;
    void dispatchForAgent(agentId, spec(false, (signal) => {
      hungSignal = signal;
      return new Promise<void>(() => undefined);
    }));
    vi.advanceTimersByTime(AGENT_DISPATCH_PASS_DEADLINE_MS);
    expect(await dispatchForAgent(agentId, spec(false, async () => undefined))).toBe(2);
    expect(hungSignal!.aborted).toBe(true);
    expect(stats.passes).toBe(2);
  });

  it("does not wait on itself when a pass triggers its own agent", async () => {
    const agentId = randomUUID();
    const { stats, spec } = meter();
    let nested: Promise<number> | null = null;
    const pass = dispatchForAgent(agentId, spec(false, async () => {
      nested = dispatchForAgent(agentId, spec(false, async () => undefined));
      expect(await nested).toBe(-1);
    }));
    expect(await pass).toBe(1);
    await vi.waitFor(() => expect(stats.passes).toBe(2));
    expect(stats.peak).toBe(1);
  });

  it("settles a pass's effects after the next pass may start", async () => {
    const agentId = randomUUID();
    const order: string[] = [];
    const release = gate();
    const pass = dispatchForAgent(agentId, {
      request: null, idle: null, merge: () => null,
      async run() {
        await release.opened;
        return {
          value: null,
          settle: async () => {
            order.push(`settle:${isAgentDispatchActive(agentId)}`);
            await dispatchForAgent(agentId, { request: null, idle: null, merge: () => null,
              async run() { order.push("nested"); return { value: null }; } });
          },
        };
      },
    });
    release.open();
    await pass;
    expect(order).toEqual(["settle:false", "nested"]);
  });

  it("passes a failed pass's error to its caller and frees the agent", async () => {
    const agentId = randomUUID();
    const { spec } = meter();
    await expect(dispatchForAgent(agentId, spec(false, async () => { throw new Error("boom"); }))).rejects.toThrow("boom");
    expect(isAgentDispatchActive(agentId)).toBe(false);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const dbSuite = support.supported ? describe : describe.skip;

dbSuite("cross-process DB per-agent dispatch lock", () => {
  let workerADb!: ReturnType<typeof createDb>;
  let workerBDb!: ReturnType<typeof createDb>;
  let tightPoolDb!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-agent-start-lock-");
    workerADb = createDb(temporary.connectionString);
    workerBDb = createDb(temporary.connectionString);
    tightPoolDb = createDb(temporary.connectionString, { maxConnections: 1 });
  }, 60_000);

  afterEach(() => {
    registerAgentDispatchDb(null);
    registerAgentDispatchAffinity(null);
    vi.useRealTimers();
  });

  afterAll(async () => {
    registerAgentDispatchDb(null);
    registerAgentDispatchAffinity(null);
    await temporary?.cleanup();
  }, 60_000);

  it("prevents overlapping dispatch passes for the same agent across independent DB clients (workers)", async () => {
    const agentId = randomUUID();
    const entered = gate();
    const release = gate();
    let workerBExecuted = false;

    const passA = tryAcquireAgentDispatchDbLock(workerADb, agentId, async () => {
      entered.open();
      await release.opened;
      return "from-worker-a";
    });
    await entered.opened;

    // Non-blocking: Worker B immediately sees contention and does not run its pass.
    const contended = await tryAcquireAgentDispatchDbLock(workerBDb, agentId, async () => {
      workerBExecuted = true;
      return "from-worker-b";
    });
    expect(contended).toEqual({ acquired: false, reason: "contended" });
    expect(workerBExecuted).toBe(false);

    release.open();
    expect(await passA).toEqual({ acquired: true, value: "from-worker-a" });

    // Once Worker A commits, Worker B immediately acquires the lock.
    const afterRelease = await tryAcquireAgentDispatchDbLock(workerBDb, agentId, async () => {
      workerBExecuted = true;
      return "from-worker-b";
    });
    expect(afterRelease).toEqual({ acquired: true, value: "from-worker-b" });
    expect(workerBExecuted).toBe(true);
  });

  it("allows different agents to dispatch concurrently across independent workers", async () => {
    const agentA = randomUUID();
    const agentB = randomUUID();
    const enteredA = gate();
    const enteredB = gate();
    const releaseAll = gate();

    const passA = tryAcquireAgentDispatchDbLock(workerADb, agentA, async () => {
      enteredA.open();
      await enteredB.opened;
      await releaseAll.opened;
      return "A";
    });
    const passB = tryAcquireAgentDispatchDbLock(workerBDb, agentB, async () => {
      enteredB.open();
      await enteredA.opened;
      await releaseAll.opened;
      return "B";
    });

    await Promise.all([enteredA.opened, enteredB.opened]);
    releaseAll.open();
    expect(await Promise.all([passA, passB])).toEqual([
      { acquired: true, value: "A" },
      { acquired: true, value: "B" },
    ]);
  });

  it("gates dispatchForAgent cross-process via registered DB while preserving follow-up coalescing and settle ordering", async () => {
    const agentId = randomUUID();
    registerAgentDispatchDb(workerADb);
    expect(getRegisteredAgentDispatchDb()).toBe(workerADb);

    // Simulate Worker B actively holding the per-agent dispatch lock.
    const remoteEntered = gate();
    const remoteRelease = gate();
    const remoteLock = tryAcquireAgentDispatchDbLock(workerBDb, agentId, async () => {
      remoteEntered.open();
      await remoteRelease.opened;
      return "remote";
    });
    await remoteEntered.opened;

    let localRan = false;
    const skipped = await dispatchForAgent(agentId, {
      request: "req-1",
      idle: "idle-result",
      merge: (_c, n) => n,
      async run() {
        localRan = true;
        return { value: "local-ran" };
      },
    });
    expect(skipped).toBe("idle-result");
    expect(localRan).toBe(false);
    expect(isAgentDispatchActive(agentId)).toBe(false);

    remoteRelease.open();
    await remoteLock;

    // Now Worker A acquires the DB lock and coalesces burst triggers into one follow-up pass.
    const order: string[] = [];
    const passGate = gate();
    const first = dispatchForAgent(agentId, {
      request: 1,
      idle: 0,
      merge: (c, n) => c + n,
      async run(req) {
        order.push(`run:${req}`);
        await passGate.opened;
        return { value: req };
      },
    });
    const burst = [
      dispatchForAgent(agentId, {
        request: 10,
        idle: 0,
        merge: (c, n) => c + n,
        async run(req) {
          order.push(`followup:${req}`);
          return { value: req };
        },
      }),
      dispatchForAgent(agentId, {
        request: 20,
        idle: 0,
        merge: (c, n) => c + n,
        async run(req) {
          order.push(`followup:${req}`);
          return { value: req };
        },
      }),
    ];

    passGate.open();
    expect(await first).toBe(1);
    expect(await Promise.all(burst)).toEqual([30, 30]);
    expect(order).toEqual(["run:1", "followup:30"]);
    expect(isAgentDispatchActive(agentId)).toBe(false);

    // Verify DB advisory lock is released BEFORE settle() runs so nested or remote acquisition succeeds.
    const settleOrder: string[] = [];
    await dispatchForAgent(agentId, {
      request: null,
      idle: null,
      merge: () => null,
      async run() {
        return {
          value: null,
          settle: async () => {
            const probe = await tryAcquireAgentDispatchDbLock(workerBDb, agentId, async () => "probe-ok");
            settleOrder.push(`remote-free:${probe.acquired}`);
            await dispatchForAgent(agentId, {
              request: null,
              idle: null,
              merge: () => null,
              async run() {
                settleOrder.push("nested-acquired");
                return { value: null };
              },
            });
          },
        };
      },
    });
    expect(settleOrder).toEqual(["remote-free:true", "nested-acquired"]);
    expect(isAgentDispatchActive(agentId)).toBe(false);
  });

  it("does not deadlock a single-connection main pool while holding the DB dispatch lock", async () => {
    const agentId = randomUUID();
    const result = await tryAcquireAgentDispatchDbLock(tightPoolDb, agentId, async () => {
      // Runs on the main 1-connection pool while the advisory lock transaction is held on a dedicated connection.
      const rows = await tightPoolDb.execute<{ ok: number }>(sql`select 1 as ok`);
      return Number((rows as unknown as Array<{ ok: number }>)[0]?.ok);
    });
    expect(result).toEqual({ acquired: true, value: 1 });
  });

  it("holds the DB dispatch lock outside any transaction (state = idle, no backend_xid/xmin) on direct connections", async () => {
    const agentId = randomUUID();
    const lockKey = agentDispatchLockKey(agentId);
    const entered = gate();
    const release = gate();

    const pass = tryAcquireAgentDispatchDbLock(workerADb, agentId, async () => {
      entered.open();
      await release.opened;
      return "done";
    });
    await entered.opened;

    try {
      const holders = (await workerBDb.execute(sql`
        select a.state, a.backend_xid::text as backend_xid, a.backend_xmin::text as backend_xmin
        from pg_locks l
        join pg_stat_activity a on a.pid = l.pid
        where l.locktype = 'advisory'
          and l.granted
          and l.database = (select oid from pg_database where datname = current_database())
          and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(${lockKey}, 0)
      `)) as unknown as Array<{ state: string | null; backend_xid: string | null; backend_xmin: string | null }>;
      expect(holders).toHaveLength(1);
      expect(holders[0]!.state).toBe("idle");
      expect(holders[0]!.backend_xid).toBeNull();
      expect(holders[0]!.backend_xmin).toBeNull();

      const contended = await tryAcquireAgentDispatchDbLock(workerBDb, agentId, async () => "unexpected");
      expect(contended).toEqual({ acquired: false, reason: "contended" });
    } finally {
      release.open();
    }

    expect(await pass).toEqual({ acquired: true, value: "done" });
  });

  it("releases the DB advisory lock cleanly on callback error and on AbortSignal abort", async () => {
    const agentId = randomUUID();

    await expect(
      tryAcquireAgentDispatchDbLock(workerADb, agentId, async () => {
        throw new Error("dispatch-failure");
      }),
    ).rejects.toThrow("dispatch-failure");

    // Lock must be immediately free after failure.
    const afterError = await tryAcquireAgentDispatchDbLock(workerBDb, agentId, async () => "ok-after-error");
    expect(afterError).toEqual({ acquired: true, value: "ok-after-error" });

    // Hung callback aborted by signal must roll back and release the advisory lock without unhandled rejection.
    const controller = new AbortController();
    const entered = gate();
    const abortedPass = tryAcquireAgentDispatchDbLock(
      workerADb,
      agentId,
      async () => {
        entered.open();
        return await new Promise<string>(() => undefined);
      },
      { signal: controller.signal },
    );
    await entered.opened;
    controller.abort();
    expect(await abortedPass).toEqual({ acquired: false, reason: "aborted" });

    // Lock must be released cleanly so Worker B can acquire it immediately.
    const afterAbort = await tryAcquireAgentDispatchDbLock(workerBDb, agentId, async () => "ok-after-abort");
    expect(afterAbort).toEqual({ acquired: true, value: "ok-after-abort" });

    // Confirm zero advisory locks remain held in pg_locks after completion/error/abort.
    const lockRows = await workerADb.execute<{ count: string }>(
      sql`select count(*)::text as count from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())`,
    ) as unknown as Array<{ count: string }>;
    expect(Number(lockRows[0]?.count ?? 0)).toBe(0);
  });

  it("preserves deferred settle cleanup when a slow DB-locked pass finishes after its deadline aborts", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const agentId = randomUUID();
    registerAgentDispatchDb(workerADb);

    const entered = gate();
    const finishSlowRun = gate();
    const settled = gate();
    const events: string[] = [];

    const firstPass = dispatchForAgent(agentId, {
      request: "slow",
      idle: "idle",
      merge: (_c, n) => n,
      async run() {
        entered.open();
        await finishSlowRun.opened;
        return {
          value: "late-value",
          settle: async () => {
            events.push(`settle:active=${isAgentDispatchActive(agentId)}`);
            settled.open();
          },
        };
      },
    });
    await entered.opened;

    // Trigger deadline expiry via performance clock; pass 1 aborts and releases the DB lock,
    // letting pass 2 run immediately.
    vi.advanceTimersByTime(AGENT_DISPATCH_PASS_DEADLINE_MS);
    const secondPass = dispatchForAgent(agentId, {
      request: "next",
      idle: "idle",
      merge: (_c, n) => n,
      async run() {
        events.push("pass-2-ran");
        return { value: "pass-2" };
      },
    });

    expect(await firstPass).toBe("idle");
    expect(await secondPass).toBe("pass-2");

    // Now the slow pass finally finishes: its settle callback MUST still execute cleanly.
    finishSlowRun.open();
    await settled.opened;
    expect(events).toEqual(["pass-2-ran", "settle:active=false"]);
  });

  it("staggers non-preferred workers via soft affinity so the preferred worker claims first while still taking over if preferred is absent", async () => {
    const agentId = randomUUID();
    registerAgentDispatchDb(workerADb);
    const reportPeerUnresponsive = vi.fn();
    const nonPreferredAffinity = {
      resolve: vi.fn(async () => ({
        isLocal: false,
        singleWorkerFastPath: false,
        preferredBootId: "remote-idle-peer",
        preferredLeaseActive: false,
      })),
      reportPeerUnresponsive,
    };
    registerAgentDispatchAffinity(nonPreferredAffinity, { deferMs: 40 });
    expect(getRegisteredAgentDispatchAffinity()).toBe(nonPreferredAffinity);

    // Non-preferred worker yields 40ms; preferred worker (workerBDb) claims immediately and wins.
    const preferredEntered = gate();
    const preferredRelease = gate();
    let nonPreferredRan = false;
    const nonPreferredPass = dispatchForAgent(agentId, {
      request: "non-preferred",
      idle: "skipped",
      merge: (_c, n) => n,
      async run() {
        nonPreferredRan = true;
        return { value: "non-preferred-ran" };
      },
    });
    const preferredLock = tryAcquireAgentDispatchDbLock(workerBDb, agentId, async () => {
      preferredEntered.open();
      await preferredRelease.opened;
      return "preferred-won";
    });
    await preferredEntered.opened;
    expect(await nonPreferredPass).toBe("skipped");
    expect(nonPreferredRan).toBe(false);
    expect(reportPeerUnresponsive).not.toHaveBeenCalled();
    preferredRelease.open();
    expect(await preferredLock).toEqual({ acquired: true, value: "preferred-won" });

    // Without a liveness probe, winning the lock after deferMs alone MUST NOT falsely demote
    // a healthy idle peer that may simply be behind notification coalescing.
    const fallbackResult = await dispatchForAgent(agentId, {
      request: "fallback",
      idle: "skipped",
      merge: (_c, n) => n,
      async run() {
        return { value: "fallback-ran" };
      },
    });
    expect(fallbackResult).toBe("fallback-ran");
    expect(reportPeerUnresponsive).not.toHaveBeenCalled();

    // When a liveness probe IS configured and explicitly confirms the peer is unreachable,
    // dispatchForAgent reports the peer unresponsive without blocking dispatch.
    const probeChecked = gate();
    registerAgentDispatchAffinity(
      {
        ...nonPreferredAffinity,
        verifyPeerAlive: vi.fn(async () => {
          probeChecked.open();
          return false;
        }),
      },
      { deferMs: 20 },
    );
    const verifiedFallback = await dispatchForAgent(agentId, {
      request: "verified-fallback",
      idle: "skipped",
      merge: (_c, n) => n,
      async run() {
        return { value: "verified-ran" };
      },
    });
    expect(verifiedFallback).toBe("verified-ran");
    await probeChecked.opened;
    await vi.waitFor(() => expect(reportPeerUnresponsive).toHaveBeenCalledWith("remote-idle-peer"));
  });
});
