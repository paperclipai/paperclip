/**
 * Antigravity subagent lineage over ACPX tool events.
 *
 * Antigravity (`agy acp`) spawns subagents in two ways:
 *
 * 1. Normal mode: `invoke_subagent` tool calls (`title: "Run invoke_subagent"`,
 *    `rawInput: { Prompt, Role, TypeName, Model? }`). The tool call runs
 *    synchronously (`in_progress` -> `completed` / `failed` / `cancelled`).
 * 2. `/swarm` mode: `swarm` tool calls with `action: "add"` (`name`, `brief`,
 *    optional `model`) launch an asynchronous helper whose `add` tool call
 *    completes immediately at launch, and a later `swarm` call with
 *    `action: "kill" | "remove" | "stop"` settles that helper by name.
 *
 * This tracker remembers subagent identity per tool call (and active swarm
 * helpers by name) and annotates matching events with `paperclipSubagent` so
 * `canonicalProviderEventsFromAcpxRuntimeEvent` emits canonical
 * `paperclip.delegation.v1` events. All values are producer display hints and
 * grant no authority.
 */
import {
  acpToolResultText,
  type AcpxSubagentAnnotations,
  type AcpxSubagentIdentity,
  type AcpxSubagentState,
} from "../../claude-subagent-lineage.js";
import type { AcpRuntimeEventShape } from "../../provider-events.js";

export type AntigravitySwarmDelegationMeta =
  | {
      action: "add";
      name: string;
      summary: string | null;
      prompt: string | null;
      model: string | null;
    }
  | {
      action: "stop";
      name: string;
    };

export interface AntigravitySwarmEventAnnotation {
  paperclipAntigravitySwarm?: AntigravitySwarmDelegationMeta;
}

const MAX_TRACKED = 256;
const MAX_RESULT_CHARS = 4_000;
const TRUNCATED_RESULT_MARKER = "\n\n[Result truncated]";
const INVOKE_SUBAGENT_TITLE = /^(?:run\s+)?invoke_subagent$/i;
const SWARM_TITLE = /^(?:run\s+)?swarm$/i;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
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

function firstSentence(value: string | null, limit = 240): string | null {
  if (!value) return null;
  const compact = value.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  const sentence = /^(.+?[.!?])(\s|$)/.exec(compact)?.[1];
  const candidate = sentence ? sentence.replace(/[.!?]$/, "") : compact;
  return candidate.length > limit ? `${candidate.slice(0, limit - 1)}…` : candidate;
}

function acpContentText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const entry of content.slice(0, 16)) {
    const outer = record(entry);
    const inner = outer.type === "content" ? record(outer.content) : outer;
    if (inner.type === "text" && typeof inner.text === "string" && inner.text.trim()) {
      parts.push(inner.text.trim());
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

function normalizedStatus(value: unknown): "running" | "completed" | "failed" | "interrupted" {
  const status = typeof value === "string" ? value.trim().toLowerCase().replaceAll("_", "-") : "";
  if (status === "completed" || status === "success") return "completed";
  if (status === "failed" || status === "error") return "failed";
  if (status === "cancelled" || status === "canceled" || status === "interrupted" || status === "aborted") {
    return "interrupted";
  }
  return "running";
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_TRACKED) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function sanitizeHelperName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[^a-zA-Z0-9 _.-]/g, "").trim().slice(0, 160);
}

function swarmMetaFromEvent(event: AcpRuntimeEventShape & AntigravitySwarmEventAnnotation): AntigravitySwarmDelegationMeta | null {
  const annotated = event.paperclipAntigravitySwarm;
  if (annotated && (annotated.action === "add" || annotated.action === "stop")) {
    return annotated;
  }
  const detailName = shortText(record(event.paperclipToolDetail).toolName, 160)?.toLowerCase() ?? "";
  const rawName = shortText(event.name, 160)?.toLowerCase() ?? "";
  const title = shortText(event.title, 240) ?? "";
  if (detailName !== "swarm" && rawName !== "swarm" && !SWARM_TITLE.test(title)) {
    return null;
  }
  const input = { ...record(event.rawInput), ...record(event.args) };
  const action = shortText(input.action, 40)?.toLowerCase();
  if (action === "add") {
    const name = sanitizeHelperName(input.name) || "helper";
    const brief = shortText(input.brief, 4_000);
    const summary = /^monitor$/i.test(name)
      ? "Watches for stalls"
      : (firstSentence(brief, 240) ?? `Helper ${name}`);
    return {
      action: "add",
      name,
      summary,
      prompt: brief,
      model: shortText(input.model, 240),
    };
  }
  if (action === "kill" || action === "remove" || action === "stop") {
    const name = sanitizeHelperName(input.name);
    return name ? { action: "stop", name } : null;
  }
  return null;
}

function isInvokeSubagentEvent(event: AcpRuntimeEventShape): boolean {
  const detailName = shortText(record(event.paperclipToolDetail).toolName, 160)?.toLowerCase() ?? "";
  const rawName = shortText(event.name, 160)?.toLowerCase() ?? "";
  const title = shortText(event.title, 240) ?? "";
  return detailName === "invoke_subagent" || rawName === "invoke_subagent" || INVOKE_SUBAGENT_TITLE.test(title);
}

export interface AntigravitySubagentLineageTracker<
  T extends AcpRuntimeEventShape & AntigravitySwarmEventAnnotation = AcpRuntimeEventShape & AntigravitySwarmEventAnnotation,
> {
  (event: T): T & AcpxSubagentAnnotations;
  /**
   * Settle any still-running swarm helpers when the turn completes cleanly
   * without explicit `swarm(action: "kill" | "remove" | "stop")` calls.
   */
  settle(): Array<AcpRuntimeEventShape & AcpxSubagentAnnotations>;
}

export function createAntigravitySubagentLineageTracker<
  T extends AcpRuntimeEventShape & AntigravitySwarmEventAnnotation,
>(): AntigravitySubagentLineageTracker<T> {
  const invokeSubagents = new Map<string, AcpxSubagentIdentity>();
  const swarmSubagents = new Map<string, { helperKey: string; identity: AcpxSubagentIdentity }>();
  const activeSwarmHelpers = new Map<string, string>();
  const pendingStopCalls = new Map<string, string>();

  const track = (event: T): T & AcpxSubagentAnnotations => {
    if (event.type !== "tool_call" || typeof event.toolCallId !== "string" || !event.toolCallId) {
      return event;
    }
    const toolCallId = event.toolCallId;
    const status = normalizedStatus(event.status);
    const outputText = boundedResult(acpToolResultText(event.rawOutput) ?? acpContentText(event.content));

    // 1. `/swarm` add / kill / remove / stop
    const swarmMeta = swarmMetaFromEvent(event);
    const knownSwarm = swarmSubagents.get(toolCallId);
    if (swarmMeta?.action === "add" || knownSwarm !== undefined) {
      const helperName = swarmMeta?.action === "add" ? swarmMeta.name : (knownSwarm?.identity.role ?? "helper");
      const helperKey = helperName.toLowerCase();
      const previous = knownSwarm?.identity;
      let state: AcpxSubagentState;
      if (status === "failed") {
        state = "failed";
        if (activeSwarmHelpers.get(helperKey) === toolCallId) activeSwarmHelpers.delete(helperKey);
      } else if (status === "interrupted") {
        state = "interrupted";
        if (activeSwarmHelpers.get(helperKey) === toolCallId) activeSwarmHelpers.delete(helperKey);
      } else {
        // `swarm(action: "add")` completes immediately on launch while the helper runs asynchronously.
        state = previous?.state && previous.state !== "running" ? previous.state : "running";
        if (state === "running" && helperKey) {
          remember(activeSwarmHelpers, helperKey, toolCallId);
        }
      }
      const next: AcpxSubagentIdentity = {
        delegationId: toolCallId,
        role: helperName || previous?.role || null,
        description: (swarmMeta?.action === "add" ? swarmMeta.summary : null) ?? previous?.description ?? null,
        prompt: (swarmMeta?.action === "add" ? swarmMeta.prompt : null) ?? previous?.prompt ?? null,
        model: (swarmMeta?.action === "add" ? swarmMeta.model : null) ?? previous?.model ?? null,
        progress: previous?.progress ?? null,
        async: true,
        state,
        result: state === "running" ? null : (outputText ?? previous?.result ?? null),
      };
      remember(swarmSubagents, toolCallId, { helperKey, identity: next });
      return { ...event, paperclipSubagent: next };
    }

    const stopHelperKey = swarmMeta?.action === "stop"
      ? swarmMeta.name.toLowerCase()
      : pendingStopCalls.get(toolCallId);
    if (stopHelperKey) {
      if (status === "running") {
        remember(pendingStopCalls, toolCallId, stopHelperKey);
        return event;
      }
      pendingStopCalls.delete(toolCallId);
      if (status !== "completed") {
        return event;
      }
      const spawnToolCallId = activeSwarmHelpers.get(stopHelperKey);
      if (!spawnToolCallId) return event;
      activeSwarmHelpers.delete(stopHelperKey);
      const tracked = swarmSubagents.get(spawnToolCallId);
      if (!tracked) return event;
      const settled: AcpxSubagentIdentity = {
        ...tracked.identity,
        delegationId: spawnToolCallId,
        state: "completed",
        result: outputText ?? tracked.identity.result ?? null,
      };
      remember(swarmSubagents, spawnToolCallId, { helperKey: tracked.helperKey, identity: settled });
      return { ...event, paperclipSubagent: settled };
    }

    // 2. Normal mode `invoke_subagent`
    const knownInvoke = invokeSubagents.get(toolCallId);
    if (knownInvoke !== undefined || isInvokeSubagentEvent(event)) {
      const input = { ...record(event.rawInput), ...record(event.args) };
      const rawTypeName = shortText(input.TypeName ?? input.typeName ?? input.type_name, 160);
      const rawRole = shortText(input.Role ?? input.role, 160);
      const rawDescription = shortText(input.Description ?? input.description ?? input.Summary ?? input.summary, 4_000);
      const rawPrompt = shortText(input.Prompt ?? input.prompt, 4_000);
      const role = rawTypeName ?? rawRole ?? knownInvoke?.role ?? null;
      const description =
        rawDescription ??
        (rawTypeName && rawRole ? rawRole : null) ??
        knownInvoke?.description ??
        firstSentence(rawPrompt, 240);
      const next: AcpxSubagentIdentity = {
        delegationId: toolCallId,
        role,
        description,
        prompt: rawPrompt ?? knownInvoke?.prompt ?? null,
        model: shortText(input.Model ?? input.model, 240) ?? knownInvoke?.model ?? null,
        progress: knownInvoke?.progress ?? null,
        async: false,
        state: null,
        result: outputText ?? knownInvoke?.result ?? null,
      };
      remember(invokeSubagents, toolCallId, next);
      return { ...event, paperclipSubagent: next };
    }

    return event;
  };

  track.settle = (): Array<AcpRuntimeEventShape & AcpxSubagentAnnotations> => {
    const settledEvents: Array<AcpRuntimeEventShape & AcpxSubagentAnnotations> = [];
    for (const [helperKey, spawnToolCallId] of activeSwarmHelpers) {
      const tracked = swarmSubagents.get(spawnToolCallId);
      if (!tracked || tracked.identity.state !== "running") continue;
      const settled: AcpxSubagentIdentity = {
        ...tracked.identity,
        delegationId: spawnToolCallId,
        state: "completed",
      };
      remember(swarmSubagents, spawnToolCallId, { helperKey, identity: settled });
      settledEvents.push({
        type: "tool_call",
        tag: "tool_call_update",
        toolCallId: spawnToolCallId,
        status: "completed",
        paperclipSubagent: settled,
      });
    }
    activeSwarmHelpers.clear();
    pendingStopCalls.clear();
    return settledEvents;
  };

  return track;
}
