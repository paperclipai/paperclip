import { describe, expect, it } from "vitest";
import {
  attemptLaunchesFreshBootstrap,
  runnerdStateHasNoProviderTurn,
  runnerdStateHasNoTurnCommand,
  runnerdStateIsIncompleteBootstrap,
  runnerdStateIsOpenedSessionBeforeTurn,
  runnerdStateIsUnconnectedAuthority,
  runnerdStateIsUnconnectedBootstrap,
  runnerJournalProvesNoProviderTurn,
  unconnectedAuthorityRefusals,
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

  it("names every refusal from a closed vocabulary", () => {
    expect(unconnectedAuthorityRefusals(validState(), expected)).toEqual([]);
    expect(unconnectedAuthorityRefusals({ ...validState(), identity: { ...expected, turnId: "other", itemId: "other" },
      connectionCount: 1, leases: { lease_1: {} }, tickets: { ticket_1: { usedAt: "2026-12-13T00:00:00Z" } } }, expected))
      .toEqual(["identity_mismatch:turnId", "identity_mismatch:itemId", "connected", "leases", "ticket_used"]);
    expect(unconnectedAuthorityRefusals({ ...validState(), ackedSourceSeq: 1,
      committedEvents: [{ sourceSeq: 1, eventType: "run.attached" }] }, expected)).toEqual(["acked_events", "committed_events"]);
    expect(unconnectedAuthorityRefusals({ ...validState(), commands: [{ type: "turn.start", status: "pending" }] }, expected))
      .toEqual(["turn_command"]);
    expect(unconnectedAuthorityRefusals({ ...validState(), bootstrapHistory: { adopted: true } }, expected)).toEqual(["adopted"]);
    expect(unconnectedAuthorityRefusals({ ...validState(), compactedThroughControllerSeq: 3 }, expected)).toEqual(["compacted"]);
    expect(unconnectedAuthorityRefusals({ ...validState(), ackedSourceSeq: 0,
      committedEvents: [{ sourceSeq: 1, eventType: "turn.accepted" }] }, expected)).toEqual(["event_not_pre_turn"]);
  });
});

describe("pre-turn startup notifications and credentials in bootstrap proofs", () => {
  const baseOpenedState = (events: Array<{ sourceSeq: number; eventType: string; payload?: Record<string, unknown> }>, extraCommands: Array<{ type: string; status: string }> = []) => ({
    schema: "paperclip.runner.durable.control-plane-state.v2",
    connectionCount: 1,
    ackedSourceSeq: events.length,
    commands: [
      { type: "run.prepare", status: "completed" },
      { type: "session.open", status: "completed", result: { result: { status: "started", processId: 4242 } } },
      ...extraCommands,
    ],
    committedEvents: events.map((event) => ({
      sourceSeq: event.sourceSeq,
      eventType: event.eventType,
      envelope: { payload: { eventType: event.eventType, payload: event.payload ?? {} } },
    })),
  });

  it("allows benign pre-turn startup events before any turn command is issued", () => {
    const state = baseOpenedState([
      { sourceSeq: 1, eventType: "session.started" },
      { sourceSeq: 2, eventType: "session.capabilities.updated" },
      { sourceSeq: 3, eventType: "session.goal.snapshot" },
      { sourceSeq: 4, eventType: "provider.notice.recorded", payload: { category: "codex_rate_limits", scope: "account" } },
      { sourceSeq: 5, eventType: "auth.credentials.updated" },
      { sourceSeq: 6, eventType: "runner.diagnostic" },
    ], [
      { type: "session.goal.get", status: "completed" },
      { type: "runner.suspend", status: "pending" },
    ]);

    expect(runnerdStateHasNoProviderTurn(state)).toBe(true);
    expect(
      runnerdStateIsOpenedSessionBeforeTurn(
        state,
        {
          outbox: [],
          processedCommands: {
            prepare: { commandType: "run.prepare" },
            open: { commandType: "session.open", result: { status: "started", processId: 4242 } },
            goal: { commandType: "session.goal.get" },
          },
        },
        { localProcesses: true, processGone: () => true },
      ),
    ).toBe(true);
  });

  it.each([
    ["turn.started", { sourceSeq: 2, eventType: "turn.started" }],
    ["item.started", { sourceSeq: 2, eventType: "item.started" }],
    ["semantic_tool.input", { sourceSeq: 2, eventType: "semantic_tool.input" }],
    ["usage.reported", { sourceSeq: 2, eventType: "usage.reported" }],
    ["provider.notice.recorded with providerTurnId", { sourceSeq: 2, eventType: "provider.notice.recorded", payload: { providerTurnId: "turn-1" } }],
    ["provider.notice.recorded with scope=turn", {
      sourceSeq: 2,
      eventType: "provider.notice.recorded",
      payload: {
        schema: "paperclip.provider.notice.v1",
        noticeId: "notice-1",
        severity: "info",
        category: "acpx_provider_update",
        scope: "turn",
        recoverable: true,
        userActionable: false,
        summary: "Turn-scoped update",
      },
    }],
    ["provider.notice.recorded with provenance.turnId", {
      sourceSeq: 2,
      eventType: "provider.notice.recorded",
      payload: {
        schema: "paperclip.provider.notice.v1",
        noticeId: "notice-2",
        severity: "warning",
        category: "codex_rate_limits",
        scope: "session",
        recoverable: true,
        userActionable: false,
        summary: "Notice with turn provenance",
        provenance: {
          method: "notice",
          eventType: "provider.notice.recorded",
          sessionId: "session-1",
          turnId: "turn-1",
        },
      },
    }],
  ])("stays fail-closed when %s is present", (_label, event) => {
    const state = baseOpenedState([{ sourceSeq: 1, eventType: "session.started" }, event]);
    expect(runnerdStateHasNoProviderTurn(state)).toBe(false);
    expect(
      runnerdStateIsOpenedSessionBeforeTurn(
        state,
        {
          outbox: [],
          processedCommands: {
            prepare: { commandType: "run.prepare" },
            open: { commandType: "session.open", result: { status: "started", processId: 4242 } },
          },
        },
        { localProcesses: true, processGone: () => true },
      ),
    ).toBe(false);
  });
});

describe("runnerJournalProvesNoProviderTurn", () => {
  const baseJournal = (overrides: Record<string, unknown> = {}) => ({
    schema: "paperclip.runner.durable.state.v1",
    runnerInstanceId: "runner-1",
    environmentLeaseId: "lease-1",
    runId: "run-1",
    normalizedSessionId: "session-1",
    compactedCommandCount: 0,
    warmTransition: null,
    completedWarmTransition: null,
    pendingTerminalDelivery: null,
    pendingProviderCleanup: null,
    outbox: [
      { sourceSeq: 1, eventType: "session.started" },
      { sourceSeq: 2, eventType: "session.capabilities.updated" },
      { sourceSeq: 3, eventType: "provider.notice.recorded", payload: { category: "codex_rate_limits", scope: "account" } },
    ],
    processedCommands: {
      c1: { commandType: "run.prepare", status: "completed" },
      c2: { commandType: "session.open", status: "completed" },
      c3: { commandType: "session.goal.get", status: "completed" },
      c4: { commandType: "runner.suspend", status: "completed" },
      c5: { commandType: "session.snapshot", status: "completed" },
    },
    ...overrides,
  });

  it("accepts pre-turn bootstrap and maintenance state with safe outbox events", () => {
    expect(
      runnerJournalProvesNoProviderTurn(baseJournal(), { runId: "run-1", normalizedSessionId: "session-1" }),
    ).toBe(true);
  });

  it.each([
    ["wrong schema", { schema: "other" }],
    ["mismatched runId", { runId: "run-other" }],
    ["mismatched normalizedSessionId", { normalizedSessionId: "session-other" }],
    ["missing runnerInstanceId", { runnerInstanceId: "" }],
    ["missing environmentLeaseId", { environmentLeaseId: "" }],
    ["compactedCommandCount > 0", { compactedCommandCount: 1 }],
    ["warmTransition set", { warmTransition: { phase: "draining" } }],
    ["completedWarmTransition set", { completedWarmTransition: { phase: "done" } }],
    ["pendingTerminalDelivery set", { pendingTerminalDelivery: { eventId: "evt-1" } }],
    ["pendingProviderCleanup set", { pendingProviderCleanup: { reason: "interrupted" } }],
    ["turn.start command", { processedCommands: { c1: { commandType: "turn.start" } } }],
    ["turn.steer command", { processedCommands: { c1: { commandType: "turn.steer" } } }],
    ["session.checkpoint.restore command", { processedCommands: { c1: { commandType: "session.checkpoint.restore" } } }],
    ["turn.started outbox event", { outbox: [{ sourceSeq: 1, eventType: "turn.started" }] }],
    ["item.started outbox event", { outbox: [{ sourceSeq: 1, eventType: "item.started" }] }],
    ["semantic_tool.input outbox event", { outbox: [{ sourceSeq: 1, eventType: "semantic_tool.input" }] }],
    ["usage.reported outbox event", { outbox: [{ sourceSeq: 1, eventType: "usage.reported" }] }],
    ["turn-scoped provider notice in outbox", {
      outbox: [{ sourceSeq: 1, eventType: "provider.notice.recorded", payload: { scope: "turn" } }],
    }],
    ["providerTurnId provider notice in outbox", {
      outbox: [{ sourceSeq: 1, eventType: "provider.notice.recorded", payload: { providerTurnId: "t1" } }],
    }],
    ["provenance.turnId provider notice in outbox", {
      outbox: [{ sourceSeq: 1, eventType: "provider.notice.recorded", payload: { provenance: { turnId: "t1" } } }],
    }],
  ])("fails closed on %s", (_label, overrides) => {
    expect(
      runnerJournalProvesNoProviderTurn(baseJournal(overrides), { runId: "run-1", normalizedSessionId: "session-1" }),
    ).toBe(false);
  });
});
