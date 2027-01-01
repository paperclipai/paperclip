import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACPX_STALLED_TOOL_ERROR_CODE,
  DEFAULT_ACPX_STALLED_TOOL_MARGIN_MS,
  DEFAULT_ACPX_STALLED_TOOL_TIMEOUT_MS,
  applyAcpxStalledToolTerminal,
  createAcpxStalledToolWatchdog,
  resolveAcpxStalledToolTimeoutMs,
  type AcpxStalledToolTrip,
} from "./stalled-tool-watchdog.js";

describe("resolveAcpxStalledToolTimeoutMs", () => {
  it("defaults to 30 minutes and keeps a margin above configured tool bounds", () => {
    expect(resolveAcpxStalledToolTimeoutMs({})).toBe(DEFAULT_ACPX_STALLED_TOOL_TIMEOUT_MS);
    expect(resolveAcpxStalledToolTimeoutMs({ MCP_TOOL_TIMEOUT: "600000" })).toBe(DEFAULT_ACPX_STALLED_TOOL_TIMEOUT_MS);
    expect(resolveAcpxStalledToolTimeoutMs({ MCP_TOOL_TIMEOUT: "3600000" })).toBe(3_600_000 + DEFAULT_ACPX_STALLED_TOOL_MARGIN_MS);
    expect(resolveAcpxStalledToolTimeoutMs({ BASH_MAX_TIMEOUT_MS: "7200000", MCP_TOOL_TIMEOUT: "bad" }))
      .toBe(7_200_000 + DEFAULT_ACPX_STALLED_TOOL_MARGIN_MS);
  });
});

describe("createAcpxStalledToolWatchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("trips when a backgrounded tool call stays pending and the turn goes silent", () => {
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 60_000,
      onStall: (trip) => trips.push(trip),
    });

    // Backgrounded shell command: tool starts, model emits waiting text + usage, then silence.
    watchdog.observe({ type: "tool_call", toolCallId: "call_1", kind: "execute", status: "in_progress" });
    vi.advanceTimersByTime(11_000);
    watchdog.observe({ type: "text_delta", text: "Waiting for gh pr create to finish." });
    vi.advanceTimersByTime(2_000);
    watchdog.observe({ type: "status", tag: "usage_update", text: "usage" });

    // Just before 60s of silence after the last activity: not tripped yet.
    vi.advanceTimersByTime(59_999);
    expect(trips).toEqual([]);
    expect(watchdog.tripped).toBeNull();

    // At 60s of silence while call_1 is still pending: trips once.
    vi.advanceTimersByTime(1);
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      code: ACPX_STALLED_TOOL_ERROR_CODE,
      toolKind: "execute",
    });
    expect(trips[0]!.silentMs).toBeGreaterThanOrEqual(60_000);
    expect(trips[0]!.message).toContain("execute");
    expect(watchdog.tripped).toEqual(trips[0]);

    // Does not double-trip if more time passes.
    vi.advanceTimersByTime(120_000);
    expect(trips).toHaveLength(1);
    watchdog.dispose();
  });

  it("does not trip when the pending tool settles before the deadline", () => {
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 60_000,
      onStall: (trip) => trips.push(trip),
    });

    watchdog.observe({ type: "tool_call", toolCallId: "call_1", kind: "execute", status: "in_progress" });
    vi.advanceTimersByTime(30_000);
    watchdog.observe({ type: "tool_call", toolCallId: "call_1", kind: "execute", status: "completed" });
    vi.advanceTimersByTime(300_000);

    expect(trips).toEqual([]);
    expect(watchdog.tripped).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    watchdog.dispose();
  });

  it("does not trip while waiting on a user permission or elicitation gate", () => {
    let waitingForUser = true;
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 60_000,
      isWaitingForUser: () => waitingForUser,
      onStall: (trip) => trips.push(trip),
    });

    watchdog.observe({ type: "tool_call", toolCallId: "call_perm", kind: "execute", status: "pending" });
    vi.advanceTimersByTime(180_000);
    expect(trips).toEqual([]);

    // Once the user answers, the silence window starts fresh.
    waitingForUser = false;
    watchdog.observeProgress();
    vi.advanceTimersByTime(59_999);
    expect(trips).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(trips).toHaveLength(1);
    expect(trips[0]!.code).toBe(ACPX_STALLED_TOOL_ERROR_CODE);
    watchdog.dispose();
  });

  it("does not arm any timer when no tool call is pending or when disabled", () => {
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 60_000,
      onStall: (trip) => trips.push(trip),
    });

    watchdog.observe({ type: "text_delta", text: "Thinking..." });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120_000);
    expect(trips).toEqual([]);

    const disabled = createAcpxStalledToolWatchdog({
      timeoutMs: 0,
      onStall: (trip) => trips.push(trip),
    });
    disabled.observe({ type: "tool_call", toolCallId: "call_1", kind: "execute", status: "in_progress" });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120_000);
    expect(trips).toEqual([]);

    watchdog.dispose();
    disabled.dispose();
  });

  it("rewrites the terminal result to a non-retryable failed outcome when tripped", () => {
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 10_000,
      onStall: () => {},
    });

    const normal = { status: "completed", stopReason: "end_turn" };
    expect(applyAcpxStalledToolTerminal(normal, watchdog)).toBe(normal);

    watchdog.observe({ type: "tool_call", toolCallId: "call_1", kind: "execute", status: "in_progress" });
    vi.advanceTimersByTime(10_000);

    expect(applyAcpxStalledToolTerminal({ status: "cancelled", stopReason: "cancelled_after_runtime_close" }, watchdog))
      .toEqual({
        status: "failed",
        error: {
          code: ACPX_STALLED_TOOL_ERROR_CODE,
          message: watchdog.tripped!.message,
          retryable: false,
        },
      });
    watchdog.dispose();
  });

  it("ignores synthetic paperclipGrokSubagent lifecycle notifications so completed spawn_subagent calls stay closed", () => {
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 10_000,
      onStall: (trip) => trips.push(trip),
    });

    watchdog.observe({ type: "tool_call", toolCallId: "spawn_1", kind: "other" });
    expect(vi.getTimerCount()).toBe(1);
    watchdog.observe({ type: "tool_call", toolCallId: "spawn_1", kind: "other", status: "completed" });
    expect(vi.getTimerCount()).toBe(0);

    // Subagent lifecycle notifications arrive after spawn_subagent completes and carry no top-level status.
    for (const eventName of ["spawned", "progress", "finished"] as const) {
      watchdog.observe({
        type: "tool_call",
        toolCallId: "spawn_1",
        kind: "other",
        _meta: {
          paperclipGrokSubagent: {
            parentToolCallId: "spawn_1",
            childSessionId: "child_1",
            event: eventName,
            ...(eventName === "finished" ? { status: "completed" } : {}),
          },
        },
      });
    }

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(trips).toEqual([]);
    watchdog.dispose();
  });

  it("clears orphaned pending child session tools when synthetic paperclipGrokSubagent finished arrives", () => {
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 10_000,
      onStall: (trip) => trips.push(trip),
    });

    watchdog.observe({
      type: "tool_call",
      toolCallId: "child_tool_1",
      kind: "other",
      status: "in_progress",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "spawn_1",
          childSessionId: "child_1",
        },
      },
    });
    expect(vi.getTimerCount()).toBe(1);

    watchdog.observe({
      type: "tool_call",
      toolCallId: "spawn_1",
      kind: "other",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "spawn_1",
          childSessionId: "child_1",
          event: "finished",
          status: "completed",
        },
      },
    });

    // A trailing status-less update for the evicted child tool must not reopen it.
    watchdog.observe({
      type: "tool_call",
      toolCallId: "child_tool_1",
      kind: "other",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "spawn_1",
          childSessionId: "child_1",
        },
      },
    });

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(trips).toEqual([]);
    watchdog.dispose();
  });

  it("ignores trailing status-less updates for an already completed tool call", () => {
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 10_000,
      onStall: (trip) => trips.push(trip),
    });

    watchdog.observe({ type: "tool_call", toolCallId: "other_1", kind: "other", status: "in_progress" });
    watchdog.observe({ type: "tool_call", toolCallId: "other_1", kind: "other", status: "completed" });
    watchdog.observe({ type: "tool_call", toolCallId: "other_1", kind: "other" });

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(trips).toEqual([]);
    watchdog.dispose();
  });
});
