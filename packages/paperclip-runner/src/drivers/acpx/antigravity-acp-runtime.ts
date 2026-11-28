import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AcpRuntimeEvent, AcpRuntimeTurnResult } from "acpx/runtime";
import { createProviderFailure } from "../provider-failure.js";
import { acpRuntimeEventFromValidatedSessionUpdate } from "./acp-session-update-event.js";
import { AntigravitySavedStateIncompatibleError } from "./antigravity-admission.js";
import { neutralizeAntigravityNativeCommands } from "./antigravity-native-commands.js";
import { ANTIGRAVITY_PAPERCLIP_MCP_SERVER, antigravityPlanModeAllows } from "./antigravity-plan-mode.js";
import { retireAntigravityProcess } from "./antigravity-process.js";
import { trackAntigravityProcessLineage, type ProcessTableRead } from "./antigravity-process-lineage.js";
import { ANTIGRAVITY_CLI_AGENT_NAME, antigravitySelections, classifyAntigravityRefusalText } from "./antigravity-swarm-guard.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { awaitVerifiedAcpxProviderOwnership } from "./installation-integrity.js";
import type { AcpxModelStatus } from "./model-verification.js";
import type {
  AcpxMcpServerBinding, AcpxRuntimePort, AcpxRuntimePortIdentity, AcpxRuntimePortOpenOptions,
  AcpxRuntimeTurn, AcpxRuntimeTurnInput,
} from "./runtime-host.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_CANCEL_GRACE_MS = 5_000;
const EXIT_OUTPUT_GRACE_MS = 200;
const SESSION_RECORD_FILE = "antigravity-session.json";
const PROCESS_LOST_CODE = "ACPX_PROVIDER_PROCESS_LOST";
const PROCESS_LOST_MESSAGE = "The Antigravity process exited unexpectedly.";
const WORD_JOINER = "\u2060";

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

export interface AntigravityAcpRuntimeDependencies {
  requestTimeoutMs?: number;
  cancelGraceMs?: number;
  awaitProviderOwnership?: (child: ChildProcess) => Promise<void>;
  lineageSampleIntervalMs?: number;
  readProcessTable?: () => Promise<ProcessTableRead>;
}

class ProcessLostError extends Error {
  readonly code = PROCESS_LOST_CODE;
  constructor() { super(PROCESS_LOST_MESSAGE); }
}

class RpcError extends Error {
  constructor(readonly method: string, readonly error: Json) {
    super(`${method} failed: ${typeof error.message === "string" ? error.message.slice(0, 500) : "provider error"}`);
  }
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

class Connection {
  #next = 1;
  #pending = new Map<number, { method: string; resolve: (value: Json) => void; reject: (error: Error) => void }>();
  #buffer = "";
  #queue: Promise<void> = Promise.resolve();
  #lost: Error | null = null;
  readonly exited: Promise<void>;
  onNotification: (method: string, params: Json) => void = () => {};
  onRequest: (method: string, params: Json) => Promise<unknown> = async () => { throw new Error("unsupported"); };
  onLost: () => void = () => {};

  constructor(readonly child: ChildProcessWithoutNullStreams) {
    this.exited = new Promise(resolve => child.once("exit", () => {
      if (child.stdout.readableEnded || child.stdout.destroyed) { resolve(); return; }
      const timer = setTimeout(resolve, EXIT_OUTPUT_GRACE_MS);
      child.stdout.once("close", () => { clearTimeout(timer); resolve(); });
    }));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.#buffer += chunk;
      if (this.#buffer.length > 16 * 1024 * 1024) { this.#fail(new Error("Antigravity CLI output exceeded its bound")); return; }
      for (let index = this.#buffer.indexOf("\n"); index >= 0; index = this.#buffer.indexOf("\n")) {
        const line = this.#buffer.slice(0, index);
        this.#buffer = this.#buffer.slice(index + 1);
        if (line.trim()) {
          this.#queue = this.#queue.then(() => new Promise<void>(resolve => setImmediate(() => {
            try { this.#line(line); } catch (error) {
              this.#fail(error instanceof Error ? error : new Error("Antigravity CLI message could not be handled"));
            }
            resolve();
          })));
        }
      }
    });
    child.stderr.resume();
    child.stdin.on("error", () => undefined);
    void this.exited.then(() => { void this.#queue.then(() => this.#fail(new ProcessLostError())); });
  }

  get lost(): Error | null { return this.#lost; }

  async drain(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve));
    await this.#queue;
  }

  #fail(error: Error): void {
    if (this.#lost) return;
    this.#lost = error;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    this.onLost();
  }

  #line(line: string): void {
    let message: Json;
    try { message = record(JSON.parse(line)); } catch { return; }
    const { id, method } = message;
    if (typeof method === "string") {
      if (id === undefined) { this.onNotification(method, record(message.params)); return; }
      void this.onRequest(method, record(message.params)).then(
        result => this.#write({ jsonrpc: "2.0", id, result }),
        () => this.#write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Not supported by Paperclip" } }),
      );
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (message.error !== undefined) pending.reject(new RpcError(pending.method, record(message.error)));
    else pending.resolve(record(message.result));
  }

  #write(message: Json): void {
    if (this.#lost || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params: Json, timeoutMs: number | null): Promise<Json> {
    if (this.#lost) return Promise.reject(this.#lost);
    const id = this.#next++;
    return new Promise<Json>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = <T>(fn: (value: T) => void) => (value: T) => { if (timer) clearTimeout(timer); fn(value); };
      this.#pending.set(id, { method, resolve: settle(resolve), reject: settle(reject) });
      if (timeoutMs !== null) {
        timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new AntigravityAcpError("ANTIGRAVITY_RPC_TIMEOUT", `Antigravity did not answer ${method} in time.`));
        }, timeoutMs);
      }
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Json): void { this.#write({ jsonrpc: "2.0", method, params }); }
}

class EventQueue implements AsyncIterable<AcpRuntimeEvent> {
  #items: AcpRuntimeEvent[] = [];
  #waiter: (() => void) | null = null;
  #ended = false;
  push(event: AcpRuntimeEvent): void { if (this.#ended) return; this.#items.push(event); this.#waiter?.(); }
  end(): void { this.#ended = true; this.#waiter?.(); }
  async *[Symbol.asyncIterator](): AsyncIterator<AcpRuntimeEvent> {
    for (;;) {
      const item = this.#items.shift();
      if (item) { yield item; continue; }
      if (this.#ended) return;
      await new Promise<void>(resolve => { this.#waiter = resolve; });
      this.#waiter = null;
    }
  }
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
  const available = record(sessionResult.models).availableModels;
  if (!Array.isArray(available)) return [];
  return available.flatMap(entry => {
    const id = record(entry).modelId;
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

function addUsage(total: Json | null, usage: unknown): Json | null {
  const value = record(usage);
  if (Object.keys(value).length === 0) return total;
  const next: Json = { ...(total ?? {}) };
  for (const key of ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"]) {
    if (typeof value[key] === "number") next[key] = (typeof next[key] === "number" ? next[key] as number : 0) + (value[key] as number);
  }
  return next;
}

interface SavedAntigravitySession {
  sessionId: string;
  cwd: string;
  model: string;
  readOnly: boolean;
}

async function readSavedSession(stateDirectory: string): Promise<SavedAntigravitySession | null> {
  try {
    const parsed = record(JSON.parse(await readFile(join(stateDirectory, SESSION_RECORD_FILE), "utf8")));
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
  connection: Connection,
  sessionId: string,
  model: string,
  timeoutMs: number,
  selections: Map<string, string>,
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
  if (reply) for (const [k, v] of antigravitySelections(reply)) selections.set(k, v);
  await connection.drain();
  if (selections.size > 0 && !confirmedModelMatches(selections, model)) {
    // Some models may require setting family and thought_level separately.
    const cut = model.lastIndexOf("-");
    if (cut > 0) {
      const family = model.slice(0, cut);
      const level = model.slice(cut + 1);
      try {
        const r1 = await connection.request("session/set_config_option", { sessionId, configId: "model", value: family }, timeoutMs);
        for (const [k, v] of antigravitySelections(r1)) selections.set(k, v);
        const r2 = await connection.request("session/set_config_option", { sessionId, configId: "thought_level", value: level }, timeoutMs);
        for (const [k, v] of antigravitySelections(r2)) selections.set(k, v);
        await connection.drain();
      } catch {
        // Handled by confirmation check below.
      }
    }
  }
  if (selections.size > 0 && !confirmedModelMatches(selections, model)) {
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
  options.signal?.throwIfAborted();
  const requestTimeoutMs = dependencies.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let currentModel = options.profile.reportedModelId?.trim() ?? "";
  if (!currentModel) {
    throw new AntigravityAcpError("ANTIGRAVITY_MODEL_REQUIRED", "Antigravity requires an explicit model.", "invalid_request");
  }

  options.assertWorkspaceHeld?.();
  const lifetime = options.credentialFenceFds && options.activateCredentialFenceOwner
    ? { credentialFenceFds: options.credentialFenceFds, activateCredentialFenceOwner: options.activateCredentialFenceOwner }
    : undefined;
  const child = options.command.spawn([], { cwd: options.cwd, env: { ...options.launchEnvironment } }, lifetime) as ChildProcessWithoutNullStreams;
  const connection = new Connection(child);
  const lineage = trackAntigravityProcessLineage(child.pid, {
    sampleIntervalMs: dependencies.lineageSampleIntervalMs,
    readTable: dependencies.readProcessTable,
  });
  let retirement: Promise<void> | null = null;
  const retire = () => retirement ??= retireAntigravityProcess(child, connection.exited)
    .finally(() => lineage.terminate())
    .catch((error: unknown) => { retirement = null; throw error; });

  const selections = new Map<string, string>();
  let updateListener: ((params: Json) => void) | null = null;
  connection.onNotification = (method, params) => {
    if (method !== "session/update") return;
    const update = record(params.update);
    if (update.sessionUpdate === "config_option_update") {
      for (const [k, v] of antigravitySelections(update)) selections.set(k, v);
    } else if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
      selections.set("mode", update.currentModeId);
    }
    updateListener?.(params);
  };

  const planPolicy = {
    paperclipServerOwned: options.mcpServers.some(server => server.runnerOwned && server.name === ANTIGRAVITY_PAPERCLIP_MCP_SERVER),
    paperclipTools: new Set(options.paperclipTools ?? []),
  };

  const abortAdmission = () => { void retire().catch(() => undefined); };
  options.signal?.addEventListener("abort", abortAdmission, { once: true });

  let sessionId: string;
  let availableModelIds: string[] = [];
  const mcpServers = formatMcpServers(options.mcpServers);
  const hasApiKey = typeof options.launchEnvironment.GEMINI_API_KEY === "string" && options.launchEnvironment.GEMINI_API_KEY.trim().length > 0;
  try {
    await (dependencies.awaitProviderOwnership ?? awaitVerifiedAcpxProviderOwnership)(child);
    options.signal?.throwIfAborted();
    const initialized = await connection.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "paperclip-runner", version: "1" },
    }, requestTimeoutMs);
    options.signal?.throwIfAborted();
    const info = record(initialized.agentInfo);
    if (info.name !== ANTIGRAVITY_CLI_AGENT_NAME || info.version !== ANTIGRAVITY_RUNTIME_VERSION) {
      throw new AntigravityAcpError("ANTIGRAVITY_IDENTITY_MISMATCH", "Antigravity runtime did not report its pinned version.");
    }
    const appendCap = record(record(record(record(initialized.agentCapabilities)._meta).antigravity).systemPrompt).append;
    if (appendCap !== true) {
      throw new AntigravityAcpError("ANTIGRAVITY_CAPABILITY_MISMATCH", "Antigravity runtime does not support Paperclip system instructions.");
    }
    if (hasApiKey) {
      await connection.request("authenticate", { methodId: "gemini-api-key" }, requestTimeoutMs);
      options.signal?.throwIfAborted();
    }

    const sessionMeta = options.systemInstructions
      ? { antigravity: { systemPrompt: { append: options.systemInstructions } } }
      : undefined;
    let opened: Json;
    if (options.restoringSession === true) {
      const saved = await readSavedSession(options.stateDirectory);
      if (!saved || saved.cwd !== options.cwd || saved.readOnly !== (options.readOnly === true)) {
        throw new AntigravitySavedStateIncompatibleError("the saved Antigravity conversation is missing or changed scope");
      }
      try {
        opened = await connection.request("session/resume", {
          sessionId: saved.sessionId,
          cwd: options.cwd,
          mcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        }, requestTimeoutMs);
        sessionId = typeof opened.sessionId === "string" && opened.sessionId ? opened.sessionId : saved.sessionId;
      } catch (error) {
        if (error instanceof RpcError && (error.error.code === -32000 || /auth/i.test(String(error.error.message)))) {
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
        if (error instanceof RpcError && (error.error.code === -32000 || /auth/i.test(String(error.error.message)))) {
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
    for (const [k, v] of antigravitySelections(opened)) selections.set(k, v);
    availableModelIds = extractAvailableModelIds(opened);
    if (availableModelIds.length > 0 && !availableModelIds.includes(currentModel)) {
      throw new AntigravityAcpError(
        "ANTIGRAVITY_MODEL_UNAVAILABLE",
        `Model ${currentModel} is not available for this Google Antigravity connection. Choose an available model and try again.`,
        "model_unavailable",
      );
    }
    if (options.readOnly === true) {
      await connection.request("session/set_mode", { sessionId, modeId: "plan" }, requestTimeoutMs);
    }
    await applyModelSelection(connection, sessionId, currentModel, requestTimeoutMs, selections);
    await writeSavedSession(options.stateDirectory, {
      sessionId,
      cwd: options.cwd,
      model: currentModel,
      readOnly: options.readOnly === true,
    }).catch(() => undefined);
    options.signal?.throwIfAborted();
  } catch (error) {
    options.signal?.removeEventListener("abort", abortAdmission);
    await rm(join(options.stateDirectory, SESSION_RECORD_FILE), { force: true }).catch(() => undefined);
    const cleanup = retire();
    options.retainFailedAdmissionCleanup(cleanup);
    await cleanup.catch(() => undefined);
    throw error;
  }

  options.signal?.removeEventListener("abort", abortAdmission);
  const status: Json = {
    antigravityVersion: ANTIGRAVITY_RUNTIME_VERSION,
  };
  let active: { cancel(reason?: string): Promise<void>; result: Promise<AcpRuntimeTurnResult> } | null = null;
  let closed = false;

  const runTurn = async (input: AcpxRuntimeTurnInput, events: EventQueue, started: () => void): Promise<AcpRuntimeTurnResult> => {
    let cancelled = false;
    let wake: (() => void) | null = null;
    active!.cancel = async () => { cancelled = true; connection.notify("session/cancel", { sessionId }); wake?.(); };
    status.lastRequestId = input.requestId;
    let transcript = "";
    let streamedUsage: Json | null = null;

    updateListener = params => {
      if (params.sessionId !== sessionId) return;
      const update = record(params.update);
      const event = acpRuntimeEventFromValidatedSessionUpdate({ method: "session/update", params });
      if (!event) return;
      if (update.sessionUpdate === "usage_update") {
        const breakdown = record(record(event).breakdown);
        if (Object.keys(breakdown).length > 0) streamedUsage = breakdown;
      }
      if (event.type === "text_delta" && event.stream === "output") transcript += event.text;
      events.push(event);
    };

    connection.onRequest = async (method, params) => {
      if (method !== "session/request_permission" || params.sessionId !== sessionId) throw new Error("unsupported");
      const choices = Array.isArray(params.options) ? params.options.map(record) : [];
      const pick = (outcome: "allow_once" | "reject_once" | "allow_always" | "reject_always") => {
        const fallbackKind = outcome.startsWith("allow") ? "allow_once" : "reject_once";
        const option = choices.find(choice => choice.kind === outcome) ?? choices.find(choice => choice.kind === fallbackKind);
        return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
      };
      if (options.readOnly === true) {
        return pick(antigravityPlanModeAllows({ raw: params }, planPolicy) ? "allow_once" : "reject_once");
      }
      if (input.onPermissionRequest) {
        try {
          const permAbort = new AbortController();
          const decision = await input.onPermissionRequest(
            params as Parameters<NonNullable<AcpxRuntimeTurnInput["onPermissionRequest"]>>[0],
            { signal: input.signal ?? permAbort.signal, responseDelivery: Promise.resolve() },
          );
          const outcome = decision?.outcome;
          const choiceKind = outcome === "allow_once" || outcome === "allow_always" || outcome === "reject_once" || outcome === "reject_always"
            ? outcome : "reject_once";
          return pick(choiceKind);
        } catch {
          return pick("reject_once");
        }
      }
      return pick(options.permissionMode === "approve-all" ? "allow_once" : "reject_once");
    };

    const keepUsage = (reported: unknown) => {
      const answered = record(reported);
      const usage = Object.keys(answered).length > 0 ? addUsage(null, answered) : streamedUsage ? addUsage(null, streamedUsage) : null;
      if (usage) {
        status.terminalPromptUsage = {
          requestId: input.requestId,
          promptId: `${input.requestId}:antigravity`,
          event: { type: "status", tag: "usage_update", text: "terminal prompt usage", breakdown: usage },
        };
      }
    };

    const dispatch = input.dispatchJournal?.markReceived() ? input.dispatchJournal : null;
    try {
      dispatch?.markDispatched();
      const promptText = neutralizeOrdinaryAntigravityPrompt(input.text);
      const response = connection.request("session/prompt", { sessionId, prompt: [{ type: "text", text: promptText }] }, null);
      started();
      const interrupted = new Promise<"interrupted">(resolve => { wake = () => resolve("interrupted"); });
      const outcome = await Promise.race([response, interrupted]);
      if (outcome === "interrupted") {
        const grace = dependencies.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
        const settled = await Promise.race([
          response.then(reply => ({ reply }), () => ({ reply: null })),
          new Promise<null>(resolve => setTimeout(() => resolve(null), grace)),
        ]);
        keepUsage(settled?.reply?.usage);
        if (!settled) await retire().catch(() => undefined);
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
          provider: { kind: refusal.kind, ...(refusal.httpStatus ? { httpStatus: refusal.httpStatus } : {}), ...(refusal.status ? { status: refusal.status } : {}) },
        });
        return { status: "failed", error: { code: refusal.kind === "authentication" ? "ANTIGRAVITY_AUTH_REQUIRED" : "ANTIGRAVITY_PROVIDER_REFUSED", message: refusal.message, retryable: false } };
      }
      return { status: "completed", stopReason };
    } catch (error) {
      keepUsage(undefined);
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
      updateListener = null;
      wake = null;
    }
  };

  return {
    async identity(): Promise<AcpxRuntimePortIdentity> {
      return {
        mode: "persistent",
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
      await applyModelSelection(connection, sessionId, normalized, requestTimeoutMs, selections);
      currentModel = normalized;
      await writeSavedSession(options.stateDirectory, {
        sessionId,
        cwd: options.cwd,
        model: currentModel,
        readOnly: options.readOnly === true,
      }).catch(() => undefined);
    },
    startTurn(input: AcpxRuntimeTurnInput): AcpxRuntimeTurn {
      if (closed) throw new Error("The Antigravity session is closed");
      if (active) throw new Error("An Antigravity turn is already running");
      const events = new EventQueue();
      let markStarted!: () => void;
      const promptStarted = new Promise<void>(resolve => { markStarted = resolve; });
      const turn = { cancel: async (_reason?: string) => {}, result: Promise.resolve() as unknown as Promise<AcpRuntimeTurnResult> };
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
        await Promise.race([turn.result, new Promise(resolve => setTimeout(resolve, dependencies.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS))]);
      }
      await retire();
    },
  };
}
