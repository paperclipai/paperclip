import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrpEvent } from "../../protocol/replay-contract.js";
import { OpenCodeServerDriver } from "./opencode-server-driver.js";
import {
  extractLatestTurnAssistantMessage,
  OpenCodeTurnLivenessTracker,
  parseOpenCodeSessionStatus,
  type OpenCodeTurnLivenessPolicy,
} from "./turn-liveness.js";

describe("OpenCodeTurnLivenessTracker", () => {
  it("reconciles missed idle status after grace or stream reconnect and ignores active tool work", () => {
    const tracker = new OpenCodeTurnLivenessTracker({
      reconcileIntervalMs: 1_000,
      idleReconcileGraceMs: 10_000,
      silentNoInflightStallMs: 30_000,
      silentBusyStallMs: 60_000,
      maxRetryDurationMs: 20_000,
      maxRetryAttempts: 3,
    });
    tracker.onTurnStarted("turn-1", 1_000);

    // Within grace period on a fresh turn, idle/null waits instead of prematurely closing,
    // and remainingIdleGraceMs reports the remaining window instead of zero.
    expect(tracker.remainingIdleGraceMs("turn-1", 5_000)).toBe(6_000);
    expect(
      tracker.evaluateReconcileStatus("turn-1", null, {
        nowMs: 5_000,
        hasPendingWork: false,
      }),
    ).toEqual({ action: "wait" });

    // Once grace elapses with no pending work, null/idle reconciles the missed terminal.
    expect(tracker.remainingIdleGraceMs("turn-1", 12_000)).toBe(0);
    expect(
      tracker.evaluateReconcileStatus("turn-1", { type: "idle" }, {
        nowMs: 12_000,
        hasPendingWork: false,
      }),
    ).toEqual({ action: "reconcile_idle" });

    // Pending tool/request work refreshes the progress baseline so long tools never stall.
    expect(
      tracker.evaluateReconcileStatus("turn-1", { type: "busy" }, {
        nowMs: 100_000,
        hasPendingWork: true,
        providerInflightResponses: 0,
      }),
    ).toEqual({ action: "wait" });
    expect(
      tracker.evaluateReconcileStatus("turn-1", { type: "busy" }, {
        nowMs: 120_000,
        hasPendingWork: false,
        providerInflightResponses: 0,
      }),
    ).toEqual({ action: "wait" });

    // After 30s silent with zero in-flight proxy requests, fail with opencode_turn_stalled.
    expect(
      tracker.evaluateReconcileStatus("turn-1", { type: "busy" }, {
        nowMs: 131_000,
        hasPendingWork: false,
        providerInflightResponses: 0,
      }),
    ).toMatchObject({
      action: "fail_stall",
      stall: { code: "opencode_turn_stalled", providerInflightResponses: 0 },
    });

    // When an LLM request IS in flight, the shorter no-inflight threshold does not trip;
    // the longer silentBusyStallMs threshold bounds it instead.
    tracker.onProgressEvent("turn-1", 135_000);
    expect(
      tracker.evaluateReconcileStatus("turn-1", { type: "busy" }, {
        nowMs: 170_000,
        hasPendingWork: false,
        providerInflightResponses: 1,
      }),
    ).toEqual({ action: "wait" });
    expect(
      tracker.evaluateReconcileStatus("turn-1", { type: "busy" }, {
        nowMs: 196_000,
        hasPendingWork: false,
        providerInflightResponses: 1,
      }),
    ).toMatchObject({
      action: "fail_stall",
      stall: { code: "opencode_turn_stalled", providerInflightResponses: 1 },
    });
  });

  it("tracks retry status without inflating attempt counts on polls and stalls when bounds are exceeded", () => {
    const tracker = new OpenCodeTurnLivenessTracker({
      maxRetryDurationMs: 20_000,
      maxRetryAttempts: 3,
    });
    tracker.onTurnStarted("turn-r", 0);

    const first = tracker.onRetryStatus("turn-r", { attempt: 1, message: "502 Bad Gateway", nowMs: 1_000 });
    expect(first).toEqual({ emitDiagnostic: true, attempt: 1, message: "502 Bad Gateway", stall: null });

    // Repeated polling of the same retry attempt does not inflate retryAttempts.
    expect(
      tracker.evaluateReconcileStatus("turn-r", { type: "retry", attempt: 1, message: "502 Bad Gateway" }, {
        nowMs: 5_000,
        hasPendingWork: false,
      }),
    ).toEqual({ action: "wait" });

    // Once retry duration hits maxRetryDurationMs, poll trips opencode_retry_stalled.
    expect(
      tracker.evaluateReconcileStatus("turn-r", { type: "retry", attempt: 1, message: "502 Bad Gateway" }, {
        nowMs: 22_000,
        hasPendingWork: false,
      }),
    ).toMatchObject({
      action: "fail_stall",
      stall: { code: "opencode_retry_stalled", retryAttempts: 1 },
    });

    // Real progress clears the retry streak cleanly.
    tracker.onProgressEvent("turn-r", 23_000);
    const fresh = tracker.onRetryStatus("turn-r", { attempt: 1, message: "429 rate limited", nowMs: 25_000 });
    expect(fresh?.emitDiagnostic).toBe(true);
    expect(fresh?.stall).toBeNull();

    // Reaching maxRetryAttempts on live SSE events trips opencode_retry_stalled immediately.
    expect(tracker.onRetryStatus("turn-r", { attempt: 2, message: "429 rate limited", nowMs: 26_000 })?.stall).toBeNull();
    expect(tracker.onRetryStatus("turn-r", { attempt: 3, message: "429 rate limited", nowMs: 27_000 })).toMatchObject({
      emitDiagnostic: false,
      attempt: 3,
      stall: { code: "opencode_retry_stalled", retryAttempts: 3 },
    });
  });

  it("parses session statuses and extracts only current-turn assistant messages", () => {
    expect(parseOpenCodeSessionStatus({ type: "busy" })).toEqual({ type: "busy" });
    expect(parseOpenCodeSessionStatus({ type: "idle" })).toEqual({ type: "idle" });
    expect(parseOpenCodeSessionStatus({ type: "retry", attempt: 2, message: "upstream 503", next: 123 })).toEqual({
      type: "retry",
      attempt: 2,
      message: "upstream 503",
      next: 123,
    });
    expect(parseOpenCodeSessionStatus(null)).toBeNull();

    const prior = new Set(["msg-old"]);
    expect(
      extractLatestTurnAssistantMessage(
        [{ info: { id: "msg-old", role: "assistant", error: { name: "APIError" } }, parts: [] }],
        prior,
      ),
    ).toBeNull();

    // Never cross backward past the current turn's user prompt into an earlier turn's reply,
    // even when priorTurnMessageIds is empty (for example after session recovery).
    expect(
      extractLatestTurnAssistantMessage(
        [
          {
            info: { id: "msg-prev-turn", role: "assistant", finish: "stop", time: { completed: 2 } },
            parts: [{ id: "p-prev", messageID: "msg-prev-turn", type: "text", text: "Previous turn answer" }],
          },
          { info: { id: "msg-user-2", role: "user" }, parts: [] },
        ],
        new Set(),
      ),
    ).toBeNull();

    expect(
      extractLatestTurnAssistantMessage(
        [
          { info: { id: "msg-old", role: "assistant" }, parts: [] },
          { info: { id: "msg-user-2", role: "user" }, parts: [] },
          {
            info: { id: "msg-new", role: "assistant", finish: "stop", time: { completed: 2 } },
            parts: [{ id: "p1", messageID: "msg-new", type: "text", text: "Recovered answer", time: { start: 1, end: 2 } }],
          },
        ],
        prior,
      ),
    ).toEqual({
      info: { id: "msg-new", role: "assistant", finish: "stop", time: { completed: 2 } },
      parts: [{ id: "p1", messageID: "msg-new", type: "text", text: "Recovered answer", time: { start: 1, end: 2 } }],
      error: null,
    });
  });
});

describe("OpenCodeServerDriver turn liveness reconciliation and stall recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function createHarness(options: {
    sessionStatus: () => unknown;
    messages?: () => unknown;
    onPrompt?: (sessionID: string, emit: (value: unknown) => void) => void;
    livenessPolicy?: Partial<OpenCodeTurnLivenessPolicy>;
  }) {
    const root = await mkdtemp(join(tmpdir(), "opencode-liveness-"));
    const command = join(root, "fake-opencode.mjs");
    await copyFile(resolve("test/fixtures/fake-opencode-server.mjs"), command);
    await chmod(command, 0o755);
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let streamOpened!: () => void;
    const opened = new Promise<void>((resolveOpened) => {
      streamOpened = resolveOpened;
    });
    const emit = (value: unknown) => stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
    const aborts: string[] = [];
    const statusPolls: number[] = [];
    let currentNowMs = 1_000_000;
    const driver = new OpenCodeServerDriver({
      model: "openrouter/controlled-model",
      runtimeDirectory: join(root, "runtime"),
      command,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "controlled-fixture-key" },
      now: () => new Date(currentNowMs),
      livenessPolicy: options.livenessPolicy ?? {
        reconcileIntervalMs: 500,
        resumeReconcileDelayMs: 250,
        idleReconcileGraceMs: 1_000,
        maxRetryDurationMs: 2_000,
        maxRetryAttempts: 3,
        silentNoInflightStallMs: 1_500,
        silentBusyStallMs: 3_000,
      },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/event") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller;
                streamOpened();
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        if (url.pathname === "/session/status") {
          statusPolls.push(currentNowMs);
          return Response.json(options.sessionStatus());
        }
        const sessionID = decodeURIComponent(url.pathname.split("/")[2] ?? "");
        if (url.pathname.endsWith("/prompt_async")) {
          options.onPrompt?.(sessionID, emit);
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith("/message")) {
          return Response.json(options.messages ? options.messages() : []);
        }
        if (url.pathname.endsWith("/abort")) {
          aborts.push(sessionID);
          return Response.json(true);
        }
        return fetch(input, init);
      },
    });
    const session = await driver.openSession({
      runId: "liveness-run",
      normalizedSessionId: "liveness-session",
      workingDirectory: root,
    });
    await opened;
    const observed: PrpEvent[] = [];
    const collecting = (async () => {
      for await (const event of session.events()) observed.push(event);
    })();
    return {
      root,
      session,
      emit,
      aborts,
      statusPolls,
      observed,
      advanceClock: (ms: number) => {
        currentNowMs += ms;
      },
      async cleanup() {
        await session.close({ reason: "test" });
        await collecting;
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  it("reconciles a missed session.idle by replaying the final assistant message and completing the turn", async () => {
    let statusMap: Record<string, unknown> = {};
    const h = await createHarness({
      sessionStatus: () => statusMap,
      messages: () => [
        {
          info: { id: "msg-missed-1", role: "assistant", finish: "stop", time: { completed: 2 } },
          parts: [
            {
              id: "part-missed-1",
              messageID: "msg-missed-1",
              type: "text",
              text: "Finished the requested change cleanly.",
              time: { start: 1, end: 2 },
            },
          ],
        },
      ],
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const turn = await h.session.startTurn({ message: { role: "user", text: "Complete the task." } });
      // OpenCode finished silently and omitted the session from /session/status.
      statusMap = {};
      h.advanceClock(1_200);
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(() =>
        expect(h.observed.some((event) => event.eventType === "turn.completed" && event.turnId === turn.turnId)).toBe(true),
      );
      expect(
        h.observed.some(
          (event) =>
            event.eventType === "item.completed" &&
            event.payload.kind === "agentMessage" &&
            String(event.payload.text ?? "").includes("Finished the requested change cleanly."),
        ),
      ).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("reconciles a missed session.error from stored assistant message error instead of silently completing", async () => {
    const h = await createHarness({
      sessionStatus: () => ({}),
      messages: () => [
        {
          info: {
            id: "msg-err-1",
            role: "assistant",
            error: {
              name: "APIError",
              data: { statusCode: 503, message: "Upstream model overloaded", isRetryable: true },
            },
          },
          parts: [],
        },
      ],
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const turn = await h.session.startTurn({ message: { role: "user", text: "Complete the task." } });
      h.advanceClock(1_200);
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(() =>
        expect(h.observed.some((event) => event.eventType === "turn.failed" && event.turnId === turn.turnId)).toBe(true),
      );
      const failed = h.observed.find((event) => event.eventType === "turn.failed" && event.turnId === turn.turnId);
      expect(failed?.payload.error).toMatchObject({
        name: "APIError",
        providerFailure: { category: "overloaded" },
      });
    } finally {
      await h.cleanup();
    }
  });

  it("fails and aborts a turn stuck in OpenCode session.status retry loops so automatic retry can recover it", async () => {
    const h = await createHarness({
      sessionStatus: () => ({ [h.session.ids().providerSessionId!]: { type: "busy" } }),
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const turn = await h.session.startTurn({ message: { role: "user", text: "Run task." } });
      const sessionID = h.session.ids().providerSessionId!;

      const retryMarker = "provider-retry-marker-9482";
      h.emit({ type: "session.status", properties: { sessionID, status: { type: "retry", attempt: 1, message: `502 upstream ${retryMarker}` } } });
      h.advanceClock(500);
      h.emit({ type: "session.status", properties: { sessionID, status: { type: "retry", attempt: 2, message: `502 upstream ${retryMarker}` } } });
      h.advanceClock(500);
      h.emit({ type: "session.status", properties: { sessionID, status: { type: "retry", attempt: 3, message: `502 upstream ${retryMarker}` } } });

      await vi.waitFor(() =>
        expect(h.observed.some((event) => event.eventType === "turn.failed" && event.turnId === turn.turnId)).toBe(true),
      );
      const retryingDiag = h.observed.find((event) => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_session_retrying");
      const stalledDiag = h.observed.find((event) => event.eventType === "harness.diagnostic" && event.payload.code === "opencode_retry_stalled");
      expect(String(retryingDiag?.payload.message ?? "")).toContain(retryMarker);
      expect(String(stalledDiag?.payload.lastRetryMessage ?? "")).toContain(retryMarker);
      const failed = h.observed.find((event) => event.eventType === "turn.failed" && event.turnId === turn.turnId);
      expect(failed?.payload).toMatchObject({
        status: "failed",
        providerTerminalObserved: false,
        error: { code: "opencode_retry_stalled" },
      });
      // Untrusted provider retry text must stay in display-only diagnostics and
      // never leak into turn.failed.error.message (which becomes run.error / Sentry).
      expect(String((failed?.payload.error as { message?: string } | undefined)?.message ?? "")).not.toContain(retryMarker);
      await vi.waitFor(() => expect(h.aborts).toEqual([sessionID]));
    } finally {
      await h.cleanup();
    }
  });

  it("fails a silently stalled busy turn with opencode_turn_stalled, but never stalls while a native tool is running", async () => {
    let providerSessionId = "";
    const h = await createHarness({
      sessionStatus: () => ({ [providerSessionId]: { type: "busy" } }),
      onPrompt: (sessionID, emit) => {
        providerSessionId = sessionID;
        queueMicrotask(() => {
          emit({ type: "message.updated", properties: { info: { id: "tool-msg", sessionID, role: "assistant" } } });
          emit({
            type: "message.part.updated",
            properties: {
              part: {
                id: "bash-tool-1",
                messageID: "tool-msg",
                sessionID,
                type: "tool",
                tool: "bash",
                callID: "call-1",
                state: { status: "running", input: { command: "long-running-build" } },
              },
            },
          });
        });
      },
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const turn = await h.session.startTurn({ message: { role: "user", text: "Build project." } });
      await vi.advanceTimersByTimeAsync(0);

      // While the native bash tool is still running and OpenCode reports busy, long silence must NOT stall the turn.
      h.advanceClock(5_000);
      await vi.advanceTimersByTimeAsync(500);
      expect(h.observed.some((event) => event.eventType === "turn.failed")).toBe(false);

      // Once the bash tool completes and OpenCode goes completely silent with zero in-flight proxy traffic,
      // the watchdog aborts and emits turn.failed (opencode_turn_stalled) so Paperclip retries automatically.
      h.emit({
        type: "message.part.updated",
        properties: {
          part: {
            id: "bash-tool-1",
            messageID: "tool-msg",
            sessionID: providerSessionId,
            type: "tool",
            tool: "bash",
            callID: "call-1",
            state: { status: "completed", input: { command: "long-running-build" }, output: "ok", time: { start: 1, end: 2 } },
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      h.advanceClock(2_000);
      await vi.advanceTimersByTimeAsync(500);

      await vi.waitFor(() =>
        expect(h.observed.some((event) => event.eventType === "turn.failed" && event.turnId === turn.turnId)).toBe(true),
      );
      const failed = h.observed.find((event) => event.eventType === "turn.failed" && event.turnId === turn.turnId);
      expect(failed?.payload).toMatchObject({
        status: "failed",
        providerTerminalObserved: false,
        error: { code: "opencode_turn_stalled" },
      });
      await vi.waitFor(() => expect(h.aborts).toEqual([providerSessionId]));
    } finally {
      await h.cleanup();
    }
  });

  it("does not prematurely settle a freshly started turn on an early SSE reconnect, but reconciles once grace elapses", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-liveness-reconnect-"));
    const command = join(root, "fake-opencode.mjs");
    await copyFile(resolve("test/fixtures/fake-opencode-server.mjs"), command);
    await chmod(command, 0o755);
    let eventConnections = 0;
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let firstOpened!: () => void;
    let secondOpened!: () => void;
    const firstStreamOpened = new Promise<void>((resolveOpened) => {
      firstOpened = resolveOpened;
    });
    const secondStreamOpened = new Promise<void>((resolveOpened) => {
      secondOpened = resolveOpened;
    });
    let currentNowMs = 2_000_000;
    const driver = new OpenCodeServerDriver({
      model: "openrouter/controlled-model",
      runtimeDirectory: join(root, "runtime"),
      command,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "controlled-fixture-key" },
      now: () => new Date(currentNowMs),
      livenessPolicy: {
        reconcileIntervalMs: 5_000,
        resumeReconcileDelayMs: 250,
        idleReconcileGraceMs: 1_000,
        maxRetryDurationMs: 2_000,
        maxRetryAttempts: 3,
        silentNoInflightStallMs: 1_500,
        silentBusyStallMs: 3_000,
      },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/event") {
          eventConnections += 1;
          const conn = eventConnections;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller;
                if (conn === 1) firstOpened();
                if (conn === 2) secondOpened();
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        if (url.pathname === "/session/status") {
          return Response.json({});
        }
        if (url.pathname.endsWith("/prompt_async")) {
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith("/message")) {
          return Response.json([
            {
              info: { id: "msg-reconnected-1", role: "assistant", finish: "stop", time: { completed: 2 } },
              parts: [
                {
                  id: "part-reconnected-1",
                  messageID: "msg-reconnected-1",
                  type: "text",
                  text: "Recovered after reconnect grace.",
                  time: { start: 1, end: 2 },
                },
              ],
            },
          ]);
        }
        return fetch(input, init);
      },
    });
    const session = await driver.openSession({
      runId: "liveness-reconnect-run",
      normalizedSessionId: "liveness-reconnect-session",
      workingDirectory: root,
    });
    await firstStreamOpened;
    const observed: PrpEvent[] = [];
    const collecting = (async () => {
      for await (const event of session.events()) observed.push(event);
    })();
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const turn = await session.startTurn({ message: { role: "user", text: "Run task." } });
      // Drop the first SSE stream immediately after startTurn (within the 1s grace window).
      stream!.close();
      currentNowMs += 50;
      await vi.advanceTimersByTimeAsync(100);
      await secondStreamOpened;
      // Still within grace: turn must NOT have settled yet even though /session/status is idle.
      expect(observed.some((event) => event.eventType === "turn.completed" || event.eventType === "turn.failed")).toBe(false);

      // Once the remaining 950ms grace elapses with no events, the reconnected turn reconciles cleanly.
      currentNowMs += 1_000;
      await vi.advanceTimersByTimeAsync(950);
      await vi.waitFor(() =>
        expect(observed.some((event) => event.eventType === "turn.completed" && event.turnId === turn.turnId)).toBe(true),
      );
      expect(
        observed.some(
          (event) =>
            event.eventType === "item.completed" &&
            event.payload.kind === "agentMessage" &&
            String(event.payload.text ?? "").includes("Recovered after reconnect grace."),
        ),
      ).toBe(true);
    } finally {
      await session.close({ reason: "test" });
      await collecting;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recovers when both a native tool completion update and session.idle are lost", async () => {
    let statusMap: Record<string, unknown> = {};
    const h = await createHarness({
      sessionStatus: () => statusMap,
      messages: () => [
        { info: { id: "user-1", role: "user" }, parts: [] },
        {
          info: { id: "asst-after-lost-tool", role: "assistant", finish: "stop", time: { completed: 5 } },
          parts: [
            { id: "bash-lost", messageID: "asst-after-lost-tool", type: "tool", tool: "bash", callID: "c1", state: { status: "completed", output: "done" } },
            { id: "text-after-lost-tool", messageID: "asst-after-lost-tool", type: "text", text: "Completed after lost tool update.", time: { start: 4, end: 5 } },
          ],
        },
      ],
      onPrompt: (sessionID, emit) => {
        statusMap = { [sessionID]: { type: "busy" } };
        queueMicrotask(() => {
          emit({ type: "message.updated", properties: { info: { id: "asst-after-lost-tool", sessionID, role: "assistant" } } });
          emit({
            type: "message.part.updated",
            properties: {
              part: {
                id: "bash-lost",
                messageID: "asst-after-lost-tool",
                sessionID,
                type: "tool",
                tool: "bash",
                callID: "c1",
                state: { status: "running", input: { command: "echo hi" } },
              },
            },
          });
        });
      },
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const turn = await h.session.startTurn({ message: { role: "user", text: "Run command." } });
      await vi.advanceTimersByTimeAsync(0);

      // While OpenCode is busy, active native tool keeps the turn alive.
      h.advanceClock(3_000);
      await vi.advanceTimersByTimeAsync(500);
      expect(h.observed.some((event) => event.eventType === "turn.completed" || event.eventType === "turn.failed")).toBe(false);

      // Now OpenCode becomes idle, but both tool completion and session.idle SSE frames were lost.
      statusMap = {};
      h.advanceClock(1_200);
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(() =>
        expect(h.observed.some((event) => event.eventType === "turn.completed" && event.turnId === turn.turnId)).toBe(true),
      );
      expect(
        h.observed.some(
          (event) =>
            event.eventType === "item.completed" &&
            event.payload.kind === "agentMessage" &&
            String(event.payload.text ?? "").includes("Completed after lost tool update."),
        ),
      ).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("retries without settling when reading stored messages fails after OpenCode becomes idle", async () => {
    let messageReadAttempts = 0;
    const h = await createHarness({
      sessionStatus: () => ({}),
      messages: () => {
        messageReadAttempts += 1;
        if (messageReadAttempts === 1) throw new Error("transient /message read failure");
        return [
          { info: { id: "user-err", role: "user" }, parts: [] },
          {
            info: {
              id: "asst-err-after-retry",
              role: "assistant",
              error: {
                name: "APIError",
                data: { statusCode: 503, message: "Upstream model overloaded", isRetryable: true },
              },
            },
            parts: [],
          },
        ];
      },
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const turn = await h.session.startTurn({ message: { role: "user", text: "Run task." } });

      // First reconcile hits /message failure: must NOT emit session.idle or complete.
      h.advanceClock(1_200);
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(() => expect(messageReadAttempts).toBe(1));
      expect(h.observed.some((event) => event.eventType === "turn.completed" || event.eventType === "turn.failed")).toBe(false);

      // Second reconcile succeeds and surfaces the stored session.error instead of hiding it.
      h.advanceClock(500);
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(() =>
        expect(h.observed.some((event) => event.eventType === "turn.failed" && event.turnId === turn.turnId)).toBe(true),
      );
      const failed = h.observed.find((event) => event.eventType === "turn.failed" && event.turnId === turn.turnId);
      expect(failed?.payload.error).toMatchObject({
        name: "APIError",
        providerFailure: { category: "overloaded" },
      });
    } finally {
      await h.cleanup();
    }
  });

  it("does not submit prompt_async if interrupt arrives while a recovered session seeds its message boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-liveness-stop-race-"));
    const command = join(root, "fake-opencode.mjs");
    await copyFile(resolve("test/fixtures/fake-opencode-server.mjs"), command);
    await chmod(command, 0o755);
    let releaseBoundaryRead!: () => void;
    let boundaryReadStarted!: () => void;
    const boundaryStarted = new Promise<void>((resolveStarted) => {
      boundaryReadStarted = resolveStarted;
    });
    const boundaryGate = new Promise<void>((resolveGate) => {
      releaseBoundaryRead = resolveGate;
    });
    const submittedPrompts: string[] = [];
    const driver = new OpenCodeServerDriver({
      model: "openrouter/controlled-model",
      runtimeDirectory: join(root, "runtime"),
      command,
      environment: { PATH: process.env.PATH, OPENROUTER_API_KEY: "controlled-fixture-key" },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/message") && url.searchParams.get("limit") === "1") {
          boundaryReadStarted();
          await boundaryGate;
          return Response.json([{ info: { id: "msg-prior-turn", role: "assistant" }, parts: [] }]);
        }
        if (url.pathname.endsWith("/prompt_async")) {
          submittedPrompts.push(String(init?.body ?? ""));
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith("/abort")) {
          return Response.json(true);
        }
        return fetch(input, init);
      },
    });
    const seed = await driver.openSession({
      runId: "stop-race-seed",
      normalizedSessionId: "stop-race-session",
      workingDirectory: root,
    });
    const snapshot = await seed.snapshot();
    await seed.close({ reason: "seed" });

    const recovered = (await driver.recoverSession?.(snapshot))?.session;
    expect(recovered).toBeDefined();
    const observed: PrpEvent[] = [];
    const collecting = (async () => {
      for await (const event of recovered!.events()) observed.push(event);
    })();
    try {
      const startPromise = recovered!.startTurn({ message: { role: "user", text: "Do work after recovery." } });
      await boundaryStarted;
      await recovered!.interrupt!({ reason: "User clicked Stop" });
      releaseBoundaryRead();
      const turn = await startPromise;

      expect(submittedPrompts).toEqual([]);
      expect(
        observed.some((event) => event.eventType === "turn.cancelled" && event.turnId === turn.turnId),
      ).toBe(true);
    } finally {
      await recovered!.close({ reason: "test" });
      await collecting;
      await rm(root, { recursive: true, force: true });
    }
  });
});
