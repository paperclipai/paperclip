import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MAX_JSON_BYTES = 256 * 1024;
const MAX_JSONL_CHUNK_BYTES = 128 * 1024;
const MAX_JSONL_LINES_PER_READ = 256;
const MAX_SQLITE_ROWS = 128;
const MAX_SUBAGENT_FILES = 64;
const MAX_TEXT_CHARS = 4_000;
const SQLITE_BUSY_TIMEOUT_MS = 50;

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CHILD_TOOL_CALL_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SECRET_PATTERNS = [
  /ya29\.[A-Za-z0-9._-]+/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
];
const PRIVATE_STATE_PATH = /(?:\/|\\)[^\s"'`]*antigravity-(?:home|cli|acp)(?:\/|\\)[^\s"'`]*/gi;

export interface ParsedAntigravityChildToolCallId {
  childConversationId: string;
  callId: string;
}

export interface AntigravitySwarmMemberSnapshot {
  name: string;
  conversationId: string | null;
  model: string | null;
  role: string | null;
  wakeMode: string | null;
  phase: string | null;
  killed: boolean;
  lastReadSeq: number | null;
}

export interface AntigravitySwarmMembersSnapshot {
  title: string | null;
  members: AntigravitySwarmMemberSnapshot[];
}

export interface AntigravitySwarmBoardEntry {
  seq: number;
  agent: string;
  text: string;
  time: string | null;
  kind: string | null;
}

export interface AntigravitySwarmPlanSnapshot {
  goalTitle: string | null;
  goalLine: string | null;
  tasks: Record<string, string>;
}

export interface AntigravitySubagentMetadataRecord {
  conversationId: string;
  toolCallId: string | null;
  role: string | null;
  typeName: string | null;
  model: string | null;
  status: string | null;
  summary: string | null;
}

export interface AntigravityTranscriptToolCall {
  callId: string | null;
  name: string;
  summary: string | null;
  target: string | null;
  status: "running" | "completed" | "failed" | "interrupted";
  output: string | null;
}

export interface AntigravityTranscriptDelta {
  nextOffset: number;
  toolCalls: AntigravityTranscriptToolCall[];
  model: string | null;
  latestText: string | null;
  terminalState: "completed" | "failed" | "interrupted" | null;
  linkedChildren: Array<{ toolCallId: string; conversationId: string }>;
}

export interface AntigravitySqliteConversationSnapshot {
  conversationId: string;
  model: string | null;
  status: "running" | "completed" | "failed" | "interrupted" | null;
  latestSummary: string | null;
  latestAction: string | null;
  toolCalls: AntigravityTranscriptToolCall[];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function trimmedString(value: unknown, limit = MAX_TEXT_CHARS): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, limit) : null;
}

export function parseAntigravityChildToolCallId(
  toolCallId: unknown,
): ParsedAntigravityChildToolCallId | null {
  if (typeof toolCallId !== "string") return null;
  const match = CHILD_TOOL_CALL_ID.exec(toolCallId);
  if (!match) return null;
  const childConversationId = match[1]!.toLowerCase();
  const callId = match[2]!;
  if (!callId) return null;
  return { childConversationId, callId };
}

export function sanitizeAntigravityArtifactText(
  value: string,
  workspaceVariants: readonly string[] = [],
  limit = MAX_TEXT_CHARS,
): string {
  let text = value;
  for (const variant of workspaceVariants) {
    if (!variant) continue;
    text = text.split(`${variant}/`).join("");
    text = text.split(`${variant}\\`).join("");
    text = text.split(variant).join("the task folder");
  }
  text = text.replace(PRIVATE_STATE_PATH, "[internal]");
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "[redacted]");
  }
  const normalized = text.trim();
  return normalized.length > limit ? `${normalized.slice(0, Math.max(0, limit - 1))}…` : normalized;
}

export function isSafeAntigravitySegment(segment: string): boolean {
  if (segment === ".system_generated") return true;
  return SAFE_SEGMENT.test(segment) && segment !== "." && segment !== "..";
}

export async function resolveAntigravityCliSandboxRoot(
  stateDirectory: string | undefined,
): Promise<string | null> {
  if (!stateDirectory || !isAbsolute(stateDirectory)) return null;
  try {
    const stateStat = await lstat(stateDirectory);
    if (stateStat.isSymbolicLink() || !stateStat.isDirectory()) return null;
    const realState = await realpath(stateDirectory);
    const cliRoot = join(realState, "antigravity-cli");
    const cliStat = await lstat(cliRoot);
    if (cliStat.isSymbolicLink() || !cliStat.isDirectory()) return null;
    const realCliRoot = await realpath(cliRoot);
    const rel = relative(realState, realCliRoot);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return realCliRoot;
  } catch {
    return null;
  }
}

export async function resolveConfinedArtifactPath(
  sandboxRoot: string,
  segments: readonly string[],
  expectDirectory = false,
): Promise<string | null> {
  if (!sandboxRoot || !isAbsolute(sandboxRoot) || segments.length === 0) return null;
  let current = sandboxRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (!isSafeAntigravitySegment(segment)) return null;
    current = join(current, segment);
    let stat;
    try {
      stat = await lstat(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    const isLast = index === segments.length - 1;
    if (!isLast || expectDirectory) {
      if (!stat.isDirectory()) return null;
    } else if (!stat.isFile()) {
      return null;
    }
  }
  try {
    const resolved = await realpath(current);
    const rel = relative(sandboxRoot, resolved);
    if (!rel || rel.startsWith("..") || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

async function readConfinedFileBytes(
  filePath: string,
  offset: number,
  maxBytes: number,
): Promise<{ buffer: Buffer; size: number } | null> {
  const flags =
    fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
  let handle;
  try {
    handle = await open(filePath, flags);
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const effectiveOffset = offset > stat.size ? 0 : Math.max(0, offset);
    const remaining = stat.size - effectiveOffset;
    if (remaining <= 0) return { buffer: Buffer.alloc(0), size: stat.size };
    const toRead = Math.min(remaining, maxBytes);
    const buffer = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, effectiveOffset);
    return { buffer: buffer.subarray(0, bytesRead), size: stat.size };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readConfinedJson(
  sandboxRoot: string,
  segments: readonly string[],
): Promise<Record<string, unknown> | null> {
  const target = await resolveConfinedArtifactPath(sandboxRoot, segments);
  if (!target) return null;
  const read = await readConfinedFileBytes(target, 0, MAX_JSON_BYTES);
  if (!read || read.size > MAX_JSON_BYTES || read.buffer.length === 0) return null;
  try {
    const parsed = JSON.parse(read.buffer.toString("utf8"));
    return record(parsed);
  } catch {
    return null;
  }
}

export async function readConfinedJsonlIncremental(
  sandboxRoot: string,
  segments: readonly string[],
  offset: number,
): Promise<{ nextOffset: number; lines: Record<string, unknown>[] } | null> {
  const target = await resolveConfinedArtifactPath(sandboxRoot, segments);
  if (!target) return null;
  const safeOffset = Math.max(0, offset);
  const read = await readConfinedFileBytes(target, safeOffset, MAX_JSONL_CHUNK_BYTES);
  if (!read) return null;
  const baseOffset = safeOffset > read.size ? 0 : safeOffset;
  if (read.buffer.length === 0) {
    return { nextOffset: baseOffset, lines: [] };
  }
  const lastNewline = read.buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) {
    return { nextOffset: baseOffset, lines: [] };
  }
  const completeChunk = read.buffer.subarray(0, lastNewline + 1);
  const nextOffset = baseOffset + completeChunk.length;
  const rawLines = completeChunk.toString("utf8").split("\n");
  const lines: Record<string, unknown>[] = [];
  for (const rawLine of rawLines) {
    if (lines.length >= MAX_JSONL_LINES_PER_READ) break;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        lines.push(parsed as Record<string, unknown>);
      }
    } catch {
      continue;
    }
  }
  return { nextOffset, lines };
}

export async function readSwarmMembersSnapshot(
  sandboxRoot: string,
  coordinatorSessionId: string,
): Promise<AntigravitySwarmMembersSnapshot | null> {
  const data = await readConfinedJson(sandboxRoot, [
    "brain",
    coordinatorSessionId,
    ".system_generated",
    "swarm",
    "members.json",
  ]);
  if (!data) return null;
  const rawMembers = record(data.members);
  const members: AntigravitySwarmMemberSnapshot[] = [];
  for (const [name, entryValue] of Object.entries(rawMembers).slice(0, MAX_SUBAGENT_FILES)) {
    const entry = record(entryValue);
    const conv = trimmedString(entry.conversation_id ?? entry.conversationId, 160);
    const model = trimmedString(entry.applied_model ?? entry.desired_model ?? entry.model, 240);
    const role = trimmedString(entry.role, 80);
    const wakeMode = trimmedString(entry.wake_mode ?? entry.wakeMode ?? entry.status, 80);
    const phase = trimmedString(entry.phase, 80);
    const killed = entry.killed === true || entry.stopped === true;
    const lastReadSeq =
      typeof entry.last_read_seq === "number" && Number.isFinite(entry.last_read_seq)
        ? entry.last_read_seq
        : null;
    members.push({
      name: name.slice(0, 160),
      conversationId: conv && isSafeAntigravitySegment(conv) ? conv : null,
      model,
      role,
      wakeMode,
      phase,
      killed,
      lastReadSeq,
    });
  }
  return {
    title: trimmedString(data.title, 240),
    members,
  };
}

export async function readSwarmPlanSnapshot(
  sandboxRoot: string,
  coordinatorSessionId: string,
): Promise<AntigravitySwarmPlanSnapshot | null> {
  const data = await readConfinedJson(sandboxRoot, [
    "brain",
    coordinatorSessionId,
    ".system_generated",
    "swarm",
    "plan.json",
  ]);
  if (!data) return null;
  const goal = record(data.goal);
  const rawTasks = record(data.tasks);
  const tasks: Record<string, string> = {};
  for (const [key, val] of Object.entries(rawTasks).slice(0, MAX_SUBAGENT_FILES)) {
    const taskLine = trimmedString(val, 240);
    if (taskLine) tasks[key.slice(0, 160)] = taskLine;
  }
  return {
    goalTitle: trimmedString(goal.title, 240),
    goalLine: trimmedString(goal.line, 240),
    tasks,
  };
}

export async function readSwarmBoardIncremental(
  sandboxRoot: string,
  coordinatorSessionId: string,
  offset: number,
  workspaceVariants: readonly string[] = [],
): Promise<{ nextOffset: number; entries: AntigravitySwarmBoardEntry[] } | null> {
  const read = await readConfinedJsonlIncremental(
    sandboxRoot,
    ["brain", coordinatorSessionId, ".system_generated", "swarm", "board.jsonl"],
    offset,
  );
  if (!read) return null;
  const entries: AntigravitySwarmBoardEntry[] = [];
  for (const line of read.lines) {
    const seq = typeof line.seq === "number" && Number.isFinite(line.seq) ? line.seq : 0;
    const agent = trimmedString(line.agent, 160);
    const rawText = trimmedString(line.text, MAX_TEXT_CHARS);
    if (!agent || !rawText) continue;
    entries.push({
      seq,
      agent,
      text: sanitizeAntigravityArtifactText(rawText, workspaceVariants, MAX_TEXT_CHARS),
      time: trimmedString(line.time, 80),
      kind: trimmedString(line.kind, 80),
    });
  }
  return { nextOffset: read.nextOffset, entries };
}

export async function readSubagentMetadataRecords(
  sandboxRoot: string,
  coordinatorSessionId: string,
  workspaceVariants: readonly string[] = [],
): Promise<AntigravitySubagentMetadataRecord[]> {
  const dir = await resolveConfinedArtifactPath(
    sandboxRoot,
    ["brain", coordinatorSessionId, ".system_generated", "subagents"],
    true,
  );
  if (!dir) return [];
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json")).slice(0, MAX_SUBAGENT_FILES);
  } catch {
    return [];
  }
  const records: AntigravitySubagentMetadataRecord[] = [];
  for (const name of names) {
    const data = await readConfinedJson(sandboxRoot, [
      "brain",
      coordinatorSessionId,
      ".system_generated",
      "subagents",
      name,
    ]);
    if (!data) continue;
    const stem = name.slice(0, -5);
    const conv = trimmedString(data.conversation_id ?? data.conversationId ?? data.id ?? stem, 160);
    if (!conv || !isSafeAntigravitySegment(conv)) continue;
    const rawSummary = trimmedString(data.summary ?? data.description ?? data.task, 240);
    records.push({
      conversationId: conv,
      toolCallId: trimmedString(data.tool_call_id ?? data.toolCallId ?? data.call_id ?? data.callId, 160),
      role: trimmedString(data.role ?? data.name, 160),
      typeName: trimmedString(data.type_name ?? data.typeName ?? data.type, 160),
      model: trimmedString(data.applied_model ?? data.model, 240),
      status: trimmedString(data.status ?? data.state, 80),
      summary: rawSummary ? sanitizeAntigravityArtifactText(rawSummary, workspaceVariants, 240) : null,
    });
  }
  return records;
}

function extractToolTarget(
  args: Record<string, unknown>,
  workspaceVariants: readonly string[],
): string | null {
  const keys = [
    "Path",
    "path",
    "TargetFile",
    "targetFile",
    "target_file",
    "filePath",
    "file_path",
    "CommandLine",
    "commandLine",
    "command",
    "query",
    "pattern",
    "url",
  ];
  for (const key of keys) {
    const raw = trimmedString(args[key], 400);
    if (raw) return sanitizeAntigravityArtifactText(raw, workspaceVariants, 400);
  }
  return null;
}

function normalizeTranscriptStatus(value: unknown): "running" | "completed" | "failed" | "interrupted" {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (normalized === "failed" || normalized === "error") return "failed";
  if (normalized === "cancelled" || normalized === "canceled" || normalized === "interrupted") {
    return "interrupted";
  }
  if (normalized === "running" || normalized === "in_progress" || normalized === "pending") {
    return "running";
  }
  return "completed";
}

function extractTerminalStatusFromEntry(
  entry: Record<string, unknown>,
): "completed" | "failed" | "interrupted" | null {
  const type = trimmedString(entry.type ?? entry.kind ?? entry.event, 80)?.toLowerCase() ?? "";
  const status = trimmedString(entry.status ?? entry.state ?? entry.stop_reason ?? entry.stopReason, 80)?.toLowerCase() ?? "";
  if (status === "failed" || status === "error" || type.includes("error") || type.includes("fail")) {
    return "failed";
  }
  if (status === "cancelled" || status === "canceled" || status === "interrupted" || type.includes("cancel")) {
    return "interrupted";
  }
  if (status === "completed" || status === "done" || status === "end_turn" || type === "turn_complete" || type === "completed") {
    return "completed";
  }
  return null;
}

function extractChildLinkFromEntry(
  entry: Record<string, unknown>,
): { toolCallId: string; conversationId: string } | null {
  const toolCallId = trimmedString(entry.tool_call_id ?? entry.toolCallId ?? entry.call_id ?? entry.id, 160);
  if (!toolCallId) return null;
  const candidates = [
    entry.conversation_id,
    entry.conversationId,
    entry.child_conversation_id,
    entry.childConversationId,
    entry.subagent_id,
    record(entry.result).conversation_id,
    record(entry.result).conversationId,
    record(entry.output).conversation_id,
    record(entry.output).conversationId,
  ];
  for (const candidate of candidates) {
    const id = trimmedString(candidate, 160);
    if (id && UUID_PATTERN.test(id)) {
      return { toolCallId, conversationId: id.toLowerCase() };
    }
  }
  const textPayload = trimmedString(entry.output ?? entry.result ?? entry.text ?? entry.content, 2_000);
  if (textPayload) {
    const match = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(textPayload);
    if (match) {
      return { toolCallId, conversationId: match[1]!.toLowerCase() };
    }
  }
  return null;
}

export function parseAntigravityTranscriptEntries(
  entries: readonly Record<string, unknown>[],
  workspaceVariants: readonly string[] = [],
): Omit<AntigravityTranscriptDelta, "nextOffset"> {
  const toolCalls: AntigravityTranscriptToolCall[] = [];
  const linkedChildren: Array<{ toolCallId: string; conversationId: string }> = [];
  let model: string | null = null;
  let latestText: string | null = null;
  let terminalState: "completed" | "failed" | "interrupted" | null = null;

  for (const entry of entries) {
    const entryModel = trimmedString(
      entry.model ?? record(entry.planner_response).model ?? record(entry.PLANNER_RESPONSE).model,
      240,
    );
    if (entryModel) model = entryModel;

    const linked = extractChildLinkFromEntry(entry);
    if (linked) linkedChildren.push(linked);

    const planner = record(entry.PLANNER_RESPONSE ?? entry.planner_response);
    const rawToolCalls = Array.isArray(planner.tool_calls)
      ? planner.tool_calls
      : Array.isArray(entry.tool_calls)
        ? entry.tool_calls
        : Array.isArray(entry.toolCalls)
          ? entry.toolCalls
          : [];
    for (const rawCall of rawToolCalls) {
      const call = record(rawCall);
      const name = trimmedString(call.name ?? call.tool ?? call.tool_name, 160);
      if (!name) continue;
      const args = { ...record(call.arguments), ...record(call.args), ...record(call.input) };
      const rawSummary = trimmedString(args.toolSummary ?? call.toolSummary ?? call.summary, 240);
      const summary = rawSummary ? sanitizeAntigravityArtifactText(rawSummary, workspaceVariants, 240) : null;
      const target = extractToolTarget(args, workspaceVariants);
      const rawOutput = trimmedString(call.output ?? call.result, 1_000);
      toolCalls.push({
        callId: trimmedString(call.id ?? call.call_id ?? call.toolCallId, 160),
        name,
        summary,
        target,
        status: normalizeTranscriptStatus(call.status),
        output: rawOutput ? sanitizeAntigravityArtifactText(rawOutput, workspaceVariants, 1_000) : null,
      });
    }

    const directTool = trimmedString(entry.tool_name ?? entry.toolName ?? entry.tool, 160);
    if (directTool && rawToolCalls.length === 0) {
      const args = { ...record(entry.args), ...record(entry.arguments), ...record(entry.input) };
      const rawSummary = trimmedString(args.toolSummary ?? entry.summary, 240);
      const rawOutput = trimmedString(entry.output ?? entry.result, 1_000);
      toolCalls.push({
        callId: trimmedString(entry.tool_call_id ?? entry.toolCallId ?? entry.call_id ?? entry.id, 160),
        name: directTool,
        summary: rawSummary ? sanitizeAntigravityArtifactText(rawSummary, workspaceVariants, 240) : null,
        target: extractToolTarget(args, workspaceVariants),
        status: normalizeTranscriptStatus(entry.status),
        output: rawOutput ? sanitizeAntigravityArtifactText(rawOutput, workspaceVariants, 1_000) : null,
      });
    }

    const rawText = trimmedString(
      planner.response ??
        planner.text ??
        entry.response ??
        (entry.role === "assistant" || entry.role === "model" ? entry.text ?? entry.content : null),
      MAX_TEXT_CHARS,
    );
    if (rawText) {
      latestText = sanitizeAntigravityArtifactText(rawText, workspaceVariants, MAX_TEXT_CHARS);
    }

    const terminal = extractTerminalStatusFromEntry(entry);
    if (terminal) terminalState = terminal;
  }

  return { toolCalls, model, latestText, terminalState, linkedChildren };
}

export async function readConversationTranscriptIncremental(
  sandboxRoot: string,
  conversationId: string,
  offset: number,
  workspaceVariants: readonly string[] = [],
  filename: "transcript.jsonl" | "transcript_full.jsonl" = "transcript.jsonl",
): Promise<AntigravityTranscriptDelta | null> {
  const read = await readConfinedJsonlIncremental(
    sandboxRoot,
    ["brain", conversationId, ".system_generated", "logs", filename],
    offset,
  );
  if (!read) return null;
  const parsed = parseAntigravityTranscriptEntries(read.lines, workspaceVariants);
  return { nextOffset: read.nextOffset, ...parsed };
}

function quoteSqlIdent(identifier: string): string | null {
  return SAFE_SQL_IDENTIFIER.test(identifier) ? `"${identifier}"` : null;
}

function inspectSqliteRows(
  db: DatabaseSync,
  workspaceVariants: readonly string[],
): {
  model: string | null;
  status: "running" | "completed" | "failed" | "interrupted" | null;
  latestSummary: string | null;
  latestAction: string | null;
  toolCalls: AntigravityTranscriptToolCall[];
} {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name?: unknown }>;
  const entries: Record<string, unknown>[] = [];
  let latestSummary: string | null = null;
  let model: string | null = null;
  let status: "running" | "completed" | "failed" | "interrupted" | null = null;

  for (const row of tables.slice(0, 16)) {
    const tableName = typeof row.name === "string" ? row.name : "";
    if (!tableName || tableName.startsWith("sqlite_")) continue;
    const quotedTable = quoteSqlIdent(tableName);
    if (!quotedTable) continue;
    let rows: Array<Record<string, unknown>>;
    try {
      rows = db
        .prepare(`SELECT * FROM ${quotedTable} ORDER BY rowid DESC LIMIT ${MAX_SQLITE_ROWS}`)
        .all() as Array<Record<string, unknown>>;
    } catch {
      continue;
    }
    for (const item of rows.reverse()) {
      for (const field of ["payload", "data", "json", "content", "step_json", "metadata"]) {
        const raw = item[field];
        if (typeof raw === "string" && raw.trim().startsWith("{")) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              entries.push(parsed as Record<string, unknown>);
            }
          } catch {
            continue;
          }
        }
      }
      const itemModel = trimmedString(item.model ?? item.applied_model, 240);
      if (itemModel) model = itemModel;
      const itemSummary = trimmedString(item.summary ?? item.title ?? item.last_message, 400);
      if (itemSummary) {
        latestSummary = sanitizeAntigravityArtifactText(itemSummary, workspaceVariants, 400);
      }
      const itemStatus = extractTerminalStatusFromEntry(item);
      if (itemStatus) status = itemStatus;
      if (typeof item.tool_name === "string" || typeof item.tool === "string") {
        entries.push(item);
      }
    }
  }

  const parsed = parseAntigravityTranscriptEntries(entries, workspaceVariants);
  const lastTool = parsed.toolCalls.at(-1);
  const latestAction = lastTool
    ? lastTool.summary ?? (lastTool.target ? `${lastTool.name} ${lastTool.target}` : lastTool.name)
    : null;
  return {
    model: parsed.model ?? model,
    status: parsed.terminalState ?? status,
    latestSummary: parsed.latestText ?? latestSummary,
    latestAction,
    toolCalls: parsed.toolCalls,
  };
}

export async function readConversationSqliteSnapshot(
  sandboxRoot: string,
  conversationId: string,
  workspaceVariants: readonly string[] = [],
): Promise<AntigravitySqliteConversationSnapshot | null> {
  if (!isSafeAntigravitySegment(conversationId)) return null;
  const dbPath = await resolveConfinedArtifactPath(sandboxRoot, [
    "conversations",
    `${conversationId}.db`,
  ]);
  if (!dbPath) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
    const inspected = inspectSqliteRows(db, workspaceVariants);
    return { conversationId, ...inspected };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      undefined;
    }
  }
}

export async function readConversationSummaryIndex(
  sandboxRoot: string,
  workspaceVariants: readonly string[] = [],
): Promise<Map<string, { title: string | null; status: string | null; model: string | null }>> {
  const result = new Map<string, { title: string | null; status: string | null; model: string | null }>();
  const dbPath = await resolveConfinedArtifactPath(sandboxRoot, ["conversation_summaries.db"]);
  if (!dbPath) return result;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name?: unknown }>;
    for (const row of tables.slice(0, 8)) {
      const tableName = typeof row.name === "string" ? row.name : "";
      if (!tableName || tableName.startsWith("sqlite_")) continue;
      const quoted = quoteSqlIdent(tableName);
      if (!quoted) continue;
      let rows: Array<Record<string, unknown>>;
      try {
        rows = db
          .prepare(`SELECT * FROM ${quoted} ORDER BY rowid DESC LIMIT ${MAX_SQLITE_ROWS}`)
          .all() as Array<Record<string, unknown>>;
      } catch {
        continue;
      }
      for (const item of rows) {
        const id = trimmedString(item.conversation_id ?? item.conversationId ?? item.id, 160);
        if (!id || !UUID_PATTERN.test(id)) continue;
        const rawTitle = trimmedString(item.title ?? item.summary ?? item.role, 240);
        result.set(id.toLowerCase(), {
          title: rawTitle ? sanitizeAntigravityArtifactText(rawTitle, workspaceVariants, 240) : null,
          status: trimmedString(item.status ?? item.state, 80),
          model: trimmedString(item.model ?? item.applied_model, 240),
        });
      }
    }
  } catch {
    return result;
  } finally {
    try {
      db?.close();
    } catch {
      undefined;
    }
  }
  return result;
}
