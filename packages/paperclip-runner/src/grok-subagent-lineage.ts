/**
 * Grok Build subagent lineage over ACPX tool events.
 *
 * Grok spawns child sessions through its `spawn_subagent` tool:
 * - Foreground (`background: false` or omitted): the `spawn_subagent` call
 *   blocks until the child finishes and settles with `rawOutput`:
 *   `{ type: "SubagentCompleted", output, subagent_id, subagent_type, ... }`.
 * - Background (`background: true`): the `spawn_subagent` call completes
 *   immediately with `"Subagent started in background.\nsubagent_id: <id>..."`
 *   while the child continues running; a later `get_command_or_subagent_output`
 *   call returns the child's terminal status and output in `rawOutput`.
 * - Child tool calls arrive on child sessions and are annotated by
 *   `createGrokSubagentProtocolGuard` with
 *   `_meta.paperclipGrokSubagent.parentToolCallId`.
 *
 * This tracker annotates `spawn_subagent` calls with `paperclipSubagent`,
 * child tool calls with `paperclipParentToolCallId`, and terminal
 * `get_command_or_subagent_output` results with `paperclipSettledSubagents`.
 * All values are display-only producer hints and grant no authority.
 */
import {
  acpToolResultText,
  type AcpxSettledSubagent,
  type AcpxSubagentAnnotations,
  type AcpxSubagentIdentity,
  type AcpxSubagentState,
} from "./claude-subagent-lineage.js";
import type { AcpRuntimeEventShape } from "./provider-events.js";

const MAX_TRACKED = 256;
const MAX_ID_BYTES = 240;
const MAX_RAW_OUTPUT_CHARS = 64_000;
const MAX_RESULT_CHARS = 4_000;
const TRUNCATED_RESULT_MARKER = "\n\n[Result truncated]";
const BACKGROUND_LAUNCH_PATTERN = /^Subagent started in background\./i;
const SUBAGENT_ID_PATTERN = /^subagent_id:\s*(\S+)/m;
const SUBAGENT_TRAILER_TAGS: ReadonlyArray<readonly [string, string]> = [
  ["<subagent_meta>", "</subagent_meta>"],
  ["<subagent_result>", "</subagent_result>"],
];

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function shortText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function boundedResult(value: string | null): string | null {
  if (!value) return null;
  return value.length > MAX_RESULT_CHARS
    ? `${value.slice(0, MAX_RESULT_CHARS - TRUNCATED_RESULT_MARKER.length).trimEnd()}${TRUNCATED_RESULT_MARKER}`
    : value;
}

function stripTagBlock(value: string, openTag: string, closeTag: string): string {
  let out = "";
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf(openTag, cursor);
    if (start === -1) {
      out += value.slice(cursor);
      break;
    }
    const end = value.indexOf(closeTag, start + openTag.length);
    if (end === -1) {
      out += value.slice(cursor);
      break;
    }
    const before = value.slice(cursor, start).trimEnd();
    if (before) out += (out ? "\n" : "") + before;
    cursor = end + closeTag.length;
    while (cursor < value.length && /\s/.test(value[cursor]!)) cursor += 1;
  }
  return out;
}

function stripSubagentTrailers(value: string | null): string | null {
  if (!value) return null;
  let cleaned = value.length > MAX_RAW_OUTPUT_CHARS ? value.slice(0, MAX_RAW_OUTPUT_CHARS) : value;
  for (const [openTag, closeTag] of SUBAGENT_TRAILER_TAGS) {
    cleaned = stripTagBlock(cleaned, openTag, closeTag);
  }
  const trimmed = cleaned.trim();
  return trimmed || null;
}

function boundedId(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return Buffer.byteLength(value) <= MAX_ID_BYTES ? value : null;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_TRACKED) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function subagentTerminalState(value: unknown): AcpxSubagentState | null {
  const status = typeof value === "string" ? value.toLowerCase() : "";
  if (status === "completed") return "completed";
  if (status === "failed" || status === "error") return "failed";
  if (["killed", "stopped", "cancelled", "canceled"].includes(status)) return "interrupted";
  return null;
}

function grokRawOutputText(rawOutput: unknown, content: unknown): string | null {
  const output = record(rawOutput);
  if (typeof output.output === "string") {
    const capped = output.output.slice(0, MAX_RAW_OUTPUT_CHARS).trim();
    if (capped) return capped;
  }
  if (typeof output.text === "string") {
    const capped = output.text.slice(0, MAX_RAW_OUTPUT_CHARS).trim();
    if (capped) return capped;
  }
  const direct = acpToolResultText(rawOutput, MAX_RAW_OUTPUT_CHARS);
  if (direct) return direct;
  if (Array.isArray(content)) {
    const chunks = content
      .flatMap((entry) => {
        const item = record(entry);
        const nested = item.type === "content" ? record(item.content) : item;
        return nested.type === "text" && typeof nested.text === "string"
          ? [nested.text.slice(0, MAX_RAW_OUTPUT_CHARS)]
          : [];
      })
      .join("\n\n")
      .slice(0, MAX_RAW_OUTPUT_CHARS)
      .trim();
    if (chunks) return chunks;
  }
  return null;
}

function extractBackgroundSubagentId(text: string | null, rawOutput: unknown): string | null {
  const direct = boundedId(record(rawOutput).subagent_id);
  if (direct) return direct;
  if (!text) return null;
  const match = SUBAGENT_ID_PATTERN.exec(text);
  return boundedId(match?.[1]?.trim() ?? null);
}

interface GrokWaitResultEntry {
  taskId: string;
  status: AcpxSubagentState | null;
  output: string | null;
}

function extractWaitResultEntries(
  rawOutput: unknown,
  requestedTaskIds: readonly string[],
): GrokWaitResultEntry[] {
  const output = record(rawOutput);
  const multi = record(output.MultiResult);
  if (Array.isArray(multi.results)) {
    return multi.results.flatMap((entry) => {
      const item = record(entry);
      const taskId = boundedId(item.task_id);
      if (!taskId) return [];
      return [
        {
          taskId,
          status: subagentTerminalState(item.status),
          output: typeof item.output === "string" ? item.output : null,
        },
      ];
    });
  }
  const single =
    Object.keys(record(output.SingleResult)).length > 0
      ? record(output.SingleResult)
      : Object.keys(record(output.Result)).length > 0
        ? record(output.Result)
        : output;
  const singleTaskId =
    boundedId(single.task_id) ?? (requestedTaskIds.length === 1 ? requestedTaskIds[0] ?? null : null);
  if (!singleTaskId) return [];
  const hasExplicitStatus = typeof single.status === "string" && single.status.trim().length > 0;
  const status = subagentTerminalState(single.status);
  if (hasExplicitStatus && status === null) return [];
  const text =
    typeof single.output === "string"
      ? single.output
      : typeof single.text === "string"
        ? single.text
        : null;
  if (!status && text === null) return [];
  return [{ taskId: singleTaskId, status: status ?? "completed", output: text }];
}

export function createGrokSubagentLineageTracker<
  T extends AcpRuntimeEventShape,
>(projectToolCallId: (toolCallId: string) => string = (id) => id): (event: T) => T & AcpxSubagentAnnotations {
  const subagents = new Map<string, AcpxSubagentIdentity>();
  const subagentIdToToolCall = new Map<string, string>();
  const parents = new Map<string, string>();
  const waitTaskIds = new Map<string, string[]>();

  return (event) => {
    if (event.type !== "tool_call" || typeof event.toolCallId !== "string") return event;
    const toolCallId = event.toolCallId;
    const meta = record(event._meta);
    const xaiTool = record(meta["x.ai/tool"]);
    const toolName = shortText(xaiTool.name, 160)?.toLowerCase() ?? null;
    const title = shortText(event.title, 4_000);
    const input = record(event.rawInput);
    const known = subagents.get(toolCallId);

    const isSpawnSubagent =
      known !== undefined ||
      toolName === "spawn_subagent" ||
      title?.toLowerCase() === "spawn_subagent" ||
      typeof input.subagent_type === "string";

    if (isSpawnSubagent) {
      const outputRecord = record(event.rawOutput);
      const outputText = grokRawOutputText(event.rawOutput, event.content);
      const launchedAsync =
        outputText !== null && BACKGROUND_LAUNCH_PATTERN.test(outputText);
      const isAsync =
        known?.async === true ||
        launchedAsync ||
        meta.subagentBackground === true ||
        input.background === true ||
        input.run_in_background === true;
      const subagentId = extractBackgroundSubagentId(outputText, event.rawOutput);
      if (subagentId) remember(subagentIdToToolCall, subagentId, toolCallId);

      const titleDescription =
        title && title.toLowerCase() !== "spawn_subagent" ? title : null;
      const spawnStatusState = subagentTerminalState(event.status);
      const failedOrCancelledSpawn =
        spawnStatusState === "failed" || spawnStatusState === "interrupted"
          ? spawnStatusState
          : null;
      const foregroundResult =
        !launchedAsync &&
        (failedOrCancelledSpawn !== null || outputRecord.type === "SubagentCompleted" || !isAsync)
          ? boundedResult(stripSubagentTrailers(outputText))
          : null;

      const next: AcpxSubagentIdentity = {
        role:
          shortText(input.subagent_type, 160) ??
          shortText(outputRecord.subagent_type, 160) ??
          known?.role ??
          null,
        description:
          shortText(input.description, 4_000) ??
          titleDescription ??
          known?.description ??
          null,
        prompt: shortText(input.prompt, 4_000) ?? known?.prompt ?? null,
        model: shortText(input.model, 240) ?? known?.model ?? null,
        progress: known?.progress ?? null,
        async: isAsync,
        state:
          known?.state && known.state !== "running"
            ? known.state
            : failedOrCancelledSpawn ?? (isAsync ? "running" : null),
        result: known?.result ?? foregroundResult,
      };
      remember(subagents, toolCallId, next);
      return { ...event, paperclipSubagent: next };
    }

    // Track `get_command_or_subagent_output` so completed background subagents settle.
    const isWaitCall =
      waitTaskIds.has(toolCallId) ||
      toolName === "get_command_or_subagent_output" ||
      title?.toLowerCase() === "get_command_or_subagent_output" ||
      record(event.rawOutput).type === "TaskOutput";

    if (isWaitCall) {
      const inputIds: string[] = [];
      if (Array.isArray(input.task_ids)) {
        for (const entry of input.task_ids) {
          const id = boundedId(entry);
          if (id) inputIds.push(id);
        }
      }
      const singleInputId = boundedId(input.task_id);
      if (singleInputId && !inputIds.includes(singleInputId)) inputIds.push(singleInputId);
      if (inputIds.length > 0) remember(waitTaskIds, toolCallId, inputIds);

      if (event.status === "completed" && event.rawOutput !== undefined) {
        const entries = extractWaitResultEntries(
          event.rawOutput,
          waitTaskIds.get(toolCallId) ?? [],
        );
        const settled: AcpxSettledSubagent[] = [];
        for (const entry of entries) {
          if (!entry.status) continue;
          const parentToolCallId = subagentIdToToolCall.get(entry.taskId);
          if (!parentToolCallId) continue;
          const existing = subagents.get(parentToolCallId);
          if (!existing || (existing.state !== null && existing.state !== "running")) continue;
          const updated: AcpxSubagentIdentity = {
            ...existing,
            state: entry.status,
            result: boundedResult(stripSubagentTrailers(entry.output)) ?? existing.result,
          };
          remember(subagents, parentToolCallId, updated);
          settled.push({ toolCallId: parentToolCallId, subagent: updated });
        }
        if (settled.length > 0) {
          return { ...event, paperclipSettledSubagents: settled };
        }
      }
    }

    // Child session tool calls annotated by createGrokSubagentProtocolGuard.
    const grokSubagent = record(meta.paperclipGrokSubagent);
    const rawParent = boundedId(grokSubagent.parentToolCallId);
    const parent = rawParent ? projectToolCallId(rawParent) : parents.get(toolCallId);
    if (!parent || parent === toolCallId) return event;
    remember(parents, toolCallId, parent);
    return { ...event, paperclipParentToolCallId: parent };
  };
}
