import { describe, expect, it } from "vitest";
import type { MuseBinding, MuseConnection } from "@paperclipai/shared";
import { museConnectionState } from "./useMuseConnection";

function binding(overrides: Partial<MuseBinding> = {}): MuseBinding {
  return {
    id: "b1", generation: 1, revision: 1, status: "ready",
    paired: true, receiverDetected: true, backgroundReplyVerified: true,
    pairingExpiresAt: null, challengeExpiresAt: null,
    lastReceiverContactAt: null, lastWorkerActivityAt: null, lastVerifiedReplyAt: null,
    credentialState: "active", refreshExpiresAt: null,
    receiverContactTrust: "public_untrusted", contactPersistenceLagMs: 0, clientVersion: null,
    qualification: null, liveAssignments: 0, uncertainOperations: 0, pendingInputs: 0,
    cleanup: { pending: false, detectorRemoved: false, workerQuiescenceReported: false, expiresAt: null },
    stop: { status: "none", nativeEffectsUnknown: false, boundary: null, bindingRevision: null },
    ...overrides,
  } as MuseBinding;
}

function connection(overrides: Partial<MuseBinding> = {}, conn: Partial<MuseConnection> = {}): MuseConnection {
  return {
    enabled: true, publicOrigin: "https://muse.example", agentStatus: "active",
    agentLifecycleState: "ready", canConfigureConnection: true,
    binding: binding(overrides), usage: null, cost: null,
    ...conn,
  } as MuseConnection;
}

describe("museConnectionState receiver staleness", () => {
  it("flags a verified receiver whose last check-in is over two minutes old", () => {
    const stale = new Date(Date.now() - 3 * 60_000).toISOString();
    const state = museConnectionState(connection({ lastReceiverContactAt: stale }));
    expect(state.problem).toBe("receiver_stale");
  });

  it("flags the boundary at exactly two minutes", () => {
    const boundary = new Date(Date.now() - 2 * 60_000 - 500).toISOString();
    const state = museConnectionState(connection({ lastReceiverContactAt: boundary }));
    expect(state.problem).toBe("receiver_stale");
  });

  it("stays clean when the receiver checked in recently", () => {
    const recent = new Date(Date.now() - 30_000).toISOString();
    const state = museConnectionState(connection({ lastReceiverContactAt: recent }));
    expect(state.ready).toBe(true);
    expect(state.problem).toBeUndefined();
  });

  it("does not flag staleness before all milestones pass", () => {
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    const state = museConnectionState(connection({
      lastReceiverContactAt: stale, backgroundReplyVerified: false,
    }));
    expect(state.problem).not.toBe("receiver_stale");
  });

  it("lets a stronger problem win over a stale check-in", () => {
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    const state = museConnectionState(
      connection({ lastReceiverContactAt: stale }, { enabled: false }),
    );
    expect(state.problem).toBe("disabled");
  });
});
