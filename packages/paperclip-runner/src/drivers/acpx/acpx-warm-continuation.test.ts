import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type {
  AcpAgentRegistry,
  AcpRuntime,
  AcpRuntimeHandle,
  AcpRuntimeOptions,
  AcpSessionStore,
} from "acpx/runtime";
import { describe, expect, it, vi } from "vitest";

import { openQualifiedAcpxRuntime } from "./acpx-runtime-adapter.js";
import { COPILOT_AGENT_MODE } from "./copilot-policy.js";
import type { VerifiedAcpxCommandLease } from "./installation-integrity.js";
import { kimiInstructionBinding } from "./kimi-instructions.js";
import { resolveQualifiedAcpxProfile, type QualifiedAcpxAgent } from "./qualified-profiles.js";
import type { AcpxRuntimePortOpenOptions } from "./runtime-host.js";

const HANDLE: AcpRuntimeHandle = {
  sessionKey: "warm-session-key",
  backend: "acpx",
  runtimeSessionName: "warm-runtime-name",
  cwd: "/workspace",
  acpxRecordId: "record-warm-1",
  backendSessionId: "backend-warm-1",
  agentSessionId: "agent-warm-1",
};

type FakeChildProcess = ChildProcess & { exitCode: number | null; signalCode: NodeJS.Signals | null };

function fakeChild(): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  Object.defineProperties(child, {
    exitCode: { value: null, writable: true },
    signalCode: { value: null, writable: true },
  });
  child.kill = vi.fn(() => {
    child.signalCode = "SIGTERM";
    queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
    return true;
  });
  return child;
}

const DEFAULT_MODEL_BY_AGENT: Record<Exclude<QualifiedAcpxAgent, "antigravity">, string> = {
  claude: "claude-sonnet-5",
  codex: "gpt-5.6-sol",
  copilot: "claude-sonnet-4.6",
  cursor: "composer-2",
  grok: "grok-4.3-beta",
  kimi: "kimi-k2.5",
  pi: "anthropic/claude-sonnet-4-6",
};

function makeHarnessFixture(agent: Exclude<QualifiedAcpxAgent, "antigravity">) {
  const model = DEFAULT_MODEL_BY_AGENT[agent];
  const profile = resolveQualifiedAcpxProfile(agent, model);
  let spawns = 0;
  let created!: AcpRuntimeOptions;
  let activeTurnResolve: (() => void) | null = null;
  const child = fakeChild();
  const command: VerifiedAcpxCommandLease = {
    spawn: vi.fn(() => {
      spawns += 1;
      return child;
    }),
    close: vi.fn(async () => undefined),
  };
  let promptRpcId = 100;
  type WireMessage = Parameters<NonNullable<AcpRuntimeOptions["onAcpMessage"]>>[1];
  let guard: ReturnType<NonNullable<AcpRuntimeOptions["protocolGuardFactory"]>> | undefined;
  const emitWire = (direction: "inbound" | "outbound", value: WireMessage) => {
    guard?.(direction, value);
    created.onAcpMessage?.(direction, value);
  };
  const kimiBinding = agent === "kimi" ? kimiInstructionBinding("") : null;
  const runtime: AcpRuntime & { requestExtension: ReturnType<typeof vi.fn> } = {
    ensureSession: vi.fn(async () => {
      created.spawnAgent?.({ command: "ignored", args: ["--acp"], options: {} });
      guard = created.protocolGuardFactory?.();
      emitWire("outbound", {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          ...(created.clientCapabilities ? { clientCapabilities: created.clientCapabilities } : {}),
        },
      });
      emitWire("inbound", {
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 1,
          ...(agent === "claude"
            ? {
                _meta: { jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } } },
              }
            : {}),
        },
      });
      emitWire("outbound", {
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: "/workspace" },
      });
      emitWire("inbound", {
        jsonrpc: "2.0",
        id: 2,
        result: {
          sessionId: HANDLE.backendSessionId,
          models: { currentModelId: profile.reportedModelId, availableModels: [{ modelId: profile.reportedModelId }] },
          modes:
            agent === "pi"
              ? { currentModeId: "high", availableModes: [{ id: "high" }] }
              : agent === "copilot"
                ? { currentModeId: COPILOT_AGENT_MODE }
                : undefined,
          configOptions: [
            { id: "model", currentValue: profile.reportedModelId },
            ...(agent === "pi" ? [{ id: "thought_level", currentValue: "high" }] : []),
            ...(agent === "copilot"
              ? [
                  { id: "mode", currentValue: COPILOT_AGENT_MODE },
                  { id: "allow_all", currentValue: "off" },
                ]
              : []),
          ],
          ...(kimiBinding
            ? {
                _meta: {
                  paperclipKimiInstructions: {
                    schema: "paperclip.kimi.instructions.v1",
                    digest: kimiBinding.digest,
                    byteLength: kimiBinding.byteLength,
                    sessionId: HANDLE.backendSessionId,
                    effectiveDigest: kimiBinding.digest,
                    effectiveByteLength: kimiBinding.byteLength,
                  },
                },
              }
            : {}),
        },
      });
      return HANDLE;
    }),
    startTurn: vi.fn((input) => {
      const id = ++promptRpcId;
      emitWire("outbound", {
        jsonrpc: "2.0",
        id,
        method: "session/prompt",
        params: { sessionId: HANDLE.backendSessionId, prompt: [{ type: "text", text: input.text }] },
      });
      let finishEvents!: () => void;
      const eventsDone = new Promise<void>((resolve) => {
        finishEvents = resolve;
      });
      let finishResult!: () => void;
      const resultDone = new Promise<void>((resolve) => {
        finishResult = resolve;
      });
      activeTurnResolve = () => {
        emitWire("inbound", {
          jsonrpc: "2.0",
          id,
          result: { stopReason: "end_turn" },
        });
        finishEvents();
      };
      return {
        requestId: input.requestId,
        promptStarted: Promise.resolve(),
        events: (async function* () {
          await eventsDone;
          queueMicrotask(finishResult);
        })(),
        result: resultDone.then(() => ({ status: "completed" as const, stopReason: "end_turn" })),
        cancel: async () => {
          finishEvents();
          finishResult();
        },
        closeStream: async () => undefined,
      };
    }),
    runTurn: vi.fn(),
    getStatus: vi.fn(async () => ({ summary: "ready" })),
    setConfigOption: vi.fn(async (input) => {
      emitWire("outbound", {
        jsonrpc: "2.0",
        id: 3,
        method: "session/set_config_option",
        params: { sessionId: HANDLE.backendSessionId, configId: input.key, value: input.value },
      });
      emitWire("inbound", {
        jsonrpc: "2.0",
        id: 3,
        result: {
          modes: agent === "pi" ? { currentModeId: "high", availableModes: [{ id: "high" }] } : undefined,
          configOptions: [{ id: input.key, currentValue: input.value }],
        },
      });
    }),
    setMode: vi.fn(async (input) => {
      emitWire("outbound", {
        jsonrpc: "2.0",
        id: 4,
        method: "session/set_mode",
        params: { sessionId: HANDLE.backendSessionId, modeId: input.mode },
      });
      emitWire("inbound", {
        jsonrpc: "2.0",
        id: 4,
        result: {
          modes: { currentModeId: input.mode, availableModes: [{ id: input.mode }] },
          configOptions: [{ id: "thought_level", currentValue: input.mode }],
        },
      });
    }),
    requestExtension: vi.fn(async () => ({ status: "queued" })),
    cancel: vi.fn(),
    close: vi.fn(async () => undefined),
  };

  const options: AcpxRuntimePortOpenOptions = {
    command,
    profile,
    cwd: "/workspace",
    stateDirectory: "/tmp/acpx-warm-state",
    providerSessionKey: `warm-${agent}`,
    permissionMode: "approve-reads",
    permissionPolicy: { autoApprove: ["read"], defaultAction: "escalate" },
    ...(agent === "pi" ? { piThinkingLevel: "high" as const } : {}),
    ...(agent === "copilot" || agent === "cursor" || agent === "kimi" || agent === "pi" ? { readOnly: false } : {}),
    ...(agent === "claude"
      ? {
          clientCapabilities: {
            _meta: { jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } } },
          },
        }
      : {}),
    launchEnvironment: { PATH: "/usr/bin:/bin" },
    credentialFenceFds: [42, 43] as const,
    activateCredentialFenceOwner: async () => undefined,
    systemInstructions: agent === "kimi" || agent === "cursor" ? "" : "Stay warm.",
    mcpServers: [],
    retainFailedAdmissionCleanup: vi.fn(),
  };

  const registry = (): AcpAgentRegistry => ({ resolve: vi.fn(), list: vi.fn() });
  const store = (): AcpSessionStore => ({ load: vi.fn(async () => undefined), save: vi.fn(async () => undefined) });

  return {
    options,
    runtime,
    getCreated: () => created,
    getSpawns: () => spawns,
    completeActiveTurn: () => activeTurnResolve?.(),
    open: () =>
      openQualifiedAcpxRuntime(options, {
        createRegistry: registry,
        createStore: store,
        createRuntime: (opts) => {
          created = opts;
          return runtime;
        },
        awaitProviderOwnership: async () => undefined,
        awaitProviderExit: (spawnedChild) =>
          new Promise<void>((resolve) => spawnedChild.once("exit", () => resolve())),
      }),
  };
}

describe("ACPX warm in-process continuation across all qualified adapter harnesses", () => {
  it.each(["grok", "copilot", "kimi", "pi", "claude", "codex"] as const)(
    "keeps %s warm in-process across quiet turns with backgroundTaskState { live: 0 } and 0 extra spawns",
    async (agent) => {
      const fixture = makeHarnessFixture(agent);
      const port = await fixture.open();
      try {
        expect(fixture.getSpawns()).toBe(1);
        if (agent !== "claude") {
          expect(port.backgroundTaskState?.()).toEqual({ live: 0 });
        }

        const turn1 = port.startTurn({ requestId: "run-1:turn-1", text: "First quiet turn." });
        expect(port.backgroundTaskState?.()).toBeNull();
        fixture.completeActiveTurn();
        for await (const _event of turn1.events) void _event;
        expect(await turn1.result).toMatchObject({ status: "completed" });
        expect(port.backgroundTaskState?.()).toEqual({ live: 0 });

        const turn2 = port.startTurn({ requestId: "run-2:turn-2", text: "Second warm turn." });
        await turn2.promptStarted;
        expect(port.backgroundTaskState?.()).toBeNull();
        fixture.completeActiveTurn();
        for await (const _event of turn2.events) void _event;
        expect(await turn2.result).toMatchObject({ status: "completed" });

        expect(fixture.getSpawns()).toBe(1);
        expect(fixture.runtime.ensureSession).toHaveBeenCalledOnce();
        expect(port.backgroundTaskState?.()).toEqual({ live: 0 });
      } finally {
        await port.close({ reason: "warm test complete" });
      }
      expect(port.backgroundTaskState?.()).toBeNull();
    },
  );

  it("switches Grok backgroundTaskState to null once a stray turn or backgrounded command occurs", async () => {
    const fixture = makeHarnessFixture("grok");
    const port = await fixture.open();
    try {
      const turn1 = port.startTurn({ requestId: "run-1:turn-1", text: "Turn with stray background event." });
      fixture.getCreated().onAcpMessage?.("inbound", {
        jsonrpc: "2.0",
        method: "_x.ai/queue/changed",
        params: { sessionId: HANDLE.backendSessionId, entries: [], runningPromptId: "task-completed-cmd1" },
      });
      fixture.completeActiveTurn();
      for await (const _event of turn1.events) void _event;
      expect(await turn1.result).toMatchObject({ status: "completed" });
      expect(port.backgroundTaskState?.()).toBeNull();
    } finally {
      await port.close({ reason: "grok dirty test complete" });
    }
  });
});
