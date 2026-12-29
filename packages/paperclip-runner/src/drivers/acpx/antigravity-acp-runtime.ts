import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AcpElicitationRequest,
  AcpElicitationResponse,
  AcpPermissionRequest,
  AcpRuntimeTurnResult,
} from "acpx/runtime";
import { createProviderFailure } from "../provider-failure.js";
import { acpRuntimeEventFromValidatedSessionUpdate } from "./acp-session-update-event.js";
import {
  AntigravityAcpConnection, AntigravityAcpEventQueue, AntigravityRpcError,
  addAntigravityUsage, jsonRecord, type Json,
} from "./antigravity-acp-connection.js";
import { AntigravityLivePrompts } from "./antigravity-live-prompts.js";
import { AntigravitySavedStateIncompatibleError } from "./antigravity-admission.js";
import { neutralizeAntigravityNativeCommands } from "./antigravity-native-commands.js";
import { ANTIGRAVITY_PAPERCLIP_MCP_SERVER, antigravityPlanModeAllows } from "./antigravity-plan-mode.js";
import { retireAntigravityProcess } from "./antigravity-process.js";
import { trackAntigravityProcessLineage, type ProcessTableRead } from "./antigravity-process-lineage.js";
import { ANTIGRAVITY_CLI_AGENT_NAME, antigravitySelections, classifyAntigravityRefusalText } from "./antigravity-swarm-guard.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { awaitVerifiedAcpxProviderOwnership } from "./installation-integrity.js";
import type { AcpxModelStatus } from "./model-verification.js";
import { decideAcpxPermission } from "./permission-policy.js";
import type {
  AcpxMcpServerBinding, AcpxRuntimePort, AcpxRuntimePortIdentity, AcpxRuntimePortOpenOptions,
  AcpxRuntimeTurn, AcpxRuntimeTurnInput,
} from "./runtime-host.js";
import { SteeredInputReads } from "./steered-input-reads.js";
import { AcpxTurnSettledError } from "./turn-controls.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_CANCEL_GRACE_MS = 5_000;
const DEFAULT_READBACK_TIMEOUT_MS = 5_000;
const SESSION_RECORD_FILE = "antigravity-session.json";
const PROCESS_LOST_CODE = "ACPX_PROVIDER_PROCESS_LOST";
const PROCESS_LOST_MESSAGE = "The Antigravity process exited unexpectedly.";
const WORD_JOINER = "\u2060";

export interface AntigravityAcpRuntimeDependencies {
  requestTimeoutMs?: number;
  cancelGraceMs?: number;
  readbackTimeoutMs?: number;
  awaitProviderOwnership?: (child: ChildProcess) => Promise<void>;
  lineageSampleIntervalMs?: number;
  readProcessTable?: () => Promise<ProcessTableRead>;
}

interface ActiveAntigravityTurn {
  requestId: string;
  cancel(reason?: string): Promise<void>;
  prompts: AntigravityLivePrompts | null;
  result: Promise<AcpRuntimeTurnResult>;
}

class ProcessLostError extends Error {
  readonly code = PROCESS_LOST_CODE;
  constructor() { super(PROCESS_LOST_MESSAGE); }
}

export class AntigravityAcpError extends Error {
  readonly retryable = false;
  readonly providerFailure;
  constructor(
    readonly code: string,
    message: string,
    category: "authentication" | "invalid_request" | "model_unavailable" | "rate_limit" | "quota_exhausted" | "unknown" = "unknown",
  ) {
    super(message);
    this.name = "AntigravityAcpError";
    this.providerFailure = createProviderFailure({ provider: "antigravity", phase: "startup", message, category });
  }
}

function normalizeElicitationResponse(value: unknown): AcpElicitationResponse {
  const response = jsonRecord(value);
  if (response.action === "decline" || response.action === "cancel") {
    return { action: response.action };
  }
  if (
    response.action === "accept" &&
    response.content !== null &&
    typeof response.content === "object" &&
    !Array.isArray(response.content)
  ) {
    return {
      action: "accept",
      content: response.content as Extract<AcpElicitationResponse, { action: "accept" }>["content"],
    };
  }
  return { action: "cancel" };
}

function formatMcpServers(servers: readonly AcpxMcpServerBinding[]): Json[] {
  return servers.map(server => {
    if ("url" in server) {
      return {
        type: "http",
        name: server.name,
        url: server.url,
        headers: server.bearerToken ? [{ name: "Authorization", value: `Bearer ${server.bearerToken}` }] : [],
      };
    }
    return {
      type: "stdio",
      name: server.name,
      command: server.command,
      args: [...server.args],
      env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
    };
  });
}

function neutralizeOrdinaryAntigravityPrompt(text: string): string {
  const [afterNative = text] = neutralizeAntigravityNativeCommands([text]);
  // Prevent an ordinary turn from accidentally triggering native CLI slash commands such as `/swarm`.
  return afterNative.replace(/^(\s*)\/(?=[a-zA-Z])/, `$1${WORD_JOINER}/`);
}

function extractAvailableModelIds(sessionResult: Json): string[] {
  const available = jsonRecord(sessionResult.models).availableModels;
  if (!Array.isArray(available)) return [];
  return available.flatMap(entry => {
    const id = jsonRecord(entry).modelId;
    return typeof id === "string" && id ? [id] : [];
  });
}

function confirmedModelMatches(selections: Map<string, string>, requested: string): boolean {
  const family = selections.get("model");
  if (!family) return false;
  if (family === requested) return true;
  const level = selections.get("thought_level");
  return typeof level === "string" && `${family}-${level}` === requested;
}

function replyConfirmsModel(reply: Json | undefined, requested: string): boolean {
  return jsonRecord(jsonRecord(reply).models).currentModelId === requested;
}

function initialModelConfirmed(selections: Map<string, string>, opened: Json, requested: string): boolean {
  const reportedModelId = jsonRecord(jsonRecord(opened).models).currentModelId;
  const hasReportedModel = typeof reportedModelId === "string" && reportedModelId.length > 0;
  if (hasReportedModel && reportedModelId !== requested) return false;
  if (selections.has("model")) return confirmedModelMatches(selections, requested);
  return hasReportedModel;
}

interface SavedAntigravitySession {
  sessionId: string;
  cwd: string;
  model: string;
  readOnly: boolean;
}

async function readSavedSession(stateDirectory: string): Promise<SavedAntigravitySession | null> {
  try {
    const parsed = jsonRecord(JSON.parse(await readFile(join(stateDirectory, SESSION_RECORD_FILE), "utf8")));
    if (typeof parsed.sessionId !== "string" || !parsed.sessionId || typeof parsed.cwd !== "string") return null;
    return {
      sessionId: parsed.sessionId,
      cwd: parsed.cwd,
      model: typeof parsed.model === "string" ? parsed.model : "",
      readOnly: parsed.readOnly === true,
    };
  } catch {
    return null;
  }
}

async function writeSavedSession(stateDirectory: string, saved: SavedAntigravitySession): Promise<void> {
  const target = join(stateDirectory, SESSION_RECORD_FILE);
  const tmp = `${target}.tmp`;
  await writeFile(tmp, `${JSON.stringify(saved)}\n`, { mode: 0o600 });
  await rename(tmp, target);
}

async function applyModelSelection(
  connection: AntigravityAcpConnection,
  sessionId: string,
  model: string,
  timeoutMs: number,
  readbackTimeoutMs: number,
  selections: Map<string, string>,
  mergeSelections: (source: unknown) => void,
  waitForSelection: (predicate: () => boolean, limitMs: number) => Promise<boolean>,
): Promise<void> {
  let reply: Json | undefined;
  try {
    reply = await connection.request("session/set_model", { sessionId, modelId: model }, timeoutMs);
  } catch {
    try {
      reply = await connection.request("session/set_config_option", { sessionId, configId: "model", value: model }, timeoutMs);
    } catch {
      reply = undefined;
    }
  }
  if (reply) mergeSelections(reply);
  await connection.drain();
  const isConfirmed = () => confirmedModelMatches(selections, model) || replyConfirmsModel(reply, model);
  if (!isConfirmed() && reply !== undefined) {
    await waitForSelection(isConfirmed, readbackTimeoutMs);
  }
  if (!isConfirmed()) {
    // Some models may require setting family and thought_level separately.
    const cut = model.lastIndexOf("-");
    if (cut > 0) {
      const family = model.slice(0, cut);
      const level = model.slice(cut + 1);
      try {
        if (selections.get("model") !== family) {
          const r1 = await connection.request("session/set_config_option", { sessionId, configId: "model", value: family }, timeoutMs);
          mergeSelections(r1);
        }
        if (selections.get("thought_level") !== level) {
          const r2 = await connection.request("session/set_config_option", { sessionId, configId: "thought_level", value: level }, timeoutMs);
          mergeSelections(r2);
        }
        await connection.drain();
        if (!confirmedModelMatches(selections, model)) {
          await waitForSelection(() => confirmedModelMatches(selections, model), readbackTimeoutMs);
        }
      } catch {
        // Handled by fail-closed confirmation check below.
      }
    }
  }
  if (!isConfirmed()) {
    throw new AntigravityAcpError(
      "ANTIGRAVITY_MODEL_UNAVAILABLE",
      `Antigravity could not select model ${model}. Choose an available model for this agent and try again.`,
      "model_unavailable",
    );
  }
}

/**
 * Unified direct ACP runtime port for Google Antigravity (`agy acp` 1.5.19)
 * handling ordinary (non-swarm) turns on both local and Paperclip Cloud hosts.
 */
export async function openAntigravityAcpRuntime(
  options: AcpxRuntimePortOpenOptions,
  dependencies: AntigravityAcpRuntimeDependencies = {},
): Promise<AcpxRuntimePort> {
  if (options.profile.agent !== "antigravity") {
    throw new Error("The Antigravity ACP runtime serves only the Antigravity profile");
  }
  if (options.mode !== undefined) {
    throw new Error("The Antigravity ACP runtime serves only ordinary turns without a provider mode");
  }
  options.signal?.throwIfAborted();
  const requestTimeoutMs = dependencies.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const readbackTimeoutMs = dependencies.readbackTimeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS;
  let currentModel = options.profile.reportedModelId?.trim() ?? "";
  if (!currentModel) {
    throw new AntigravityAcpError("ANTIGRAVITY_MODEL_REQUIRED", "Antigravity requires an explicit model.", "invalid_request");
  }

  options.assertWorkspaceHeld?.();
  const bootStartedAtMs = performance.now();
  const emitBootSpan = (name: string, startedAtMs: number) => {
    options.onBootstrapSpan?.({
      name,
      startOffsetMs: Math.max(0, startedAtMs - bootStartedAtMs),
      durationMs: Math.max(0, performance.now() - startedAtMs),
    });
  };
  const spawnStartedAtMs = performance.now();
  const savedSessionPromise = options.resumeIdentity !== undefined
    ? readSavedSession(options.stateDirectory)
    : null;
  const lifetime = options.credentialFenceFds && options.activateCredentialFenceOwner
    ? { credentialFenceFds: options.credentialFenceFds, activateCredentialFenceOwner: options.activateCredentialFenceOwner }
    : undefined;
  const child = options.command.spawn([], { cwd: options.cwd, env: { ...options.launchEnvironment } }, lifetime) as ChildProcessWithoutNullStreams;
  const connection = new AntigravityAcpConnection(child, {
    createProcessLostError: () => new ProcessLostError(),
    createTimeoutError: method => new AntigravityAcpError("ANTIGRAVITY_RPC_TIMEOUT", `Antigravity did not answer ${method} in time.`),
  });
  const lineage = trackAntigravityProcessLineage(child.pid, {
    sampleIntervalMs: dependencies.lineageSampleIntervalMs,
    readTable: dependencies.readProcessTable,
  });
  let retirement: Promise<void> | null = null;
  const retire = () => retirement ??= retireAntigravityProcess(child, connection.exited)
    .finally(() => lineage.terminate())
    .catch((error: unknown) => { retirement = null; throw error; });

  const selections = new Map<string, string>();
  const selectionWaiters = new Set<() => void>();
  let readOnlyModeBound = false;
  let modeDriftError: AntigravityAcpError | null = null;
  let onModeDrift: ((error: AntigravityAcpError) => void) | null = null;
  const notifySelectionWaiters = () => { for (const waiter of selectionWaiters) waiter(); };
  const mergeSelections = (source: unknown) => {
    const updates = antigravitySelections(source);
    const currentModeId = jsonRecord(source).currentModeId;
    if (typeof currentModeId === "string" && currentModeId) updates.set("mode", currentModeId);
    for (const [k, v] of updates) selections.set(k, v);
    if (readOnlyModeBound && selections.get("mode") !== "plan" && !modeDriftError) {
      modeDriftError = new AntigravityAcpError("ANTIGRAVITY_MODE_DRIFT", "Antigravity left read-only plan mode.", "unknown");
      onModeDrift?.(modeDriftError);
      void retire().catch(() => undefined);
    }
    notifySelectionWaiters();
  };
  const waitForSelection = (predicate: () => boolean, limitMs: number): Promise<boolean> => {
    if (predicate()) return Promise.resolve(true);
    if (connection.lost || options.signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      let done = false;
      const finish = (matched: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        selectionWaiters.delete(check);
        options.signal?.removeEventListener("abort", onAbort);
        resolve(matched);
      };
      const check = () => { if (predicate()) finish(true); else if (connection.lost) finish(false); };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(predicate()), limitMs);
      timer.unref?.();
      selectionWaiters.add(check);
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  };
  let onConnectionLost: ((error: Error) => void) | null = null;
  connection.onLost = () => {
    notifySelectionWaiters();
    onConnectionLost?.(connection.lost ?? new ProcessLostError());
  };

  let updateListener: ((params: Json) => void) | null = null;
  connection.onNotification = (method, params) => {
    if (method !== "session/update") return;
    const update = jsonRecord(params.update);
    if (update.sessionUpdate === "config_option_update" || update.sessionUpdate === "current_mode_update") {
      mergeSelections(update);
    }
    updateListener?.(params);
  };

  const planPolicy = {
    paperclipServerOwned: options.mcpServers.some(server => server.runnerOwned && server.name === ANTIGRAVITY_PAPERCLIP_MCP_SERVER),
    paperclipTools: new Set(options.paperclipTools ?? []),
  };
  const runnerOwnedMcpServerNames = new Set(options.mcpServers.filter(server => server.runnerOwned).map(server => server.name));
  const allConfiguredMcpServersAreRunnerOwned = options.mcpServers.length > 0 && options.mcpServers.every(server => server.runnerOwned);

  const abortAdmission = () => { void retire().catch(() => undefined); };
  options.signal?.addEventListener("abort", abortAdmission, { once: true });

  let sessionId: string;
  let availableModelIds: string[] = [];
  const formElicitationEnabled = options.elicitationModes?.includes("form") === true;
  const mcpServers = formatMcpServers(options.mcpServers);
  const hasApiKey = typeof options.launchEnvironment.GEMINI_API_KEY === "string" && options.launchEnvironment.GEMINI_API_KEY.trim().length > 0;
  try {
    await (dependencies.awaitProviderOwnership ?? awaitVerifiedAcpxProviderOwnership)(child);
    emitBootSpan("acpx.spawn", spawnStartedAtMs);
    options.signal?.throwIfAborted();
    const initializeStartedAtMs = performance.now();
    const initialized = await connection.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(formElicitationEnabled ? { elicitation: { form: {} } } : {}),
      },
      clientInfo: { name: "paperclip-runner", version: "1" },
    }, requestTimeoutMs);
    options.signal?.throwIfAborted();
    const info = jsonRecord(initialized.agentInfo);
    if (info.name !== ANTIGRAVITY_CLI_AGENT_NAME || info.version !== ANTIGRAVITY_RUNTIME_VERSION) {
      throw new AntigravityAcpError("ANTIGRAVITY_IDENTITY_MISMATCH", "Antigravity runtime did not report its pinned version.");
    }
    const appendCap = jsonRecord(jsonRecord(jsonRecord(jsonRecord(initialized.agentCapabilities)._meta).antigravity).systemPrompt).append;
    if (appendCap !== true) {
      throw new AntigravityAcpError("ANTIGRAVITY_CAPABILITY_MISMATCH", "Antigravity runtime does not support Paperclip system instructions.");
    }
    if (hasApiKey) {
      await connection.request("authenticate", { methodId: "gemini-api-key" }, requestTimeoutMs);
      options.signal?.throwIfAborted();
    }
    emitBootSpan("acpx.initialize", initializeStartedAtMs);

    const sessionOpenStartedAtMs = performance.now();
    const sessionMeta = options.systemInstructions
      ? { antigravity: { systemPrompt: { append: options.systemInstructions } } }
      : undefined;
    let opened: Json;
    let savedSession: SavedAntigravitySession | null = null;
    if (options.resumeIdentity !== undefined) {
      savedSession = await savedSessionPromise!;
      if (!savedSession || savedSession.cwd !== options.cwd || savedSession.readOnly !== (options.readOnly === true)) {
        throw new AntigravitySavedStateIncompatibleError("the saved Antigravity conversation is missing or changed scope");
      }
      try {
        opened = await connection.request("session/resume", {
          sessionId: savedSession.sessionId,
          cwd: options.cwd,
          mcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        }, requestTimeoutMs);
        sessionId = typeof opened.sessionId === "string" && opened.sessionId ? opened.sessionId : savedSession.sessionId;
      } catch (error) {
        if (error instanceof AntigravityRpcError && (error.error.code === -32000 || /auth/i.test(String(error.error.message)))) {
          throw new AntigravityAcpError("ANTIGRAVITY_AUTH_REQUIRED", "Google Antigravity sign-in is required. Reconnect your Google account and try again.", "authentication");
        }
        throw new AntigravitySavedStateIncompatibleError("the saved Antigravity conversation could not be resumed");
      }
    } else {
      try {
        opened = await connection.request("session/new", {
          cwd: options.cwd,
          mcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        }, requestTimeoutMs);
      } catch (error) {
        if (error instanceof AntigravityRpcError && (error.error.code === -32000 || /auth/i.test(String(error.error.message)))) {
          throw new AntigravityAcpError("ANTIGRAVITY_AUTH_REQUIRED", "Google Antigravity sign-in is required. Reconnect your Google account and try again.", "authentication");
        }
        throw error;
      }
      if (typeof opened.sessionId !== "string" || !opened.sessionId) {
        throw new AntigravityAcpError("ANTIGRAVITY_SESSION_INVALID", "Antigravity did not return a session ID.");
      }
      sessionId = opened.sessionId;
    }

    options.signal?.throwIfAborted();
    mergeSelections(opened);
    availableModelIds = extractAvailableModelIds(opened);
    if (availableModelIds.length > 0 && !availableModelIds.includes(currentModel)) {
      throw new AntigravityAcpError(
        "ANTIGRAVITY_MODEL_UNAVAILABLE",
        `Model ${currentModel} is not available for this Google Antigravity connection. Choose an available model and try again.`,
        "model_unavailable",
      );
    }
    if (options.readOnly === true) {
      if (selections.get("mode") !== "plan") {
        const modeReply = await connection.request("session/set_mode", { sessionId, modeId: "plan" }, requestTimeoutMs);
        mergeSelections(modeReply);
        await connection.drain();
        const confirmedPlan = await waitForSelection(() => selections.get("mode") === "plan", readbackTimeoutMs);
        if (!confirmedPlan || selections.get("mode") !== "plan") {
          throw new AntigravityAcpError(
            "ANTIGRAVITY_MODE_UNAVAILABLE",
            "Antigravity could not enter read-only plan mode.",
            "unknown",
          );
        }
      }
      readOnlyModeBound = true;
    }
    if (!initialModelConfirmed(selections, opened, currentModel)) {
      await applyModelSelection(
        connection, sessionId, currentModel, requestTimeoutMs, readbackTimeoutMs,
        selections, mergeSelections, waitForSelection,
      );
    }
    options.signal?.throwIfAborted();
    const nextSavedSession: SavedAntigravitySession = {
      sessionId,
      cwd: options.cwd,
      model: currentModel,
      readOnly: options.readOnly === true,
    };
    const savedUnchanged =
      savedSession !== null &&
      savedSession.sessionId === nextSavedSession.sessionId &&
      savedSession.cwd === nextSavedSession.cwd &&
      savedSession.model === nextSavedSession.model &&
      savedSession.readOnly === nextSavedSession.readOnly;
    if (!savedUnchanged) {
      await writeSavedSession(options.stateDirectory, nextSavedSession).catch(() => undefined);
    }
    emitBootSpan("acpx.session_open", sessionOpenStartedAtMs);
  } catch (error) {
    options.signal?.removeEventListener("abort", abortAdmission);
    const cleanup = retire();
    options.retainFailedAdmissionCleanup(cleanup);
    await cleanup.catch(() => undefined);
    throw error;
  }

  options.signal?.removeEventListener("abort", abortAdmission);
  const status: Json = {
    antigravityVersion: ANTIGRAVITY_RUNTIME_VERSION,
  };
  let active: ActiveAntigravityTurn | null = null;
  let closed = false;

  const runTurn = async (input: AcpxRuntimeTurnInput, events: AntigravityAcpEventQueue, started: () => void): Promise<AcpRuntimeTurnResult> => {
    let cancelled = false;
    let wake: (() => void) | null = null;
    const turnAbort = new AbortController();
    const abortTurn = (reason?: unknown) => {
      if (!turnAbort.signal.aborted) turnAbort.abort(reason);
    };
    const turn = active!;
    const reads = new SteeredInputReads();
    const publishReads = () => { for (const event of reads.take()) events.push(event); };
    let betweenModelCalls = false;
    const toolStatuses = new Map<unknown, unknown>();
    const prompts = new AntigravityLivePrompts({
      send: text => connection.request("session/prompt", {
        sessionId, prompt: [{ type: "text", text: neutralizeOrdinaryAntigravityPrompt(text) }],
      }, null),
      onAccepted: () => { reads.steered(betweenModelCalls); betweenModelCalls = false; },
    });
    turn.cancel = async () => {
      cancelled = true;
      abortTurn();
      prompts.cancel();
      connection.notify("session/cancel", { sessionId });
      wake?.();
    };
    status.lastRequestId = input.requestId;
    let transcript = "";
    let streamedUsage: Json | null = null;
    onModeDrift = (error) => {
      abortTurn(error);
      wake?.();
    };
    onConnectionLost = (error) => {
      abortTurn(error);
    };

    updateListener = params => {
      if (params.sessionId !== sessionId) return;
      const update = jsonRecord(params.update);
      const event = acpRuntimeEventFromValidatedSessionUpdate({ method: "session/update", params });
      if (!event) return;
      if (update.sessionUpdate === "usage_update") {
        const breakdown = jsonRecord(jsonRecord(event).breakdown);
        if (Object.keys(breakdown).length > 0) streamedUsage = breakdown;
        // Antigravity reports usage after each model call, and 0 before the first.
        if (typeof update.used === "number" && update.used > 0) {
          reads.callEnded();
          betweenModelCalls = true;
        }
      }
      if (event.type === "text_delta") {
        reads.output();
        betweenModelCalls = false;
        if (event.stream === "output") transcript += event.text;
      }
      if (event.type === "tool_call" && update.status !== undefined && toolStatuses.get(update.toolCallId) !== update.status) {
        toolStatuses.set(update.toolCallId, update.status);
        betweenModelCalls = false;
      }
      publishReads();
      if (event.type === "tool_call" && update.name === "invoke_subagent") {
        events.push({ ...event, paperclipToolDetail: { toolName: "invoke_subagent" } } as typeof event);
        return;
      }
      events.push(event);
    };

    connection.onRequest = async (method, params, { requestId, signal: requestSignal, responseDelivery }) => {
      if (method === "elicitation/create") {
        if (
          !formElicitationEnabled ||
          !input.onElicitation ||
          params.sessionId !== sessionId ||
          params.mode !== "form" ||
          (params.message !== undefined && typeof params.message !== "string") ||
          Object.keys(jsonRecord(params.requestedSchema)).length === 0
        ) {
          throw new Error("unsupported");
        }
        prompts.permissionRequested();
        void responseDelivery.catch(() => undefined).then(() => prompts.permissionAnswered());
        const signal = input.signal
          ? AbortSignal.any([requestSignal, turnAbort.signal, input.signal])
          : AbortSignal.any([requestSignal, turnAbort.signal]);
        if (cancelled || connection.lost || signal.aborted) {
          return { action: "cancel" };
        }
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<undefined>(resolve => {
          onAbort = () => resolve(undefined);
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        });
        let outcome: { kind: "response"; response: unknown } | { kind: "error" } | undefined;
        try {
          outcome = await Promise.race([
            Promise.resolve()
              .then(() => input.onElicitation!(
                params as unknown as AcpElicitationRequest,
                { requestId, signal, responseDelivery },
              ))
              .then(
                response => ({ kind: "response" as const, response }),
                () => ({ kind: "error" as const }),
              ),
            aborted,
          ]);
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort);
        }
        if (cancelled || connection.lost || signal.aborted || !outcome || outcome.kind === "error") {
          return { action: "cancel" };
        }
        return normalizeElicitationResponse(outcome.response);
      }
      if (method !== "session/request_permission" || params.sessionId !== sessionId) throw new Error("unsupported");
      prompts.permissionRequested();
      void responseDelivery.catch(() => undefined).then(() => prompts.permissionAnswered());
      const choices = Array.isArray(params.options) ? params.options.map(jsonRecord) : [];
      const pick = (outcome: "allow_once" | "reject_once" | "allow_always" | "reject_always") => {
        const fallbackKind = outcome.startsWith("allow") ? "allow_once" : "reject_once";
        const option = choices.find(choice => choice.kind === outcome) ?? choices.find(choice => choice.kind === fallbackKind);
        return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
      };
      const toolCall = jsonRecord(params.toolCall);
      const inferredKind = typeof toolCall.kind === "string"
        ? toolCall.kind as AcpPermissionRequest["inferredKind"]
        : undefined;
      const permissionRequest: AcpPermissionRequest = {
        sessionId,
        raw: params as unknown as AcpPermissionRequest["raw"],
        inferredKind,
      };
      if (options.readOnly === true) {
        return pick(antigravityPlanModeAllows(permissionRequest, planPolicy) ? "allow_once" : "reject_once");
      }
      const disposition = decideAcpxPermission("antigravity", options.permissionMode, permissionRequest, {
        runnerOwnedMcpServerNames,
        allConfiguredMcpServersAreRunnerOwned,
      });
      if (disposition === "allow_once") return pick("allow_once");
      if (disposition === "reject_once") return pick("reject_once");
      if (input.onPermissionRequest) {
        try {
          const permAbort = new AbortController();
          const decision = await input.onPermissionRequest(
            permissionRequest,
            { signal: input.signal ?? permAbort.signal, responseDelivery },
          );
          if (!decision || decision.outcome === "cancel") {
            return { outcome: { outcome: "cancelled" } };
          }
          if (decision.outcome === "selected") {
            const matched = choices.find(choice => choice.optionId === decision.optionId);
            return matched ? { outcome: { outcome: "selected", optionId: matched.optionId } } : { outcome: { outcome: "cancelled" } };
          }
          return pick(decision.outcome);
        } catch {
          return pick("reject_once");
        }
      }
      return pick("reject_once");
    };

    const keepUsage = (reported: unknown) => {
      const answered = jsonRecord(reported);
      const usage = Object.keys(answered).length > 0 ? addAntigravityUsage(null, answered) : streamedUsage ? addAntigravityUsage(null, streamedUsage) : null;
      if (usage) {
        status.terminalPromptUsage = {
          requestId: input.requestId,
          promptId: `${input.requestId}:antigravity`,
          event: { type: "status", tag: "usage_update", text: "terminal prompt usage", breakdown: usage },
        };
      }
    };

    const dispatch = input.dispatchJournal?.markReceived() ? input.dispatchJournal : null;
    let retireFailure: unknown;
    try {
      if (modeDriftError) throw modeDriftError;
      dispatch?.markDispatched();
      reads.start();
      prompts.start(input.text);
      const response = prompts.result;
      turn.prompts = prompts;
      started();
      const interrupted = new Promise<"interrupted">(resolve => { wake = () => resolve("interrupted"); });
      const outcome = await Promise.race([response, interrupted]);
      if (modeDriftError) throw modeDriftError;
      if (outcome === "interrupted") {
        const grace = dependencies.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
        const settled = await Promise.race([
          response.then(reply => ({ reply }), () => ({ reply: null })),
          new Promise<null>(resolve => setTimeout(() => resolve(null), grace)),
        ]);
        keepUsage(settled?.reply?.usage);
        if (!settled) {
          try {
            await retire();
          } catch (error) {
            retireFailure = error;
            closed = true;
            throw error;
          }
        }
        return { status: "cancelled", stopReason: "cancelled" };
      }
      keepUsage(outcome.usage);
      const stopReason = typeof outcome.stopReason === "string" ? outcome.stopReason : "end_turn";
      if (cancelled || stopReason === "cancelled") return { status: "cancelled", stopReason: "cancelled" };
      const refusal = classifyAntigravityRefusalText(transcript);
      if (refusal) {
        input.onTerminalSessionFailure?.({
          category: refusal.kind === "authentication" ? "access" : "limit",
          title: refusal.message,
          provider: {
            kind: refusal.kind,
            ...(refusal.httpStatus ? { httpStatus: refusal.httpStatus } : {}),
            ...(refusal.status ? { status: refusal.status } : {}),
            ...(refusal.retryAfterSeconds !== undefined ? { retryAfterSeconds: refusal.retryAfterSeconds } : {}),
          },
        });
        return { status: "failed", error: { code: refusal.kind === "authentication" ? "ANTIGRAVITY_AUTH_REQUIRED" : "ANTIGRAVITY_PROVIDER_REFUSED", message: refusal.message, retryable: false } };
      }
      reads.turnCompleted();
      publishReads();
      return { status: "completed", stopReason };
    } catch (error) {
      if (retireFailure !== undefined) throw retireFailure;
      keepUsage(undefined);
      if (modeDriftError) {
        return { status: "failed", error: { code: modeDriftError.code, message: modeDriftError.message, retryable: false } };
      }
      if (connection.lost instanceof ProcessLostError || error instanceof ProcessLostError) {
        return cancelled
          ? { status: "cancelled", stopReason: "cancelled" }
          : { status: "failed", error: { code: PROCESS_LOST_CODE, message: PROCESS_LOST_MESSAGE, retryable: true } };
      }
      return {
        status: "failed",
        error: {
          code: error instanceof AntigravityAcpError ? error.code : "ANTIGRAVITY_TURN_FAILED",
          message: error instanceof Error ? error.message.slice(0, 1_000) : "Antigravity turn failed.",
          retryable: false,
        },
      };
    } finally {
      abortTurn();
      turn.prompts = null;
      prompts.cancel();
      updateListener = null;
      onModeDrift = null;
      onConnectionLost = null;
      connection.onRequest = async () => { throw new Error("unsupported"); };
      wake = null;
    }
  };

  return {
    async identity(): Promise<AcpxRuntimePortIdentity> {
      return {
        acpxRecordId: `antigravity-cli:${options.providerSessionKey}`,
        backendSessionId: sessionId,
        agentSessionId: sessionId,
      };
    },
    async getStatus(): Promise<AcpxModelStatus> {
      return {
        ...structuredClone(status),
        models: {
          currentModelId: currentModel,
          availableModelIds: availableModelIds.length > 0 ? [...availableModelIds] : [currentModel],
        },
      };
    },
    async setModel(nextModel: string): Promise<void> {
      const normalized = nextModel.trim();
      if (!normalized || normalized === currentModel) return;
      await applyModelSelection(
        connection, sessionId, normalized, requestTimeoutMs, readbackTimeoutMs,
        selections, mergeSelections, waitForSelection,
      );
      currentModel = normalized;
      await writeSavedSession(options.stateDirectory, {
        sessionId,
        cwd: options.cwd,
        model: currentModel,
        readOnly: options.readOnly === true,
      }).catch(() => undefined);
    },
    steeringCapability() {
      return { steering: true, queuedFollowUp: false };
    },
    backgroundTaskState() {
      return !closed && active === null && !connection.lost && modeDriftError === null
        ? { live: 0 }
        : null;
    },
    async steerActiveTurn(text: string, requestId: string): Promise<void> {
      const prompts = active?.requestId === requestId ? active.prompts : null;
      if (closed || !prompts) throw new AcpxTurnSettledError();
      if (!text.trim() || Buffer.byteLength(text, "utf8") > 65_536 || text.includes("\0")) {
        throw new Error("Antigravity steering message is invalid");
      }
      await prompts.steer(text);
    },
    startTurn(input: AcpxRuntimeTurnInput): AcpxRuntimeTurn {
      if (closed) throw new Error("The Antigravity session is closed");
      if (active) throw new Error("An Antigravity turn is already running");
      const events = new AntigravityAcpEventQueue();
      let markStarted!: () => void;
      const promptStarted = new Promise<void>(resolve => { markStarted = resolve; });
      const turn: ActiveAntigravityTurn = {
        requestId: input.requestId, prompts: null,
        cancel: async () => {}, result: Promise.resolve() as unknown as Promise<AcpRuntimeTurnResult>,
      };
      active = turn;
      const onAbort = () => { void turn.cancel(); };
      input.signal?.addEventListener("abort", onAbort, { once: true });
      turn.result = runTurn(input, events, markStarted).finally(() => {
        markStarted();
        events.end();
        input.signal?.removeEventListener("abort", onAbort);
        if (active === turn) active = null;
      });
      return {
        requestId: input.requestId,
        promptStarted,
        events,
        result: turn.result,
        cancel: async () => { await turn.cancel(); },
        closeStream: async () => { events.end(); },
      };
    },
    async close(): Promise<void> {
      closed = true;
      const turn = active;
      if (turn) {
        await turn.cancel();
        await Promise.race([
          turn.result.catch(() => undefined),
          new Promise(resolve => setTimeout(resolve, dependencies.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS)),
        ]);
      }
      await retire();
    },
  };
}
