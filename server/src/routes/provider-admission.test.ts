import { describe, expect, it } from "vitest";
import type { providerAdmissionLanes } from "@paperclipai/db";
import {
  providerAdmissionLaneResponse,
  putProviderAdmissionLaneSchema,
} from "./provider-admission.js";

describe("provider admission route contract", () => {
  /** covers: AC-7 (spec: SOL-23440 design-note §1/§5) */
  it("AC-7: rejects secret-valued selectors", () => {
    const result = putProviderAdmissionLaneSchema.safeParse({
      enabled: true,
      selector: {
        adapterType: "codex_local",
        envName: "CODEX_API_KEY",
        envValue: "must-not-be-persisted",
      },
      reserveBasisPoints: 1_000,
      reservationBasisPoints: 100,
      snapshotMaxAgeSeconds: 300,
      agentIds: [],
      window: null,
    });

    expect(result.success).toBe(false);
  });

  /** covers: AC-7 (spec: SOL-23440 design-note §1/§5) */
  it("AC-7: rejects duplicate explicit agent bindings", () => {
    const agentId = "11111111-1111-4111-8111-111111111111";
    const result = putProviderAdmissionLaneSchema.safeParse({
      enabled: true,
      selector: null,
      reserveBasisPoints: 1_000,
      reservationBasisPoints: 100,
      snapshotMaxAgeSeconds: 300,
      agentIds: [agentId, agentId],
      window: null,
    });

    expect(result.success).toBe(false);
  });

  /** covers: AC-7 (spec: SOL-23440 design-note §1/§5) */
  it("AC-7: never returns legacy selector values", () => {
    const now = new Date("2026-12-18T12:00:00.000Z");
    const lane = {
      id: "11111111-1111-4111-8111-111111111111",
      laneKey: "codex-a",
      selectorJson: {
        adapterType: "codex_local",
        envName: "CODEX_API_KEY",
        envValue: "must-not-be-returned",
      },
      enabled: true,
      reserveBasisPoints: 1_000,
      reservationBasisPoints: 100,
      snapshotMaxAgeSeconds: 300,
      windowId: null,
      providerUsedBasisPoints: null,
      observedAt: null,
      resetAt: null,
      nextAdmissibleAt: null,
      createdAt: now,
      updatedAt: now,
    } as unknown as typeof providerAdmissionLanes.$inferSelect;

    expect(providerAdmissionLaneResponse(lane, [])).toMatchObject({
      selector: { adapterType: "codex_local" },
      agentIds: [],
    });
    expect(JSON.stringify(providerAdmissionLaneResponse(lane, []))).not.toContain(
      "must-not-be-returned",
    );
  });
});
