import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, environmentLeases, heartbeatRuns } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { nextEnvironmentCleanupAt } from "./environment-cleanup-state.js";
import { runEnvironmentLeaseCleanupSweep } from "./environment-cleanup-work.js";

describe("environment lease cleanup sweep composition", () => {
  it("recovers orphaned active leases before pending cleanup, after plugins are ready", async () => {
    const order: string[] = [];
    const result = await runEnvironmentLeaseCleanupSweep({
      backoffMs: 0,
      suppressionReason: async () => "database_restore_in_progress",
      pluginsReady: async () => { order.push("plugins"); },
      sweepOrphanedActiveLeases: async () => { order.push("orphaned"); return { recovered: 1 }; },
      sweepPendingCleanupLeases: async () => { order.push("pending"); return { swept: 1, destroyed: 1, capped: 0 }; },
    });
    expect(order).toEqual(["plugins", "orphaned", "pending"]);
    expect(result).toEqual({ recovered: 1, swept: 1, destroyed: 1, capped: 0 });
  });

  it("still runs pending cleanup when the orphan sweep fails", async () => {
    const onOrphanError = vi.fn();
    const result = await runEnvironmentLeaseCleanupSweep({
      backoffMs: 0,
      suppressionReason: async () => "task_drain",
      pluginsReady: async () => undefined,
      sweepOrphanedActiveLeases: async () => { throw new Error("boom"); },
      sweepPendingCleanupLeases: async () => ({ swept: 2, destroyed: 0, capped: 0 }),
      onOrphanError,
    });
    expect(onOrphanError).toHaveBeenCalledOnce();
    expect(result).toEqual({ recovered: 0, swept: 2, destroyed: 0, capped: 0 });
  });

  it("keeps the worktree suppression for orphaned leases", async () => {
    const sweepOrphanedActiveLeases = vi.fn(async () => ({ recovered: 1 }));
    const result = await runEnvironmentLeaseCleanupSweep({
      backoffMs: 0,
      suppressionReason: async () => "worktree_instance",
      pluginsReady: async () => undefined,
      sweepOrphanedActiveLeases,
      sweepPendingCleanupLeases: async () => ({ swept: 0, destroyed: 0, capped: 0 }),
    });
    expect(sweepOrphanedActiveLeases).not.toHaveBeenCalled();
    expect(result.recovered).toBe(0);
  });
});

describe("nextEnvironmentCleanupAt with an orphaned active lease", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-env-cleanup-orphan-");
    db = createDb(temporary.connectionString);
  }, 90_000);
  afterAll(async () => temporary?.cleanup());

  it("wakes the cleanup worker for an active lease of an ended run", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Cleanup orphan", issuePrefix: `CO${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", adapterType: "codex_local" });
    expect(await nextEnvironmentCleanupAt(db)).toBeNull();

    const [liveRun] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" }).returning();
    await db.insert(environmentLeases).values({ companyId, heartbeatRunId: liveRun!.id, status: "active" });
    expect(await nextEnvironmentCleanupAt(db)).toBeNull();

    const [endedRun] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed" }).returning();
    await db.insert(environmentLeases).values({ companyId, heartbeatRunId: endedRun!.id, status: "active" });
    expect(await nextEnvironmentCleanupAt(db)).toBe(0);
  });
});
