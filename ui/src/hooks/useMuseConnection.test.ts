// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MuseBinding, MuseConnection } from "@paperclipai/shared";
import { museConnectionState, useMuseConnectionState } from "./useMuseConnection";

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

  it("keeps the current background test ahead of a stale check-in", () => {
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    const challenge = new Date(Date.now() + 60_000).toISOString();
    const state = museConnectionState(connection({
      lastReceiverContactAt: stale, challengeExpiresAt: challenge,
    }));
    expect(state.testing).toBe(true);
    expect(state.problem).toBeUndefined();
  });
});

describe("useMuseConnectionState live refresh", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  function mount(state: MuseConnectionStateInput) {
    const result = {} as { current: ReturnType<typeof useMuseConnectionState> };
    function Harness() {
      result.current = useMuseConnectionState(state);
      return null;
    }
    act(() => root.render(createElement(Harness)));
    return { result };
  }
  type MuseConnectionStateInput = Parameters<typeof useMuseConnectionState>[0];

  it("flags receiver_stale the moment the stored check-in crosses the boundary", () => {
    vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
    const contact = new Date(Date.now() - 61_000).toISOString();
    const { result } = mount(connection({ lastReceiverContactAt: contact }));
    expect(result.current.problem).toBeUndefined();
    act(() => vi.advanceTimersByTime(59_000));
    expect(result.current.problem).toBe("receiver_stale");
  });

  it("flags receiver_stale exactly at the frozen boundary", () => {
    vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
    const contact = new Date(Date.now() - 119_000).toISOString();
    const { result } = mount(connection({ lastReceiverContactAt: contact }));
    expect(result.current.problem).toBeUndefined();
    act(() => vi.advanceTimersByTime(1_000));
    expect(result.current.problem).toBe("receiver_stale");
  });

  it("lets the earlier deadline wake first when the challenge ends before the stale boundary", () => {
    vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
    const { result } = mount(connection({
      lastReceiverContactAt: new Date(Date.now() - 61_000).toISOString(),
      challengeExpiresAt: new Date(Date.now() + 30_000).toISOString(),
    }));
    expect(result.current.testing).toBe(true);
    expect(result.current.problem).toBeUndefined();
    act(() => vi.advanceTimersByTime(30_000));
    expect(result.current.problem).toBe("no_recent_response");
  });

  it("lets the earlier deadline wake first when the stale boundary precedes the challenge expiry", () => {
    vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
    const { result } = mount(connection({
      lastReceiverContactAt: new Date(Date.now() - 90_000).toISOString(),
      challengeExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));
    expect(result.current.testing).toBe(true);
    expect(result.current.problem).toBeUndefined();
    act(() => vi.advanceTimersByTime(30_000));
    expect(result.current.problem).toBeUndefined();
    act(() => vi.advanceTimersByTime(30_000));
    expect(result.current.problem).toBe("no_recent_response");
  });
});
