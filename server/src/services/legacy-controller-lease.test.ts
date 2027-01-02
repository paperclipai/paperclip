import { afterEach, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { legacyControllerBootId, watchLegacyControllerLease } from "./legacy-controller-lease.js";

vi.mock("@paperclipai/db", () => ({ controllerLeaseDb: (db: Db) => db, heartbeatRuns: {} }));
vi.mock("./controller-process-identity.js", () => ({ currentControllerBootId: () => "boot" }));
vi.mock("./live-run-recovery-notifications.js", () => ({ notifyLiveRunRecovery: vi.fn() }));
vi.mock("./owner-proof.js", () => ({ proveOwnerGone: vi.fn() }));

afterEach(() => vi.useRealTimers());

it("compares a late deadline against the renewed database expiry, not the initial one", async () => {
  vi.useFakeTimers();
  const expiry = Date.now() + 60_000;
  const execute = vi.fn().mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: "run", renewed: true, examined: true, expiry_ms: expiry }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: "run", renewed: false, examined: true, expiry_ms: expiry }]);
  const transaction = vi.fn((callback: (tx: { execute: typeof execute }) => Promise<unknown>) => callback({ execute }));
  const controller = new AbortController();
  const lease = watchLegacyControllerLease({ transaction } as unknown as Db, {
    id: "run", companyId: "company", runtimeMode: "legacy", controllerBootId: legacyControllerBootId,
    controllerLeaseExpiresAt: new Date(Date.now() + 1),
  } as Parameters<typeof watchLegacyControllerLease>[1], controller);
  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(controller.signal.aborted).toBe(false);
    vi.setSystemTime(expiry + 1);
    await expect(lease.assertOwned()).rejects.toMatchObject({ leaseLossCause: "renewal_deadline" });
  } finally {
    lease.stop();
  }
});

it.each([
  ["57014", "renewal_deadline"],
  ["08006", "renewal_error"],
] as const)("classifies a last-chance renewal failure with SQLSTATE %s as %s", async (code, cause) => {
  vi.useFakeTimers();
  const error = new Error("Failed query", { cause: Object.assign(new Error("Database error"), { code }) });
  const execute = vi.fn().mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: "run", renewed: false, examined: false }])
    .mockRejectedValueOnce(error);
  const transaction = vi.fn((callback: (tx: { execute: typeof execute }) => Promise<unknown>) => callback({ execute }));
  const controller = new AbortController();
  const lease = watchLegacyControllerLease({ transaction } as unknown as Db, {
    id: "run",
    companyId: "company",
    runtimeMode: "legacy",
    controllerBootId: legacyControllerBootId,
    controllerLeaseExpiresAt: new Date(Date.now() + 1),
  } as Parameters<typeof watchLegacyControllerLease>[1], controller);

  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(controller.signal.reason).toMatchObject({ name: "LegacyControllerLeaseLostError", leaseLossCause: cause });
  } finally {
    lease.stop();
  }
});
