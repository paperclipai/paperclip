// @vitest-environment jsdom

import { MUSE_ASLEEP_LIMIT_MS, type MuseConnection } from "@paperclipai/shared";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MuseConnectionChecks } from "@/components/new-agent/ExternalAgentInviteContent";
import { useMuseConnectionState } from "./useMuseConnection";

const contactAt = new Date("2026-12-22T20:09:23Z");
const persistenceLag = 30_000;
const reproAge = 60_000 + persistenceLag;

function connectionAt(lastReceiverContactAt = contactAt.toISOString()): MuseConnection {
  return {
    enabled: true,
    publicOrigin: "https://paperclip.example",
    agentStatus: "idle",
    agentLifecycleState: "ready",
    canConfigureConnection: true,
    usage: null,
    cost: null,
    binding: {
      id: "binding", generation: 1, revision: 1,
      status: "ready", credentialState: "active", refreshExpiresAt: null,
      paired: true, receiverDetected: true, backgroundReplyVerified: true,
      pairingExpiresAt: null, challengeExpiresAt: null,
      lastReceiverContactAt, lastWorkerActivityAt: null, lastVerifiedReplyAt: null,
      receiverContactTrust: "public_untrusted", contactPersistenceLagMs: persistenceLag, clientVersion: "10",
      qualification: null, liveAssignments: 0, uncertainOperations: 0, pendingInputs: 0,
      cleanup: { pending: false, detectorRemoved: false, workerQuiescenceReported: false, expiresAt: null },
      stop: { status: "none", nativeEffectsUnknown: false, boundary: null, bindingRevision: null },
    },
  };
}

function ConnectionChecks({ connection, offline }: { connection: MuseConnection; offline?: boolean }) {
  return <MuseConnectionChecks state={useMuseConnectionState(connection, { offline })} />;
}

describe("Muse receiver freshness", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(contactAt);
    host = document.createElement("div");
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    vi.useRealTimers();
  });

  const status = () => host.querySelector('[role="status"]')?.textContent;

  it("shows Muse asleep after missed checks, warns after the wake window, then clears with fresh contact", () => {
    flushSync(() => root.render(<ConnectionChecks connection={connectionAt()} />));
    flushSync(() => vi.advanceTimersByTime(reproAge));
    expect(status()).toContain("Muse is connected");

    flushSync(() => vi.advanceTimersByTime(1));
    expect(status()).toContain("Muse is probably asleep");
    expect(status()).not.toContain("detector hasn’t checked in");
    flushSync(() => vi.advanceTimersByTime(MUSE_ASLEEP_LIMIT_MS - reproAge));
    expect(status()).toContain("Muse’s background detector hasn’t checked in recently");
    expect(status()).not.toContain("probably asleep");
    expect(status()).toContain("check that the Paperclip detector is enabled");
    expect(host.textContent).toContain("Paired with Paperclip: complete");
    expect(host.textContent).toContain("Background reply verified: complete");
    expect(host.textContent).not.toContain("Muse is connected");

    flushSync(() => root.render(<ConnectionChecks connection={connectionAt(new Date().toISOString())} />));
    expect(status()).toContain("Muse is connected");
    expect(host.textContent).not.toMatch(/detector hasn’t checked in|probably asleep/);
    flushSync(() => vi.advanceTimersByTime(reproAge + 1));
    expect(status()).toContain("Muse is probably asleep");
  });

  it("uses the newest contact deadline when the persisted timestamp changes before the warning", () => {
    flushSync(() => root.render(<ConnectionChecks connection={connectionAt()} />));
    flushSync(() => vi.advanceTimersByTime(persistenceLag));
    flushSync(() => root.render(<ConnectionChecks connection={connectionAt(new Date().toISOString())} />));

    flushSync(() => vi.advanceTimersByTime(reproAge - persistenceLag + 1));
    expect(status()).toContain("Muse is connected");
    flushSync(() => vi.advanceTimersByTime(persistenceLag));
    expect(status()).toContain("Muse is probably asleep");
  });

  it("retains the refresh guidance when connection updates are paused", () => {
    vi.setSystemTime(new Date(contactAt.getTime() + reproAge + 1));
    flushSync(() => root.render(<ConnectionChecks connection={connectionAt()} offline />));
    expect(status()).toContain("Connection updates paused");
    expect(host.textContent).not.toMatch(/detector hasn’t checked in|probably asleep/);
  });

  it("still expires a background test while tracking receiver freshness", () => {
    const connection = connectionAt();
    connection.binding!.challengeExpiresAt = new Date(contactAt.getTime() + 20_000).toISOString();
    flushSync(() => root.render(<ConnectionChecks connection={connection} />));
    expect(status()).toContain("Waiting for Muse to reply");

    flushSync(() => vi.advanceTimersByTime(20_000));
    expect(status()).toContain("No recent response");
    flushSync(() => vi.advanceTimersByTime(reproAge - 20_000 + 1));
    expect(status()).toContain("No recent response");
    expect(status()).toContain("Muse is probably asleep");
  });
});
