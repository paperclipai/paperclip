import { type BigIntStats, constants as fsConstants } from "node:fs";
import { type FileHandle, lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

const MAX_JSON_BYTES = 256 * 1024;
const MAX_JSONL_CHUNK_BYTES = 128 * 1024;
const MAX_OVERSIZED_LINE_SKIP_BYTES = 8 * 1024 * 1024;
const MAX_JSONL_LINES_PER_READ = 256;
const MAX_SUBAGENT_FILES = 64;
const MAX_TEXT_CHARS = 4_000;
const CONFINED_READ_CHUNK_BYTES = 64 * 1024;

const TERMINAL_ENTRY_TYPE_PATTERN =
  /^(?:(?:turn|run|conversation|session|subagent)_(?:complete|completed|end|ended|failed|error|cancelled|canceled|interrupted)|completed|failed|error|cancelled|canceled|interrupted|end_turn)$/;

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CHILD_TOOL_CALL_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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
  hasMore: boolean;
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

export interface ConfinedArtifactFile {
  handle: FileHandle;
  path: string;
  dev: bigint;
  ino: bigint;
  size: number;
  mtimeMs: number;
  mtimeNs: bigint;
}

function isWithinSandboxRoot(sandboxRootReal: string, candidate: string): boolean {
  const rel = relative(sandboxRootReal, candidate);
  return Boolean(rel) && !rel.startsWith("..") && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function walkConfinedSegments(
  sandboxRootReal: string,
  segments: readonly string[],
  expectDirectory: boolean,
): Promise<{ targetPath: string; parentPath: string; targetStat: BigIntStats } | null> {
  let current = sandboxRootReal;
  let parentPath = sandboxRootReal;
  let lastStat: BigIntStats | null = null;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (!isSafeAntigravitySegment(segment)) return null;
    parentPath = current;
    current = join(current, segment);
    let stat: BigIntStats;
    try {
      stat = await lstat(current, { bigint: true });
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    const isLast = index === segments.length - 1;
    if (!isLast || expectDirectory) {
      if (!stat.isDirectory()) return null;
    } else if (!stat.isFile() || stat.nlink !== 1n) {
      return null;
    }
    lastStat = stat;
  }
  if (!lastStat) return null;
  return { targetPath: current, parentPath, targetStat: lastStat };
}

export async function resolveConfinedArtifactPath(
  sandboxRoot: string,
  segments: readonly string[],
  expectDirectory = false,
): Promise<string | null> {
  if (!sandboxRoot || !isAbsolute(sandboxRoot) || segments.length === 0) return null;
  let sandboxRootReal: string;
  try {
    sandboxRootReal = await realpath(sandboxRoot);
    const rootStat = await lstat(sandboxRootReal, { bigint: true });
    if (!rootStat.isDirectory()) return null;
  } catch {
    return null;
  }
  const walked = await walkConfinedSegments(sandboxRootReal, segments, expectDirectory);
  if (!walked) return null;
  try {
    const resolved = await realpath(walked.targetPath);
    if (!isWithinSandboxRoot(sandboxRootReal, resolved)) return null;
    return resolved;
  } catch {
    return null;
  }
}

export async function openConfinedArtifactFile(
  sandboxRoot: string,
  segments: readonly string[],
  maxBytes?: number,
  signal?: AbortSignal,
): Promise<ConfinedArtifactFile | null> {
  if (signal?.aborted) return null;
  if (!sandboxRoot || !isAbsolute(sandboxRoot) || segments.length === 0) return null;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) return null;
  let sandboxRootReal: string;
  try {
    sandboxRootReal = await realpath(sandboxRoot);
    const rootStat = await lstat(sandboxRootReal, { bigint: true });
    if (!rootStat.isDirectory()) return null;
  } catch {
    return null;
  }
  const walked = await walkConfinedSegments(sandboxRootReal, segments, false);
  if (!walked || signal?.aborted) return null;
  const preStat = walked.targetStat;
  const preSize = Number(preStat.size);
  if (!Number.isSafeInteger(preSize) || preSize < 0) return null;
  if (maxBytes !== undefined && preSize > maxBytes) return null;

  let resolvedPre: string;
  try {
    resolvedPre = await realpath(walked.targetPath);
  } catch {
    return null;
  }
  if (!isWithinSandboxRoot(sandboxRootReal, resolvedPre) || signal?.aborted) return null;

  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
  let handle: FileHandle;
  try {
    handle = await open(resolvedPre, flags);
  } catch {
    return null;
  }

  try {
    if (signal?.aborted) {
      await handle.close().catch(() => undefined);
      return null;
    }
    const fdStat = await handle.stat({ bigint: true });
    const size = Number(fdStat.size);
    if (
      !fdStat.isFile() ||
      fdStat.nlink !== 1n ||
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      (maxBytes !== undefined && size > maxBytes)
    ) {
      await handle.close().catch(() => undefined);
      return null;
    }
    if (process.platform === "linux") {
      const fdRealPath = await realpath(`/proc/self/fd/${handle.fd}`);
      if (!isWithinSandboxRoot(sandboxRootReal, fdRealPath) || fdRealPath !== resolvedPre) {
        await handle.close().catch(() => undefined);
        return null;
      }
    }
    const rootAfter = await realpath(sandboxRoot);
    if (rootAfter !== sandboxRootReal) {
      await handle.close().catch(() => undefined);
      return null;
    }
    const reWalked = await walkConfinedSegments(sandboxRootReal, segments, false);
    if (!reWalked) {
      await handle.close().catch(() => undefined);
      return null;
    }
    const parentAfter = await realpath(reWalked.parentPath);
    if (
      parentAfter !== sandboxRootReal &&
      !isWithinSandboxRoot(sandboxRootReal, parentAfter)
    ) {
      await handle.close().catch(() => undefined);
      return null;
    }
    const targetAfter = await lstat(resolvedPre, { bigint: true });
    if (
      targetAfter.isSymbolicLink() ||
      !targetAfter.isFile() ||
      targetAfter.nlink !== 1n ||
      targetAfter.dev !== fdStat.dev ||
      targetAfter.ino !== fdStat.ino ||
      reWalked.targetStat.dev !== fdStat.dev ||
      reWalked.targetStat.ino !== fdStat.ino ||
      signal?.aborted
    ) {
      await handle.close().catch(() => undefined);
      return null;
    }
    return {
      handle,
      path: resolvedPre,
      dev: fdStat.dev,
      ino: fdStat.ino,
      size,
      mtimeMs: Number(fdStat.mtimeMs),
      mtimeNs: fdStat.mtimeNs,
    };
  } catch {
    await handle.close().catch(() => undefined);
    return null;
  }
}

export async function readConfinedHandleBytes(
  handle: FileHandle,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (signal?.aborted || !Number.isSafeInteger(maxBytes) || maxBytes < 0) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  let offset = 0;
  const chunkSize = Math.min(CONFINED_READ_CHUNK_BYTES, Math.max(1, maxBytes + 1));
  try {
    while (true) {
      if (signal?.aborted) return null;
      const remainingBudget = maxBytes + 1 - total;
      if (remainingBudget <= 0) return null;
      const toRead = Math.min(chunkSize, remainingBudget);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } catch {
    return null;
  }
}

async function readConfinedJson(
  sandboxRoot: string,
  segments: readonly string[],
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const opened = await openConfinedArtifactFile(sandboxRoot, segments, MAX_JSON_BYTES, signal);
  if (!opened) return null;
  try {
    const buffer = await readConfinedHandleBytes(opened.handle, MAX_JSON_BYTES, signal);
    if (!buffer || buffer.length === 0) return null;
    const parsed = JSON.parse(buffer.toString("utf8"));
    return record(parsed);
  } catch {
    return null;
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

export async function readConfinedJsonlIncremental(
  sandboxRoot: string,
  segments: readonly string[],
  offset: number,
  signal?: AbortSignal,
): Promise<{ nextOffset: number; lines: Record<string, unknown>[]; hasMore: boolean } | null> {
  const opened = await openConfinedArtifactFile(sandboxRoot, segments, undefined, signal);
  if (!opened) return null;
  const { handle, size } = opened;
  try {
    if (signal?.aborted) return null;
    const safeOffset = Math.max(0, offset);
    const baseOffset = safeOffset > size ? 0 : safeOffset;
    if (size <= baseOffset) {
      return { nextOffset: baseOffset, lines: [], hasMore: false };
    }

    const firstLength = Math.min(size - baseOffset, MAX_JSONL_CHUNK_BYTES);
    const firstBuf = Buffer.allocUnsafe(firstLength);
    const firstRead = await handle.read(firstBuf, 0, firstLength, baseOffset);
    if (signal?.aborted) return null;
    let parseBuffer = firstBuf.subarray(0, firstRead.bytesRead);
    let chunkBaseOffset = baseOffset;
    let reachedChunkLimit = firstRead.bytesRead >= MAX_JSONL_CHUNK_BYTES;

    if (parseBuffer.indexOf(0x0a) < 0) {
      if (!reachedChunkLimit || baseOffset + firstRead.bytesRead >= size) {
        return { nextOffset: baseOffset, lines: [], hasMore: false };
      }
      let scanOffset = baseOffset + firstRead.bytesRead;
      let scanned = firstRead.bytesRead;
      let foundTail = false;
      const scanBuf = Buffer.allocUnsafe(MAX_JSONL_CHUNK_BYTES);
      while (scanOffset < size && scanned < MAX_OVERSIZED_LINE_SKIP_BYTES) {
        if (signal?.aborted) return null;
        const stepSize = Math.min(size - scanOffset, MAX_JSONL_CHUNK_BYTES);
        const stepRead = await handle.read(scanBuf, 0, stepSize, scanOffset);
        if (stepRead.bytesRead <= 0) break;
        const slice = scanBuf.subarray(0, stepRead.bytesRead);
        const nl = slice.indexOf(0x0a);
        if (nl >= 0) {
          chunkBaseOffset = scanOffset + nl + 1;
          parseBuffer = Buffer.from(slice.subarray(nl + 1));
          reachedChunkLimit = chunkBaseOffset + parseBuffer.length < size;
          foundTail = true;
          break;
        }
        scanOffset += stepRead.bytesRead;
        scanned += stepRead.bytesRead;
      }
      if (!foundTail) {
        if (scanOffset < size) {
          return { nextOffset: scanOffset, lines: [], hasMore: true };
        }
        return { nextOffset: baseOffset, lines: [], hasMore: false };
      }
    }

    let cursor = 0;
    const lines: Record<string, unknown>[] = [];
    while (cursor < parseBuffer.length && lines.length < MAX_JSONL_LINES_PER_READ) {
      const nlIndex = parseBuffer.indexOf(0x0a, cursor);
      if (nlIndex < 0) break;
      const rawLine = parseBuffer.subarray(cursor, nlIndex).toString("utf8").trim();
      cursor = nlIndex + 1;
      if (!rawLine) continue;
      try {
        const parsed = JSON.parse(rawLine);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          lines.push(parsed as Record<string, unknown>);
        }
      } catch {
        continue;
      }
    }
    const nextOffset = chunkBaseOffset + cursor;
    const hasMore =
      nextOffset < size &&
      (lines.length >= MAX_JSONL_LINES_PER_READ ||
        (nextOffset > baseOffset && reachedChunkLimit));
    return { nextOffset, lines, hasMore };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readSwarmMembersSnapshot(
  sandboxRoot: string,
  coordinatorSessionId: string,
  signal?: AbortSignal,
): Promise<AntigravitySwarmMembersSnapshot | null> {
  const data = await readConfinedJson(sandboxRoot, [
    "brain",
    coordinatorSessionId,
    ".system_generated",
    "swarm",
    "members.json",
  ], signal);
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
  signal?: AbortSignal,
): Promise<AntigravitySwarmPlanSnapshot | null> {
  const data = await readConfinedJson(sandboxRoot, [
    "brain",
    coordinatorSessionId,
    ".system_generated",
    "swarm",
    "plan.json",
  ], signal);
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
  signal?: AbortSignal,
): Promise<{ nextOffset: number; hasMore: boolean; entries: AntigravitySwarmBoardEntry[] } | null> {
  const read = await readConfinedJsonlIncremental(
    sandboxRoot,
    ["brain", coordinatorSessionId, ".system_generated", "swarm", "board.jsonl"],
    offset,
    signal,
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
  return { nextOffset: read.nextOffset, hasMore: read.hasMore, entries };
}

export async function readSubagentMetadataRecords(
  sandboxRoot: string,
  coordinatorSessionId: string,
  workspaceVariants: readonly string[] = [],
  signal?: AbortSignal,
): Promise<AntigravitySubagentMetadataRecord[]> {
  if (signal?.aborted) return [];
  const dir = await resolveConfinedArtifactPath(
    sandboxRoot,
    ["brain", coordinatorSessionId, ".system_generated", "subagents"],
    true,
  );
  if (!dir || signal?.aborted) return [];
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json")).slice(0, MAX_SUBAGENT_FILES);
  } catch {
    return [];
  }
  const records: AntigravitySubagentMetadataRecord[] = [];
  for (const name of names) {
    if (signal?.aborted) return records;
    const data = await readConfinedJson(sandboxRoot, [
      "brain",
      coordinatorSessionId,
      ".system_generated",
      "subagents",
      name,
    ], signal);
    if (!data) continue;
    const stem = name.slice(0, -5);
    const conv = trimmedString(data.conversation_id ?? data.conversationId ?? data.id ?? stem, 160);
    if (!conv || !isSafeAntigravitySegment(conv)) continue;
    const rawSummary = trimmedString(data.summary ?? data.description ?? data.task, 240);
    records.push({
      conversationId: conv,
      toolCallId: trimmedString(data.tool_call_id ?? data.toolCallId ?? data.call_id ?? data.callId, 240),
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

export function isToolRow(entry: Record<string, unknown>): boolean {
  if (
    trimmedString(entry.tool_name ?? entry.toolName ?? entry.tool, 160) !== null ||
    trimmedString(entry.tool_call_id ?? entry.toolCallId ?? entry.call_id, 160) !== null
  ) {
    return true;
  }
  const type = trimmedString(entry.type ?? entry.kind ?? entry.event, 80)?.toLowerCase() ?? "";
  return (
    type.includes("tool") ||
    type.includes("function_call") ||
    type.includes("function_response")
  );
}

function mapTerminalToken(
  token: string,
): "completed" | "failed" | "interrupted" | null {
  if (
    token === "failed" ||
    token === "error" ||
    token.endsWith("_failed") ||
    token.endsWith("_error")
  ) {
    return "failed";
  }
  if (
    token === "cancelled" ||
    token === "canceled" ||
    token === "interrupted" ||
    token.endsWith("_cancelled") ||
    token.endsWith("_canceled") ||
    token.endsWith("_interrupted")
  ) {
    return "interrupted";
  }
  if (
    token === "completed" ||
    token === "done" ||
    token === "end_turn" ||
    token.endsWith("_complete") ||
    token.endsWith("_completed") ||
    token.endsWith("_end") ||
    token.endsWith("_ended")
  ) {
    return "completed";
  }
  return null;
}

export function extractTerminalStatusFromEntry(
  entry: Record<string, unknown>,
  allowBareStatus = false,
): "completed" | "failed" | "interrupted" | null {
  if (isToolRow(entry)) return null;
  const stopReason = trimmedString(entry.stop_reason ?? entry.stopReason, 80)?.toLowerCase() ?? "";
  if (stopReason) {
    const mapped = mapTerminalToken(stopReason);
    if (mapped) return mapped;
  }
  const type = trimmedString(entry.type ?? entry.kind ?? entry.event, 80)?.toLowerCase() ?? "";
  const status = trimmedString(entry.status ?? entry.state, 80)?.toLowerCase() ?? "";
  if (type) {
    if (!TERMINAL_ENTRY_TYPE_PATTERN.test(type)) return null;
    if (status) {
      const fromStatus = mapTerminalToken(status);
      if (fromStatus) return fromStatus;
    }
    return mapTerminalToken(type);
  }
  if (allowBareStatus && status) {
    return mapTerminalToken(status);
  }
  return null;
}

function extractChildLinkFromEntry(
  entry: Record<string, unknown>,
): { toolCallId: string; conversationId: string } | null {
  const toolCallId = trimmedString(entry.tool_call_id ?? entry.toolCallId ?? entry.call_id ?? entry.id, 240);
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
): Omit<AntigravityTranscriptDelta, "nextOffset" | "hasMore"> {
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
        callId: trimmedString(call.id ?? call.call_id ?? call.toolCallId, 240),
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
        callId: trimmedString(entry.tool_call_id ?? entry.toolCallId ?? entry.call_id ?? entry.id, 240),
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

    const entryHadTools = rawToolCalls.length > 0 || Boolean(directTool);
    if (!directTool) {
      const terminal = extractTerminalStatusFromEntry(entry, false);
      if (terminal) {
        terminalState = terminal;
      } else if (entryHadTools && terminalState === "completed") {
        terminalState = null;
      }
    } else if (terminalState === "completed") {
      terminalState = null;
    }
  }

  return { toolCalls, model, latestText, terminalState, linkedChildren };
}

export async function readConversationTranscriptIncremental(
  sandboxRoot: string,
  conversationId: string,
  offset: number,
  workspaceVariants: readonly string[] = [],
  filename: "transcript.jsonl" | "transcript_full.jsonl" = "transcript.jsonl",
  signal?: AbortSignal,
): Promise<AntigravityTranscriptDelta | null> {
  const read = await readConfinedJsonlIncremental(
    sandboxRoot,
    ["brain", conversationId, ".system_generated", "logs", filename],
    offset,
    signal,
  );
  if (!read) return null;
  const parsed = parseAntigravityTranscriptEntries(read.lines, workspaceVariants);
  return { nextOffset: read.nextOffset, hasMore: read.hasMore, ...parsed };
}

export {
  MAX_SQLITE_DB_BYTES,
  MAX_SQLITE_ENTRIES,
  MAX_SQLITE_JSON_FIELD_CHARS,
  MAX_SQLITE_SNAPSHOT_PARSE_BYTES,
  readConversationSqliteSnapshot,
  readConversationSummaryIndex,
} from "./antigravity-subagent-sqlite.js";
