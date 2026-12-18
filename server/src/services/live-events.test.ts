import { describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@paperclipai/shared";
import {
  hasLocalOutboundLiveEventListeners,
  ingestCompanyResyncSignal,
  ingestRemoteLiveEvent,
  publishGlobalLiveEvent,
  publishLiveEvent,
  subscribeAllCompanyLiveEvents,
  subscribeCompanyLiveEvents,
  subscribeCompanyResyncSignals,
  subscribeGlobalLiveEvents,
  subscribeLocalOutboundLiveEvents,
  type CompanyLiveResyncSignal,
} from "./live-events.js";

describe("live-events local vs remote routing and loop prevention", () => {
  it("routes local publishLiveEvent to company, all-company, and local-outbound listeners", () => {
    const companyEvents: LiveEvent[] = [];
    const allCompanyEvents: LiveEvent[] = [];
    const globalEvents: LiveEvent[] = [];
    const outboundEvents: LiveEvent[] = [];

    const unsubCompany = subscribeCompanyLiveEvents("company-a", (event) => companyEvents.push(event));
    const unsubAll = subscribeAllCompanyLiveEvents((event) => allCompanyEvents.push(event));
    const unsubGlobal = subscribeGlobalLiveEvents((event) => globalEvents.push(event));
    const unsubOutbound = subscribeLocalOutboundLiveEvents((event) => outboundEvents.push(event));

    try {
      expect(hasLocalOutboundLiveEventListeners()).toBe(true);
      const published = publishLiveEvent({
        companyId: "company-a",
        type: "activity.logged",
        payload: { action: "issue.updated", entityId: "issue-1" },
      });

      expect(companyEvents).toEqual([published]);
      expect(allCompanyEvents).toEqual([published]);
      expect(globalEvents).toEqual([]);
      expect(outboundEvents).toEqual([published]);
    } finally {
      unsubCompany();
      unsubAll();
      unsubGlobal();
      unsubOutbound();
    }

    expect(hasLocalOutboundLiveEventListeners()).toBe(false);
  });

  it("routes local publishGlobalLiveEvent to global and local-outbound listeners only", () => {
    const allCompanyEvents: LiveEvent[] = [];
    const globalEvents: LiveEvent[] = [];
    const outboundEvents: LiveEvent[] = [];

    const unsubAll = subscribeAllCompanyLiveEvents((event) => allCompanyEvents.push(event));
    const unsubGlobal = subscribeGlobalLiveEvents((event) => globalEvents.push(event));
    const unsubOutbound = subscribeLocalOutboundLiveEvents((event) => outboundEvents.push(event));

    try {
      const published = publishGlobalLiveEvent({
        type: "activity.logged",
        payload: { action: "plugin.updated" },
      });

      expect(published.companyId).toBe("*");
      expect(globalEvents).toEqual([published]);
      expect(outboundEvents).toEqual([published]);
      expect(allCompanyEvents).toEqual([]);
    } finally {
      unsubAll();
      unsubGlobal();
      unsubOutbound();
    }
  });

  it("ingests remote company events into local subscribers without triggering outbound listeners", () => {
    const companyEvents: LiveEvent[] = [];
    const allCompanyEvents: LiveEvent[] = [];
    const outboundListener = vi.fn();

    const unsubCompany = subscribeCompanyLiveEvents("company-remote", (event) => companyEvents.push(event));
    const unsubAll = subscribeAllCompanyLiveEvents((event) => allCompanyEvents.push(event));
    const unsubOutbound = subscribeLocalOutboundLiveEvents(outboundListener);

    try {
      const firstLocal = publishLiveEvent({
        companyId: "company-remote",
        type: "agent.status",
        payload: { agentId: "agent-1", status: "running" },
      });
      outboundListener.mockClear();

      const ingested = ingestRemoteLiveEvent({
        id: 1,
        companyId: "company-remote",
        type: "heartbeat.run.log",
        createdAt: "2026-10-24T12:00:00.000Z",
        payload: { runId: "run-9", seq: 1, chunk: "hello from worker" },
      });

      // Local event ID remains strictly monotonic even when the remote peer had a lower ID.
      expect(ingested.id).toBeGreaterThan(firstLocal.id);
      expect(ingested.createdAt).toBe("2026-10-24T12:00:00.000Z");
      expect(ingested.payload).toEqual({ runId: "run-9", seq: 1, chunk: "hello from worker" });
      expect(companyEvents.at(-1)).toEqual(ingested);
      expect(allCompanyEvents.at(-1)).toEqual(ingested);
      expect(outboundListener).not.toHaveBeenCalled();
    } finally {
      unsubCompany();
      unsubAll();
      unsubOutbound();
    }
  });

  it("ingests remote global events into global subscribers without triggering outbound or all-company listeners", () => {
    const globalEvents: LiveEvent[] = [];
    const allCompanyEvents: LiveEvent[] = [];
    const outboundListener = vi.fn();

    const unsubGlobal = subscribeGlobalLiveEvents((event) => globalEvents.push(event));
    const unsubAll = subscribeAllCompanyLiveEvents((event) => allCompanyEvents.push(event));
    const unsubOutbound = subscribeLocalOutboundLiveEvents(outboundListener);

    try {
      const ingested = ingestRemoteLiveEvent({
        id: 7,
        companyId: "*",
        type: "activity.logged",
        createdAt: "2026-10-24T12:01:00.000Z",
        payload: { scope: "global" },
      });

      expect(globalEvents).toEqual([ingested]);
      expect(allCompanyEvents).toEqual([]);
      expect(outboundListener).not.toHaveBeenCalled();
    } finally {
      unsubGlobal();
      unsubAll();
      unsubOutbound();
    }
  });

  it("fans out company-scoped and wildcard resync signals locally without outbound rebroadcast", () => {
    const resyncA: CompanyLiveResyncSignal[] = [];
    const resyncB: CompanyLiveResyncSignal[] = [];
    const resyncGlobal: CompanyLiveResyncSignal[] = [];
    const outboundListener = vi.fn();

    let unsubA: (() => void) | undefined;
    unsubA = subscribeCompanyResyncSignals("company-a", (signal) => {
      resyncA.push(signal);
      // Verify unsubscribing mid-dispatch (e.g., socket closing on resync) is safe.
      if (signal.reason === "peer_sequence_gap") {
        unsubA?.();
      }
    });
    const unsubB = subscribeCompanyResyncSignals("company-b", (signal) => resyncB.push(signal));
    const unsubGlobal = subscribeCompanyResyncSignals("*", (signal) => resyncGlobal.push(signal));
    const unsubOutbound = subscribeLocalOutboundLiveEvents(outboundListener);

    try {
      ingestCompanyResyncSignal({
        companyId: "company-a",
        reason: "oversized_peer_event",
        originBootId: "worker-1",
      });

      expect(resyncA).toHaveLength(1);
      expect(resyncA[0]).toMatchObject({
        companyId: "company-a",
        reason: "oversized_peer_event",
        originBootId: "worker-1",
      });
      expect(resyncB).toHaveLength(0);
      expect(resyncGlobal).toHaveLength(1);
      expect(outboundListener).not.toHaveBeenCalled();

      // Wildcard resync fans out to all active company subscribers.
      ingestCompanyResyncSignal({
        companyId: "*",
        reason: "peer_sequence_gap",
        originBootId: "worker-2",
      });

      expect(resyncA).toHaveLength(2);
      expect(resyncB).toHaveLength(1);
      expect(resyncB[0]).toMatchObject({
        companyId: "*",
        reason: "peer_sequence_gap",
        originBootId: "worker-2",
      });
      expect(resyncGlobal).toHaveLength(2);
      expect(outboundListener).not.toHaveBeenCalled();
    } finally {
      unsubA?.();
      unsubB();
      unsubGlobal();
      unsubOutbound();
    }
  });
});
