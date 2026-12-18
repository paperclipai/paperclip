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
const SUBAGENT_ID_PATTERN = /^subagent_id:\s*(\S+)/m;
const IGNORED_CHILD_NOTIFICATION_METHOD = "_paperclip/grok_child_ignored";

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

    // Parent `_x.ai/session_notification` carries `subagent_spawned` with child_session_id
    if (
      message.method === "_x.ai/session_notification" &&
      sessionUpdate === "subagent_spawned" &&
      (parentSessionId === null || sessionId === parentSessionId)
    ) {
      const childSessionId =
        nonEmptyString(update.child_session_id) ?? nonEmptyString(update.subagent_id);
      if (childSessionId && !childToParentToolCall.has(childSessionId)) {
        const matched = matchPendingSpawn(
          nonEmptyString(update.description),
          nonEmptyString(update.subagent_type),
        );
        if (matched) bindChildToParent(childSessionId, matched.toolCallId);
      }
      return;
    }

    if (message.method !== "session/update" || !sessionUpdate) return;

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
