/**
 * Grok Build emits `session/update` notifications for both the parent session
 * and any spawned child subagent sessions on the same ACP stdio stream.
 *
 * ACPX's `runtimeEventFromMessage` does not filter `session/update` by
 * `params.sessionId`, so without a guard:
 * - child `agent_message_chunk` / `agent_thought_chunk` frames would leak into
 *   the parent turn's assistant text and reasoning streams; and
 * - child `tool_call` / `tool_call_update` frames would appear as unlinked
 *   top-level tool calls instead of children of their spawning `spawn_subagent`
 *   delegation.
 *
 * This guard observes the parent session id, correlates each child session id
 * to its spawning `spawn_subagent` toolCallId, annotates child tool updates
 * with `_meta.paperclipGrokSubagent.parentToolCallId`, and suppresses non-tool
 * child `session/update` frames from polluting the parent turn.
 */

const MAX_PENDING_SESSION_OPENS = 16;
const MAX_TRACKED_SUBAGENTS = 256;
const MAX_PROGRESS_TOOLS = 32;
const SUBAGENT_ID_PATTERN = /^subagent_id:\s*(\S+)/m;
const IGNORED_CHILD_NOTIFICATION_METHOD = "_paperclip/grok_child_ignored";

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function boundedStringList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const all: string[] = [];
  for (const entry of value) {
    const item = nonEmptyString(entry);
    if (item) all.push(item.slice(0, 160));
  }
  return all.length > limit ? all.slice(-limit) : all;
}

/**
 * Decodes Grok Build's `run_terminal_command` `rawOutput: { type: "Bash", output: number[] }`
 * UTF-8 byte array into a human-readable string. Returns null for any other payload shape.
 */
export function decodeGrokBashRawOutput(value: unknown): string | null {
  const outputRecord = record(value);
  if (outputRecord.type !== "Bash" || !Array.isArray(outputRecord.output)) return null;
  const rawBytes = outputRecord.output;
  if (rawBytes.length === 0) return "";
  const bytes = new Uint8Array(rawBytes.length);
  for (let index = 0; index < rawBytes.length; index += 1) {
    const entry = rawBytes[index];
    if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0 || entry > 255) {
      return null;
    }
    bytes[index] = entry;
  }
  return Buffer.from(bytes).toString("utf8");
}

interface PendingSpawn {
  toolCallId: string;
  description: string | null;
  subagentType: string | null;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function isSpawnSubagentUpdate(update: Record<string, unknown>): boolean {
  const toolMeta = record(record(update._meta)["x.ai/tool"]);
  if (nonEmptyString(toolMeta.name)?.toLowerCase() === "spawn_subagent") return true;
  if (nonEmptyString(update.title)?.toLowerCase() === "spawn_subagent") return true;
  const rawInput = record(update.rawInput);
  return typeof rawInput.subagent_type === "string" && rawInput.subagent_type.trim().length > 0;
}

function extractSubagentIdFromOutput(rawOutput: unknown): string | null {
  const output = record(rawOutput);
  const direct = nonEmptyString(output.subagent_id);
  if (direct) return direct;
  const text = typeof rawOutput === "string" ? rawOutput : nonEmptyString(output.text);
  if (!text) return null;
  const match = SUBAGENT_ID_PATTERN.exec(text);
  return match?.[1]?.trim() || null;
}

function isFailedOrCancelledStatus(value: unknown): boolean {
  const status = nonEmptyString(value)?.toLowerCase();
  return (
    status === "failed" ||
    status === "error" ||
    status === "cancelled" ||
    status === "canceled" ||
    status === "killed" ||
    status === "stopped"
  );
}

export function createGrokSubagentProtocolGuard(): (
  direction: "inbound" | "outbound",
  value: unknown,
) => void {
  let parentSessionId: string | null = null;
  const pendingSessionOpenIds = new Set<string | number>();
  const pendingSpawns: PendingSpawn[] = [];
  const spawnToolCallIds = new Set<string>();
  const boundSpawnToolCallIds = new Set<string>();
  const childToParentToolCall = new Map<string, string>();
  const backgroundedCommands = new Set<string>();

  const rememberBoundedSet = (set: Set<string>, value: string): void => {
    if (!set.has(value) && set.size >= MAX_TRACKED_SUBAGENTS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(value);
  };

  const removePendingSpawn = (toolCallId: string): void => {
    const index = pendingSpawns.findIndex((item) => item.toolCallId === toolCallId);
    if (index >= 0) pendingSpawns.splice(index, 1);
  };

  const rememberPendingSpawn = (entry: PendingSpawn): void => {
    if (boundSpawnToolCallIds.has(entry.toolCallId)) return;
    const existing = pendingSpawns.find((item) => item.toolCallId === entry.toolCallId);
    if (existing) {
      if (entry.description) existing.description = entry.description;
      if (entry.subagentType) existing.subagentType = entry.subagentType;
      return;
    }
    if (pendingSpawns.length >= MAX_TRACKED_SUBAGENTS) pendingSpawns.shift();
    pendingSpawns.push(entry);
  };

  const bindChildToParent = (childSessionId: string, parentToolCallId: string): void => {
    rememberBounded(childToParentToolCall, childSessionId, parentToolCallId, MAX_TRACKED_SUBAGENTS);
    rememberBoundedSet(boundSpawnToolCallIds, parentToolCallId);
    removePendingSpawn(parentToolCallId);
  };

  const matchPendingSpawn = (description: string | null, subagentType: string | null): PendingSpawn | null => {
    if (pendingSpawns.length === 0) return null;
    if (description || subagentType) {
      const exactIndex = pendingSpawns.findIndex(
        (item) =>
          (description === null || item.description === description) &&
          (subagentType === null || item.subagentType === subagentType),
      );
      if (exactIndex >= 0) return pendingSpawns[exactIndex] ?? null;
    }
    return pendingSpawns[0] ?? null;
  };

  return (direction, value) => {
    const message = record(value);

    if (direction === "outbound") {
      const method = message.method;
      if (method === "session/new" || method === "session/load" || method === "session/resume") {
        if (typeof message.id === "string" || typeof message.id === "number") {
          if (pendingSessionOpenIds.size >= MAX_PENDING_SESSION_OPENS) {
            const oldest = pendingSessionOpenIds.values().next().value;
            if (oldest !== undefined) pendingSessionOpenIds.delete(oldest);
          }
          pendingSessionOpenIds.add(message.id);
        }
        const requestedSessionId = nonEmptyString(record(message.params).sessionId);
        if (requestedSessionId) parentSessionId = requestedSessionId;
      } else if (method === "session/prompt") {
        const promptSessionId = nonEmptyString(record(message.params).sessionId);
        if (promptSessionId) parentSessionId = promptSessionId;
      }
      return;
    }

    // Inbound response to session/new / session/load / session/resume
    if (
      message.method === undefined &&
      (typeof message.id === "string" || typeof message.id === "number") &&
      pendingSessionOpenIds.has(message.id)
    ) {
      pendingSessionOpenIds.delete(message.id);
      if (message.error === undefined) {
        const openedSessionId = nonEmptyString(record(message.result).sessionId);
        if (openedSessionId) parentSessionId = openedSessionId;
      }
      return;
    }

    const params = record(message.params);
    const sessionId = nonEmptyString(params.sessionId);
    const update = record(params.update);
    const sessionUpdate = nonEmptyString(update.sessionUpdate);

    // Parent `_x.ai/session_notification` carries `subagent_spawned`,
    // `subagent_progress`, and `subagent_finished` for spawned child sessions.
    if (
      message.method === "_x.ai/session_notification" &&
      (parentSessionId === null || sessionId === parentSessionId)
    ) {
      const childSessionId =
        nonEmptyString(update.child_session_id) ?? nonEmptyString(update.subagent_id);
      if (sessionUpdate === "subagent_spawned") {
        let parentToolCallId = childSessionId ? childToParentToolCall.get(childSessionId) ?? null : null;
        if (childSessionId && !parentToolCallId) {
          const matched = matchPendingSpawn(
            nonEmptyString(update.description),
            nonEmptyString(update.subagent_type),
          );
          if (matched) {
            bindChildToParent(childSessionId, matched.toolCallId);
            parentToolCallId = matched.toolCallId;
          }
        }
        if (childSessionId && parentToolCallId) {
          const model = nonEmptyString(update.model);
          const subagentType = nonEmptyString(update.subagent_type);
          const description = nonEmptyString(update.description);
          message.method = "session/update";
          params.update = {
            sessionUpdate: "tool_call_update",
            toolCallId: parentToolCallId,
            _meta: {
              paperclipGrokSubagent: {
                parentToolCallId,
                childSessionId,
                event: "spawned",
                ...(model ? { model } : {}),
                ...(subagentType ? { subagentType } : {}),
                ...(description ? { description } : {}),
              },
            },
          };
        }
        return;
      }
      if (sessionUpdate === "subagent_progress") {
        const parentToolCallId = childSessionId ? childToParentToolCall.get(childSessionId) ?? null : null;
        if (childSessionId && parentToolCallId) {
          const durationMs = nonNegativeNumber(update.duration_ms);
          const turnCount = nonNegativeInteger(update.turn_count);
          const toolCallCount = nonNegativeInteger(update.tool_call_count);
          const tokensUsed = nonNegativeInteger(update.tokens_used);
          const contextUsagePct = nonNegativeNumber(update.context_usage_pct);
          const toolsUsed = boundedStringList(update.tools_used, MAX_PROGRESS_TOOLS);
          message.method = "session/update";
          params.update = {
            sessionUpdate: "tool_call_update",
            toolCallId: parentToolCallId,
            _meta: {
              paperclipGrokSubagent: {
                parentToolCallId,
                childSessionId,
                event: "progress",
                progress: {
                  ...(durationMs !== null ? { durationMs } : {}),
                  ...(turnCount !== null ? { turnCount } : {}),
                  ...(toolCallCount !== null ? { toolCallCount } : {}),
                  ...(tokensUsed !== null ? { tokensUsed } : {}),
                  ...(contextUsagePct !== null ? { contextUsagePct } : {}),
                  ...(toolsUsed.length > 0 ? { toolsUsed } : {}),
                },
              },
            },
          };
        }
        return;
      }
      if (sessionUpdate === "subagent_finished") {
        const parentToolCallId = childSessionId ? childToParentToolCall.get(childSessionId) ?? null : null;
        if (childSessionId && parentToolCallId) {
          const status = nonEmptyString(update.status) ?? "completed";
          const output = typeof update.output === "string" ? update.output : null;
          message.method = "session/update";
          params.update = {
            sessionUpdate: "tool_call_update",
            toolCallId: parentToolCallId,
            ...(output !== null ? { rawOutput: { type: "SubagentFinished", output } } : {}),
            _meta: {
              paperclipGrokSubagent: {
                parentToolCallId,
                childSessionId,
                event: "finished",
                status,
              },
            },
          };
        }
        return;
      }
      return;
    }

    if (message.method !== "session/update" || !sessionUpdate) return;

    // Decode Grok Bash UTF-8 byte-array rawOutput at the Grok protocol boundary
    // so downstream shared event mappers and sidecar output framing stay provider-neutral.
    if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
      const decodedBashOutput = decodeGrokBashRawOutput(update.rawOutput);
      if (decodedBashOutput !== null) {
        update.rawOutput = decodedBashOutput;
      }
      const commandId = nonEmptyString(update.toolCallId);
      if (commandId && record(update.rawOutput).type === "BackgroundTaskStarted") {
        rememberBoundedSet(backgroundedCommands, commandId);
      } else if (commandId && update.status === "in_progress" && backgroundedCommands.has(commandId)) {
        update.status = "completed";
      }
    }

    // Parent session `spawn_subagent` tool calls
    if (parentSessionId === null || sessionId === null || sessionId === parentSessionId) {
      if (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") return;
      const toolCallId = nonEmptyString(update.toolCallId);
      if (!toolCallId) return;
      const isSpawn = spawnToolCallIds.has(toolCallId) || isSpawnSubagentUpdate(update);
      if (!isSpawn) return;
      if (!spawnToolCallIds.has(toolCallId)) {
        if (spawnToolCallIds.size >= MAX_TRACKED_SUBAGENTS) {
          const oldest = spawnToolCallIds.values().next().value;
          if (oldest !== undefined) spawnToolCallIds.delete(oldest);
        }
        spawnToolCallIds.add(toolCallId);
      }
      const rawInput = record(update.rawInput);
      const childSessionId = extractSubagentIdFromOutput(update.rawOutput);
      if (childSessionId) {
        bindChildToParent(childSessionId, toolCallId);
      } else if (isFailedOrCancelledStatus(update.status)) {
        removePendingSpawn(toolCallId);
      } else {
        rememberPendingSpawn({
          toolCallId,
          description: nonEmptyString(rawInput.description),
          subagentType: nonEmptyString(rawInput.subagent_type),
        });
      }
      return;
    }

    // Child session `session/update`:
    // Link child tool calls to their spawning `spawn_subagent` call; suppress
    // non-tool updates so child text/thoughts do not pollute the parent turn.
    if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
      const parentToolCallId = childToParentToolCall.get(sessionId);
      if (parentToolCallId) {
        const existingMeta = record(update._meta);
        update._meta = {
          ...existingMeta,
          paperclipGrokSubagent: {
            parentToolCallId,
            childSessionId: sessionId,
          },
        };
      }
      return;
    }

    // Rewrite to a private extension notification so @agentclientprotocol/sdk
    // does not log a Zod validation error on `session/update` and acpx ignores
    // it without leaking child text/thoughts into the parent turn.
    message.method = IGNORED_CHILD_NOTIFICATION_METHOD;
  };
}
