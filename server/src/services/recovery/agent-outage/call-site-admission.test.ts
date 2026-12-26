import { describe, expect, it, vi } from "vitest";
import { createCallSiteReservations, type RunRef } from "./call-site-admission.js";
import type { ScopedStore, StockCompanyGate } from "./serving-admission.js";

type Tx = { id: string };
function fixture() {
  const tx = { id: "admission" };
  const gate: StockCompanyGate = {
    invalidateCompany: vi.fn(), peekWakeAt: () => 3000,
    reserveCreation: vi.fn(async () => ({ heldUntil: null })),
    reserveStart: vi.fn(async () => ({ held: false })),
  };
  const store: ScopedStore<Tx> = {
    reserve: vi.fn(async () => ({ admitted: true, token: "probe", retryAt: null })),
    bindProbe: vi.fn(async () => true), releaseProbe: vi.fn(async () => true),
    hold: vi.fn(async () => {}), openOutage: vi.fn(async () => {}), closeOutage: vi.fn(async () => {}),
    dueWakes: vi.fn(async () => []),
  };
  const api = createCallSiteReservations<Tx>({ gate, store, token: () => "probe", leaseMs: 60000,
    transaction: async (_db, work) => work(tx), savepoint: async (_tx, work) => work() });
  const run: RunRef = { id: "run", companyId: "company", agentId: "agent", retryOfRunId: "parent",
    scheduledRetryReason: "transient_failure", contextSnapshot: { wakeReason: "transient_failure_retry" } };
  return { api, tx, gate, store, run };
}
describe("shared automatic retry admission", () => {
  it("keeps all retry facts for the tighter company gate", async () => {
    const { api, gate, run } = fixture();
    await api.reserveAutomaticRunStart({}, run);
    expect(gate.reserveStart).toHaveBeenCalledWith(expect.anything(), run);
  });
  it("binds recovery ownership in the caller's insertion transaction", async () => {
    const { api, store } = fixture();
    const slot = await api.reserveAutomaticRunCreation({}, "company", { issueId: "issue", sourceRunId: "old" }, "agent", "action");
    expect(slot.requiresBinding).toBe(true);
    const insertion = { id: "insertion" };
    await slot.bindRun!("created", insertion);
    expect(store.bindProbe).toHaveBeenCalledWith(insertion, { companyId: "company", agentId: "agent" }, "action", "probe", "created");
    await slot.release();
    expect(store.releaseProbe).toHaveBeenCalledWith(expect.anything(), { companyId: "company", agentId: "agent" }, "probe");
  });
  it("persists a denied start deadline without using a worker slot", async () => {
    const { api, store, run } = fixture();
    vi.mocked(store.reserve).mockResolvedValue({ admitted: false, retryAt: 2000, token: null });
    expect((await api.reserveAutomaticRunStart({}, run)).held).toBe(true);
    expect(store.hold).toHaveBeenCalledWith(expect.anything(), { companyId: "company", agentId: "agent" }, 2000);
  });
  it("retains the tighter company denial", async () => {
    const { api, gate, store, run } = fixture();
    vi.mocked(gate.reserveStart).mockResolvedValue({ held: true });
    expect((await api.reserveAutomaticRunStart({}, run)).held).toBe(true);
    expect(store.reserve).toHaveBeenCalledOnce();
    expect(store.hold).toHaveBeenCalledWith(expect.anything(), { companyId: "company", agentId: "agent" }, 3000);
  });
  it("keeps explicit human continuations outside the outage hold", async () => {
    const { api, gate, store, run } = fixture();
    gate.isPersonOrigin = async () => true;
    expect((await api.reserveAutomaticRunStart({}, run)).held).toBe(false);
    expect(store.reserve).not.toHaveBeenCalled();
  });
  it("requires no probe binding when admission did not claim a scoped probe", async () => {
    const { api, store } = fixture();
    vi.mocked(store.reserve).mockResolvedValue({ admitted: true, retryAt: null, token: null });
    const slot = await api.reserveAutomaticRunCreation({}, "company", { issueId: "issue", sourceRunId: "old" }, "agent", "action");
    expect(slot.requiresBinding).toBe(false);
    await slot.bindRun!("created", { id: "insertion" });
    expect(store.bindProbe).not.toHaveBeenCalled();
  });
  it("rejects a stale creation binding", async () => {
    const { api, store } = fixture();
    const slot = await api.reserveAutomaticRunCreation({}, "company", { issueId: "issue", sourceRunId: "old" }, "agent", "action");
    vi.mocked(store.bindProbe!).mockResolvedValue(false);
    await expect(slot.bindRun!("created", { id: "insertion" })).rejects.toThrow("Probe ownership expired or changed");
  });
});
