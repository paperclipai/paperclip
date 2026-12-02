import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  createAcpRuntime,
  createAgentRegistry,
  createRuntimeStore,
  type AcpRuntime,
  type AcpRuntimeEvent,
  type AcpRuntimeHandle,
  type AcpRuntimeTurnResult,
} from "acpx/runtime";
import { AI_GATEWAY_BRIDGE_REQUEST_TIMEOUT_MS } from "@paperclipai/shared";
import {
  splitWindowsAgentCommand,
  stockAcpRuntimeOptions,
} from "@paperclipai/adapter-utils/acpx-engine/stock-runtime-options";

export type GatewayAgent = "claude" | "codex" | "gemini" | "kimi" | "custom";

export interface GatewayAcpSessionOptions {
  sessionKey: string;
  agent: GatewayAgent;
  agentCommand: string;
  cwd: string;
  stateDir: string;
  model?: string;
  env?: Record<string, string>;
  onLog?: (line: string) => void;
}

export interface GatewayAcpTurnInput {
  prompt: string;
  onText: (text: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface GatewayAcpTurnResult {
  text: string;
}

const MAX_QUEUED_TURNS = 32;

export function defaultAgentCommand(agent: GatewayAgent): string | null {
  switch (agent) {
    case "claude":
      return "claude-agent-acp";
    case "codex":
      return "codex-acp";
    case "gemini":
      return "gemini --acp";
    case "kimi":
      return "kimi acp";
    case "custom":
      return null;
  }
}

function buildModelEnvironment(
  agent: GatewayAgent,
  model: string | undefined,
  base: Record<string, string>,
): Record<string, string> {
  if (!model) return base;
  const env = { ...base };
  if (agent === "claude" && !env.ANTHROPIC_MODEL) env.ANTHROPIC_MODEL = model;
  if (agent === "gemini") env.GEMINI_MODEL = model;
  if (agent === "codex") {
    let existing: Record<string, unknown> = {};
    if (env.CODEX_CONFIG) {
      try {
        const parsed: unknown = JSON.parse(env.CODEX_CONFIG);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          existing = parsed as Record<string, unknown>;
        }
      } catch {
        /* A malformed user config is replaced only when a model is requested. */
      }
    }
    env.CODEX_CONFIG = JSON.stringify({ ...existing, model });
  }
  return env;
}

export class GatewayAcpSession {
  private readonly options: GatewayAcpSessionOptions;
  private runtime: AcpRuntime | null = null;
  private handle: AcpRuntimeHandle | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private turnsCompleted = 0;
  private closed = false;

  constructor(options: GatewayAcpSessionOptions) {
    this.options = options;
  }

  get completedTurns(): number {
    return this.turnsCompleted;
  }

  async start(): Promise<void> {
    await this.ensureSession();
  }

  async runTurn(input: GatewayAcpTurnInput): Promise<GatewayAcpTurnResult> {
    if (this.closed) throw new Error("The local gateway is shutting down.");
    if (this.queued >= MAX_QUEUED_TURNS) {
      throw new Error("The local agent is busy. Retry the request.");
    }
    this.queued += 1;
    const run = this.queue.then(
      () => this.performTurn(input),
      () => this.performTurn(input),
    );
    this.queue = run.then(
      () => {
        this.queued -= 1;
      },
      () => {
        this.queued -= 1;
      },
    );
    return run;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue.catch(() => undefined);
    const handle = this.handle;
    this.handle = null;
    if (handle && this.runtime) {
      await this.runtime
        .close({ handle, reason: "gateway shutdown" })
        .catch(() => undefined);
    }
    this.runtime = null;
  }

  private async ensureSession(): Promise<AcpRuntimeHandle> {
    if (this.handle) return this.handle;
    if (!this.runtime) {
      fs.mkdirSync(this.options.stateDir, { recursive: true });
      const command = this.options.agentCommand;
      if (!command.trim()) {
        throw new Error("An agent command is required for the local gateway.");
      }
      const override = process.platform === "win32"
        ? splitWindowsAgentCommand(command)
        : command;
      const baseEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === "string") baseEnv[key] = value;
      }
      const env = buildModelEnvironment(
        this.options.agent,
        this.options.model,
        { ...baseEnv, ...this.options.env },
      );
      this.runtime = createAcpRuntime(stockAcpRuntimeOptions({
        cwd: this.options.cwd,
        sessionStore: createRuntimeStore({ stateDir: this.options.stateDir }),
        agentRegistry: createAgentRegistry({
          overrides: { [this.options.agent]: override },
        }),
        permissionMode: "approve-all",
        nonInteractivePermissions: "deny",
        agentEnvironment: () => env,
        onAgentStderr: (chunk) => {
          this.options.onLog?.(chunk);
        },
      }));
    }
    this.handle = await this.runtime.ensureSession({
      sessionKey: this.options.sessionKey,
      agent: this.options.agent,
      mode: "persistent",
      cwd: this.options.cwd,
      sessionOptions: { env: {} },
    });
    return this.handle;
  }

  private async performTurn(
    input: GatewayAcpTurnInput,
  ): Promise<GatewayAcpTurnResult> {
    if (this.closed) throw new Error("The local gateway is shutting down.");
    const handle = await this.ensureSession();
    const turn = this.runtime!.startTurn({
      handle,
      text: input.prompt,
      mode: "prompt",
      requestId: randomUUID(),
      timeoutMs: AI_GATEWAY_BRIDGE_REQUEST_TIMEOUT_MS - 5_000,
    });

    let text = "";
    let streamError: string | null = null;
    const onAbort = () => {
      void turn.cancel({ reason: "gateway client cancelled" }).catch(() => undefined);
    };
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      for await (const event of turn.events as AsyncIterable<AcpRuntimeEvent>) {
        if (event.type === "text_delta" && event.stream !== "thought") {
          text += event.text;
          await input.onText(event.text);
        } else if (event.type === "error") {
          streamError = event.message;
        }
      }
      const result: AcpRuntimeTurnResult = await turn.result;
      if (streamError) throw new Error(streamError);
      if (result.status === "failed") {
        throw new Error(result.error.message);
      }
      if (result.status === "cancelled") {
        throw new Error("The local agent cancelled this turn.");
      }
      this.turnsCompleted += 1;
      return { text };
    } catch (err) {
      await this.resetHandle("gateway turn failed");
      throw err;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async resetHandle(reason: string): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    if (!handle || !this.runtime) return;
    await this.runtime
      .close({ handle, reason, discardPersistentState: true })
      .catch(() => undefined);
  }
}
