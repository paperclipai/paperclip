#!/usr/bin/env node
import { parseOpenCodeReasoningMode } from "../drivers/opencode/reasoning-mode.js";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type {
  HarnessRuntimeRequestResolution,
  HarnessSession,
  PersistedHarnessSession,
} from "../contracts/harness-driver.js";
import { OpenCodeServerDriver, openCodeSessionNewestTurnPage } from "../drivers/opencode/opencode-server-driver.js";
import { parseNativeRuntimeContext } from "../contracts/runtime-context.js";
import {
  openCodeProxyCompletionContract,
  openCodeProxyTaskEnvelope,
  sameOpenCodeProxyCompletionContract,
} from "./opencode-proxy-task-envelope.js";
import {
  openCodeProxyCompactionNotification,
  openCodeProxyDelegationNotification,
  openCodeProxyItemNotification,
  openCodeProxyToolNotification,
  openCodeProxyTerminalNotification,
  shouldAnnounceOpenCodeProxyTurn,
  shouldForwardOpenCodeProxyItem,
} from "./opencode-proxy-events.js";
import { enqueueOpenCodeProxyInput, openCodeProxyCompletionFeedback } from "./opencode-proxy-input.js";
import { createOpenCodeFinishDiagnosticForwarder } from "./opencode-proxy-finish-diagnostics.js";
import { createBackpressuredFrameWriter, createOpenCodeProxyOutput } from "./opencode-proxy-output.js";
import { createOpenCodeProxyControllerRequests } from "./opencode-proxy-controller.js";
import {
  assertOpenCodeProxyCollaborationMode,
  openCodeProxyCollaborationModes,
} from "./opencode-proxy-collaboration-mode.js";
import { parseOpenCodeProxyPermissionMode } from "./opencode-proxy-permission-mode.js";
import {
  trustedOpenCodeLaunchBinding,
  withoutAmbientOpenCodeCommand,
} from "./opencode-proxy-command.js";
import { OpenCodeProxyUsageLedger, openCodeProxyContextUsage, openCodeProxyUpstreamUsage } from "./opencode-proxy-usage.js";
import { parseProviderPerformanceSpans, PROVIDER_PERFORMANCE_DIAGNOSTIC } from "../contracts/provider-performance.js";

type RpcMessage = {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let driver: OpenCodeServerDriver | null = null;
let session: HarnessSession | null = null;
let eventPump: Promise<void> | null = null;
let cwd = "";
let activeModel = "";
let activeTurnId: string | null = null;
let activeRunId = process.env.PAPERCLIP_RUN_ID ?? "runnerd-run";
// The contract the open session checks finish claims against. The launch
// environment and the launch parameters can belong to different runs: runnerd
// restores a saved session with its saved contract while its environment
// already names the run being attached.
let activeCompletionContract: ReturnType<typeof openCodeProxyCompletionContract> = undefined;
const announcedTurnIds = new Set<string>();
const launchBinding = trustedOpenCodeLaunchBinding(process.argv.slice(2));
const usageLedger = new OpenCodeProxyUsageLedger();

// runnerd reads this stream only after its controller acknowledges earlier
// events. Keep that backlog in a queue we control so an abandoned tool call
// can still be withdrawn before runnerd dispatches it.
const stdoutFrames = createBackpressuredFrameWriter(process.stdout);
const output = createOpenCodeProxyOutput((value, options) => stdoutFrames.write(value, options));
const send = output.send;

const controller = createOpenCodeProxyControllerRequests(send);
const requestController = controller.request;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function runtimeDirectory(): string {
  const configured = process.env.PAPERCLIP_OPENCODE_RUNTIME_DIR?.trim();
  if (!configured)
    throw new Error("PAPERCLIP_OPENCODE_RUNTIME_DIR is required");
  return resolve(configured);
}

async function open(
  params: Record<string, unknown>,
  resume: boolean,
): Promise<Record<string, unknown>> {
  if (session)
    return threadResponse(
      session.ids().providerSessionId ?? session.ids().driverSessionId,
    );
  cwd = resolve(text(params.cwd, process.cwd()));
  const model = text(params.model);
  if (!model.includes("/"))
    throw new Error("OpenCode proxy requires model in provider/model form");
  activeModel = model;
  const dynamicTools = Array.isArray(params.dynamicTools)
    ? params.dynamicTools.map(record)
    : [];
  const runtimeContextPath =
    process.env.PAPERCLIP_NATIVE_RUNTIME_CONTEXT_PATH?.trim();
  const runtimeContext = runtimeContextPath
    ? parseNativeRuntimeContext(
        JSON.parse(readFileSync(runtimeContextPath, "utf8")),
      )
    : null;
  const finishDiagnostics = createOpenCodeFinishDiagnosticForwarder(send);
  driver = new OpenCodeServerDriver({
    model,
    permissionMode: parseOpenCodeProxyPermissionMode(
      process.env.PAPERCLIP_OPENCODE_PERMISSION_MODE,
    ),
    command: launchBinding.command,
    commandFd: launchBinding.commandFd,
    commandLifecycle: launchBinding.commandLifecycle,
    runtimeDirectory: runtimeDirectory(),
    ...(process.env.PAPERCLIP_RUNNER_HARNESS_STATE_DIR
      ? { harnessStateDirectory: process.env.PAPERCLIP_RUNNER_HARNESS_STATE_DIR }
      : {}),
    environment: withoutAmbientOpenCodeCommand(process.env),
    runnerInstanceId:
      process.env.PAPERCLIP_RUNNER_INSTANCE_ID ?? "paperclip-runnerd-opencode",
    taskEnvelope: openCodeProxyTaskEnvelope(params),
    conversationMode:
      params.conversationMode === "prepared" ? "prepared" : "task",
    systemInstructions: text(
      params.baseInstructions,
      "Complete only the supplied task.",
    ),
    runtimeContext,
    dynamicTools,
    // The Runner ends the session when a provider calls a tool outside its
    // catalog, so offer exactly that catalog. An account test's is empty.
    addCompletionTools: !Array.isArray(params.dynamicTools),
    // Runner owns these calls until a durable result, cancellation, or lease
    // expiry. A shorter MCP deadline would leave an unknown effect pending.
    durableToolRequests: true,
    completionFeedback: openCodeProxyCompletionFeedback((method, params, signal) => requestController(method, params, true, signal)),
    dynamicToolHandler: async (call) =>
      requestController("item/tool/call", {
        threadId: session?.ids().driverSessionId ?? "opening",
        turnId: call.turnId,
        callId: call.callId,
        tool: call.tool,
        arguments: call.arguments,
      }, false, call.signal),
    onDiagnostic: (message) => {
      process.stderr.write(`[opencode] ${message}\n`);
      finishDiagnostics.diagnostic(message);
    },
    // runnerd gives this proxy its own process group. Keep `opencode serve` in
    // that same group so runnerd's TERM/KILL fallback cannot orphan it.
    isolateProcessGroup: false,
  });
  if (resume) {
    const threadId = text(params.threadId);
    const snapshot: PersistedHarnessSession = {
      driverKind: "opencode_server",
      driverSessionId: threadId,
      providerSessionId: threadId,
      runId: activeRunId,
      normalizedSessionId:
        process.env.PAPERCLIP_NORMALIZED_SESSION_ID ?? threadId,
      // runnerd keeps no snapshot of its own for this proxy, so the resumed
      // session is read from the directory runnerd launched it with.
      ...(process.env.PAPERCLIP_RUNNER_HARNESS_STATE_DIR
        ? { harnessStateDirectory: process.env.PAPERCLIP_RUNNER_HARNESS_STATE_DIR }
        : {}),
      activeTurnId: null,
      lastSourceSequence: 0,
    };
    const recovered = await driver.recoverSession(snapshot);
    if (!recovered.recovered || !recovered.session)
      throw new Error(recovered.reason ?? "OpenCode recovery failed");
    session = recovered.session;
  } else {
    session = await driver.openSession({
      runId: activeRunId,
      normalizedSessionId:
        process.env.PAPERCLIP_NORMALIZED_SESSION_ID ?? `runnerd-${Date.now()}`,
      workingDirectory: cwd,
    });
  }
  finishDiagnostics.bind(session.ids().driverSessionId);
  activeCompletionContract = openCodeProxyCompletionContract(params.completionContract);
  eventPump = pumpEvents(session);
  void eventPump.catch((error) => failProxy(error));
  return threadResponse(
    session.ids().providerSessionId ?? session.ids().driverSessionId,
  );
}

function threadResponse(id: string): Record<string, unknown> {
  return { thread: { id, sessionId: id, cwd }, model: activeModel };
}

function announceTurnStarted(opened: HarnessSession, turnId: string): void {
  if (!shouldAnnounceOpenCodeProxyTurn(announcedTurnIds, turnId)) return;
  send({
    method: "turn/started",
    params: {
      threadId: opened.ids().driverSessionId,
      turnId,
      turn: { id: turnId, status: "inProgress" },
    },
  });
}

async function pumpEvents(opened: HarnessSession): Promise<void> {
  for await (const event of opened.events()) {
    const payload = record(event.payload);
    const delegationActivity = openCodeProxyDelegationNotification({
      eventType: event.eventType,
      threadId: opened.ids().driverSessionId,
      turnId: event.turnId,
      payload,
    });
    const toolActivity = delegationActivity
      ? null
      : openCodeProxyToolNotification({
          eventType: event.eventType,
          threadId: opened.ids().driverSessionId,
          turnId: event.turnId,
          payload,
        });
    const compactionActivity = delegationActivity || toolActivity
      ? null
      : openCodeProxyCompactionNotification({
          eventType: event.eventType,
          threadId: opened.ids().driverSessionId,
          turnId: event.turnId,
          payload,
        });
    if (delegationActivity) {
      send(delegationActivity);
    } else if (toolActivity) {
      send(toolActivity);
    } else if (compactionActivity) {
      send(compactionActivity);
    } else if (event.eventType === "turn.started") {
      if (typeof event.turnId === "string")
        announceTurnStarted(opened, event.turnId);
    } else if (
      event.eventType === "item.started" ||
      event.eventType === "item.delta" ||
      event.eventType === "item.completed"
    ) {
      // The inner OpenCode driver publishes session-scoped model metadata as
      // an item before any turn exists. The outer Codex protocol facade emits
      // its own model item, so forwarding this unbound duplicate would quite
      // correctly trip the facade's strict turn-binding validator.
      if (
        !shouldForwardOpenCodeProxyItem({
          eventType: event.eventType,
          turnId: event.turnId,
          payload,
        })
      )
        continue;
      send(
        openCodeProxyItemNotification({
          eventType: event.eventType,
          threadId: opened.ids().driverSessionId,
          turnId: event.turnId,
          itemId: event.itemId,
          payload,
        }),
      );
      if (payload.kind === "usage") {
        const usage = {
          ...usageLedger.update({
            turnId: text(event.turnId),
            messageId: text(payload.usageMessageId),
            usage: payload.usage,
          }),
          ...openCodeProxyUpstreamUsage(payload.usage),
          ...openCodeProxyContextUsage(payload.usage),
        };
        send({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: opened.ids().driverSessionId,
            turnId: event.turnId,
            tokenUsage: usage,
          },
        });
      }
    } else if (event.eventType === "run.result.proposed") {
      send({
        method: "paperclip/runResult",
        params: {
          threadId: opened.ids().driverSessionId,
          turnId: event.turnId,
          itemId: event.itemId ?? "semantic-result",
          result: payload,
        },
      });
    } else if (event.eventType === "runtime_request.created") {
      const request = record(payload.request);
      const requestId = text(request.requestId);
      const turnId = text(
        request.turnId,
        text(event.turnId, activeTurnId ?? ""),
      );
      if (!requestId || !turnId || !opened.resolveRuntimeRequest) {
        throw new Error("OpenCode runtime request is not resolvable");
      }
      // Keep consuming OpenCode SSE while the controller waits for the user.
      // If the underlying provider disappears, the stream can then fail the
      // proxy and runnerd will expire the still-pending canonical request.
      void (async () => {
        const controllerResponse = record(
          await requestController("paperclip/runtimeRequest", {
            request,
          }),
        );
        await opened.resolveRuntimeRequest!({
          requestId,
          turnId,
          resolution: record(
            controllerResponse.resolution,
          ) as HarnessRuntimeRequestResolution,
        });
      })().catch((error) => failProxy(error));
    } else if (event.eventType === "run.attached") {
      // OpenCode can retain one provider session across governed runs. Usage
      // totals are run-scoped, so a new attachment must not inherit the prior
      // run's completed-turn ledger.
      usageLedger.reset();
    } else if (
      [
        "turn.completed",
        "turn.failed",
        "turn.interrupted",
        "turn.cancelled",
      ].includes(event.eventType)
    ) {
      if (typeof event.turnId === "string")
        usageLedger.completeTurn(event.turnId);
      send(
        openCodeProxyTerminalNotification({
          eventType: event.eventType as
            | "turn.completed"
            | "turn.failed"
            | "turn.interrupted"
            | "turn.cancelled",
          threadId: opened.ids().driverSessionId,
          turnId: event.turnId,
          payload,
        }),
      );
      activeTurnId = null;
    } else if (event.eventType === "harness.diagnostic") {
      if (payload.code === PROVIDER_PERFORMANCE_DIAGNOSTIC) {
        send({method: "paperclip/providerPerformance", params: {
          threadId: opened.ids().driverSessionId, turnId: event.turnId,
          spans: parseProviderPerformanceSpans(payload, Date.now()),
        }});
        continue;
      }
      send({
        method: "warning",
        params: {
          threadId: opened.ids().driverSessionId,
          message: payload.message ?? payload.code,
        },
      });
    }
  }
}

async function handle(message: RpcMessage): Promise<void> {
  if (message.method === undefined && message.id !== undefined) {
    controller.respond({ id: message.id, result: message.result, error: message.error });
    return;
  }
  if (!message.method || message.id === undefined) return;
  const params = record(message.params);
  let result: unknown;
  switch (message.method) {
    case "initialize":
      result = {
        user: { sessionId: "opencode" },
        serverInfo: { name: "opencode", version: "1.18.34" },
      };
      break;
    case "thread/start":
      result = await open(params, false);
      break;
    case "thread/resume":
      result = await open(params, true);
      break;
    case "collaborationMode/list":
      result = openCodeProxyCollaborationModes(activeModel);
      break;
    case "turn/start": {
      if (!session) throw new Error("OpenCode thread is not open");
      assertOpenCodeProxyCollaborationMode(params);
      if (params.paperclipRunId !== undefined) {
        const runId = params.paperclipRunId;
        if (typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(runId))
          throw new Error("Invalid Paperclip run identity");
        // Runnerd sends the attached run's contract with its run identity;
        // the launch parameters may still name an earlier run's contract,
        // even when the launch environment already names this run.
        const contract = openCodeProxyCompletionContract(params.paperclipCompletionContract);
        if (runId !== activeRunId
          || (contract !== undefined && !sameOpenCodeProxyCompletionContract(contract, activeCompletionContract))) {
          if (!session.attachRun) throw new Error("OpenCode run attachment unavailable");
          await session.attachRun({ runId, ...(contract ? { completionContract: contract } : {}) });
          activeRunId = runId;
          if (contract !== undefined) activeCompletionContract = contract;
        }
      }
      const inputItems = Array.isArray(params.input)
        ? params.input.map(record)
        : [];
      const messageText = inputItems
        .map((entry) => text(entry.text))
        .filter(Boolean)
        .join("\n");
      const turn = await session.startTurn({
        message: { role: "user", text: messageText },
        ...(params.reasoningMode === undefined ? {} : { reasoningMode: parseOpenCodeReasoningMode(params.reasoningMode) }),
      });
      activeTurnId = turn.turnId;
      // OpenCode normally publishes session/turn startup over SSE, but a fast
      // completion can make the synchronous prompt response the only place the
      // authoritative turn id is observed. Emit the normalized notification
      // after this request's JSON-RPC response when SSE did not already announce
      // it. runnerd buffers notifications received while awaiting a response,
      // so replaying an earlier SSE announcement would violate strict turn
      // binding at the outer driver.
      queueMicrotask(() => {
        announceTurnStarted(session!, turn.turnId);
      });
      result = { turn: { id: turn.turnId, status: "inProgress" } };
      break;
    }
    case "turn/steer": {
      if (!session?.steer) throw new Error("OpenCode steering is unavailable");
      const messageText = (Array.isArray(params.input) ? params.input.map(record) : [])
        .map((entry) => text(entry.text))
        .filter(Boolean)
        .join("\n");
      await session.steer({
        turnId: text(params.expectedTurnId),
        message: { role: "user", text: messageText },
      });
      result = { turnId: params.expectedTurnId };
      break;
    }
    case "turn/interrupt":
      if (!session?.interrupt)
        throw new Error("OpenCode interruption is unavailable");
      await session.interrupt({
        turnId: text(params.turnId, activeTurnId ?? ""),
      });
      result = true;
      break;
    case "thread/read":
      if (!session) throw new Error("OpenCode thread is not open");
      // runnerd reads only turn metadata after resume. Hydrating the retained
      // OpenCode message history here grows with the session and can exceed
      // runnerd's bounded stdout frame, which permanently blocks resume.
      result = {
        thread: {
          id: session.ids().driverSessionId,
          cwd,
          status: { type: activeTurnId ? "active" : "idle" },
          turns: activeTurnId
            ? [{ id: activeTurnId, status: "inProgress" }]
            : [],
        },
      };
      break;
    case "thread/turns/list":
      // runnerd asks only after a resume, to prove that a turn start whose
      // outcome a timeout or a process loss hid never reached OpenCode.
      if (!session) throw new Error("OpenCode thread is not open");
      result = await openCodeSessionNewestTurnPage(session);
      break;
    default:
      throw new Error(`Unsupported OpenCode proxy method ${message.method}`);
  }
  send({ id: message.id, result });
}

let pendingInput = Promise.resolve();
let bootstrapFailure: Error | null = null;
input.on("line", (line) => {
  if (!line.trim()) return;
  let message: RpcMessage;
  try {
    message = JSON.parse(line) as RpcMessage;
  } catch (error) {
    process.stderr.write(`Invalid JSON-RPC input: ${String(error)}\n`);
    return;
  }
  if (message.method === undefined && message.id !== undefined) {
    // A command may await this bound response. Queueing the response behind
    // that command would deadlock completion, interruption and shutdown.
    void handle(message).catch(failProxy);
    return;
  }
  pendingInput = enqueueOpenCodeProxyInput(
    pendingInput,
    async () => {
      if (bootstrapFailure) {
        throw new Error(
          `OpenCode provider bootstrap failed before ${message.method ?? "the dependent command"}: ${bootstrapFailure.message}`,
        );
      }
      await handle(message);
    },
    (error) => {
      const normalized =
        error instanceof Error ? error : new Error(String(error));
      if (
        message.method === "initialize" ||
        message.method === "thread/start" ||
        message.method === "thread/resume"
      ) {
        bootstrapFailure ??= normalized;
      }
      send({
        id: message.id,
        error: { code: -32000, message: normalized.message },
      });
    },
  );
});

let shutdownPromise: Promise<void> | null = null;
function failProxy(error: unknown): void {
  process.stderr.write(
    `[opencode] fatal proxy error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  void shutdown(1);
}

function shutdown(exitCode = 0): Promise<void> {
  shutdownPromise ??= (async () => {
    controller.rejectAll(new Error("OpenCode proxy is shutting down"));
    await session
      ?.close({ reason: "proxy_shutdown", force: true })
      .catch(() => {});
    await eventPump?.catch(() => {});
    output.flush();
    stdoutFrames.drain();
    // A failed turn can be the last frame before a fatal exit. Pipe writes
    // are asynchronous on some platforms, so let it reach runnerd first.
    await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  })().finally(() => process.exit(exitCode));
  return shutdownPromise;
}

input.on("close", () => {
  controller.closeInput(new Error("OpenCode controller input closed before its response"));
  // Preserve command order and the bootstrap drain. A queued command cannot
  // create a new unanswered controller request after EOF.
  void pendingInput.then(() => shutdown());
});
process.on("SIGTERM", () => {
  void shutdown();
});
process.on("SIGINT", () => {
  void shutdown();
});
