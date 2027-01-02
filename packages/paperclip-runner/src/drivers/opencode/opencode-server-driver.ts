import { OPENCODE_TOOL_CATALOG } from "./tool-catalog.js";
import { OPENROUTER_ATTRIBUTION_HEADERS } from "../openrouter-attribution.js";
import { ensurePrivateDirectory, harnessStateSessionDirectoryName, isInside, prepareHarnessStateSessionRoot, resolveHarnessStateDirectory } from "../harness-state-directory.js";
import { spawn, type ChildProcess } from "node:child_process";
import { resolveCompletionContinuation } from "../completion-continuation.js";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { constants as osConstants } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { parseOpenCodeReasoningMode, type OpenCodeReasoningMode } from "./reasoning-mode.js";
import type { OpenCodeResponsePolicy } from "./response-watch.js";
import { type UpstreamServed } from "./upstream-served.js";
import { isOpenCodeContextOverflowError, openCodeProviderFailure } from "./provider-failure.js";
import {
  createOpenCodeTurnLivenessController,
  parseOpenCodeSessionStatus,
  type OpenCodeTurnLivenessController,
  type OpenCodeTurnLivenessPolicy,
  type OpenCodeTurnStallDecision,
} from "./turn-liveness.js";
import {
  startOpenCodeMemoryKillProbe,
  type OpenCodeMemoryKillEvidence,
  type OpenCodeMemoryKillProbe,
  type OpenCodeMemoryKillProbePaths,
} from "./memory-kill-evidence.js";
import { createOpenCodeCompanyObservability } from "./company-observability.js";
import { OPEN_CODE_STOP_RECEIPT, OpenCodeFailedToolResult, OpenCodeStoppedToolError, OpenCodeStoppedToolResult, type OpenCodeToolStop } from "./stopped-tool-result.js";
import {
  type OpenCodeProviderTrafficEvidence,
  type OpenCodeProviderTrafficMeter,
} from "./provider-traffic.js";
import { startOpenCodePerformanceDiagnostics } from "./performance-diagnostics.js";
import {
  PROVIDER_PERFORMANCE_DIAGNOSTIC,
  PROVIDER_PERFORMANCE_ENV,
  type ProviderPerformanceSpan,
} from "../../contracts/provider-performance.js";
import { annotateOmittedProviderText, parseOpenCodeSseFrames } from "./sse-frames.js";
import { githubCredentialEnvironment } from "../../github-credential-environment.js";
import { configuredOpenCodeEnvironment } from "./environment.js";
import { CONFIGURED_ENVIRONMENT_KEYS, SECRET_ENVIRONMENT_KEYS, configuredSecretEnvironment } from "../../configured-environment.js";
import { prepareOpenCodeOutputCustody } from "./output-custody.js";
import {
  OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS,
  resolveOpenCodeProviderRoute,
  startOpenCodeProviderProxy,
} from "./provider-proxy.js";
import { markOpenCodeConfigDependenciesInstalled } from "./config-dependencies.js";

import {
  CODEX_SKILLLESS_BASE_INSTRUCTIONS,
  createCodexTaskEnvelope,
  type CodexTaskEnvelope,
} from "../../contracts/codex.js";
import {
  PRP_BLOCK_TOOL_NAME,
  PRP_COMPLETION_TOOL_NAME,
  prpSemanticResultConflictMessage,
} from "../../contracts/completion-result.js";
import type {
  HarnessDriver,
  HarnessDriverConfigValidation,
  HarnessDriverDescriptor,
  HarnessSession,
  HarnessSessionRecoveryResult,
  HarnessTranscriptSnapshot,
  OpenHarnessSessionInput,
  PersistedHarnessSession,
  HarnessRuntimeRequest,
  HarnessRuntimeRequestHandoff,
  HarnessRuntimeRequestResolution,
  PaperclipQuestion,
  PaperclipQuestionResponse,
  PaperclipQuestionSet,
} from "../../contracts/harness-driver.js";
import {
  PAPERCLIP_QUESTION_SET_SCHEMA,
  PAPERCLIP_RUNTIME_REQUEST_SCHEMA_V2,
  PROVIDER_ATTACH_REFUSED,
  harnessRuntimeInputExpiredOutcome,
  harnessRuntimeRequestOutcome,
  parseHarnessRuntimeRequestResolution,
  parsePaperclipQuestionSet,
  withRecoveryCause,
} from "../../contracts/harness-driver.js";
import type {
  NativeSessionCapabilities,
  NativeUserMessage,
} from "../../contracts/types.js";
import type { NativeRuntimeContextSnapshot } from "../../contracts/runtime-context.js";
import {
  createProviderTraceFileSink,
  type ProviderTraceFileSink,
} from "../../contracts/provider-trace-file-sink.js";
import type {
  PrpEvent,
  PrpStructuredRunResult,
} from "../../protocol/replay-contract.js";
import { validatePrpStructuredRunResult } from "../../protocol/replay-contract.js";
import { paperclipWorkspaceFileReferencesFromText } from "../../live/workspace-file-reference.js";
import {
  canonicalOpenCodeDisplayToolName,
  canonicalProviderEventsFromOpenCodePart,
  providerFamilyCapabilities,
} from "../../provider-events.js";
import {
  canonicalOpenCodeMcpToolName,
  startOpenCodeMcpBridge,
  type OpenCodeMcpBridge,
  type OpenCodeMcpBridgeOptions,
} from "./mcp-bridge.js";
import { workspaceRootsFor } from "../../tool-file-changes.js";
import {
  mergeOpenCodeWorkspaceChange,
  openCodeWorkspaceFilesFromPart,
} from "./workspace-changes.js";
import { OpenCodeSteeredAnswers } from "./steered-answers.js";
import { OpenCodeSteeredMessages } from "./steered-messages.js";
import { isToolCallDeliberation, controlTokenStart, toolCallMarkupNames, toolCallMarkupStart, visibleBeforeModelScaffolding } from "./tool-call-markup.js";
import {
  materializeNativeRuntimeSkills,
  releaseMaterializedNativeRuntimeSkills,
} from "../runtime-context-materializer.js";

export const OPENCODE_SERVER_DRIVER_KIND = "opencode_server" as const;
export const QUALIFIED_OPENCODE_VERSION = "1.18.34" as const;
export const QUALIFIED_OPENCODE_MODEL =
  "openrouter/deepseek/deepseek-v4-flash-0731" as const;

const OPENCODE_MODEL_MODALITIES = new Set(["text", "audio", "image", "video", "pdf"]);

export interface OpenCodeModelCapabilities {
  attachment?: boolean;
  modalities?: {
    input?: string[];
    output?: string[];
  };
}

export function resolveOpenCodeModelCapabilities(raw: unknown): OpenCodeModelCapabilities {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const source = parsed as Record<string, unknown>;
    const capabilities: OpenCodeModelCapabilities = {};
    if (typeof source.attachment === "boolean") capabilities.attachment = source.attachment;
    if (source.modalities && typeof source.modalities === "object" && !Array.isArray(source.modalities)) {
      const sourceModalities = source.modalities as Record<string, unknown>;
      const modalities: NonNullable<OpenCodeModelCapabilities["modalities"]> = {};
      for (const key of ["input", "output"] as const) {
        const values = sourceModalities[key];
        if (Array.isArray(values) && values.every((value) => typeof value === "string" && OPENCODE_MODEL_MODALITIES.has(value))) {
          modalities[key] = [...values] as string[];
        }
      }
      if (modalities.input !== undefined || modalities.output !== undefined) capabilities.modalities = modalities;
    }
    return capabilities;
  } catch {
    return {};
  }
}

/** Resolve a declared, pinned native dependency without PATH or install fallback. */
export function resolvePinnedOpenCodeCommand(
  issuer: string | URL = import.meta.url,
  target: { platform?: string; architecture?: string } = {},
): string {
  try {
    const platform = target.platform ?? process.platform;
    const architecture = target.architecture ?? process.arch;
    const packageNames: Record<string, string[]> = {
      "linux-x64": ["opencode-linux-x64-baseline"],
      "darwin-arm64": ["opencode-darwin-arm64"],
      "darwin-x64": ["opencode-darwin-x64-baseline"],
    };
    const candidates = packageNames[`${platform}-${architecture}`];
    if (!candidates) {
      throw new Error("OpenCode native target is not qualified");
    }
    const manifestPath = realpathSync(createRequire(issuer).resolve("opencode-ai/package.json"));
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.name !== "opencode-ai" || manifest.version !== QUALIFIED_OPENCODE_VERSION) {
      throw new Error(`OpenCode package version mismatch: expected opencode-ai@${QUALIFIED_OPENCODE_VERSION}`);
    }
    const dependencyRequire = createRequire(manifestPath);
    for (const name of candidates) {
      if (manifest.optionalDependencies?.[name] !== QUALIFIED_OPENCODE_VERSION) {
        throw new Error("OpenCode platform dependency does not match its qualified version");
      }
      let platformManifest: string;
      try {
        platformManifest = realpathSync(dependencyRequire.resolve(`${name}/package.json`));
      } catch (error) {
        if (["MODULE_NOT_FOUND", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          continue;
        }
        throw error;
      }
      const metadata = JSON.parse(readFileSync(platformManifest, "utf8"));
      if (metadata.name !== name || metadata.version !== QUALIFIED_OPENCODE_VERSION
        || !Array.isArray(metadata.os) || !metadata.os.includes(platform)
        || !Array.isArray(metadata.cpu) || !metadata.cpu.includes(architecture)) {
        throw new Error("OpenCode installed platform artifact identity mismatch");
      }
      const root = dirname(platformManifest);
      const executable = realpathSync(resolve(root, "bin/opencode"));
      const inside = relative(root, executable);
      if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
        throw new Error("OpenCode executable escapes its qualified platform package");
      }
      if (!statSync(executable).isFile()) {
        throw new Error("OpenCode executable is not a regular file");
      }
      accessSync(executable, constants.X_OK);
      return executable;
    }
    throw new Error("OpenCode qualified platform dependency is missing");
  } catch (error) {
    throw new Error(
      `Pinned OpenCode runtime unavailable: ${(error as Error).message}. Restore Paperclip's runtime dependencies.`,
      { cause: error },
    );
  }
}

type DynamicToolHandler = (call: {
  tool: string;
  callId: string;
  threadId: string;
  turnId: string;
  arguments: unknown;
  /**
   * Aborts when the MCP client abandons the call (cancel notification or a
   * dropped connection). A handler that has not yet handed the call to its
   * controller must not dispatch it after this fires.
   */
  signal?: AbortSignal;
}) => Promise<unknown>;

export type OpenCodeCompletionFeedback = (result: PrpStructuredRunResult, call: {
  tool: string;
  callId: string;
  threadId: string;
  turnId: string;
  /** Aborts when the MCP client abandons the completion call. */
  signal?: AbortSignal;
}) => Promise<string>;

export interface OpenCodeServerDriverOptions {
  model: string;
  permissionMode?: "allow" | "ask" | "deny";
  taskEnvelope?: CodexTaskEnvelope;
  conversationMode?: "task" | "prepared";
  runnerInstanceId?: string;
  command?: string;
  /** Inherited runner-owned executable descriptor duplicated into the child. */
  commandFd?: number;
  /** Runner-owned executable path lifecycle used only by the macOS proxy. */
  commandLifecycle?: {
    beforeSpawn(): void;
    afterSpawn(): void;
    afterExit?(): void;
  };
  runtimeDirectory: string;
  harnessStateDirectory?: string;
  systemInstructions?: string;
  runtimeContext?: NativeRuntimeContextSnapshot | null;
  environment?: NodeJS.ProcessEnv;
  dynamicTools?: readonly Readonly<Record<string, unknown>>[];
  /** False when `dynamicTools` is the complete catalog and a missing completion tool must not be added. Defaults to true. */
  addCompletionTools?: boolean;
  dynamicToolHandler?: DynamicToolHandler;
  /** Internal native proxy capability: semantic calls have durable PRP ownership. */
  durableToolRequests?: boolean;
  completionFeedback?: OpenCodeCompletionFeedback;
  onSpawn?: (meta: {
    pid: number;
    processGroupId: number | null;
    startedAt: string;
  }) => Promise<void>;
  /** Keep false when an outer supervisor already owns the process group. */
  isolateProcessGroup?: boolean;
  /**
   * Where to read kernel OOM evidence for a killed OpenCode server. Defaults
   * to the host's cgroup v2 and proc mounts on Linux; false disables it.
   */
  memoryKillProbe?: OpenCodeMemoryKillProbePaths | false;
  onDiagnostic?: (message: string) => void;
  livenessPolicy?: Partial<OpenCodeTurnLivenessPolicy>;
  responsePolicy?: Partial<OpenCodeResponsePolicy>;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
}

interface OpenCodeRuntime {
  baseUrl: string;
  authHeader: string;
  version: string;
  contextWindowTokens: number | null;
  permissionMode: "allow" | "ask" | "deny";
  process: ChildProcess;
  memoryKillProbe: OpenCodeMemoryKillProbe | null;
  providerTraffic: OpenCodeProviderTrafficMeter | null;
  bridge: OpenCodeMcpBridge;
  trace: ProviderTraceFileSink | null;
  sensitiveValues: readonly string[];
  performanceDiagnostics: Awaited<ReturnType<typeof startOpenCodePerformanceDiagnostics>> | null;
  close(input?: {
    finalizeTrace?: boolean;
    reason?: string | null;
  }): Promise<void>;
}

/** How long an idle turn stays open for the response to a message it has already accepted. */
const STEERED_RESPONSE_GRACE_MS = 10_000;
const REQUESTED_STEERED_RESPONSE_GRACE_MS = 30_000;
const UNREAD_MESSAGE_PROMPT = "The user sent a message while you worked, and you did not answer it yet. Read it above, act on it, and answer the user.";

const CAPABILITIES: NativeSessionCapabilities = {
  toolCatalog: OPENCODE_TOOL_CATALOG,
  resume: true,
  toolRefreshOnResume: true,
  typedEvents: true,
  typedEventFamilies: providerFamilyCapabilities({
    tool_execution: "available",
    research: "available",
    delegation: "available",
    context: "available",
    artifact: "policy_disabled",
    provider_notice: "available",
  }),
  steering: true,
  interruption: true,
  structuredResult: true,
  read: true,
  reconciliation: true,
  usage: true,
  dynamicTools: true,
  runtimeRequestResolution: true,
  runtimeRequestHandoff: true,
  goals: false,
  threadLineage: false,
  unsupported: ["goals", "threadLineage"],
};

export class OpenCodeServerDriver implements HarnessDriver {
  readonly #options: OpenCodeServerDriverOptions;

  constructor(options: OpenCodeServerDriverOptions) {
    this.#options = options;
  }

  async descriptor(): Promise<HarnessDriverDescriptor> {
    return {
      kind: OPENCODE_SERVER_DRIVER_KIND,
      displayName: "OpenCode server",
      version: QUALIFIED_OPENCODE_VERSION,
      protocolVersion: "http+sse/v1",
      runtimeContextCapabilities: {
        instructions: "native",
        skills: "native",
        mcp: "native",
      },
      capabilities: structuredClone(CAPABILITIES),
    };
  }

  async validateConfig(
    config: unknown,
  ): Promise<HarnessDriverConfigValidation> {
    const candidate = isRecord(config) ? config : {};
    const issues = [];
    const model =
      typeof candidate.model === "string" ? candidate.model.trim() : "";
    if (!validModel(model))
      issues.push({
        path: "model",
        code: "invalid_model",
        message: "OpenCode model must use provider/model form.",
      });
    const command =
      typeof candidate.command === "string"
        ? candidate.command.trim()
        : "opencode";
    if (!command)
      issues.push({
        path: "command",
        code: "invalid_command",
        message: "OpenCode command cannot be empty.",
      });
    const permissionMode = candidate.permissionMode ?? "allow";
    if (
      permissionMode !== "allow" &&
      permissionMode !== "ask" &&
      permissionMode !== "deny"
    ) {
      issues.push({
        path: "permissionMode",
        code: "invalid_permission_mode",
        message: "OpenCode permission mode must be allow, ask, or deny.",
      });
    }
    return issues.length === 0
      ? { ok: true, config: { model, command, permissionMode }, issues: [] }
      : { ok: false, config: null, issues };
  }

  async openSession(input: OpenHarnessSessionInput): Promise<HarnessSession> {
    return this.#open(input, null);
  }

  async recoverSession(
    snapshot: PersistedHarnessSession,
  ): Promise<HarnessSessionRecoveryResult> {
    if (
      snapshot.driverKind !== OPENCODE_SERVER_DRIVER_KIND ||
      !snapshot.runId ||
      !snapshot.normalizedSessionId ||
      !snapshot.driverSessionId
    )
      return {
        recovered: false,
        reason: "persisted OpenCode session identity is incomplete",
      };
    // The store lives where the session was opened. Reading another location
    // would report a missing session while the conversation survives elsewhere.
    if (snapshot.harnessStateDirectory !== this.#options.harnessStateDirectory)
      return {
        recovered: false,
        reason: "persisted OpenCode session keeps its state in a different harness state directory",
        failureClass: PROVIDER_ATTACH_REFUSED,
      };
    try {
      const session = await this.#open(
        {
          runId: snapshot.runId,
          normalizedSessionId: snapshot.normalizedSessionId,
          workingDirectory: await this.#readWorkspace(
            snapshot.normalizedSessionId,
          ),
        },
        snapshot,
      );
      return { recovered: true, session };
    } catch (error) {
      return withRecoveryCause({
        recovered: false,
        reason: redact(String(error), [
          this.#options.environment?.OPENROUTER_API_KEY,
          this.#options.environment?.PAPERCLIP_AI_PROVIDER_KEY,
          this.#options.environment?.PAPERCLIP_AI_PROXY_TOKEN,
          this.#options.environment?.PAPERCLIP_OPENROUTER_PROXY_TOKEN,
          ...OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS.map(
            (key) => this.#options.environment?.[key],
          ),
        ]),
      }, error);
    }
  }

  async #readWorkspace(normalizedSessionId: string): Promise<string> {
    const root = this.#options.harnessStateDirectory === undefined
      ? sessionRoot(this.#options.runtimeDirectory, normalizedSessionId)
      : join(
        await resolveHarnessStateDirectory(this.#options.harnessStateDirectory),
        "opencode",
        harnessStateSessionDirectoryName(normalizedSessionId),
      );
    const raw = await readFile(join(root, "workspace"), "utf8");
    return raw.trim();
  }

  async #open(
    input: OpenHarnessSessionInput,
    snapshot: PersistedHarnessSession | null,
  ): Promise<HarnessSession> {
    const prepareStateStartedAt = Date.now();
    const cwd = validateWorkspace(input.workingDirectory);
    const root = sessionRoot(
      this.#options.runtimeDirectory,
      input.normalizedSessionId,
    );
    const [, harnessState] = await Promise.all([
      mkdir(root, { recursive: true, mode: 0o700 }),
      this.#options.harnessStateDirectory === undefined
        ? Promise.resolve(undefined)
        : prepareOpenCodeHarnessState(this.#options.harnessStateDirectory, input.normalizedSessionId, cwd),
    ]);
    const [workspaceResult, legacyHomesResult, traceResult] = await Promise.allSettled([
      writeFile(join(harnessState?.root ?? root, "workspace"), `${cwd}\n`, { mode: 0o600 }),
      removeLegacyIsolatedHomes(root),
      createProviderTraceFileSink({
        path: this.#options.environment?.PAPERCLIP_PROVIDER_TRACE_PATH,
        provider: "opencode",
        channel: "typescript_opencode_native",
        maxBytes: this.#options.environment?.PAPERCLIP_PROVIDER_TRACE_MAX_BYTES,
      }),
    ]);
    const trace = traceResult.status === "fulfilled" ? traceResult.value : null;
    if (workspaceResult.status === "rejected") {
      await trace?.finish({ reason: "opencode_session_start_failed" });
      throw workspaceResult.reason;
    }
    if (legacyHomesResult.status === "rejected") {
      await trace?.finish({ reason: "opencode_session_start_failed" });
      throw legacyHomesResult.reason;
    }
    if (traceResult.status === "rejected") {
      throw traceResult.reason;
    }
    const startupSpans: ProviderPerformanceSpan[] = [
      {
        name: "opencode.prepare_state",
        startedAtMs: prepareStateStartedAt,
        endedAtMs: Date.now(),
        outcome: "ok",
      },
    ];
    const dataHome = harnessState?.dataHome;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      let session: OpenCodeHarnessSession | null = null;
      let runtime: OpenCodeRuntime | null = null;
      let mcpAndSessionStartedAt: number | null = null;
      let mcpAndSessionRecorded = false;
      try {
        runtime = await startRuntime({
          options: this.#options,
          root,
          ...(dataHome === undefined ? {} : { dataHome }),
          cwd,
          trace,
          onStartupSpan: (span) => {
            startupSpans.push(span);
          },
          onRejectedCall: (call, error) => session?.observeRejectedToolCall(call, error),
          onUpstreamServed: (served) => session?.observeUpstreamServed(served),
          dispatch: (call) => {
            if (session === null)
              throw new Error("OpenCode session is not ready for tool calls");
            return session.dispatchTool(call);
          },
        });
        mcpAndSessionStartedAt = Date.now();
        const fetcher = this.#options.fetch ?? globalThis.fetch;
        const paperclipTools = ensurePaperclipMcpConnected(
          fetcher,
          runtime,
          this.#options.onDiagnostic,
        );
        paperclipTools.catch(() => undefined);
        let providerSessionId =
          snapshot?.providerSessionId ?? snapshot?.driverSessionId ?? null;
        if (providerSessionId !== null) {
          const existing = await api(
            fetcher,
            runtime,
            `/session/${encodeURIComponent(providerSessionId)}`,
          );
          if (!isRecord(existing) || text(existing.id) !== providerSessionId)
            throw new Error("OpenCode resumed a different session");
        } else {
          const created = await api(fetcher, runtime, "/session", {
            method: "POST",
            body: JSON.stringify({ title: `Paperclip ${input.runId}` }),
          });
          providerSessionId = text(record(created).id);
          if (!providerSessionId)
            throw new Error("OpenCode session creation omitted its id");
        }
        await paperclipTools;
        startupSpans.push({
          name: "opencode.mcp_and_session",
          startedAtMs: mcpAndSessionStartedAt,
          endedAtMs: Date.now(),
          outcome: "ok",
        });
        mcpAndSessionRecorded = true;
        session = new OpenCodeHarnessSession({
          runtime,
          fetcher,
          runId: input.runId,
          normalizedSessionId: input.normalizedSessionId,
          providerSessionId,
          workingDirectory: cwd,
          ...(this.#options.harnessStateDirectory === undefined
            ? {}
            : { harnessStateDirectory: this.#options.harnessStateDirectory }),
          runnerInstanceId:
            this.#options.runnerInstanceId ??
            `paperclip-opencode-${input.runId}`,
          model: this.#options.model,
          taskEnvelope:
            this.#options.taskEnvelope ??
            createCodexTaskEnvelope({
              objective: "Complete the supplied task.",
            }),
          conversationMode: this.#options.conversationMode,
          completionTools: [PRP_COMPLETION_TOOL_NAME, PRP_BLOCK_TOOL_NAME].filter(name =>
            (this.#options.addCompletionTools ?? true) || this.#options.dynamicTools?.some(tool => tool.name === name)),
          systemInstructions:
            this.#options.systemInstructions ??
            CODEX_SKILLLESS_BASE_INSTRUCTIONS,
          dynamicToolHandler: this.#options.dynamicToolHandler,
          completionFeedback: this.#options.completionFeedback,
          snapshot,
          now: this.#options.now ?? (() => new Date()),
          observabilityEnvironment: this.#options.environment,
          managedToolNames: this.#options.dynamicTools?.map(tool => text(tool.name)).filter(Boolean),
          onDiagnostic: this.#options.onDiagnostic,
          livenessPolicy: this.#options.livenessPolicy,
          startupSpans: [...startupSpans],
        });
        session.startEventPump();
        return session;
      } catch (error) {
        if (mcpAndSessionStartedAt !== null && !mcpAndSessionRecorded) {
          startupSpans.push({
            name: "opencode.mcp_and_session",
            startedAtMs: mcpAndSessionStartedAt,
            endedAtMs: Date.now(),
            outcome: "failed",
          });
        }
        lastError = error;
        await runtime?.close({ finalizeTrace: false });
        if (attempt === 3 || !retryableOpenCodeStartupError(error)) {
          await trace?.finish({ reason: "opencode_session_start_failed" });
          throw error;
        }
        this.#options.onDiagnostic?.(
          `OpenCode session startup attempt ${attempt} failed; retrying.`,
        );
        await new Promise((resolveDelay) =>
          setTimeout(resolveDelay, 100 * attempt),
        );
      }
    }
    throw lastError;
  }
}

class OpenCodeHarnessSession implements HarnessSession {
  readonly #runtime: OpenCodeRuntime;
  readonly #fetch: typeof globalThis.fetch;
  #runId: string;
  readonly #normalizedSessionId: string;
  readonly #providerSessionId: string;
  readonly #workingDirectory: string;
  readonly #workingRoots: readonly string[];
  readonly #harnessStateDirectory: string | undefined;
  readonly #runnerInstanceId: string;
  readonly #model: string;
  #taskEnvelope: CodexTaskEnvelope;
  readonly #completionTools: readonly string[];
  readonly #systemInstructions: string;
  readonly #dynamicToolHandler?: DynamicToolHandler;
  readonly #completionFeedback?: OpenCodeCompletionFeedback;
  readonly #now: () => Date;
  readonly #events = new AsyncQueue<PrpEvent>();
  readonly #transcript: PrpEvent[] = [];
  readonly #terminalTurns = new Map<string, string>();
  readonly #seenProviderEvents = new Set<string>();
  // The turn that created each native message. A raw OpenCode frame carries
  // no turn identity of its own, so this map — not the mutable active-turn
  // pointer, which can already have moved on to a later turn by the time a
  // straggling frame for this message arrives — is the source of truth for
  // which turn a message's content belongs to.
  readonly #messageTurnIds = new Map<string, string>();
  readonly #messageRoles = new Map<string, string>();
  readonly #steeredMessages = new OpenCodeSteeredMessages();
  readonly #steeredAnswers = new OpenCodeSteeredAnswers();
  #steeredTurnTimer: ReturnType<typeof setTimeout> | undefined;
  #steeredResponseRequested = false;
  readonly #pendingMessageParts = new Map<
    string,
    Array<Record<string, unknown>>
  >();
  readonly #partText = new Map<string, string>();
  readonly #streamingParts = new Map<string, Record<string, unknown>>();
  readonly #completedTextPartIds = new Set<string>();
  readonly #completedReasoningPartIds = new Set<string>();
  /** Latest trimmed text of each reasoning part in the current turn, recorded while it streams. */
  readonly #reasoningTexts = new Map<string, string>();
  /** Completed text parts rejected as reasoning copies; they stay rejected after the reasoning is cleared. */
  readonly #reasoningEchoPartIds = new Set<string>();
  readonly #completedTextParts: Array<{
    partId: string;
    messageId: string | null;
    text: string;
    item: Record<string, unknown>;
    observedSourceSeq: number;
    /**
     * The text ended where the model opened textual call markup, so an
     * output limit in its message cut only that markup, not this text.
     */
    endsBeforeMarkup?: true;
  }> = [];
  readonly #messageUsageFingerprints = new Map<string, string>();
  /** Assistant messages OpenCode stopped at the model output limit. */
  readonly #outputLimitedMessageIds = new Set<string>();
  /** Internal OpenCode compaction summary assistant messages whose prose must not stream or become a reply. */
  readonly #compactionMessageIds = new Set<string>();
  /** Compaction identifiers already emitted as canonical `context.compacted` events. */
  readonly #emittedCompactionIds = new Set<string>();
  #pendingCompactionId: string | null = null;
  #compactionSequence = 0;
  readonly #workspaceChangesByTurn = new Map<string, Record<string, unknown>>();
  #reportedSseCompaction = false;
  readonly #emittedFileReferences = new Set<string>();
  readonly #pendingRuntimeRequests = new Map<
    string,
    {
      request: HarnessRuntimeRequest;
      nativeQuestions: Record<string, unknown>[];
      submittedResponse?: PaperclipQuestionResponse;
      submittedAction?: "accept" | "accept_for_session" | "decline" | "cancel";
      settling?: boolean;
    }
  >();
  #activeTraceFrameId: number | null = null;
  #activeTraceEmittedEventIds: string[] = [];
  #sourceSequence: number;
  #activeTurnId: string | null;
  #performanceBoundaryMs = 0;
  #result: PrpStructuredRunResult | null;
  #resultFingerprint: string | null;
  #acceptedReceipt: { turnId: string; feedback: string } | null = null;
  #resultCallId: string | null;
  #resultTurnId: string | null;
  #discardedToolDebate: { partId: string; sourceSeq: number } | null = null;
  #terminalBoundaryAligned = false;
  #semanticResultTextBoundary: number | null = null;
  #semanticResultProviderMessageId: string | null = null;
  #lastNonTerminalToolSourceSeq = 0;
  #lastToolCallMarkupSourceSeq = 0;
  #lastControlTokenReplySourceSeq = 0;
  #usage: Record<string, unknown> | null = null;
  #upstreamServed: UpstreamServed | null = null;
  readonly #conversationMode: "task" | "prepared";
  #sendFullContext: boolean;
  readonly #companyObservability: ReturnType<typeof createOpenCodeCompanyObservability>;
  #closed = false;
  #completionSettlement: Promise<void> | null = null;
  #turnStartSourceSeq = 0;
  /** The active turn, once it has reported its own non-terminal tool work. */
  #toolWorkTurnId: string | null = null;
  #turnReasoningMode: OpenCodeReasoningMode = "default";
  #emptyResponseRecovery: { turnId: string; attempt: 1 | 2; priorMessages: Set<string>; responseStarted: boolean; responseFinished: boolean } | null = null;
  #emptyResponseAckTimer: ReturnType<typeof setTimeout> | undefined;
  #interruptedTurnId: string | null = null;
  #pendingToolCalls = 0;
  readonly #runningNativeToolParts = new Set<string>();
  readonly #recordedWorkspaceToolParts = new Set<string>();
  /** Known descendant sessions spawned by this session (`childSessionId -> parentSessionId`). */
  readonly #childSessionParents = new Map<string, string>();
  /** Parent delegation `itemId` (`task` tool part id) and owning turn correlated to each child session. */
  readonly #childSessionParentItemIds = new Map<
    string,
    { parentItemId: string; turnId: string }
  >();
  /** Child tool parts buffered briefly while waiting for the parent `task` part's `metadata.sessionId`. */
  readonly #pendingChildToolParts = new Map<
    string,
    Array<{ part: Record<string, unknown>; turnId: string }>
  >();
  /** Maps child-session message ids to their `childSessionId` so frames without `sessionID` stay isolated. */
  readonly #childMessageSessions = new Map<string, string>();
  /** Owning turn id recorded when each child message is first observed so late frames stay bound to their original turn. */
  readonly #childMessageTurnIds = new Map<string, string>();
  /** Active parent `task` delegation item ids not yet correlated to a child session. */
  readonly #uncorrelatedActiveTaskPartIds = new Set<string>();
  /** Last emitted normalized `delegation.updated` payload fingerprint per `${turnId}:${delegationId}`. */
  readonly #lastDelegationUpdatedFingerprints = new Map<string, string>();
  readonly #liveness: OpenCodeTurnLivenessController;
  readonly #recoveredFromSnapshot: boolean;
  #seededRecoveredMessageBoundary = false;
  readonly #priorTurnMessageIds = new Set<string>();
  #promptInFlight = false;
  #abort = new AbortController();

  constructor(input: {
    runtime: OpenCodeRuntime;
    fetcher: typeof globalThis.fetch;
    runId: string;
    normalizedSessionId: string;
    providerSessionId: string;
    workingDirectory: string;
    harnessStateDirectory?: string;
    runnerInstanceId: string;
    model: string;
    conversationMode?: "task" | "prepared";
    taskEnvelope: CodexTaskEnvelope;
    completionTools: readonly string[];
    systemInstructions: string;
    dynamicToolHandler?: DynamicToolHandler;
    completionFeedback?: OpenCodeCompletionFeedback;
    snapshot: PersistedHarnessSession | null;
    now: () => Date;
    observabilityEnvironment?: NodeJS.ProcessEnv;
    managedToolNames?: readonly string[];
    onDiagnostic?: (message: string) => void;
    livenessPolicy?: Partial<OpenCodeTurnLivenessPolicy>;
    startupSpans?: readonly ProviderPerformanceSpan[];
  }) {
    this.#runtime = input.runtime;
    this.#liveness = createOpenCodeTurnLivenessController({
      nowMs: () => this.#now().getTime(),
      isClosed: () => this.#closed,
      activeTurnId: () => this.#activeTurnId,
      isTurnTerminal: (turnId) => this.#terminalTurns.has(turnId),
      isTurnInterrupted: (turnId) => this.#interruptedTurnId === turnId,
      isEmptyResponseRecoveryArmed: () => this.#emptyResponseAckTimer !== undefined,
      hasPendingWork: () => this.#promptInFlight || this.#pendingToolCalls > 0 || this.#pendingRuntimeRequests.size > 0,
      hasActiveNativeTools: () => this.#runningNativeToolParts.size > 0,
      clearStaleNativeTools: () => { this.#runningNativeToolParts.clear(); },
      providerInflightResponses: () => this.#runtime.providerTraffic?.evidence().providerInflightResponses,
      awaitCompletionSettlement: async () => { await this.#completionSettlement; },
      readSessionStatus: async () => record(await api(this.#fetch, this.#runtime, "/session/status", {}, 5_000))[this.#providerSessionId] ?? null,
      readRecentMessages: () => api(this.#fetch, this.#runtime, `/session/${encodeURIComponent(this.#providerSessionId)}/message?limit=5`, {}, 5_000),
      priorTurnMessageIds: () => this.#priorTurnMessageIds,
      emitRetryDiagnostic: (turnId, attempt, message) => this.#emit("harness.diagnostic", {
        code: "opencode_session_retrying", attempt, message: redact(message, this.#runtime.sensitiveValues).slice(0, 500),
      }, { turnId }),
      replayReconciledEvent: (event) => this.#mapProviderEvent(event),
      failStalledTurn: (turnId, stall) => this.#failStalledTurn(turnId, stall),
      providerSessionId: input.providerSessionId,
    }, input.livenessPolicy);
    this.#companyObservability = createOpenCodeCompanyObservability({
      environment: input.observabilityEnvironment, model: input.model, sensitiveValues: input.runtime.sensitiveValues,
      managedToolNames: input.managedToolNames,
      onDiagnostic: input.onDiagnostic ?? ((message) => console.warn(message)),
    });
    this.#fetch = input.fetcher;
    this.#runId = input.runId;
    this.#sourceSequence = 0;
    this.#normalizedSessionId = input.normalizedSessionId;
    this.#providerSessionId = input.providerSessionId;
    this.#workingDirectory = input.workingDirectory;
    this.#workingRoots = workspaceRootsFor(input.workingDirectory);
    this.#harnessStateDirectory = input.harnessStateDirectory;
    this.#runnerInstanceId = input.runnerInstanceId;
    this.#model = input.model;
    this.#conversationMode = input.conversationMode ?? "task";
    this.#taskEnvelope = input.taskEnvelope;
    this.#completionTools = input.completionTools;
    this.#systemInstructions = input.systemInstructions;
    this.#dynamicToolHandler = input.dynamicToolHandler;
    this.#completionFeedback = input.completionFeedback;
    this.#now = input.now;
    this.#recoveredFromSnapshot = input.snapshot !== null;
    this.#sendFullContext = input.snapshot === null && this.#conversationMode !== "prepared";
    this.#sourceSequence = input.snapshot?.lastSourceSequence ?? 0;
    this.#activeTurnId = input.snapshot?.activeTurnId ?? null;
    const restored = input.snapshot?.semanticResult ?? null;
    this.#result = restored?.result ?? null;
    this.#resultFingerprint = restored?.fingerprint ?? null;
    this.#resultCallId = restored?.callId ?? null;
    this.#resultTurnId = restored?.turnId ?? null;
    for (const terminal of input.snapshot?.terminalTurns ?? []) {
      this.#terminalTurns.set(terminal.turnId, terminal.fingerprint);
    }
    if (this.#activeTurnId && this.#terminalTurns.has(this.#activeTurnId)) {
      this.#activeTurnId = null;
    }
    if (this.#activeTurnId) {
      this.#liveness.onTurnStarted(this.#activeTurnId, { resumed: true });
    }
    this.#emit(input.snapshot ? "session.resumed" : "session.started", {
      driverSessionId: input.providerSessionId,
      providerSessionId: input.providerSessionId,
      context: {
        protocolVersion: "http+sse/v1",
        opencodeVersion: input.runtime.version,
        model: input.model,
        modelProvider: input.model.split("/", 1)[0],
        workingDirectory: input.workingDirectory,
        environmentKeys: sanitizedEnvironmentKeys(),
        permissionMode: input.runtime.permissionMode,
      },
    });
    this.#emit(
      "item.completed",
      {
        kind: "model",
        text: `${input.model} (OpenCode ${input.runtime.version})`,
        model: {
          name: input.model,
          provider: input.model.split("/", 1)[0],
          opencodeVersion: input.runtime.version,
        },
      },
      { itemId: `${input.providerSessionId}:model` },
    );
    if (input.startupSpans && input.startupSpans.length > 0) {
      this.#emit("harness.diagnostic", {
        code: PROVIDER_PERFORMANCE_DIAGNOSTIC,
        spans: input.startupSpans,
      });
    }
  }

  ids() {
    return {
      driverSessionId: this.#providerSessionId,
      providerSessionId: this.#providerSessionId,
      displayId: this.#providerSessionId,
    };
  }

  attachRun(input: { runId: string; completionContract?: { revision: string; criterionIds: readonly string[] } }): void {
    if (this.#activeTurnId !== null)
      throw new Error("opencode_run_attach_busy");
    if (!input.runId) throw new Error("opencode_run_attach_invalid");
    const contract = input.completionContract;
    if (contract !== undefined && (!contract.revision.trim() || contract.criterionIds.length === 0
      || contract.criterionIds.some((id) => typeof id !== "string" || !id.trim())))
      throw new Error("opencode_run_attach_invalid");
    this.#runId = input.runId;
    // A retained process serves later runs. Each run's finish claim must name
    // that run's own contract revision, not the first run's.
    if (contract !== undefined) {
      this.#taskEnvelope = {
        ...this.#taskEnvelope,
        completionContract: {
          revision: contract.revision.trim(),
          criteria: contract.criterionIds.map((id) => ({
            id: id.trim(),
            requirement: `Satisfy the Paperclip completion criterion ${id.trim()}.`,
          })),
        },
      };
    }
    this.#result = null;
    this.#resultFingerprint = null;
    this.#acceptedReceipt = null;
    this.#resultCallId = null;
    this.#resultTurnId = null;
    this.#discardedToolDebate = null;
    this.#terminalBoundaryAligned = false;
    this.#semanticResultTextBoundary = null;
    this.#semanticResultProviderMessageId = null;
    this.#lastNonTerminalToolSourceSeq = 0;
    this.#lastToolCallMarkupSourceSeq = 0;
    this.#lastControlTokenReplySourceSeq = 0;
    this.#completedTextPartIds.clear();
    this.#completedReasoningPartIds.clear();
    this.#reasoningTexts.clear();
    this.#reasoningEchoPartIds.clear();
    this.#completedTextParts.length = 0;
    this.#outputLimitedMessageIds.clear();
    this.#upstreamServed = null;
    if (this.#usage) {
      const { upstreamProvider: _upstreamProvider, providerRequestId: _providerRequestId, ...usage } = this.#usage;
      this.#usage = usage;
    }
    // `#terminalTurns` clears here for its own persisted-snapshot bookkeeping.
    // The late-frame gate in `#emit` does not depend on this map: it compares
    // against `#activeTurnId` directly, so a frame for the just-finished turn
    // stays blocked even after this new run attaches (see `#emit`).
    this.#terminalTurns.clear();
    this.#childSessionParentItemIds.clear();
    this.#pendingChildToolParts.clear();
    this.#uncorrelatedActiveTaskPartIds.clear();
    this.#lastDelegationUpdatedFingerprints.clear();
    this.#sendFullContext = false;
    this.#emit("run.attached", { runId: input.runId, sameSession: true });
  }

  events(): AsyncIterable<PrpEvent> {
    return this.#events;
  }

  startEventPump(): void {
    if (this.#activeTurnId && !this.#closed) {
      this.#liveness.arm(this.#liveness.policy.resumeReconcileDelayMs);
    }
    void this.#recoverPendingRuntimeRequests()
      .catch((error) =>
        this.#emit("harness.diagnostic", {
          code: "opencode_runtime_request_recovery_failed",
          message: redact(String(error), this.#runtime.sensitiveValues),
        }),
      )
      .finally(() => this.#pumpEvents());
  }

  supportsTurnReasoning(): boolean {
    return this.#model.startsWith("openrouter/");
  }

  async startTurn(input: {
    message: NativeUserMessage;
    reasoningMode?: OpenCodeReasoningMode;
  }): Promise<{ turnId: string }> {
    if (this.#activeTurnId !== null)
      throw new Error("OpenCode session already has an active turn");
    const reasoningMode = parseOpenCodeReasoningMode(input.reasoningMode);
    if (input.reasoningMode !== undefined && !this.#model.startsWith("openrouter/")) {
      throw new Error("Per-turn OpenCode reasoning is supported only for OpenRouter models");
    }
    const turnId = `turn-${randomBytes(12).toString("hex")}`;
    this.#streamingParts.clear();
    this.#activeTurnId = turnId;
    this.#turnStartSourceSeq = this.#sourceSequence;
    this.#terminalBoundaryAligned = false;
    this.#semanticResultTextBoundary = null;
    this.#semanticResultProviderMessageId = null;
    this.#discardedToolDebate = null;
    this.#turnReasoningMode = reasoningMode;
    this.#emptyResponseRecovery = null;
    this.#interruptedTurnId = null;
    this.#pendingCompactionId = null;
    this.#steeredMessages.reset();
    this.#steeredAnswers.reset();
    this.#steeredResponseRequested = false;
    this.#clearSteeredTurnTimer();
    this.#runningNativeToolParts.clear();
    for (const id of this.#messageRoles.keys()) this.#priorTurnMessageIds.add(id);
    this.#liveness.onTurnStarted(turnId);
    this.#emit("turn.submitted", {
      envelopeSchema: this.#taskEnvelope.schema,
      text: input.message.text,
    }, { turnId });
    this.#emit("turn.accepted", { turnId }, { turnId });
    this.#emit("turn.started", { status: "inProgress" }, { turnId });
    // Keep the task envelope only on the initial task-mode wake. OpenCode
    // rebuilds system instructions from the latest user message, so system
    // instructions must still accompany every prompt (including recovery).
    const prompt = this.#sendFullContext
      ? JSON.stringify({
          task: this.#taskEnvelope,
          message: input.message.text,
        })
      : input.message.text;
    this.#promptInFlight = true;
    try {
      if (this.#recoveredFromSnapshot && !this.#seededRecoveredMessageBoundary) {
        this.#seededRecoveredMessageBoundary = true;
        const tail = await api(
          this.#fetch,
          this.#runtime,
          `/session/${encodeURIComponent(this.#providerSessionId)}/message?limit=1`,
          { signal: this.#abort.signal },
          3_000,
        ).catch(() => null);
        if (Array.isArray(tail)) {
          for (const entry of tail) {
            const info = record(record(entry).info);
            const id = text(info.id, text(info.messageID, text(info.messageId)));
            if (id) this.#priorTurnMessageIds.add(id);
          }
        }
        if (this.#closed) {
          throw new Error("OpenCode session closed before prompt submission");
        }
        if (this.#activeTurnId !== turnId || this.#interruptedTurnId === turnId) {
          if (
            this.#activeTurnId === turnId &&
            this.#interruptedTurnId === turnId &&
            !this.#terminalTurns.has(turnId)
          ) {
            this.#liveness.clear(turnId);
            this.#terminalTurns.set(
              turnId,
              canonicalJson({ status: "cancelled", semanticResult: this.#resultFingerprint }),
            );
            this.#settlePendingRuntimeRequestsForTurn(turnId);
            this.#emit("turn.cancelled", { status: "cancelled" }, { turnId });
            this.#activeTurnId = null;
          }
          return { turnId };
        }
      }
      await this.#submitPrompt(prompt);
    } finally {
      this.#promptInFlight = false;
    }
    if (this.#activeTurnId === turnId && !this.#closed) {
      this.#liveness.arm();
    }
    this.#sendFullContext = false;
    return { turnId };
  }

  async #submitPrompt(prompt: string, reasoningMode: OpenCodeReasoningMode = this.#turnReasoningMode): Promise<void> {
    const [providerID, ...modelParts] = this.#model.split("/");
    const modelID = modelParts.join("/");
    await api(
      this.#fetch,
      this.#runtime,
      `/session/${encodeURIComponent(this.#providerSessionId)}/prompt_async`,
      {
        method: "POST",
        signal: this.#abort.signal,
        body: JSON.stringify({
          // OpenCode 1.18's PromptPayload carries the provider and model at the
          // top level.  Older examples used a nested `model` object; 1.18
          // silently ignores that shape and falls back to the configured model,
          // which can turn `openrouter/deepseek/...` into a duplicated provider
          // lookup. Keep Paperclip's persisted provider/model form, but adapt it
          // at this HTTP boundary.
          providerID,
          modelID,
          // Always select the empty default variant on an ordinary turn so a
          // previous disabled turn cannot change this turn's provider defaults.
          ...(providerID === "openrouter"
            ? { variant: reasoningMode === "disabled" ? "paperclip-no-reasoning" : "paperclip-default" }
            : {}),
          // Keep question enabled in the isolated config. OpenCode 1.18.32
          // turns a prompt's deprecated `tools` map into replacement session
          // permissions, so a sparse override here discards the session policy.
          system: this.#systemInstructions,
          parts: [{ type: "text", text: prompt }],
        }),
      },
    );
  }

  #clearEmptyResponseAckTimer(): void {
    clearTimeout(this.#emptyResponseAckTimer);
    this.#emptyResponseAckTimer = undefined;
  }

  #armEmptyResponseAckTimer(turnId: string, message: string): void {
    if (this.#emptyResponseAckTimer) return;
    this.#emptyResponseAckTimer = setTimeout(() => {
      this.#emptyResponseAckTimer = undefined;
      this.#failEmptyResponse(turnId, message);
    }, 20_000);
    this.#emptyResponseAckTimer.unref();
  }

  #failEmptyResponse(turnId: string, message: string): void {
    if (this.#closed || this.#activeTurnId !== turnId || this.#interruptedTurnId === turnId || this.#result !== null || this.#pendingToolCalls > 0 || this.#runningNativeToolParts.size > 0) return;
    this.#liveness.clear(turnId);
    const code = this.#turnHitOutputLimit(turnId) ? "opencode_output_limit_reached" : "opencode_empty_response";
    this.#emit("turn.failed", { status: "failed", error: { code, message, retryable: false } }, { turnId });
    this.#terminalTurns.set(turnId, canonicalJson({ status: "failed" }));
    this.#activeTurnId = null;
  }

  #failStalledTurn(turnId: string, stall: OpenCodeTurnStallDecision): void {
    this.#clearEmptyResponseAckTimer();
    const message = redact(stall.message, this.#runtime.sensitiveValues).slice(0, 1_000);
    const lastRetryMessage = stall.lastRetryMessage
      ? redact(stall.lastRetryMessage, this.#runtime.sensitiveValues).slice(0, 500)
      : undefined;
    this.#emit("harness.diagnostic", {
      code: stall.code,
      message,
      silentMs: stall.silentMs,
      ...(stall.retryAttempts !== undefined ? { retryAttempts: stall.retryAttempts } : {}),
      ...(stall.retryDurationMs !== undefined ? { retryDurationMs: stall.retryDurationMs } : {}),
      ...(lastRetryMessage ? { lastRetryMessage } : {}),
      ...(stall.providerInflightResponses !== undefined ? { providerInflightResponses: stall.providerInflightResponses } : {}),
    }, { turnId });
    this.#settlePendingRuntimeRequestsForTurn(turnId);
    this.#emit("turn.failed", { status: "failed", providerTerminalObserved: false, error: { code: stall.code, message } }, { turnId });
    this.#terminalTurns.set(turnId, canonicalJson({ status: "failed" }));
    this.#activeTurnId = null;
    void api(this.#fetch, this.#runtime, `/session/${encodeURIComponent(this.#providerSessionId)}/abort`, { method: "POST" }, 3_000).catch(() => undefined);
  }

  /**
   * Whether assistant text repeats a reasoning part: the whole part once the
   * text is complete, or the start of one while it still streams.
   */
  #echoesReasoning(content: string, completed: boolean): boolean {
    const value = content.trim();
    if (!value) return false;
    for (const reasoning of this.#reasoningTexts.values())
      if (completed ? reasoning === value : reasoning.startsWith(value)) return true;
    return false;
  }

  #isReasoningEcho(part: { partId: string; text: string }): boolean {
    return this.#reasoningEchoPartIds.has(part.partId) || this.#echoesReasoning(part.text, true);
  }

  /**
   * A response cut off at the output limit is incomplete, so it is never a
   * final answer. A text-first answer that ended before its textual
   * completion call is complete even when that call ran to the limit.
   */
  #isOutputLimited(part: { messageId: string | null; endsBeforeMarkup?: true }): boolean {
    return part.endsBeforeMarkup !== true && part.messageId !== null && this.#outputLimitedMessageIds.has(part.messageId);
  }

  #turnHitOutputLimit(turnId: string): boolean {
    for (const messageId of this.#outputLimitedMessageIds)
      if (this.#messageTurnIds.get(messageId) === turnId) return true;
    return false;
  }

  /**
   * The answer from a turn's final correction reply whose only tool-call
   * markup is the completion call written as text, or "". That covers the
   * text-first second correction after tool work and the single correction on
   * a turn with no tool work (such as a pure-text or semantic-result recovery
   * turn). Any other textual call, or one whose name cannot be read, keeps
   * the whole reply discarded: prose beside it may describe work that never
   * ran. The answer ends at the first model control token or markup,
   * whichever comes first.
   */
  #textFirstAnswerBeforeTextualCompletion(turnId: string, content: string, markupStart: number, controlStart: number): string {
    const recovery = this.#emptyResponseRecovery;
    const isFinalCorrection = recovery?.turnId === turnId
      && (recovery.attempt === 2 || (recovery.attempt === 1 && this.#toolWorkTurnId !== turnId));
    if (!isFinalCorrection) return "";
    const answer = content.slice(0, controlStart >= 0 ? Math.min(controlStart, markupStart) : markupStart).trim();
    if (!answer) return "";
    const names = toolCallMarkupNames(content.slice(markupStart));
    const terminal = (name: string) => [PRP_COMPLETION_TOOL_NAME, PRP_BLOCK_TOOL_NAME].includes(canonicalOpenCodeMcpToolName(name) as typeof PRP_COMPLETION_TOOL_NAME);
    return names !== null && names.length > 0 && names.every(terminal) ? answer : "";
  }

  #responseBoundary(): number {
    return Math.max(
      this.#turnStartSourceSeq,
      this.#lastNonTerminalToolSourceSeq,
      this.#lastToolCallMarkupSourceSeq,
      this.#discardedToolDebate?.sourceSeq ?? 0,
    );
  }

  #recoverEmptyResponse(turnId: string): boolean {
    if (this.#result !== null || this.#pendingRuntimeRequests.size > 0) return false;
    if (this.#pendingToolCalls > 0 || this.#runningNativeToolParts.size > 0) return true;
    // An intentional pause needs the provider's idle fact, not another model
    // request. Keep in-flight tool work gated by the checks above.
    if (this.#interruptedTurnId === turnId) return false;
    const recovery = this.#emptyResponseRecovery;
    const boundary = this.#responseBoundary();
    if (this.#completedTextParts.some(part => part.observedSourceSeq > boundary && !this.#isOutputLimited(part) && !this.#isReasoningEcho(part))) return false;
    // Both idle event forms can remain queued from the empty response. Wait
    // for correction evidence. A completed answer part is sufficient even
    // when its message header omits completion metadata. An idle response
    // with neither answer nor finish evidence gets a bounded grace period;
    // active provider/tool work still follows the original outer deadline.
    if (recovery && !recovery.responseFinished) {
      if (recovery.responseStarted)
        this.#armEmptyResponseAckTimer(turnId, "OpenCode became idle without completing its requested final response.");
      return true;
    }
    if (recovery?.attempt === 1 && this.#toolWorkTurnId === turnId) {
      // The turn already did real tool work, so the person must get an
      // answer, not a failed run. Some hosts drop a tool-only response (the
      // completion call) and return nothing. The last request asks for the
      // answer as text first: a chat reply then arrives even if the call is
      // dropped again, and an execution task still gets its completion call.
      this.#requestFinalResponse(turnId, 2);
      return true;
    }
    if (recovery) {
      this.#failEmptyResponse(turnId, `OpenCode ended without a final answer or accepted completion report after ${recovery.attempt === 1 ? "one correction" : "two corrections"}.`);
      return true;
    }
    this.#requestFinalResponse(turnId, 1);
    return true;
  }

  /**
   * Ask for the final response after an empty completion. A turn makes at
   * most two such requests, and the second only after real tool work.
   */
  #requestFinalResponse(turnId: string, attempt: 1 | 2): void {
    this.#emptyResponseRecovery = { turnId, attempt, priorMessages: new Set(this.#messageRoles.keys()), responseStarted: false, responseFinished: false };
    for (const part of this.#completedTextParts)
      if (this.#echoesReasoning(part.text, true)) this.#reasoningEchoPartIds.add(part.partId);
    this.#reasoningTexts.clear();
    this.#emit("harness.diagnostic", attempt === 1
      ? { code: "opencode_empty_response_correction", message: "Requesting one final response after an empty OpenCode completion." }
      : { code: "opencode_empty_response_text_correction", message: "Requesting a plain-text final answer after the correction also came back empty." }, { turnId });
    this.#armEmptyResponseAckTimer(turnId, "OpenCode did not start its requested final response.");
    // Updates can arrive late or repeat. Only the model can check whether
    // subsequent results cover the action, so retain this fact for the turn.
    const warning = this.#lastToolCallMarkupSourceSeq > this.#turnStartSourceSeq
      ? "An earlier response wrote a tool call as plain text, so the tool did not run from that text. Before answering, check actual tool results. If a required action is still missing, use the tool-calling interface for it and wait for its result. Never write calls as text or claim an unconfirmed action succeeded."
      : "";
    const opening = this.#discardedToolDebate
      ? "Keep tool-call deliberation private. State the confirmed result or explain the blocker in plain language."
      : this.#turnHitOutputLimit(turnId)
        ? "Your previous response reached the output limit and was discarded as incomplete."
        : this.#lastControlTokenReplySourceSeq > this.#turnStartSourceSeq
          ? "Your previous response contained raw model control tokens instead of an answer, so it was discarded."
          : "Your response ended without a user-visible final answer or an accepted completion report.";
    // Never ask for a completion call that this session does not offer.
    const [call, blockedCall] = this.#completionTools;
    const submit = `submit ${call}${blockedCall ? ` (or ${blockedCall} when blocked)` : ""} with the current completion contract`;
    const instruction = !call
      ? "Give the user a final answer in plain text after any required work."
      : attempt === 1
        ? `Continue this same request from the work already done. Give the user a concise final answer and ${submit}.`
        : `When ready to report the result, follow these instructions. Start this response with a short plain-text final answer for the user that says what you did and what, if anything, is left. After that text, ${submit}.`;
    const prompt = [opening, warning, instruction, "Do not repeat completed actions."].filter(Boolean).join(" ");
    void this.#submitPrompt(prompt, "disabled")
      .catch(() => this.#failEmptyResponse(turnId, "OpenCode could not request a final response after an empty completion."));
  }

  /** OpenCode takes a prompt into the running turn. Its 204 reply confirms that the message is in the session. */
  async steer(input: { turnId: string; message: NativeUserMessage }): Promise<void> {
    const turnId = this.#activeTurnId;
    if (this.#closed || !turnId || input.turnId !== turnId || this.#interruptedTurnId === turnId) {
      throw new Error("stale OpenCode turn");
    }
    if (!input.message.text.trim()) throw new Error("OpenCode steering message is empty");
    const withdraw = this.#steeredMessages.add(input.message.text);
    try {
      await this.#submitPrompt(input.message.text);
    } catch (error) {
      withdraw();
      if (this.#steeredTurnTimer && !this.#steeredMessages.unread) this.#completeIdleTurn(turnId);
      throw error;
    }
    if (this.#activeTurnId !== turnId) throw new Error("stale OpenCode turn");
  }

  #clearSteeredTurnTimer(): void {
    clearTimeout(this.#steeredTurnTimer);
    this.#steeredTurnTimer = undefined;
  }

  /**
   * An idle report can precede the response to a message that arrived as the
   * turn ended. A busy report stops this timer, and the next idle report starts
   * it again. When no response follows, ask for it once. A completed turn counts as
   * proof that its messages were read, so a turn with an unread one fails.
   */
  #awaitSteeredResponse(turnId: string): boolean {
    if (this.#interruptedTurnId === turnId || !this.#steeredMessages.unread) return false;
    if (!this.#steeredTurnTimer) {
      this.#steeredTurnTimer = setTimeout(() => {
        this.#steeredTurnTimer = undefined;
        if (this.#activeTurnId !== turnId) return;
        if (this.#steeredResponseRequested) return this.#failUnreadSteeredTurn(turnId);
        this.#steeredResponseRequested = true;
        this.#steeredMessages.add(UNREAD_MESSAGE_PROMPT, true);
        this.#awaitSteeredResponse(turnId);
        void this.#submitPrompt(UNREAD_MESSAGE_PROMPT).catch(() => this.#failUnreadSteeredTurn(turnId));
      }, this.#steeredResponseRequested ? REQUESTED_STEERED_RESPONSE_GRACE_MS : STEERED_RESPONSE_GRACE_MS);
      this.#steeredTurnTimer.unref();
    }
    return true;
  }

  #failUnreadSteeredTurn(turnId: string): void {
    if (this.#closed || this.#activeTurnId !== turnId || this.#interruptedTurnId === turnId) return;
    this.#clearSteeredTurnTimer();
    this.#liveness.clear(turnId);
    this.#settlePendingRuntimeRequestsForTurn(turnId);
    this.#emit("turn.failed", {
      status: "failed", error: { code: "opencode_steered_message_unread", message: "OpenCode did not read a message that arrived during the turn.", retryable: false },
    }, { turnId });
    this.#terminalTurns.set(turnId, canonicalJson({ status: "failed" }));
    this.#activeTurnId = null;
    void api(this.#fetch, this.#runtime, `/session/${encodeURIComponent(this.#providerSessionId)}/abort`, { method: "POST" }, 3_000).catch(() => undefined);
  }

  #completeIdleTurn(turnId: string): void {
    if (this.#closed || this.#activeTurnId !== turnId) return;
    if (this.#awaitSteeredResponse(turnId)) return;
    this.#clearSteeredTurnTimer();
    if (this.#recoverEmptyResponse(turnId)) return;
    this.#liveness.clear(turnId);
    const interrupted = this.#interruptedTurnId === turnId;
    const status = interrupted ? "cancelled" : "completed";
    const fingerprint = canonicalJson({
      status,
      semanticResult: this.#resultFingerprint,
    });
    this.#terminalTurns.set(turnId, fingerprint);
    if (!interrupted) this.#emitSettledFinalAgentMessage(turnId);
    const workspace = this.#workspaceChangesByTurn.get(turnId);
    if (workspace !== undefined)
      this.#emit(
        "workspace.diff.recorded",
        { ...workspace, complete: true },
        { turnId, itemId: `${turnId}:workspace` },
      );
    // Settle any request this turn never answered before the terminal
    // event, so a consumer that stops reading at that terminal event still
    // observes the settlement.
    this.#settlePendingRuntimeRequestsForTurn(turnId);
    // Emit while this turn is still `#activeTurnId`; the gate in `#emit`
    // drops any frame whose turnId is not the active turn, so nulling it
    // first would make `#emit` drop this very event.
    this.#emit(interrupted ? "turn.cancelled" : "turn.completed", { status }, { turnId });
    this.#activeTurnId = null;
  }

  async interrupt(input: { turnId?: string; reason?: string }): Promise<void> {
    const turnId = this.#activeTurnId;
    if (
      input.turnId &&
      turnId &&
      input.turnId !== turnId
    )
      throw new Error("stale OpenCode turn");
    if (!turnId) return;
    this.#interruptedTurnId = turnId;
    this.#clearEmptyResponseAckTimer();
    const idle = this.#steeredTurnTimer !== undefined;
    this.#clearSteeredTurnTimer();
    await this.#completionSettlement;
    if (this.#activeTurnId !== turnId) return;
    await api(
      this.#fetch,
      this.#runtime,
      `/session/${encodeURIComponent(this.#providerSessionId)}/abort`,
      { method: "POST" },
      5_000,
    );
    // An idle provider reports nothing more after the abort.
    if (idle) this.#completeIdleTurn(turnId);
  }

  pendingRuntimeRequests(): HarnessRuntimeRequest[] {
    return [...this.#pendingRuntimeRequests.values()].map(({ request }) =>
      structuredClone(request),
    );
  }

  async resolveRuntimeRequest(input: {
    requestId: string;
    turnId: string;
    resolution: HarnessRuntimeRequestResolution;
  }): Promise<void> {
    const pending = this.#pendingRuntimeRequests.get(input.requestId);
    if (!pending)
      throw new Error(
        `OpenCode request ${input.requestId} is no longer pending`,
      );
    if (
      pending.request.turnId !== input.turnId ||
      this.#activeTurnId !== input.turnId
    ) {
      throw new Error(
        `OpenCode request ${input.requestId} belongs to a stale turn`,
      );
    }
    const resolution = parseHarnessRuntimeRequestResolution(
      pending.request.requestKind,
      input.resolution,
      pending.request.input,
    );
    if (pending.settling)
      throw new Error(
        `OpenCode request ${input.requestId} is already settling`,
      );
    pending.settling = true;
    const submit = async (operation: Promise<unknown>) => {
      try {
        await operation;
      } catch (error) {
        if (this.#pendingRuntimeRequests.get(input.requestId) === pending)
          pending.settling = false;
        throw error;
      }
    };
    const workspace = `directory=${encodeURIComponent(this.#workingDirectory)}`;
    if (pending.request.requestKind === "permission_approval") {
      const action =
        resolution.action === "accept" ||
        resolution.action === "accept_for_session"
          ? resolution.action
          : resolution.action === "decline" || resolution.action === "cancel"
            ? resolution.action
            : "decline";
      pending.submittedAction = action;
      await submit(
        api(
          this.#fetch,
          this.#runtime,
          `/permission/${encodeURIComponent(input.requestId)}/reply?${workspace}`,
          {
            method: "POST",
            body: JSON.stringify({
              reply:
                action === "accept"
                  ? "once"
                  : action === "accept_for_session"
                    ? "always"
                    : "reject",
            }),
          },
        ),
      );
      if (!this.#pendingRuntimeRequests.delete(input.requestId)) return;
      this.#emit(
        "runtime_request.resolved",
        harnessRuntimeRequestOutcome(pending.request, { action }),
        {
          turnId: input.turnId,
          itemId: pending.request.itemId,
        },
      );
      return;
    }
    const base = `/question/${encodeURIComponent(input.requestId)}`;
    if (resolution.action === "submit" && "response" in resolution) {
      // OpenCode can broadcast question.replied before the reply HTTP request
      // returns. Retain the canonical response before crossing that boundary
      // so the racing terminal event carries the same durable answer record.
      pending.submittedResponse = structuredClone(resolution.response);
      await submit(
        api(this.#fetch, this.#runtime, `${base}/reply?${workspace}`, {
          method: "POST",
          body: JSON.stringify({
            answers: openCodeAnswers(pending, resolution.response),
          }),
        }),
      );
    } else if (resolution.action === "submit" && "answers" in resolution) {
      await submit(
        api(this.#fetch, this.#runtime, `${base}/reply?${workspace}`, {
          method: "POST",
          body: JSON.stringify({
            answers: pending.nativeQuestions.map(
              (question, index) =>
                resolution.answers[openCodeQuestionId(question, index)]
                  ?.answers ?? [],
            ),
          }),
        }),
      );
    } else {
      await submit(
        api(this.#fetch, this.#runtime, `${base}/reject?${workspace}`, {
          method: "POST",
        }),
      );
    }
    // question.replied/question.rejected can race the HTTP response on the SSE
    // stream. The first terminal fact wins; the echo must not emit a duplicate.
    if (!this.#pendingRuntimeRequests.delete(input.requestId)) return;
    this.#emit(
      "runtime_request.resolved",
      harnessRuntimeRequestOutcome(pending.request, {
        action: resolution.action,
        ...(resolution.action === "submit" && "response" in resolution
          ? { response: resolution.response }
          : {}),
      }),
      { turnId: input.turnId, itemId: pending.request.itemId },
    );
  }

  handoffRuntimeRequest(input: {
    requestId: string;
    turnId: string;
    reason: "durable_handoff";
    signal: AbortSignal;
  }): HarnessRuntimeRequestHandoff {
    if (input.signal.aborted) {
      return { result: "already_settled", cleanup: Promise.resolve() };
    }
    const pending = this.#pendingRuntimeRequests.get(input.requestId);
    if (
      !pending ||
      pending.request.input === undefined ||
      pending.request.turnId !== input.turnId ||
      this.#activeTurnId !== input.turnId ||
      pending.settling ||
      pending.submittedResponse !== undefined ||
      pending.submittedAction !== undefined
    )
      return { result: "already_settled", cleanup: Promise.resolve() };
    if (!this.#pendingRuntimeRequests.delete(input.requestId)) {
      return { result: "already_settled", cleanup: Promise.resolve() };
    }
    this.#emit(
      "runtime_request.expired",
      harnessRuntimeInputExpiredOutcome(pending.request, input.reason),
      { turnId: input.turnId, itemId: pending.request.itemId },
    );
    const workspace = `directory=${encodeURIComponent(this.#workingDirectory)}`;
    const cleanup = Promise.allSettled([
      api(
        this.#fetch,
        this.#runtime,
        `/question/${encodeURIComponent(input.requestId)}/reject?${workspace}`,
        { method: "POST" },
      ),
      this.interrupt({ turnId: input.turnId, reason: "Durable user input handoff." }),
    ]).then(() => undefined);
    return { result: "handed_off", cleanup };
  }

  async read(): Promise<Record<string, unknown>> {
    const messages = await api(
      this.#fetch,
      this.#runtime,
      `/session/${encodeURIComponent(this.#providerSessionId)}/message`,
    );
    return { sessionId: this.#providerSessionId, messages };
  }

  /**
   * The newest stored message of this OpenCode session, as one page of turn
   * history for runnerd's ambiguous turn-start proof. OpenCode stores the
   * user message of a prompt before it runs the prompt. A session with no
   * stored message therefore never received a prompt: the page is empty and
   * the next prompt is the session's first, so it carries the full task
   * context again. Any stored message is reported under its OpenCode id,
   * which never equals a settled Paperclip turn id, so runnerd keeps that
   * start ambiguous.
   */
  async newestTurnPage(): Promise<{ data: Array<{ id: string; status: string }>; nextCursor: null }> {
    const messages = await api(
      this.#fetch,
      this.#runtime,
      `/session/${encodeURIComponent(this.#providerSessionId)}/message?limit=1`,
    );
    if (!Array.isArray(messages)) throw new Error("OpenCode message history is malformed");
    if (messages.length === 0) {
      this.#sendFullContext = this.#conversationMode !== "prepared";
      return { data: [], nextCursor: null };
    }
    const newest = record(record(messages.at(-1)).info);
    return { data: [{ id: text(newest.id, "opencode-stored-message"), status: "unsettled" }], nextCursor: null };
  }

  async reconcile(): Promise<Record<string, unknown>> {
    const status = await api(this.#fetch, this.#runtime, "/session/status");
    return {
      sessionId: this.#providerSessionId,
      status: record(status)[this.#providerSessionId] ?? null,
    };
  }

  async usage(): Promise<Record<string, unknown> | null> {
    return this.#usage === null ? null : structuredClone(this.#usage);
  }

  async transcript(): Promise<HarnessTranscriptSnapshot> {
    return {
      schema: "paperclip-runner/harness-transcript/v1",
      complete: true,
      eventCount: this.#transcript.length,
      events: structuredClone(this.#transcript),
      omissionReason: null,
    };
  }

  async snapshot(): Promise<PersistedHarnessSession> {
    return {
      driverKind: OPENCODE_SERVER_DRIVER_KIND,
      driverSessionId: this.#providerSessionId,
      providerSessionId: this.#providerSessionId,
      runId: this.#runId,
      normalizedSessionId: this.#normalizedSessionId,
      ...(this.#harnessStateDirectory === undefined
        ? {}
        : { harnessStateDirectory: this.#harnessStateDirectory }),
      activeTurnId: this.#activeTurnId,
      semanticResult:
        this.#result && this.#resultFingerprint && this.#resultTurnId
          ? {
              result: structuredClone(this.#result),
              fingerprint: this.#resultFingerprint,
              callId: this.#resultCallId,
              turnId: this.#resultTurnId,
            }
          : null,
      terminalTurns: [...this.#terminalTurns].map(([turnId, fingerprint]) => ({
        turnId,
        fingerprint,
      })),
      pendingRuntimeRequests: this.pendingRuntimeRequests(),
      lastSourceSequence: this.#sourceSequence,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    // A controller response is authoritative. Settle its tool result before
    // closing the provider or the event stream, rather than reject after acceptance.
    await this.#completionSettlement;
    if (this.#closed) return;
    this.#closed = true;
    this.#liveness.clear();
    this.#clearEmptyResponseAckTimer();
    this.#clearSteeredTurnTimer();
    this.#abort.abort();
    // Settle whatever is still pending, including a request whose turn
    // already went terminal without the driver observing it (see
    // `#settlePendingRuntimeRequestsForTurn`). Bypass the terminal-turn
    // gate so each settlement event still reaches the consumer instead of
    // getting dropped as a late frame.
    for (const requestId of [...this.#pendingRuntimeRequests.keys()])
      this.#settlePendingRuntimeRequest(requestId);
    this.#events.close();
    await Promise.all([this.#runtime.close(), this.#companyObservability?.close()]);
  }

  // A request can outlive its own turn: the turn can fail or get cancelled
  // while the request is still pending, which clears `#activeTurnId`
  // without settling the request. Settle any such request the moment its
  // owning turn goes terminal, before emitting the terminal turn event
  // itself, so the settlement event reaches the consumer within the same
  // turn it belongs to instead of waiting for a later, separate close.
  #settlePendingRuntimeRequestsForTurn(turnId: string): void {
    const requestIds = [...this.#pendingRuntimeRequests]
      .filter(([, pending]) => pending.request.turnId === turnId)
      .map(([requestId]) => requestId);
    for (const requestId of requestIds)
      this.#settlePendingRuntimeRequest(requestId);
  }

  #settlePendingRuntimeRequest(requestId: string): void {
    const pending = this.#pendingRuntimeRequests.get(requestId);
    if (!pending) return;
    this.#pendingRuntimeRequests.delete(requestId);
    const { request } = pending;
    this.#emit(
      request.input === undefined
        ? "runtime_request.cancelled"
        : "runtime_request.expired",
      request.input === undefined
        ? harnessRuntimeRequestOutcome(request, { reason: "session_closed" })
        : harnessRuntimeInputExpiredOutcome(request, "provider_process_lost"),
      { turnId: request.turnId, itemId: request.itemId },
      { bypassTerminalTurnGate: true },
    );
  }

  observeUpstreamServed(served: UpstreamServed | null): void {
    if (!this.#closed) this.#upstreamServed = served;
  }

  observeRejectedToolCall(call: { tool: string; callId: string; arguments: unknown }, error: string): void {
    const turnId = this.#activeTurnId;
    if (!turnId || this.#closed) return;
    const itemId = `${call.callId}:rejected:${randomBytes(12).toString("hex")}`;
    this.#emit("item.started", {
      kind: "dynamicToolCall", item: { type: "tool_call", id: itemId, name: call.tool, arguments: call.arguments },
    }, { turnId, itemId });
    this.#emit("item.completed", {
      kind: "dynamicToolCall", item: { type: "tool_result", id: itemId, tool_use_id: itemId, is_error: true, error: redact(error) },
    }, { turnId, itemId });
  }

  async dispatchTool(call: {
    tool: string;
    callId: string;
    arguments: unknown;
    signal?: AbortSignal;
  }): Promise<unknown> {
    this.#pendingToolCalls += 1;
    this.#clearEmptyResponseAckTimer();
    try { return await this.#dispatchToolCall(call); }
    finally {
      this.#pendingToolCalls -= 1;
      if (this.#activeTurnId) this.#liveness.onProgressEvent(this.#activeTurnId);
    }
  }

  async #dispatchToolCall(call: { tool: string; callId: string; arguments: unknown; signal?: AbortSignal }): Promise<unknown> {
    // The authenticated MCP bridge has resolved this against its closed
    // declared catalog. A second prefix strip changes legitimate operation IDs.
    const tool = call.tool;
    const turnId = this.#activeTurnId;
    if (turnId === null)
      throw new Error("OpenCode tool call is not bound to an active turn");
    const toolStartedAt = this.#emit(
      "item.started",
      {
        kind: "dynamicToolCall",
        item: {
          type: "tool_call",
          id: call.callId,
          name: tool,
          arguments: call.arguments,
        },
      },
      { turnId, itemId: call.callId },
    );
    if (tool === PRP_COMPLETION_TOOL_NAME || tool === PRP_BLOCK_TOOL_NAME) {
      let settle: (() => void) | undefined;
      try {
        if (this.#closed || this.#completionSettlement)
          throw new Error("A completion is already settling or the session is closed");
        this.#completionSettlement = new Promise<void>(resolve => { settle = resolve; });
        const completionInput = await resolveCompletionContinuation(call.arguments, this.#runId,
          this.#dynamicToolHandler ? () => this.#dynamicToolHandler!({
            tool: "get_task_context", callId: `${call.callId}:continuation`,
            threadId: this.#providerSessionId, turnId, arguments: {},
            ...(call.signal ? { signal: call.signal } : {}),
          }) : undefined);
        if (this.#closed || this.#activeTurnId !== turnId)
          throw new Error("The turn ended while resolving completion");
        const validation = validatePrpStructuredRunResult(completionInput);
        if (!validation.ok) throw new Error("Invalid semantic result");
        if (
          (tool === PRP_BLOCK_TOOL_NAME &&
            validation.result.reportedWorkDisposition !== "blocked") ||
          (tool === PRP_COMPLETION_TOOL_NAME &&
            validation.result.reportedWorkDisposition === "blocked")
        )
          throw new Error(
            "Semantic result disposition does not match the terminal tool",
          );
        if (
          validation.result.completionClaim.contractRevision !==
          this.#taskEnvelope.completionContract.revision
        ) {
          // Name the expected revision so the provider can repair its claim
          // in this turn, as the criteria error below does.
          throw new Error(
            `Semantic result completion contract revision does not match. Use contractRevision ${JSON.stringify(this.#taskEnvelope.completionContract.revision)}.`,
          );
        }
        const expectedIds = this.#taskEnvelope.completionContract.criteria.map((criterion) => criterion.id);
        const receivedIds = validation.result.completionClaim.criteria.map((criterion) => criterion.criterionId);
        if (receivedIds.length !== expectedIds.length || new Set(receivedIds).size !== receivedIds.length || receivedIds.some((id) => !expectedIds.includes(id))) {
          // Reject at the tool boundary so the provider can repair its claim.
          // Emitting a bad result here kills runnerd's strict outer validation.
          throw new Error(`Semantic result criteria must contain exactly these criterionIds, once each: ${JSON.stringify(expectedIds)}. Keep contractRevision ${JSON.stringify(this.#taskEnvelope.completionContract.revision)}.`);
        }
        const fingerprint = canonicalJson(validation.result);
        if (this.#resultFingerprint && this.#resultFingerprint !== fingerprint)
          throw new Error(prpSemanticResultConflictMessage(this.#result));
        // Wait for the bound controller before committing or resolving the
        // provider call. A rejection remains repairable in this same turn.
        const receipt = this.#acceptedReceipt;
        // Snapshots retain acceptance but never copy controller text into durable state.
        if (!receipt && this.#resultTurnId === turnId)
          throw new Error(prpSemanticResultConflictMessage(this.#result));
        const feedback = receipt?.turnId === turnId ? receipt.feedback : this.#completionFeedback
          ? await this.#completionFeedback(validation.result, {
              tool, callId: call.callId, threadId: this.#providerSessionId, turnId,
              ...(call.signal ? { signal: call.signal } : {}),
            })
          : "Semantic completion accepted.";
        if (typeof feedback !== "string" || !feedback.trim())
          throw new Error("Completion feedback omitted its response text");
        if (this.#resultFingerprint && this.#resultFingerprint !== fingerprint)
          throw new Error(prpSemanticResultConflictMessage(this.#result));
        if (receipt?.turnId !== turnId) {
          this.#resultCallId = call.callId;
          this.#resultTurnId = turnId;
          this.#acceptedReceipt = { turnId, feedback };
        }
        if (!this.#resultFingerprint) {
          this.#result = structuredClone(validation.result);
          this.#resultFingerprint = fingerprint;
          this.#semanticResultTextBoundary = this.#completedTextParts.length;
          this.#emit("run.result.proposed", validation.result, {
            turnId,
            itemId: call.callId,
          });
        }
        this.#emit(
          "item.completed",
          {
            kind: "dynamicToolCall",
            item: {
              type: "tool_result",
              id: call.callId,
              tool_use_id: call.callId,
              result: feedback,
            },
          },
          { turnId, itemId: call.callId },
        );
        return {
          accepted: true,
          feedback,
          nextAction: "This turn’s first accepted report is final. Follow the feedback. If it tells you to withdraw an outdated request, do that first. Then send your final response without further tool calls.",
        };
      } catch (error) {
        // A rejected semantic call still completes its tool activity item.
        // Otherwise a later question can appear to have an in-flight tool.
        this.#emit("item.completed", {
          kind: "dynamicToolCall",
          item: { type: "tool_result", id: call.callId, tool_use_id: call.callId,
            is_error: true, error: error instanceof Error ? error.message : String(error) },
        }, { turnId, itemId: call.callId }, error instanceof OpenCodeStoppedToolError
          ? { toolStop: { source: "dispatch" } }
          : undefined);
        throw error;
      } finally {
        if (settle) {
          this.#completionSettlement = null;
          settle();
        }
      }
    }
    if (!this.#dynamicToolHandler)
      throw new Error("Unsupported Paperclip operation");
    try {
      const response = await this.#dynamicToolHandler({
        tool,
        callId: call.callId,
        threadId: this.#providerSessionId,
        turnId,
        arguments: call.arguments,
        ...(call.signal ? { signal: call.signal } : {}),
      });
      const stopped = response instanceof OpenCodeStoppedToolResult ? response : null;
      const failed = response instanceof OpenCodeFailedToolResult;
      const result = failed ? response.content : stopped ? stopped.content : response;
      this.#emit(
        "item.completed",
        {
          kind: "dynamicToolCall",
          item: {
            type: "tool_result",
            id: call.callId,
            tool_use_id: call.callId,
            name: tool,
            result,
            ...(failed ? { is_error: true } : {}),
          },
        },
        { turnId, itemId: call.callId },
        stopped ? { toolStop: { source: "dispatch", receipt: stopped.receipt } } : { toolStartedAt },
      );
      return failed ? response.content : response;
    } catch (error) {
      this.#emit(
        "item.completed",
        {
          kind: "dynamicToolCall",
          item: {
            type: "tool_result",
            id: call.callId,
            tool_use_id: call.callId,
            error: redact(String(error)),
            is_error: true,
          },
        },
        { turnId, itemId: call.callId },
      );
      throw error;
    }
  }

  async #recoverPendingRuntimeRequests(): Promise<void> {
    await this.#recoverPendingQuestions();
    const value = await api(
      this.#fetch,
      this.#runtime,
      `/permission?directory=${encodeURIComponent(this.#workingDirectory)}`,
    );
    const pending = Array.isArray(value)
      ? value
      : Array.isArray(record(value).permissions)
        ? (record(value).permissions as unknown[])
        : [];
    for (const entry of pending)
      this.#acceptPermission(record(entry), "permission.recovered");
  }

  async #recoverPendingQuestions(): Promise<void> {
    const value = await api(
      this.#fetch,
      this.#runtime,
      `/question?directory=${encodeURIComponent(this.#workingDirectory)}`,
    );
    const pending = Array.isArray(value)
      ? value
      : Array.isArray(record(value).questions)
        ? (record(value).questions as unknown[])
        : [];
    for (const entry of pending) {
      const question = record(entry);
      const sessionId = text(question.sessionID, text(question.sessionId));
      if (
        sessionId &&
        sessionId !== this.#providerSessionId &&
        !this.#isKnownChildSession(sessionId)
      )
        continue;
      this.#acceptQuestion(question);
    }
  }

  #acceptQuestion(properties: Record<string, unknown>): void {
    const turnId = this.#activeTurnId;
    if (!turnId) return;
    const requestId = text(
      properties.id,
      text(properties.requestID, text(properties.requestId)),
    );
    const nativeQuestions = Array.isArray(properties.questions)
      ? properties.questions.map(record).slice(0, 64)
      : [];
    if (!requestId || nativeQuestions.length === 0) {
      this.#emit(
        "harness.diagnostic",
        {
          code: "runtime_input_rejected",
          adapter: "opencode-server",
          reason:
            "OpenCode emitted a question event without a request id or supported questions.",
        },
        { turnId, ...(requestId ? { itemId: requestId } : {}) },
      );
      return;
    }
    if (this.#pendingRuntimeRequests.has(requestId)) return;
    let input: PaperclipQuestionSet;
    try {
      input = normalizeOpenCodeQuestionSet(nativeQuestions, properties);
    } catch {
      this.#emit(
        "harness.diagnostic",
        {
          code: "runtime_input_rejected",
          adapter: "opencode-server",
          reason: "OpenCode emitted a malformed or ambiguous question set.",
        },
        { turnId, itemId: requestId },
      );
      return;
    }
    const request: HarnessRuntimeRequest = {
      requestId,
      requestKind: "user_input",
      method: "question.asked",
      turnId,
      itemId: requestId,
      status: "pending",
      prompt: "OpenCode requests user input.",
      details: {},
      input,
      origin: {
        adapter: "opencode-server",
        provider: "opencode",
        method: "question.asked",
      },
    };
    this.#pendingRuntimeRequests.set(requestId, { request, nativeQuestions });
    this.#emit(
      "runtime_request.created",
      {
        request: {
          schema: PAPERCLIP_RUNTIME_REQUEST_SCHEMA_V2,
          requestKind: "runtime",
          requestId,
          type: "input",
          status: "pending",
          prompt: request.prompt,
          input,
          origin: request.origin,
          turnId,
          itemId: request.itemId,
        },
      },
      { turnId, itemId: request.itemId },
    );
  }

  #acceptPermission(properties: Record<string, unknown>, method: string): void {
    const turnId = this.#activeTurnId;
    if (!turnId) return;
    const permission = isRecord(properties.permission)
      ? properties.permission
      : isRecord(properties.request)
        ? properties.request
        : properties;
    const requestId = text(
      permission.id,
      text(
        permission.requestID,
        text(permission.requestId, text(permission.permissionID)),
      ),
    );
    if (!requestId || this.#pendingRuntimeRequests.has(requestId)) return;
    const title = text(
      permission.title,
      text(permission.permission, text(permission.tool, "requested operation")),
    );
    const request: HarnessRuntimeRequest = {
      requestId,
      requestKind: "permission_approval",
      method,
      turnId,
      itemId: requestId,
      status: "pending",
      prompt: `OpenCode requests permission for ${title}.`.slice(0, 4000),
      details: bounded(permission),
      origin: { adapter: "opencode-server", provider: "opencode", method },
    };
    this.#pendingRuntimeRequests.set(requestId, {
      request,
      nativeQuestions: [],
    });
    this.#emit(
      "runtime_request.created",
      {
        request: {
          schema: PAPERCLIP_RUNTIME_REQUEST_SCHEMA_V2,
          requestKind: "runtime",
          requestId,
          type: "permission",
          status: "pending",
          prompt: request.prompt,
          actions: ["accept", "accept_for_session", "decline", "cancel"],
          details: request.details,
          origin: request.origin,
          turnId,
          itemId: request.itemId,
        },
      },
      { turnId, itemId: request.itemId },
    );
  }

  async #pumpEvents(): Promise<void> {
    let attempts = 0;
    while (!this.#closed && !this.#abort.signal.aborted) {
      try {
        const response = await this.#fetch(`${this.#runtime.baseUrl}/event`, {
          headers: {
            Authorization: this.#runtime.authHeader,
            Accept: "text/event-stream",
          },
          signal: this.#abort.signal,
        });
        if (!response.ok || !response.body)
          throw Object.assign(
            new Error(`OpenCode event stream returned HTTP ${response.status}`),
            { httpStatus: response.status },
          );
        const outboundFrameId = this.#runtime.trace?.frame({
          direction: "client_to_provider",
          raw: "",
          transport: "http_sse",
          nativeMethod: "GET /event",
        });
        if (outboundFrameId) {
          this.#runtime.trace?.interpretation({
            frameId: outboundFrameId,
            stage: "typescript_opencode_http_transport",
            ruleId: "opencode.http.GET_event",
            disposition: "operator_only",
            reason: "Opened the OpenCode server-sent event stream",
          });
        }
        if (attempts > 0 && this.#activeTurnId && !this.#closed) {
          this.#liveness.onStreamReconnected(this.#activeTurnId);
        }
        for await (const frame of parseOpenCodeSseFrames(response.body)) {
          if (this.#closed) return;
          const compaction = frame.compaction;
          if (compaction?.omitted) {
            // Even the compacted structure exceeded its bound. Report the
            // frame instead of ending the stream or dropping it silently.
            this.#emit("harness.diagnostic", {
              code: "opencode_sse_event_omitted",
              message: `OpenCode sent a ${compaction.frameChars}-character event that could not be retained within the payload bound.`,
              providerEventType: compaction.eventType,
              frameChars: compaction.frameChars,
            });
            continue;
          }
          if (compaction && !this.#reportedSseCompaction) {
            this.#reportedSseCompaction = true;
            this.#emit("harness.diagnostic", {
              code: "opencode_sse_event_compacted",
              message: `OpenCode sent a ${compaction.frameChars}-character event. Long strings were shortened to keep the event within the payload bound.`,
              providerEventType: compaction.eventType,
              frameChars: compaction.frameChars,
              truncatedStrings: compaction.truncatedStrings,
              omittedChars: compaction.omittedChars,
            });
          }
          const frameId =
            this.#runtime.trace?.frame({
              direction: "provider_to_client",
              raw: frame.raw,
              transport: "http_sse",
              nativeMethod: "SSE /event",
            }) ?? null;
          let event: unknown;
          try {
            event = JSON.parse(frame.data);
            if (compaction) annotateOmittedProviderText(event, compaction);
            if (frameId) {
              this.#runtime.trace?.interpretation({
                frameId,
                stage: "typescript_opencode_sse_parse",
                ruleId: compaction ? "opencode.sse.compacted_json" : "opencode.sse.json",
                disposition: "mapped",
                fieldMappings: [
                  {
                    inputPath: "$raw.data",
                    outputPath: "$providerEvent",
                    action: "normalized",
                    reason: compaction
                      ? "Decoded the compacted SSE data payload as an OpenCode event"
                      : "Decoded the exact SSE data payload as an OpenCode event",
                  },
                ],
                reason: compaction
                  ? `OpenCode SSE frame of ${compaction.frameChars} characters parsed as JSON after ${compaction.truncatedStrings} long strings were shortened (${compaction.omittedChars} characters omitted)`
                  : "OpenCode SSE frame parsed as JSON",
              });
            }
          } catch (error) {
            if (frameId) {
              this.#runtime.trace?.interpretation({
                frameId,
                stage: "typescript_opencode_sse_parse",
                ruleId: "opencode.sse.invalid_json",
                disposition: "rejected",
                reason: `OpenCode SSE data was not valid JSON: ${String(error).slice(0, 400)}`,
              });
            }
            throw error;
          }
          const type = text(record(event).type);
          const properties = record(record(event).properties);
          if (type === "session.idle" || type === "session.error"
            || (type === "session.status" && text(record(record(event).properties).status && record(record(record(event).properties).status).type) === "idle")) {
            // Do not seal the turn while its bound controller is deciding a
            // finishing call. Acceptance/rejection and the tool result must
            // precede the provider's terminal event.
            await this.#completionSettlement;
            if (this.#closed) return;
          }
          this.#mapProviderEvent(event, frameId);
        }
        throw Object.assign(
          new Error("OpenCode event stream closed before the session became terminal"),
          { streamClosed: true },
        );
      } catch (error) {
        if (this.#closed || this.#abort.signal.aborted) return;
        attempts += 1;
        if (attempts > 3) {
          await this.#completionSettlement;
          if (this.#closed) return;
          const failure = await openCodeEventStreamFailure(error, this.#runtime.process, this.#runtime.memoryKillProbe, this.#runtime.providerTraffic);
          if (this.#closed) return;
          this.#emit("harness.diagnostic", {
            code: "opencode_sse_failed",
            message: redact(String(error), this.#runtime.sensitiveValues),
            failure,
          });
          this.#failActiveTurnOnStreamLoss(failure);
          this.#events.fail(error);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50 * attempts));
      }
    }
  }

  /**
   * The event stream is the only path for this turn's terminal event. Once it
   * is gone the turn cannot finish, so record why before the stream ends
   * instead of leaving runnerd to close it later with no cause.
   */
  #failActiveTurnOnStreamLoss(failure: OpenCodeEventStreamFailure): void {
    const turnId = this.#activeTurnId;
    if (!turnId || this.#terminalTurns.has(turnId)) return;
    this.#liveness.clear(turnId);
    this.#settlePendingRuntimeRequestsForTurn(turnId);
    this.#emit(
      "turn.failed",
      {
        status: "failed",
        providerTerminalObserved: false,
        error: {
          code: failure.kind === "server_exited" ? "opencode_server_exited" : "opencode_event_stream_lost",
          message: failure.kind === "server_exited"
            ? "OpenCode stopped while the turn was running."
            : "The OpenCode event stream failed while the turn was running.",
          opencodeFailure: failure,
        },
      },
      { turnId },
    );
    this.#terminalTurns.set(turnId, canonicalJson({ status: "failed" }));
    this.#activeTurnId = null;
  }

  #mapProviderEvent(value: unknown, traceFrameId: number | null = null): void {
    this.#activeTraceFrameId = traceFrameId;
    this.#activeTraceEmittedEventIds = [];
    let rejected: unknown = null;
    try {
      this.#mapProviderEventValue(value);
    } catch (error) {
      rejected = error;
      throw error;
    } finally {
      if (traceFrameId) {
        const providerType = text(record(value).type, "unknown");
        this.#runtime.trace?.interpretation({
          frameId: traceFrameId,
          stage: "typescript_opencode_driver_normalization",
          ruleId: `opencode.normalize.${providerType.replace(/[^A-Za-z0-9_.-]/g, "_")}`,
          disposition: rejected
            ? "rejected"
            : this.#activeTraceEmittedEventIds.length > 0
              ? "mapped"
              : "ignored",
          emittedEventIds: [...this.#activeTraceEmittedEventIds],
          fieldMappings:
            this.#activeTraceEmittedEventIds.length > 0
              ? [
                  {
                    inputPath: "properties",
                    outputPath: "prpEvent.payload",
                    action: "normalized",
                    reason:
                      "Mapped OpenCode event fields into canonical PRP payloads",
                  },
                ]
              : [],
          reason: rejected
            ? `OpenCode event normalization failed: ${String(rejected).slice(0, 400)}`
            : this.#activeTraceEmittedEventIds.length > 0
              ? "OpenCode event emitted one or more canonical PRP events"
              : "OpenCode event was observed but produced no canonical PRP event",
        });
      }
      this.#activeTraceFrameId = null;
      this.#activeTraceEmittedEventIds = [];
    }
  }

  #mapProviderEventValue(value: unknown): void {
    const event = record(value);
    const properties = record(event.properties);
    const type = text(event.type);
    // Id-less deltas are additive: two identical chunks can be legitimate
    // adjacent tokens. Content deduplication would silently lose the second.
    // Key id-less events by digest: a retained canonical copy of each recent
    // event would hold up to 10,000 large tool payloads in memory.
    const idle = type === "session.idle" || type === "session.status" && text(record(properties.status).type) === "idle";
    const eventId = idle ? null : text(event.id) || (type === "message.part.delta"
      ? null
      : `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`);
    if (eventId !== null && this.#seenProviderEvents.has(eventId)) return;
    if (eventId !== null) this.#seenProviderEvents.add(eventId);
    if (this.#seenProviderEvents.size > 10_000)
      this.#seenProviderEvents.delete(
        this.#seenProviderEvents.values().next().value!,
      );
    if (type === "session.created" || type === "session.updated") {
      const info = record(properties.info);
      const createdSessionId = text(info.id);
      const parentSessionId = text(info.parentID, text(info.parentId));
      if (createdSessionId && parentSessionId) {
        this.#registerChildSession(createdSessionId, parentSessionId);
      }
      return;
    }
    const infoProp = record(properties.info);
    const partProp = record(properties.part);
    const permissionProp = record(properties.permission);
    const requestProp = record(properties.request);
    let sessionId = text(
      properties.sessionID,
      text(
        properties.sessionId,
        text(
          infoProp.sessionID,
          text(
            infoProp.sessionId,
            text(
              partProp.sessionID,
              text(
                partProp.sessionId,
                text(
                  permissionProp.sessionID,
                  text(
                    permissionProp.sessionId,
                    text(requestProp.sessionID, text(requestProp.sessionId)),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
    if (
      !sessionId &&
      (type === "message.part.updated" || type === "message.part.delta")
    ) {
      const partMessageId = text(
        partProp.messageID,
        text(partProp.messageId, text(properties.messageID, text(properties.messageId))),
      );
      if (partMessageId) {
        sessionId = this.#childMessageSessions.get(partMessageId) ?? "";
      }
    }
    const isChildSession = Boolean(
      sessionId &&
        sessionId !== this.#providerSessionId &&
        this.#isKnownChildSession(sessionId),
    );
    if (sessionId && sessionId !== this.#providerSessionId && !isChildSession)
      return;
    const turnId = this.#activeTurnId;
    if (
      turnId &&
      (type === "message.part.updated" ||
        type === "message.part.delta" ||
        type === "message.updated" ||
        type === "question.asked" ||
        type === "permission.updated" ||
        type === "permission.asked" ||
        type === "permission.v2.asked")
    ) {
      this.#liveness.onProgressEvent(turnId);
    }
    if (!isChildSession && turnId && type === "session.status") {
      const parsedStatus = parseOpenCodeSessionStatus(properties.status);
      if (text(record(properties.status).type) !== "idle") this.#clearSteeredTurnTimer();
      if (parsedStatus?.type === "retry" && this.#liveness.onRetryStatus(turnId, parsedStatus)) {
        return;
      }
    }
    if (
      !isChildSession &&
      this.#emptyResponseRecovery?.responseStarted &&
      type === "session.status" &&
      text(record(properties.status).type) === "busy"
    )
      this.#clearEmptyResponseAckTimer();
    if (type === "question.asked" && turnId) {
      this.#acceptQuestion(properties);
      return;
    }
    if (
      (type === "permission.updated" ||
        type === "permission.asked" ||
        type === "permission.v2.asked") &&
      turnId
    ) {
      this.#acceptPermission(properties, type);
      return;
    }
    if (
      (type === "permission.replied" || type === "permission.v2.replied") &&
      turnId
    ) {
      const permission = isRecord(properties.permission)
        ? properties.permission
        : isRecord(properties.request)
          ? properties.request
          : properties;
      const requestId = text(
        permission.id,
        text(
          permission.requestID,
          text(permission.requestId, text(permission.permissionID)),
        ),
      );
      const pending = this.#pendingRuntimeRequests.get(requestId);
      if (!pending || pending.request.requestKind !== "permission_approval")
        return;
      this.#pendingRuntimeRequests.delete(requestId);
      const nativeReply = text(
        properties.reply,
        text(
          properties.response,
          text(permission.reply, text(permission.response)),
        ),
      );
      const action =
        pending.submittedAction ??
        (nativeReply === "always" || nativeReply === "always_allow"
          ? "accept_for_session"
          : nativeReply === "once" || nativeReply === "allow"
            ? "accept"
            : "decline");
      this.#emit(
        "runtime_request.resolved",
        harnessRuntimeRequestOutcome(pending.request, { action }),
        {
          turnId: pending.request.turnId,
          itemId: pending.request.itemId,
        },
      );
      return;
    }
    if (
      (type === "question.replied" || type === "question.rejected") &&
      turnId
    ) {
      const requestId = text(
        properties.id,
        text(properties.requestID, text(properties.requestId)),
      );
      const pending = this.#pendingRuntimeRequests.get(requestId);
      if (!pending) return;
      this.#pendingRuntimeRequests.delete(requestId);
      this.#emit(
        type === "question.replied"
          ? "runtime_request.resolved"
          : "runtime_request.cancelled",
        harnessRuntimeRequestOutcome(
          pending.request,
          type === "question.replied"
            ? { action: "submit", response: pending.submittedResponse }
            : { reason: "provider_rejected" },
        ),
        { turnId: pending.request.turnId, itemId: pending.request.itemId },
      );
      return;
    }
    if (type === "message.part.updated" || type === "message.part.delta") {
      if (isChildSession) {
        if (type === "message.part.delta") return;
        const part = record(properties.part);
        const childMessageId = text(part.messageID, text(part.messageId));
        const childTurnId =
          (childMessageId ? this.#childMessageTurnIds.get(childMessageId) : undefined) ??
          turnId;
        if (!childTurnId) return;
        if (childMessageId && !this.#childMessageTurnIds.has(childMessageId)) {
          this.#recordChildMessageOwnership(childMessageId, sessionId, childTurnId);
        }
        this.#emitChildToolPart(part, sessionId, childTurnId);
        return;
      }
      let part = record(properties.part);
      if (type === "message.part.delta") {
        const previous = this.#streamingParts.get(text(properties.partID));
        // A delta has no role or part type. Only stream text for an observed
        // part with matching message identity; never infer assistant identity.
        if (!previous || properties.field !== "text" || typeof properties.delta !== "string"
          || text(previous.messageID, text(previous.messageId)) !== text(properties.messageID)) return;
        part = { ...previous, text: text(previous.text) + properties.delta };
      }
      const messageId = text(part.messageID, text(part.messageId));
      if (!messageId) return;
      // Resolve the turn this message actually belongs to, not whichever
      // turn is active right now. A straggling part for an earlier message
      // must stay attributed to the turn that created that message.
      const owningTurnId = this.#messageTurnIds.get(messageId) ?? turnId;
      if (!owningTurnId) return;
      if (["compaction", "context-compaction"].includes(text(part.type))) {
        this.#pendingCompactionId = messageId || text(part.id) || this.#pendingCompactionId;
        if (this.#emptyResponseRecovery?.turnId === owningTurnId && this.#emptyResponseAckTimer) {
          this.#clearEmptyResponseAckTimer();
        }
      }
      if (this.#compactionMessageIds.has(messageId)) {
        if (this.#emptyResponseRecovery?.turnId === owningTurnId && this.#emptyResponseAckTimer) {
          this.#clearEmptyResponseAckTimer();
        }
        return;
      }
      if (owningTurnId === turnId && text(part.id) && ["text", "reasoning"].includes(text(part.type))) {
        this.#streamingParts.set(text(part.id), part);
      }
      const role = this.#messageRoles.get(messageId);
      const recovery = this.#emptyResponseRecovery;
      if (role === "assistant" && recovery?.responseStarted && !recovery.priorMessages.has(messageId) && this.#emptyResponseAckTimer) {
        this.#clearEmptyResponseAckTimer();
        this.#armEmptyResponseAckTimer(owningTurnId, "OpenCode became idle without completing its requested final response.");
      }
      if (role === "user" && part.type === "text") this.#steeredMessages.observeUserText(messageId, text(part.text));
      if (role === "assistant") this.#emitAssistantPart(part, owningTurnId);
      else if (role === undefined) {
        const pending = this.#pendingMessageParts.get(messageId) ?? [];
        // Text deltas are cumulative by this point. Keep the newest snapshot
        // (including completion metadata), not the first 100 token chunks.
        const previousIndex = ["text", "reasoning"].includes(text(part.type)) && text(part.id)
          ? pending.findIndex(candidate => candidate.id === part.id && candidate.type === part.type)
          : -1;
        if (previousIndex >= 0) pending[previousIndex] = part;
        else if (pending.length < 100) pending.push(part);
        this.#pendingMessageParts.set(messageId, pending);
      }
      return;
    }
    if (type === "message.updated") {
      const info = record(properties.info);
      const messageId = text(
        info.id,
        text(info.messageID, text(info.messageId)),
      );
      const role = text(info.role);
      if (isChildSession) {
        const childTurnId =
          (messageId ? this.#childMessageTurnIds.get(messageId) : undefined) ??
          turnId;
        if (messageId) {
          this.#recordChildMessageOwnership(messageId, sessionId, childTurnId);
        }
        if (role === "assistant" && childTurnId) {
          this.#recordAssistantUsage(info, messageId, childTurnId, true);
        }
        return;
      }
      const isCompactionSummary =
        role === "assistant" &&
        (isOpenCodeCompactionSummaryMessage(info) ||
          (Boolean(messageId) && this.#compactionMessageIds.has(messageId)));
      if (isCompactionSummary && messageId) {
        this.#compactionMessageIds.add(messageId);
        for (const [partId, streamingPart] of this.#streamingParts) {
          if (text(streamingPart.messageID, text(streamingPart.messageId)) === messageId) {
            this.#streamingParts.delete(partId);
          }
        }
      }
      const recovery = this.#emptyResponseRecovery;
      if (recovery?.turnId === turnId && role === "assistant" && !isCompactionSummary && messageId && !recovery.priorMessages.has(messageId)) {
        const toolCalls = ["tool-calls", "tool_calls"].includes(text(info.finish));
        const finished = !!(Number.isFinite(record(info.time).completed) || text(info.finish)) && !toolCalls;
        if (!recovery.responseStarted || finished) this.#clearEmptyResponseAckTimer();
        recovery.responseStarted = true;
        if (finished) recovery.responseFinished = true;
      }
      // Record the message's owning turn at the moment OpenCode first
      // reports it. A later turn that reuses the same native message id
      // legitimately reclaims ownership; a stale message never sees this
      // branch again, so its recorded owner never changes.
      if (messageId && role && turnId) this.#messageTurnIds.set(messageId, turnId);
      if (role === "assistant" && !isCompactionSummary && messageId && turnId && !this.#priorTurnMessageIds.has(messageId)) {
        const readInputs = this.#steeredMessages.observeResponse(text(info.parentID, text(info.parentId)));
        this.#steeredAnswers.observeResponse(messageId, readInputs.some((inputId) => inputId !== null), text(info.finish));
        for (const inputId of readInputs)
          this.#emit("item.started", { kind: "userMessage" }, { turnId, itemId: inputId ?? `${turnId}:input` });
        if (!this.#steeredMessages.unread) this.#clearSteeredTurnTimer();
      }
      if (role === "assistant" && !isCompactionSummary && messageId && text(info.finish) === "length" && !this.#outputLimitedMessageIds.has(messageId)) {
        this.#outputLimitedMessageIds.add(messageId);
        const limitedTurnId = this.#messageTurnIds.get(messageId) ?? turnId;
        if (limitedTurnId) this.#emit("harness.diagnostic", { code: "opencode_output_limit_reached",
          message: "OpenCode stopped a response at the model output limit; its truncated text is not used as a final answer." }, { turnId: limitedTurnId });
      }
      const owningTurnId = messageId
        ? (this.#messageTurnIds.get(messageId) ?? turnId)
        : turnId;
      if (!owningTurnId) return;
      if (messageId && role) {
        this.#messageRoles.set(messageId, role);
        const pending = this.#pendingMessageParts.get(messageId) ?? [];
        this.#pendingMessageParts.delete(messageId);
        if (role === "assistant" && !isCompactionSummary)
          for (const part of pending)
            this.#emitAssistantPart(part, owningTurnId);
        if (role === "user") {
          this.#steeredMessages.observeUserMessage(messageId);
          for (const part of pending)
            if (part.type === "text") this.#steeredMessages.observeUserText(messageId, text(part.text));
        }
      }
      if (role === "assistant") {
        this.#recordAssistantUsage(info, messageId, owningTurnId, isChildSession);
      }
      if (isCompactionSummary) {
        const compactionId =
          text(info.parentID, text(info.parentId)) ||
          messageId ||
          this.#pendingCompactionId ||
          `${owningTurnId}:compaction:${++this.#compactionSequence}`;
        this.#pendingCompactionId = compactionId;
        const compactionFinished =
          Number.isFinite(record(info.time).completed) || Boolean(text(info.finish));
        if (recovery?.turnId === owningTurnId && !recovery.responseStarted) {
          this.#clearEmptyResponseAckTimer();
          if (compactionFinished) {
            this.#armEmptyResponseAckTimer(
              owningTurnId,
              "OpenCode did not start its requested final response.",
            );
          }
        }
        if (compactionFinished) {
          this.#emitContextCompacted(compactionId, owningTurnId);
        }
      }
      return;
    }
    if (isChildSession) return;
    if (type === "session.compacted" && turnId) {
      const compactionId =
        this.#pendingCompactionId ??
        `${turnId}:compaction:${++this.#compactionSequence}`;
      this.#pendingCompactionId = null;
      if (this.#emptyResponseRecovery?.turnId === turnId && !this.#emptyResponseRecovery.responseStarted) {
        this.#clearEmptyResponseAckTimer();
        this.#armEmptyResponseAckTimer(
          turnId,
          "OpenCode did not start its requested final response.",
        );
      }
      this.#emitContextCompacted(compactionId, turnId);
      return;
    }
    if (
      (type === "session.idle" ||
        (type === "session.status" &&
          text(record(properties.status).type) === "idle")) &&
      turnId
    ) {
      this.#completeIdleTurn(turnId);
      return;
    }
    if (type === "session.error" && turnId) {
      this.#liveness.clear(turnId);
      const providerError = record(properties.error);
      const providerErrorData = record(providerError.data);
      if (
        text(providerError.name) === "MessageAbortedError" &&
        text(providerErrorData.message, text(providerError.message)) ===
          "Aborted"
      ) {
        // OpenCode reports its normal /abort control path as session.error. That
        // endpoint is also how Paperclip parks a provider turn after a durable
        // governed interaction is created, so presenting it as a provider
        // failure produces a false red error immediately above a healthy wait
        // card. Preserve the provider fact as a cancelled terminal event; the
        // native session loop independently commits the authoritative yielded
        // result when this abort followed a governed wait.
        // Settle any request this turn never answered before the terminal
        // event, so a consumer that stops reading at that terminal event
        // still observes the settlement.
        this.#settlePendingRuntimeRequestsForTurn(turnId);
        this.#emit(
          "turn.cancelled",
          {
            status: "cancelled",
            error: bounded(properties.error ?? properties),
          },
          { turnId },
        );
        this.#terminalTurns.set(turnId, canonicalJson({ status: "cancelled" }));
        this.#activeTurnId = null;
        return;
      }
      const contextWindowExhausted = isOpenCodeContextOverflowError(providerError);
      // OpenCode's provider errors (`APIError`) carry the message under `data`.
      const providerMessage = redact(
        text(providerError.message, text(providerErrorData.message, "OpenCode session failed.")),
        this.#runtime.sensitiveValues,
      ).slice(0, 4000);
      this.#emit(
        "provider.notice.recorded",
        {
          schema: "paperclip.provider.notice.v1",
          noticeId: `${turnId}:session-error`,
          severity: "error",
          category: contextWindowExhausted ? "context_window_exhausted" : "session_error",
          scope: contextWindowExhausted ? "session" : "turn",
          recoverable: false,
          userActionable: true,
          summary: providerMessage,
        },
        { turnId, itemId: `${turnId}:session-error` },
      );
      // Settle any request this turn never answered before the terminal
      // event, so a consumer that stops reading at that terminal event still
      // observes the settlement.
      this.#settlePendingRuntimeRequestsForTurn(turnId);
      this.#emit(
        "turn.failed",
        { status: "failed", error: { ...bounded(providerError),
          ...(contextWindowExhausted ? { code: "context_window_exhausted" } : {}),
          providerFailure: openCodeProviderFailure(providerError, this.#model.split("/")[0]!,
            Object.fromEntries(this.#runtime.sensitiveValues.map((value, index) => [`TOKEN_${index}`, value]))) ?? undefined } },
        { turnId },
      );
      this.#terminalTurns.set(turnId, canonicalJson({ status: "failed" }));
      this.#activeTurnId = null;
    }
  }

  #isKnownChildSession(sessionId: string): boolean {
    return Boolean(sessionId) && this.#childSessionParents.has(sessionId);
  }

  #registerChildSession(
    childSessionId: string,
    parentSessionId: string,
  ): void {
    if (
      !childSessionId ||
      !parentSessionId ||
      childSessionId === this.#providerSessionId ||
      childSessionId === parentSessionId
    ) {
      return;
    }
    if (
      parentSessionId !== this.#providerSessionId &&
      !this.#childSessionParents.has(parentSessionId)
    ) {
      return;
    }
    if (
      !this.#childSessionParents.has(childSessionId) &&
      this.#childSessionParents.size >= 512
    ) {
      const oldest = this.#childSessionParents.keys().next().value;
      if (oldest) {
        this.#childSessionParents.delete(oldest);
        this.#childSessionParentItemIds.delete(oldest);
        this.#pendingChildToolParts.delete(oldest);
      }
    }
    if (!this.#childSessionParents.has(childSessionId)) {
      this.#childSessionParents.set(childSessionId, parentSessionId);
    }
  }

  #resolveParentItemIdForChildSession(
    sessionId: string,
    turnId: string,
  ): string | null {
    let current: string | undefined = sessionId;
    const visited = new Set<string>();
    while (current && !visited.has(current)) {
      visited.add(current);
      const binding = this.#childSessionParentItemIds.get(current);
      if (binding && binding.turnId === turnId) return binding.parentItemId;
      current = this.#childSessionParents.get(current);
    }
    return null;
  }

  #recordChildMessageOwnership(
    messageId: string,
    childSessionId: string,
    turnId: string | null,
  ): void {
    if (!this.#childMessageSessions.has(messageId) && this.#childMessageSessions.size >= 4_096) {
      const oldest = this.#childMessageSessions.keys().next().value;
      if (oldest) {
        this.#childMessageSessions.delete(oldest);
        this.#childMessageTurnIds.delete(oldest);
      }
    }
    this.#childMessageSessions.set(messageId, childSessionId);
    if (turnId && !this.#childMessageTurnIds.has(messageId)) {
      this.#childMessageTurnIds.set(messageId, turnId);
    }
  }

  #correlateChildSession(
    childSessionId: string,
    parentItemId: string,
    turnId: string,
  ): void {
    if (!this.#childSessionParents.has(childSessionId)) {
      this.#registerChildSession(childSessionId, this.#providerSessionId);
    }
    // Always rebind session correlation to the claiming turn so a resumed child
    // session emits its new tools on the active turn, while `#childMessageTurnIds`
    // keeps already-seen messages tied to their original turn.
    this.#childSessionParentItemIds.set(childSessionId, {
      parentItemId,
      turnId,
    });
    this.#uncorrelatedActiveTaskPartIds.delete(parentItemId);
    for (const [bufferedSessionId, bufferedParts] of [
      ...this.#pendingChildToolParts.entries(),
    ]) {
      const remaining: Array<{ part: Record<string, unknown>; turnId: string }> =
        [];
      for (const entry of bufferedParts) {
        const resolvedParentItemId = this.#resolveParentItemIdForChildSession(
          bufferedSessionId,
          entry.turnId,
        );
        if (resolvedParentItemId) {
          this.#emitCorrelatedChildToolPart(
            entry.part,
            resolvedParentItemId,
            entry.turnId,
          );
        } else {
          remaining.push(entry);
        }
      }
      if (remaining.length === 0) {
        this.#pendingChildToolParts.delete(bufferedSessionId);
      } else {
        this.#pendingChildToolParts.set(bufferedSessionId, remaining);
      }
    }
  }

  #extractChildSessionIdFromTaskPart(part: Record<string, unknown>): string {
    const state = record(part.state);
    const metadata = record(state.metadata);
    const fromMetadata = text(
      metadata.sessionId,
      text(
        metadata.sessionID,
        text(metadata.childSessionId, text(metadata.childSessionID)),
      ),
    ).trim();
    if (fromMetadata && fromMetadata !== this.#providerSessionId) {
      return fromMetadata;
    }
    const rawOutput =
      typeof state.output === "string"
        ? state.output
        : typeof part.output === "string"
          ? part.output
          : "";
    const match = /<task\b[^>]*\bid="([^"]+)"/i.exec(rawOutput);
    const fromOutput = match?.[1]?.trim() ?? "";
    return fromOutput && fromOutput !== this.#providerSessionId
      ? fromOutput
      : "";
  }

  #emitChildToolPart(
    part: Record<string, unknown>,
    childSessionId: string,
    turnId: string,
  ): void {
    const partType = text(part.type).toLowerCase();
    if (!["tool", "tool-call", "tool_call", "bash", "command"].includes(partType)) {
      return;
    }
    const toolName = canonicalOpenCodeDisplayToolName(
      text(part.tool, text(part.name, partType)),
      text(part.callID, text(part.callId)),
    );
    if (
      ["tool", "tool-call", "tool_call"].includes(partType) &&
      toolName.toLowerCase() === "task"
    ) {
      const nestedChildSessionId = this.#extractChildSessionIdFromTaskPart(part);
      if (nestedChildSessionId) {
        this.#registerChildSession(nestedChildSessionId, childSessionId);
      }
      return;
    }
    const parentItemId = this.#resolveParentItemIdForChildSession(
      childSessionId,
      turnId,
    );
    if (!parentItemId) {
      const pending = this.#pendingChildToolParts.get(childSessionId) ?? [];
      if (pending.length < 200) {
        pending.push({ part, turnId });
        this.#pendingChildToolParts.set(childSessionId, pending);
      }
      return;
    }
    this.#emitCorrelatedChildToolPart(part, parentItemId, turnId);
  }

  #emitCorrelatedChildToolPart(
    part: Record<string, unknown>,
    parentItemId: string,
    turnId: string,
  ): void {
    for (const canonical of canonicalProviderEventsFromOpenCodePart(part, {
      parentItemId,
    })) {
      if (!canonical.eventType.startsWith("tool.execution.")) continue;
      this.#emit(canonical.eventType, canonical.payload, {
        turnId,
        itemId: canonical.itemId,
      });
    }
  }

  #recordAssistantUsage(
    info: Record<string, unknown>,
    messageId: string,
    owningTurnId: string,
    isChildSession = false,
  ): void {
    const tokens = record(info.tokens);
    if (Object.keys(tokens).length === 0 && typeof info.cost !== "number") {
      return;
    }
    const reportedModelId = text(info.modelID, text(info.modelId)).trim();
    const reportedProviderId = text(
      info.providerID,
      text(info.providerId),
    ).trim();
    const resolvedModel = reportedModelId
      ? reportedProviderId && !reportedModelId.startsWith(`${reportedProviderId}/`)
        ? `${reportedProviderId}/${reportedModelId}`
        : reportedModelId
      : this.#model;
    const resolvedProvider = reportedProviderId || resolvedModel.split("/", 1)[0];
    const cache = record(tokens.cache);
    const usedContextTokens =
      nonNegativeInteger(tokens.input) +
      nonNegativeInteger(cache.read) +
      nonNegativeInteger(cache.write);
    const contextUsage =
      !isChildSession && this.#runtime.contextWindowTokens !== null && usedContextTokens > 0
        ? {
            usedTokens: usedContextTokens,
            windowTokens: this.#runtime.contextWindowTokens,
          }
        : undefined;
    const measuredUsage = bounded({
      ...tokens,
      ...(contextUsage ? { context: contextUsage } : {}),
      costUsd: info.cost ?? null,
      model: resolvedModel,
      provider: resolvedProvider,
      driverVersion: this.#runtime.version,
    });
    const usageFingerprint = canonicalJson(measuredUsage);
    const usage =
      this.#upstreamServed && resolvedModel === this.#model
        ? { ...measuredUsage, ...this.#upstreamServed }
        : measuredUsage;
    this.#usage = usage;
    const hasMeaningfulUsage =
      hasPositiveNumber(tokens) ||
      (typeof info.cost === "number" && info.cost > 0);
    if (
      hasMeaningfulUsage &&
      this.#messageUsageFingerprints.get(messageId) !== usageFingerprint
    ) {
      this.#messageUsageFingerprints.set(messageId, usageFingerprint);
      this.#emit(
        "item.completed",
        { kind: "usage", usage, usageMessageId: messageId },
        { turnId: owningTurnId, itemId: `${owningTurnId}:usage` },
      );
    }
  }

  #emitContextCompacted(compactionId: string, turnId: string): void {
    const cleaned = compactionId.trim().replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 160);
    const id = /^[A-Za-z0-9]/.test(cleaned)
      ? cleaned
      : `${turnId}:compaction:${++this.#compactionSequence}`;
    if (this.#emittedCompactionIds.has(id)) return;
    this.#emittedCompactionIds.add(id);
    this.#emit(
      "context.compacted",
      {
        schema: "paperclip.context.compacted.v1",
        compactionId: id,
        reason: "provider",
        preTokens: null,
        postTokens: null,
        sameSession: true,
      },
      { turnId, itemId: id },
    );
  }

  #emitAssistantPart(part: Record<string, unknown>, turnId: string): void {
    const partId = text(part.id, `${turnId}:part`);
    const partType = text(part.type, "unknown");
    const messageId = text(part.messageID, text(part.messageId)) || null;
    if (turnId === this.#activeTurnId && ["tool", "tool-call", "tool_call"].includes(partType)) {
      if (text(record(part.state).status) === "running") {
        this.#runningNativeToolParts.add(partId);
        this.#clearEmptyResponseAckTimer();
      } else this.#runningNativeToolParts.delete(partId);
    }
    const canonicalToolName = canonicalOpenCodeMcpToolName(
      canonicalOpenCodeDisplayToolName(
        text(part.tool, text(part.name)),
        text(part.callID, text(part.callId)),
      ),
    );
    if (
      ["tool", "tool-call", "tool_call"].includes(partType) &&
      [PRP_COMPLETION_TOOL_NAME, PRP_BLOCK_TOOL_NAME].includes(
        canonicalToolName as typeof PRP_COMPLETION_TOOL_NAME,
      ) &&
      messageId
    ) {
      // OpenCode may report the terminal MCP call before it marks the text
      // part from the same assistant message complete. Correlating by native
      // message identity selects that response while excluding both earlier
      // commentary messages and later acknowledgement-only messages.
      // The MCP receipt can outrun earlier SSE frames. Use the first
      // completed terminal part in stream order to include that earlier
      // prose in the pre-call range. Duplicate calls must not move it.
      if (!this.#terminalBoundaryAligned) {
        this.#semanticResultProviderMessageId = messageId;
        if (this.#resultTurnId === turnId && record(part.state).status === "completed") {
          this.#semanticResultTextBoundary = this.#completedTextParts.length;
          this.#terminalBoundaryAligned = true;
        }
      }
    }
    const receipt = record(record(part.state).metadata)[OPEN_CODE_STOP_RECEIPT];
    for (const canonical of canonicalProviderEventsFromOpenCodePart(part)) {
      const isDelegation =
        canonical.eventType === "delegation.started" ||
        canonical.eventType === "delegation.updated" ||
        canonical.eventType === "delegation.completed";
      if (isDelegation) {
        const childSessionId = this.#extractChildSessionIdFromTaskPart(part);
        if (childSessionId) {
          this.#correlateChildSession(childSessionId, canonical.itemId, turnId);
        } else if (canonical.eventType !== "delegation.completed") {
          this.#uncorrelatedActiveTaskPartIds.add(canonical.itemId);
        } else {
          if (
            this.#uncorrelatedActiveTaskPartIds.size === 1 &&
            this.#uncorrelatedActiveTaskPartIds.has(canonical.itemId) &&
            this.#pendingChildToolParts.size === 1
          ) {
            const pendingChildId = this.#pendingChildToolParts.keys().next().value;
            if (pendingChildId) {
              this.#correlateChildSession(pendingChildId, canonical.itemId, turnId);
            }
          }
          this.#uncorrelatedActiveTaskPartIds.delete(canonical.itemId);
        }
        const delegationKey = `${turnId}:${canonical.itemId}`;
        if (canonical.eventType === "delegation.updated") {
          const fingerprint = canonicalJson(canonical.payload);
          if (
            this.#lastDelegationUpdatedFingerprints.get(delegationKey) ===
            fingerprint
          ) {
            continue;
          }
          this.#lastDelegationUpdatedFingerprints.set(
            delegationKey,
            fingerprint,
          );
        } else if (canonical.eventType === "delegation.completed") {
          this.#lastDelegationUpdatedFingerprints.delete(delegationKey);
        }
      }
      this.#emit(canonical.eventType, canonical.payload, {
        turnId,
        itemId: canonical.itemId,
      }, typeof receipt === "string" ? { toolStop: { source: "provider", receipt } } : undefined);
    }
    if (
      ["tool", "tool-call", "tool_call"].includes(partType) &&
      ![PRP_COMPLETION_TOOL_NAME, PRP_BLOCK_TOOL_NAME].includes(
        canonicalToolName as typeof PRP_COMPLETION_TOOL_NAME,
      )
    ) {
      this.#lastNonTerminalToolSourceSeq = this.#sourceSequence;
      this.#steeredAnswers.observeWork(text(part.messageID, text(part.messageId)));
      // A late part from an earlier turn keeps that turn's id, so it never
      // counts as this turn's work.
      if (turnId === this.#activeTurnId) this.#toolWorkTurnId = turnId;
    }
    const isCompletedToolPart =
      ["tool", "tool-call", "tool_call"].includes(partType) &&
      text(record(part.state).status).toLowerCase() === "completed";
    const workspaceKey = `${turnId}:${partId}`;
    if (
      turnId === this.#activeTurnId &&
      (partType === "patch" ||
        (isCompletedToolPart && !this.#recordedWorkspaceToolParts.has(workspaceKey)))
    ) {
      const files = openCodeWorkspaceFilesFromPart(part, this.#workingRoots);
      const payload = mergeOpenCodeWorkspaceChange(
        this.#workspaceChangesByTurn.get(turnId),
        turnId,
        files,
      );
      if (payload) {
        if (isCompletedToolPart) this.#recordedWorkspaceToolParts.add(workspaceKey);
        this.#workspaceChangesByTurn.set(turnId, payload);
        this.#emit("workspace.change.updated", payload, {
          turnId,
          itemId: `${turnId}:workspace`,
        });
      }
    }
    const content = text(part.text, text(part.output));
    const previous = this.#partText.get(partId) ?? "";
    const completedAt = record(part.time).end;
    const completed = Number.isFinite(completedAt);
    // Some OpenRouter models (DeepSeek v4.1 flash, for one) end a step by
    // repeating their reasoning as an ordinary text part. That copy is
    // planning, not prose for the person, so it never streams as progress
    // and never becomes the reply. Hold a text part while it still matches
    // the start of a completed reasoning part, and release it once it differs.
    if (partType === "reasoning" && content.trim()) this.#reasoningTexts.set(partId, content.trim());
    const reasoningEcho = partType === "text" && this.#echoesReasoning(content, completed);
    // Tool-call markup and model control tokens are never prose: hide them
    // from progress as they stream, and keep them out of the reply.
    const markupStart = partType === "text" && completed ? toolCallMarkupStart(content) : -1;
    const controlStart = partType === "text" && completed ? controlTokenStart(content) : -1;
    const cut = Math.min(...[markupStart, controlStart].filter(start => start >= 0), content.length);
    const visible = partType !== "text"
      ? content
      : completed
        ? content.slice(0, cut)
        : visibleBeforeModelScaffolding(content);
    if (!reasoningEcho) this.#partText.set(partId, visible);
    if (partType === "text" && visible.length > 0 && !reasoningEcho) {
      for (const reference of paperclipWorkspaceFileReferencesFromText(
        this.#workingDirectory,
        visible,
        turnId,
      )) {
        if (this.#emittedFileReferences.has(reference.referenceId)) continue;
        this.#emittedFileReferences.add(reference.referenceId);
        this.#emit(
          "workspace.file.referenced",
          { ...reference },
          { turnId, itemId: reference.referenceId },
        );
      }
    }
    const delta = visible.startsWith(previous)
      ? visible.slice(previous.length)
      : visible;
    if (delta && !reasoningEcho) {
      // OpenCode calls assistant prose a `text` part, but `text` is not a PRP
      // item identity and is consequently ignored by the task projection.
      // Until settlement selects one completed part as the final response,
      // every assistant text update is canonical progress/commentary.
      const assistantDelta = partType === "text";
      const reasoningDelta = partType === "reasoning";
      this.#emit(
        "item.delta",
        {
          kind: assistantDelta
            ? "agentMessage"
            : reasoningDelta
              ? "reasoning"
              : partType,
          ...(assistantDelta
            ? { channel: "progress", providerPhase: "commentary" }
            : reasoningDelta
              ? { channel: "detail", providerPhase: "reasoning" }
              : {}),
          text: delta,
          item: bounded(
            assistantDelta
              ? {
                  ...part,
                  type: "agentMessage",
                  channel: "progress",
                  phase: "commentary",
                  text: delta,
                }
              : reasoningDelta
                ? {
                    ...part,
                    type: "reasoning",
                    channel: "detail",
                    phase: "reasoning",
                    text: delta,
                  }
                : part,
          ),
        },
        { turnId, itemId: partId },
      );
    }
    if (
      partType === "reasoning" &&
      content.trim().length > 0 &&
      completed &&
      !this.#completedReasoningPartIds.has(partId)
    ) {
      this.#completedReasoningPartIds.add(partId);
      this.#emit(
        "item.completed",
        {
          kind: "reasoning",
          channel: "detail",
          providerPhase: "reasoning",
          text: content,
          item: bounded({
            ...part,
            type: "reasoning",
            channel: "detail",
            phase: "reasoning",
            text: content,
          }),
        },
        { turnId, itemId: partId },
      );
    }
    if (
      turnId === this.#activeTurnId &&
      partType === "text" &&
      content.trim().length > 0 &&
      completed &&
      !this.#completedTextPartIds.has(partId)
    ) {
      this.#completedTextPartIds.add(partId);
      if (reasoningEcho) {
        // Without this copy the turn may hold no answer; the empty-response
        // correction then asks the model for one with reasoning disabled.
        this.#emit(
          "harness.diagnostic",
          { code: "opencode_reasoning_echo_discarded", message: "OpenCode repeated a reasoning part as assistant text; the copy was not used as a response." },
          { turnId },
        );
        return;
      }
      const textFirstAnswer = markupStart >= 0 ? this.#textFirstAnswerBeforeTextualCompletion(turnId, content, markupStart, controlStart) : "";
      if ((markupStart < 0 || textFirstAnswer) && isToolCallDeliberation(visible)) {
        // Earlier planning cannot substitute for this failed response. Only
        // a subsequent answer or an accepted summary can settle the turn.
        this.#discardedToolDebate = { partId, sourceSeq: this.#sourceSequence };
        this.#emit("harness.diagnostic", {
          code: "opencode_tool_deliberation_discarded",
          message: "OpenCode returned tool instructions to itself instead of a final answer.",
        }, { turnId });
        return;
      }
      if (textFirstAnswer) {
        // The turn's final correction asked for an answer and the completion
        // call. Only the completion call was written as text, and it runs no
        // work, so the answer cannot describe an action that never ran. Keep
        // it as the reply; the call itself stays unused.
        this.#emit(
          "harness.diagnostic",
          { code: "opencode_textual_completion_call_discarded", message: "OpenCode wrote its completion call as text after the requested answer; the answer was kept and the call was not used." },
          { turnId },
        );
        this.#completedTextParts.push({
          partId,
          messageId,
          text: textFirstAnswer,
          item: bounded({ ...part, type: "agentMessage", phase: "final_answer", text: textFirstAnswer }),
          observedSourceSeq: this.#sourceSequence,
          endsBeforeMarkup: true,
        });
        return;
      }
      if (markupStart >= 0) {
        this.#lastToolCallMarkupSourceSeq = this.#sourceSequence;
        this.#emit(
          "harness.diagnostic",
          { code: "opencode_tool_call_markup_discarded", message: "OpenCode returned a tool call as text instead of a tool call; the text was not used as a response." },
          { turnId },
        );
        return;
      }
      // Prose before a control token is the answer (a trailing end-of-turn
      // token, say). With no prose before it, the part is degenerate output,
      // so the empty-response correction asks for the real answer. Unlike
      // tool-call markup it says nothing about earlier prose, which stays
      // eligible as the reply.
      const answer = controlStart < 0 ? content : content.slice(0, controlStart).trimEnd();
      if (!answer.trim()) {
        this.#lastControlTokenReplySourceSeq = this.#sourceSequence;
        this.#emit(
          "harness.diagnostic",
          { code: "opencode_control_token_reply_discarded", message: "OpenCode returned model control tokens instead of an answer; the text was not used as a response." },
          { turnId },
        );
        return;
      }
      this.#completedTextParts.push({
        partId,
        messageId,
        text: answer,
        item: bounded({
          ...part,
          type: "agentMessage",
          phase: "final_answer",
          text: answer,
        }),
        observedSourceSeq: this.#sourceSequence,
      });
    }
  }

  #emitSettledFinalAgentMessage(turnId: string): void {
    // OpenCode labels every assistant text part as plain `text`; unlike Codex,
    // it does not provide commentary/final-answer channels. A single native
    // assistant message can therefore contain an opening progress note, many
    // work tools, and the terminal MCP call. Do not promote that opening note
    // into the settled response merely because it shares the terminal call's
    // message id. Only text observed after the last non-terminal work tool can
    // be a final response. When no such text exists, emit no final agentMessage
    // and let the accepted semantic summary resolve the durable reply.
    const afterLastWorkTool = (part: { observedSourceSeq: number }) =>
      part.observedSourceSeq > this.#responseBoundary();
    const usableText = this.#completedTextParts.filter(part => !this.#isOutputLimited(part) && !this.#isReasoningEcho(part));
    const eligibleText = this.#steeredAnswers.newest(usableText.filter(afterLastWorkTool));
    // OpenCode exposes no prose channel, so final selection must use provider
    // structure rather than text length or content. When OpenCode reports the
    // terminal tool part, prefer prose completed afterward in that exact
    // provider message. If that message contains only pre-tool commentary,
    // the first later assistant message is the compatible terminal response.
    // Without a reported tool-message identity, a completed pre-tool message
    // is more authoritative than a later acknowledgement; otherwise the first
    // post-tool message is the only available compatibility fallback.
    const indexed = eligibleText.map((part) => ({
      part,
      index: this.#completedTextParts.indexOf(part),
    }));
    const boundary = this.#semanticResultTextBoundary;
    const beforeResult = indexed.filter(
      ({ index }) => boundary !== null && index < boundary,
    );
    const afterResult = indexed.filter(
      ({ index }) => boundary === null || index >= boundary,
    );
    const correlatedAfterResult =
      this.#semanticResultProviderMessageId === null
        ? []
        : afterResult.filter(
            ({ part }) =>
              part.messageId === this.#semanticResultProviderMessageId,
          );
    const uncorrelatedAfterResult =
      this.#semanticResultProviderMessageId === null
        ? afterResult
        : afterResult.filter(
            ({ part }) =>
              part.messageId !== this.#semanticResultProviderMessageId,
          );
    const selected =
      correlatedAfterResult.at(-1)?.part ??
      (this.#semanticResultProviderMessageId === null
        ? beforeResult.at(-1)?.part
        : uncorrelatedAfterResult[0]?.part) ??
      beforeResult.at(-1)?.part ??
      afterResult[0]?.part ??
      null;
    if (!selected) {
      // Never infer success from prose or a rejected call. Only the accepted
      // report for this turn can supply a replacement for discarded text.
      const summary = this.#resultTurnId === turnId ? this.#result?.summary : null;
      if (this.#discardedToolDebate && summary && !isToolCallDeliberation(summary)) {
        this.#emit("item.completed", {
          kind: "agentMessage",
          channel: "final",
          providerPhase: "final_answer",
          text: summary,
          item: { type: "agentMessage", phase: "final_answer", text: summary },
        }, { turnId, itemId: this.#discardedToolDebate.partId });
      }
      return;
    }
    // The completion tool asks for the final response after the call, so a
    // later message is the reply. The prose written between the last work tool
    // and that call stays in the reply only when the later message is a short
    // closing line that leans on it ("Answered above", "Commands above are
    // ready"): a short line with no link of its own that points back to it, or
    // one under half that prose's length. A later message that repeats the
    // prose, or any other later message, is the model's own answer: keeping the
    // earlier prose too would save a planning note or a second copy.
    const candidatePreface =
      this.#semanticResultProviderMessageId !== null &&
      correlatedAfterResult.length === 0 &&
      uncorrelatedAfterResult[0]?.part === selected
        ? beforeResult.map(({ part }) => part)
        : [];
    const prefaceText = candidatePreface.map((part) => part.text.trim()).join("\n\n");
    const selectedText = selected.text.trim();
    const normalized = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();
    const repeatsPreface = normalized(selectedText) === normalized(prefaceText);
    const pointsBack = selectedText.length <= 120 && !/\]\(|https?:\/\//.test(selectedText)
      && /\b(above|earlier|previous|preceding)\b/i.test(selectedText);
    const preface = !repeatsPreface && (pointsBack || selectedText.length * 2 < prefaceText.length) ? candidatePreface : [];
    const text = this.#steeredAnswers.withEarlier(usableText, selected, preface.length
      ? [...preface, selected].map((part) => part.text.trim()).filter(Boolean).join("\n\n")
      : selected.text,
    this.#resultTurnId === turnId && this.#result && !isToolCallDeliberation(this.#result.summary)
      ? { messageId: this.#semanticResultProviderMessageId, text: this.#result.summary } : null);
    this.#emit(
      "item.completed",
      {
        kind: "agentMessage",
        channel: "final",
        providerPhase: "final_answer",
        text,
        item: text !== selected.text ? bounded({ ...selected.item, text }) : selected.item,
      },
      { turnId, itemId: selected.partId },
    );
  }

  #emit(
    eventType: PrpEvent["eventType"],
    payload: Record<string, unknown>,
    refs: { turnId?: string; itemId?: string } = {},
    options?: { bypassTerminalTurnGate?: boolean; toolStop?: OpenCodeToolStop; toolStartedAt?: string },
  ): string | undefined {
    if (
      !options?.bypassTerminalTurnGate &&
      eventType !== "harness.diagnostic" &&
      refs.turnId !== undefined &&
      refs.turnId !== this.#activeTurnId
    ) {
      // The provider sent this frame for a turn that is not the current
      // active turn, so that turn already reached a terminal state: turns
      // run strictly one at a time (`startTurn` and `attachRun` both refuse
      // to proceed while `#activeTurnId` is set), and a turn id is never
      // reused. Comparing directly against `#activeTurnId` needs no history
      // of past turns, so the gate stays correct and its memory stays O(1)
      // no matter how many turns a long-lived session runs. The queue stays
      // open across turns, so a silent drop here would let a stale frame
      // reach the next turn's consumer. Report it instead of discarding it
      // without a trace.
      this.#emit("harness.diagnostic", {
        code: "opencode_late_terminal_turn_event_dropped",
        message: `OpenCode sent a ${eventType} event for a turn that already reached a terminal state.`,
        droppedEventType: eventType,
        turnId: refs.turnId,
      });
      return;
    }
    if (eventType === "run.result.proposed" || eventType === "runtime_request.created") {
      this.#clearEmptyResponseAckTimer();
    }
    if (["turn.completed", "turn.failed", "turn.cancelled", "turn.interrupted"].includes(eventType)) {
      this.#clearEmptyResponseAckTimer();
      if (refs.turnId) {
        this.#workspaceChangesByTurn.delete(refs.turnId);
        const turnPrefix = `${refs.turnId}:`;
        for (const key of this.#recordedWorkspaceToolParts) {
          if (key.startsWith(turnPrefix)) this.#recordedWorkspaceToolParts.delete(key);
        }
      }
      const performance = this.#runtime.performanceDiagnostics?.take(this.#performanceBoundaryMs);
      this.#performanceBoundaryMs = this.#now().getTime();
      if (performance) this.#emit("harness.diagnostic", performance, refs);
    }
    const sourceSeq = ++this.#sourceSequence;
    const event: PrpEvent = {
      schema: "paperclip.prp.event.v1",
      sourceEventId: `${this.#runnerInstanceId}:${this.#runId}:${sourceSeq}`,
      sourceSeq,
      sourceInstanceId: this.#runnerInstanceId,
      sourceKind: "runner",
      runId: this.#runId,
      normalizedSessionId: this.#normalizedSessionId,
      ...(refs.turnId ? { turnId: refs.turnId } : {}),
      ...(refs.itemId ? { itemId: refs.itemId } : {}),
      eventType,
      schemaVersion: 1,
      priority: eventType === "run.result.proposed" ? 0 : 1,
      emittedAt: this.#now().toISOString(),
      payload,
    };
    if (this.#activeTraceFrameId !== null) {
      this.#activeTraceEmittedEventIds.push(event.sourceEventId);
    }
    this.#companyObservability?.observe(event, options?.toolStop, options?.toolStartedAt);
    this.#transcript.push(structuredClone(event));
    this.#events.push(event);
    return event.emittedAt;
  }
}

async function startRuntime(input: {
  options: OpenCodeServerDriverOptions;
  root: string;
  dataHome?: string;
  cwd: string;
  trace: ProviderTraceFileSink | null;
  onStartupSpan?: (span: ProviderPerformanceSpan) => void;
  onRejectedCall?: OpenCodeMcpBridgeOptions["onRejectedCall"];
  onUpstreamServed?: (served: UpstreamServed | null) => void;
  dispatch: (call: {
    tool: string;
    callId: string;
    arguments: unknown;
    signal?: AbortSignal;
  }) => Promise<unknown>;
}): Promise<OpenCodeRuntime> {
  const prepareRuntimeStartedAt = Date.now();
  const taskEnvironment = configuredOpenCodeEnvironment(input.options.environment);
  const password = randomBytes(32).toString("base64url");
  const username = "paperclip";
  const authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const configHome = join(input.root, "config");
  const dataHome = input.dataHome ?? join(input.root, "data");
  const cacheHome = join(input.root, "cache");
  const homesRoot = join(input.root, OPENCODE_ISOLATED_HOMES_DIRECTORY);
  const identityKey = input.options.environment?.PAPERCLIP_AGENT_PRIVATE_KEY;
  const identityValues = identityKey ? [identityKey, JSON.stringify(identityKey).slice(1, -1),
    ...identityKey.split(/\r?\n/).filter(line => line && !line.startsWith("-----"))] : [];
  const providerEnvironment = input.options.environment ?? process.env;
  const [modelProvider, ...modelIdParts] = input.options.model.split("/");
  const providerModelId = modelIdParts.join("/");
  const providerRoute = resolveOpenCodeProviderRoute(
    modelProvider,
    input.options.environment,
    providerEnvironment,
  );
  let isolatedHome: string | undefined;
  let bridge: OpenCodeMcpBridge | undefined;
  let providerProxy: Awaited<ReturnType<typeof startOpenCodeProviderProxy>> | null = null;
  let performanceDiagnostics: Awaited<ReturnType<typeof startOpenCodePerformanceDiagnostics>> | null = null;
  const cleanup: {
    isolatedHome?: string;
    bridge?: OpenCodeMcpBridge;
    providerProxy?: Awaited<ReturnType<typeof startOpenCodeProviderProxy>> | null;
    performanceDiagnostics?: Awaited<ReturnType<typeof startOpenCodePerformanceDiagnostics>> | null;
  } = {};
  let child: ChildProcess | undefined;
  let launchPrepared = false;
  let prepareRuntimeRecorded = false;
  let spawnStartedAt: number | null = null;
  let spawnRecorded = false;
  const sensitiveValues: string[] = [];
  const releaseExecutable = () => {
    if (!launchPrepared) return;
    launchPrepared = false;
    try {
      input.options.commandLifecycle?.afterExit?.();
    } catch (error) {
      input.options.onDiagnostic?.(redact(`OpenCode executable cleanup failed: ${String(error)}`, sensitiveValues));
    }
  };
  try {
    const prep = await Promise.allSettled([
      reservePort(),
      mkdir(join(configHome, "opencode"), { recursive: true, mode: 0o700 })
        .then(() => markOpenCodeConfigDependenciesInstalled(join(configHome, "opencode"))),
      mkdir(dataHome, { recursive: true, mode: 0o700 }),
      mkdir(cacheHome, { recursive: true, mode: 0o700 }),
      realpath(input.cwd),
      startOpenCodeMcpBridge({
        tools: input.options.dynamicTools,
        advertiseAssignedToolAliases: true,
        addCompletionTools: input.options.addCompletionTools,
        handler: input.dispatch,
        onRejectedCall: input.onRejectedCall,
        onDiagnostic: input.options.onDiagnostic,
        ...(input.options.durableToolRequests ? { timeoutMs: null } : {}),
      }).then((startedBridge) => {
        cleanup.bridge = startedBridge;
        return startedBridge;
      }),
      input.options.environment?.[PROVIDER_PERFORMANCE_ENV] === "1"
        ? startOpenCodePerformanceDiagnostics().catch(() => null).then((startedDiag) => {
          cleanup.performanceDiagnostics = startedDiag;
          return startedDiag;
        })
        : Promise.resolve(null),
      (async () => {
        await mkdir(homesRoot, { recursive: true, mode: 0o700 });
        const home = await mkdtemp(join(homesRoot, "home-"));
        cleanup.isolatedHome = home;
        await chmod(home, 0o700);
        const [skillsResult, custodyAndProxyResult] = await Promise.allSettled([
          materializeNativeRuntimeSkills(
            input.options.runtimeContext ?? null,
            join(home, ".claude", "skills"),
          ),
          (async () => {
            const custody = await prepareOpenCodeOutputCustody({
              directory: join(home, ".paperclip-output-custody"),
              binDirectory: join(resolve(input.options.runtimeDirectory), "output-custody"),
              environment: sanitizedEnvironment(input.options.environment, {}),
              secrets: configuredSecretEnvironment(input.options.environment),
            });
            const proxy = providerRoute
              ? await startOpenCodeProviderProxy(
                providerRoute,
                providerModelId,
                providerEnvironment,
                input.onUpstreamServed,
                custody?.values ?? [],
                {
                  policy: input.options.responsePolicy,
                  onDiagnostic: (diagnostic) => input.options.onDiagnostic?.(JSON.stringify(diagnostic)),
                },
              )
              : null;
            cleanup.providerProxy = proxy;
            return { custody, proxy };
          })(),
        ]);
        if (skillsResult.status === "rejected") throw skillsResult.reason;
        if (custodyAndProxyResult.status === "rejected") throw custodyAndProxyResult.reason;
        return {
          home,
          custody: custodyAndProxyResult.value.custody,
          proxy: custodyAndProxyResult.value.proxy,
        };
      })(),
    ]);
    for (const result of prep) {
      if (result.status === "rejected") throw result.reason;
    }
    const port = (prep[0] as PromiseFulfilledResult<number>).value;
    const realCwd = (prep[4] as PromiseFulfilledResult<string>).value;
    bridge = (prep[5] as PromiseFulfilledResult<OpenCodeMcpBridge>).value;
    performanceDiagnostics = (
      prep[6] as PromiseFulfilledResult<Awaited<ReturnType<typeof startOpenCodePerformanceDiagnostics>> | null>
    ).value;
    const {
      home: activeHome,
      custody: outputCustody,
      proxy: startedProxy,
    } = (
      prep[7] as PromiseFulfilledResult<{
        home: string;
        custody: Awaited<ReturnType<typeof prepareOpenCodeOutputCustody>>;
        proxy: Awaited<ReturnType<typeof startOpenCodeProviderProxy>> | null;
      }>
    ).value;
    isolatedHome = activeHome;
    providerProxy = startedProxy;
    const activeBridge = bridge;

    sensitiveValues.push(
      ...[
        ...identityValues,
        ...Object.entries(taskEnvironment).flatMap(([key, value]) =>
          key !== CONFIGURED_ENVIRONMENT_KEYS && key !== SECRET_ENVIRONMENT_KEYS && value ? [value, JSON.stringify(value).slice(1, -1)] : []),
        password,
        authHeader,
        activeBridge.secret,
        providerEnvironment.OPENROUTER_API_KEY,
        providerEnvironment.PAPERCLIP_AI_PROVIDER_KEY,
        providerEnvironment.PAPERCLIP_AI_PROXY_TOKEN,
        providerEnvironment.PAPERCLIP_OPENROUTER_PROXY_TOKEN,
        providerRoute?.key,
        ...OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS.map(key => input.options.environment?.[key]),
        ...(providerProxy ? [providerProxy.token] : []),
        ...(performanceDiagnostics
          ? [
              performanceDiagnostics.environment.OTEL_EXPORTER_OTLP_HEADERS,
              performanceDiagnostics.environment.OTEL_EXPORTER_OTLP_HEADERS.replace("Authorization=Bearer ", ""),
            ]
          : []),
      ].filter((value): value is string => Boolean(value)),
    );
    input.trace?.addSensitiveValues(sensitiveValues);
    const instructionRoot =
      input.options.runtimeContext?.instructions.bundle.rootPath;
    const externalDirectories: Record<string, string> = { "*": "deny" };
    for (const root of new Set([input.cwd, realCwd])) {
      externalDirectories[root] = "allow";
      externalDirectories[`${root}/**`] = "allow";
    }
    if (instructionRoot) externalDirectories[`${instructionRoot}/**`] = "allow";

    const parsedContextWindow = Number(input.options.environment?.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW);
    const validContextWindow =
      Number.isInteger(parsedContextWindow) && parsedContextWindow >= 1024 && parsedContextWindow <= 100_000_000
        ? parsedContextWindow
        : undefined;
    const parsedOutputLimit = Number(input.options.environment?.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT);
    const validOutputLimit =
      validContextWindow !== undefined
      && Number.isInteger(parsedOutputLimit)
      && parsedOutputLimit >= 256
      && parsedOutputLimit <= validContextWindow
        ? parsedOutputLimit
        : 0;
    const modelLimit =
      validContextWindow !== undefined
        ? { context: validContextWindow, output: validOutputLimit }
        : modelProvider === "paperclip"
          ? { context: 128_000, output: 0 }
          : undefined;
    const modelCapabilities = resolveOpenCodeModelCapabilities(
      input.options.environment?.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES,
    );

    const config = {
      $schema: "https://opencode.ai/config.json",
      model: input.options.model,
      small_model: input.options.model,
      share: "disabled",
      autoupdate: false,
      snapshot: false,
      lsp: false,
      ...(performanceDiagnostics ? { experimental: { openTelemetry: true } } : {}),
      instructions: [],
      plugin: outputCustody?.config.plugin ?? [],
      ...(outputCustody ? { shell: outputCustody.config.shell } : {}),
      provider: {
        [modelProvider!]: {
          ...(modelProvider === "openrouter" ? { options: { headers: OPENROUTER_ATTRIBUTION_HEADERS } } : {}),
          ...(providerProxy ? {
            ...(providerRoute?.overrideOpenAiCompatible ? {
              npm: "@ai-sdk/openai-compatible",
              name: providerRoute.overrideOpenAiCompatible.name,
            } : {}),
            options: {
              ...(modelProvider === "openrouter" ? { headers: OPENROUTER_ATTRIBUTION_HEADERS } : {}),
              baseURL: providerProxy.baseURL,
              apiKey: providerProxy.token,
            },
          } : {}),
          models: {
            [providerModelId]: {
              name: providerModelId,
              ...modelCapabilities,
              ...(modelLimit ? { limit: modelLimit } : {}),
              ...(modelProvider === "openrouter"
                ? { variants: {
                    "paperclip-default": {},
                    "paperclip-no-reasoning": { reasoning: { enabled: false } },
                  } }
                : {}),
            },
          },
        },
      },
      tools: {
        question: true,
      },
      permission: {
        "*": input.options.permissionMode ?? "allow",
        question: "allow",
        "paperclip_*": "allow",
        "mcp__paperclip__*": "allow",
        external_directory: externalDirectories,
      },
      mcp: {
        paperclip: {
          type: "remote",
          url: activeBridge.url,
          enabled: true,
          oauth: false,
          headers: { Authorization: `Bearer ${activeBridge.secret}` },
          timeout: input.options.durableToolRequests ? 60 * 60 * 1_000 : 30_000,
        },
      },
    };
    await writeFile(
      join(configHome, "opencode", "opencode.json"),
      `${JSON.stringify(config, null, 2)}\n`,
      { mode: 0o600 },
    );
    const environment = sanitizedEnvironment(
      input.options.environment,
      {
        HOME: activeHome,
        XDG_CONFIG_HOME: configHome,
        XDG_DATA_HOME: dataHome,
        XDG_CACHE_HOME: cacheHome,
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
        OPENCODE_DISABLE_EMBEDDED_WEB_UI: "true",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "true",
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_SHARE: "true",
        OPENCODE_DISABLE_TERMINAL_TITLE: "true",
        OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "true",
        OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "true",
        ...(outputCustody ? {} : { OPENCODE_PURE: "1" }),
        ...outputCustody?.environment,
        OPENCODE_SERVER_USERNAME: username,
        OPENCODE_SERVER_PASSWORD: password,
        ...performanceDiagnostics?.environment,
        ...(providerProxy ? { NO_PROXY: [providerEnvironment.no_proxy ?? providerEnvironment.NO_PROXY, "127.0.0.1", "localhost"].filter(Boolean).join(",") } : {}),
      },
    );
    const prepareRuntimeEndedAt = Date.now();
    input.onStartupSpan?.({
      name: "opencode.prepare_runtime",
      startedAtMs: prepareRuntimeStartedAt,
      endedAtMs: prepareRuntimeEndedAt,
      outcome: "ok",
    });
    prepareRuntimeRecorded = true;
    spawnStartedAt = prepareRuntimeEndedAt;
    const isolateProcessGroup = input.options.isolateProcessGroup ?? true;
    const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe"];
    if (input.options.commandFd !== undefined) {
      while (stdio.length <= input.options.commandFd) stdio.push("ignore");
      stdio[input.options.commandFd] = input.options.commandFd;
    }
    input.options.commandLifecycle?.beforeSpawn();
    launchPrepared = true;
    child = spawn(
      input.options.command ?? resolvePinnedOpenCodeCommand(),
      ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
      {
        cwd: input.cwd,
        env: environment,
        stdio,
        detached: globalThis.process.platform !== "win32" && isolateProcessGroup,
      },
    );
    child.once("exit", releaseExecutable);
    if (child.pid !== undefined) {
      try {
        input.options.commandLifecycle?.afterSpawn();
      } catch (error) {
        child.kill("SIGKILL");
        throw error;
      }
    }
    const waitForNextProbe = createOpenCodeListeningWake(child);
    let diagnostics = "";
    child.stderr?.on("data", (chunk) => {
      const raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const redactedDiagnostic = redact(raw.toString("utf8"), sensitiveValues);
      diagnostics = `${diagnostics}${redactedDiagnostic}`.slice(-8_192);
      const frameId = input.trace?.frame({
        direction: "provider_stderr",
        raw,
        transport: "process_stderr",
        nativeMethod: "opencode serve stderr",
      });
      if (frameId) {
        input.trace?.interpretation({
          frameId,
          stage: "typescript_opencode_process_transport",
          ruleId: "opencode.stderr",
          disposition: "operator_only",
          reason:
            "OpenCode stderr is retained only in the restricted trace sidecar",
        });
      }
      input.options.onDiagnostic?.(redactedDiagnostic);
    });
    const providerChild = child;
    await new Promise<void>((resolve, reject) => {
      providerChild.once("spawn", resolve);
      providerChild.once("error", reject);
    });
    if (child.pid)
      await input.options.onSpawn?.({
        pid: child.pid,
        processGroupId:
          globalThis.process.platform === "win32" || !isolateProcessGroup
            ? null
            : child.pid,
        startedAt: new Date().toISOString(),
      });
    // Record the cgroup's OOM kill count before OpenCode can do any work, so a
    // later SIGKILL can be attributed to the kernel's memory limit or not.
    const memoryKillPaths = input.options.memoryKillProbe;
    const memoryKillProbe = child.pid && memoryKillPaths !== false
      && (memoryKillPaths !== undefined || globalThis.process.platform === "linux")
      ? startOpenCodeMemoryKillProbe(child.pid, memoryKillPaths)
      : null;
    // The probe samples memory while OpenCode runs and keeps the last sample.
    if (memoryKillProbe) child.once("exit", () => memoryKillProbe.stop());
    const baseUrl = `http://127.0.0.1:${port}`;
    const health = await waitForHealth(
      baseUrl,
      authHeader,
      input.options.fetch ?? globalThis.fetch,
      child,
      () => diagnostics,
      input.trace,
      waitForNextProbe,
    );
    const version = text(record(health).version);
    if (!/^\d+\.\d+\.\d+$/.test(version))
      throw new Error("OpenCode health response omitted a semantic version");
    const qualifiedComparison = compareVersion(
      version,
      QUALIFIED_OPENCODE_VERSION,
    );
    if (qualifiedComparison !== 0) {
      throw new Error(
        `OpenCode ${version} is not the question-conformance-qualified ${QUALIFIED_OPENCODE_VERSION}`,
      );
    }
    const spawnEndedAt = Date.now();
    input.onStartupSpan?.({
      name: "opencode.spawn_and_health",
      startedAtMs: spawnStartedAt,
      endedAtMs: spawnEndedAt,
      outcome: "ok",
    });
    spawnRecorded = true;
    return {
      baseUrl,
      authHeader,
      version,
      contextWindowTokens: modelLimit?.context ?? null,
      permissionMode: input.options.permissionMode ?? "allow",
      process: child,
      memoryKillProbe,
      providerTraffic: providerProxy?.traffic ?? null,
      bridge: activeBridge,
      trace: input.trace,
      sensitiveValues,
      performanceDiagnostics,
      close: async (closeInput = {}) => {
        await providerProxy?.close();
        await activeBridge.close().catch(() => {});
        if (providerChild.exitCode === null && providerChild.signalCode === null && providerChild.pid) {
          try {
            if (globalThis.process.platform === "win32" || !isolateProcessGroup)
              providerChild.kill("SIGTERM");
            else globalThis.process.kill(-providerChild.pid, "SIGTERM");
          } catch {
            providerChild.kill("SIGTERM");
          }
        }
        await waitForExit(providerChild, 2_000);
        if (providerChild.exitCode === null && providerChild.signalCode === null && providerChild.pid) {
          try {
            if (globalThis.process.platform === "win32" || !isolateProcessGroup)
              providerChild.kill("SIGKILL");
            else globalThis.process.kill(-providerChild.pid, "SIGKILL");
          } catch {
            providerChild.kill("SIGKILL");
          }
          await waitForExit(providerChild, 2_000);
        }
        await performanceDiagnostics?.close().catch(() => {});
        await rm(join(configHome, "opencode", "opencode.json"), {
          force: true,
        }).catch(() => undefined);
        await removeIsolatedHome(activeHome).catch(() => undefined);
        if (closeInput.finalizeTrace !== false) {
          await input.trace?.finish({ reason: closeInput.reason ?? null });
        }
      },
    };
  } catch (error) {
    if (!prepareRuntimeRecorded) {
      input.onStartupSpan?.({
        name: "opencode.prepare_runtime",
        startedAtMs: prepareRuntimeStartedAt,
        endedAtMs: Date.now(),
        outcome: "failed",
      });
    } else if (spawnStartedAt !== null && !spawnRecorded) {
      input.onStartupSpan?.({
        name: "opencode.spawn_and_health",
        startedAtMs: spawnStartedAt,
        endedAtMs: Date.now(),
        outcome: "failed",
      });
    }
    await (performanceDiagnostics ?? cleanup.performanceDiagnostics)?.close().catch(() => {});
    await (providerProxy ?? cleanup.providerProxy)?.close().catch(() => {});
    await (bridge ?? cleanup.bridge)?.close().catch(() => {});
    child?.kill("SIGKILL");
    if (child?.pid) await waitForExit(child, 2_000);
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) releaseExecutable();
    await rm(join(configHome, "opencode", "opencode.json"), {
      force: true,
    }).catch(() => undefined);
    const homeToRemove = isolatedHome ?? cleanup.isolatedHome;
    if (homeToRemove) await removeIsolatedHome(homeToRemove).catch(() => undefined);
    throw error;
  }
}

export function normalizeOpenCodeQuestionSet(
  nativeQuestions: Record<string, unknown>[],
  metadata: Record<string, unknown> = {},
): PaperclipQuestionSet {
  const questions = nativeQuestions.map(
    (question, index): PaperclipQuestion => {
      const options = (Array.isArray(question.options) ? question.options : [])
        .map(record)
        .slice(0, 128)
        .map((option, optionIndex) => ({
          id: text(option.id, `option-${optionIndex + 1}`).slice(0, 160),
          label: text(
            option.label,
            text(option.value, `Option ${optionIndex + 1}`),
          ).slice(0, 1_000),
          ...(text(option.description)
            ? { description: text(option.description).slice(0, 4_000) }
            : {}),
        }));
      const custom = question.custom ?? question.allowCustom ?? true;
      return {
        id: openCodeQuestionId(question, index),
        ...(text(question.header)
          ? { header: text(question.header).slice(0, 1_000) }
          : {}),
        prompt: text(
          question.question,
          text(question.prompt, `Question ${index + 1}`),
        ).slice(0, 4_000),
        ...(text(question.description)
          ? { helpText: text(question.description).slice(0, 4_000) }
          : {}),
        required: question.required === true,
        answerMode:
          options.length === 0
            ? "text"
            : question.multiple === true
              ? "multi_select"
              : "single_select",
        ...(options.length > 0 ? { options } : {}),
        ...(options.length > 0 && custom === true
          ? {
              customAnswer: {
                enabled: true,
                label: "Other",
                placeholder: "Enter another answer",
              },
            }
          : {}),
      };
    },
  );
  return parsePaperclipQuestionSet({
    schema: PAPERCLIP_QUESTION_SET_SCHEMA,
    title: text(metadata.title, "OpenCode needs your input").slice(0, 1_000),
    ...(text(metadata.description)
      ? { description: text(metadata.description).slice(0, 4_000) }
      : {}),
    submitLabel: text(metadata.submitLabel, "Submit answers").slice(0, 200),
    questions,
  });
}

function openCodeAnswers(
  pending: {
    request: HarnessRuntimeRequest;
    nativeQuestions: Record<string, unknown>[];
  },
  response: PaperclipQuestionResponse,
): string[][] {
  return pending.nativeQuestions.map((nativeQuestion, index) => {
    const questionId = openCodeQuestionId(nativeQuestion, index);
    const question = pending.request.input?.questions.find(
      (candidate) => candidate.id === questionId,
    );
    const answer = response.answers[questionId];
    if (!question || !answer) return [];
    const values = (answer.selectedOptionIds ?? [])
      .map(
        (optionId) =>
          question.options?.find((option) => option.id === optionId)?.label,
      )
      .filter((value): value is string => typeof value === "string");
    if (answer.text !== undefined) values.push(answer.text);
    if (answer.customText !== undefined) values.push(answer.customText);
    return values;
  });
}

function openCodeQuestionId(
  question: Record<string, unknown>,
  index: number,
): string {
  const nativeId = text(question.id).trim();
  if (nativeId) return nativeId.slice(0, 160);
  const header = text(question.header)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 160);
  return header || `question-${index + 1}`;
}

async function api(
  fetcher: typeof globalThis.fetch,
  runtime: OpenCodeRuntime,
  path: string,
  init: RequestInit = {},
  timeoutMs = 20_000,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeout])
    : timeout;
  const method = String(init.method ?? "GET").toUpperCase();
  const requestRaw =
    typeof init.body === "string"
      ? init.body
      : init.body instanceof Uint8Array
        ? init.body
        : "";
  const requestFrameId = runtime.trace?.frame({
    direction: "client_to_provider",
    raw: requestRaw,
    transport: "http_json",
    nativeMethod: `${method} ${path}`,
  });
  if (requestFrameId) {
    runtime.trace?.interpretation({
      frameId: requestFrameId,
      stage: "typescript_opencode_http_transport",
      ruleId: `opencode.http.${method}.${safeTraceRulePath(path)}`,
      disposition: "operator_only",
      reason: "Sent an exact HTTP request body to the OpenCode app server",
    });
  }
  let response: Response;
  try {
    response = await fetcher(`${runtime.baseUrl}${path}`, {
      ...init,
      signal,
      headers: {
        Authorization: runtime.authHeader,
        "Content-Type": "application/json",
        ...init.headers,
      },
    });
  } catch (error) {
    throw new Error(
      `OpenCode API ${path} request failed: ${redact(String(error), runtime.sensitiveValues)}`,
    );
  }
  const responseRaw = await response.text();
  const responseFrameId = runtime.trace?.frame({
    direction: "provider_to_client",
    raw: responseRaw,
    transport: "http_json",
    nativeMethod: `${method} ${path} ${response.status}`,
  });
  if (!response.ok) {
    if (responseFrameId) {
      runtime.trace?.interpretation({
        frameId: responseFrameId,
        stage: "typescript_opencode_http_parse",
        ruleId: `opencode.http.error.${response.status}`,
        disposition: "rejected",
        reason: `OpenCode API returned HTTP ${response.status}`,
      });
    }
    throw new Error(
      `OpenCode API ${path} returned HTTP ${response.status}: ${redact(responseRaw, runtime.sensitiveValues)}`,
    );
  }
  if (response.status === 204 || !responseRaw) {
    if (responseFrameId) {
      runtime.trace?.interpretation({
        frameId: responseFrameId,
        stage: "typescript_opencode_http_parse",
        ruleId: "opencode.http.empty_success",
        disposition: "operator_only",
        reason: "OpenCode API returned a successful empty response",
      });
    }
    return null;
  }
  try {
    const parsed = JSON.parse(responseRaw) as unknown;
    if (responseFrameId) {
      runtime.trace?.interpretation({
        frameId: responseFrameId,
        stage: "typescript_opencode_http_parse",
        ruleId: "opencode.http.json_success",
        disposition: "operator_only",
        fieldMappings: [
          {
            inputPath: "$raw",
            outputPath: "$response",
            action: "normalized",
            reason: "Decoded the exact OpenCode HTTP response body as JSON",
          },
        ],
        reason: "OpenCode HTTP response parsed as JSON",
      });
    }
    return parsed;
  } catch (error) {
    if (responseFrameId) {
      runtime.trace?.interpretation({
        frameId: responseFrameId,
        stage: "typescript_opencode_http_parse",
        ruleId: "opencode.http.invalid_json",
        disposition: "rejected",
        reason: `OpenCode response was not valid JSON: ${String(error).slice(0, 400)}`,
      });
    }
    throw error;
  }
}

const PAPERCLIP_MCP_SERVER = "paperclip";
const PAPERCLIP_MCP_RECONNECT_ATTEMPTS = 2;
const PAPERCLIP_TOOLS_UNAVAILABLE = "paperclip_tools_unavailable";

async function ensurePaperclipMcpConnected(
  fetcher: typeof globalThis.fetch,
  runtime: OpenCodeRuntime,
  onDiagnostic?: (message: string) => void,
): Promise<void> {
  const status = async () => {
    const entry = record(record(await api(fetcher, runtime, "/mcp"))[PAPERCLIP_MCP_SERVER]);
    return { status: text(entry.status, "missing"), error: text(entry.error) };
  };
  let current: { status: string; error: string };
  try {
    current = await status();
    for (let attempt = 1; current.status !== "connected" && attempt <= PAPERCLIP_MCP_RECONNECT_ATTEMPTS; attempt += 1) {
      onDiagnostic?.(redact(
        `OpenCode reported the Paperclip tools as ${current.status}${current.error ? ` (${current.error})` : ""}; reconnecting (attempt ${attempt}).`,
        runtime.sensitiveValues,
      ));
      await api(fetcher, runtime, `/mcp/${PAPERCLIP_MCP_SERVER}/connect`, { method: "POST" });
      current = await status();
    }
  } catch (error) {
    current = { status: "unreachable", error: error instanceof Error ? error.message : String(error) };
  }
  if (current.status !== "connected") {
    throw new Error(redact(
      `${PAPERCLIP_TOOLS_UNAVAILABLE}: OpenCode could not load the Paperclip tools (${current.status}${current.error ? `: ${current.error}` : ""})`,
      runtime.sensitiveValues,
    ));
  }
}

function retryableOpenCodeStartupError(error: unknown): boolean {
  const message = String(error);
  return (
    message.includes(PAPERCLIP_TOOLS_UNAVAILABLE) ||
    message.includes("request failed") ||
    message.includes("did not become healthy") ||
    message.includes("exited during startup") ||
    message.includes("provider_initialize_timeout") ||
    message.includes("provider_process_exited") ||
    message.includes("HTTP 408") ||
    message.includes("HTTP 425") ||
    message.includes("HTTP 429") ||
    /HTTP 5\d\d/.test(message)
  );
}

async function waitForHealth(
  baseUrl: string,
  authHeader: string,
  fetcher: typeof globalThis.fetch,
  process: Pick<ChildProcess, "exitCode" | "signalCode">,
  diagnostics: () => string,
  trace: ProviderTraceFileSink | null,
  waitForNextProbe?: OpenCodeListeningWake,
): Promise<unknown> {
  const startedAt = Date.now();
  const deadline = startedAt + 10_000;
  while (Date.now() < deadline) {
    if (process.exitCode !== null || process.signalCode !== null) {
      const detail = redact(diagnostics());
      throw new Error(
        `provider_process_exited: provider=opencode stage=health exitCode=${process.exitCode ?? "null"} signal=${process.signalCode ?? "null"}${detail ? ` stderrTail=${detail}` : ""}`,
      );
    }
    const sawBannerBeforeProbe = waitForNextProbe?.hasListeningBanner() ?? true;
    const probeSignal =
      !sawBannerBeforeProbe && waitForNextProbe
        ? AbortSignal.any([
            AbortSignal.timeout(1_000),
            waitForNextProbe.preBannerSignal,
          ])
        : AbortSignal.timeout(1_000);
    try {
      const requestFrameId = trace?.frame({
        direction: "client_to_provider",
        raw: "",
        transport: "http_json",
        nativeMethod: "GET /global/health",
      });
      if (requestFrameId) {
        trace?.interpretation({
          frameId: requestFrameId,
          stage: "typescript_opencode_http_transport",
          ruleId: "opencode.http.GET_global_health",
          disposition: "operator_only",
          reason: "Probed the local OpenCode app-server health endpoint",
        });
      }
      const response = await fetcher(`${baseUrl}/global/health`, {
        headers: { Authorization: authHeader },
        signal: probeSignal,
      });
      const raw = await response.text();
      const responseFrameId = trace?.frame({
        direction: "provider_to_client",
        raw,
        transport: "http_json",
        nativeMethod: `GET /global/health ${response.status}`,
      });
      if (response.ok) {
        const parsed = JSON.parse(raw) as unknown;
        if (responseFrameId) {
          trace?.interpretation({
            frameId: responseFrameId,
            stage: "typescript_opencode_http_parse",
            ruleId: "opencode.http.health_success",
            disposition: "operator_only",
            reason: "OpenCode health response parsed successfully",
          });
        }
        return parsed;
      }
    } catch {
      if (
        process.exitCode !== null ||
        process.signalCode !== null ||
        (!sawBannerBeforeProbe && waitForNextProbe?.hasListeningBanner())
      ) {
        continue;
      }
    }
    const elapsed = Date.now() - startedAt;
    const delayMs =
      waitForNextProbe && !waitForNextProbe.hasListeningBanner()
        ? elapsed < 50
          ? 15
          : 50
        : elapsed < 500
          ? 10
          : elapsed < 2_000
            ? 25
            : 50;
    if (waitForNextProbe) {
      await waitForNextProbe(delayMs);
    } else {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  const detail = redact(diagnostics());
  throw new Error(
    `provider_initialize_timeout: provider=opencode stage=health${detail ? ` stderrTail=${detail}` : ""}`,
  );
}

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Unable to reserve OpenCode port");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function* parseSse(
  stream: ReadableStream<Uint8Array>,
): AsyncIterable<unknown> {
  for await (const frame of parseOpenCodeSseFrames(stream)) {
    if (frame.compaction?.omitted) continue;
    const event = JSON.parse(frame.data) as unknown;
    if (frame.compaction) annotateOmittedProviderText(event, frame.compaction);
    yield event;
  }
}

function sanitizedEnvironment(
  source: NodeJS.ProcessEnv | undefined,
  overrides: Record<string, string>,
): NodeJS.ProcessEnv {
  const allowed = [
    "PAPERCLIP_RUNTIME_NOTIFICATION_CONTEXT", "PAPERCLIP_RUNTIME_NOTIFICATION_HELPER",
    "PAPERCLIP_AGENT_KEY_ID", "PAPERCLIP_AGENT_PUBLIC_KEY", "PAPERCLIP_AGENT_PRIVATE_KEY",
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ];
  const result: NodeJS.ProcessEnv = {};
  const candidate = source ?? process.env;
  for (const key of allowed)
    if (candidate[key] !== undefined) result[key] = candidate[key];
  return { ...result, ...configuredOpenCodeEnvironment(source), ...githubCredentialEnvironment(source ?? {}), ...overrides };
}

function sanitizedEnvironmentKeys(): string[] {
  return [
    "PAPERCLIP_RUNTIME_NOTIFICATION_CONTEXT", "PAPERCLIP_RUNTIME_NOTIFICATION_HELPER",
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ];
}

export const OPENCODE_ISOLATED_HOMES_DIRECTORY = "homes";

/** The newest-turn history page runnerd reads to settle an ambiguous turn start. */
export function openCodeSessionNewestTurnPage(session: HarnessSession) {
  if (!(session instanceof OpenCodeHarnessSession)) throw new Error("OpenCode turn history is unavailable");
  return session.newestTurnPage();
}

export function opencodeRuntimeSessionDirectoryName(
  normalizedSessionId: string,
): string {
  const safe = normalizedSessionId
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 120);
  if (!safe || safe === "." || safe === "..")
    throw new Error("Invalid normalized OpenCode session id");
  return safe;
}

async function prepareOpenCodeHarnessState(
  harnessStateDirectory: string,
  normalizedSessionId: string,
  cwd: string,
): Promise<{ root: string; dataHome: string }> {
  const directory = await resolveHarnessStateDirectory(harnessStateDirectory);
  const workspace = await realpath(cwd);
  if (directory === workspace || isInside(directory, workspace) || isInside(workspace, directory)) {
    throw new Error("Harness state directory must not overlap the OpenCode workspace");
  }
  const { root } = await prepareHarnessStateSessionRoot(
    directory,
    "opencode",
    harnessStateSessionDirectoryName(normalizedSessionId),
  );
  return { root, dataHome: await ensurePrivateDirectory(join(root, "data"), root, "Harness state") };
}

function sessionRoot(
  runtimeDirectory: string,
  normalizedSessionId: string,
): string {
  return join(
    resolve(runtimeDirectory),
    opencodeRuntimeSessionDirectoryName(normalizedSessionId),
  );
}

async function removeIsolatedHome(home: string): Promise<void> {
  const skillsParent = await lstat(join(home, ".claude")).catch(() => null);
  if (skillsParent?.isDirectory()) {
    await releaseMaterializedNativeRuntimeSkills(
      join(home, ".claude", "skills"),
    ).catch(() => undefined);
  }
  await rm(home, { recursive: true, force: true });
}

async function removeLegacyIsolatedHomes(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("home-")) continue;
    await removeIsolatedHome(join(root, entry.name)).catch(() => undefined);
  }
}

function validateWorkspace(value: string): string {
  const cwd = resolve(value);
  if (!value.trim() || cwd === dirname(cwd))
    throw new Error("OpenCode working directory must not be a filesystem root");
  return cwd;
}

function validModel(value: string): boolean {
  const slash = value.indexOf("/");
  return slash > 0 && slash < value.length - 1;
}

function compareVersion(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
}

function bounded(value: unknown): Record<string, unknown> {
  const serialized = JSON.stringify(value);
  if (!serialized || serialized.length > 64 * 1024)
    return { omitted: true, reason: "payload_limit" };
  const parsed = JSON.parse(serialized) as unknown;
  return isRecord(parsed) ? parsed : { value: parsed };
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}
function hasPositiveNumber(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value) && value > 0;
  if (Array.isArray(value)) return value.some(hasPositiveNumber);
  if (isRecord(value)) return Object.values(value).some(hasPositiveNumber);
  return false;
}
function safeTraceRulePath(value: string): string {
  return value
    .replace(/\/[A-Za-z0-9_-]{12,}/g, "/:id")
    .replace(/[^A-Za-z0-9_.:/-]/g, "_")
    .replaceAll("/", "_")
    .slice(0, 120);
}
function redact(
  value: string,
  sensitiveValues: readonly (string | undefined)[] = [],
): string {
  let redacted = value;
  for (const sensitive of sensitiveValues) {
    if (sensitive && sensitive.length >= 4)
      redacted = redacted.split(sensitive).join("[REDACTED]");
  }
  return redacted
    .replace(
      /([A-Z0-9_]*API_KEY|authorization|password|token|secret)\s*[:=]\s*[^\s,}\]]+/gi,
      "$1=[REDACTED]",
    )
    .slice(0, 8_192);
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

async function waitForExit(
  process: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  if (process.exitCode !== null || process.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
    process.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Closed vocabulary for a lost OpenCode event stream. Never provider text. */
export interface OpenCodeEventStreamFailure extends Partial<OpenCodeMemoryKillEvidence>, Partial<OpenCodeProviderTrafficEvidence> {
  kind: "server_exited" | "connection_failed" | "http_error" | "stream_closed" | "stream_error";
  exitCode?: number;
  signal?: string;
  connectionError?: string;
  httpStatus?: number;
}

const OPENCODE_CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function connectionErrorCode(error: unknown): string | undefined {
  // undici reports `TypeError: fetch failed` and keeps the socket error in `cause`.
  for (let current = error, depth = 0; current && depth < 4; current = record(current).cause, depth += 1) {
    const code = record(current).code;
    if (typeof code === "string") return OPENCODE_CONNECTION_ERROR_CODES.has(code) ? code : "unrecognized";
  }
  return undefined;
}

async function openCodeEventStreamFailure(
  error: unknown,
  process: ChildProcess,
  memoryKillProbe: OpenCodeMemoryKillProbe | null = null,
  providerTraffic: OpenCodeProviderTrafficMeter | null = null,
): Promise<OpenCodeEventStreamFailure> {
  const connectionError = connectionErrorCode(error);
  // A refused or reset connection usually means `opencode serve` has died.
  // Give its exit a moment to be observed so the cause is the exit itself.
  if (connectionError) await waitForExit(process, 1_000);
  if (process.exitCode !== null || process.signalCode !== null) {
    return {
      kind: "server_exited",
      ...(process.exitCode !== null ? { exitCode: process.exitCode } : {}),
      ...(process.signalCode !== null && process.signalCode in osConstants.signals ? { signal: process.signalCode } : {}),
      ...(connectionError ? { connectionError } : {}),
      // Only a signal death can be a kernel OOM kill; say whether it was one.
      ...(process.signalCode !== null ? memoryKillProbe?.evidence() ?? {} : {}),
      // Model traffic through Runner's proxy, to tell a huge response or a request loop from OpenCode-side growth.
      ...(process.signalCode !== null ? providerTraffic?.evidence() ?? {} : {}),
    };
  }
  const httpStatus = record(error).httpStatus;
  if (typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599)
    return { kind: "http_error", httpStatus };
  if (connectionError) return { kind: "connection_failed", connectionError };
  if (record(error).streamClosed === true) return { kind: "stream_closed" };
  return { kind: "stream_error" };
}

type OpenCodeListeningWake = ((delayMs: number) => Promise<void>) & {
  hasListeningBanner(): boolean;
  preBannerSignal: AbortSignal;
};

function createOpenCodeListeningWake(child: {
  stdout: NodeJS.ReadableStream | null;
  once(event: "exit", listener: () => void): unknown;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}): OpenCodeListeningWake {
  let listeningSignaled = false;
  let listeningWakePending = false;
  let wakeHealthWaiter: (() => void) | null = null;
  const preBannerAbort = new AbortController();
  const abortPreBanner = () => {
    if (!preBannerAbort.signal.aborted) {
      preBannerAbort.abort();
    }
  };
  if (child.exitCode !== null || child.signalCode !== null) {
    abortPreBanner();
  }
  const signalHealthWaiter = () => {
    const wake = wakeHealthWaiter;
    wakeHealthWaiter = null;
    if (wake) {
      wake();
    } else {
      listeningWakePending = true;
    }
  };
  let stdoutTail = "";
  child.stdout?.on("data", (chunk) => {
    if (listeningSignaled) return;
    stdoutTail = `${stdoutTail}${Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)}`.slice(-512);
    if (stdoutTail.includes("opencode server listening on")) {
      listeningSignaled = true;
      stdoutTail = "";
      abortPreBanner();
      signalHealthWaiter();
    }
  });
  child.once("exit", () => {
    abortPreBanner();
    signalHealthWaiter();
  });
  const wait = (delayMs: number) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    if (listeningWakePending) {
      listeningWakePending = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolveDelay) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (wakeHealthWaiter === finish) wakeHealthWaiter = null;
        resolveDelay();
      };
      const timer = setTimeout(finish, delayMs);
      wakeHealthWaiter = finish;
    });
  };
  return Object.assign(wait, {
    hasListeningBanner: () => listeningSignaled,
    preBannerSignal: preBannerAbort.signal,
  });
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function isOpenCodeCompactionSummaryMessage(
  info: Record<string, unknown>,
): boolean {
  return (
    info.summary === true ||
    text(info.mode).trim().toLowerCase() === "compaction" ||
    text(info.agent).trim().toLowerCase() === "compaction"
  );
}

export const openCodeServerDriverInternals = {
  parseSse,
  openCodeEventStreamFailure,
  startOpenCodeProviderProxy,
  createOpenCodeListeningWake,
  waitForHealth,
};

class AsyncQueue<T> implements AsyncIterable<T> {
  #items: T[] = [];
  #waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
  }> = [];
  #closed = false;
  #error: unknown = null;
  push(item: T): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve({ done: false, value: item });
    else this.#items.push(item);
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0))
      waiter.resolve({ done: true, value: undefined });
  }
  fail(error: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#error = error;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item !== undefined)
          return Promise.resolve({ done: false, value: item });
        if (this.#error !== null) return Promise.reject(this.#error);
        if (this.#closed)
          return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve, reject) =>
          this.#waiters.push({ resolve, reject }),
        );
      },
    };
  }
}
