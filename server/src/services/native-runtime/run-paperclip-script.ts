import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { HttpError, forbidden, unprocessable } from "../../errors.js";
import { sanitizePostgresJsonbValue } from "../../utils/jsonb-unicode.js";
import { RUNNER_TOOL_RESULT_MAX_BYTES } from "./runner-tool-results.js";
import {
  CHILD_BOOTSTRAP_SOURCE,
  SCRIPT_CHILD_HEAP_MIB,
  SCRIPT_MAX_LOG_BYTES,
} from "./run-paperclip-script-child.js";
import {
  SCRIPT_WORKER_IDLE_TTL_MS,
  SCRIPT_WORKER_MAX_EXECUTIONS,
  SCRIPT_WORKER_POOL_MAX_IDLE,
  getPaperclipScriptWorkerPoolStats,
  isScriptChildAlive,
  killScriptWorkerChild,
  recordScriptWorkerPoolMiss,
  recordScriptWorkerSpawn,
  releasePaperclipScriptWorker,
  returnIdleScriptWorker,
  shutdownPaperclipScriptWorkers,
  takeIdleScriptWorker,
  type PooledScriptWorker,
} from "./run-paperclip-script-worker-pool.js";

export {
  SCRIPT_CHILD_HEAP_MIB,
  SCRIPT_MAX_LOG_BYTES,
  SCRIPT_WORKER_IDLE_TTL_MS,
  SCRIPT_WORKER_MAX_EXECUTIONS,
  SCRIPT_WORKER_POOL_MAX_IDLE,
  getPaperclipScriptWorkerPoolStats,
  releasePaperclipScriptWorker,
  shutdownPaperclipScriptWorkers,
};
export const RUN_PAPERCLIP_SCRIPT = "run_paperclip_script";
export const SCRIPT_MAX_TOOL_CALLS = 50;
export const SCRIPT_MAX_CONCURRENT_TOOL_CALLS = 8;
export const SCRIPT_DEFAULT_TIMEOUT_MS = 30_000;
export const SCRIPT_MIN_TIMEOUT_MS = 100;
export const SCRIPT_MAX_TIMEOUT_MS = 60_000;
const SCRIPT_MAX_STDOUT_LINE_BYTES = 2 * 1024 * 1024;
const SCRIPT_MAX_STDERR_BYTES = 16 * 1024;
const SCRIPT_MAX_CHILD_RSS_BYTES = 256 * 1024 * 1024;
const SCRIPT_RSS_POLL_INTERVAL_MS = 100;
const SCRIPT_STOP_POLL_INTERVAL_MS = 500;
const BWRAP_PATH = "/usr/bin/bwrap";
const BWRAP_PROBE_TIMEOUT_MS = 2_000;

export const SCRIPT_DENIED_TOOLS: ReadonlySet<string> = new Set([
  "run_paperclip_script",
  "paperclip_finish",
  "paperclip_block",
  "finish_task",
  "block_task",
]);

const SCRIPT_TOOL_NAME = /^[A-Za-z0-9_.-]{1,256}$/;

export function scriptDefinitionWithTools(tools: readonly Record<string, unknown>[], includeNames = true) {
  const names = tools.map(tool => String(tool.name))
    .filter(name => SCRIPT_TOOL_NAME.test(name) && !isScriptDeniedTool(name));
  return {
    ...RUN_PAPERCLIP_SCRIPT_DEFINITION,
    description: RUN_PAPERCLIP_SCRIPT_DEFINITION.description
      + (names.includes("call_api")
        ? " For JSON GETs use `const { data, pagination } = await paperclip.getApiJson({operationId, pathParams, query})`. It reads one complete response from a stable snapshot. For company task lists (GET /api/companies/{companyId}/issues), use `query: { sortField: \"created\" }` for creation time. Allowed sortField values are updated, created, and id. Each of `ids` and `parentIds` takes 1–100 comma-separated UUIDs with view=index or view=rows without attention. Resolve display keys first with `GET /api/issues/{id}` (key in pathParams.id, view=core). Check the company and use `data.id` for each key. Follow pagination.hasMore for further list pages. Never parse a partial responseText window. Use Promise.allSettled to keep successes and retry only incomplete reads in smaller batches within tool limits."
        : "")
      + (includeNames ? ` Script tools at launch: ${names.join(", ")}.` : ""),
  };
}

export const runPaperclipScriptSchema = z
  .object({
    code: z.string().min(1).max(65_536),
    args: z.record(z.string(), z.unknown()).optional(),
    readOnly: z.boolean().optional(),
    timeoutMs: z
      .number()
      .int()
      .min(SCRIPT_MIN_TIMEOUT_MS)
      .max(SCRIPT_MAX_TIMEOUT_MS)
      .default(SCRIPT_DEFAULT_TIMEOUT_MS),
    idempotencyKey: z.string().trim().min(1).max(240).optional(),
  })
  .strict();

export type RunPaperclipScriptInput = z.infer<typeof runPaperclipScriptSchema>;

const assignedSearchHint = "If advertised, use paperclip.paperclip_search_assigned_tools in the script or call paperclip_search_assigned_tools outside the script.";
const assignedToolHints = new Map([
  ["search_assigned_tools", assignedSearchHint],
  ["call_assigned_tool", "For read-only actions, use paperclip.paperclip_call_assigned_tool if advertised."],
]);

export function scriptReadOnlyDenial(tool: string): string {
  const hint = assignedToolHints.get(tool);
  const message = `paperclip_runner_script_readonly_denied: Tool "${tool}" is not permitted in read-only mode.`;
  return hint ? `${message} ${hint}` : message;
}

export const RUN_PAPERCLIP_SCRIPT_DEFINITION = {
  name: RUN_PAPERCLIP_SCRIPT,
  description:
    "Execute an async JavaScript function body in an isolated JavaScript sandbox with `paperclip`, `args`, and `console` in scope to orchestrate multiple Paperclip or assigned app tools in one turn without inflating context. "
    + "Buffer, atob and TextDecoder are unavailable. For MCP files, read file.data.content.find(item => item.type === 'resource')?.resource?.text directly. "
    + "For a base64 blob use paperclip.decodeBase64Utf8(resource.blob) (synchronous, standard padded base64, spaces, tabs and line breaks allowed, 2 MiB input limit, throws TypeError for invalid base64 or UTF-8). "
    + 'If supplied, `args` must be a JSON object. Wrap lists in a named field, for example `{"args":{"ids":["a","b"]},"code":"return args.ids"}`. '
    + "If unsure, first run `return paperclip.tools()` to check current names and read-only flags. Use `await paperclip.<toolName>(input)` / `await paperclip.call(toolName, input)` to invoke them. "
    + "Set `readOnly: true` for read-only aggregation (automatically enforced outside standard mode); pass `idempotencyKey` for write scripts so retries replay safely. "
    + "Approval-gated (`ask_first`) inner tools post a human approval card and reject with `approval_required`; use `Promise.allSettled(...)` when queuing multiple independent approval-gated calls in one script so every card is posted. "
    + `Read-only scripts cannot call search_assigned_tools. ${assignedSearchHint} Use search.tools for the results. `
    + "Inner calls return tool values directly. App results can have structured data or string content. Check tool errors first. "
    + "For read_tool_result join all data chunks in order through responseText.nextOffsetBytes === null before decoding. "
    + 'For expected JSON only, use `function decodeJson(value, field) { if (value == null || (typeof value === "string" && !value.trim())) throw Error("Missing " + field); if (typeof value !== "string") return value; try { return JSON.parse(value); } catch { throw Error("Invalid JSON in " + field); } }` as in `decodeJson(files?.content, "files.content")`. '
    + "Return a compact JSON-serializable summary.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      code: {
        type: "string",
        minLength: 1,
        maxLength: 65_536,
        description:
          'Async JavaScript function body executed with `paperclip`, `args`, and `console` in scope (e.g. `const res = await paperclip.search_tasks({ status: "todo" }); return res.tasks.length;`).',
      },
      args: {
        type: "object",
        additionalProperties: true,
        description: "Optional JSON object passed into the script as `args`.",
      },
      readOnly: {
        type: "boolean",
        description:
          "When true (or automatically when workMode is not standard), only read-only inner tools may be called.",
      },
      timeoutMs: {
        type: "integer",
        minimum: SCRIPT_MIN_TIMEOUT_MS,
        maximum: SCRIPT_MAX_TIMEOUT_MS,
        default: SCRIPT_DEFAULT_TIMEOUT_MS,
        description: "Wall-clock execution timeout in milliseconds (100 to 60000, default 30000).",
      },
      idempotencyKey: {
        type: "string",
        minLength: 1,
        maxLength: 240,
        description: "Optional caller retry key for write scripts.",
      },
    },
    required: ["code"],
  },
};

export interface ScriptAvailableTool {
  name: string;
  description: string;
  readOnly: boolean;
}

export interface ScriptExecutionStats {
  toolCalls: number;
  durationMs: number;
}

export interface ScriptExecutionEnvelope {
  result: unknown;
  logs: string[];
  logsTruncated: boolean;
  stats: ScriptExecutionStats;
}

export interface ExecutePaperclipScriptInput {
  dispatchToolCall: (input: {
    tool: string;
    arguments: Record<string, unknown>;
    stepSeq: number;
    signal: AbortSignal;
  }) => Promise<unknown>;
  checkNotStopped?: () => Promise<void>;
  signal?: AbortSignal;
  stopPollIntervalMs?: number;
  /**
   * Optional run-scoped key (e.g. `${companyId}:${runId}`) enabling warm child
   * worker reuse strictly within the same run. When omitted, each execution
   * spawns an ephemeral single-use child process.
   */
  scopeKey?: string;
  /** Optional override for idle worker TTL in milliseconds (defaults to SCRIPT_WORKER_IDLE_TTL_MS). */
  workerIdleTtlMs?: number;
  /** Optional override for max sequential scripts per warm worker (defaults to SCRIPT_WORKER_MAX_EXECUTIONS). */
  workerMaxExecutions?: number;
  tools: readonly ScriptAvailableTool[];
  input: RunPaperclipScriptInput;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Canonical digest of a validated script invocation for replay/idempotency matching. */
export function scriptInputDigest(input: RunPaperclipScriptInput): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        code: input.code,
        args: input.args ?? null,
        readOnly: Boolean(input.readOnly),
        timeoutMs: input.timeoutMs,
        idempotencyKey: input.idempotencyKey?.trim() || null,
      }),
    )
    .digest("hex");
}

/** Check whether an inner tool name is prohibited inside `run_paperclip_script`. */
export function isScriptDeniedTool(tool: string): boolean {
  const trimmed = tool.trim();
  if (SCRIPT_DENIED_TOOLS.has(trimmed)) return true;
  for (const prefix of ["paperclip__", "paperclip_", "paperclip."]) {
    if (trimmed.startsWith(prefix) && SCRIPT_DENIED_TOOLS.has(trimmed.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

function timingSafeEqualString(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolve a script tool receipt entry, following compact `resultRef` alias pointers. */
export function resolveScriptReceiptEntry(
  receipts: Record<string, unknown>,
  key: string,
): Record<string, unknown> | null {
  const raw = receipts[key];
  if (!isPlainObject(raw) || Object.keys(raw).length === 0) return null;
  if (typeof raw.resultRef === "string") {
    const target = receipts[raw.resultRef];
    if (isPlainObject(target) && Object.keys(target).length > 0) return target;
  }
  return raw;
}

/** Parse one stdout JSON IPC frame only when it carries the exact per-invocation token. */
export function parseAuthenticatedScriptFrame(
  line: string,
  expectedToken: string,
): Record<string, unknown> | null {
  if (!line) return null;
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    return null;
  }
  if (
    !isPlainObject(frame) ||
    typeof frame.token !== "string" ||
    !timingSafeEqualString(frame.token, expectedToken)
  ) {
    return null;
  }
  return frame;
}

function extractScriptErrorInfo(error: unknown): { code: string; message: string; status?: number } {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = rawMessage.slice(0, 4_000) || "Inner tool call failed";
  const status = error instanceof HttpError ? error.status : undefined;
  const detailsCode =
    error instanceof HttpError && isPlainObject(error.details) && typeof error.details.code === "string"
      ? error.details.code
      : undefined;
  const prefixMatch = /^([a-z][a-z0-9_]{1,95})(?::|$)/.exec(message);
  const explicitCode =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  const code =
    explicitCode ||
    detailsCode ||
    prefixMatch?.[1] ||
    (status !== undefined ? `http_${status}` : "paperclip_runner_script_inner_tool_failed");
  return { code, message, ...(status !== undefined ? { status } : {}) };
}

function createScriptFailureError(info: {
  code?: unknown;
  message?: unknown;
  name?: unknown;
  status?: unknown;
}): Error {
  const explicitCode = typeof info.code === "string" && info.code.length > 0 ? info.code : undefined;
  const rawMessage =
    typeof info.message === "string" && info.message.length > 0
      ? info.message.slice(0, 4_000)
      : "Script execution failed";
  const prefixMatch = /^([a-z][a-z0-9_]{1,95}):/.exec(rawMessage);
  const code = explicitCode ?? (prefixMatch?.[1]?.startsWith("paperclip_runner_") ? prefixMatch[1] : undefined);
  const name = typeof info.name === "string" && info.name.length > 0 ? info.name : undefined;
  const message =
    code && !rawMessage.startsWith(code)
      ? `${code}: ${rawMessage}`
      : !code && name && !rawMessage.startsWith(name)
        ? `${name}: ${rawMessage}`
        : rawMessage;
  const status = typeof info.status === "number" ? info.status : undefined;
  if (status !== undefined && status !== 400 && status !== 422) {
    const err = new HttpError(status, message, code ? { code } : undefined);
    if (code) (err as Error & { code?: string }).code = code;
    return err;
  }
  const err = unprocessable(message, code ? { code } : undefined);
  if (code) (err as Error & { code?: string }).code = code;
  return err;
}

function linuxBwrapArgs(): string[] | null {
  if (process.platform !== "linux" || !existsSync(BWRAP_PATH)) return null;
  const args = ["--die-with-parent", "--unshare-all", "--cap-drop", "ALL"];
  for (const dir of ["/usr", "/bin", "/lib", "/lib64"]) {
    if (existsSync(dir)) args.push("--ro-bind", dir, dir);
  }
  const execPath = realpathSync(process.execPath);
  const execDir = dirname(execPath);
  if (!execDir.startsWith("/usr/") && !execDir.startsWith("/bin/") && execDir !== "/usr" && execDir !== "/bin") {
    args.push("--ro-bind", execDir, execDir);
    const libDir = join(dirname(execDir), "lib");
    if (dirname(execDir) !== "/" && existsSync(libDir)) {
      args.push("--ro-bind", libDir, libDir);
    }
  }
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--chdir", "/tmp");
  return args;
}

let cachedBwrapProbe: Promise<string[] | null> | null = null;

async function resolveUsableBwrapArgs(): Promise<string[] | null> {
  if (cachedBwrapProbe) return cachedBwrapProbe;
  cachedBwrapProbe = (async () => {
    const prefix = linuxBwrapArgs();
    if (!prefix) return null;
    return await new Promise<string[] | null>((resolve) => {
      const child = spawn(
        BWRAP_PATH,
        [
          ...prefix,
          "--",
          process.execPath,
          "--permission",
          "--disallow-code-generation-from-strings",
          "-e",
          "process.exit(0)",
        ],
        {
          cwd: os.tmpdir(),
          env: {},
          stdio: "ignore",
        },
      );
      let settled = false;
      const done = (result: string[] | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        done(null);
      }, BWRAP_PROBE_TIMEOUT_MS);
      timer.unref?.();
      child.once("error", () => done(null));
      child.once("close", (code) => done(code === 0 ? prefix : null));
    });
  })();
  return cachedBwrapProbe;
}

/** Build the hardened Node child spawn command, args, and empty environment. */
export async function buildScriptChildLaunchSpec(): Promise<{
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}> {
  const nodeArgs = [
    `--max-old-space-size=${SCRIPT_CHILD_HEAP_MIB}`,
    "--permission",
    "--disallow-code-generation-from-strings",
    "-e",
    CHILD_BOOTSTRAP_SOURCE,
  ];
  const bwrapPrefix = await resolveUsableBwrapArgs();
  if (bwrapPrefix) {
    return {
      command: BWRAP_PATH,
      args: [...bwrapPrefix, "--", process.execPath, ...nodeArgs],
      cwd: os.tmpdir(),
      env: {},
    };
  }
  return {
    command: process.execPath,
    args: nodeArgs,
    cwd: os.tmpdir(),
    env: {},
  };
}

class ConcurrencySemaphore {
  #active = 0;
  readonly #waiters: Array<() => void> = [];

  constructor(readonly limit: number) {}

  tryAcquire(): (() => void) | null {
    if (this.#active < this.limit) {
      this.#active += 1;
      return () => this.#release();
    }
    return null;
  }

  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    const immediate = this.tryAcquire();
    if (immediate) return immediate;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.#waiters.indexOf(wake);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      };
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(wake);
    });
    signal.throwIfAborted();
    this.#active += 1;
    return () => this.#release();
  }

  #release() {
    this.#active = Math.max(0, this.#active - 1);
    const next = this.#waiters.shift();
    if (next) next();
  }
}

function capLogs(rawLogs: unknown, rawTruncated: unknown): { logs: string[]; logsTruncated: boolean } {
  const logs: string[] = [];
  let bytes = 0;
  let logsTruncated = Boolean(rawTruncated);
  if (!Array.isArray(rawLogs)) return { logs, logsTruncated };
  for (const item of rawLogs) {
    if (typeof item !== "string") continue;
    const itemBytes = Buffer.byteLength(item, "utf8");
    if (bytes + itemBytes > SCRIPT_MAX_LOG_BYTES) {
      logsTruncated = true;
      break;
    }
    logs.push(item);
    bytes += itemBytes;
  }
  return { logs, logsTruncated };
}

async function readProcVmRssBytes(pid: number): Promise<number> {
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    let total = match ? Number(match[1]) * 1024 : 0;
    const childrenRaw = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => "");
    for (const token of childrenRaw.trim().split(/\s+/)) {
      const childPid = Number(token);
      if (Number.isInteger(childPid) && childPid > 0 && childPid !== pid) {
        const childStatus = await readFile(`/proc/${childPid}/status`, "utf8").catch(() => "");
        const childMatch = /^VmRSS:\s+(\d+)\s+kB$/m.exec(childStatus);
        if (childMatch) total += Number(childMatch[1]) * 1024;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Execute a script in an isolated Node process locked with `env: {}`,
 * `--permission` (no `--allow-*`), `--disallow-code-generation-from-strings`,
 * optional Linux `bwrap`, a fresh locked `node:vm` realm per script, and
 * per-invocation token-authenticated stdio RPC. When `scopeKey` is supplied,
 * healthy workers may be reused strictly within that same run scope.
 */
export async function executePaperclipScript(
  context: ExecutePaperclipScriptInput,
): Promise<ScriptExecutionEnvelope> {
  if (context.signal?.aborted) {
    throw forbidden("paperclip_runner_script_run_stopped: Run closed or cancelled.");
  }
  const startedAt = Date.now();
  const scopeKey =
    typeof context.scopeKey === "string" && context.scopeKey.trim().length > 0
      ? context.scopeKey.trim()
      : null;
  const rawMaxExecutions = context.workerMaxExecutions;
  const maxExecutions =
    typeof rawMaxExecutions === "number" && Number.isFinite(rawMaxExecutions)
      ? Math.max(1, Math.trunc(rawMaxExecutions))
      : SCRIPT_WORKER_MAX_EXECUTIONS;
  const rawIdleTtlMs = context.workerIdleTtlMs;
  const idleTtlMs =
    typeof rawIdleTtlMs === "number" && Number.isFinite(rawIdleTtlMs)
      ? Math.max(50, Math.trunc(rawIdleTtlMs))
      : SCRIPT_WORKER_IDLE_TTL_MS;
  const frameToken = randomBytes(24).toString("hex");
  const semaphore = new ConcurrencySemaphore(SCRIPT_MAX_CONCURRENT_TOOL_CALLS);
  const queueAbortController = new AbortController();
  const abortController = new AbortController();

  let worker: PooledScriptWorker | null = scopeKey ? takeIdleScriptWorker(scopeKey) : null;
  if (!worker) {
    const launch = await buildScriptChildLaunchSpec();
    if (context.signal?.aborted) {
      throw forbidden("paperclip_runner_script_run_stopped: Run closed or cancelled.");
    }
    const spawned = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    spawned.stdin.on("error", () => {});
    spawned.stdout.on("error", () => {});
    spawned.stderr.on("error", () => {});
    recordScriptWorkerSpawn();
    recordScriptWorkerPoolMiss();
    worker = {
      child: spawned,
      executions: 0,
      idleTimer: null,
      idleCleanup: null,
    };
  }
  worker.executions += 1;
  const child = worker.child;
  const allowPersistent = Boolean(scopeKey) && worker.executions < maxExecutions;

  const writeFrame = (payload: Record<string, unknown>) => {
    if (terminating || abortController.signal.aborted || child.killed || child.stdin.destroyed) return;
    try {
      child.stdin.write(`${JSON.stringify({ ...payload, token: frameToken })}\n`);
    } catch {
      // Pipe errors are handled by close/abort lifecycle.
    }
  };

  let callCount = 0;
  let stderr = "";
  let stderrBytes = 0;
  let terminating = false;
  let failing = false;
  let settled = false;
  let stdoutBuffer: Buffer = Buffer.alloc(0);
  const inFlightDispatches = new Set<Promise<void>>();

  return new Promise<ScriptExecutionEnvelope>((resolve, reject) => {
    let rssMonitor: ReturnType<typeof setInterval> | null = null;
    let stopPollTimer: ReturnType<typeof setInterval> | null = null;
    let listenersAttached = false;
    let onStdoutData: ((chunk: Buffer) => void) | null = null;
    let onStderrData: ((chunk: Buffer) => void) | null = null;
    let onChildError: ((error: Error) => void) | null = null;
    let onChildClose: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
    const onExternalAbort = () => {
      fail(forbidden("paperclip_runner_script_run_stopped: Run closed or cancelled."));
    };
    const clearTimers = () => {
      clearTimeout(timeoutTimer);
      if (rssMonitor) {
        clearInterval(rssMonitor);
        rssMonitor = null;
      }
      if (stopPollTimer) {
        clearInterval(stopPollTimer);
        stopPollTimer = null;
      }
    };
    const detachExecutionListeners = () => {
      if (!listenersAttached) return;
      listenersAttached = false;
      if (onStdoutData) child.stdout.off("data", onStdoutData);
      if (onStderrData) child.stderr.off("data", onStderrData);
      if (onChildError) child.off("error", onChildError);
      if (onChildClose) child.off("close", onChildClose);
    };
    const canReturnWorkerToPool = () =>
      allowPersistent &&
      scopeKey !== null &&
      !context.signal?.aborted &&
      stdoutBuffer.length === 0 &&
      isScriptChildAlive(child);

    const cleanup = (killChild: boolean, abortInFlight: boolean) => {
      if (rssMonitor) {
        clearInterval(rssMonitor);
        rssMonitor = null;
      }
      if (abortInFlight) {
        clearTimers();
        context.signal?.removeEventListener("abort", onExternalAbort);
      }
      if (!queueAbortController.signal.aborted) {
        queueAbortController.abort(new Error("Script execution terminated"));
      }
      if (abortInFlight && !abortController.signal.aborted) {
        abortController.abort(new Error("Script execution terminated"));
      }
      if (killChild) {
        detachExecutionListeners();
        killScriptWorkerChild(child);
      }
    };

    const awaitDispatchesThen = (done: () => void) => {
      const active = [...inFlightDispatches];
      if (active.length === 0) {
        done();
        return;
      }
      void Promise.allSettled(active).then(done);
    };

    const fail = (error: Error, killChild = true) => {
      if (failing || settled) return;
      failing = true;
      terminating = true;
      cleanup(killChild, true);
      if (!killChild) detachExecutionListeners();
      awaitDispatchesThen(() => {
        if (settled) return;
        settled = true;
        reject(error);
      });
    };

    const failAfterDrainingInFlight = (error: Error) => {
      if (terminating || failing || settled) return;
      terminating = true;
      cleanup(true, false);
      awaitDispatchesThen(() => {
        if (settled || failing) return;
        clearTimers();
        context.signal?.removeEventListener("abort", onExternalAbort);
        settled = true;
        reject(error);
      });
    };

    const succeed = (envelope: ScriptExecutionEnvelope, reusable: boolean) => {
      if (terminating || failing || settled) return;
      terminating = true;
      const shouldReuse = reusable && canReturnWorkerToPool();
      cleanup(!shouldReuse, false);
      awaitDispatchesThen(() => {
        if (settled || failing) {
          if (shouldReuse) {
            detachExecutionListeners();
            killScriptWorkerChild(child);
          }
          return;
        }
        clearTimers();
        context.signal?.removeEventListener("abort", onExternalAbort);
        detachExecutionListeners();
        if (shouldReuse && canReturnWorkerToPool() && scopeKey !== null) {
          returnIdleScriptWorker(scopeKey, worker, {
            idleTtlMs,
            signal: context.signal,
          });
        } else {
          killScriptWorkerChild(child);
        }
        settled = true;
        resolve(envelope);
      });
    };

    const timeoutTimer = setTimeout(() => {
      fail(
        new Error(
          `paperclip_runner_script_timeout: Script exceeded ${context.input.timeoutMs}ms timeout`,
        ),
      );
    }, context.input.timeoutMs);

    if (context.signal) {
      if (context.signal.aborted) {
        onExternalAbort();
        return;
      }
      context.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    if (context.checkNotStopped) {
      let checkingStop = false;
      const pollMs = Math.max(25, context.stopPollIntervalMs ?? SCRIPT_STOP_POLL_INTERVAL_MS);
      stopPollTimer = setInterval(() => {
        if (checkingStop || failing || settled) return;
        checkingStop = true;
        void context
          .checkNotStopped?.()
          .catch((stopError) => {
            fail(stopError instanceof Error ? stopError : new Error(String(stopError)));
          })
          .finally(() => {
            checkingStop = false;
          });
      }, pollMs);
      stopPollTimer.unref();
    }

    if (process.platform === "linux" && child.pid) {
      const rootPid = child.pid;
      let checkingRss = false;
      rssMonitor = setInterval(() => {
        if (checkingRss || terminating || settled) return;
        checkingRss = true;
        void readProcVmRssBytes(rootPid)
          .then((rssBytes) => {
            if (!terminating && !settled && rssBytes > SCRIPT_MAX_CHILD_RSS_BYTES) {
              fail(
                unprocessable(
                  "paperclip_runner_script_memory_limit_exceeded: Child process RSS exceeded the 256 MiB sandbox ceiling.",
                  { code: "paperclip_runner_script_memory_limit_exceeded" },
                ),
              );
            }
          })
          .finally(() => {
            checkingRss = false;
          });
      }, SCRIPT_RSS_POLL_INTERVAL_MS);
      rssMonitor.unref();
    }

    const handleInnerCall = (frame: Record<string, unknown>) => {
      if (terminating || settled) return;
      const id = frame.id;
      if (typeof id !== "number" && typeof id !== "string") return;
      const tool = typeof frame.tool === "string" ? frame.tool : "";
      const rawArgs = frame.args;
      if (!tool || tool.length > 256 || (rawArgs !== undefined && !isPlainObject(rawArgs))) {
        writeFrame({
          type: "response",
          id,
          ok: false,
          error: {
            code: "paperclip_runner_tool_input_invalid",
            message: "paperclip_runner_tool_input_invalid: Tool name must be a non-empty string and arguments must be an object.",
            status: 400,
          },
        });
        return;
      }
      if (isScriptDeniedTool(tool)) {
        writeFrame({
          type: "response",
          id,
          ok: false,
          error: {
            code: "paperclip_runner_script_tool_denied",
            message: `paperclip_runner_script_tool_denied: Tool "${tool}" cannot be called from inside run_paperclip_script.`,
            status: 422,
          },
        });
        return;
      }
      if (callCount >= SCRIPT_MAX_TOOL_CALLS) {
        fail(
          unprocessable(
            `paperclip_runner_script_call_limit_exceeded: Script exceeded the maximum of ${SCRIPT_MAX_TOOL_CALLS} inner tool calls.`,
            { code: "paperclip_runner_script_call_limit_exceeded" },
          ),
        );
        return;
      }
      const stepSeq = ++callCount;
      // Acquire an uncontended slot synchronously so an early `return` frame in
      // the same stdout chunk cannot cancel an already-admitted background call.
      const immediateRelease = semaphore.tryAcquire();
      const dispatchTask = (async () => {
        let release: (() => void) | undefined = immediateRelease ?? undefined;
        try {
          if (!release) {
            release = await semaphore.acquire(queueAbortController.signal);
          }
          if (abortController.signal.aborted) return;
          try {
            await context.checkNotStopped?.();
          } catch (stopError) {
            fail(stopError instanceof Error ? stopError : new Error(String(stopError)));
            return;
          }
          if (abortController.signal.aborted) return;
          const result = await context.dispatchToolCall({
            tool,
            arguments: rawArgs ?? {},
            stepSeq,
            signal: abortController.signal,
          });
          if (!terminating && !abortController.signal.aborted) {
            writeFrame({ type: "response", id, ok: true, result });
          }
        } catch (error) {
          if (terminating || abortController.signal.aborted) return;
          const info = extractScriptErrorInfo(error);
          if (info.code === "paperclip_runner_tool_not_advertised" && info.message === info.code) {
            const label = SCRIPT_TOOL_NAME.test(tool) ? `Tool "${tool}"` : "This tool";
            info.message = `${info.code}: ${label} is unavailable. Run \`return paperclip.tools()\` to find a current tool name.`;
          }
          writeFrame({ type: "response", id, ok: false, error: info });
        } finally {
          release?.();
        }
      })();
      const tracked = dispatchTask.finally(() => {
        inFlightDispatches.delete(tracked);
      });
      inFlightDispatches.add(tracked);
    };

    const handleFrame = (line: string) => {
      if (!line || terminating || settled) return;
      const frame = parseAuthenticatedScriptFrame(line, frameToken);
      if (!frame) return;
      if (frame.type === "call") {
        handleInnerCall(frame);
        return;
      }
      if (frame.type === "return") {
        const { logs, logsTruncated } = capLogs(frame.logs, frame.logsTruncated);
        const rawEnvelope: ScriptExecutionEnvelope = {
          result: frame.result === undefined ? null : frame.result,
          logs,
          logsTruncated,
          stats: {
            toolCalls: callCount,
            durationMs: Math.max(0, Date.now() - startedAt),
          },
        };
        const envelope = sanitizePostgresJsonbValue(rawEnvelope);
        const serializedBytes = Buffer.byteLength(JSON.stringify(envelope) ?? "", "utf8");
        if (serializedBytes > RUNNER_TOOL_RESULT_MAX_BYTES) {
          fail(
            unprocessable(
              `paperclip_runner_script_result_too_large: Script output is ${serializedBytes} bytes, above the ${RUNNER_TOOL_RESULT_MAX_BYTES}-byte limit. Filter or summarize inside the script before returning.`,
              { code: "paperclip_runner_script_result_too_large" },
            ),
          );
          return;
        }
        succeed(envelope, allowPersistent && frame.reusable === true);
        return;
      }
      if (frame.type === "error") {
        const errorInfo = isPlainObject(frame.error) ? frame.error : {};
        const scriptError = createScriptFailureError(errorInfo);
        const isApprovalRequired =
          errorInfo.code === "approval_required" ||
          (typeof errorInfo.message === "string" && errorInfo.message.startsWith("approval_required:"));
        if (isApprovalRequired) {
          failAfterDrainingInFlight(scriptError);
        } else {
          fail(scriptError);
        }
      }
    };

    onStdoutData = (chunk: Buffer) => {
      if (terminating || settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBuffer.length + buf.length > SCRIPT_MAX_STDOUT_LINE_BYTES) {
        fail(
          unprocessable(
            `paperclip_runner_script_result_too_large: Script IPC output exceeded the ${SCRIPT_MAX_STDOUT_LINE_BYTES}-byte buffer limit.`,
            { code: "paperclip_runner_script_result_too_large" },
          ),
        );
        return;
      }
      stdoutBuffer = stdoutBuffer.length === 0 ? buf : Buffer.concat([stdoutBuffer, buf]);
      while (!terminating && !settled) {
        const nl = stdoutBuffer.indexOf(0x0a);
        if (nl < 0) break;
        const line = stdoutBuffer.subarray(0, nl).toString("utf8");
        stdoutBuffer = stdoutBuffer.subarray(nl + 1);
        handleFrame(line);
      }
    };

    onStderrData = (chunk: Buffer) => {
      if (stderrBytes >= SCRIPT_MAX_STDERR_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const take = Math.min(buf.length, SCRIPT_MAX_STDERR_BYTES - stderrBytes);
      stderr += buf.subarray(0, take).toString("utf8");
      stderrBytes += take;
    };

    onChildError = (error: Error) => {
      fail(new Error(`paperclip_runner_script_spawn_failed: ${error.message}`));
    };

    onChildClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (terminating || settled) return;
      if (
        stderr.includes("JavaScript heap out of memory") ||
        stderr.includes("Allocation failed")
      ) {
        fail(
          unprocessable(
            "paperclip_runner_script_memory_limit_exceeded: Script exceeded the 64 MiB child heap limit.",
            { code: "paperclip_runner_script_memory_limit_exceeded" },
          ),
          false,
        );
        return;
      }
      const detail = stderr.trim().slice(0, 500);
      fail(
        new Error(
          `paperclip_runner_script_exited_unexpectedly: Script process terminated (${signal ?? `exit ${code ?? "unknown"}`})${detail ? `: ${detail}` : ""}`,
        ),
        false,
      );
    };

    child.stdout.on("data", onStdoutData);
    child.stderr.on("data", onStderrData);
    child.once("error", onChildError);
    child.once("close", onChildClose);
    listenersAttached = true;

    writeFrame({
      type: "init",
      code: context.input.code,
      args: context.input.args ?? {},
      tools: context.tools,
      maxToolCalls: SCRIPT_MAX_TOOL_CALLS,
      persistent: allowPersistent,
    });
  });
}
