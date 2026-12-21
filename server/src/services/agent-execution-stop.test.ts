import { describe, expect, it } from "vitest";
import { hasExpiredPriorBootLegacyStopProof } from "./agent-execution-stop.js";

describe("hasExpiredPriorBootLegacyStopProof", () => {
  const now = new Date("2026-12-21T14:00:00Z");
  const expired = new Date("2026-12-11T03:25:00Z");
  const future = new Date("2026-12-21T14:05:00Z");
  const base = {
    runtimeMode: "legacy",
    status: "cancelled",
    finishedAt: new Date("2026-12-11T03:24:48Z"),
    processPid: null,
    processGroupId: null,
    controllerBootId: "prior-boot",
    controllerLeaseExpiresAt: expired,
    resultJson: { reassignmentStopConfirmed: true } as Record<string, unknown>,
  };

  it("accepts expired prior-boot legacy cancellations with control-plane stop proof", () => {
    expect(hasExpiredPriorBootLegacyStopProof(base, "current-boot", now)).toBe(true);
    expect(
      hasExpiredPriorBootLegacyStopProof(
        {
          ...base,
          resultJson: { cancellation: { source: "control_plane", expected: true } },
        },
        "current-boot",
        now,
      ),
    ).toBe(true);
  });

  it.each([
    ["same boot", { controllerBootId: "prior-boot" }, "prior-boot"],
    ["unexpired lease", { controllerLeaseExpiresAt: future }, "current-boot"],
    ["missing boot id", { controllerBootId: null }, "current-boot"],
    ["missing lease expiry", { controllerLeaseExpiresAt: null }, "current-boot"],
    ["missing finishedAt", { finishedAt: null }, "current-boot"],
    ["live pid recorded", { processPid: 1234 }, "current-boot"],
    ["live pgid recorded", { processGroupId: 1234 }, "current-boot"],
    ["missing stop confirmation", { resultJson: {} }, "current-boot"],
    ["unexpected cancellation", { resultJson: { cancellation: { source: "control_plane", expected: false } } }, "current-boot"],
    ["native runtime", { runtimeMode: "native" }, "current-boot"],
    ["non-cancelled status", { status: "running" }, "current-boot"],
  ])("fails closed on %s", (_label, overrides, currentBootId) => {
    expect(hasExpiredPriorBootLegacyStopProof({ ...base, ...overrides }, currentBootId, now)).toBe(false);
  });
});
