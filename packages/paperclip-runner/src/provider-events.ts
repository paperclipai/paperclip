import { createHash } from "node:crypto";
import { redactCodexDiagnostic } from "./drivers/codex/diagnostic-redaction.js";
import { claudeHookCanonicalEvent, codexHookPayload, codexSafetyReviewPayload } from "./governance-events.js";
import type { AcpxSubagentAnnotations, AcpxSubagentIdentity } from "./claude-subagent-lineage.js";
import { acpxPlanSnapshot } from "./drivers/acpx/sidecar-protocol.js";
import {
  toolFileChangesFromAcpContent,
  toolFileChangesFromCodexChanges,
  type WorkspaceRoots,
} from "./tool-file-changes.js";

/** Remembered Codex subagent identity and latest progress/result per child thread. */
export interface CodexSubagentMetadata {
  role: string | null;
  model: string | null;
  summary: string | null;
  prompt: string | null;
  activitySummary: string | null;
  result: string | null;
  lastChildTurnId: string | null;
  reasoningItemId: string | null;
  reasoningSummaryBuffer: string;
}

/** Context a canonical mapper needs to make provider file paths workspace-relative. */
export interface CanonicalProviderEventContext {
  workingDirectory?: WorkspaceRoots;
  codexSubagents?: Map<string, CodexSubagentMetadata>;
}

/**
 * Structural subset of an ACP runtime event consumed by the canonical event
 * mapper. Keeping the protocol layer vendor-neutral avoids making ACPX a
 * runtime dependency merely to describe events; the ACPX provider can pass
 * its richer event objects directly because they satisfy this shape.
 */
export interface AcpRuntimeEventShape {
  type: string;
  toolCallId?: string;
  title?: string;
  kind?: string;
  locations?: unknown[];
  text?: string;
  status?: string;
  rawOutput?: unknown;
  inputUpdated?: boolean;
  tag?: string;
  entries?: Array<{ content: string; status?: string }>;
  [key: string]: unknown;
}

export const PROVIDER_EVENT_FAMILIES = [
  "plan",
  "tool_execution",
  "research",
  "delegation",
  "model_identity",
  "context",
  "artifact",
  "review",
  "hook",
  "memory",
  "safety",
  "terminal",
  "wait",
  "provider_notice",
] as const;

export type ProviderEventFamily = (typeof PROVIDER_EVENT_FAMILIES)[number];
export type ProviderEventAvailability =
  "available" | "unsupported" | "policy_disabled";

/**
 * Exhaustive inventory from the qualified Codex app-server ThreadItem schema.
 * Keeping this closed makes a provider upgrade fail visibly in the inventory
 * test instead of silently dropping a new native item shape.
 */
export const CODEX_THREAD_ITEM_CLASSIFICATION = {
  userMessage: "existing_transcript",
  hookPrompt: "hook",
  agentMessage: "existing_transcript",
  // Codex's `plan` ThreadItem is proposed-plan document text (canonical
  // `plan.proposed`). The live execution checklist is a separate
  // `turn/plan/updated` notification (canonical `plan.updated`).
  plan: "plan",
  reasoning: "existing_reasoning",
  commandExecution: "tool_execution",
  fileChange: "existing_workspace_change",
  mcpToolCall: "tool_execution",
  dynamicToolCall: "tool_execution",
  collabAgentToolCall: "delegation",
  subAgentActivity: "delegation",
  webSearch: "research",
  imageView: "artifact",
  sleep: "wait",
  imageGeneration: "artifact",
  enteredReviewMode: "review",
  exitedReviewMode: "review",
  contextCompaction: "context",
} as const satisfies Record<string, ProviderEventFamily | `existing_${string}`>;

export interface TypedEventFamilyCapability {
  family: ProviderEventFamily;
  version: 1;
  availability: ProviderEventAvailability;
  detailLevel: "summary" | "structured";
}

export const CANONICAL_PROVIDER_EVENT_TYPES = [
  "auth.credentials.updated",
  "harness.diagnostic",
  "plan.updated",
  "plan.proposed",
  "tool.execution.started",
  "tool.execution.progressed",
  "tool.execution.completed",
  "research.started",
  "research.progressed",
  "research.completed",
  "delegation.started",
  "delegation.updated",
  "delegation.completed",
  "model.route.changed",
  "model.verification.updated",
  "context.compacted",
  "artifact.viewed",
  "artifact.generated",
  "review.mode.changed",
  "hook.started",
  "hook.completed",
  "memory.citation.referenced",
  "safety.review.started",
  "safety.review.completed",
  "terminal.input.sent",
  "wait.started",
  "wait.completed",
  "provider.notice.recorded",
] as const;
export type CanonicalProviderEventType = (typeof CANONICAL_PROVIDER_EVENT_TYPES)[number];
export function isCanonicalProviderEventType(value: unknown): value is CanonicalProviderEventType {
  return CANONICAL_PROVIDER_EVENT_TYPES.some(type => value === type);
}

export interface CanonicalProviderEvent {
  eventType: CanonicalProviderEventType;
  payload: Record<string, unknown>;
  itemId: string;
}

const MAX_OUTPUT = 64 * 1024;

/**
 * Set by a bounded provider transport on the object that owns a string it
 * shortened before parsing, keyed by property name. JSON serialization skips
 * symbol keys, so the marker never reaches persisted payloads.
 */
export const OMITTED_PROVIDER_TEXT = Symbol("paperclip.omittedProviderText");
export interface OmittedProviderText {
  chars: number;
  bytes: number;
}

function omittedProviderText(
  owner: Record<string, unknown>,
  key: string,
): OmittedProviderText | null {
  const marker = (owner as Record<PropertyKey, unknown>)[OMITTED_PROVIDER_TEXT];
  const entry = record(record(marker)[key]);
  return Number.isSafeInteger(entry.chars) && Number.isSafeInteger(entry.bytes)
    ? { chars: Number(entry.chars), bytes: Number(entry.bytes) }
    : null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function integer(value: unknown): number | null {
  return Number.isSafeInteger(value) ? Number(value) : null;
}

function safeId(value: string, fallback: string): string {
  const candidate = value.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 160);
  return /^[A-Za-z0-9]/.test(candidate) ? candidate : fallback;
}

const GENERIC_ACP_TOOL_NAMES = new Set([
  "tool",
  "tool call",
  "tool_call",
  "acp_tool",
]);

function normalizedToolWords(value: string): string[] {
  return value
    .replace(/^mcp__(.+?)__/, "")
    .replace(/^mcp\.[^.]+\./, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function isGenericAcpToolName(value: unknown): boolean {
  const name = text(value)
    .trim()
    .toLowerCase()
    .replace(
      /\s*\((?:pending|in[_ -]?progress|completed|failed|cancelled|canceled)\)$/,
      "",
    );
  return !name || GENERIC_ACP_TOOL_NAMES.has(name);
}

function meaningfulAcpToolProgress(
  value: string,
  title: string | undefined,
  status: string | undefined,
): boolean {
  const progress = value.trim();
  if (!progress || /^tool(?:\s+|_)call\b/i.test(progress)) return false;
  const statusPattern = (status ?? "")
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("_", "[ _-]?");
  if (!title || !statusPattern) return true;
  const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return !new RegExp(
    `^${escapedTitle}\\s*\\(${statusPattern}\\)\\s*$`,
    "i",
  ).test(progress);
}

interface AcpxToolLifecycleIdentity {
  title?: string;
  kind?: string;
  locations?: unknown[];
  progress?: string;
  detail?: AcpxToolDetail;
  startedAt?: number;
}

const MAX_ACPX_TOOL_LIFECYCLES = 512;
const MAX_ACPX_TOOL_ID_BYTES = 240;
const MAX_ACPX_TOOL_METADATA_BYTES = 4_000;
const MAX_ACPX_TOOL_LOCATIONS = 16;

function boundedAcpxLifecycleText(
  value: unknown,
  maxBytes: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const bytes = Buffer.from(value);
  return bytes.length <= maxBytes
    ? value
    : bytes.subarray(0, maxBytes).toString("utf8");
}

function boundedAcpxLifecycleId(value: string): string {
  if (
    Buffer.byteLength(value) <= MAX_ACPX_TOOL_ID_BYTES &&
    !/[\u0000-\u001f\u007f]/.test(value)
  ) {
    return value;
  }
  return `acpx-tool-${createHash("sha256").update(value).digest("hex")}`;
}

function boundedAcpxLifecycleLocations(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, MAX_ACPX_TOOL_LOCATIONS).map((location) => {
    const input = record(location);
    return {
      path: boundedAcpxLifecycleText(input.path, MAX_ACPX_TOOL_METADATA_BYTES),
      line: integer(input.line),
      ...(typeof input.pathBoundary === "string"
        ? { pathBoundary: boundedAcpxLifecycleText(input.pathBoundary, 160) }
        : {}),
      ...(typeof input.pathAttestation === "string"
        ? {
            pathAttestation: boundedAcpxLifecycleText(
              input.pathAttestation,
              160,
            ),
          }
        : {}),
    };
  });
}

const MAX_ACP_META_DEPTH = 6;
const MAX_ACP_META_ENTRIES = 64;
const MAX_ACP_META_STRING_BYTES = 4_000;
const MAX_ACP_META_TOTAL_BYTES = 16_000;
const UNSAFE_ACP_META_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Bounded, JSON-safe copy of an ACP update `_meta` object. The patched ACPX
 * runtime forwards `_meta` unvalidated on tool and status events (for example
 * Claude's `_meta.claudeCode.toolName`, `parentToolUseId`, `terminal_exit`
 * and `_claude/rateLimit`). The values are producer-controlled hints: they
 * can name a tool or carry a provider counter, but they never grant authority.
 *
 * Limits: depth 6, 64 keys or items per container, 4 KB per string and about
 * 16 KB in total. Entries beyond a limit are dropped, never partially parsed.
 * Returns undefined when nothing usable remains.
 */
export function boundedAcpMeta(
  value: unknown,
): Record<string, unknown> | undefined {
  // The budget is the serialized JSON size of the retained copy: every
  // scalar at its escaped length, every bracket, separator and key. A value
  // that does not fit is dropped whole, so the copy never exceeds the bound.
  let budget = MAX_ACP_META_TOTAL_BYTES;
  const charge = (bytes: number): boolean => {
    if (bytes > budget) return false;
    budget -= bytes;
    return true;
  };
  const visit = (input: unknown, depth: number): unknown => {
    if (input === null || typeof input === "boolean") {
      return charge(String(input).length) ? input : undefined;
    }
    if (typeof input === "number") {
      if (!Number.isFinite(input)) return undefined;
      return charge(JSON.stringify(input).length) ? input : undefined;
    }
    if (typeof input === "string") {
      const bounded = boundedAcpxLifecycleText(input, MAX_ACP_META_STRING_BYTES) ?? "";
      return charge(Buffer.byteLength(JSON.stringify(bounded))) ? bounded : undefined;
    }
    if (depth >= MAX_ACP_META_DEPTH || typeof input !== "object") return undefined;
    if (!charge(2)) return undefined;
    if (Array.isArray(input)) {
      const items: unknown[] = [];
      const limit = Math.min(input.length, MAX_ACP_META_ENTRIES);
      for (let index = 0; index < limit && budget > 0; index += 1) {
        if (items.length > 0 && !charge(1)) break;
        const next = visit(input[index], depth + 1);
        if (next !== undefined) items.push(next);
        else if (items.length > 0) budget += 1;
      }
      return items;
    }
    const output: Record<string, unknown> = {};
    let retained = 0;
    let inspected = 0;
    // for...in stops early; Object.entries would materialize every key of a
    // wide producer object before any limit applied.
    for (const key in input as Record<string, unknown>) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
      if (retained >= MAX_ACP_META_ENTRIES || inspected >= MAX_ACP_META_ENTRIES * 4 || budget <= 0) break;
      inspected += 1;
      if (UNSAFE_ACP_META_KEYS.has(key) || Buffer.byteLength(key) > 160) continue;
      const keyBytes = Buffer.byteLength(JSON.stringify(key)) + 1 + (retained > 0 ? 1 : 0);
      if (!charge(keyBytes)) break;
      const next = visit((input as Record<string, unknown>)[key], depth + 1);
      if (next === undefined) {
        budget += keyBytes;
        continue;
      }
      output[key] = next;
      retained += 1;
    }
    return output;
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const bounded = visit(value, 0) as Record<string, unknown> | undefined;
  return bounded && Object.keys(bounded).length > 0 ? bounded : undefined;
}

/**
 * Provider-neutral facts about one ACP tool call, read from the raw update.
 * `subject` is the non-path argument a person needs to recognize the call
 * (a shell command, search pattern, URL or query); file paths travel as an
 * attested location instead. Every field is optional and bounded.
 */
export interface AcpxToolDetail {
  toolName?: string;
  subject?: string;
  description?: string;
  exitCode?: number;
  durationMs?: number;
  blockedReason?: string;
}

const ACPX_TOOL_DETAIL_KEYS = ["toolName", "subject", "description", "exitCode", "durationMs", "blockedReason"] as const;
const ACPX_TOOL_PATH_KEYS = ["file_path", "path", "notebook_path"] as const;

function boundedDetailText(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  return trimmed ? boundedAcpxLifecycleText(trimmed, maxBytes) : undefined;
}

function acpxToolContentText(event: AcpRuntimeEventShape): string {
  const parts: string[] = [];
  if (typeof event.rawOutput === "string") parts.push(event.rawOutput);
  for (const entry of Array.isArray(event.content) ? event.content.slice(0, 16) : []) {
    const inner = record(record(entry).content);
    if (typeof inner.text === "string") parts.push(inner.text);
  }
  return parts.join("\n").slice(0, 8_000);
}

/** The first file path argument of a raw tool input, if any. */
export function acpxToolInputPath(event: AcpRuntimeEventShape): string | undefined {
  const input = record(event.rawInput);
  for (const key of ACPX_TOOL_PATH_KEYS) {
    const value = boundedDetailText(input[key], MAX_ACPX_TOOL_METADATA_BYTES);
    if (value) return value;
  }
  return undefined;
}

/**
 * Read tool facts from an unbounded ACP tool update. Claude supplies the
 * native tool name in `_meta.claudeCode.toolName`, the command and its
 * description in `rawInput`, `terminal_exit` when the client advertises
 * terminal output, and a "Permission denied: <reason>" content block when a
 * rule or policy refused the call.
 */
export function acpxToolDetailFromRuntimeEvent(event: AcpRuntimeEventShape): AcpxToolDetail {
  if (event.type !== "tool_call") return {};
  const meta = record(event._meta);
  const claude = record(meta.claudeCode);
  const input = record(event.rawInput);
  const detail: AcpxToolDetail = {};
  const toolName = boundedDetailText(claude.toolName, 240);
  if (toolName) detail.toolName = toolName;
  const command = boundedDetailText(input.command, MAX_ACPX_TOOL_METADATA_BYTES);
  const pattern = boundedDetailText(input.pattern, 1_000);
  const subject = command
    ?? (pattern ? `"${pattern}"` : undefined)
    ?? boundedDetailText(input.url, 2_000)
    ?? boundedDetailText(input.query, 1_000)
    ?? boundedDetailText(input.skill, 240);
  if (subject) detail.subject = subject;
  const description = boundedDetailText(input.description, 1_000) ?? boundedDetailText(claude.title, 1_000);
  if (description && description !== subject) detail.description = description;
  const status = canonicalStatus(event.status, "running");
  const response = record(claude.toolResponse);
  const output = status === "running" ? "" : acpxToolContentText(event);
  const denied = /^Permission denied:\s*([\s\S]*)$/.exec(output.trim());
  const reason = boundedDetailText(response.decisionReason, 1_000)
    ?? boundedDetailText(response.message, 1_000)
    ?? (denied ? boundedDetailText(denied[1], 1_000) : undefined);
  if (status === "failed" && (denied || response.decisionReasonType !== undefined)) {
    detail.blockedReason = reason ?? "Permission denied";
    return detail;
  }
  const exit = integer(record(meta.terminal_exit).exit_code);
  // Claude Code reports a non-zero Bash exit as a failed tool result and
  // prefixes its text with "Exit code N", so its status implies the exit.
  // Other ACP agents may complete a failing command; claim nothing for them
  // unless they send terminal_exit.
  const shell = toolName === "Bash";
  if (exit !== null) detail.exitCode = exit;
  else if (shell && status === "completed") detail.exitCode = 0;
  else if (shell && status === "failed") {
    const code = /(?:^|\n)Exit code (-?\d+)\b/.exec(output);
    if (code) detail.exitCode = Number(code[1]);
  }
  return detail;
}

function boundedToolDetail(value: unknown): AcpxToolDetail | undefined {
  const input = record(value);
  const detail: AcpxToolDetail = {};
  for (const key of ACPX_TOOL_DETAIL_KEYS) {
    const item = input[key];
    if (key === "exitCode" || key === "durationMs") {
      const number = integer(item);
      if (number !== null && (key === "exitCode" || number >= 0)) detail[key] = number;
    } else {
      const bounded = boundedDetailText(item, key === "toolName" ? 240 : key === "subject" ? MAX_ACPX_TOOL_METADATA_BYTES : 1_000);
      if (bounded) detail[key] = bounded;
    }
  }
  return Object.keys(detail).length > 0 ? detail : undefined;
}

/** Bound any forwarded `_meta` on a runtime event, whatever its type. */
function withBoundedAcpMeta<T extends AcpRuntimeEventShape>(event: T): T {
  if (!Object.prototype.hasOwnProperty.call(event, "_meta")) return event;
  const { _meta: raw, ...rest } = event as T & { _meta?: unknown };
  const meta = boundedAcpMeta(raw);
  return (meta ? { ...rest, _meta: meta } : rest) as T;
}

/**
 * ACP tool updates are deltas: a later update may omit the title, kind, and
 * locations that were present on the opening event. ACPX represents a missing
 * title as the literal `tool call`, so consumers must restore lifecycle
 * identity before translating the event into a durable protocol record.
 */
/** ACPX harnesses such as Grok and Antigravity omit message IDs on streamed
 * output chunks. A tool boundary ends the preceding output segment so pre-tool
 * commentary stays distinct from the post-tool answer. Thoughts never become
 * output and tool progress cannot fragment output chunks. Create one normalizer
 * per turn; native IDs, when present, remain authoritative.
 */
export function createAcpxToolBoundaryMessageNormalizer<T extends AcpRuntimeEventShape>(
  prefix: string,
): (event: T) => T {
  let segment = 0;
  let hasOutput = false;
  let boundary = false;
  return (event) => {
    if (
      event.type === "tool_call" &&
      hasOutput &&
      (event as AcpxSubagentAnnotations).paperclipSuppressToolExecution !== true
    ) {
      boundary = true;
    }
    if (event.type !== "text_delta" || event.stream === "thought" || event.tag === "agent_thought_chunk") return event;
    if (boundary) { segment += 1; boundary = false; }
    hasOutput = true;
    return { ...event, messageId: event.messageId || `${prefix}-output-${segment}` };
  };
}

export function createGrokMessageNormalizer<T extends AcpRuntimeEventShape>(): (event: T) => T {
  return createAcpxToolBoundaryMessageNormalizer<T>("grok");
}

export function createAcpxToolEventNormalizer<
  T extends AcpRuntimeEventShape,
>(options: { now?: () => number } = {}): (event: T) => T {
  const now = options.now ?? Date.now;
  const lifecycle = new Map<string, AcpxToolLifecycleIdentity>();
  return (input) => {
    const event = withBoundedAcpMeta(input);
    if (event.type !== "tool_call" || !event.toolCallId) return event;
    const toolCallId = boundedAcpxLifecycleId(event.toolCallId);
    const boundedTitle = boundedAcpxLifecycleText(
      event.title,
      MAX_ACPX_TOOL_METADATA_BYTES,
    );
    const boundedKind = boundedAcpxLifecycleText(
      event.kind,
      MAX_ACPX_TOOL_METADATA_BYTES,
    );
    const boundedLocations = boundedAcpxLifecycleLocations(event.locations);
    const boundedText = boundedAcpxLifecycleText(
      event.text,
      MAX_ACPX_TOOL_METADATA_BYTES,
    );
    const boundedStatus = boundedAcpxLifecycleText(event.status, 160);
    const boundedTag = boundedAcpxLifecycleText(event.tag, 160);
    const previous = lifecycle.get(toolCallId) ?? {};
    const incomingTitle = isGenericAcpToolName(boundedTitle)
      ? undefined
      : boundedTitle?.trim();
    // ACP titles are refined as input streams in: Claude first says
    // "Terminal" or "Preparing file…", then the command or path. Keep the
    // latest concrete title, not the first placeholder.
    const title = incomingTitle ?? previous.title;
    const kind =
      previous.kind && previous.kind !== "other"
        ? previous.kind
        : (boundedKind ?? previous.kind);
    const locations = boundedLocations?.length
      ? boundedLocations
      : previous.locations;
    const eventText = text(boundedText);
    const progress = meaningfulAcpToolProgress(
      eventText,
      incomingTitle,
      boundedStatus,
    )
      ? eventText
      : previous.progress;
    const status = canonicalStatus(boundedStatus, "running");
    const startedAt = previous.startedAt ?? now();
    // A sidecar computes the detail before rawInput is dropped; an in-process
    // driver hands over the raw event. Later updates refine earlier facts.
    const incomingDetail = boundedToolDetail(
      event.paperclipToolDetail ?? acpxToolDetailFromRuntimeEvent(event),
    );
    const detail: AcpxToolDetail = { ...previous.detail, ...incomingDetail };
    if (status !== "running") {
      detail.durationMs = detail.durationMs ?? Math.max(0, Math.round(now() - startedAt));
    }
    const normalized = {
      ...event,
      toolCallId,
      title,
      kind,
      locations,
      status: boundedStatus,
      tag: boundedTag,
      text: progress && status === "running" ? progress : boundedText,
      ...(Object.keys(detail).length > 0 ? { paperclipToolDetail: detail } : {}),
    } as T;
    if (status === "running") {
      if (
        !lifecycle.has(toolCallId) &&
        lifecycle.size >= MAX_ACPX_TOOL_LIFECYCLES
      ) {
        const oldest = lifecycle.keys().next().value;
        if (oldest !== undefined) lifecycle.delete(oldest);
      }
      lifecycle.set(toolCallId, { title, kind, locations, progress, detail, startedAt });
    } else {
      lifecycle.delete(toolCallId);
    }
    return normalized;
  };
}

function acpxMcpToolIdentity(
  value: string,
): { namespace: string; name: string } | null {
  const doubleUnderscore = value.match(/^mcp__(.+?)__(.+)$/i);
  if (doubleUnderscore)
    return { namespace: doubleUnderscore[1], name: doubleUnderscore[2] };
  const dotted = value.match(/^mcp\.([^.]+)\.(.+)$/i);
  return dotted ? { namespace: dotted[1], name: dotted[2] } : null;
}

function acpxToolOperation(
  kindValue: unknown,
  name: string,
): "read" | "search" | "list" | "execute" | "edit" | "unknown" {
  const kind = text(kindValue).toLowerCase();
  if (kind === "read") return "read";
  if (kind === "search" || kind === "fetch") return "search";
  if (["edit", "delete", "move"].includes(kind)) return "edit";
  if (kind === "execute") return "execute";

  const words = normalizedToolWords(name);
  const first = words[0] ?? "";
  const compact = words.join("");
  if (["get", "read", "inspect", "view"].includes(first)) return "read";
  if (["list", "glob"].includes(first)) return "list";
  if (
    ["toolsearch", "websearch"].includes(compact) ||
    [
      "find",
      "search",
      "grep",
      "query",
      "lookup",
      "fetch",
      "open",
      "browse",
    ].includes(first)
  )
    return "search";
  if (
    [
      "write",
      "edit",
      "update",
      "set",
      "patch",
      "upsert",
      "sync",
      "create",
      "add",
      "register",
      "upload",
      "delete",
      "remove",
      "move",
      "rename",
      "report",
      "answer",
      "request",
      "decide",
      "comment",
      "finish",
      "complete",
      "block",
    ].includes(first)
  )
    return "edit";
  if (
    [
      "run",
      "execute",
      "bash",
      "shell",
      "command",
      "start",
      "spawn",
      "delegate",
      "send",
      "message",
      "stop",
      "cancel",
      "interrupt",
      "wait",
      "sleep",
      "poll",
    ].includes(first)
  )
    return "execute";
  return "unknown";
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function boundedOutput(
  value: string,
  omitted: OmittedProviderText | null = null,
): Pick<
  Record<string, unknown>,
  "output" | "outputBytes" | "outputTruncated" | "outputDigest"
> {
  const bytes = Buffer.byteLength(value);
  const output = Buffer.from(value)
    .subarray(Math.max(0, bytes - MAX_OUTPUT))
    .toString("utf8");
  // The transport retained only an excerpt. Report the provider's real size;
  // a digest of the excerpt would misidentify the output, so none is claimed.
  if (omitted)
    return {
      output,
      outputBytes: omitted.bytes,
      outputTruncated: true,
      outputDigest: null,
    };
  return {
    output,
    outputBytes: bytes,
    outputTruncated: bytes > MAX_OUTPUT,
    outputDigest: digest(value),
  };
}

function canonicalStatus(
  value: unknown,
  fallback: "running" | "completed" | "failed" | "cancelled" | "interrupted",
): "running" | "completed" | "failed" | "cancelled" | "interrupted" {
  const status = text(value).toLowerCase().replaceAll("_", "-");
  if (status === "completed" || status === "success") return "completed";
  if (status === "failed" || status === "error") return "failed";
  if (status === "cancelled" || status === "canceled") return "cancelled";
  if (status === "interrupted" || status === "aborted") return "interrupted";
  if (status === "running" || status === "pending" || status === "in-progress")
    return "running";
  return fallback;
}

function planStepStatus(
  value: unknown,
): "pending" | "in_progress" | "completed" | "blocked" {
  const status = text(value)
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replaceAll("-", "_");
  if (
    status === "in_progress" ||
    status === "completed" ||
    status === "blocked"
  )
    return status;
  if (status === "failed" || status === "error") return "blocked";
  return "pending";
}

function operationFromActions(
  item: Record<string, unknown>,
): "read" | "search" | "list" | "execute" | "edit" | "unknown" {
  const action = record(
    Array.isArray(item.commandActions) ? item.commandActions[0] : undefined,
  );
  const kind = text(action.type).toLowerCase();
  if (kind === "read") return "read";
  if (kind === "search") return "search";
  if (kind === "listfiles") return "list";
  return text(item.command) ? "execute" : "unknown";
}

function executionPayload(
  item: Record<string, unknown>,
  status: string,
): Record<string, unknown> {
  const id = safeId(text(item.id), "execution");
  const output = text(item.aggregatedOutput, text(item.output));
  const action = record(
    Array.isArray(item.commandActions) ? item.commandActions[0] : undefined,
  );
  const target = text(action.path) || null;
  return {
    schema: "paperclip.tool.execution.v1",
    executionId: id,
    transport:
      text(item.type) === "mcpToolCall"
        ? "mcp"
        : text(item.type) === "dynamicToolCall"
          ? "dynamic"
          : "process",
    operation: text(item.type).includes("ToolCall")
      ? "unknown"
      : operationFromActions(item),
    name: text(item.tool, text(item.command)) || null,
    target:
      target?.startsWith("/") || target?.split("/").includes("..")
        ? null
        : target,
    namespace: text(item.server, text(item.namespace)) || null,
    readOnly: typeof item.readOnlyHint === "boolean" ? item.readOnlyHint : null,
    status,
    durationMs: integer(item.durationMs),
    exitCode: integer(item.exitCode),
    progress: null,
    ...boundedOutput(output),
  };
}

function turnPlanPayload(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const plan = Array.isArray(params.plan) ? params.plan : [];
  const steps = plan.slice(0, 256).flatMap((entry, index) => {
    const step = record(entry);
    const body = text(step.step).trim().slice(0, 4000);
    return body
      ? [
          {
            stepId: `step-${index + 1}`,
            body,
            status: planStepStatus(step.status),
          },
        ]
      : [];
  });
  const planComplete =
    steps.length > 0 && steps.every((step) => step.status === "completed");
  const planId = safeId(text(params.turnId), "turn-plan");
  const revision = Number(params.revision);
  return {
    schema: "paperclip.plan.updated.v1",
    planId,
    revision: Number.isSafeInteger(revision) && revision > 0 ? revision : 1,
    explanation: text(params.explanation).slice(0, 4000) || null,
    steps,
    complete: planComplete,
    syncStatus: "not_applicable",
    documentRevision: null,
  };
}

// Matches the provider-event schema; keeps the event under the 256 KiB payload cap.
/** Same registered Symbol as `RUNNERD_CANONICAL_ITEM` in the Codex driver values. */
const RUNNERD_CANONICAL_ITEM_KEY = Symbol.for("paperclip.runnerd.canonical-item");

const PLAN_PROPOSAL_MAX_MARKDOWN = 60_000;

/**
 * A provider-authored proposed plan document. Unlike the `plan.updated`
 * checklist, a completed proposal is the candidate text for the issue's
 * durable Plan document and its approval gate.
 */
export function planProposalPayload(
  proposalId: string,
  status: "streaming" | "completed",
  markdown: string,
  source: "codex_plan_item" | "claude_exit_plan_mode",
): Record<string, unknown> {
  return {
    schema: "paperclip.plan.proposed.v1",
    proposalId,
    status,
    markdown: unwrapProposedPlan(markdown).slice(0, PLAN_PROPOSAL_MAX_MARKDOWN),
    source,
  };
}

/**
 * Splits a message around one `<proposed_plan>` block. The tags must sit on
 * their own lines outside fenced code, so quoting or documenting the tag never
 * creates a proposal.
 */
export function splitProposedPlanBlock(value: string): { plan: string | null; rest: string; unclosedStart: number | null } {
  const lines = value.split("\n");
  let fence: string | null = null;
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    // Fences are tracked inside the block too, so a fenced example tag in
    // the plan never opens or closes it.
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (marker) {
      fence = fence === null ? marker[0]! : (trimmed.startsWith(fence) ? null : fence);
      continue;
    }
    if (fence !== null) continue;
    if (start < 0 && /^<proposed_plan>$/i.test(trimmed)) start = index;
    else if (start >= 0 && /^<\/proposed_plan>$/i.test(trimmed)) {
      return {
        plan: lines.slice(start + 1, index).join("\n").trim(),
        rest: [...lines.slice(0, start), ...lines.slice(index + 1)].join("\n").trim(),
        unclosedStart: null,
      };
    }
  }
  // An opening tag outside fences that never closes: a cut-off preview.
  return {
    plan: null,
    rest: value,
    unclosedStart: start < 0 ? null : lines.slice(0, start).join("\n").length,
  };
}

/** Claude Code's ExitPlanMode plan, captured at its permission request. */
export function claudePlanProposalEvent(proposal: {
  toolCallId: string;
  markdown: string;
}): CanonicalProviderEvent {
  const itemId = safeId(proposal.toolCallId, "claude-plan-proposal");
  return {
    eventType: "plan.proposed",
    itemId,
    payload: planProposalPayload(itemId, "completed", proposal.markdown, "claude_exit_plan_mode"),
  };
}

/** Codex wraps plan-mode output in `<proposed_plan>` tags; keep only the document. */
function unwrapProposedPlan(markdown: string): string {
  // Only a wrapper around the whole document is removed. Literal tags inside
  // the plan (an inline or fenced example) stay part of its text.
  const trimmed = markdown.trim();
  const open = /^<proposed_plan>[ \t]*(?:\n|$)/i.exec(trimmed);
  if (!open) return trimmed;
  return trimmed.slice(open[0].length).replace(/(?:^|\n)[ \t]*<\/proposed_plan>[ \t]*$/i, "").trim();
}

function researchSources(
  item: Record<string, unknown>,
  researchId: string,
): Array<Record<string, unknown>> {
  if (!Array.isArray(item.results)) return [];
  return item.results.slice(0, 64).flatMap((value, index) => {
    const result = record(value);
    const url = text(result.url).slice(0, 8192);
    if (!url.startsWith("http://") && !url.startsWith("https://")) return [];
    const fallbackId = `${researchId}:source:${index + 1}`;
    return [
      {
        sourceId: safeId(
          text(result.ref_id, text(result.refId, fallbackId)),
          fallbackId,
        ),
        title: text(result.title, url).slice(0, 4000),
        url,
        snippet: text(result.snippet).slice(0, 4000) || null,
      },
    ];
  });
}

function codexDelegationStatus(
  raw: string,
  fallback: "running" | "waiting" | "completed" | "failed" | "interrupted" | "closed",
): "running" | "waiting" | "completed" | "failed" | "interrupted" | "closed" {
  switch (raw) {
    case "completed":
    case "done":
    case "succeeded":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "interrupted";
    case "closed":
      return "closed";
    case "waiting":
      return "waiting";
    case "inProgress":
    case "in_progress":
    case "running":
    case "pending":
    case "started":
      return "running";
    default:
      return fallback;
  }
}

function codexAgentPathSummary(agentPath: string): {
  role: string | null;
  summary: string | null;
} {
  const cleaned = agentPath
    .trim()
    .replace(/^\/root\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!cleaned) return { role: null, summary: null };
  const segments = cleaned.split("/").filter(Boolean);
  const last = segments.at(-1) ?? cleaned;
  return {
    role: last.slice(0, 160) || null,
    summary: cleaned.slice(0, 4000) || null,
  };
}

function codexCollabFallbackChildStatus(
  action: "spawn" | "message" | "resume" | "wait" | "close",
  callStatus: "running" | "waiting" | "completed" | "failed" | "interrupted" | "closed",
  completed: boolean,
): "running" | "waiting" | "completed" | "failed" | "interrupted" | "closed" {
  if (callStatus === "failed" || callStatus === "interrupted") return callStatus;
  if (action === "close") return completed ? "closed" : "running";
  if (action === "wait") return completed ? "running" : "waiting";
  return "running";
}

function codexDelegationEventType(
  action: "spawn" | "message" | "resume" | "wait" | "close",
  status: "running" | "waiting" | "completed" | "failed" | "interrupted" | "closed",
): "delegation.started" | "delegation.updated" | "delegation.completed" {
  if (status === "running") {
    return action === "spawn" ? "delegation.started" : "delegation.updated";
  }
  if (status === "waiting") return "delegation.updated";
  return "delegation.completed";
}

const MAX_CODEX_SUBAGENT_METADATA = 4_096;

function mergeCodexSubagentMetadata(
  store: Map<string, CodexSubagentMetadata> | undefined,
  childId: string,
  incoming: {
    role?: string | null;
    model?: string | null;
    summary?: string | null;
    prompt?: string | null;
    activitySummary?: string | null;
    result?: string | null;
    childTurnId?: string | null;
    resetTurnProgress?: boolean;
  },
): CodexSubagentMetadata {
  const existing = store?.get(childId);
  const childTurnChanged = Boolean(
    incoming.childTurnId &&
      existing?.lastChildTurnId &&
      existing.lastChildTurnId !== incoming.childTurnId,
  );
  const resetTurn = incoming.resetTurnProgress === true || childTurnChanged;
  const merged: CodexSubagentMetadata = {
    role: incoming.role || existing?.role || null,
    model: incoming.model || existing?.model || null,
    summary: incoming.summary || existing?.summary || null,
    prompt: incoming.prompt || existing?.prompt || null,
    activitySummary:
      incoming.activitySummary || (resetTurn ? null : existing?.activitySummary) || null,
    result: incoming.result || (resetTurn ? null : existing?.result) || null,
    lastChildTurnId: incoming.childTurnId || (incoming.resetTurnProgress ? null : existing?.lastChildTurnId) || null,
    reasoningItemId: resetTurn ? null : (existing?.reasoningItemId ?? null),
    reasoningSummaryBuffer: resetTurn ? "" : (existing?.reasoningSummaryBuffer ?? ""),
  };
  if (store && (existing !== undefined || store.size < MAX_CODEX_SUBAGENT_METADATA)) {
    store.set(childId, merged);
  }
  return merged;
}

function codexReasoningSummaryText(item: Record<string, unknown>): string {
  if (Array.isArray(item.summary)) {
    const joined = item.summary
      .map((part) => (typeof part === "string" ? part : text(record(part).text)))
      .filter((part) => part.length > 0)
      .join("\n\n")
      .trim();
    if (joined) return joined.slice(0, 4000);
  }
  return text(item.text).trim().slice(0, 4000);
}

function codexDelegationChildPayload(
  childId: string,
  status: "running" | "waiting" | "completed" | "failed" | "interrupted" | "closed",
  meta: CodexSubagentMetadata,
): Record<string, unknown> {
  const includeResult =
    meta.result && status !== "running" && status !== "waiting";
  return {
    childId,
    role: meta.role,
    model: meta.model,
    status,
    summary: meta.summary,
    activitySummary: meta.activitySummary,
    ...(meta.prompt ? { prompt: meta.prompt } : {}),
    ...(includeResult ? { result: meta.result } : {}),
  };
}

function codexDelegationEvents(
  item: Record<string, unknown>,
  itemId: string,
  completed: boolean,
  subagents?: Map<string, CodexSubagentMetadata>,
): CanonicalProviderEvent[] {
  if (text(item.type) === "subAgentActivity") {
    const agentThreadId = text(item.agentThreadId);
    const delegationId = safeId(agentThreadId, itemId);
    const childStatus = codexDelegationStatus(
      text(item.kind),
      completed ? "completed" : "running",
    );
    const eventType = codexDelegationEventType("spawn", childStatus);
    const { role, summary: pathSummary } = codexAgentPathSummary(text(item.agentPath));
    const promptText = text(item.prompt).slice(0, 4000) || null;
    const summary =
      (text(item.summary) || pathSummary || promptText || role)?.slice(0, 4000) ?? null;
    const model = text(item.model).slice(0, 240) || null;
    const activitySummary =
      text(item.activitySummary, text(item.message)).slice(0, 4000) || null;
    const resultText = text(item.result).slice(0, 4000) || null;
    const merged = agentThreadId
      ? mergeCodexSubagentMetadata(subagents, delegationId, {
          role,
          model,
          summary,
          prompt: promptText,
          activitySummary,
          result: resultText,
          resetTurnProgress: childStatus === "running" && !completed,
        })
      : null;
    // Codex emits both item/started and item/completed for each subAgentActivity
    // phase (kind:"started" and kind:"completed"). Emit once per transition.
    if (childStatus === "running" && completed) return [];
    if (childStatus !== "running" && !completed) return [];
    const children = merged
      ? [codexDelegationChildPayload(delegationId, childStatus, merged)]
      : [];
    return [
      {
        eventType,
        payload: {
          schema: "paperclip.delegation.v1",
          delegationId,
          action: "spawn",
          status: childStatus,
          children,
        },
        itemId: delegationId,
      },
    ];
  }

  const tool = text(item.tool, "spawnAgent");
  const action: "spawn" | "message" | "resume" | "wait" | "close" =
    tool === "sendInput"
      ? "message"
      : tool === "resumeAgent"
        ? "resume"
        : tool === "closeAgent"
          ? "close"
          : tool === "wait"
            ? "wait"
            : "spawn";
  const callStatus = codexDelegationStatus(
    text(item.status),
    completed ? "completed" : "running",
  );
  const fallbackChildStatus = codexCollabFallbackChildStatus(
    action,
    callStatus,
    completed,
  );
  const itemPrompt = text(item.prompt).slice(0, 4000) || null;
  const itemModel = text(item.model).slice(0, 240) || null;
  const agentsStates = record(item.agentsStates);
  const childIds: string[] = [];
  const seen = new Set<string>();
  const pushChildId = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed) || childIds.length >= 64) return;
    seen.add(trimmed);
    childIds.push(trimmed);
  };
  if (Array.isArray(item.receiverThreadIds)) {
    for (const id of item.receiverThreadIds) pushChildId(id);
  }
  for (const id of Object.keys(agentsStates)) pushChildId(id);

  if (childIds.length === 0) {
    if (action === "wait") return [];
    return [
      {
        eventType: completed ? "delegation.completed" : "delegation.started",
        payload: {
          schema: "paperclip.delegation.v1",
          delegationId: itemId,
          action,
          status: callStatus,
          children: [],
        },
        itemId,
      },
    ];
  }

  return childIds.map((rawId) => {
    const state = record(agentsStates[rawId]);
    const childId = safeId(rawId, "codex-child");
    const childStatus = codexDelegationStatus(
      text(state.status),
      fallbackChildStatus,
    );
    const merged = mergeCodexSubagentMetadata(subagents, childId, {
      role: text(state.role, text(state.nickname)).slice(0, 160) || null,
      model: text(state.model, itemModel ?? "").slice(0, 240) || null,
      summary: text(state.summary, itemPrompt ?? "").slice(0, 4000) || null,
      activitySummary:
        text(state.activitySummary, text(state.message)).slice(0, 4000) || null,
      prompt: itemPrompt,
      result: text(state.result).slice(0, 4000) || null,
      resetTurnProgress:
        (action === "spawn" || action === "message" || action === "resume") &&
        childStatus === "running",
    });
    const child = codexDelegationChildPayload(childId, childStatus, merged);
    return {
      eventType: codexDelegationEventType(action, childStatus),
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: childId,
        action,
        status: childStatus,
        children: [child],
      },
      itemId: childId,
    };
  });
}

/**
 * Maps Codex descendant-thread notifications (`threadId !== rootThreadId`) into
 * nested canonical tool executions (`parentItemId: <childThreadId>`) and
 * delegation progress/result updates without granting root turn authority.
 */
export function canonicalProviderEventsFromCodexDescendant(
  method: string,
  paramsValue: unknown,
  context: CanonicalProviderEventContext = {},
): CanonicalProviderEvent[] {
  const params = record(paramsValue);
  const childThreadId = text(params.threadId, text(record(params.thread).id));
  if (!childThreadId) return [];
  const delegationId = safeId(childThreadId, "codex-child");
  const childTurnId = text(params.turnId, text(record(params.turn).id)) || null;
  const item = record(params.item);
  const type = text(item.type);

  if (
    ((method === "item/started" || method === "item/completed") &&
      (type === "commandExecution" || type === "fileChange" || type === "mcpToolCall")) ||
    method === "item/commandExecution/outputDelta" ||
    method === "item/mcpToolCall/progress"
  ) {
    return canonicalProviderEventsFromCodex(method, params, {
      workingDirectory: context.workingDirectory,
    })
      .filter((event) => event.eventType.startsWith("tool.execution."))
      .map((event) => ({
        ...event,
        payload: {
          ...event.payload,
          parentItemId: delegationId,
        },
      }));
  }

  if (method === "item/completed" && type === "agentMessage") {
    const messageText = text(item.text).trim().slice(0, 4000);
    if (!messageText) return [];
    const phase = text(item.phase);
    if (phase === "final_answer") {
      const merged = mergeCodexSubagentMetadata(context.codexSubagents, delegationId, {
        result: messageText,
        childTurnId,
      });
      return [
        {
          eventType: "delegation.completed",
          payload: {
            schema: "paperclip.delegation.v1",
            delegationId,
            action: "spawn",
            status: "completed",
            children: [codexDelegationChildPayload(delegationId, "completed", merged)],
          },
          itemId: delegationId,
        },
      ];
    }
    if (phase === "commentary" || phase === "") {
      const merged = mergeCodexSubagentMetadata(context.codexSubagents, delegationId, {
        activitySummary: messageText,
        childTurnId,
      });
      return [
        {
          eventType: "delegation.updated",
          payload: {
            schema: "paperclip.delegation.v1",
            delegationId,
            action: "spawn",
            status: "running",
            children: [codexDelegationChildPayload(delegationId, "running", merged)],
          },
          itemId: delegationId,
        },
      ];
    }
    return [];
  }

  if (method === "item/reasoning/summaryPartAdded") {
    if (typeof params.summaryIndex === "number" && params.summaryIndex > 0) {
      const existing = context.codexSubagents?.get(delegationId);
      if (existing && existing.reasoningSummaryBuffer.length > 0 && existing.reasoningSummaryBuffer.length < 4000) {
        existing.reasoningSummaryBuffer = `${existing.reasoningSummaryBuffer}\n\n`.slice(0, 4000);
      }
    }
    return [];
  }

  if (method === "item/reasoning/summaryTextDelta") {
    const delta = text(params.delta);
    if (!delta) return [];
    const itemId = text(params.itemId) || null;
    let activitySummary: string;
    if (context.codexSubagents) {
      const entry = mergeCodexSubagentMetadata(context.codexSubagents, delegationId, {
        childTurnId,
      });
      if (itemId !== null && entry.reasoningItemId !== itemId) {
        entry.reasoningItemId = itemId;
        entry.reasoningSummaryBuffer = "";
      }
      entry.reasoningSummaryBuffer = `${entry.reasoningSummaryBuffer}${delta}`.slice(0, 4000);
      activitySummary = entry.reasoningSummaryBuffer.trim().slice(0, 4000);
    } else {
      activitySummary = delta.trim().slice(0, 4000);
    }
    if (!activitySummary) return [];
    const merged = mergeCodexSubagentMetadata(context.codexSubagents, delegationId, {
      activitySummary,
      childTurnId,
    });
    return [
      {
        eventType: "delegation.updated",
        payload: {
          schema: "paperclip.delegation.v1",
          delegationId,
          action: "spawn",
          status: "running",
          children: [codexDelegationChildPayload(delegationId, "running", merged)],
        },
        itemId: delegationId,
      },
    ];
  }

  if (method === "item/completed" && type === "reasoning") {
    const existing = context.codexSubagents?.get(delegationId);
    const summaryText =
      codexReasoningSummaryText(item) ||
      existing?.reasoningSummaryBuffer.trim().slice(0, 4000) ||
      "";
    if (existing) {
      existing.reasoningSummaryBuffer = "";
      existing.reasoningItemId = null;
    }
    if (!summaryText) return [];
    const merged = mergeCodexSubagentMetadata(context.codexSubagents, delegationId, {
      activitySummary: summaryText,
      childTurnId,
    });
    return [
      {
        eventType: "delegation.updated",
        payload: {
          schema: "paperclip.delegation.v1",
          delegationId,
          action: "spawn",
          status: "running",
          children: [codexDelegationChildPayload(delegationId, "running", merged)],
        },
        itemId: delegationId,
      },
    ];
  }

  return [];
}

/** Maps qualified Codex app-server notifications to bounded canonical PRP events. */
export function canonicalProviderEventsFromCodex(
  method: string,
  paramsValue: unknown,
  context: CanonicalProviderEventContext = {},
): CanonicalProviderEvent[] {
  const params = record(paramsValue);
  const item = record(params.item);
  const type = text(item.type);
  const itemId = safeId(text(item.id, text(params.itemId)), "provider-item");
  const completed = method === "item/completed";
  if (method === "warning" && params.classification === "unrelated_information") {
    const boundedField = (key: string, limit: number) => {
      if (typeof params[key] !== "string") return null;
      const characters = [...redactCodexDiagnostic(params[key])];
      const marker = "…[truncated]";
      return characters.length <= limit
        ? characters.join("")
        : characters.slice(0, limit - marker.length).join("") + marker;
    };
    return [{
      eventType: "harness.diagnostic",
      itemId,
      payload: {
        code: "codex_unrelated_information",
        classification: "unrelated_information",
        providerMethod: boundedField("providerMethod", 160),
        expectedThreadId: boundedField("expectedThreadId", 256),
        receivedThreadId: boundedField("receivedThreadId", 256),
        expectedTurnId: boundedField("expectedTurnId", 256),
        receivedTurnId: boundedField("receivedTurnId", 256),
      },
    }];
  }
  if (method === "mcpServer/startupStatus/updated") {
    // Only a failed start is user-facing: the agent then runs without that
    // server's tools. starting/ready/cancelled stay in the raw run log.
    if (params.status !== "failed") return [];
    const serverName = [...text(params.name).trim()].slice(0, 160).join("") || "An";
    const failureReason = text(params.failureReason);
    // Codex wraps the reason in sentences that repeat what the notice already
    // says: "MCP client for `github` failed to start: MCP startup failed: <reason>".
    const error = redactCodexDiagnostic(text(params.error))
      .trim()
      .replace(/^MCP client for `[^`]*` failed to start:\s*/i, "")
      .replace(/^MCP startup failed:\s*/i, "")
      .trim();
    const reason = failureReason === "reauthenticationRequired"
      ? "needs re-authentication"
      : error;
    const noticeId = safeId(`mcp-startup:${serverName}`, "mcp-startup");
    return [{
      eventType: "provider.notice.recorded",
      itemId: noticeId,
      payload: {
        schema: "paperclip.provider.notice.v1",
        noticeId,
        severity: "warning",
        category: "mcp_server_startup_failed",
        scope: "session",
        recoverable: true,
        userActionable: true,
        summary: `${serverName} MCP server failed to start${reason ? `: ${reason}` : ""}`.slice(0, 4000),
        details: [
          { name: "server", value: serverName },
          ...(reason ? [{ name: "reason", value: reason.slice(0, 4000) }] : []),
          ...(failureReason ? [{ name: "failureReason", value: failureReason.slice(0, 160) }] : []),
        ],
      },
    }];
  }
  if (method === "turn/plan/updated") {
    const turnPlanId = safeId(text(params.turnId), "turn-plan");
    return [
      {
        eventType: "plan.updated",
        payload: turnPlanPayload(params),
        itemId: turnPlanId,
      },
    ];
  }
  // Codex plan mode turns a `<proposed_plan>` block into its own plan item;
  // agents can also write the block in an ordinary message to ask for plan
  // approval, so read it there as well.
  // On the runnerd path Rust already emitted the proposal from the full item;
  // its forwarded item text is a short display preview and must not repeat it.
  const runnerdCanonical = (item as Record<PropertyKey, unknown>)[RUNNERD_CANONICAL_ITEM_KEY] === true;
  if (!runnerdCanonical && completed && type === "agentMessage" && (!text(item.phase) || text(item.phase) === "final_answer")) {
    const { plan } = splitProposedPlanBlock(text(item.text));
    if (plan) {
      return [{ eventType: "plan.proposed", payload: planProposalPayload(itemId, "completed", plan, "codex_plan_item"), itemId }];
    }
  }
  if (!runnerdCanonical && (method === "item/started" || completed) && type === "plan") {
    return [
      {
        eventType: "plan.proposed",
        payload: planProposalPayload(
          itemId,
          completed ? "completed" : "streaming",
          completed ? text(item.text) : "",
          "codex_plan_item",
        ),
        itemId,
      },
    ];
  }
  if (
    (method === "item/started" || completed) &&
    ["commandExecution", "mcpToolCall", "dynamicToolCall"].includes(type)
  ) {
    return [
      {
        eventType: completed
          ? "tool.execution.completed"
          : "tool.execution.started",
        payload: executionPayload(
          item,
          completed ? canonicalStatus(item.status, "completed") : "running",
        ),
        itemId,
      },
    ];
  }
  if ((method === "item/started" || completed) && type === "fileChange") {
    // The workspace-change projection keeps the whole-turn view; the edit row
    // carries this one patch so each change can be reviewed where it happened.
    const fileChanges = toolFileChangesFromCodexChanges(item.changes, context.workingDirectory);
    const status = completed ? canonicalStatus(item.status, "completed") : "running";
    return [
      {
        eventType: completed ? "tool.execution.completed" : "tool.execution.started",
        payload: {
          schema: "paperclip.tool.execution.v1",
          executionId: itemId,
          transport: "builtin",
          operation: "edit",
          name: "apply_patch",
          target: fileChanges?.[0]?.path ?? null,
          namespace: null,
          readOnly: false,
          status,
          durationMs: null,
          exitCode: null,
          progress: null,
          ...boundedOutput(""),
          ...(fileChanges ? { fileChanges } : {}),
        },
        itemId,
      },
    ];
  }
  if (
    method === "item/commandExecution/outputDelta" ||
    method === "item/mcpToolCall/progress"
  ) {
    const delta = text(params.delta, text(params.message));
    return [
      {
        eventType: "tool.execution.progressed",
        payload: {
          ...executionPayload(
            { ...item, id: itemId, output: delta },
            "running",
          ),
          progress: delta.slice(0, 4000) || null,
        },
        itemId,
      },
    ];
  }
  if ((method === "item/started" || completed) && type === "webSearch") {
    const action = record(item.action);
    const actionType = text(action.type, "other")
      .replace("openPage", "open_page")
      .replace("findInPage", "find_in_page");
    const url = text(action.url) || null;
    return [
      {
        eventType: completed ? "research.completed" : "research.started",
        payload: {
          schema: "paperclip.research.v1",
          researchId: itemId,
          action: actionType,
          status: completed ? "completed" : "running",
          query: text(item.query, text(action.query)) || null,
          url:
            url?.startsWith("http://") || url?.startsWith("https://")
              ? url
              : null,
          pattern: text(action.pattern) || null,
          sources: completed ? researchSources(item, itemId) : [],
        },
        itemId,
      },
    ];
  }
  if (
    (method === "item/started" || completed) &&
    (type === "collabAgentToolCall" || type === "subAgentActivity")
  ) {
    return codexDelegationEvents(item, itemId, completed, context.codexSubagents);
  }
  if (method === "model/rerouted") {
    return [
      {
        eventType: "model.route.changed",
        payload: {
          schema: "paperclip.model.route_changed.v1",
          routeId: safeId(text(params.turnId), "model-route"),
          provider: "openai",
          requestedModel: text(params.fromModel, "unknown"),
          fromModel: text(params.fromModel) || null,
          effectiveModel: text(params.toModel, "unknown"),
          reason: text(params.reason, "provider reroute").slice(0, 4000),
        },
        itemId,
      },
    ];
  }
  if (
    method === "model/verification" ||
    method === "model/safetyBuffering/updated"
  ) {
    return [
      {
        eventType: "model.verification.updated",
        payload: {
          schema: "paperclip.model.verification.v1",
          verificationId: safeId(text(params.turnId), "model-verification"),
          status: params.showBufferingUi === true ? "running" : "completed",
          classes: Array.isArray(params.verifications)
            ? params.verifications.slice(0, 32)
            : [],
          buffering: params.showBufferingUi === true,
          summary: Array.isArray(params.reasons)
            ? params.reasons.join("; ").slice(0, 4000)
            : null,
        },
        itemId,
      },
    ];
  }
  // A compaction item starts before the summary exists; only its completion
  // (or the legacy thread/compacted notification) marks the compaction.
  if (
    method === "thread/compacted" ||
    (method === "item/completed" && type === "contextCompaction")
  ) {
    return [
      {
        eventType: "context.compacted",
        payload: {
          schema: "paperclip.context.compacted.v1",
          compactionId: itemId,
          reason: "provider",
          preTokens: null,
          postTokens: null,
          sameSession: true,
        },
        itemId,
      },
    ];
  }
  if ((method === "item/started" || completed) && type === "imageView") {
    const path = text(item.path).replaceAll("\\", "/");
    return [
      {
        eventType: "artifact.viewed",
        payload: {
          schema: "paperclip.artifact.viewed.v1",
          artifactId: itemId,
          reference:
            path.startsWith("/") || path.split("/").includes("..")
              ? null
              : path,
          mediaType: "image/*",
          title: null,
        },
        itemId,
      },
    ];
  }
  if ((method === "item/started" || completed) && type === "imageGeneration") {
    const path = text(item.savedPath).replaceAll("\\", "/");
    return [
      {
        eventType: "artifact.generated",
        payload: {
          schema: "paperclip.artifact.generated.v1",
          artifactId: itemId,
          status: completed ? text(item.status, "completed") : "running",
          reference:
            path.startsWith("/") || path.split("/").includes("..")
              ? null
              : path || null,
          mediaType: "image/*",
          registered: false,
          transparentBackground:
            typeof item.transparentBackground === "boolean"
              ? item.transparentBackground
              : null,
          failure: text(record(item.failure).message) || null,
        },
        itemId,
      },
    ];
  }
  if (
    (method === "item/started" || completed) &&
    (type === "enteredReviewMode" || type === "exitedReviewMode")
  ) {
    return [
      {
        eventType: "review.mode.changed",
        payload: {
          schema: "paperclip.review.mode_changed.v1",
          reviewId: itemId,
          state: type === "enteredReviewMode" ? "entered" : "exited",
          scope: text(item.review) || null,
        },
        itemId,
      },
    ];
  }
  if (method === "hook/started" || method === "hook/completed") {
    const payload = codexHookPayload(method, params.run, text(params.turnId));
    return [
      {
        eventType:
          method === "hook/started" ? "hook.started" : "hook.completed",
        payload,
        itemId: String(payload.hookId),
      },
    ];
  }
  if (completed && type === "agentMessage" && item.memoryCitation) {
    const citation = record(item.memoryCitation);
    const entries = Array.isArray(citation.entries) ? citation.entries : [];
    return entries
      .slice(0, 64)
      .map((entry, index) => ({
        eventType: "memory.citation.referenced" as const,
        payload: {
          schema: "paperclip.memory.citation.v1",
          citationId: `${itemId}:citation:${index + 1}`,
          messageItemId: itemId,
          label: text(record(entry).label, `Memory source ${index + 1}`).slice(
            0,
            4000,
          ),
          available: false,
          reference: null,
        },
        itemId: `${itemId}:citation:${index + 1}`,
      }));
  }
  if (
    method === "item/autoApprovalReview/started" ||
    method === "item/autoApprovalReview/completed"
  ) {
    const payload = codexSafetyReviewPayload(method, params);
    return [
      {
        eventType: method.endsWith("started")
          ? "safety.review.started"
          : "safety.review.completed",
        payload,
        itemId: String(payload.reviewId),
      },
    ];
  }
  if (method === "item/commandExecution/terminalInteraction") {
    return [
      {
        eventType: "terminal.input.sent",
        payload: {
          schema: "paperclip.terminal.input_sent.v1",
          executionId: safeId(text(params.itemId), "execution"),
          origin: "agent",
          inputClass: "text",
          byteCount: Buffer.byteLength(text(params.stdin)),
        },
        itemId: safeId(text(params.itemId), "execution"),
      },
    ];
  }
  if ((method === "item/started" || completed) && type === "sleep") {
    return [
      {
        eventType: completed ? "wait.completed" : "wait.started",
        payload: {
          schema: "paperclip.wait.v1",
          waitId: itemId,
          reason: "timer",
          status: completed ? "completed" : "running",
          plannedDurationMs: integer(item.durationMs),
          elapsedDurationMs: completed ? integer(item.durationMs) : null,
        },
        itemId,
      },
    ];
  }
  if (method === "error") return [codexErrorNotice(params, itemId)];
  if (
    [
      "warning",
      "guardianWarning",
      "deprecationNotice",
      "configWarning",
      "windows/worldWritableWarning",
    ].includes(method)
  ) {
    return [
      {
        eventType: "provider.notice.recorded",
        payload: {
          schema: "paperclip.provider.notice.v1",
          noticeId: safeId(
            `${method}:${text(params.code, "notice")}`,
            "provider-notice",
          ),
          severity: method === "error" ? "error" : "warning",
          category: method.replaceAll("/", "_").slice(0, 160),
          scope:
            method.includes("config") || method.includes("windows")
              ? "environment"
              : "turn",
          recoverable: method !== "error",
          // Provider severity does not establish a decision the task user can
          // make. Authentication, approval and model-choice actions have typed
          // admission paths; generic runtime notices remain diagnostics.
          userActionable: false,
          summary: [params.summary, params.message, params.details]
            .map((value) => text(value).trim())
            .find(Boolean)?.slice(0, 4000) || "Provider notice",
        },
        itemId,
      },
    ];
  }
  return [];
}

/**
 * Codex app-server `error` notifications carry a `TurnError` under `error`
 * plus `willRetry`. A retried error is a transient status notice; only a
 * final error is fatal. Older shapes kept the text at the top level.
 */
function codexErrorNotice(
  params: Record<string, unknown>,
  itemId: string,
): CanonicalProviderEvent {
  const error = record(params.error);
  const willRetry = params.willRetry === true;
  const info = error.codexErrorInfo;
  const infoKind =
    typeof info === "string"
      ? info
      : Object.keys(record(info))[0] ?? "";
  const httpStatus = integer(record(record(info)[infoKind]).httpStatusCode);
  const summary = [error.message, params.summary, params.message, params.details]
    .map((value) => redactCodexDiagnostic(text(value).trim()))
    .find(Boolean)
    ?.slice(0, 4000);
  // Codex reports stream retries as "Reconnecting... {attempt}/{max}" with
  // the actual cause in additionalDetails.
  const attempt = /^Reconnecting\.\.\.\s*(\d+)\s*\/\s*(\d+)$/.exec(summary ?? "");
  const additional = redactCodexDiagnostic(text(error.additionalDetails).trim()).slice(0, 4000);
  const chipSummary = attempt && additional ? additional : summary;
  const details = [
    ...(attempt ? [{ name: "Attempt", value: attempt[1] }, { name: "Max attempts", value: attempt[2] }] : []),
    ...(infoKind ? [{ name: "Reason", value: infoKind.slice(0, 160) }] : []),
    ...(httpStatus !== null ? [{ name: "HTTP status", value: String(httpStatus) }] : []),
    ...(additional && additional !== chipSummary ? [{ name: "Additional details", value: additional }] : []),
  ];
  const turnId = text(params.turnId);
  return {
    eventType: "provider.notice.recorded",
    payload: {
      schema: "paperclip.provider.notice.v1",
      // Retries within one turn update one chip; the final error is its own row.
      noticeId: safeId(
        `error:${willRetry ? "retry" : "final"}:${turnId || text(params.code, "notice")}`,
        "provider-notice",
      ),
      severity: willRetry ? "warning" : "error",
      category: willRetry ? "provider_retry" : "error",
      scope: "turn",
      recoverable: willRetry,
      userActionable: false,
      summary: chipSummary || "Provider notice",
      ...(details.length > 0 ? { details } : {}),
    },
    itemId,
  };
}

function openCodeToolExitCode(
  part: Record<string, unknown>,
  state: Record<string, unknown>,
): number | null {
  const legacy = integer(state.exit);
  if (part.type !== "tool" || part.tool !== "bash" || state.status !== "completed") {
    return legacy;
  }
  const exit = integer(record(state.metadata).exit);
  if (exit === null) return legacy;
  return state.exit != null && legacy !== exit ? null : exit;
}

/** Maps documented OpenCode structured message parts. Unrecognized parts are deliberately unsupported. */
export function canonicalProviderEventsFromOpenCodePart(
  partValue: unknown,
  options?: { parentItemId?: string },
): CanonicalProviderEvent[] {
  const part = record(partValue);
  const type = text(part.type).toLowerCase();
  const itemId = safeId(
    text(part.id, text(part.callID, text(part.callId))),
    "opencode-part",
  );
  const state = record(part.state);
  const nativeStatus = text(state.status).toLowerCase().replaceAll("_", "-");
  const status = canonicalStatus(state.status, "running");
  if (["tool", "tool-call", "tool_call", "bash", "command"].includes(type)) {
    const toolStatus = status === "failed" && record(state.metadata).interrupted === true
      ? "interrupted"
      : status;
    const tool = canonicalOpenCodeDisplayToolName(
      text(part.tool, text(part.name, type)),
      text(part.callID, text(part.callId)),
    );
    if (["tool", "tool-call", "tool_call"].includes(type) && tool.toLowerCase() === "task") {
      return [openCodeTaskDelegationEvent(part, state, itemId, nativeStatus, status)];
    }
    // OpenCode places terminal tool failures in `state.error`, not `output`.
    // Preserve the bounded provider message so a failed row is actionable.
    const outputOwner: [Record<string, unknown>, string] | null =
      typeof state.output === "string"
        ? [state, "output"]
        : typeof part.output === "string"
          ? [part, "output"]
          : typeof state.error === "string"
            ? [state, "error"]
            : null;
    const output = outputOwner ? text(outputOwner[0][outputOwner[1]]) : "";
    const parentItemId = options?.parentItemId
      ? safeId(options.parentItemId, "opencode-part")
      : undefined;
    const payload = {
      schema: "paperclip.tool.execution.v1",
      executionId: itemId,
      transport:
        type === "tool" || type.includes("tool") ? "builtin" : "process",
      operation: /read/i.test(tool)
        ? "read"
        : /search|grep|find/i.test(tool)
          ? "search"
          : /list|glob/i.test(tool)
            ? "list"
            : /edit|write|patch/i.test(tool)
              ? "edit"
              : "execute",
      name: tool || null,
      target: null,
      namespace: null,
      readOnly: /read|search|grep|find|list|glob/i.test(tool),
      status: toolStatus,
      durationMs: integer(state.time),
      exitCode: openCodeToolExitCode(part, state),
      progress:
        toolStatus === "running" ? text(state.title).slice(0, 4000) || null : null,
      ...boundedOutput(
        output,
        outputOwner ? omittedProviderText(...outputOwner) : null,
      ),
      ...(parentItemId ? { parentItemId } : {}),
    };
    const eventType =
      nativeStatus === "pending"
        ? "tool.execution.started"
        : toolStatus === "running"
          ? "tool.execution.progressed"
          : "tool.execution.completed";
    return [{ eventType, payload, itemId }];
  }
  if (["websearch", "web_search"].includes(type)) {
    return [
      {
        eventType:
          status === "running" ? "research.progressed" : "research.completed",
        payload: {
          schema: "paperclip.research.v1",
          researchId: itemId,
          action: "search",
          status: status === "interrupted" ? "cancelled" : status,
          query: text(part.query) || null,
          url: null,
          pattern: null,
          sources: [],
        },
        itemId,
      },
    ];
  }
  if (["subtask", "task"].includes(type)) {
    return [openCodeTaskDelegationEvent(part, state, itemId, nativeStatus, status)];
  }
  if (["compaction", "context-compaction"].includes(type)) {
    return [
      {
        eventType: "context.compacted",
        payload: {
          schema: "paperclip.context.compacted.v1",
          compactionId: itemId,
          reason: "provider",
          preTokens: null,
          postTokens: null,
          sameSession: true,
        },
        itemId,
      },
    ];
  }
  return [];
}

function openCodeTaskResultText(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /<task_result>\s*([\s\S]*?)\s*<\/task_result>/i.exec(trimmed);
  const extracted = (match?.[1] ?? trimmed).trim();
  return extracted ? extracted.slice(0, 4000) : null;
}

function openCodeModelText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const obj = record(value);
  const modelId = text(obj.modelID, text(obj.modelId, text(obj.id))).trim();
  if (!modelId) return "";
  const providerId = text(obj.providerID, text(obj.providerId)).trim();
  return providerId && !modelId.startsWith(`${providerId}/`)
    ? `${providerId}/${modelId}`
    : modelId;
}

/** Normalizes OpenCode's builtin `task` tool call and `subtask` parts into `paperclip.delegation.v1`. */
function openCodeTaskDelegationEvent(
  part: Record<string, unknown>,
  state: Record<string, unknown>,
  itemId: string,
  nativeStatus: string,
  status: ReturnType<typeof canonicalStatus>,
): CanonicalProviderEvent {
  const input = record(state.input);
  const metadata = record(state.metadata);
  const childStatus =
    status === "failed" && metadata.interrupted === true
      ? "interrupted"
      : status === "cancelled"
        ? "interrupted"
        : status;
  const rawOutput =
    typeof state.output === "string"
      ? state.output
      : typeof part.output === "string"
        ? part.output
        : typeof state.error === "string"
          ? state.error
          : "";
  const role = text(input.subagent_type, text(input.subagentType, text(part.agent))).slice(0, 160) || null;
  const model =
    (
      openCodeModelText(input.model) ||
      openCodeModelText(metadata.model) ||
      openCodeModelText(part.model)
    ).slice(0, 160) || null;
  const summary = text(input.description, text(state.title, text(part.description))).slice(0, 4000) || null;
  const prompt = text(input.prompt, text(part.prompt)).slice(0, 4000) || null;
  const titleProgress = text(state.title).slice(0, 4000) || null;
  const activitySummary =
    childStatus === "running" && titleProgress && titleProgress !== summary
      ? titleProgress
      : null;
  return {
    eventType:
      nativeStatus === "pending"
        ? "delegation.started"
        : childStatus === "running"
          ? "delegation.updated"
          : "delegation.completed",
    payload: {
      schema: "paperclip.delegation.v1",
      delegationId: itemId,
      action: "spawn",
      status: childStatus,
      children: [
        {
          childId: itemId,
          role,
          model,
          status: childStatus,
          summary,
          activitySummary,
          prompt,
          result: childStatus === "running" ? null : openCodeTaskResultText(rawOutput),
        },
      ],
    },
    itemId,
  };
}

/** Maps ACPX's bounded public runtime events; raw ACP JSON-RPC never enters PRP. */
export function canonicalProviderEventsFromAcpxRuntimeEvent(
  event: AcpRuntimeEventShape,
  fallbackItemId: string,
  turnId?: string,
  context: CanonicalProviderEventContext = {},
): CanonicalProviderEvent[] {
  // ACPX 0.22 reports a plan as a `status` event tagged `plan`.
  const planEntries = acpxPlanSnapshot(event);
  if (planEntries) event = { type: "plan", entries: planEntries } as AcpRuntimeEventShape;
  const runtimeType = text(record(event).type);
  if (
    !["text_delta", "status", "tool_call", "plan", "error", "done"].includes(
      runtimeType,
    )
  ) {
    return [
      {
        eventType: "provider.notice.recorded",
        payload: {
          schema: "paperclip.provider.notice.v1",
          noticeId: safeId(
            `${fallbackItemId}:${runtimeType || "unknown"}`,
            "acpx-unclassified-update",
          ),
          severity: "warning",
          category: `unclassified_acp_${runtimeType || "unknown"}`.slice(
            0,
            160,
          ),
          scope: "turn",
          recoverable: true,
          userActionable: false,
          summary:
            "The qualified ACP agent emitted an unclassified runtime update.",
        },
        itemId: fallbackItemId,
      },
    ];
  }
  const itemId = safeId(
    event.type === "tool_call"
      ? text(event.toolCallId, fallbackItemId)
      : event.type === "plan"
        ? text(turnId, fallbackItemId)
        : fallbackItemId,
    "acpx-item",
  );
  if (event.type === "plan") {
    const steps = (event.entries ?? [])
      .slice(0, 256)
      .flatMap((entry, index) => {
        const body = entry.content.trim().slice(0, 4000);
        return body
          ? [
              {
                stepId: `step-${index + 1}`,
                body,
                status: planStepStatus(entry.status),
              },
            ]
          : [];
      });
    const complete =
      steps.length > 0 && steps.every((step) => step.status === "completed");
    return [
      {
        eventType: "plan.updated",
        payload: {
          schema: "paperclip.plan.updated.v1",
          planId: safeId(text(turnId, fallbackItemId), "turn-plan"),
          revision: 1,
          explanation: null,
          steps,
          complete,
          syncStatus: "not_applicable",
          documentRevision: null,
        },
        itemId,
      },
    ];
  }
  if (event.type === "tool_call") {
    const status = canonicalStatus(event.status, "running");
    const subagents = (event as AcpxSubagentAnnotations).paperclipSubagents;
    if (subagents?.length) {
      return subagents.map((entry) =>
        acpxSubagentDelegationEvent(event, entry, status, itemId),
      );
    }
    const subagent = (event as AcpxSubagentAnnotations).paperclipSubagent;
    const settlesSeparateDelegation =
      subagent?.delegationId !== undefined &&
      safeId(subagent.delegationId, itemId) !== itemId;
    if (subagent && !settlesSeparateDelegation) {
      return [acpxSubagentDelegationEvent(event, subagent, status, itemId)];
    }
    const settledSubagents = (event as AcpxSubagentAnnotations).paperclipSettledSubagents;
    const settledEvents = settledSubagents?.length
      ? settledSubagents.map((settled) =>
          acpxSubagentDelegationEvent(
            { ...event, tag: "tool_call_update", toolCallId: settled.toolCallId },
            settled.subagent,
            canonicalStatus(settled.subagent.state, "completed"),
            safeId(settled.toolCallId, "acpx-item"),
          ),
        )
      : [];
    if ((event as AcpxSubagentAnnotations).paperclipSuppressToolExecution === true) {
      return settledEvents;
    }
    const parentToolCallId = (event as AcpxSubagentAnnotations).paperclipParentToolCallId;
    const output =
      typeof event.rawOutput === "string"
        ? event.rawOutput
        : event.rawOutput === undefined
          ? ""
          : JSON.stringify(event.rawOutput);
    const detail = boundedToolDetail(event.paperclipToolDetail) ?? {};
    const title = isGenericAcpToolName(event.title)
      ? ""
      : text(event.title).trim();
    // The native tool name ("Bash", "Write", "mcp__server__tool") beats the
    // display title, which is free text such as "Terminal" or a command line.
    const nativeName = detail.toolName ?? title;
    const mcp = acpxMcpToolIdentity(nativeName);
    const name = mcp?.name ?? nativeName;
    const operation = acpxToolOperation(event.kind, name);
    const inputPath = acpxToolInputPath(event);
    // ACP `diff` content: Claude Edit/Write send old/new text at tool_use time
    // and a hunk-exact replacement after the edit lands.
    const fileChanges = toolFileChangesFromAcpContent(
      event.content,
      event.locations,
      context.workingDirectory,
    );
    const payload = {
      schema: "paperclip.tool.execution.v1",
      executionId: itemId,
      transport: mcp ? "mcp" : "builtin",
      operation,
      name: name || null,
      target:
        safeAcpLocation(event.locations?.[0]) ??
        fileChanges?.[0]?.path ??
        (inputPath ? safeAcpLocation({ path: inputPath }) : null),
      namespace: mcp?.namespace ?? null,
      readOnly: ["read", "search", "list"].includes(operation),
      ...(Object.prototype.hasOwnProperty.call(event, "rawInput")
        ? { inputUpdated: event.rawInput !== undefined }
        : typeof event.inputUpdated === "boolean"
          ? { inputUpdated: event.inputUpdated }
          : {}),
      status,
      durationMs: status === "running" ? null : (detail.durationMs ?? null),
      exitCode: status === "running" ? null : (detail.exitCode ?? null),
      progress:
        status === "running" ? text(event.text).slice(0, 4000) || null : null,
      ...(detail.subject ? { subject: detail.subject } : {}),
      ...(detail.description ? { description: detail.description } : {}),
      ...(detail.blockedReason ? { blockedReason: detail.blockedReason } : {}),
      ...boundedOutput(output),
      ...(parentToolCallId
        ? { parentItemId: safeId(parentToolCallId, "acpx-item") }
        : {}),
      ...(fileChanges ? { fileChanges } : {}),
    };
    const terminal = status !== "running";
    const toolExecutionEvent: CanonicalProviderEvent = {
      eventType: terminal
        ? "tool.execution.completed"
        : event.tag === "tool_call"
          ? "tool.execution.started"
          : "tool.execution.progressed",
      payload,
      itemId,
    };
    if (subagent && settlesSeparateDelegation) {
      return [
        toolExecutionEvent,
        acpxSubagentDelegationEvent(event, subagent, status, itemId),
        ...settledEvents,
      ];
    }
    return [toolExecutionEvent, ...settledEvents];
  }
  const claudeHook = claudeHookCanonicalEvent(event);
  if (claudeHook) return [claudeHook];
  if (event.type === "status" && event.tag === "current_mode_update") {
    const statusText = text(event.text);
    const state = /review|plan/i.test(statusText) ? "entered" : "exited";
    return [
      {
        eventType: "review.mode.changed",
        payload: {
          schema: "paperclip.review.mode_changed.v1",
          reviewId: itemId,
          state,
          scope: statusText.slice(0, 4000) || null,
        },
        itemId,
      },
    ];
  }
  if (
    event.type === "status" &&
    event.tag &&
    ![
      "usage_update",
      "available_commands_update",
      "config_option_update",
      "session_info_update",
    ].includes(event.tag)
  ) {
    return [
      {
        eventType: "provider.notice.recorded",
        payload: {
          schema: "paperclip.provider.notice.v1",
          noticeId: itemId,
          severity: "info",
          category: `acp_${event.tag}`.slice(0, 160),
          scope: "turn",
          recoverable: true,
          userActionable: false,
          summary: text(event.text).slice(0, 4000) || "ACP provider update",
        },
        itemId,
      },
    ];
  }
  return [];
}

/** A delegated subagent call (Claude Agent/Task, Antigravity invoke_subagent/swarm) with one child. */
function acpxSubagentDelegationEvent(
  event: AcpRuntimeEventShape,
  subagent: AcpxSubagentIdentity,
  status: ReturnType<typeof canonicalStatus>,
  itemId: string,
): CanonicalProviderEvent {
  const delegationId = subagent.delegationId ? safeId(subagent.delegationId, itemId) : itemId;
  // An async subagent outlives its tool call; its own state wins.
  const childStatus =
    subagent.state ??
    (status === "running"
      ? "running"
      : status === "completed"
        ? "completed"
        : status === "failed"
          ? "failed"
          : "interrupted");
  const active = childStatus === "running" || childStatus === "waiting";
  return {
    eventType: active
      ? event.tag === "tool_call"
        ? "delegation.started"
        : "delegation.updated"
      : "delegation.completed",
    payload: {
      schema: "paperclip.delegation.v1",
      delegationId,
      action: "spawn",
      status: childStatus,
      children: [
        {
          childId: delegationId,
          role: subagent.role,
          model: subagent.model,
          status: childStatus,
          summary: subagent.description,
          activitySummary: active ? subagent.progress : null,
          prompt: subagent.prompt,
          result: active ? null : subagent.result,
        },
      ],
    },
    itemId: delegationId,
  };
}

export function canonicalOpenCodeDisplayToolName(
  value: string,
  callId = "",
): string {
  let name = value.trim();
  // Some OpenRouter models ask OpenCode for a function using a qualified
  // `callID` while OpenCode reports the display tool as `unknown`. Recover
  // only this documented, structured prefix; opaque provider call IDs remain
  // opaque and continue to display as unknown.
  if (!name || name === "unknown" || name === "tool") {
    const qualified = /^functions[./:_-]([^:/.]+)(?::\d+)?$/i.exec(
      callId.trim(),
    );
    if (qualified?.[1]) name = qualified[1];
  }
  // OpenCode exposes MCP tools as `<server>_<tool>`. Paperclip's semantic
  // tools already carry the paperclip prefix, producing names such as
  // `paperclip_paperclip_finish` in native events. Keep the transport-native
  // name in the raw trace, while presenting the stable protocol operation.
  while (name.startsWith("paperclip_paperclip_")) {
    name = name.slice("paperclip_".length);
  }
  return name;
}

function safeAcpLocation(value: unknown): string | null {
  const location = record(value);
  const raw = text(location.path, text(location.uri)).replaceAll("\\", "/");
  if (
    !raw ||
    raw.startsWith("/") ||
    raw.split("/").includes("..") ||
    /^[a-z]+:\/\//i.test(raw)
  )
    return null;
  return raw.slice(0, 4000);
}

export function providerFamilyCapabilities(
  availability: Partial<Record<ProviderEventFamily, ProviderEventAvailability>>,
): TypedEventFamilyCapability[] {
  return PROVIDER_EVENT_FAMILIES.map((family) => ({
    family,
    version: 1,
    availability: availability[family] ?? "unsupported",
    detailLevel:
      availability[family] === "available" ? "structured" : "summary",
  }));
}
