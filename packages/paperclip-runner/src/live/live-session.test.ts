import { resolveQualifiedAcpxProfile } from "../drivers/acpx/qualified-profiles.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as realDelay } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  CodexAppServerTransport,
  CodexRpcNotification,
  CodexRpcServerRequest,
  CodexServerRequestHandler,
} from "../drivers/codex/app-server-transport.js";
import {
  InMemoryCapabilityLiveSessionStore,
  CapabilityLiveSessionService,
  reconcileCapabilityLiveUsage,
  type CapabilityLiveSessionSnapshot,
  type CapabilityLiveSessionStore,
  type CapabilityLiveTransportFactory,
  type CapabilityLiveTurnEvent,
} from "./live-session.js";
import { DurableCapabilityLiveSessionStore } from "./durable-live-session-store.js";
import { defaultCapabilityRunnerdBinary, type CapabilityRunnerdProcessEvidence } from "./runnerd-codex-transport.js";
import { persistedCursorUsageNotice } from "../drivers/acpx/usage-accounting.js";
import { captureTurnRejection } from "../../test/capture-turn-rejection.js";
import * as workspaceDiff from "./workspace-diff.js";

it.each(["copilot"] as const)("requires separately bound evaluation opt-in for %s", async (acpxAgent) => {
  const service = new CapabilityLiveSessionService();
  await expect(service.create({ provider: "acpx", acpxAgent, requestedModel: "explicit-model" }))
    .rejects.toThrow("explicit evaluation opt-in");
  const mismatched = new CapabilityLiveSessionService({ transportOptions: {
    acpxCandidateProfile: "pi",
  } });
  await expect(mismatched.create({ provider: "acpx", acpxAgent, requestedModel: "explicit-model" }))
    .rejects.toThrow("explicit evaluation opt-in");
});

it("admits Pi live sessions without candidate opt-in while preserving the exact profile", async () => {
  const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(providerState()) });
  const session = await service.create({ provider: "acpx", acpxAgent: "pi", piThinkingLevel: "low", requestedModel: "openrouter/deepseek/deepseek-v4-flash-0731" });
  try {
    expect(session.snapshot().config.acpxProfile).toMatchObject({
      ...resolveQualifiedAcpxProfile("pi", "openrouter/deepseek/deepseek-v4-flash-0731"), agent: "pi",
    });
    const custom = await service.create({ provider: "acpx", acpxAgent: "pi", piThinkingLevel: "low", requestedModel: "another-model" });
    expect(custom.snapshot().config.acpxProfile).toMatchObject({ qualificationModel: "another-model", reportedModelId: "another-model" });
    await custom.shutdown("test complete");
  } finally { await session.shutdown("test complete"); }
});

it("leaves provider-started turns off for a Claude ACPX live session", async () => {
  const factory = fakeTransportFactory(providerState());
  const options: Parameters<CapabilityLiveTransportFactory>[0][] = [];
  const service = new CapabilityLiveSessionService({ transportFactory: next => { options.push(next); return factory(next); } });
  const session = await service.create({ provider: "acpx", acpxAgent: "claude", requestedModel: "claude-sonnet-4-6" });
  try {
    await session.sendMessage("hello");
    expect(options[0]).toMatchObject({ provider: "acpx", acpxAgent: "claude" });
    for (const option of options) expect(option).not.toHaveProperty("providerStartedTurns");
  } finally { await session.shutdown("test complete"); }
});

class AsyncNotifications implements AsyncIterable<CodexRpcNotification> {
  #values: CodexRpcNotification[] = [];
  #waiters: Array<(value: IteratorResult<CodexRpcNotification>) => void> = [];
  #closed = false;

  push(value: CodexRpcNotification): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.#values.push(value);
  }

  close(): void {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<CodexRpcNotification> {
    return {
      next: async () => {
        const value = this.#values.shift();
        if (value) return { value, done: false };
        if (this.#closed) return { value: undefined, done: true };
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}

interface FakeProviderState {
  threadId: string;
  providerSessionId: string;
  nextTurn: number;
  lastToolResult: string;
  transports: FakeCapabilityCodexTransport[];
  turns: Map<string, string>;
  attachments: Array<{ runId: string; turnId: string; itemId: string }>;
  holdAfterTool: boolean;
  closeError: Error | null;
  usageRunDelta: Record<string, unknown> | null;
  omitReadUsage?: boolean;
  assistantReply?: string;
  onTurnStart?: () => Promise<void>;
  onUsage?: (queue: AsyncNotifications, turnId: string) => void | Promise<void>;
  /** Delays the fake `turn/interrupt` reply, to model a slow transport round trip. */
  interruptDelayMs: number;
}

class FakeCapabilityCodexTransport implements CodexAppServerTransport {
  readonly notificationsQueue = new AsyncNotifications();
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  #handler: CodexServerRequestHandler = async () => ({});
  #closed = false;
  #activeTurnId: string | null = null;

  constructor(
    readonly state: FakeProviderState,
    readonly onClose: () => void = () => undefined,
  ) {
    state.transports.push(this);
  }

  async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requests.push({ method, params: structuredClone(params) });
    if (method === "initialize") return { user: { sessionId: this.state.providerSessionId } };
    if (method === "thread/start") {
      expect(Array.isArray(params.dynamicTools)).toBe(true);
      expect(params.completionContract).toEqual({
        revision: "paperclip-capability-live-v1",
        criterionIds: ["objective"],
      });
      return {
        model: "gpt-eval-test",
        modelProvider: "openai",
        thread: { id: this.state.threadId, sessionId: this.state.providerSessionId },
      };
    }
    if (method === "thread/read") {
      return {
        thread: {
          id: this.state.threadId,
          sessionId: this.state.providerSessionId,
          turns: [...this.state.turns].map(([id, status]) => ({ id, status })),
          ...(this.state.omitReadUsage ? {} : { tokenUsage: {
            total: {
              inputTokens: this.state.nextTurn * 100,
              cachedInputTokens: this.state.nextTurn * 20,
              outputTokens: this.state.nextTurn * 10,
              reasoningOutputTokens: this.state.nextTurn * 2,
            },
          } }),
        },
      };
    }
    if (method === "thread/resume") {
      return {
        model: "gpt-eval-test",
        modelProvider: "openai",
        thread: { id: this.state.threadId, sessionId: this.state.providerSessionId },
      };
    }
    if (method === "turn/start") {
      const turnId = `turn-${++this.state.nextTurn}`;
      this.#activeTurnId = turnId;
      this.state.turns.set(turnId, "inProgress");
      const input = Array.isArray(params.input) ? params.input[0] as Record<string, unknown> : {};
      const message = String(input.text ?? "");
      await this.state.onTurnStart?.();
      void this.#runTurn(turnId, message);
      return { turn: { id: turnId, status: "inProgress" } };
    }
    if (method === "turn/interrupt") {
      if (this.state.interruptDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.state.interruptDelayMs));
      }
      const turnId = String(params.turnId);
      this.state.turns.set(turnId, "interrupted");
      this.notificationsQueue.push({
        method: "turn/completed",
        params: { threadId: this.state.threadId, turn: { id: turnId, status: "interrupted" } },
      });
      this.#activeTurnId = null;
      return {};
    }
    throw new Error(`unsupported fake Codex method ${method}`);
  }

  notify(): void {}

  notifications(): AsyncIterable<CodexRpcNotification> {
    return this.notificationsQueue;
  }

  setServerRequestHandler(handler: CodexServerRequestHandler): void {
    this.#handler = handler;
  }

  async attachRun(input: { runId: string; turnId: string; itemId: string }): Promise<void> {
    this.state.attachments.push(structuredClone(input));
  }

  invokeServerRequest(request: CodexRpcServerRequest): Promise<Record<string, unknown>> {
    return this.#handler(request);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.notificationsQueue.close();
    this.onClose();
    if (this.state.closeError !== null) throw this.state.closeError;
  }

  processInfo() {
    return {
      pid: 4100 + this.state.transports.indexOf(this),
      processGroupId: 4100 + this.state.transports.indexOf(this),
      startedAt: "2026-08-01T00:00:00.000Z",
      exited: this.#closed,
      exitCode: this.#closed ? 0 : null,
      signal: null,
    };
  }

  async #runTurn(turnId: string, message: string): Promise<void> {
    await Promise.resolve();
    this.notificationsQueue.push({
      method: "turn/started",
      params: { threadId: this.state.threadId, turn: { id: turnId, status: "inProgress" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    let assistantText: string;
    if (message.includes("progress")) {
      const idempotencyKey = message.includes("idempotent")
        ? "progress-governed-once"
        : `progress-${turnId}`;
      const result = await this.#toolCall({
        id: `request-${turnId}`,
        method: "item/tool/call",
        params: {
          threadId: this.state.threadId,
          turnId,
          callId: `call-${turnId}`,
          tool: "report_progress",
          arguments: {
            idempotencyKey,
            body: "Progress persisted through the live Codex tool loop.",
          },
        },
      });
      this.state.lastToolResult = String((result.contentItems as Array<Record<string, unknown>>)[0]?.text);
      if (this.state.holdAfterTool) await new Promise<never>(() => undefined);
      assistantText = `The typed result changed my response: ${this.state.lastToolResult}`;
    } else if (message.includes("semantic-interaction-result")) {
      assistantText = `Resumed the same provider thread with ${message}`;
    } else if (message.includes("question")) {
      const result = await this.#toolCall({
        id: `request-${turnId}`,
        method: "item/tool/call",
        params: {
          threadId: this.state.threadId,
          turnId,
          callId: `call-${turnId}`,
          tool: "request_human_input",
          arguments: {
            idempotencyKey: `question-${turnId}`,
            interactionKind: "questions",
            title: "Choose the mock path",
            prompt: "Which path should the mock agent take?",
            payload: { version: 1, questionSet: { schema: "paperclip.question_set.v1", questions: [{ id: "path", prompt: "Which path?", required: true, answerMode: "single_select", options: [{ id: "safe", label: "Safe path" }, { id: "fast", label: "Fast path" }] }] } },
            continuationPolicy: "wake_assignee",
          },
        },
      });
      this.state.lastToolResult = String((result.contentItems as Array<Record<string, unknown>>)[0]?.text);
      assistantText = "I created a durable question and will use its typed result when resumed.";
    } else if (message.includes("reference file")) {
      assistantText = "Open [guide.md](guide.md) for the complete notes.";
    } else if (message.includes("long")) {
      return;
    } else {
      assistantText = `Same thread remembers ${this.state.lastToolResult}`;
    }
    this.notificationsQueue.push({
      method: "item/completed",
      params: {
        threadId: this.state.threadId,
        turnId,
        item: { id: `message-${turnId}`, type: "agentMessage", text: this.state.assistantReply ?? assistantText },
      },
    });
    this.state.turns.set(turnId, "completed");
    if (this.state.onUsage) {
      await this.state.onUsage(this.notificationsQueue, turnId);
    } else {
      this.notificationsQueue.push({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: this.state.threadId,
          turnId,
          tokenUsage: {
            total: {
              inputTokens: this.state.nextTurn * 100,
              cachedInputTokens: this.state.nextTurn * 20,
              outputTokens: this.state.nextTurn * 10,
              reasoningOutputTokens: this.state.nextTurn * 2,
            },
            ...(this.state.usageRunDelta === null
              ? {}
              : {
                  runDeltaAvailable: true,
                  runDelta: this.state.usageRunDelta,
                }),
          },
        },
      });
      this.notificationsQueue.push({
        method: "turn/completed",
        params: { threadId: this.state.threadId, turn: { id: turnId, status: "completed" } },
      });
    }
    this.#activeTurnId = null;
  }

  #toolCall(request: CodexRpcServerRequest): Promise<Record<string, unknown>> {
    return this.#handler(request);
  }
}

function fakeTransportFactory(state: FakeProviderState): CapabilityLiveTransportFactory {
  return (options) => {
    const evidence: CapabilityRunnerdProcessEvidence = {
      runnerPid: 4100 + state.transports.length,
      runnerProcessGroupId: 4100 + state.transports.length,
      providerPid: null,
      providerProcessStartedAt: null,
      codexPid: 5100 + state.transports.length,
      codexProcessStartedAt: null,
      sidecarPid: null,
      sidecarProcessStartedAt: null,
      agentPid: null,
      agentProcessStartedAt: null,
      providerDriver: null,
      providerVersion: null,
      acpxAgent: null,
      agentServerVersion: null,
      agentRuntimeVersion: null,
      acpProtocolVersion: null,
      providerExecutionKind: null,
      providerService: null,
      runnerExited: false,
      runnerExitCode: null,
      runnerSignal: null,
      childEnvironmentKeys: ["CODEX_HOME", "HOME", "PATH"],
      diagnostics: ["paperclip-runnerd: capability codex proxy started"],
    };
    const transport = new FakeCapabilityCodexTransport(state, () => {
      evidence.runnerExited = true;
      options.onEvidence?.(evidence);
    });
    options.onEvidence?.(evidence);
    return { transport, evidence: () => ({ ...evidence, runnerExited: transport.processInfo().exited }), detachControllerForRestart: async () => {} };
  };
}

function providerState(): FakeProviderState {
  return {
    threadId: "codex-thread-capability",
    providerSessionId: "codex-provider-capability",
    nextTurn: 0,
    lastToolResult: "nothing yet",
    transports: [],
    turns: new Map(),
    attachments: [],
    holdAfterTool: false,
    closeError: null,
    usageRunDelta: null,
    interruptDelayMs: 0,
  };
}

class TransientFailureLiveSessionStore implements CapabilityLiveSessionStore {
  readonly #delegate = new InMemoryCapabilityLiveSessionStore();
  #failNextSave = false;
  #terminalSaveFailuresRemaining = 0;
  #rejectTerminalSaves = false;
  #terminalSaveFailureCount = 0;

  failNextSave(): void {
    this.#failNextSave = true;
  }

  failNextTerminalSave(count = 1): void {
    this.#terminalSaveFailuresRemaining = count;
  }

  rejectTerminalSaves(): void {
    this.#rejectTerminalSaves = true;
  }

  allowTerminalSaves(): void {
    this.#rejectTerminalSaves = false;
  }

  terminalSaveFailureCount(): number {
    return this.#terminalSaveFailureCount;
  }

  load(sessionId: string): Promise<CapabilityLiveSessionSnapshot | null> {
    return this.#delegate.load(sessionId);
  }

  async save(snapshot: CapabilityLiveSessionSnapshot): Promise<void> {
    if (this.#failNextSave) {
      this.#failNextSave = false;
      throw new Error("transient live-session store failure");
    }
    if (
      snapshot.terminalTurns!.length > 0 &&
      (this.#rejectTerminalSaves || this.#terminalSaveFailuresRemaining > 0)
    ) {
      if (this.#terminalSaveFailuresRemaining > 0) {
        this.#terminalSaveFailuresRemaining -= 1;
      }
      this.#terminalSaveFailureCount += 1;
      throw new Error("transient terminal-notification store failure");
    }
    await this.#delegate.save(snapshot);
  }

  delete(sessionId: string): Promise<void> {
    return this.#delegate.delete(sessionId);
  }
}

function observeSavedEffect(
  store: CapabilityLiveSessionStore,
  expected: { sessionId: string; runId: string; turnId: string; body: string },
) {
  let resolveSaved!: (snapshot: CapabilityLiveSessionSnapshot) => void;
  const saved = new Promise<CapabilityLiveSessionSnapshot>((resolve) => {
    resolveSaved = resolve;
  });
  const originalSave = store.save.bind(store);
  const saveSpy = vi
    .spyOn(store, "save")
    .mockImplementation(async (snapshot) => {
      await originalSave(snapshot);
      // A readable renamed checkpoint or a tool_result event is not the durable
      // save acknowledgment: the real store must finish its directory fsync too.
      if (
        snapshot.sessionId === expected.sessionId &&
        snapshot.authority.runId === expected.runId &&
        snapshot.activeTurnId === expected.turnId &&
        snapshot.mockState.includes(expected.body) &&
        typeof snapshot.process?.runnerPid === "number" &&
        typeof snapshot.process?.codexPid === "number"
      )
        resolveSaved(snapshot);
    });
  return { saved, restore: () => saveSpy.mockRestore() };
}

async function waitForSavedEffect(
  saved: Promise<CapabilityLiveSessionSnapshot>,
  turnOutcome: Promise<unknown>,
  signal: AbortSignal,
): Promise<CapabilityLiveSessionSnapshot> {
  let onAbort!: () => void;
  try {
    signal.throwIfAborted();
    return await Promise.race([
      saved,
      turnOutcome.then((error) => {
        throw (
          error ??
          new Error("Turn completed before its durable effect was observed")
        );
      }),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

describe("Capability live runnerd and Codex session", () => {
  it("waits for the effect store save to finish before authorizing termination", async ({
    signal,
  }) => {
    const state = providerState();
    state.holdAfterTool = true;
    const delegate = new InMemoryCapabilityLiveSessionStore();
    const body = "Progress persisted through the live Codex tool loop.";
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    let resolveSaving!: (snapshot: CapabilityLiveSessionSnapshot) => void;
    const saving = new Promise<CapabilityLiveSessionSnapshot>((resolve) => {
      resolveSaving = resolve;
    });
    const store: CapabilityLiveSessionStore = {
      load: (id) => delegate.load(id),
      delete: (id) => delegate.delete(id),
      async save(snapshot) {
        if (snapshot.mockState.includes(body)) {
          resolveSaving(snapshot);
          await saveGate;
        }
        await delegate.save(snapshot);
      },
    };
    const service = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const session = await service.create({
      sessionId: "session-save-boundary",
      runId: "run-save-boundary",
      turnTimeoutMs: 2_000,
    });
    const observed = observeSavedEffect(store, {
      sessionId: session.id,
      runId: "run-save-boundary",
      turnId: "turn-1",
      body,
    });
    let acknowledged = false;
    void observed.saved.then(() => {
      acknowledged = true;
    });
    const turn = captureTurnRejection(
      session.sendMessage("Apply idempotent progress once."),
    );
    try {
      await waitForSavedEffect(saving, turn, signal);
      expect((await delegate.load(session.id))?.mockState).not.toContain(body);
      expect(acknowledged).toBe(false);
      releaseSave();
      const checkpoint = await waitForSavedEffect(observed.saved, turn, signal);
      expect(checkpoint.mockState).toContain(body);
      expect(acknowledged).toBe(true);

      // Exercise the observer with this actual effect snapshot, independently
      // of the live session: wrong ownership, incomplete process evidence, and
      // a rejected save must never acknowledge a durable effect.
      let failSave = false;
      const rejectingStore: CapabilityLiveSessionStore = {
        load: async () => null,
        delete: async () => undefined,
        save: async () => {
          if (failSave) throw new Error("controlled durable save failure");
        },
      };
      const rejected = observeSavedEffect(rejectingStore, {
        sessionId: session.id,
        runId: "run-save-boundary",
        turnId: "turn-1",
        body,
      });
      let incorrectlyAcknowledged = false;
      void rejected.saved.then(() => {
        incorrectlyAcknowledged = true;
      });
      try {
        const mutations: Array<
          (snapshot: CapabilityLiveSessionSnapshot) => void
        > = [
          (snapshot) => {
            snapshot.sessionId = "another-session";
          },
          (snapshot) => {
            snapshot.authority.runId = "another-run";
          },
          (snapshot) => {
            snapshot.activeTurnId = "another-turn";
          },
          (snapshot) => {
            snapshot.mockState = "no governed effect yet";
          },
          (snapshot) => {
            snapshot.process = { ...snapshot.process!, runnerPid: null };
          },
          (snapshot) => {
            snapshot.process = { ...snapshot.process!, codexPid: null };
          },
        ];
        for (const mutate of mutations) {
          const invalid = structuredClone(checkpoint);
          mutate(invalid);
          await rejectingStore.save(invalid);
          expect(incorrectlyAcknowledged).toBe(false);
        }
        failSave = true;
        await expect(rejectingStore.save(checkpoint)).rejects.toThrow(
          "controlled durable save failure",
        );
        expect(incorrectlyAcknowledged).toBe(false);
      } finally {
        rejected.restore();
      }
    } finally {
      releaseSave();
      try {
        const results = await Promise.allSettled([
          service.shutdown(session.id),
          turn,
        ]);
        for (const result of results)
          if (result.status === "rejected") throw result.reason;
      } finally {
        observed.restore();
      }
    }
  });

  it.each([new Error("real provider turn failed"), null])(
    "does not authorize termination when the turn settles without a saved effect (%s)",
    async (outcome) => {
      const saved = new Promise<CapabilityLiveSessionSnapshot>(() => undefined);
      const controller = new AbortController();
      await expect(
        waitForSavedEffect(saved, Promise.resolve(outcome), controller.signal),
      ).rejects.toThrow(
        outcome?.message ??
          "Turn completed before its durable effect was observed",
      );
    },
  );

  it("aborts the durable-effect wait with the test rather than leaving a detached waiter", async () => {
    const saved = new Promise<CapabilityLiveSessionSnapshot>(() => undefined);
    const turn = new Promise<unknown>(() => undefined);
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const wait = waitForSavedEffect(saved, turn, controller.signal);
    const result = expect(wait).rejects.toThrow("test aborted");
    controller.abort(new Error("test aborted"));
    await result;
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
    removeListener.mockRestore();
  });

  it("continues persisting newer snapshots after a transient store failure", async () => {
    const state = providerState();
    const store = new TransientFailureLiveSessionStore();
    const service = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const session = await service.create({
      runId: "run-live-transient-store",
      sessionId: "session-live-transient-store",
    });

    store.failNextSave();
    await expect(session.recordUsage({
      receiptId: "usage-before-recovery",
      inputTokens: 10,
      outputTokens: 2,
    })).rejects.toThrow("transient live-session store failure");
    await expect(session.recordUsage({
      receiptId: "usage-after-recovery",
      inputTokens: 20,
      outputTokens: 4,
    })).resolves.toBe("committed");

    expect((await store.load(session.id))?.usageLedger!.map((receipt) => receipt.receiptId)).toEqual([
      "usage-before-recovery",
      "usage-after-recovery",
    ]);
    await service.shutdown(session.id);
  });

  it("rejects a terminal turn until its provider notification is durable", async () => {
    const state = providerState();
    const store = new TransientFailureLiveSessionStore();
    const service = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const session = await service.create({
      runId: "run-live-terminal-store",
      sessionId: "session-live-terminal-store",
    });

    store.failNextTerminalSave();
    await expect(session.sendMessage("finish durably")).rejects.toThrow(
      "transient terminal-notification store failure",
    );

    await vi.waitFor(async () => {
      expect((await store.load(session.id))?.status).toBe("failed");
    });
    expect((await store.load(session.id))?.terminalTurns).toEqual([
      expect.objectContaining({ turnId: "turn-1", status: "completed" }),
    ]);
    await service.shutdown(session.id);
  });

  it("retries an already-failed terminal snapshot when the service shuts down", async () => {
    const state = providerState();
    const store = new TransientFailureLiveSessionStore();
    const service = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const session = await service.create({
      runId: "run-live-terminal-store-retry",
      sessionId: "session-live-terminal-store-retry",
    });

    // Reject every automatic terminal checkpoint, including the provider
    // notification and the pump's best-effort failed-state save. The repaired
    // queue must admit a final shutdown retry once storage recovers.
    store.rejectTerminalSaves();
    await expect(session.sendMessage("finish after consecutive store failures")).rejects.toThrow(
      "transient terminal-notification store failure",
    );
    await vi.waitFor(async () => {
      expect(session.snapshot().status).toBe("failed");
      expect(store.terminalSaveFailureCount()).toBeGreaterThanOrEqual(2);
      expect((await store.load(session.id))?.terminalTurns).toEqual([]);
    });

    store.allowTerminalSaves();
    // The first explicit shutdown retry may still race one transient store
    // failure. Cleanup and the final retry must nevertheless complete.
    store.failNextSave();
    await expect(service.shutdown(session.id)).resolves.toBeUndefined();
    expect(await store.load(session.id)).toMatchObject({
      status: "failed",
      terminalTurns: [
        expect.objectContaining({ turnId: "turn-1", status: "completed" }),
      ],
    });
    expect(state.transports[0]?.processInfo().exited).toBe(true);
  });

  it("preserves cleanup and persistence failures from failed-session shutdown", async () => {
    const state = providerState();
    const store = new TransientFailureLiveSessionStore();
    const service = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const session = await service.create({
      runId: "run-live-shutdown-failures",
      sessionId: "session-live-shutdown-failures",
    });

    store.rejectTerminalSaves();
    await expect(session.sendMessage("fail before shutdown cleanup")).rejects.toThrow(
      "transient terminal-notification store failure",
    );
    await vi.waitFor(() => expect(session.snapshot().status).toBe("failed"));
    const cleanupFailure = new Error("provider cleanup failed");
    state.closeError = cleanupFailure;

    const failure = await service.shutdown(session.id).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors[0]).toBe(cleanupFailure);
    expect(String((failure as AggregateError).errors[1])).toContain(
      "transient terminal-notification store failure",
    );
    expect(state.transports[0]?.processInfo().exited).toBe(true);
  });

  it("turns an assistant local-file link into a verified dynamic-chat file card record", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-live-file-reference-"));
    await writeFile(join(root, "guide.md"), "# Dynamic guide\n\nVerified by the runner.\n");
    const state = providerState();
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ workingDirectory: root });

    const result = await session.sendMessage("reference file");
    expect(result.snapshot.workspaceFileReferences).toHaveLength(1);
    expect(result.snapshot.workspaceFileReferences?.[0]?.reference).toMatchObject({
      schema: "paperclip.workspace.file_reference.v1",
      source: "runner_verified",
      path: "guide.md",
      preview: null,
      contentDigest: null,
    });
    await service.shutdown(session.id);
  });

  it("records runner-verified file changes for a dynamic chat turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-live-workspace-"));
    await writeFile(join(root, "existing.txt"), "before\n");
    const state = providerState();
    state.onTurnStart = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await writeFile(join(root, "existing.txt"), "after\n");
      await writeFile(join(root, "created.ts"), "export const created = true;\n");
    };
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ workingDirectory: root });

    // Test the file-change evidence, not whether a loaded CI worker scans the
    // fixture within the production admission deadline. Keep both snapshots
    // real; make only the already-captured baseline immediately available.
    const baseline = await workspaceDiff.capturePaperclipWorkspace(root);
    const capture = vi.spyOn(workspaceDiff, "capturePaperclipWorkspace")
      .mockResolvedValueOnce(baseline);
    try {
      const result = await session.sendMessage("edit the workspace");
      expect(result.snapshot.workspaceDiffs).toHaveLength(1);
      expect(result.snapshot.workspaceDiffs?.[0]).toMatchObject({
        turnId: "turn-1",
        diff: {
          schema: "paperclip.workspace.diff.v1",
          source: "runner_verified",
          complete: true,
          totals: { files: 2 },
        },
      });
      expect(result.snapshot.workspaceDiffs?.[0]?.diff.files.map((file) => file.path))
        .toEqual(["created.ts", "existing.txt"]);
    } finally {
      capture.mockRestore();
      await service.shutdown(session.id);
    }
  });

  it("suspends after every per-turn response and restores the same provider session", async () => {
    const state = providerState();
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } });

    await session.sendMessage("first response");
    expect(session.snapshot()).toMatchObject({ status: "suspended", providerThreadId: state.threadId });
    expect(state.transports[0]?.processInfo().exited).toBe(true);

    await session.sendMessage("restored response");
    expect(state.transports).toHaveLength(2);
    expect(session.snapshot()).toMatchObject({ status: "suspended", providerThreadId: state.threadId });
    await service.shutdown(session.id);
  });

  it("keeps a warm runner through active work and suspends it only after idle expiry", async () => {
    const state = providerState();
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ lifecyclePolicy: { mode: "warm", idleTimeoutMs: 25 } });

    await session.sendMessage("warm response");
    expect(session.snapshot().status).toBe("warm_idle");
    expect(state.transports[0]?.processInfo().exited).toBe(false);
    await vi.waitFor(() => expect(session.snapshot().status).toBe("suspended"), { timeout: 500 });
    expect(state.transports[0]?.processInfo().exited).toBe(true);

    const active = session.sendMessage("start a long turn");
    await vi.waitFor(() => expect(session.snapshot().activeTurnId).not.toBeNull());
    expect(session.snapshot().status).toBe("running");
    await session.interrupt("test cleanup");
    await expect(active).resolves.toMatchObject({ status: "interrupted" });
    await service.shutdown(session.id);
  });

  it("interrupts pending admission without starting provider work", async () => {
    const state = providerState();
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 } });

    const turn = session.sendMessage("do not admit this turn");
    expect(session.snapshot().transcript).toEqual([
      expect.objectContaining({ role: "user", text: "do not admit this turn" }),
    ]);
    await session.interrupt("cancel during workspace preflight");
    const result = await turn;

    expect(result.status).toBe("interrupted");
    expect(result.snapshot.status).toBe("warm_idle");
    expect(result.snapshot.terminalTurns).toEqual([
      expect.objectContaining({ turnId: result.turnId, status: "interrupted" }),
    ]);
    expect(state.transports[0]?.requests.filter((request) => request.method === "turn/start"))
      .toEqual([]);
    await service.shutdown(session.id);
  });

  it("fails visibly instead of blocking teardown on an unabortable provider start", async () => {
    const state = providerState();
    state.onTurnStart = () => new Promise<void>(() => undefined);
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 } });
    const events: CapabilityLiveTurnEvent[] = [];
    session.subscribe((event) => events.push(event));

    const abandonedTurn = session.sendMessage("start a provider request that never returns");
    void abandonedTurn.catch(() => undefined);
    await vi.waitFor(() => {
      expect(state.transports[0]?.requests.some((request) => request.method === "turn/start"))
        .toBe(true);
    });

    await expect(session.suspend("bounded admission teardown")).resolves.toBeUndefined();
    expect(session.snapshot().status).toBe("failed");
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "error",
        message: expect.stringContaining("did not stop after transport close"),
      }),
    ]));
    expect(state.transports[0]?.processInfo().exited).toBe(true);
  });

  it("persists the selected provider and passes it to the live runner transport", async () => {
    const state = providerState();
    const providers: Array<string | undefined> = [];
    const permissionModes: Array<string | undefined> = [];
    const baseFactory = fakeTransportFactory(state);
    const service = new CapabilityLiveSessionService({
      transportFactory: (options) => {
        providers.push(options.provider);
        permissionModes.push(options.opencodePermissionMode);
        return baseFactory(options);
      },
    });
    const session = await service.create({
      provider: "opencode",
      requestedModel: "openrouter/deepseek/deepseek-v4-flash-0731",
    });

    expect(providers).toEqual(["opencode"]);
    expect(permissionModes).toEqual(["deny"]);
    expect(session.snapshot().config).toMatchObject({
      provider: "opencode",
      driver: "opencode_server",
      providerVersion: "1.18.34",
      requestedModel: "openrouter/deepseek/deepseek-v4-flash-0731",
    });
    await service.shutdown(session.id);
  });

  it("exposes native completion consistently on fresh and resumed sessions without granting semantic mutations", async () => {
    const state = providerState();
    const store = new InMemoryCapabilityLiveSessionStore();
    const authority: Array<Parameters<CapabilityLiveTransportFactory>[0]> = [];
    const factory: CapabilityLiveTransportFactory = (options) => {
      authority.push(options);
      return fakeTransportFactory(state)(options);
    };
    const firstService = new CapabilityLiveSessionService({ store, transportFactory: factory });
    const first = await firstService.create();
    const opened = state.transports[0]!.requests.find((request) => request.method === "thread/start")!;
    const names = (opened.params.dynamicTools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names.filter((name) => name === "paperclip_finish")).toHaveLength(1);
    expect(names.filter((name) => name === "paperclip_block")).toHaveLength(1);
    expect(names).not.toContain("create_task");
    expect(opened.params).not.toHaveProperty("baseInstructions");
    expect(opened.params.developerInstructions).toContain('"revision":"paperclip-capability-live-v1"');
    expect(opened.params.developerInstructions).toContain('"criterionIds":["objective"]');
    await first.suspend();
    const restoredService = new CapabilityLiveSessionService({ store, transportFactory: factory });
    const restored = await restoredService.restore(first.id);
    // The facade appends native completion schemas to this admitted semantic list.
    expect(authority[1]?.resumeDynamicTools?.map((tool) => tool.name)).toEqual(
      names.filter((name) => name !== "paperclip_finish" && name !== "paperclip_block"),
    );
    const resumed = state.transports[1]!.requests.find((request) => request.method === "thread/resume")!;
    expect(resumed.params).not.toHaveProperty("baseInstructions");
    expect(resumed.params.developerInstructions).toBe(opened.params.developerInstructions);
    await restoredService.shutdown(restored.id);
    await firstService.shutdown(first.id);
  });

  it("accepts only revision-bound advisory completion while mock mutations keep their own authority", async () => {
    const state = providerState();
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create();
    const before = session.mockState();
    const result = {
      schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Orientation complete",
      completionClaim: { contractRevision: "paperclip-capability-live-v1", objectiveSatisfied: true,
        criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [] }], remainingWork: [] },
      evidence: [], verification: [],
    };
    const outcomes: Record<string, unknown>[] = [];
    state.onTurnStart = async () => {
      const transport = state.transports.at(-1)!;
      const turnId = [...state.turns.keys()].at(-1)!;
      const call = (tool: string, arguments_: unknown, overrideTurn = turnId) => transport.invokeServerRequest({
        id: `call-${outcomes.length}`, method: "item/tool/call",
        params: { threadId: state.threadId, turnId: overrideTurn, callId: `call-${outcomes.length}`, tool, arguments: arguments_ },
      });
      outcomes.push(await call("paperclip_finish", { ...result, completionClaim: { ...result.completionClaim, contractRevision: "stale" } }));
      outcomes.push(await call("paperclip_finish", result, "wrong-turn"));
      outcomes.push(await call("paperclip_block", result));
      outcomes.push(await call("paperclip_finish", result));
      outcomes.push(await call("paperclip_finish", { ...result, summary: "Conflicting report" }));
      outcomes.push(await call("create_task", { title: "Unauthorized task", idempotencyKey: "unauthorized-task" }));
      expect(session.snapshot().terminalTurns).toHaveLength(0);
    };
    await session.sendMessage("Orient to the assigned task.");
    expect(outcomes.map((outcome) => outcome.success)).toEqual([false, false, false, true, false, false]);
    expect(session.snapshot().semanticResult).toMatchObject(result);
    const completionEvidence = session.snapshot().evidence.filter((entry) => entry.data.operationId === "paperclip_finish");
    expect(completionEvidence.map((entry) => entry.kind)).toEqual(["tool_call", "tool_result"]);
    expect(completionEvidence[1]?.data.beforeRevision).toBe(completionEvidence[1]?.data.afterRevision);
    expect(session.mockState().tasks).toEqual(before.tasks);
    expect(session.snapshot().terminalTurns).toHaveLength(1);
    expect(session.snapshot().authorizationRecords).toContainEqual(expect.objectContaining({ operationId: "create_task", allowed: false }));
    state.onTurnStart = undefined;
    await session.sendMessage("Read the task again without reporting completion.");
    expect(session.snapshot().semanticResult).toBeNull();
    await service.shutdown(session.id);
  });

  it("passes caller-supplied native system instructions to the provider", async () => {
    const state = providerState();
    const service = new CapabilityLiveSessionService({
      transportFactory: fakeTransportFactory(state),
      transportOptions: {
        baseInstructions:
          "Native instructions\n\nRead-only instruction sibling root: /runtime/instructions",
      },
    });
    const session = await service.create();

    expect(
      state.transports[0]?.requests.find(
        (request) => request.method === "thread/start",
      )?.params.developerInstructions,
    ).toContain(
      "Native instructions\n\nRead-only instruction sibling root: /runtime/instructions",
    );
    expect(state.transports[0]?.requests.find((request) => request.method === "thread/start")?.params.developerInstructions)
      .toContain('Native completion report contract: {"revision":"paperclip-capability-live-v1","criterionIds":["objective"]}');
    await service.shutdown(session.id);
  });

  it("attributes Claude Managed sessions to the pinned immutable Agent version", async () => {
    const state = providerState();
    const managedProfiles: Array<Record<string, unknown> | undefined> = [];
    const baseFactory = fakeTransportFactory(state);
    const service = new CapabilityLiveSessionService({
      transportFactory: (options) => {
        managedProfiles.push(options.managedProfile);
        return baseFactory(options);
      },
    });
    const session = await service.create({
      provider: "claude_managed",
      requestedModel: "claude-sonnet-5",
      managedProfile: {
        profileId: "managed-profile-1",
        anthropicAgentId: "agent-1",
        agentVersion: "17",
        environmentId: "environment-1",
        betaVersion: "managed-agents-2026-04-01",
        maxSessionListCostUsd: 0.5,
      },
    });

    expect(managedProfiles).toEqual([
      expect.objectContaining({
        agentVersion: "17",
        betaVersion: "managed-agents-2026-04-01",
        model: "claude-sonnet-5",
      }),
    ]);
    expect(session.snapshot().config).toMatchObject({
      provider: "claude_managed",
      driver: "claude_managed_agents_api",
      providerVersion: "17",
      requestedModel: "claude-sonnet-5",
    });
    await service.shutdown(session.id);
  });

  it("opens lazy sessions with core and discovery gateways instead of optional schemas", async () => {
    const state = providerState();
    const claim = "discovery:agents:read";
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({
      runId: "run-live-lazy", sessionId: "session-live-lazy", toolExposure: "lazy",
      capabilities: [claim], explicitClaims: [claim], scenario: { id: "lazy", claims: [claim] },
    });
    const start = state.transports[0]!.requests.find((entry) => entry.method === "thread/start")!;
    const names = (start.params.dynamicTools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toContain("get_task_context");
    expect(names).toContain("discover_capabilities");
    expect(names).toContain("invoke_discovered_capability");
    expect(names).not.toContain("list_agents");
    expect(session.snapshot().config.toolExposure).toBe("lazy");
    await service.shutdown(session.id);
  });

  it("keeps discovered invocations correlated to the provider gateway call", async () => {
    const state = providerState();
    const claim = "discovery:agents:read";
    const service = new CapabilityLiveSessionService({
      transportFactory: fakeTransportFactory(state),
    });
    const session = await service.create({
      runId: "run-live-lazy-invoke",
      sessionId: "session-live-lazy-invoke",
      toolExposure: "lazy",
      capabilities: [claim],
      explicitClaims: [claim],
      scenario: { id: "lazy-invoke", claims: [claim] },
    });
    let gatewayResult: Record<string, unknown> | null = null;
    state.onTurnStart = async () => {
      const transport = state.transports[0]!;
      const turnId = [...state.turns.keys()].at(-1)!;
      const discovery = await transport.invokeServerRequest({
        id: "request-discover",
        method: "item/tool/call",
        params: {
          threadId: state.threadId,
          turnId,
          callId: "call-discover",
          tool: "discover_capabilities",
          arguments: {
            query: "list company agents",
            namespace: "discovery",
            limit: 10,
          },
        },
      });
      expect(discovery.success).toBe(true);
      const invoked = await transport.invokeServerRequest({
        id: "request-invoke",
        method: "item/tool/call",
        params: {
          threadId: state.threadId,
          turnId,
          callId: "call-invoke",
          tool: "invoke_discovered_capability",
          arguments: { operationId: "list_agents", input: {} },
        },
      });
      gatewayResult = JSON.parse(
        String(
          (invoked.contentItems as Array<Record<string, unknown>>)[0]?.text,
        ),
      ) as Record<string, unknown>;
    };

    await session.sendMessage("Exercise the lazy discovery gateway.");

    expect(gatewayResult).toMatchObject({
      callId: "call-invoke",
      operationId: "invoke_discovered_capability",
      ok: true,
    });
    expect(
      session
        .snapshot()
        .evidence.filter((entry) => entry.kind === "tool_call")
        .map((entry) => entry.data.operationId),
    ).toContain("list_agents");
    await service.shutdown(session.id);
  });

  it("returns typed mock results to the same multi-turn Codex thread without Paperclip network calls", async () => {
    const state = providerState();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({
      runId: "run-live-tool-loop",
      sessionId: "session-live-tool-loop",
      requestedModel: "gpt-5.4-mini-2026-03-17",
    });

    const first = await session.sendMessage("Please report progress on this mock issue.");
    const second = await session.sendMessage("What did the prior tool result say?");

    expect(first.assistantText).toContain("stateRevision");
    expect(second.assistantText).toContain("stateRevision");
    expect(first.snapshot.providerThreadId).toBe(second.snapshot.providerThreadId);
    expect(state.attachments).toHaveLength(1);
    expect(second.snapshot.providerRunBinding).toEqual(state.attachments[0]);
    expect(second.snapshot.usageLedger!.slice(-2)).toMatchObject([
      { providerRequests: 1, inputTokens: 100, outputTokens: 10 },
      { providerRequests: 1, inputTokens: 100, outputTokens: 10 },
    ]);
    expect(first.snapshot.providerModel).toEqual({ id: "gpt-eval-test", provider: "openai" });
    expect(first.snapshot.config.requestedModel).toBe("gpt-5.4-mini-2026-03-17");
    expect(
      state.transports[0]?.requests.find((entry) => entry.method === "thread/start")?.params.model,
    ).toBe("gpt-5.4-mini-2026-03-17");
    expect(session.mockState().comments.at(-1)?.body).toBe(
      "Progress persisted through the live Codex tool loop.",
    );
    expect(first.snapshot.evidence.some((entry) => entry.kind === "tool_call")).toBe(true);
    expect(first.snapshot.evidence.some((entry) => entry.kind === "tool_result")).toBe(true);
    expect(first.snapshot.networkEvidence).toEqual({
      realPaperclipRequests: 0,
      childPaperclipEnvironmentKeys: [],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    await service.shutdown(session.id);
  });

  describe("Cursor partial usage notice capture", () => {
    function notice(threadId: string, turnId: string): CodexRpcNotification {
      const canonical = persistedCursorUsageNotice({}, {
        lastRequestId: "request-1", cursorPromptReceipt: {
          request_id: "request-1", receipt: {
            schema: "paperclip.cursor.native-usage.v1", source: "native_turn_ended",
            promptId: "12345678-1234-1234-1234-123456789abc", completeness: "partial",
            reasons: ["native_counter_semantics_unverified", "child_run_attribution_unverified"],
            observations: [
              { invocationId: "invocation-1", role: "parent", nativeRun: 1, sequence: 1, counters: { inputTokens: 12, outputTokens: 3 } },
              { invocationId: "invocation-2", role: "child", nativeRun: 1, sequence: 1, counters: { cacheReadTokens: 2, cacheWriteTokens: 4, reasoningTokens: 1 } },
            ],
            limits: { maxObservations: 64, maxInvocations: 64, maxBytes: 16384 }, truncated: false,
          },
        },
      }, "request-1", "cursor", `${turnId}:cursor-native-usage`)!;
      // Rust keeps payload.noticeId but replaces the display wrapper itemId
      // with its durable authority item (durable/state.rs, runnerd transport).
      return { method: "paperclip/canonicalProviderEvent", params: { threadId, turnId, ...canonical, itemId: "item_lab_fixture" } };
    }
    const retained = (snapshot: CapabilityLiveSessionSnapshot) => snapshot.evidence.filter(entry =>
      entry.kind === "provider_event" && entry.data.canonical === true && entry.data.event === "provider.notice.recorded");

    it("persists and reloads bounded parent/child observations without authoritative usage", async () => {
      const state = providerState(); state.omitReadUsage = true;
      state.onUsage = (queue, turnId) => {
        queue.push(notice(state.threadId, turnId));
        queue.push({ method: "turn/completed", params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } } });
      };
      const directory = await mkdtemp(join(tmpdir(), "cursor-usage-checkpoint-"));
      const binding = { sessionId: "cursor-usage-session", runId: "cursor-usage-run", companyId: "company-1", actorId: "actor-1", taskId: "task-1" };
      const store = new DurableCapabilityLiveSessionStore({ directory, binding });
      const service = new CapabilityLiveSessionService({ store, transportFactory: fakeTransportFactory(state), transportOptions: { acpxCandidateProfile: "cursor" } });
      const session = await service.create({ ...binding, provider: "acpx", acpxAgent: "cursor", requestedModel: "exact-model" });
      try {
        const result = await session.sendMessage("Orient to this task.");
        expect(result.status).toBe("completed");
        const rows = retained(result.snapshot);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.turnId).toBe(result.turnId);
        expect(rows[0]?.data.itemId).toBe("item_lab_fixture");
        expect((rows[0]?.data.payload as Record<string, unknown>).noticeId).toBe(`${result.turnId}:cursor-native-usage`);
        expect(rows[0]?.data.payload).toEqual(notice(state.threadId, result.turnId).params.payload);
        expect(result.snapshot.usageLedger).toEqual([]);
        expect(result.snapshot.usageUnavailable).toEqual([expect.objectContaining({ tokenUsage: null, costNanodollars: null, reason: "provider_did_not_report_usage" })]);
        expect(retained((await store.load(session.id))!)).toEqual(rows);
        await service.shutdown(session.id);
        const reloadedStore = new DurableCapabilityLiveSessionStore({ directory, binding });
        expect(retained((await reloadedStore.load(session.id))!)).toEqual(rows);
      } finally {
        await service.shutdown(session.id);
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("keeps terminal settlement durable after an optional diagnostic save fails", async () => {
      const state = providerState(); state.omitReadUsage = true;
      state.onUsage = (queue, turnId) => {
        queue.push(notice(state.threadId, turnId));
        queue.push({ method: "turn/completed", params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } } });
      };
      const delegate = new InMemoryCapabilityLiveSessionStore();
      let rejectedDiagnosticSaves = 0;
      const store: CapabilityLiveSessionStore = {
        load: id => delegate.load(id),
        delete: id => delegate.delete(id),
        save: async snapshot => {
          if (retained(snapshot).length > 0 && rejectedDiagnosticSaves === 0) {
            rejectedDiagnosticSaves++;
            throw new Error("transient optional diagnostic save failure");
          }
          await delegate.save(snapshot);
        },
      };
      const service = new CapabilityLiveSessionService({ store, transportFactory: fakeTransportFactory(state), transportOptions: { acpxCandidateProfile: "cursor" } });
      const session = await service.create({ provider: "acpx", acpxAgent: "cursor", requestedModel: "exact-model" });
      try {
        const result = await session.sendMessage("Orient to this task.");
        expect(rejectedDiagnosticSaves).toBe(1);
        expect(result.status).toBe("completed");
        const saved = (await store.load(session.id))!;
        expect(saved.terminalTurns).toContainEqual(expect.objectContaining({ turnId: result.turnId, status: "completed" }));
        expect(retained(saved)).toEqual(retained(result.snapshot));
        expect(retained(saved)).toHaveLength(1);
        expect(saved.usageLedger).toEqual([]);
        expect(saved.usageUnavailable).toHaveLength(1);
      } finally { await service.shutdown(session.id); }
    });

    const malformedNotices: Array<(params: Record<string, any>, payload: Record<string, any>) => void> = [
      params => { params.threadId = "foreign-thread"; },
      params => { params.turnId = "previous-turn"; },
      params => { delete params.turnId; },
      params => { params.itemId = "raw private identity with spaces"; },
      params => { params.unexpected = "SECRET_CANARY"; },
      (_params, payload) => { payload.noticeId = "raw private identity with spaces"; },
      (_params, payload) => { payload.noticeId = "x".repeat(161); },
      (_params, payload) => { delete payload.noticeId; },
      (_params, payload) => { payload.unexpected = "SECRET_CANARY"; },
      (_params, payload) => { payload.summary = "SECRET_CANARY"; },
      (_params, payload) => { payload.details.push({ name: "rawProviderText", value: "SECRET_CANARY" }); },
      (_params, payload) => { payload.details.push(payload.details[0]); },
      (_params, payload) => { payload.details[1].value = "native_counter_semantics_unverified, SECRET_CANARY"; },
      (_params, payload) => { payload.details[3].value = "{"; },
      (_params, payload) => { payload.details[3].value = "x".repeat(4001); },
      (_params, payload) => { payload.details[3].value = JSON.stringify([{ invocationId: "invocation-1", role: "parent", nativeRun: 1, sequence: 1, counters: { inputTokens: -1 } }]); },
      (_params, payload) => { payload.details[3].value = JSON.stringify([{ invocationId: "invocation-1", role: "parent", nativeRun: 1, sequence: 1, counters: { inputTokens: 1, rawText: "SECRET_CANARY" } }]); },
      (_params, payload) => { const values = JSON.parse(payload.details[3].value); values[1] = values[0]; payload.details[3].value = JSON.stringify(values); },
      (_params, payload) => { const values = JSON.parse(payload.details[3].value); values[1].invocationId = values[0].invocationId; values[1].sequence = 2; payload.details[3].value = JSON.stringify(values); },
      (_params, payload) => { payload.details[3].name = "Native observations 2-3"; },
      (_params, payload) => { payload.details = Array.from({ length: 12 }, () => payload.details[0]); },
      (_params, payload) => { const values = JSON.parse(payload.details[3].value); values[0].counters.inputTokens = Number.MAX_SAFE_INTEGER + 1; payload.details[3].value = JSON.stringify(values); },
      (_params, payload) => { const values = JSON.parse(payload.details[3].value); values[0].rawText = "SECRET_CANARY"; payload.details[3].value = JSON.stringify(values); },
    ];
    it.each(malformedNotices.map((mutate, index) => ({ mutate, index })))("rejects malformed/foreign notice $index without poisoning settlement", async ({ mutate }) => {
      const state = providerState(); state.omitReadUsage = true;
      state.onUsage = (queue, turnId) => {
        const value = notice(state.threadId, turnId);
        mutate(value.params, value.params.payload as Record<string, any>);
        queue.push(value);
        queue.push({ method: "turn/completed", params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } } });
      };
      const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state), transportOptions: { acpxCandidateProfile: "cursor" } });
      const session = await service.create({ provider: "acpx", acpxAgent: "cursor", requestedModel: "exact-model" });
      try {
        const result = await session.sendMessage("Orient to this task.");
        expect(result.status).toBe("completed"); expect(retained(result.snapshot)).toEqual([]);
        expect(JSON.stringify(result.snapshot.evidence)).not.toContain("SECRET_CANARY");
        expect(result.snapshot.usageLedger).toEqual([]); expect(result.snapshot.usageUnavailable).toHaveLength(1);
      } finally { await service.shutdown(session.id); }
    });

    it.each([0, 64])("retains %i bounded observations, deduplicates notices and rejects stale turns", async count => {
      const state = providerState(); state.omitReadUsage = true;
      state.onUsage = (queue, turnId) => {
        queue.push(notice(state.threadId, "previous-turn"));
        const value = notice(state.threadId, turnId);
        const payload = value.params.payload as Record<string, any>;
        const observation = JSON.parse(payload.details[3].value)[0];
        payload.details = payload.details.slice(0, 3);
        if (count === 0) payload.details[1].value += ", native_terminal_not_observed";
        for (let offset = 0; offset < count; offset += 8) {
          payload.details.push({ name: `Native observations ${offset + 1}-${offset + 8}`, value: JSON.stringify(Array.from({ length: 8 }, (_, index) => ({ ...observation, invocationId: `invocation-${offset + index + 1}` }))) });
        }
        queue.push(value); queue.push(structuredClone(value));
        queue.push({ method: "turn/completed", params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } } });
      };
      const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state), transportOptions: { acpxCandidateProfile: "cursor" } });
      const session = await service.create({ provider: "acpx", acpxAgent: "cursor", requestedModel: "exact-model" });
      try {
        const result = await session.sendMessage("Orient to this task.");
        expect(result.status).toBe("completed"); expect(retained(result.snapshot)).toHaveLength(1);
        const payload = retained(result.snapshot)[0]!.data.payload as Record<string, any>;
        expect(payload.details.slice(3).flatMap((detail: { value: string }) => JSON.parse(detail.value))).toHaveLength(count);
        expect(result.snapshot.usageLedger).toEqual([]); expect(result.snapshot.usageUnavailable).toHaveLength(1);
      } finally { await service.shutdown(session.id); }
    });

    it.each(["pi", "copilot"] as const)("does not accept a Cursor receipt from %s", async acpxAgent => {
      const state = providerState(); state.omitReadUsage = true;
      state.onUsage = (queue, turnId) => {
        queue.push(notice(state.threadId, turnId));
        queue.push({ method: "turn/completed", params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } } });
      };
      const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state), transportOptions: { acpxCandidateProfile: acpxAgent } });
      const session = await service.create({ provider: "acpx", acpxAgent, ...(acpxAgent === "pi" ? { piThinkingLevel: "low" as const } : {}), requestedModel: acpxAgent === "pi" ? "openrouter/deepseek/deepseek-v4-flash-0731" : "exact-model" });
      try {
        const result = await session.sendMessage("Orient to this task.");
        expect(result.status).toBe("completed"); expect(retained(result.snapshot)).toEqual([]);
        expect(result.snapshot.usageLedger).toEqual([]);
      } finally { await service.shutdown(session.id); }
    });
  });

  it.each(["pi", "cursor", "copilot", "dsh"] as const)("retains a completed %s result with explicit unavailable usage and no fabricated receipt", async (acpxAgent) => {
    const state = providerState();
    state.omitReadUsage = true;
    state.assistantReply = "Upgrade your plan to continue";
    state.onUsage = (queue, turnId) => queue.push({
      method: "turn/completed",
      params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } },
    });
    const store = new InMemoryCapabilityLiveSessionStore();
    const service = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
      transportOptions: { acpxCandidateProfile: acpxAgent },
    });
    const session = await service.create({
      requestedModel: "explicit-test-model",
      provider: "acpx", acpxAgent, ...(acpxAgent === "pi" ? { piThinkingLevel: "low" as const } : {}),
    });
    const result = await session.sendMessage("Orient to this task.");
    expect(result.status).toBe("completed");
    expect(result.assistantText).toBe(state.assistantReply);
    expect(result.snapshot.usageLedger).toEqual([]);
    expect(result.snapshot.usageUnavailable).toEqual([{
      turnId: result.turnId,
      attemptId: result.snapshot.currentAttemptId,
      agent: acpxAgent,
      reason: "provider_did_not_report_usage",
      tokenUsage: null,
      costNanodollars: null,
      observedAt: expect.any(String),
    }]);
    expect(result.snapshot.authorizationRecords.filter((entry) => entry.phase !== "exposure")).toEqual([]);
    await service.shutdown(session.id);
    expect((await store.load(session.id))?.usageUnavailable).toEqual(result.snapshot.usageUnavailable);
    expect((await store.load(session.id))?.process?.runnerExited).toBe(true);
  });

  it("still rejects missing usage for a qualified provider", async () => {
    const state = providerState();
    state.omitReadUsage = true;
    state.onUsage = (queue, turnId) => queue.push({
      method: "turn/completed",
      params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } },
    });
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create();
    await expect(session.sendMessage("Orient to this task.")).rejects.toThrow("capability_live_usage_missing");
    expect(session.snapshot().usageLedger).toEqual([]);
    expect(session.snapshot().usageUnavailable).toBeUndefined();
    await service.shutdown(session.id);
  });

  it("streams normalized usage before terminal with cumulative fallback and explicit run deltas", async () => {
    const state = providerState();
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({
      runId: "run-live-usage-stream",
      sessionId: "session-live-usage-stream",
    });
    const events: CapabilityLiveTurnEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    await session.sendMessage("report cumulative usage");
    state.usageRunDelta = {
      requests: 2,
      inputTokens: 7,
      outputTokens: 3,
      cachedInputTokens: 1,
      reasoningTokens: 2,
      providerCostUsd: 0.004,
    };
    await session.sendMessage("report explicit run delta");
    unsubscribe();

    const usageEvents = events.filter(
      (event): event is Extract<CapabilityLiveTurnEvent, { kind: "usage" }> =>
        event.kind === "usage",
    );
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents[0]).toMatchObject({
      turnId: "turn-1",
      usage: {
        providerRequests: 1,
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 20,
        reasoningTokens: 2,
        costNanodollars: 0,
      },
    });
    expect(usageEvents[1]).toMatchObject({
      turnId: "turn-2",
      usage: {
        providerRequests: 2,
        inputTokens: 7,
        outputTokens: 3,
        cachedInputTokens: 1,
        reasoningTokens: 2,
        costNanodollars: 4_000_000,
      },
    });
    for (const usageEvent of usageEvents) {
      const usageIndex = events.indexOf(usageEvent);
      const terminalIndex = events.findIndex(
        (event) => event.kind === "terminal" && event.turnId === usageEvent.turnId,
      );
      expect(terminalIndex).toBeGreaterThan(usageIndex);
    }
    await service.shutdown(session.id);
  });

  it("does not add an overlapping token snapshot to raw response usage", async () => {
    const state = providerState();
    state.onUsage = (queue, turnId) => {
      queue.push({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: state.threadId,
          turnId,
          tokenUsage: { total: { inputTokens: 100, outputTokens: 10 } },
        },
      });
      queue.push({
        method: "rawResponse/completed",
        params: {
          threadId: state.threadId,
          turnId,
          usage: { inputTokens: 100, outputTokens: 10 },
        },
      });
      queue.push({
        method: "turn/completed",
        params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } },
      });
    };
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ runId: "run-overlap-usage", sessionId: "session-overlap-usage" });

    const result = await session.sendMessage("report overlapping usage");

    expect(result.snapshot.usageLedger).toHaveLength(1);
    expect(result.snapshot.usageLedger![0]).toMatchObject({
      providerRequests: 1,
      inputTokens: 100,
      outputTokens: 10,
    });
    await service.shutdown(session.id);
  });

  it("prefers a fresh thread read when a later turn omits usage notifications", async () => {
    const state = providerState();
    state.onUsage = (queue, turnId) => {
      if (state.nextTurn === 1) {
        queue.push({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: state.threadId,
            turnId,
            tokenUsage: { total: { inputTokens: 100, outputTokens: 10 } },
          },
        });
      }
      queue.push({
        method: "turn/completed",
        params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } },
      });
    };
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ runId: "run-read-fallback", sessionId: "session-read-fallback" });

    await session.sendMessage("report initial usage");
    const second = await session.sendMessage("omit usage notification");

    expect(second.snapshot.usageLedger).toMatchObject([
      { inputTokens: 100, outputTokens: 10 },
      { inputTokens: 100, outputTokens: 10 },
    ]);
    await service.shutdown(session.id);
  });

  it("uses a fresh thread read for a cost-only usage report", async () => {
    const state = providerState();
    state.onUsage = (queue, turnId) => {
      queue.push({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: state.threadId,
          turnId,
          tokenUsage: { total: { requests: 1, providerCostUsd: 0.25 } },
        },
      });
      queue.push({
        method: "turn/completed",
        params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } },
      });
    };
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ runId: "run-cost-only", sessionId: "session-cost-only" });

    const result = await session.sendMessage("report cost-only usage");

    expect(result.snapshot.usageLedger).toMatchObject([{
      providerRequests: 1,
      inputTokens: 100,
      outputTokens: 10,
      costNanodollars: 250_000_000,
    }]);
    await service.shutdown(session.id);
  });

  it("waits for all bounded late raw response receipts before committing usage", async () => {
    const state = providerState();
    state.onUsage = (queue, turnId) => {
      queue.push({
        method: "rawResponse/completed",
        params: {
          threadId: state.threadId,
          turnId,
          usage: { inputTokens: 40, outputTokens: 4 },
        },
      });
      queue.push({
        method: "turn/completed",
        params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } },
      });
      setTimeout(() => queue.push({
        method: "rawResponse/completed",
        params: {
          threadId: state.threadId,
          turnId,
          usage: { inputTokens: 60, outputTokens: 6 },
        },
      }), 25);
    };
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ runId: "run-late-usage", sessionId: "session-late-usage" });

    const result = await session.sendMessage("report late usage");

    expect(result.snapshot.usageLedger).toHaveLength(1);
    expect(result.snapshot.usageLedger![0]).toMatchObject({
      providerRequests: 2,
      inputTokens: 100,
      outputTokens: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(session.snapshot().usageLedger).toEqual(result.snapshot.usageLedger);
    await service.shutdown(session.id);
  });

  it("combines explicit per-turn tokens with cumulative cost", async () => {
    const state = providerState();
    state.onUsage = (queue, turnId) => {
      const firstTurn = state.nextTurn === 1;
      queue.push({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: state.threadId,
          turnId,
          tokenUsage: {
            total: {
              requests: state.nextTurn,
              providerCostUsd: firstTurn ? 0.25 : 0.4,
            },
            runDeltaAvailable: true,
            runDelta: {
              requests: 1,
              inputTokens: firstTurn ? 12 : 7,
              outputTokens: firstTurn ? 4 : 3,
              providerCostUsd: 0,
            },
          },
        },
      });
      queue.push({
        method: "turn/completed",
        params: { threadId: state.threadId, turn: { id: turnId, status: "completed" } },
      });
    };
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ runId: "run-mixed-usage", sessionId: "session-mixed-usage" });

    await session.sendMessage("report first mixed usage");
    const second = await session.sendMessage("report second mixed usage");

    expect(second.snapshot.usageLedger).toMatchObject([
      {
        providerRequests: 1,
        inputTokens: 12,
        outputTokens: 4,
        costNanodollars: 250_000_000,
      },
      {
        providerRequests: 1,
        inputTokens: 7,
        outputTokens: 3,
        costNanodollars: 150_000_000,
      },
    ]);
    await service.shutdown(session.id);
  });

  it("does not let a settled terminal replay resolve the next turn", async () => {
    const state = providerState();
    const service = new CapabilityLiveSessionService({
      transportFactory: fakeTransportFactory(state),
    });
    const session = await service.create({
      runId: "run-live-late-terminal",
      sessionId: "session-live-late-terminal",
    });
    const first = await session.sendMessage("Remember this response.");
    state.onTurnStart = async () => {
      state.transports.at(-1)?.notificationsQueue.push({
        method: "turn/completed",
        params: {
          threadId: state.threadId,
          turn: { id: first.turnId, status: first.status },
        },
      });
      state.onTurnStart = undefined;
    };

    const second = await session.sendMessage("Return the remembered response.");

    expect(second.turnId).not.toBe(first.turnId);
    expect(second.assistantText).toContain("Same thread remembers");
    expect(second.snapshot.terminalTurns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ turnId: first.turnId, status: first.status }),
        expect.objectContaining({ turnId: second.turnId, status: "completed" }),
      ]),
    );
    await service.shutdown(session.id);
  });

  it("restores transcript, mock state, and pending interactions before resuming the same Codex thread", async () => {
    const state = providerState();
    const store = new InMemoryCapabilityLiveSessionStore();
    const firstService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const first = await firstService.create({
      runId: "run-live-resume",
      sessionId: "session-live-resume",
      capabilities: ["control_plane:interactions"],
    });
    await first.sendMessage("Ask one structured question.");
    const pending = first.pendingInteractions()[0]!;

    const resumedService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const resumed = await resumedService.restore(first.id);
    expect(resumed.snapshot().providerThreadId).toBe("codex-thread-capability");
    expect(resumed.pendingInteractions()).toHaveLength(1);
    expect(resumed.snapshot().transcript).toEqual(first.snapshot().transcript);

    const continuation = await resumed.resolveInteraction({
      interactionId: pending.id,
      outcome: "answered",
      result: { path: "safe" },
    });
    expect(continuation.assistantText).toContain("semantic-interaction-result");
    expect(resumed.pendingInteractions()).toHaveLength(0);
    expect(resumed.mockState().interactions[0]?.result).toEqual({ path: "safe" });
    expect(state.transports[1]?.requests.map((entry) => entry.method)).toContain("thread/resume");
    await resumedService.shutdown(resumed.id);
    await firstService.shutdown(first.id);
  });

  it("stops active work and reset archives the prior authority while restoring clean mock state", async () => {
    const state = providerState();
    const store = new InMemoryCapabilityLiveSessionStore();
    const service = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const session = await service.create({
      runId: "run-live-reset",
      sessionId: "session-live-reset",
      provider: "opencode",
      requestedModel: "openrouter/deepseek/deepseek-v4-flash-0731",
    });
    const longTurn = session.sendMessage("Start a long turn.");
    await vi.waitFor(() => expect(session.snapshot().activeTurnId).not.toBeNull());
    await session.interrupt("bounded test interrupt");
    await expect(longTurn).resolves.toMatchObject({ status: "interrupted" });
    await session.sendMessage("Please report progress before reset.");

    const replacement = await service.reset(session.id);
    expect(replacement.id).not.toBe(session.id);
    expect(replacement.snapshot().authority.runId).not.toBe("run-live-reset");
    expect(replacement.mockState().comments).toHaveLength(0);
    expect(replacement.snapshot().authority.active).toBe(true);
    expect(replacement.snapshot().config).toMatchObject({
      provider: "opencode",
      driver: "opencode_server",
      requestedModel: "openrouter/deepseek/deepseek-v4-flash-0731",
    });
    expect(session.snapshot().authority.active).toBe(true);
    expect((await store.load(session.id))?.status).toBe("suspended");
    expect(state.transports[0]?.processInfo().exited).toBe(true);
    const stopped = await service.stop(replacement.id, "bounded test stop");
    expect(stopped.authority.active).toBe(true);
    expect(stopped.process?.runnerExited).toBe(true);
    expect((await store.load(replacement.id))?.status).toBe("suspended");
  });

  it.each([0, 650])("durably resumes a distinct attempt, preserves partial usage, and deduplicates the semantic effect (%i ms persistence delay)", async persistenceDelayMs => {
    const state = providerState();
    const directory = await mkdtemp(join(tmpdir(), "capability-live-durable-"));
    const binding = {
      sessionId: "session-governed-resume",
      runId: "run-governed-resume",
      companyId: "company-1",
      actorId: "actor-1",
      taskId: "task-1",
    };
    const firstStore = new DurableCapabilityLiveSessionStore({ directory, binding });
    const firstService = new CapabilityLiveSessionService({
      store: firstStore,
      transportFactory: fakeTransportFactory(state),
    });
    const first = await firstService.create({
      ...binding,
      attemptId: "attempt-killed",
      turnTimeoutMs: 500,
    });
    const save = firstStore.save.bind(firstStore);
    let delayed = false;
    const saveSpy = vi.spyOn(firstStore, "save").mockImplementation(async snapshot => {
      if (!delayed && JSON.parse(snapshot.mockState).comments.length > 0) {
        delayed = true;
        await realDelay(persistenceDelayMs);
      }
      await save(snapshot);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); saveSpy.mockRestore(); });
    state.holdAfterTool = true;
    let turnSettled = false;
    let turnFailure: unknown = null;
    const killedTurn = captureTurnRejection(first.sendMessage("Apply idempotent progress once.")).then((error) => {
      turnSettled = true;
      turnFailure = error;
      return error;
    });
    try {
      const deadline = performance.now() + 5_000;
      while (true) {
        await vi.advanceTimersByTimeAsync(0);
        const persisted = (await firstStore.load(binding.sessionId))?.mockState;
        if (persisted?.includes("Progress persisted through the live Codex tool loop.")) break;
        expect(performance.now(), "durable progress did not arrive").toBeLessThan(deadline);
        await realDelay(10);
      }
    } catch (error) {
      try {
        const summarize = (snapshot: CapabilityLiveSessionSnapshot | null) => {
          if (snapshot === null) return null;
          const mock = JSON.parse(snapshot.mockState);
          return {
            revision: snapshot.revision,
            status: snapshot.status,
            activeTurnId: snapshot.activeTurnId,
            mockRevision: mock.revision,
            comments: mock.comments.length,
            evidenceKinds: snapshot.evidence.slice(-8).map((entry) => entry.kind),
          };
        };
        const stored = await firstStore.load(binding.sessionId).catch(() => null);
        const diagnostics = {
          turnSettled,
          turnFailure: turnFailure instanceof Error
            ? { name: turnFailure.name, message: turnFailure.message.slice(0, 240) }
            : typeof turnFailure,
          requests: state.transports[0]?.requests.slice(-16).map((request) => request.method),
          memory: summarize(first.snapshot()),
          stored: summarize(stored),
        };
        if (error instanceof Error) error.message += `\nDurable progress diagnostics: ${JSON.stringify(diagnostics)}`;
      } catch (diagnosticError) {
        const diagnosticUnavailable = diagnosticError instanceof Error
          ? { name: diagnosticError.name, message: diagnosticError.message.slice(0, 240) }
          : { name: typeof diagnosticError };
        if (error instanceof Error) error.message += `\nDurable progress diagnostics unavailable: ${JSON.stringify(diagnosticUnavailable)}`;
      }
      throw error;
    }
    expect(turnSettled, "watchdog fired before durable progress was captured").toBe(false);
    await expect(first.recordUsage({
      receiptId: "provider-response-1",
      providerResponseId: "response-1",
      turnId: "turn-1",
      providerCalls: 1,
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 40,
      reasoningTokens: 5,
      costNanodollars: 1_500,
    })).resolves.toBe("committed");
    await state.transports[0]?.close();
    await vi.advanceTimersByTimeAsync(500);
    await expect(killedTurn).resolves.toMatchObject({ message: expect.stringContaining("timed out") });
    vi.useRealTimers();

    // A new service models worker termination: it owns no in-memory session.
    const resumedService = new CapabilityLiveSessionService({
      store: new DurableCapabilityLiveSessionStore({ directory, binding }),
      transportFactory: fakeTransportFactory(state),
    });
    const resumed = await resumedService.resume({
      sessionId: binding.sessionId,
      attemptId: "attempt-resumed",
      resumeOf: "attempt-killed",
      // Only the killed attempt deliberately uses the short timeout. Allow
      // durable disk writes to complete during the resumed successful turn.
      turnTimeoutMs: 5_000,
    });
    expect(resumed.snapshot().providerThreadId).toBe(state.threadId);
    expect(resumed.snapshot().attempts).toMatchObject([
      { attemptId: "attempt-killed", status: "terminated", failureCode: "worker_terminated" },
      { attemptId: "attempt-resumed", resumeOf: "attempt-killed", status: "running" },
    ]);

    await expect(resumed.reconcileActiveTurn()).resolves.toMatchObject({
      turnId: "turn-1",
      status: "interrupted",
    });
    state.holdAfterTool = false;

    const duplicate = await resumed.sendMessage("Apply idempotent progress once.");
    expect(duplicate.assistantText).toContain('"disposition":"duplicate"');
    expect(resumed.mockState().comments).toHaveLength(1);
    await expect(resumed.recordUsage({
      receiptId: "provider-response-1",
      providerResponseId: "response-1",
      turnId: "turn-1",
      providerCalls: 1,
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 40,
      reasoningTokens: 5,
      costNanodollars: 1_500,
    })).resolves.toBe("duplicate");
    await resumed.recordUsage({
      receiptId: "provider-response-2",
      providerResponseId: "response-2",
      providerCalls: 1,
      inputTokens: 80,
      outputTokens: 10,
      costNanodollars: 1_000,
    });
    await resumed.completeAttempt("succeeded");

    const final = await firstStore.load(binding.sessionId);
    expect(final?.attempts).toMatchObject([
      { attemptId: "attempt-killed", status: "terminated" },
      { attemptId: "attempt-resumed", status: "succeeded" },
    ]);
    expect(final?.usageLedger).toHaveLength(3);
    expect(final && reconcileCapabilityLiveUsage(final)).toEqual({
      providerCalls: 3,
      providerRequests: 1,
      inputTokens: 280,
      outputTokens: 30,
      cachedInputTokens: 40,
      reasoningTokens: 5,
      costNanodollars: 2_500,
    });
  }, 15_000);

  it("does not raise an unhandled rejection when interrupt() outlasts the turn timeout during reconcileActiveTurn", async () => {
    const state = providerState();
    const store = new InMemoryCapabilityLiveSessionStore();
    const firstService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const first = await firstService.create({
      runId: "run-slow-interrupt-reconcile",
      sessionId: "session-slow-interrupt-reconcile",
      attemptId: "attempt-slow-interrupt-killed",
      turnTimeoutMs: 20,
    });
    state.holdAfterTool = true;
    const killedTurn = captureTurnRejection(first.sendMessage("Apply idempotent progress once."));
    await vi.waitFor(async () => {
      expect((await store.load(first.id))?.mockState).toContain("progress-governed-once");
    });
    await state.transports[0]!.close();
    await expect(killedTurn).resolves.toMatchObject({ message: expect.stringContaining("timed out") });

    const resumedService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const resumed = await resumedService.resume({
      sessionId: first.id,
      attemptId: "attempt-slow-interrupt-resumed",
      resumeOf: "attempt-slow-interrupt-killed",
    });

    // Make the fake transport's turn/interrupt reply outlast the 20 ms turn
    // timeout. reconcileActiveTurn() awaits interrupt() first, so the turn
    // waiter's timer can reject before interrupt() resolves. The rejection
    // handler must already be in place at that moment; otherwise Node
    // reports an unhandled rejection and Vitest fails the whole file, even
    // though the assertion below is correct.
    state.interruptDelayMs = 200;
    await expect(resumed.reconcileActiveTurn()).rejects.toThrow(/timed out/);
  });

  it("persists a resumed turnTimeoutMs override so a later resume that omits it keeps the value", async () => {
    const state = providerState();
    const store = new InMemoryCapabilityLiveSessionStore();
    const sessionId = "session-turn-timeout-persists";
    const firstService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    await firstService.create({
      runId: "run-turn-timeout-persists",
      sessionId,
      attemptId: "attempt-first",
    });

    const secondService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const secondResume = await secondService.resume({
      sessionId,
      attemptId: "attempt-second",
      resumeOf: "attempt-first",
      turnTimeoutMs: 5_000,
    });
    expect(secondResume.snapshot().config.turnTimeoutMs).toBe(5_000);
    expect((await store.load(sessionId))?.config.turnTimeoutMs).toBe(5_000);

    const thirdService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const thirdResume = await thirdService.resume({
      sessionId,
      attemptId: "attempt-third",
      resumeOf: "attempt-second",
    });
    expect(thirdResume.snapshot().config.turnTimeoutMs).toBe(5_000);
    expect((await store.load(sessionId))?.config.turnTimeoutMs).toBe(5_000);
  });

  it("replays only a durable duplicate after restore reconciles the provider turn as interrupted", async () => {
    const state = providerState();
    const store = new InMemoryCapabilityLiveSessionStore();
    const firstService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const first = await firstService.create({
      runId: "run-terminal-replay",
      sessionId: "session-terminal-replay",
      attemptId: "attempt-terminal-killed",
      turnTimeoutMs: 50,
    });
    state.holdAfterTool = true;
    const killedTurn = captureTurnRejection(first.sendMessage("Apply idempotent progress once."));
    await vi.waitFor(async () => {
      expect((await store.load(first.id))?.mockState).toContain("progress-governed-once");
    });
    await state.transports[0]!.close();
    await expect(killedTurn).resolves.toMatchObject({ message: expect.stringContaining("timed out") });
    state.turns.set("turn-1", "interrupted");

    const resumedService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    const resumed = await resumedService.resume({
      sessionId: first.id,
      attemptId: "attempt-terminal-resumed",
      resumeOf: "attempt-terminal-killed",
    });
    expect(resumed.snapshot()).toMatchObject({
      activeTurnId: null,
      providerThreadId: state.threadId,
      terminalTurns: [
        {
          turnId: "turn-1",
          status: "interrupted",
          reconciledByAttemptId: "attempt-terminal-resumed",
        },
      ],
    });

    const replay = await state.transports[1]!.invokeServerRequest({
      id: "request-turn-1:deterministic-resume-replay",
      method: "item/tool/call",
      params: {
        threadId: state.threadId,
        turnId: "turn-1",
        callId: "call-turn-1:deterministic-resume-replay",
        tool: "report_progress",
        arguments: {
          idempotencyKey: "progress-governed-once",
          body: "Progress persisted through the live Codex tool loop.",
        },
      },
    });
    expect(replay.success).toBe(true);
    expect(String((replay.contentItems as Array<Record<string, unknown>>)[0]?.text)).toContain(
      '\"disposition\":\"duplicate\"',
    );
    expect(resumed.mockState().comments).toHaveLength(1);
    expect(resumed.mockState().idempotency).toHaveLength(1);
    const replayedSnapshot = resumed.snapshot();
    expect(replayedSnapshot.terminalTurns).toEqual([
      expect.objectContaining({ turnId: "turn-1", status: "interrupted" }),
      expect.objectContaining({
        turnId: "turn-1:durable-duplicate-replay",
        status: "completed",
        reconciledByAttemptId: "attempt-terminal-resumed",
      }),
    ]);
    expect(replayedSnapshot.evidence.filter((entry) => entry.kind === "tool_result")).toHaveLength(2);
    const receipts = replayedSnapshot.evidence.filter((entry) => entry.kind === "tool_result");
    expect(receipts.map((entry) => (entry.data.result as Record<string, unknown>).ok)).toEqual([true, true]);
    expect(receipts.map((entry) => (
      ((entry.data.result as Record<string, unknown>).result as Record<string, unknown>).disposition
    ))).toEqual(["applied", "duplicate"]);
    expect(receipts.every((entry) => (
      Number(entry.data.beforeRevision) <= Number(entry.data.afterRevision)
    ))).toBe(true);
    expect(receipts.every((entry) => (
      Number((entry.data.result as Record<string, unknown>).stateRevision)
        === Number(entry.data.afterRevision)
    ))).toBe(true);
    expect(receipts.at(-1)?.data.afterRevision).toBe(resumed.mockState().revision);
    expect(state.transports[1]!.requests.some((request) => request.method === "turn/start")).toBe(false);

    const rejected = await state.transports[1]!.invokeServerRequest({
      id: "request-turn-1:new-key",
      method: "item/tool/call",
      params: {
        threadId: state.threadId,
        turnId: "turn-1",
        callId: "call-turn-1:new-key",
        tool: "report_progress",
        arguments: {
          idempotencyKey: "progress-new-effect",
          body: "This effect must not be applied.",
        },
      },
    });
    expect(rejected.success).toBe(false);
    expect(resumed.mockState().comments).toHaveLength(1);
    expect(resumed.mockState().idempotency).toHaveLength(1);
    expect(resumed.snapshot().evidence.filter((entry) => entry.kind === "tool_result")).toHaveLength(2);
    await resumed.completeAttempt("succeeded");
    expect((await store.load(resumed.id))?.attempts).toMatchObject([
      { attemptId: "attempt-terminal-killed", status: "terminated" },
      { attemptId: "attempt-terminal-resumed", status: "succeeded" },
    ]);
    await resumedService.shutdown(resumed.id, "terminal replay test complete");
  });

  it("fails closed for missing, corrupt, mismatched, and provider-drifted checkpoints", async () => {
    const directory = await mkdtemp(join(tmpdir(), "capability-live-fail-closed-"));
    const binding = {
      sessionId: "session-fail-closed",
      runId: "run-fail-closed",
      companyId: "company-1",
      actorId: "actor-1",
      taskId: "task-1",
    };
    const missingService = new CapabilityLiveSessionService({
      store: new DurableCapabilityLiveSessionStore({ directory, binding }),
      transportFactory: fakeTransportFactory(providerState()),
    });
    await expect(missingService.resume({
      sessionId: binding.sessionId,
      attemptId: "attempt-missing-resume",
      resumeOf: "attempt-missing",
    })).rejects.toThrow("capability_live_resume_checkpoint_missing");

    const state = providerState();
    const store = new DurableCapabilityLiveSessionStore({ directory, binding });
    const firstService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    await firstService.create({ ...binding, attemptId: "attempt-original" });
    const mismatched = new DurableCapabilityLiveSessionStore({
      directory,
      binding: { ...binding, taskId: "task-other" },
    });
    await expect(mismatched.load(binding.sessionId)).rejects.toThrow(
      "capability_live_checkpoint_binding_mismatch",
    );

    state.providerSessionId = "codex-provider-drifted";
    const driftedService = new CapabilityLiveSessionService({
      store,
      transportFactory: fakeTransportFactory(state),
    });
    await expect(driftedService.resume({
      sessionId: binding.sessionId,
      attemptId: "attempt-drifted",
      resumeOf: "attempt-original",
    })).rejects.toThrow("capability_live_provider_session_drift");
    expect((await store.load(binding.sessionId))?.attempts?.at(-1)).toMatchObject({
      attemptId: "attempt-drifted",
      status: "failed",
      failureCode: "provider_recovery_failed",
    });

    const checkpointFile = join(directory, `${createHash("sha256").update(binding.sessionId).digest("hex")}.json`);
    const checkpoint = await readFile(checkpointFile, "utf8");
    await writeFile(checkpointFile, checkpoint.replace('"snapshotSha256":"', '"snapshotSha256":"corrupt-'));
    await expect(store.load(binding.sessionId)).rejects.toThrow("capability_live_checkpoint_corrupt");
  });

  it("still asserts a turn-timeout rejection after a delay longer than the turn timeout", async () => {
    const state = providerState();
    const service = new CapabilityLiveSessionService({ transportFactory: fakeTransportFactory(state) });
    const session = await service.create({ turnTimeoutMs: 50 });
    state.holdAfterTool = true;
    const heldTurn = captureTurnRejection(session.sendMessage("Apply idempotent progress once."));
    // This delay outlasts turnTimeoutMs, so the rejection settles before this
    // test attaches its own assertion. Vitest fails a file on an unhandled
    // rejection, so this test would fail the file on its own without a
    // handler already attached at the moment the turn promise was created.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(heldTurn).resolves.toMatchObject({ message: expect.stringContaining("timed out") });
  });

  it.skipIf(
    process.platform === "win32" || !existsSync(defaultCapabilityRunnerdBinary()),
  )(
    "terminates real runnerd after a durable receipt and resumes its exact provider thread",
    async ({ signal }) => {
      const directory = await mkdtemp(
        join(tmpdir(), "capability-live-real-runnerd-"),
      );
      const providerStatePath = join(directory, "provider-state.json");
      const fixture = fileURLToPath(
        new URL(
          "../../test/fixtures/fake-durable-codex-app-server.mjs",
          import.meta.url,
        ),
      );
      const binding = {
        sessionId: "session-real-runnerd-resume",
        runId: "run-real-runnerd-resume",
        companyId: "company-1",
        actorId: "actor-1",
        taskId: "task-1",
      };
      const store = new DurableCapabilityLiveSessionStore({ directory, binding });
      const transportOptions = {
        codexCommand: process.execPath,
        codexArgs: [fixture, providerStatePath],
        // Use the production close budget for this successful durable-close
        // proof. The killed first generation is interrupted explicitly below.
      };
      const firstService = new CapabilityLiveSessionService({
        store,
        transportOptions,
      });
      const first = await firstService.create({
        ...binding,
        workingDirectory: directory,
        attemptId: "attempt-real-killed",
        // The kill below ends this turn, so the timeout is only a backstop.
        // A short one races a loaded machine and settles the turn first,
        // which fails the assertion that the turn was still running when the
        // process died — the flake that starves this lane in CI.
        turnTimeoutMs: 60_000,
      });
      const observed = observeSavedEffect(store, {
        ...binding,
        turnId: "turn-1",
        body: "One durable governed effect.",
      });
      const killedTurn = captureTurnRejection(
        first.sendMessage("Apply the governed idempotent effect."),
      );
      let turnSettled = false;
      let turnOutcome: unknown;
      void killedTurn.then((outcome) => {
        turnSettled = true;
        turnOutcome = outcome;
      });
      let resumedService: CapabilityLiveSessionService | null = null;
      try {
        // Observe the actual completed durable write, not a polling clock started
        // before admission. The provider's 2s timer and this test's deadline still
        // reject the wait if no effect arrives; neither deadline is extended.
        await waitForSavedEffect(observed.saved, killedTurn, signal);
        const checkpoint = await store.load(binding.sessionId);
        expect(checkpoint?.mockState).toContain("One durable governed effect.");
        expect(checkpoint?.activeTurnId).toBe("turn-1");
        expect(checkpoint?.process?.runnerPid).not.toBeNull();
        expect(checkpoint?.process?.codexPid).not.toBeNull();
        await first.recordUsage({
          receiptId: "real-response-1",
          providerResponseId: "fixture-response-1",
          turnId: "turn-1",
          providerCalls: 1,
          inputTokens: 10,
          outputTokens: 2,
          costNanodollars: 100,
        });
        const killedCheckpoint = await store.load(binding.sessionId);
        const runnerPid = killedCheckpoint?.process?.runnerPid;
        expect(runnerPid).toBeTypeOf("number");
        expect(
          turnSettled,
          `Turn settled before the intentional SIGKILL: ${String(turnOutcome)}`,
        ).toBe(false);
        process.kill(runnerPid!, "SIGKILL");
        await expect(killedTurn).resolves.toBeInstanceOf(Error);

        resumedService = new CapabilityLiveSessionService({
          store: new DurableCapabilityLiveSessionStore({ directory, binding }),
          transportOptions,
        });
        const resumed = await resumedService.resume({
          sessionId: binding.sessionId,
          attemptId: "attempt-real-resumed",
          resumeOf: "attempt-real-killed",
          // Smaller than this test's own timeout, so a stalled turn reports
          // which turn stalled instead of surfacing only as a bare test timeout.
          turnTimeoutMs: 10_000,
        });
        expect(resumed.snapshot().providerThreadId).toBe(
          "thread-durable-runnerd",
        );
        const reconciled = await resumed.reconcileActiveTurn();
        if (reconciled === null)
          throw new Error("checkpointed turn was not reconciled");
        // Recovery may observe the provider's authoritative completion before
        // the controller's interrupt wins the race; either terminal settles the
        // exact checkpointed turn without replaying its governed effect.
        expect(["completed", "interrupted"]).toContain(reconciled.status);
        const duplicate = await resumed.sendMessage(
          "Apply the governed idempotent effect again.",
        );
        expect(duplicate.assistantText).toContain("duplicate");
        expect(resumed.mockState().comments).toHaveLength(1);
        await resumed.completeAttempt("succeeded");
        const final = await store.load(binding.sessionId);
        expect(final?.attempts).toMatchObject([
          { attemptId: "attempt-real-killed", status: "terminated" },
          {
            attemptId: "attempt-real-resumed",
            status: "succeeded",
            resumeOf: "attempt-real-killed",
          },
        ]);
        expect(final?.usageLedger).toHaveLength(2);
        expect(final?.terminalTurns).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              turnId: "turn-1",
              status: reconciled.status,
            }),
            expect.objectContaining({ turnId: "turn-2", status: "completed" }),
          ]),
        );
      } finally {
        try {
          // Once resumed, that service owns the newest checkpoint. The killed
          // generation must not write its stale snapshot over the new owner.
          const results = await Promise.allSettled([
            (resumedService ?? firstService).shutdown(
              binding.sessionId,
              "test complete",
            ),
            killedTurn,
          ]);
          for (const result of results)
            if (result.status === "rejected") throw result.reason;
        } finally {
          observed.restore();
        }
      }
    },
    // CI exercises two real process generations here and can exceed the unit default under load.
    30_000,
  );
});
