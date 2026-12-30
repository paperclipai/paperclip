/**
 * Antigravity subagent lineage over ACPX tool events.
 *
 * Antigravity (`agy acp`) spawns subagents in two ways:
 *
 * 1. Normal mode: `invoke_subagent` tool calls (`title: "Run invoke_subagent"`,
 *    `rawInput: { Prompt, Role, TypeName, Model? }`). In live `agy acp`, the
 *    tool call often completes immediately at launch with no `rawOutput` or
 *    `content` while the subagent runs asynchronously until turn end; when
 *    output is present (or the call fails/cancels), it settles immediately.
 * 2. `/swarm` mode: `swarm` tool calls with `action: "add"` (`name`, `brief`,
 *    optional `model`, `n`, `tasks`) launch one or more asynchronous helpers
 *    whose `add` tool call completes immediately at launch, and a later `swarm`
 *    call with `action: "kill" | "remove" | "stop"` settles that helper by name.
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
import { canonicalChildToolCallId } from "./antigravity-subagent-tail-helpers.js";

export interface AntigravitySwarmDelegationMember {
  name: string;
  summary: string | null;
  prompt: string | null;
}

export type AntigravitySwarmDelegationMeta =
  | {
      action: "add";
      name: string;
      summary: string | null;
      prompt: string | null;
      model: string | null;
      members?: readonly AntigravitySwarmDelegationMember[];
    }
  | {
      action: "stop";
      name: string;
    }
  | {
      action: "progress";
      delegationId: string;
      name?: string | null;
      model?: string | null;
      summary?: string | null;
      progress?: string | null;
      state?: AcpxSubagentState | null;
      result?: string | null;
    }
  | {
      action: "child_tool";
      delegationId: string;
    };

export interface AntigravitySwarmEventAnnotation {
  paperclipAntigravitySwarm?: AntigravitySwarmDelegationMeta;
}

const MAX_TRACKED = 256;
const MAX_SWARM_ADD_EXPANSION = 64;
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
    const rawTasks = Array.isArray(input.tasks)
      ? input.tasks.slice(0, MAX_SWARM_ADD_EXPANSION).map((item) => shortText(item, 4_000)).filter((item): item is string => item !== null)
      : [];
    const rawN = input.n;
    const count = rawTasks.length > 0
      ? rawTasks.length
      : typeof rawN === "number" && Number.isInteger(rawN) && rawN > 1
        ? Math.min(rawN, MAX_SWARM_ADD_EXPANSION)
        : 1;
    let members: AntigravitySwarmDelegationMember[] | undefined;
    if (rawTasks.length > 0 || count > 1) {
      members = Array.from({ length: count }, (_, index) => {
        const memberName = `${name}-${index + 1}`.slice(0, 160);
        const taskSlice = rawTasks[index];
        return {
          name: memberName,
          summary: taskSlice ? (firstSentence(brief ? `${taskSlice}: ${brief}` : taskSlice, 240) ?? summary) : summary,
          prompt: taskSlice ? (brief ? `${taskSlice}\n\n${brief}` : taskSlice).slice(0, 4_000) : brief,
        };
      });
    }
    return {
      action: "add",
      name,
      summary,
      prompt: brief,
      model: shortText(input.model, 240),
      ...(members ? { members } : {}),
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
>(
  projectToolCallId: (toolCallId: string) => string = (id) => id,
): AntigravitySubagentLineageTracker<T> {
  const invokeSubagents = new Map<string, AcpxSubagentIdentity>();
  const swarmSubagents = new Map<string, { helperKey: string; identity: AcpxSubagentIdentity }>();
  const swarmBatchIds = new Map<string, string[]>();
  const activeSwarmHelpers = new Map<string, string>();
  const pendingStopCalls = new Map<string, string>();

  const track = (event: T): T & AcpxSubagentAnnotations => {
    if (event.type !== "tool_call" || typeof event.toolCallId !== "string" || !event.toolCallId) {
      return event;
    }
    const annotatedMeta = event.paperclipAntigravitySwarm;
    if (annotatedMeta?.action === "child_tool") {
      const parentId = shortText(annotatedMeta.delegationId, 240);
      if (!parentId) return event;
      return { ...event, paperclipParentToolCallId: projectToolCallId(parentId) };
    }
    if (annotatedMeta?.action === "progress") {
      const targetId = shortText(annotatedMeta.delegationId, 240);
      if (!targetId) return { ...event, paperclipSuppressToolExecution: true };
      const nextProgress = shortText(annotatedMeta.progress, 240);
      const nextModel = shortText(annotatedMeta.model, 240);
      const nextSummary = shortText(annotatedMeta.summary, 4_000);
      const nextResult = boundedResult(shortText(annotatedMeta.result, MAX_RESULT_CHARS));
      const trackedSwarm = swarmSubagents.get(targetId);
      if (trackedSwarm) {
        const previous = trackedSwarm.identity;
        const nextState =
          previous.state === "completed" || previous.state === "failed" || previous.state === "interrupted"
            ? previous.state
            : (annotatedMeta.state ?? previous.state ?? "running");
        const updated: AcpxSubagentIdentity = {
          ...previous,
          delegationId: targetId,
          model: nextModel ?? previous.model,
          description: nextSummary ?? previous.description,
          progress: nextProgress ?? previous.progress,
          state: nextState,
          result: nextResult ?? previous.result,
        };
        remember(swarmSubagents, targetId, { helperKey: trackedSwarm.helperKey, identity: updated });
        if (nextState === "completed" || nextState === "failed" || nextState === "interrupted") {
          if (activeSwarmHelpers.get(trackedSwarm.helperKey) === targetId) {
            activeSwarmHelpers.delete(trackedSwarm.helperKey);
          }
        }
        return {
          ...event,
          toolCallId: targetId,
          paperclipSubagent: updated,
          paperclipSuppressToolExecution: true,
        };
      }
      const trackedInvoke = invokeSubagents.get(targetId);
      if (trackedInvoke) {
        const nextState =
          trackedInvoke.state === "completed" ||
          trackedInvoke.state === "failed" ||
          trackedInvoke.state === "interrupted"
            ? trackedInvoke.state
            : (annotatedMeta.state ?? trackedInvoke.state ?? "running");
        const updated: AcpxSubagentIdentity = {
          ...trackedInvoke,
          delegationId: targetId,
          model: nextModel ?? trackedInvoke.model,
          description: nextSummary ?? trackedInvoke.description,
          progress: nextProgress ?? trackedInvoke.progress,
          state: nextState,
          result: nextResult ?? trackedInvoke.result,
        };
        remember(invokeSubagents, targetId, updated);
        return {
          ...event,
          toolCallId: targetId,
          paperclipSubagent: updated,
          paperclipSuppressToolExecution: true,
        };
      }
      return { ...event, paperclipSuppressToolExecution: true };
    }
    const toolCallId = event.toolCallId;
    const status = normalizedStatus(event.status);
    const outputText = boundedResult(acpToolResultText(event.rawOutput) ?? acpContentText(event.content));

    // 1. `/swarm` add / kill / remove / stop
    const swarmMeta = swarmMetaFromEvent(event);
    const knownBatch = swarmBatchIds.get(toolCallId);
    const knownSwarm = swarmSubagents.get(toolCallId);
    if (swarmMeta?.action === "add" || knownBatch !== undefined || knownSwarm !== undefined) {
      const members: ReadonlyArray<{ delegationId: string; name: string; summary: string | null; prompt: string | null }> =
        swarmMeta?.action === "add" && swarmMeta.members?.length
          ? swarmMeta.members.map((member, index) => ({
              delegationId:
                swarmMeta.members!.length > 1
                  ? canonicalChildToolCallId(toolCallId, String(index + 1))
                  : toolCallId,
              name: member.name,
              summary: member.summary,
              prompt: member.prompt,
            }))
          : knownBatch !== undefined
            ? knownBatch.map((delegationId) => {
                const tracked = swarmSubagents.get(delegationId);
                return {
                  delegationId,
                  name: tracked?.identity.role ?? "helper",
                  summary: tracked?.identity.description ?? null,
                  prompt: tracked?.identity.prompt ?? null,
                };
              })
            : [
                {
                  delegationId: toolCallId,
                  name: swarmMeta?.action === "add" ? swarmMeta.name : (knownSwarm?.identity.role ?? "helper"),
                  summary: swarmMeta?.action === "add" ? swarmMeta.summary : (knownSwarm?.identity.description ?? null),
                  prompt: swarmMeta?.action === "add" ? swarmMeta.prompt : (knownSwarm?.identity.prompt ?? null),
                },
              ];

      const identities: AcpxSubagentIdentity[] = [];
      const delegationIds: string[] = [];
      for (const member of members) {
        const helperName = member.name || "helper";
        const helperKey = helperName.toLowerCase();
        const previous = swarmSubagents.get(member.delegationId)?.identity;
        let state: AcpxSubagentState;
        if (status === "failed") {
          state = "failed";
          if (activeSwarmHelpers.get(helperKey) === member.delegationId) activeSwarmHelpers.delete(helperKey);
        } else if (status === "interrupted") {
          state = "interrupted";
          if (activeSwarmHelpers.get(helperKey) === member.delegationId) activeSwarmHelpers.delete(helperKey);
        } else {
          // `swarm(action: "add")` completes immediately on launch while the helper runs asynchronously.
          state = previous?.state && previous.state !== "running" ? previous.state : "running";
          if (state === "running" && helperKey) {
            remember(activeSwarmHelpers, helperKey, member.delegationId);
          }
        }
        const next: AcpxSubagentIdentity = {
          delegationId: member.delegationId,
          role: helperName || previous?.role || null,
          description: member.summary ?? previous?.description ?? null,
          prompt: member.prompt ?? previous?.prompt ?? null,
          model: (swarmMeta?.action === "add" ? swarmMeta.model : null) ?? previous?.model ?? null,
          progress: previous?.progress ?? null,
          async: true,
          state,
          result: state === "running" ? null : (outputText ?? previous?.result ?? null),
        };
        remember(swarmSubagents, member.delegationId, { helperKey, identity: next });
        identities.push(next);
        delegationIds.push(member.delegationId);
      }
      if (identities.length > 1) {
        remember(swarmBatchIds, toolCallId, delegationIds);
        return { ...event, paperclipSubagents: identities };
      }
      return { ...event, paperclipSubagent: identities[0] };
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
      const result = outputText ?? knownInvoke?.result ?? null;
      let isAsync = knownInvoke?.async ?? false;
      let state: AcpxSubagentState | null = knownInvoke?.state ?? null;
      if (status === "failed") {
        state = "failed";
      } else if (status === "interrupted") {
        state = "interrupted";
      } else if (status === "completed") {
        if (result) {
          state = "completed";
        } else {
          // Live `agy acp` completes `invoke_subagent` immediately at launch with no output
          // while the subagent continues running asynchronously until turn settlement.
          isAsync = true;
          state = "running";
        }
      }
      const next: AcpxSubagentIdentity = {
        delegationId: toolCallId,
        role,
        description,
        prompt: rawPrompt ?? knownInvoke?.prompt ?? null,
        model: shortText(input.Model ?? input.model, 240) ?? knownInvoke?.model ?? null,
        progress: knownInvoke?.progress ?? null,
        async: isAsync,
        state,
        result: state === "running" ? null : result,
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
      if (!tracked || (tracked.identity.state !== "running" && tracked.identity.state !== "waiting")) continue;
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
    for (const [callId, identity] of invokeSubagents) {
      if (!identity.async || (identity.state !== "running" && identity.state !== "waiting")) continue;
      const settled: AcpxSubagentIdentity = {
        ...identity,
        delegationId: callId,
        state: "completed",
      };
      remember(invokeSubagents, callId, settled);
      settledEvents.push({
        type: "tool_call",
        tag: "tool_call_update",
        toolCallId: callId,
        status: "completed",
        paperclipSubagent: settled,
      });
    }
    return settledEvents;
  };

  return track;
}
