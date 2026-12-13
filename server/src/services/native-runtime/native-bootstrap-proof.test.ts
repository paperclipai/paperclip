import { describe, expect, it } from "vitest";
import {
  attemptLaunchesFreshBootstrap,
  runnerdStateHasNoProviderTurn,
  runnerdStateHasNoTurnCommand,
  runnerdStateIsIncompleteBootstrap,
  runnerdStateIsOpenedSessionBeforeTurn,
  runnerdStateIsUnconnectedAuthority,
  runnerdStateIsUnconnectedBootstrap,
} from "./native-bootstrap-proof.js";

describe("attemptLaunchesFreshBootstrap", () => {
  it("accepts a first attempt", () => {
    expect(attemptLaunchesFreshBootstrap(undefined)).toBe(true);
    expect(attemptLaunchesFreshBootstrap(null)).toBe(true);
  });

  // The restart stops and quarantines the unfinished bootstrap, then launches a
  // new one on the same run. A transient endpoint failure of that new bootstrap
  // is as retryable as one on a first attempt.
  it("accepts a same-run restart of an incomplete bootstrap", () => {
    expect(attemptLaunchesFreshBootstrap({ kind: "bootstrap_incomplete" })).toBe(true);
  });

  it.each(["reattach_existing_runner", "reattach_remote_runner", "resume_dead_runner"])(
    "refuses a %s recovery, which continues an existing Runner or provider session",
    kind => { expect(attemptLaunchesFreshBootstrap({ kind })).toBe(false); },
  );
});

describe("compacted command journal fail-closed proofs", () => {
  it("refuses bootstrap and no-provider-turn proofs when command history has been compacted", () => {
    const compactedState = {
      schema: "paperclip.runner.durable.control-plane-state.v2",
      compactedThroughControllerSeq: 12,
      connectionCount: 0,
      ackedSourceSeq: 0,
      committedEvents: [],
      commands: [
        { type: "run.prepare", status: "completed" },
        { type: "session.open", status: "completed", result: { result: { status: "started", processId: 4242 } } },
      ],
    };
    expect(runnerdStateIsUnconnectedBootstrap({ ...compactedState, commands: [{ type: "run.prepare", status: "pending" }] })).toBe(false);
    expect(runnerdStateIsIncompleteBootstrap(compactedState)).toBe(false);
    expect(runnerdStateHasNoProviderTurn(compactedState)).toBe(false);
    expect(
      runnerdStateIsOpenedSessionBeforeTurn(
        compactedState,
        { outbox: [], processedCommands: {} },
        { localProcesses: true, processGone: () => true },
      ),
    ).toBe(false);
    expect(runnerdStateHasNoTurnCommand(compactedState)).toBe(false);
  });
});

describe("runnerdStateHasNoTurnCommand", () => {
  const baseState = {
    schema: "paperclip.runner.durable.control-plane-state.v2",
    connectionCount: 1,
    ackedSourceSeq: 2,
  };

  it("accepts pre-turn run.attach and session setup commands without turn work", () => {
    const state = {
      ...baseState,
      commands: [
        { type: "run.attach", status: "failed" },
        { type: "runner.suspend", status: "pending" },
      ],
      committedEvents: [
        { sourceSeq: 1, eventType: "session.resumed" },
        { sourceSeq: 2, eventType: "run.attached" },
      ],
    };
    expect(runnerdStateHasNoTurnCommand(state)).toBe(true);
    expect(runnerdStateHasNoProviderTurn(state)).toBe(false);
  });

  it("rejects states once a turn command or turn event exists", () => {
    expect(runnerdStateHasNoTurnCommand({
      ...baseState,
      ackedSourceSeq: 1,
      commands: [{ type: "run.attach", status: "completed" }, { type: "turn.start", status: "pending" }],
      committedEvents: [{ sourceSeq: 1, eventType: "run.attached" }],
    })).toBe(false);
    expect(runnerdStateHasNoTurnCommand({
      ...baseState,
      ackedSourceSeq: 2,
      commands: [{ type: "run.attach", status: "completed" }],
      committedEvents: [
        { sourceSeq: 1, eventType: "run.attached" },
        { sourceSeq: 2, eventType: "turn.accepted" },
      ],
    })).toBe(false);
    expect(runnerdStateHasNoTurnCommand({
      ...baseState,
      ackedSourceSeq: 1,
      bootstrapHistory: { adopted: true },
      commands: [{ type: "run.attach", status: "failed" }],
      committedEvents: [{ sourceSeq: 1, eventType: "session.resumed" }],
    })).toBe(false);
  });
});

describe("runnerdStateIsUnconnectedAuthority", () => {
  const expected = {
    runId: "run-1",
    normalizedSessionId: "session-1",
    runnerInstanceId: "runner-1",
    environmentLeaseId: "lease-1",
    turnId: "turn-1",
    itemId: "item-1",
  };
  const validState = () => ({
    schema: "paperclip.runner.durable.control-plane-state.v2",
    identity: { ...expected },
    bootstrapHistory: { adopted: false, credentialsIssued: 0 },
    connectionCount: 0,
    ackedSourceSeq: 0,
    committedEvents: [],
    leases: {},
    tickets: { ticket_1: { usedAt: null } },
    commands: [{ type: "run.attach", status: "pending" }],
  });

  it("accepts a fresh unconnected rotated authority matching all canonical identity fields", () => {
    expect(runnerdStateIsUnconnectedAuthority(validState(), expected)).toBe(true);
  });

  it.each(["runId", "normalizedSessionId", "runnerInstanceId", "environmentLeaseId", "turnId", "itemId"] as const)(
    "rejects mismatched %s",
    (field) => {
      const state = validState();
      (state.identity as Record<string, unknown>)[field] = "other";
      expect(runnerdStateIsUnconnectedAuthority(state, expected)).toBe(false);
    },
  );

  it("rejects adopted journals, connected states, leases, used tickets, events, or turn commands", () => {
    expect(runnerdStateIsUnconnectedAuthority({ ...validState(), bootstrapHistory: { adopted: true } }, expected)).toBe(false);
    expect(runnerdStateIsUnconnectedAuthority({ ...validState(), connectionCount: 1 }, expected)).toBe(false);
    expect(runnerdStateIsUnconnectedAuthority({ ...validState(), leases: { lease_1: {} } }, expected)).toBe(false);
    expect(runnerdStateIsUnconnectedAuthority({ ...validState(), tickets: { ticket_1: { usedAt: "2026-12-13T00:00:00Z" } } }, expected)).toBe(false);
    expect(runnerdStateIsUnconnectedAuthority({ ...validState(), ackedSourceSeq: 1, committedEvents: [{ sourceSeq: 1, eventType: "run.attached" }] }, expected)).toBe(false);
    expect(runnerdStateIsUnconnectedAuthority({ ...validState(), commands: [{ type: "turn.start", status: "pending" }] }, expected)).toBe(false);
  });
});
