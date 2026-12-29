import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { compactToolDescription, compactToolInputSchema, re2PortableSchema } from "./re2-schema-patterns.js";
import { appendSemanticToolReceipt, semanticCanonicalJson as canonicalJson, semanticInputSha256, type SemanticToolReceipt } from "./semantic-tool-receipt.js";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

import type { ValidateFunction } from "ajv/dist/2020.js";
import { admitToolInputSchema } from "./tool-input-schema.js";
import { toolInputError } from "./tool-input-error.js";
import { admitToolInput, TOOL_INPUT_COERCION_DIAGNOSTIC_SCHEMA } from "./tool-input-coercion.js";
import { RepeatedToolInputRejectionGuard } from "./repeated-tool-input-rejection.js";
import { toolInputVariantError } from "../contracts/tool-input-variants.js";

import {
  advertisedRunnerToolInputSchema,
  PRP_BLOCK_RESULT_PROVIDER_INPUT_SCHEMA,
  PRP_BLOCK_TOOL_DESCRIPTION,
  PRP_BLOCK_TOOL_NAME,
  PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA,
  PRP_COMPLETION_TOOL_DESCRIPTION,
  PRP_COMPLETION_TOOL_NAME,
} from "../contracts/completion-result.js";
import {
  ANTIGRAVITY_MCP_TOOL_LIST_BUDGET,
  TOOL_LIST_BUDGET_DIAGNOSTIC_SCHEMA,
  antigravityBridgeToolListBudget,
  applyToolListBudget,
  estimateToolListBytes,
  type RunnerToolListBudget,
} from "./tool-list-budget.js";

export {
  ANTIGRAVITY_MCP_TOOL_LIST_BUDGET,
  TOOL_LIST_BUDGET_DIAGNOSTIC_SCHEMA,
  antigravityBridgeToolListBudget,
  estimateToolListBytes,
  type RunnerToolListBudget,
};

export const RUNNER_TOOL_SCOPE_TOKEN_HEADER = "x-paperclip-runner-scope-token";

export interface RunnerToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  _meta?: { "anthropic/alwaysLoad": true };
}

export interface RunnerToolCall {
  tool: string;
  callId: string;
  arguments: unknown;
  signal: AbortSignal;
  providerToolUseId?: string;
  /** Internal, invocation-owned evidence. Snapshot before forwarding; commit only
   * after that exact normalized input is forwarded. Never supplied by the model. */
  captureNormalizedInput?: (input: unknown) => (() => void);
}

export interface RunnerToolBridgeOptions {
  tools?: readonly Readonly<Record<string, unknown>>[];
  /** Claude-only: avoid tool search for task naming and terminal disposition. */
  preloadClaudeTaskTools?: boolean;
  preserveToolNames?: boolean;
  providerToolUseIdMetaKey?: string;
  /** Runner-owned operations that are callable but never model-visible. */
  privateTools?: readonly Readonly<Record<string, unknown>>[];
  handler(call: RunnerToolCall): Promise<unknown>;
  /** Copilot-only opt-in; capture the active invocation scope before dispatch. */
  captureSemanticReceipt?: () => ((receipt: SemanticToolReceipt) => void) | undefined;
  /** Null delegates the wait to an owning durable runtime's lease and close.
   * Ordinary callers retain the bounded request timeout. */
  timeoutMs?: number | null;
  privateToolTimeoutMs?: number;
  maxBodyBytes?: number;
  /** Internal test seam; production bounds headers and body reads to 30 seconds. */
  requestBodyTimeoutMs?: number;
  secret?: string;
  socketPath?: string;
  sessionScope?: () => string | null;
  scopeToken?: () => string | null;
  /** Receives one JSON diagnostic per call accepted after input coercion. */
  onDiagnostic?: (message: string) => void;
  /** Regex dialect of the client reading tools/list. "re2" serves RE2-portable
   * patterns (Antigravity CLI); calls are still validated with the originals. */
  schemaPatternDialect?: "ecma" | "re2";
  /** Strip verbose schema metadata from tools/list so MCP clients with a tight
   * tool-declaration byte budget (Antigravity CLI) keep every Paperclip tool
   * including `paperclip_finish` and `paperclip_block`. Calls are still
   * validated against the original full schemas. */
  compactToolSchemas?: boolean;
  /** Optional declaration byte budget for `tools/list`. When the served catalog
   * would exceed this budget, reserved lifecycle and core coordination tools
   * are kept first and overflow tools are omitted from `tools/list` while
   * remaining admitted for `tools/call`. */
  toolListBudget?: RunnerToolListBudget;
}

export interface RunnerToolBridge {
  readonly url: string;
  readonly secret: string;
  /** Every tool name this bridge admits: the served catalog, its reserved
   * finish and block tools, and any private tools. */
  readonly admittedToolNames: readonly string[];
  close(): Promise<void>;
}

interface AdmittedCall {
  fingerprint: string;
  promise: Promise<RunnerToolCallResult>;
}

interface RunnerToolTextContent {
  type: "text";
  text: string;
}

interface RunnerToolCallResult {
  isError?: boolean;
  content: RunnerToolTextContent[];
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PRIVATE_TOOL_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_REQUEST_BODY_TIMEOUT_MS = 30_000;
const MAX_CALLS = 2_048;
const MAX_CLIENT_SESSIONS = 1_024;
const MAX_RESULT_CHUNK_BYTES = 64 * 1024;
const PROVIDER_TOOL_USE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CLIENT_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const RESERVED_TOOLS: readonly RunnerToolDefinition[] = [
  {
    name: PRP_COMPLETION_TOOL_NAME,
    description: PRP_COMPLETION_TOOL_DESCRIPTION,
    inputSchema: PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA,
  },
  {
    name: PRP_BLOCK_TOOL_NAME,
    description: PRP_BLOCK_TOOL_DESCRIPTION,
    inputSchema: PRP_BLOCK_RESULT_PROVIDER_INPUT_SCHEMA,
  },
];

function inputCoercionDiagnostics(onDiagnostic: ((message: string) => void) | undefined) {
  let recorded = 0;
  // Names the coerced fields, never their values.
  return (tool: string, callId: string, paths: string[]) => {
    if (!onDiagnostic || recorded++ >= 64) return;
    const diagnostic = {
      schema: TOOL_INPUT_COERCION_DIAGNOSTIC_SCHEMA,
      tool,
      callIdSha256: createHash("sha256").update(callId).digest("hex"),
      coercion: "json_string_to_object",
      paths,
    };
    try { onDiagnostic(JSON.stringify(diagnostic)); } catch { /* Optional diagnostics never change admission. */ }
  };
}

export function canonicalRunnerToolName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === PRP_COMPLETION_TOOL_NAME || trimmed === PRP_BLOCK_TOOL_NAME) {
    return trimmed;
  }
  for (const prefix of ["paperclip__", "paperclip_", "paperclip."]) {
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length);
  }
  return trimmed;
}

const RESERVED_TOOL_NAMES = new Set(RESERVED_TOOLS.map((tool) => tool.name));
export const SERVED_SCHEMA_CACHE_MAX_ENTRIES = 1024;
export const SERVED_SCHEMA_CACHE_MAX_BYTES = 16 * 1024 * 1024;
type ServedSchemaCacheEntry = { schema: Record<string, unknown>; bytes: number };
const servedSchemaCache = new Map<string, ServedSchemaCacheEntry>();
let servedSchemaCacheBytes = 0;

export function servedToolSchemaCacheStats(): { entries: number; bytes: number } {
  return { entries: servedSchemaCache.size, bytes: servedSchemaCacheBytes };
}

function forgetServedSchemaEntry(key: string): void {
  const existing = servedSchemaCache.get(key);
  if (!existing) return;
  servedSchemaCache.delete(key);
  servedSchemaCacheBytes -= existing.bytes;
}

function rememberServedSchemaEntry(key: string, schema: Record<string, unknown>): void {
  const bytes = Buffer.byteLength(JSON.stringify(schema), "utf8");
  if (bytes > SERVED_SCHEMA_CACHE_MAX_BYTES) return;
  forgetServedSchemaEntry(key);
  servedSchemaCache.set(key, { schema, bytes });
  servedSchemaCacheBytes += bytes;
  for (const oldest of servedSchemaCache.keys()) {
    if (
      servedSchemaCache.size <= SERVED_SCHEMA_CACHE_MAX_ENTRIES
      && servedSchemaCacheBytes <= SERVED_SCHEMA_CACHE_MAX_BYTES
    ) {
      break;
    }
    forgetServedSchemaEntry(oldest);
  }
}

function deepFreezeSchema<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreezeSchema(nested);
  }
  return value;
}

function getServedToolSchema(
  tool: RunnerToolDefinition,
  cacheKey: string | undefined,
  schemaPatternDialect: RunnerToolBridgeOptions["schemaPatternDialect"],
  compactToolSchemas: boolean,
): Record<string, unknown> {
  const fullKey = cacheKey
    ? `${tool.name}\0${cacheKey}\0${schemaPatternDialect ?? ""}\0${compactToolSchemas ? "1" : "0"}`
    : undefined;
  if (fullKey) {
    const cached = servedSchemaCache.get(fullKey);
    if (cached) {
      servedSchemaCache.delete(fullKey);
      servedSchemaCache.set(fullKey, cached);
      return cached.schema;
    }
  }
  let inputSchema = advertisedRunnerToolInputSchema(tool.name, tool.inputSchema);
  if (schemaPatternDialect === "re2") {
    inputSchema = re2PortableSchema(inputSchema) as Record<string, unknown>;
  }
  if (compactToolSchemas) {
    inputSchema = compactToolInputSchema(inputSchema) as Record<string, unknown>;
  }
  if (fullKey) {
    const frozen = deepFreezeSchema(inputSchema);
    rememberServedSchemaEntry(fullKey, frozen);
    return frozen;
  }
  return inputSchema;
}

/** Start one authenticated, loopback-only MCP endpoint for a closed run catalog. */
export async function startRunnerToolBridge(
  options: RunnerToolBridgeOptions,
): Promise<RunnerToolBridge> {
  const secret = options.secret ?? randomBytes(32).toString("base64url");
  if (secret.length === 0)
    throw new Error("Runner tool bridge secret is empty");
  const tools = normalizeTools(options.tools ?? [], "public", options.preserveToolNames);
  const privateTools = normalizeTools(options.privateTools ?? [], "private", options.preserveToolNames);
  const publicNames = new Set(tools.map((tool) => tool.name));
  for (const tool of privateTools) {
    if (publicNames.has(tool.name)) {
      throw new Error(
        `Runner tool ${tool.name} cannot be both public and private`,
      );
    }
  }
  const { validators, schemaCacheKeys } = compileValidators(tools, [...RESERVED_TOOLS, ...privateTools]);
  const reservedTools = options.preloadClaudeTaskTools
    ? RESERVED_TOOLS.map((tool) => ({ ...tool }))
    : [...RESERVED_TOOLS];
  const visibleTools = [...tools.filter((tool) => validators.has(tool.name)), ...reservedTools];
  if (options.preloadClaudeTaskTools) {
    const chat = visibleTools.some((tool) => tool.name === "react_to_message");
    for (const tool of visibleTools) {
      if ((chat && (tool.name === "react_to_message" || tool.name === "create_task")) || tool.name === "set_task_title" || tool.name === PRP_COMPLETION_TOOL_NAME || tool.name === PRP_BLOCK_TOOL_NAME) {
        tool._meta = { "anthropic/alwaysLoad": true };
      }
    }
  }
  const admittedTools = [...visibleTools, ...privateTools];
  const compactSchemas = options.compactToolSchemas === true;
  const servedTools = applyToolListBudget(
    visibleTools.map((tool) => {
      const inputSchema = getServedToolSchema(
        tool,
        schemaCacheKeys.get(tool.name),
        options.schemaPatternDialect,
        compactSchemas,
      );
      const description = compactSchemas ? compactToolDescription(tool.description) : tool.description;
      return inputSchema === tool.inputSchema && description === tool.description
        ? tool
        : { ...tool, ...(description === undefined ? {} : { description }), inputSchema };
    }),
    options.toolListBudget,
    canonicalRunnerToolName,
    options.onDiagnostic,
  );
  const calls = new Map<string, AdmittedCall>();
  const controllers = new Map<string, AbortController>();
  const context = {
    secret,
    preserveToolNames: options.preserveToolNames === true,
    visibleTools: servedTools,
    visibleToolsJson: null as string | null,
    admittedTools: new Map(admittedTools.map((tool) => [tool.name, tool])),
    validators,
    rejections: new RepeatedToolInputRejectionGuard(),
    diagnoseInputCoercion: inputCoercionDiagnostics(options.onDiagnostic),
    calls,
    controllers,
    requestCalls: new Map<string, string>(),
    providerToolUseIdMetaKey: options.providerToolUseIdMetaKey,
    sessionScope: options.sessionScope,
    scopeToken: options.scopeToken,
    sessions: new Map<string, string>(),
    clientSessions: new Map<string, string>(),
    clientCounter: 0,
    latestClientPrefix: "",
    activeScope: null as string | null,
    handler: options.handler,
    captureSemanticReceipt: options.captureSemanticReceipt,
    timeoutMs: options.timeoutMs === null ? null : positiveBoundedInteger(
      options.timeoutMs,
      DEFAULT_TIMEOUT_MS,
      1,
      24 * 60 * 60 * 1_000,
      "tool timeout",
    ),
    privateToolTimeoutMs: positiveBoundedInteger(
      options.privateToolTimeoutMs,
      DEFAULT_PRIVATE_TOOL_TIMEOUT_MS,
      1,
      24 * 60 * 60 * 1_000,
      "private tool timeout",
    ),
    privateToolNames: new Set(privateTools.map((tool) => tool.name)),
    maxBodyBytes: positiveBoundedInteger(
      options.maxBodyBytes,
      DEFAULT_MAX_BODY_BYTES,
      1,
      16 * 1024 * 1024,
      "request size",
    ),
    requestBodyTimeoutMs: positiveBoundedInteger(
      options.requestBodyTimeoutMs,
      DEFAULT_REQUEST_BODY_TIMEOUT_MS,
      1,
      5 * 60 * 1_000,
      "request body timeout",
    ),
  };
  const server = createServer((request, response) => {
    void handleRequest(request, response, context).catch(() => {
      if (!response.headersSent) response.statusCode = 500;
      if (!response.writableEnded) response.end();
    });
  });
  server.requestTimeout = context.requestBodyTimeoutMs;
  server.headersTimeout = context.requestBodyTimeoutMs;
  server.on("clientError", (_error, socket) => socket.destroy());
  if (options.socketPath) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } else {
    await listenLoopback(server);
  }
  const address = server.address();
  if (address === null || (typeof address === "string" && !options.socketPath)) {
    await closeServer(server);
    throw new Error("Runner tool bridge failed to bind a loopback port");
  }
  let closed = false;
  return Object.freeze({
    url: typeof address === "string" ? "http://localhost/mcp" : `http://127.0.0.1:${address.port}/mcp`,
    secret,
    admittedToolNames: Object.freeze(admittedTools.map((tool) => tool.name)),
    async close() {
      if (closed) return;
      closed = true;
      for (const controller of controllers.values()) controller.abort();
      await closeServer(server);
    },
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  context: {
    secret: string;
    sessionScope?: () => string | null;
    scopeToken?: () => string | null;
    sessions: Map<string, string>;
    clientSessions: Map<string, string>;
    clientCounter: number;
    latestClientPrefix: string;
    activeScope: string | null;
    preserveToolNames: boolean;
    visibleTools: RunnerToolDefinition[];
    visibleToolsJson: string | null;
    admittedTools: Map<string, RunnerToolDefinition>;
    validators: Map<string, ValidateFunction>;
    rejections: RepeatedToolInputRejectionGuard;
    diagnoseInputCoercion: (tool: string, callId: string, paths: string[]) => void;
    calls: Map<string, AdmittedCall>;
    controllers: Map<string, AbortController>;
    requestCalls: Map<string, string>;
    providerToolUseIdMetaKey: string | undefined;
    handler: RunnerToolBridgeOptions["handler"];
    captureSemanticReceipt: RunnerToolBridgeOptions["captureSemanticReceipt"];
    timeoutMs: number | null;
    privateToolTimeoutMs: number;
    privateToolNames: ReadonlySet<string>;
    maxBodyBytes: number;
    requestBodyTimeoutMs: number;
  },
): Promise<void> {
  setSecurityHeaders(response);
  if (!authorized(request.headers.authorization, context.secret)) {
    response.statusCode = 401;
    response.end();
    return;
  }
  if (request.method !== "POST" || request.url !== "/mcp") {
    response.statusCode = request.method === "GET" ? 405 : 404;
    if (request.method === "GET") response.setHeader("Allow", "POST");
    response.end();
    return;
  }
  if (!isJsonContentType(request.headers["content-type"])) {
    response.statusCode = 415;
    response.end();
    return;
  }
  const scopeToken = context.scopeToken?.();
  if (context.scopeToken) {
    if (!scopeToken) { response.statusCode = 403; response.end(); return; }
    const supplied = request.headers[RUNNER_TOOL_SCOPE_TOKEN_HEADER];
    if (typeof supplied !== "string" || !authorized(supplied, scopeToken)) {
      response.statusCode = 401; response.end(); return;
    }
  }
  let message: Record<string, unknown>;
  try {
    message = parseMessage(
      await readBody(
        request,
        context.maxBodyBytes,
        context.requestBodyTimeoutMs,
      ),
    );
  } catch (error) {
    writeRpc(response, null, undefined, rpcError(-32700, safeError(error)));
    return;
  }
  if (context.scopeToken && scopeToken !== context.scopeToken()) {
    response.statusCode = 401; response.end(); return;
  }
  const id = message.id ?? null;
  const method = typeof message.method === "string" ? message.method : "";
  let sessionKey = "";
  if (context.sessionScope) {
    const scope = context.sessionScope();
    if (!scope) { response.statusCode = 403; response.end(); return; }
    if (context.activeScope !== scope) {
      for (const controller of context.controllers.values()) controller.abort();
      context.sessions.clear(); context.calls.clear(); context.controllers.clear(); context.requestCalls.clear();
      context.activeScope = scope;
    }
    if (method !== "initialize") {
      const supplied = request.headers["mcp-session-id"];
      if (typeof supplied !== "string" || context.sessions.get(supplied) !== scope) {
        response.statusCode = 404; response.end(); return;
      }
      sessionKey = supplied + ":";
    }
  } else if (method !== "initialize") {
    const rawSupplied = request.headers["mcp-session-id"];
    if (Array.isArray(rawSupplied)) {
      response.statusCode = 400; response.end(); return;
    }
    const supplied = typeof rawSupplied === "string" ? rawSupplied.trim() : "";
    if (supplied.length > 0) {
      if (!CLIENT_SESSION_ID.test(supplied)) {
        response.statusCode = 400; response.end(); return;
      }
      let prefix = context.clientSessions.get(supplied);
      if (prefix === undefined) {
        if (context.clientSessions.size >= MAX_CLIENT_SESSIONS) {
          const oldest = context.clientSessions.keys().next().value;
          if (oldest !== undefined) context.clientSessions.delete(oldest);
        }
        const epoch = ++context.clientCounter;
        prefix = epoch === 1 ? "" : `m${epoch}:`;
        context.clientSessions.set(supplied, prefix);
      }
      sessionKey = prefix;
    } else {
      if (context.clientCounter === 0 && method === "tools/call") {
        context.clientCounter = 1;
      }
      sessionKey = context.latestClientPrefix;
    }
  }
  if (method === "notifications/cancelled") {
    const params = isRecord(message.params) ? message.params : {};
    const requestId = params.requestId;
    if (typeof requestId === "string" || typeof requestId === "number") {
      const requestKey = sessionKey + rpcIdKey(requestId);
      context.controllers.get(context.requestCalls.get(mcpSessionKey(request) + requestKey) ?? requestKey)?.abort();
    }
    response.statusCode = 202;
    response.end();
    return;
  }
  if (method === "notifications/initialized") {
    response.statusCode = 202;
    response.end();
    return;
  }
  if (method === "initialize") {
    const sessionId = randomBytes(16).toString("hex");
    if (context.sessionScope) {
      if (context.sessions.size >= 64) { response.statusCode = 429; response.end(); return; }
      context.sessions.set(sessionId, context.activeScope!);
    } else {
      if (context.clientSessions.size >= MAX_CLIENT_SESSIONS) {
        const oldest = context.clientSessions.keys().next().value;
        if (oldest !== undefined) context.clientSessions.delete(oldest);
      }
      const epoch = ++context.clientCounter;
      const prefix = epoch === 1 ? "" : `m${epoch}:`;
      context.clientSessions.set(sessionId, prefix);
      context.latestClientPrefix = prefix;
    }
    response.setHeader("Mcp-Session-Id", sessionId);
    writeRpc(response, id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "paperclip-runner", version: "1" },
    });
    return;
  }
  if (method === "ping") {
    writeRpc(response, id, {});
    return;
  }
  if (method === "tools/list") {
    context.visibleToolsJson ??= `{"tools":${JSON.stringify(context.visibleTools)}}`;
    writePreSerializedRpcResult(response, id, context.visibleToolsJson);
    return;
  }
  if (method !== "tools/call") {
    writeRpc(response, id, undefined, rpcError(-32601, "Method not found"));
    return;
  }

  const params = isRecord(message.params) ? message.params : {};
  const rawName = typeof params.name === "string" ? params.name : "";
  const tool = context.preserveToolNames ? rawName : canonicalRunnerToolName(rawName);
  if (!context.admittedTools.has(tool)) {
    writeToolError(response, id, "Unsupported tool.");
    return;
  }
  if (typeof id !== "string" && typeof id !== "number") {
    writeRpc(
      response,
      null,
      undefined,
      rpcError(-32600, "Tool calls require a request id"),
    );
    return;
  }
  let providerToolUseId: string | undefined;
  if (context.providerToolUseIdMetaKey !== undefined) {
    const supplied = isRecord(params._meta) ? params._meta[context.providerToolUseIdMetaKey] : undefined;
    if (supplied !== undefined) {
      if (typeof supplied !== "string" || !PROVIDER_TOOL_USE_ID.test(supplied)) {
        writeToolError(response, id, "Invalid provider tool-use identity.");
        return;
      }
      providerToolUseId = supplied;
    }
  }
  const callId = context.sessionScope ? sessionKey + rpcIdKey(id) : sessionKey + String(id);
  const requestKey = sessionKey + rpcIdKey(id);
  const callKey = providerToolUseId === undefined ? requestKey : `tool-use:${providerToolUseId}`;
  const cancelKey = mcpSessionKey(request) + requestKey;
  const validator = context.validators.get(tool);
  const received = params.arguments ?? {};
  const admitted = admitToolInput(validator, received);
  const { args } = admitted;
  const rejection = !admitted.schemaValid
    ? toolInputError(validator, args)
    // The completion tool's yielded-only continuation rule is not part of its
    // advertised schema; some hosts hide a root conditional's arguments.
    : tool === PRP_COMPLETION_TOOL_NAME ? toolInputVariantError(tool, args) : null;
  if (rejection !== null) {
    writeToolError(
      response,
      id,
      context.rejections.reject({ scope: sessionKey, tool, args, error: rejection, schema: validator?.schema }),
    );
    return;
  }

  const fingerprint = canonicalJson({ tool, args });
  const existing = context.calls.get(callKey);
  if (existing && existing.fingerprint !== fingerprint) {
    writeToolError(response, id, "Duplicate call identity conflict.");
    return;
  }
  if (!existing && context.calls.size >= MAX_CALLS) {
    for (const admittedId of context.calls.keys()) {
      if (context.controllers.has(admittedId)) continue;
      context.calls.delete(admittedId);
      break;
    }
    if (context.calls.size >= MAX_CALLS) {
      writeToolError(response, id, "Runner tool bridge is at call capacity.");
      return;
    }
  }
  const controller = existing === undefined ? new AbortController() : undefined;
  let observeReceipt: ((receipt: SemanticToolReceipt) => void) | undefined;
  if (!existing) { try { observeReceipt = context.captureSemanticReceipt?.(); } catch { /* Optional evidence cannot prevent dispatch. */ } }
  let receiptSealed = false;
  let normalizationCaptured = false;
  let normalizationInvalid = false;
  let normalizedInputSha256: string | null = null;
  const captureNormalizedInput = (input: unknown): (() => void) => {
    if (receiptSealed || controller?.signal.aborted) return () => {};
    if (normalizationCaptured) { normalizationInvalid = true; return () => {}; }
    normalizationCaptured = true;
    let digest: string;
    try {
      if (!isRecord(input) || Buffer.byteLength(JSON.stringify(input)) > context.maxBodyBytes) throw new Error("Invalid normalized input");
      digest = semanticInputSha256(input);
    } catch { normalizationInvalid = true; return () => {}; }
    let committed = false;
    return () => {
      if (receiptSealed || controller?.signal.aborted) return;
      if (committed) { normalizationInvalid = true; return; }
      committed = true;
      if (!normalizationInvalid) normalizedInputSha256 = digest;
    };
  };
  // The receipt binds the arguments as the host sent them, which a provider
  // compares with its own raw input; the handler gets any coerced form.
  const withReceipt = (result: RunnerToolCallResult): RunnerToolCallResult => {
    receiptSealed = true;
    if (!context.captureSemanticReceipt) return result;
    try {
      const bound = appendSemanticToolReceipt({ tool, callId, arguments: received, normalizedInputSha256: normalizationInvalid ? null : normalizedInputSha256 }, result);
      try { observeReceipt?.(bound.receipt); } catch { /* Evidence cannot change the tool outcome. */ }
      return bound.result;
    } catch { return result; }
  };
  const execution: Promise<RunnerToolCallResult> =
    existing?.promise ??
    withCancellationAndTimeout(
      Promise.resolve()
        .then(() =>
          context.handler({
            tool,
            callId,
            arguments: structuredClone(args),
            signal: controller!.signal,
            ...(providerToolUseId === undefined ? {} : { providerToolUseId }),
            ...(context.captureSemanticReceipt && (tool === PRP_COMPLETION_TOOL_NAME || tool === PRP_BLOCK_TOOL_NAME)
              ? { captureNormalizedInput } : {}),
          }),
        )
        .then((result) => successfulToolResult(tool, callId, result)),
      controller!,
      context.privateToolNames.has(tool)
        ? context.privateToolTimeoutMs
        : context.timeoutMs,
    ).then(withReceipt, error => {
      if (!context.captureSemanticReceipt) throw error;
      return withReceipt({ isError: true, content: [{ type: "text", text: safeError(error) }] });
    });
  if (!existing) {
    if (admitted.coercedPaths) context.diagnoseInputCoercion(tool, callId, admitted.coercedPaths);
    context.calls.set(callKey, { fingerprint, promise: execution });
    context.controllers.set(callKey, controller!);
    void execution
      .finally(() => context.controllers.delete(callKey))
      .catch(() => undefined);
  }
  if (callKey !== requestKey) context.requestCalls.set(cancelKey, callKey);
  try {
    const result = await execution;
    writeRpc(response, id, result);
  } catch (error) {
    writeToolError(response, id, safeError(error));
  } finally {
    if (callKey !== requestKey && context.requestCalls.get(cancelKey) === callKey) {
      context.requestCalls.delete(cancelKey);
    }
  }
}

function mcpSessionKey(request: IncomingMessage): string {
  const session = request.headers["mcp-session-id"];
  return typeof session === "string" ? `${session}\u0000` : "";
}

function normalizeTools(
  input: readonly Readonly<Record<string, unknown>>[],
  visibility: "public" | "private",
  preserveNames = false,
): RunnerToolDefinition[] {
  const tools: RunnerToolDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    const name =
      typeof raw.name === "string" ? (preserveNames ? raw.name : canonicalRunnerToolName(raw.name)) : "";
    if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(name)) {
      throw new Error(`Runner ${visibility} tool has an invalid name`);
    }
    if (RESERVED_TOOL_NAMES.has(name)) {
      throw new Error(`Runner tool ${name} is reserved by the protocol`);
    }
    if (seen.has(name)) {
      throw new Error(`Runner ${visibility} tool ${name} is duplicated`);
    }
    if (!isRecord(raw.inputSchema)) {
      throw new Error(`Runner tool ${name} requires an object input schema`);
    }
    tools.push({
      name,
      ...(typeof raw.description === "string"
        ? { description: raw.description.slice(0, 4_096) }
        : {}),
      inputSchema: raw.inputSchema as Record<string, unknown>,
    });
    seen.add(name);
  }
  return tools;
}

function compileValidators(
  offered: readonly RunnerToolDefinition[],
  required: readonly RunnerToolDefinition[],
): { validators: Map<string, ValidateFunction>; schemaCacheKeys: Map<string, string> } {
  const validators = new Map<string, ValidateFunction>();
  const schemaCacheKeys = new Map<string, string>();
  const requiredSet = new Set(required);
  for (const tool of [...offered, ...required]) {
    const admission = admitToolInputSchema(tool.inputSchema, { omitSchema: true, lazyCompile: true });
    if (admission.ok) {
      if (!RESERVED_TOOL_NAMES.has(tool.name)) {
        tool.inputSchema = admission.schema;
      }
      validators.set(tool.name, admission.validate);
      if (admission.cacheKey) schemaCacheKeys.set(tool.name, admission.cacheKey);
    } else if (requiredSet.has(tool)) {
      throw new Error(`Runner tool ${tool.name} has an invalid input schema`);
    }
  }
  return { validators, schemaCacheKeys };
}

function authorized(value: string | undefined, secret: string): boolean {
  if (!value?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(value.slice(7));
  const expected = Buffer.from(secret);
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}

function readBody(
  request: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
    };
    const fail = (error: Error, destroy = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (destroy && !request.destroyed) request.destroy();
      reject(error);
    };
    const onData = (value: Buffer | string) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (chunk.length > maxBytes - size) {
        fail(
          new Error("MCP request exceeded the retained payload limit"),
          true,
        );
        return;
      }
      size += chunk.length;
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (error: Error) => fail(error);
    const onAborted = () => fail(new Error("MCP request body was aborted"));
    const timer = setTimeout(() => {
      fail(new Error("MCP request body timed out"), true);
    }, timeoutMs);
    timer.unref?.();
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("aborted", onAborted);
  });
}

function parseMessage(body: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(body);
  if (
    !isRecord(parsed) ||
    parsed.jsonrpc !== "2.0" ||
    typeof parsed.method !== "string"
  ) {
    throw new Error("Invalid JSON-RPC request");
  }
  return parsed;
}

function writeToolError(
  response: ServerResponse,
  id: unknown,
  message: string,
): void {
  writeRpc(response, id, {
    isError: true,
    content: [{ type: "text", text: message }],
  });
}

function writePreSerializedRpcResult(
  response: ServerResponse,
  id: unknown,
  serializedResult: string,
): void {
  response.statusCode = 200;
  response.setHeader("Content-Type", "application/json");
  const serializedId = JSON.stringify(id);
  response.end(
    serializedId === undefined
      ? `{"jsonrpc":"2.0","result":${serializedResult}}`
      : `{"jsonrpc":"2.0","id":${serializedId},"result":${serializedResult}}`,
  );
}

function writeRpc(
  response: ServerResponse,
  id: unknown,
  result?: unknown,
  error?: unknown,
): void {
  response.statusCode = 200;
  response.setHeader("Content-Type", "application/json");
  response.end(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      ...(error === undefined ? { result } : { error }),
    }),
  );
}

function rpcError(
  code: number,
  message: string,
): { code: number; message: string } {
  return { code, message };
}

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
}

function listenLoopback(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeIdleConnections();
  });
}

function withCancellationAndTimeout<T>(
  promise: Promise<T>,
  controller: AbortController,
  timeoutMs: number | null,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () =>
      finish(() => reject(new Error("Paperclip tool call cancelled")));
    const timer = timeoutMs === null ? undefined : setTimeout(() => {
      finish(() => reject(new Error("Paperclip tool call timed out")));
      controller.abort();
    }, timeoutMs);
    timer?.unref();
    controller.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    2_000,
  );
}

function successfulToolResult(
  tool: string,
  callId: string,
  value: unknown,
): RunnerToolCallResult {
  const json = strictJson(value);
  if (json !== null) return chunkedToolResult(tool, callId, "json", json);
  const representation = JSON.stringify({
    schema: "paperclip.semantic_tool_result.v1",
    status: "completed",
    tool,
    callIdentitySha256: createHash("sha256").update(callId).digest("hex"),
    encoding: "paperclip.tagged_graph.v1",
    result: taggedGraph(value),
  });
  return chunkedToolResult(
    tool,
    callId,
    "paperclip.tagged_graph.v1",
    representation,
  );
}

function strictJson(value: unknown): string | null {
  try {
    const serialized = JSON.stringify(
      value,
      function strictJsonValue(
        this: { readonly [key: string]: unknown },
        key: string,
        candidate: unknown,
      ) {
        const source = this[key];
        if (
          typeof candidate === "undefined" ||
          typeof candidate === "bigint" ||
          typeof candidate === "function" ||
          typeof candidate === "symbol" ||
          (typeof candidate === "number" && !Number.isFinite(candidate)) ||
          (source !== null &&
            typeof source === "object" &&
            Reflect.ownKeys(source).some(
              (property) => typeof property === "symbol",
            )) ||
          (candidate !== null &&
            typeof candidate === "object" &&
            !Array.isArray(candidate) &&
            Object.getPrototypeOf(candidate) !== Object.prototype &&
            Object.getPrototypeOf(candidate) !== null)
        ) {
          throw new Error("Result requires tagged graph encoding");
        }
        return candidate;
      },
    );
    return serialized ?? null;
  } catch {
    return null;
  }
}

function chunkedToolResult(
  tool: string,
  callId: string,
  encoding: "json" | "paperclip.tagged_graph.v1",
  serialized: string,
): RunnerToolCallResult {
  if (Buffer.byteLength(serialized) <= MAX_RESULT_CHUNK_BYTES) {
    return { content: [{ type: "text", text: serialized }] };
  }
  const chunks = utf8Chunks(serialized, MAX_RESULT_CHUNK_BYTES);
  const manifest = JSON.stringify({
    schema: "paperclip.semantic_tool_result_chunks.v1",
    status: "completed",
    tool,
    callIdentitySha256: createHash("sha256").update(callId).digest("hex"),
    encoding,
    contentOffset: 1,
    chunkCount: chunks.length,
    byteLength: Buffer.byteLength(serialized),
    sha256: createHash("sha256").update(serialized).digest("hex"),
  });
  return {
    content: [
      { type: "text", text: manifest },
      ...chunks.map((text) => ({ type: "text" as const, text })),
    ],
  };
}

function utf8Chunks(value: string, maxBytes: number): string[] {
  const bytes = Buffer.from(value);
  const chunks: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + maxBytes, bytes.length);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    if (end === start) {
      throw new Error("Runner tool result chunk boundary is invalid");
    }
    chunks.push(bytes.subarray(start, end).toString("utf8"));
    start = end;
  }
  return chunks;
}

interface TaggedGraphState {
  nodes: Array<Record<string, unknown>>;
  objects: Map<object, number>;
  symbols: Map<symbol, number>;
}

function taggedGraph(value: unknown): Record<string, unknown> {
  const state: TaggedGraphState = {
    nodes: [],
    objects: new Map(),
    symbols: new Map(),
  };
  return {
    root: taggedValue(value, state),
    nodes: state.nodes,
  };
}

function taggedValue(value: unknown, state: TaggedGraphState): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value;
    return {
      $type: "number",
      value: Number.isNaN(value)
        ? "NaN"
        : value === Number.POSITIVE_INFINITY
          ? "Infinity"
          : "-Infinity",
    };
  }
  if (typeof value === "undefined") return { $type: "undefined" };
  if (typeof value === "bigint") {
    return { $type: "bigint", value: value.toString() };
  }
  if (typeof value === "symbol") return taggedSymbol(value, state);

  const object = value as object;
  const existing = state.objects.get(object);
  if (existing !== undefined) return { $ref: existing };
  const id = state.nodes.length + 1;
  state.objects.set(object, id);
  const node: Record<string, unknown> = {
    id,
    type: taggedObjectType(value),
  };
  state.nodes.push(node);
  if (typeof value === "function") {
    node.source = Function.prototype.toString.call(value);
  } else if (value instanceof Date) {
    node.value = Number.isNaN(value.getTime())
      ? "Invalid Date"
      : value.toISOString();
  } else if (value instanceof RegExp) {
    node.source = value.source;
    node.flags = value.flags;
    node.lastIndex = value.lastIndex;
  } else if (value instanceof Map) {
    node.entries = [...value.entries()].map(([key, entry]) => [
      taggedValue(key, state),
      taggedValue(entry, state),
    ]);
  } else if (value instanceof Set) {
    node.entries = [...value.values()].map((entry) =>
      taggedValue(entry, state),
    );
  } else if (value instanceof ArrayBuffer) {
    node.base64 = Buffer.from(value).toString("base64");
  } else if (ArrayBuffer.isView(value)) {
    node.base64 = Buffer.from(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    ).toString("base64");
  }
  node.properties = Reflect.ownKeys(value).map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    return {
      key: typeof key === "string" ? key : taggedSymbol(key, state),
      enumerable: descriptor.enumerable,
      configurable: descriptor.configurable,
      ...(Object.hasOwn(descriptor, "value")
        ? {
            writable: descriptor.writable,
            value: taggedValue(descriptor.value, state),
          }
        : {
            get:
              descriptor.get === undefined
                ? null
                : Function.prototype.toString.call(descriptor.get),
            set:
              descriptor.set === undefined
                ? null
                : Function.prototype.toString.call(descriptor.set),
          }),
    };
  });
  return { $ref: id };
}

function taggedSymbol(
  value: symbol,
  state: TaggedGraphState,
): Record<string, unknown> {
  const existing = state.symbols.get(value);
  if (existing !== undefined) return { $symbolRef: existing };
  const id = state.symbols.size + 1;
  state.symbols.set(value, id);
  return {
    $type: "symbol",
    id,
    key: Symbol.keyFor(value) ?? null,
    description: value.description ?? null,
  };
}

function taggedObjectType(value: object): string {
  if (Array.isArray(value)) return "Array";
  if (typeof value === "function") return "Function";
  if (ArrayBuffer.isView(value)) return value.constructor.name;
  const prototype = Object.getPrototypeOf(value) as {
    constructor?: { name?: unknown };
  } | null;
  return typeof prototype?.constructor?.name === "string"
    ? prototype.constructor.name
    : "Object";
}


function isJsonContentType(value: string | undefined): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function rpcIdKey(value: string | number): string {
  return `${typeof value}:${String(value)}`;
}

function positiveBoundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  const resolved = value ?? fallback;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < minimum ||
    resolved > maximum
  ) {
    throw new Error(
      `Runner tool bridge ${label} is outside its supported bound`,
    );
  }
  return resolved;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
