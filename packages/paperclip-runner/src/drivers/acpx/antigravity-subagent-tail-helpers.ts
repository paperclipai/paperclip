import { createHash } from "node:crypto";
import type { AcpxSubagentState } from "../../claude-subagent-lineage.js";
import type {
  AntigravitySwarmBoardEntry,
  AntigravitySwarmMemberSnapshot,
} from "./antigravity-subagent-artifacts.js";

export const DEFAULT_INITIAL_POLL_MS = 250;
export const DEFAULT_MAX_POLL_MS = 1_000;
export const MAX_TRACKED_DELEGATIONS = 64;
export const MAX_CHILD_TOOLS_PER_DELEGATION = 64;
export const MAX_SWEEPS = 1_200;
export const MAX_SWARM_ADD_EXPANSION = 64;
export const MAX_DRAIN_CATCHUP_PASSES = 16;
export const MAX_CANONICAL_CHILD_TOOL_CALL_ID_LENGTH = 160;
const CHILD_TOOL_CALL_HASH_LENGTH = 24;

export const SWARM_BOOKKEEPING_TOOLS = new Set([
  "read_board",
  "swarm_wait",
  "schedule",
  "post_message",
  "update_steps",
]);

export type ChildToolStatus = "running" | "completed" | "failed" | "interrupted";
export type ChildToolSource = "artifact" | "live";

export interface EmittedChildToolState {
  toolCallId: string;
  status: ChildToolStatus;
  hasLiveTerminal: boolean;
  toolName: string | null;
  kind: string | null;
  subject: string;
  rawOutputSignature: string;
  contentSignature: string;
  locationsSignature: string;
  rawInputSignature: string;
  detailSignature: string;
}

export interface IncomingChildToolSnapshot {
  toolCallId: string;
  status: ChildToolStatus;
  source: ChildToolSource;
  toolName: string | null;
  kind: string | null;
  subject: string;
  rawOutput: unknown;
  content: unknown;
  locations: unknown;
  rawInput: unknown;
  detail: unknown;
}

export interface ChildToolEmissionDecision {
  emit: boolean;
  effectiveStatus: ChildToolStatus;
  nextState: EmittedChildToolState;
}

export interface TrackedDelegation {
  delegationId: string;
  kind: "invoke_subagent" | "swarm";
  name: string;
  helperKey: string | null;
  childConversationId: string | null;
  model: string | null;
  summary: string | null;
  progress: string | null;
  state: AcpxSubagentState;
  result: string | null;
  lastMemberWakeMode: string | null;
  lastEmittedSignature: string;
  emittedChildTools: Map<string, EmittedChildToolState>;
}

export type TrackedDelegationSeed = Omit<
  TrackedDelegation,
  "lastMemberWakeMode" | "lastEmittedSignature" | "emittedChildTools"
>;

export type DelegationUpdateAction =
  | { type: "register"; entries: TrackedDelegationSeed[] }
  | { type: "stop_swarm"; helperKey: string };

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function shortText(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, limit) : null;
}

export function sanitizeHelperName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[^a-zA-Z0-9 _.-]/g, "").trim().slice(0, 160);
}

export function stripBoardMarkers(text: string): string {
  return text
    .replace(/@[a-z0-9_-]+\s*/gi, "")
    .replace(/\[(?:done|blocked|update|stall|finish)\]\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatToolActionSummary(
  name: string,
  summary: string | null,
  target: string | null,
): string {
  if (summary) return summary.slice(0, 240);
  if (target) return `${name} ${target}`.slice(0, 240);
  return name.slice(0, 240);
}

export function mapToolKind(
  name: string,
): "read" | "edit" | "search" | "execute" | "fetch" | "other" {
  const lower = name.toLowerCase();
  if (/^(?:read|view)_/.test(lower) || lower === "read") return "read";
  if (
    /^(?:write|edit|replace|delete|move)_/.test(lower) ||
    lower === "write" ||
    lower === "edit"
  ) {
    return "edit";
  }
  if (/search|grep|find|glob|list/.test(lower)) return "search";
  if (/command|shell|bash|exec|run_/.test(lower)) return "execute";
  if (/web|fetch|http|browser/.test(lower)) return "fetch";
  return "other";
}

export function isTerminalState(state: AcpxSubagentState): boolean {
  return state === "completed" || state === "failed" || state === "interrupted";
}

export function isTerminalToolStatus(status: ChildToolStatus): boolean {
  return status === "completed" || status === "failed" || status === "interrupted";
}

export function normalizeUpdateStatus(value: unknown): ChildToolStatus {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (normalized === "failed" || normalized === "error") return "failed";
  if (
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "interrupted"
  ) {
    return "interrupted";
  }
  if (normalized === "completed" || normalized === "done") return "completed";
  return "running";
}

function boundedUtf8Prefix(value: string, maxLength: number): string {
  let end = 0;
  let bytes = 0;
  for (const ch of value) {
    const charBytes = Buffer.byteLength(ch);
    if (end + ch.length > maxLength || bytes + charBytes > maxLength) break;
    end += ch.length;
    bytes += charBytes;
  }
  return value.slice(0, end);
}

export function canonicalChildToolCallId(delegationId: string, callId: string): string {
  const combined = `${delegationId}:${callId}`;
  if (
    combined.length <= MAX_CANONICAL_CHILD_TOOL_CALL_ID_LENGTH &&
    Buffer.byteLength(combined) <= MAX_CANONICAL_CHILD_TOOL_CALL_ID_LENGTH
  ) {
    return combined;
  }
  const digest = createHash("sha256")
    .update(`${delegationId.length}:${delegationId}:${callId}`)
    .digest("hex")
    .slice(0, CHILD_TOOL_CALL_HASH_LENGTH);
  const suffix = `:h_${digest}`;
  const prefix = boundedUtf8Prefix(
    delegationId,
    MAX_CANONICAL_CHILD_TOOL_CALL_ID_LENGTH - suffix.length,
  );
  return prefix ? `${prefix}${suffix}` : `h_${digest}`;
}

export function boundedPayloadSignature(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") {
    if (value.length === 0) return "";
    return createHash("sha256").update("s:").update(value).digest("hex");
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "";
    try {
      const serialized = JSON.stringify(value);
      if (!serialized || serialized === "[]") return "";
      return createHash("sha256").update("a:").update(serialized).digest("hex");
    } catch {
      return "";
    }
  }
  if (typeof value === "object") {
    if (Object.keys(value).length === 0) return "";
    try {
      const serialized = JSON.stringify(value);
      if (!serialized || serialized === "{}") return "";
      return createHash("sha256").update("o:").update(serialized).digest("hex");
    } catch {
      return "";
    }
  }
  return createHash("sha256").update("p:").update(String(value)).digest("hex");
}

export function evaluateChildToolEmission(
  prev: EmittedChildToolState | undefined,
  incoming: IncomingChildToolSnapshot,
): ChildToolEmissionDecision {
  const rawOutputSignature = boundedPayloadSignature(incoming.rawOutput);
  const contentSignature = boundedPayloadSignature(incoming.content);
  const locationsSignature = boundedPayloadSignature(incoming.locations);
  const rawInputSignature = boundedPayloadSignature(incoming.rawInput);
  const detailSignature = boundedPayloadSignature(incoming.detail);
  const isLive = incoming.source === "live";

  if (!prev) {
    return {
      emit: true,
      effectiveStatus: incoming.status,
      nextState: {
        toolCallId: incoming.toolCallId,
        status: incoming.status,
        hasLiveTerminal: isLive && isTerminalToolStatus(incoming.status),
        toolName: incoming.toolName,
        kind: incoming.kind,
        subject: incoming.subject,
        rawOutputSignature,
        contentSignature,
        locationsSignature,
        rawInputSignature,
        detailSignature,
      },
    };
  }

  const prevTerminal = isTerminalToolStatus(prev.status);
  const incomingTerminal = isTerminalToolStatus(incoming.status);

  if (prevTerminal && !incomingTerminal) {
    const hasNewRichContent =
      isLive &&
      ((rawOutputSignature !== "" && rawOutputSignature !== prev.rawOutputSignature) ||
        (contentSignature !== "" && contentSignature !== prev.contentSignature));
    if (!hasNewRichContent) {
      return { emit: false, effectiveStatus: prev.status, nextState: prev };
    }
    return {
      emit: true,
      effectiveStatus: prev.status,
      nextState: {
        toolCallId: prev.toolCallId,
        status: prev.status,
        hasLiveTerminal: prev.hasLiveTerminal,
        toolName: incoming.toolName ?? prev.toolName,
        kind: incoming.kind ?? prev.kind,
        subject: incoming.subject || prev.subject,
        rawOutputSignature: rawOutputSignature || prev.rawOutputSignature,
        contentSignature: contentSignature || prev.contentSignature,
        locationsSignature: locationsSignature || prev.locationsSignature,
        rawInputSignature: rawInputSignature || prev.rawInputSignature,
        detailSignature: detailSignature || prev.detailSignature,
      },
    };
  }

  const allowStatusChange = !prevTerminal
    ? incomingTerminal
    : incoming.status !== prev.status && (isLive || prev.status === "completed");
  const effectiveStatus = allowStatusChange ? incoming.status : prev.status;
  const statusChanged = effectiveStatus !== prev.status;

  let hasNewContent = false;
  if (isLive) {
    hasNewContent =
      (rawOutputSignature !== "" && rawOutputSignature !== prev.rawOutputSignature) ||
      (contentSignature !== "" && contentSignature !== prev.contentSignature) ||
      (locationsSignature !== "" && locationsSignature !== prev.locationsSignature) ||
      (rawInputSignature !== "" && rawInputSignature !== prev.rawInputSignature) ||
      (detailSignature !== "" && detailSignature !== prev.detailSignature) ||
      (incoming.subject !== "" && incoming.subject !== prev.subject);
  } else if (prev.hasLiveTerminal) {
    hasNewContent = rawOutputSignature !== "" && prev.rawOutputSignature === "";
  } else {
    hasNewContent =
      (rawOutputSignature !== "" && rawOutputSignature !== prev.rawOutputSignature) ||
      (locationsSignature !== "" && locationsSignature !== prev.locationsSignature) ||
      (prev.rawOutputSignature === "" &&
        incoming.subject !== "" &&
        incoming.subject !== prev.subject &&
        incoming.subject.length > prev.subject.length);
  }

  if (!statusChanged && !hasNewContent) {
    return { emit: false, effectiveStatus, nextState: prev };
  }

  const preferIncomingMetadata = isLive || !prev.hasLiveTerminal;
  return {
    emit: true,
    effectiveStatus,
    nextState: {
      toolCallId: prev.toolCallId,
      status: effectiveStatus,
      hasLiveTerminal: prev.hasLiveTerminal || (isLive && isTerminalToolStatus(effectiveStatus)),
      toolName: preferIncomingMetadata
        ? (incoming.toolName ?? prev.toolName)
        : (prev.toolName ?? incoming.toolName),
      kind: preferIncomingMetadata
        ? (incoming.kind ?? prev.kind)
        : (prev.kind ?? incoming.kind),
      subject: preferIncomingMetadata
        ? (incoming.subject || prev.subject)
        : (prev.subject || incoming.subject),
      rawOutputSignature: rawOutputSignature || prev.rawOutputSignature,
      contentSignature: contentSignature || prev.contentSignature,
      locationsSignature: locationsSignature || prev.locationsSignature,
      rawInputSignature: rawInputSignature || prev.rawInputSignature,
      detailSignature: preferIncomingMetadata
        ? (detailSignature || prev.detailSignature)
        : (prev.detailSignature || detailSignature),
    },
  };
}

export function isStoppedSwarmMember(member: AntigravitySwarmMemberSnapshot): boolean {
  if (member.killed) return true;
  const wake = member.wakeMode?.toLowerCase();
  const phase = member.phase?.toLowerCase();
  return (
    wake === "killed" ||
    wake === "stopped" ||
    phase === "killed" ||
    phase === "stopped"
  );
}

export function applySwarmMemberSnapshot(
  delegation: TrackedDelegation,
  member: AntigravitySwarmMemberSnapshot,
): boolean {
  let changed = false;
  if (member.model && member.model !== delegation.model) {
    delegation.model = member.model;
    changed = true;
  }
  if (isStoppedSwarmMember(member)) {
    if (!isTerminalState(delegation.state)) {
      delegation.state = "completed";
      changed = true;
    }
    return changed;
  }
  if (!isTerminalState(delegation.state)) {
    const wake = member.wakeMode?.toLowerCase() ?? null;
    const prevWake = delegation.lastMemberWakeMode;
    if (wake !== null) {
      delegation.lastMemberWakeMode = wake;
    }
    if (wake === "mentions" || wake === "waiting" || wake === "idle") {
      if (delegation.state !== "waiting") {
        delegation.state = "waiting";
        if (!delegation.progress) delegation.progress = "Standing by on board";
        changed = true;
      }
    } else if ((wake === "working" || wake === "running") && prevWake !== wake) {
      if (delegation.state !== "running") {
        delegation.state = "running";
        changed = true;
      }
    }
  }
  return changed;
}

export function applySwarmBoardPost(
  delegation: TrackedDelegation,
  post: AntigravitySwarmBoardEntry,
): boolean {
  const cleaned = stripBoardMarkers(post.text);
  if (!cleaned) return false;
  if (/\[blocked\]/i.test(post.text)) {
    delegation.progress = `Blocked: ${cleaned}`.slice(0, 240);
    if (!isTerminalState(delegation.state)) delegation.state = "waiting";
    return true;
  }
  if (/\[done\]|\[finish\]/i.test(post.text)) {
    delegation.progress = cleaned.slice(0, 240);
    delegation.result = cleaned.slice(0, 4_000);
    if (!isTerminalState(delegation.state)) delegation.state = "waiting";
    return true;
  }
  delegation.progress = cleaned.slice(0, 240);
  return true;
}

export function parseDelegationToolUpdate(
  update: Record<string, unknown>,
  toolCallId: string,
): DelegationUpdateAction | null {
  const name = shortText(update.name, 160)?.toLowerCase() ?? "";
  const title = shortText(update.title, 240) ?? "";
  const status = normalizeUpdateStatus(update.status);
  const input = { ...record(update.rawInput), ...record(update.args) };

  if (name === "invoke_subagent" || /^(?:run\s+)?invoke_subagent$/i.test(title)) {
    const role =
      shortText(input.Role ?? input.role, 160) ??
      shortText(input.TypeName ?? input.typeName ?? input.type_name, 160) ??
      "subagent";
    const summary =
      shortText(
        input.Description ?? input.description ?? input.Summary ?? input.summary,
        240,
      ) ?? shortText(input.Role ?? input.role, 240);
    const model = shortText(input.Model ?? input.model, 240);
    const state: AcpxSubagentState =
      status === "failed" || status === "interrupted" ? status : "running";
    return {
      type: "register",
      entries: [
        {
          delegationId: toolCallId,
          kind: "invoke_subagent",
          name: role,
          helperKey: null,
          childConversationId: null,
          model,
          summary,
          progress: null,
          state,
          result: null,
        },
      ],
    };
  }

  if (name === "swarm" || /^(?:run\s+)?swarm$/i.test(title)) {
    const action = shortText(input.action, 40)?.toLowerCase();
    if (action === "add") {
      const baseName = sanitizeHelperName(input.name) || "helper";
      const model = shortText(input.model, 240);
      const rawTasks = Array.isArray(input.tasks)
        ? input.tasks
            .slice(0, MAX_SWARM_ADD_EXPANSION)
            .map((item) => shortText(item, 240))
            .filter((item): item is string => item !== null)
        : [];
      const rawN = input.n;
      const count =
        rawTasks.length > 0
          ? rawTasks.length
          : typeof rawN === "number" && Number.isInteger(rawN) && rawN > 1
            ? Math.min(rawN, MAX_SWARM_ADD_EXPANSION)
            : 1;
      const state: AcpxSubagentState =
        status === "failed" || status === "interrupted" ? status : "running";
      if (count > 1 || rawTasks.length > 0) {
        const entries: TrackedDelegationSeed[] = [];
        for (let index = 0; index < count; index += 1) {
          const memberName = `${baseName}-${index + 1}`.slice(0, 160);
          const delegationId =
            count > 1 ? canonicalChildToolCallId(toolCallId, String(index + 1)) : toolCallId;
          entries.push({
            delegationId,
            kind: "swarm",
            name: memberName,
            helperKey: memberName.toLowerCase(),
            childConversationId: null,
            model,
            summary: rawTasks[index] ?? null,
            progress: null,
            state,
            result: null,
          });
        }
        return { type: "register", entries };
      }
      return {
        type: "register",
        entries: [
          {
            delegationId: toolCallId,
            kind: "swarm",
            name: baseName,
            helperKey: baseName.toLowerCase(),
            childConversationId: null,
            model,
            summary: null,
            progress: null,
            state,
            result: null,
          },
        ],
      };
    }
    if (
      (action === "kill" || action === "remove" || action === "stop") &&
      status === "completed"
    ) {
      const helperKey = sanitizeHelperName(input.name).toLowerCase();
      if (helperKey) return { type: "stop_swarm", helperKey };
    }
  }

  return null;
}
