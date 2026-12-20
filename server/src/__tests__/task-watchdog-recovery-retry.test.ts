import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issueRecoveryActions, issueWatchdogs } from "@paperclipai/db";
import { installDatabaseWorkSignals } from "../../../packages/db/src/work-signals.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { registerIssueRecoveryWork } from "../services/recovery/work.js";

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); vi.useRealTimers(); });
function fixture() {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000);
  const dialect = new PgDialect();
  const rows = { issues: [] as Array<{ id: string; companyId: string }>, watchdogs: [] as Array<{ id: string; companyId: string }>, blockers: [] as Array<{ id: string; companyId: string }>, actions: [] as Array<{ id: string; companyId: string }> };
  const execute = vi.fn(async (query: any) => {
    if (dialect.sqlToQuery(query).sql.includes("pg_current_xact_id")) return [{ xid: "42" }];
    throw new Error("unexpected SQL");
  });
  const load = vi.fn((table: unknown, distinct = false, joined = false) => distinct
    ? table === issueRecoveryActions || joined ? rows.actions : rows.blockers
    : table === issueWatchdogs ? rows.watchdogs : rows.issues);
  const query = (distinct = false) => ({
    from: (table: unknown) => {
      const chain = (joined = false) => ({
        innerJoin: () => chain(true),
        where: () => ({ orderBy: () => ({ limit: async () => load(table, distinct, joined) }) }),
      });
      return chain();
    },
  });
  const db: any = installDatabaseWorkSignals({ execute,
    select: () => query(), selectDistinct: () => query(true),
    transaction: async (callback: (tx: any) => Promise<unknown>) => callback({ execute, select: db.select, selectDistinct: db.selectDistinct, transaction: db.transaction }),
  });
  const state = { watchdogFailed: false };
  const check = vi.fn(async () => {});
  const owner = { orphanBlockers: vi.fn(async () => {}), recoveryActions: vi.fn(async () => {}), stranded: check,
    dependencies: async () => { await check(); return { enqueueFailed: 0 }; },
    locks: check, watchdogs: async () => { await check(); return { incomplete: 0, failed: state.watchdogFailed ? 1 : 0 }; },
    schedulingSuppressed: vi.fn(async () => false) };
  const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true, onError: vi.fn() });
  const worker = registerIssueRecoveryWork(db, coordinator, owner, () => true);
  stops.push(() => coordinator.stop());
  return { rows, state, check, load, coordinator, worker };
}
describe("task watchdog recovery retry", () => {
  it("keeps a failed watchdog reconciliation as concrete retry debt", async () => {
    const f = fixture(); f.rows.watchdogs.push({ id: "watchdog", companyId: "selected" }); f.state.watchdogFailed = true;
    await f.worker.ready; expect(f.coordinator.nextWakeAt()).toBe(1_030_000);
    const loaded = f.load.mock.calls.length; f.state.watchdogFailed = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.check).toHaveBeenCalledTimes(2); expect(f.load).toHaveBeenCalledTimes(loaded);
    expect(f.coordinator.nextWakeAt()).toBeNull();
  });
});
