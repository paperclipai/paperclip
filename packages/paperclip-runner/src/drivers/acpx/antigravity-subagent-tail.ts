import { watch, type FSWatcher } from "node:fs";
import type { AcpRuntimeEvent } from "acpx/runtime";
import type { AcpxSubagentState } from "../../claude-subagent-lineage.js";
import {
  isSafeAntigravitySegment,
  parseAntigravityChildToolCallId,
  readConversationSqliteSnapshot,
  readConversationSummaryIndex,
  readConversationTranscriptIncremental,
  readSubagentMetadataRecords,
  readSwarmBoardIncremental,
  readSwarmMembersSnapshot,
  readSwarmPlanSnapshot,
  resolveAntigravityCliSandboxRoot,
  resolveConfinedArtifactPath,
  sanitizeAntigravityArtifactText,
  type AntigravityTranscriptToolCall,
} from "./antigravity-subagent-artifacts.js";
import type { AntigravitySwarmDelegationMeta } from "./antigravity-subagent-lineage.js";
import { resolveWorkspaceVariants } from "./antigravity-swarm-presentation.js";
import {
  antigravityToolDetail,
  isAntigravityInternalToolCall,
} from "./antigravity-tool-identity.js";

const DEFAULT_INITIAL_POLL_MS = 250;
const DEFAULT_MAX_POLL_MS = 1_000;
const MAX_TRACKED_DELEGATIONS = 64;
const MAX_CHILD_TOOLS_PER_DELEGATION = 64;
const MAX_SWEEPS = 1_200;
const MAX_SWARM_ADD_EXPANSION = 64;
const SWARM_BOOKKEEPING_TOOLS = new Set([
  "read_board",
  "swarm_wait",
  "schedule",
  "post_message",
  "update_steps",
]);

interface TrackedDelegation {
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
  lastEmittedSignature: string;
  emittedChildTools: Set<string>;
}

export interface AntigravitySubagentTailOptions {
  sessionId: string;
  stateDirectory?: string;
  workspace: string;
  pushEvent: (event: AcpRuntimeEvent) => void;
  initialPollMs?: number;
  maxPollMs?: number;
  enableWatch?: boolean;
  signal?: AbortSignal;
}

export interface AntigravitySubagentTail {
  handleSessionUpdate(
    update: Record<string, unknown>,
    event: AcpRuntimeEvent | null,
  ): boolean;
  refreshNow(): Promise<void>;
  drain(): Promise<void>;
  stop(): void;
  activeCount(): number;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function shortText(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, limit) : null;
}

function sanitizeHelperName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[^a-zA-Z0-9 _.-]/g, "").trim().slice(0, 160);
}

function stripBoardMarkers(text: string): string {
  return text
    .replace(/@[a-z0-9_-]+\s*/gi, "")
    .replace(/\[(?:done|blocked|update|stall|finish)\]\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatToolActionSummary(
  name: string,
  summary: string | null,
  target: string | null,
): string {
  if (summary) return summary.slice(0, 240);
  if (target) return `${name} ${target}`.slice(0, 240);
  return name.slice(0, 240);
}

function mapToolKind(name: string): "read" | "edit" | "search" | "execute" | "fetch" | "other" {
  const lower = name.toLowerCase();
  if (/^(?:read|view)_/.test(lower) || lower === "read") return "read";
  if (/^(?:write|edit|replace|delete|move)_/.test(lower) || lower === "write" || lower === "edit") {
    return "edit";
  }
  if (/search|grep|find|glob|list/.test(lower)) return "search";
  if (/command|shell|bash|exec|run_/.test(lower)) return "execute";
  if (/web|fetch|http|browser/.test(lower)) return "fetch";
  return "other";
}

function isTerminalState(state: AcpxSubagentState): boolean {
  return state === "completed" || state === "failed" || state === "interrupted";
}

function normalizeUpdateStatus(value: unknown): "running" | "completed" | "failed" | "interrupted" {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (normalized === "failed" || normalized === "error") return "failed";
  if (normalized === "cancelled" || normalized === "canceled" || normalized === "interrupted") {
    return "interrupted";
  }
  if (normalized === "completed" || normalized === "done") return "completed";
  return "running";
}

export function createAntigravitySubagentTail(
  options: AntigravitySubagentTailOptions,
): AntigravitySubagentTail {
  const workspaceVariants = resolveWorkspaceVariants(options.workspace);
  const initialPollMs = Math.max(10, options.initialPollMs ?? DEFAULT_INITIAL_POLL_MS);
  const maxPollMs = Math.max(initialPollMs, options.maxPollMs ?? DEFAULT_MAX_POLL_MS);
  const enableWatch = options.enableWatch ?? true;

  const delegations = new Map<string, TrackedDelegation>();
  const helperToDelegation = new Map<string, string>();
  const childConvToDelegation = new Map<string, string>();
  const observedChildConvs = new Set<string>();
  const transcriptOffsets = new Map<string, number>();
  const transcriptFullOffsets = new Map<string, number>();
  let parentTranscriptOffset = 0;
  let boardOffset = 0;
  let sandboxRootPromise: Promise<string | null> | null = null;
  let sandboxRootResolved: string | null = null;
  let stopped = false;
  let sweeping = false;
  let rerunRequested = false;
  let sweepCount = 0;
  let currentDelayMs = initialPollMs;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const watchers = new Map<string, FSWatcher>();

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const closeWatchers = (): void => {
    for (const watcher of watchers.values()) {
      try {
        watcher.close();
      } catch {
        undefined;
      }
    }
    watchers.clear();
  };

  const hasActiveWork = (): boolean => {
    if (stopped) return false;
    for (const delegation of delegations.values()) {
      if (!isTerminalState(delegation.state)) return true;
    }
    return false;
  };

  const emitProgressIfChanged = (delegation: TrackedDelegation): boolean => {
    if (stopped) return false;
    const signature = JSON.stringify([
      delegation.model,
      delegation.summary,
      delegation.progress,
      delegation.state,
      delegation.result,
    ]);
    if (signature === delegation.lastEmittedSignature) return false;
    delegation.lastEmittedSignature = signature;
    const meta: AntigravitySwarmDelegationMeta = {
      action: "progress",
      delegationId: delegation.delegationId,
      name: delegation.name,
      model: delegation.model,
      summary: delegation.summary,
      progress: delegation.progress,
      state: delegation.state,
      result: delegation.result,
    };
    const event = {
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: delegation.delegationId,
      status: isTerminalState(delegation.state) ? delegation.state : "in_progress",
      title: delegation.name,
      text: delegation.progress ?? "",
      paperclipAntigravitySwarm: meta,
    } as unknown as AcpRuntimeEvent;
    options.pushEvent(event);
    return true;
  };

  const emitChildToolFromArtifact = (
    delegation: TrackedDelegation,
    call: AntigravityTranscriptToolCall,
    sequenceIndex: number,
  ): boolean => {
    if (stopped) return false;
    const lowerName = call.name.toLowerCase();
    if (SWARM_BOOKKEEPING_TOOLS.has(lowerName)) return false;
    if (
      isAntigravityInternalToolCall({
        name: call.name,
        title: call.target ?? call.summary ?? call.name,
        rawInput: call.target ? { path: call.target } : undefined,
      })
    ) {
      return false;
    }
    const dedupeKey = call.callId ?? `${call.name}:${call.target ?? ""}:${call.summary ?? ""}:${sequenceIndex}`;
    const alreadyEmitted = delegation.emittedChildTools.has(dedupeKey);
    if (!alreadyEmitted && delegation.emittedChildTools.size >= MAX_CHILD_TOOLS_PER_DELEGATION) {
      return false;
    }
    const statusKey = `${dedupeKey}:${call.status}`;
    if (delegation.emittedChildTools.has(statusKey)) return false;
    delegation.emittedChildTools.add(dedupeKey);
    delegation.emittedChildTools.add(statusKey);

    const syntheticCallId = `${delegation.delegationId}:child:${delegation.emittedChildTools.size}`;
    const toolCallId = call.callId
      ? `${delegation.delegationId}:${call.callId}`.slice(0, 160)
      : syntheticCallId;
    const subject = formatToolActionSummary(call.name, call.summary, call.target);
    const meta: AntigravitySwarmDelegationMeta = {
      action: "child_tool",
      delegationId: delegation.delegationId,
    };
    const event = {
      type: "tool_call",
      tag: alreadyEmitted ? "tool_call_update" : "tool_call",
      toolCallId,
      kind: mapToolKind(call.name),
      title: subject,
      text: subject,
      status: call.status === "running" ? "in_progress" : call.status,
      ...(call.target && !call.target.startsWith("/") && !call.target.includes("..")
        ? { locations: [{ path: call.target }] }
        : {}),
      ...(call.output ? { rawOutput: call.output } : {}),
      paperclipToolDetail: { toolName: call.name, subject },
      paperclipAntigravitySwarm: meta,
    } as unknown as AcpRuntimeEvent;
    options.pushEvent(event);
    return true;
  };

  const linkChildConversation = (delegation: TrackedDelegation, childConvId: string): void => {
    const normalized = childConvId.toLowerCase();
    if (!isSafeAntigravitySegment(normalized)) return;
    if (delegation.childConversationId === normalized) return;
    delegation.childConversationId = normalized;
    childConvToDelegation.set(normalized, delegation.delegationId);
    observedChildConvs.add(normalized);
  };

  const resolveSandboxRoot = async (): Promise<string | null> => {
    if (sandboxRootResolved) return sandboxRootResolved;
    if (!options.stateDirectory) return null;
    if (!sandboxRootPromise) {
      sandboxRootPromise = resolveAntigravityCliSandboxRoot(options.stateDirectory).then((root) => {
        if (root) {
          sandboxRootResolved = root;
        } else {
          sandboxRootPromise = null;
        }
        return root;
      });
    }
    return sandboxRootPromise;
  };

  const ensureWatcher = async (sandboxRoot: string, segments: readonly string[]): Promise<void> => {
    if (!enableWatch || stopped) return;
    const key = segments.join("/");
    if (watchers.has(key)) return;
    const dir = await resolveConfinedArtifactPath(sandboxRoot, segments, true);
    if (!dir || stopped || watchers.has(key)) return;
    try {
      const watcher = watch(dir, { persistent: false }, () => {
        if (!stopped && hasActiveWork()) {
          currentDelayMs = initialPollMs;
          scheduleSweep(10);
        }
      });
      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {
          undefined;
        }
        watchers.delete(key);
      });
      watchers.set(key, watcher);
    } catch {
      return;
    }
  };

  const applyTranscriptDelta = (
    delegation: TrackedDelegation,
    toolCalls: readonly AntigravityTranscriptToolCall[],
    model: string | null,
    latestText: string | null,
    terminalState: "completed" | "failed" | "interrupted" | null,
  ): boolean => {
    let changed = false;
    if (model && model !== delegation.model) {
      delegation.model = model;
      changed = true;
    }
    for (let index = 0; index < toolCalls.length; index += 1) {
      const call = toolCalls[index]!;
      if (emitChildToolFromArtifact(delegation, call, index)) {
        changed = true;
      }
      if (!SWARM_BOOKKEEPING_TOOLS.has(call.name.toLowerCase())) {
        const actionLine = formatToolActionSummary(call.name, call.summary, call.target);
        if (actionLine && actionLine !== delegation.progress && !isTerminalState(delegation.state)) {
          delegation.progress = actionLine;
          changed = true;
        }
      }
    }
    if (terminalState && !isTerminalState(delegation.state)) {
      delegation.state = terminalState;
      if (latestText) delegation.result = latestText;
      changed = true;
    } else if (latestText && delegation.kind === "invoke_subagent" && isTerminalState(delegation.state) && !delegation.result) {
      delegation.result = latestText;
      changed = true;
    }
    if (emitProgressIfChanged(delegation)) changed = true;
    return changed;
  };

  const runSweep = async (finalDrain = false): Promise<boolean> => {
    if (stopped && !finalDrain) return false;
    if (delegations.size === 0 && observedChildConvs.size === 0) return false;
    const sandboxRoot = await resolveSandboxRoot();
    if (!sandboxRoot) return false;
    if (!isSafeAntigravitySegment(options.sessionId)) return false;

    let changed = false;
    if (!finalDrain) {
      await ensureWatcher(sandboxRoot, ["brain", options.sessionId, ".system_generated"]);
      await ensureWatcher(sandboxRoot, ["brain", options.sessionId, ".system_generated", "swarm"]);
    }

    const parentDelta = await readConversationTranscriptIncremental(
      sandboxRoot,
      options.sessionId,
      parentTranscriptOffset,
      workspaceVariants,
    );
    if (parentDelta) {
      parentTranscriptOffset = parentDelta.nextOffset;
      for (const link of parentDelta.linkedChildren) {
        const target = delegations.get(link.toolCallId);
        if (target) {
          linkChildConversation(target, link.conversationId);
          changed = true;
        }
      }
    }

    const subagentMeta = await readSubagentMetadataRecords(
      sandboxRoot,
      options.sessionId,
      workspaceVariants,
    );
    for (const meta of subagentMeta) {
      let target = meta.toolCallId ? delegations.get(meta.toolCallId) : undefined;
      if (!target) {
        for (const candidate of delegations.values()) {
          if (candidate.childConversationId === meta.conversationId.toLowerCase()) {
            target = candidate;
            break;
          }
          if (
            !candidate.childConversationId &&
            candidate.kind === "invoke_subagent" &&
            meta.role &&
            candidate.name.toLowerCase() === meta.role.toLowerCase()
          ) {
            target = candidate;
            break;
          }
        }
      }
      if (target) {
        linkChildConversation(target, meta.conversationId);
        if (meta.model && !target.model) target.model = meta.model;
        if (meta.summary && !target.summary) target.summary = meta.summary;
        if (emitProgressIfChanged(target)) changed = true;
      }
    }

    const membersSnapshot = await readSwarmMembersSnapshot(sandboxRoot, options.sessionId);
    if (membersSnapshot) {
      for (const member of membersSnapshot.members) {
        const helperKey = member.name.toLowerCase();
        const delegationId = helperToDelegation.get(helperKey);
        if (!delegationId) continue;
        const delegation = delegations.get(delegationId);
        if (!delegation) continue;
        if (member.conversationId) {
          linkChildConversation(delegation, member.conversationId);
        }
        if (member.model && member.model !== delegation.model) {
          delegation.model = member.model;
          changed = true;
        }
        if (member.killed && !isTerminalState(delegation.state)) {
          delegation.state = "completed";
          changed = true;
        } else if (!isTerminalState(delegation.state)) {
          const wake = member.wakeMode?.toLowerCase();
          if (wake === "mentions" || wake === "waiting" || wake === "idle") {
            if (delegation.state !== "waiting") {
              delegation.state = "waiting";
              if (!delegation.progress) delegation.progress = "Standing by on board";
              changed = true;
            }
          } else if (wake === "working" || wake === "running") {
            if (delegation.state !== "running") {
              delegation.state = "running";
              changed = true;
            }
          }
        }
        if (emitProgressIfChanged(delegation)) changed = true;
      }
    }

    const planSnapshot = await readSwarmPlanSnapshot(sandboxRoot, options.sessionId);
    if (planSnapshot) {
      for (const [helperName, taskLine] of Object.entries(planSnapshot.tasks)) {
        const delegationId = helperToDelegation.get(helperName.toLowerCase());
        if (!delegationId) continue;
        const delegation = delegations.get(delegationId);
        if (!delegation) continue;
        const cleanTask = sanitizeAntigravityArtifactText(taskLine, workspaceVariants, 240);
        if (cleanTask && cleanTask !== delegation.summary) {
          delegation.summary = cleanTask;
          if (emitProgressIfChanged(delegation)) changed = true;
        }
      }
    }

    const boardRead = await readSwarmBoardIncremental(
      sandboxRoot,
      options.sessionId,
      boardOffset,
      workspaceVariants,
    );
    if (boardRead) {
      boardOffset = boardRead.nextOffset;
      for (const post of boardRead.entries) {
        if (post.kind === "brief") continue;
        const delegationId = helperToDelegation.get(post.agent.toLowerCase());
        if (!delegationId) continue;
        const delegation = delegations.get(delegationId);
        if (!delegation) continue;
        const cleaned = stripBoardMarkers(post.text);
        if (!cleaned) continue;
        if (/\[blocked\]/i.test(post.text)) {
          delegation.progress = `Blocked: ${cleaned}`.slice(0, 240);
          delegation.result = cleaned.slice(0, 4_000);
          if (!isTerminalState(delegation.state)) delegation.state = "failed";
        } else if (/\[done\]|\[finish\]/i.test(post.text)) {
          delegation.progress = cleaned.slice(0, 240);
          delegation.result = cleaned.slice(0, 4_000);
          if (!isTerminalState(delegation.state)) delegation.state = "waiting";
        } else {
          delegation.progress = cleaned.slice(0, 240);
        }
        if (emitProgressIfChanged(delegation)) changed = true;
      }
    }

    const unlinkedInvoke = [...delegations.values()].filter(
      (item) => item.kind === "invoke_subagent" && !item.childConversationId && !isTerminalState(item.state),
    );
    if (unlinkedInvoke.length > 0) {
      const unmappedObserved = [...observedChildConvs].filter(
        (convId) => !childConvToDelegation.has(convId),
      );
      if (unlinkedInvoke.length === 1 && unmappedObserved.length === 1) {
        linkChildConversation(unlinkedInvoke[0]!, unmappedObserved[0]!);
        changed = true;
      } else {
        const summaries = await readConversationSummaryIndex(sandboxRoot, workspaceVariants);
        for (const [convId, summaryInfo] of summaries) {
          if (childConvToDelegation.has(convId)) continue;
          const match = unlinkedInvoke.find(
            (item) =>
              !item.childConversationId &&
              summaryInfo.title &&
              (summaryInfo.title.toLowerCase().includes(item.name.toLowerCase()) ||
                (item.summary && summaryInfo.title.toLowerCase().includes(item.summary.toLowerCase()))),
          );
          if (match) {
            linkChildConversation(match, convId);
            if (summaryInfo.model && !match.model) match.model = summaryInfo.model;
            if (emitProgressIfChanged(match)) changed = true;
          }
        }
      }
    }

    for (const delegation of delegations.values()) {
      const childConvId = delegation.childConversationId;
      if (!childConvId) continue;
      const offset = transcriptOffsets.get(childConvId) ?? 0;
      const compactDelta = await readConversationTranscriptIncremental(
        sandboxRoot,
        childConvId,
        offset,
        workspaceVariants,
        "transcript.jsonl",
      );
      if (compactDelta) {
        transcriptOffsets.set(childConvId, compactDelta.nextOffset);
        if (
          applyTranscriptDelta(
            delegation,
            compactDelta.toolCalls,
            compactDelta.model,
            compactDelta.latestText,
            compactDelta.terminalState,
          )
        ) {
          changed = true;
        }
        continue;
      }

      const fullOffset = transcriptFullOffsets.get(childConvId) ?? 0;
      const fullDelta = await readConversationTranscriptIncremental(
        sandboxRoot,
        childConvId,
        fullOffset,
        workspaceVariants,
        "transcript_full.jsonl",
      );
      if (fullDelta) {
        transcriptFullOffsets.set(childConvId, fullDelta.nextOffset);
        if (
          applyTranscriptDelta(
            delegation,
            fullDelta.toolCalls,
            fullDelta.model,
            fullDelta.latestText,
            fullDelta.terminalState,
          )
        ) {
          changed = true;
        }
        continue;
      }

      const sqliteSnapshot = await readConversationSqliteSnapshot(
        sandboxRoot,
        childConvId,
        workspaceVariants,
      );
      if (sqliteSnapshot) {
        const terminal =
          sqliteSnapshot.status === "completed" ||
          sqliteSnapshot.status === "failed" ||
          sqliteSnapshot.status === "interrupted"
            ? sqliteSnapshot.status
            : null;
        if (
          applyTranscriptDelta(
            delegation,
            sqliteSnapshot.toolCalls,
            sqliteSnapshot.model,
            sqliteSnapshot.latestSummary,
            terminal,
          )
        ) {
          changed = true;
        } else if (sqliteSnapshot.latestAction && !isTerminalState(delegation.state)) {
          delegation.progress = sqliteSnapshot.latestAction;
          if (emitProgressIfChanged(delegation)) changed = true;
        }
      }
    }

    return changed;
  };

  const scheduleSweep = (delayMs?: number): void => {
    if (stopped || !hasActiveWork() || sweepCount >= MAX_SWEEPS) {
      clearTimer();
      if (!hasActiveWork()) closeWatchers();
      return;
    }
    if (sweeping) {
      rerunRequested = true;
      return;
    }
    if (timer !== null && delayMs === undefined) return;
    clearTimer();
    const waitMs = delayMs ?? currentDelayMs;
    timer = setTimeout(() => {
      timer = null;
      void executeSweep();
    }, waitMs);
    timer.unref?.();
  };

  const executeSweep = async (): Promise<void> => {
    if (stopped || sweeping || !hasActiveWork() || sweepCount >= MAX_SWEEPS) {
      if (!hasActiveWork()) closeWatchers();
      return;
    }
    sweeping = true;
    sweepCount += 1;
    let changed = false;
    try {
      changed = await runSweep(false);
    } finally {
      sweeping = false;
    }
    if (stopped || !hasActiveWork()) {
      clearTimer();
      closeWatchers();
      return;
    }
    currentDelayMs = changed ? initialPollMs : Math.min(maxPollMs, currentDelayMs * 2);
    if (rerunRequested) {
      rerunRequested = false;
      scheduleSweep(10);
      return;
    }
    scheduleSweep(currentDelayMs);
  };

  const registerDelegation = (entry: Omit<TrackedDelegation, "lastEmittedSignature" | "emittedChildTools">): void => {
    if (delegations.size >= MAX_TRACKED_DELEGATIONS && !delegations.has(entry.delegationId)) return;
    const existing = delegations.get(entry.delegationId);
    if (existing) {
      if (entry.model && !existing.model) existing.model = entry.model;
      if (entry.summary && !existing.summary) existing.summary = entry.summary;
      if (isTerminalState(entry.state)) existing.state = entry.state;
      return;
    }
    delegations.set(entry.delegationId, {
      ...entry,
      lastEmittedSignature: "",
      emittedChildTools: new Set(),
    });
    if (entry.helperKey) {
      helperToDelegation.set(entry.helperKey, entry.delegationId);
    }
  };

  const observeDelegationCall = (update: Record<string, unknown>, toolCallId: string): void => {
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
        shortText(input.Description ?? input.description ?? input.Summary ?? input.summary, 240) ??
        shortText(input.Role ?? input.role, 240);
      const model = shortText(input.Model ?? input.model, 240);
      const state: AcpxSubagentState =
        status === "failed" || status === "interrupted" ? status : "running";
      registerDelegation({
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
      });
      if (hasActiveWork()) {
        currentDelayMs = initialPollMs;
        scheduleSweep(0);
      }
      return;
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
          for (let index = 0; index < count; index += 1) {
            const memberName = `${baseName}-${index + 1}`.slice(0, 160);
            const delegationId = count > 1 ? `${toolCallId}:${index + 1}` : toolCallId;
            registerDelegation({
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
        } else {
          registerDelegation({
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
          });
        }
        if (hasActiveWork()) {
          currentDelayMs = initialPollMs;
          scheduleSweep(0);
        }
      } else if ((action === "kill" || action === "remove" || action === "stop") && status === "completed") {
        const helperName = sanitizeHelperName(input.name).toLowerCase();
        const delegationId = helperToDelegation.get(helperName);
        if (delegationId) {
          const delegation = delegations.get(delegationId);
          if (delegation) {
            delegation.state = "completed";
          }
          if (!hasActiveWork()) {
            clearTimer();
            closeWatchers();
          }
        }
      }
    }
  };

  const handleSessionUpdate = (
    update: Record<string, unknown>,
    event: AcpRuntimeEvent | null,
  ): boolean => {
    const kind = update.sessionUpdate;
    const isToolUpdate = kind === "tool_call" || kind === "tool_call_update";
    const toolCallId =
      typeof update.toolCallId === "string"
        ? update.toolCallId
        : event?.type === "tool_call" && typeof event.toolCallId === "string"
          ? event.toolCallId
          : null;

    if (isToolUpdate && toolCallId) {
      const parsedChild = parseAntigravityChildToolCallId(toolCallId);
      if (parsedChild) {
        observedChildConvs.add(parsedChild.childConversationId);
        const rawName = shortText(update.name, 160)?.toLowerCase() ?? "";
        if (isAntigravityInternalToolCall(update) || SWARM_BOOKKEEPING_TOOLS.has(rawName)) {
          return true;
        }
        const linkedDelegationId = childConvToDelegation.get(parsedChild.childConversationId);
        if (linkedDelegationId && event && event.type === "tool_call") {
          const delegation = delegations.get(linkedDelegationId);
          const detail = antigravityToolDetail(update);
          const subject = sanitizeAntigravityArtifactText(
            detail?.subject ??
              shortText(update.title, 240) ??
              detail?.toolName ??
              rawName ??
              "tool",
            workspaceVariants,
            240,
          );
          if (delegation && !isTerminalState(delegation.state)) {
            delegation.progress = subject;
            emitProgressIfChanged(delegation);
          }
          const meta: AntigravitySwarmDelegationMeta = {
            action: "child_tool",
            delegationId: linkedDelegationId,
          };
          options.pushEvent({
            ...event,
            text: subject,
            title: subject,
            ...(detail ? { paperclipToolDetail: { ...detail, subject } } : {}),
            paperclipAntigravitySwarm: meta,
          } as unknown as AcpRuntimeEvent);
          return true;
        }
        if (hasActiveWork()) {
          currentDelayMs = initialPollMs;
          scheduleSweep(10);
        }
        return true;
      }

      observeDelegationCall(update, toolCallId);
    }

    if (hasActiveWork() && !sweeping) {
      scheduleSweep();
    }
    return false;
  };

  const stop = (): void => {
    stopped = true;
    clearTimer();
    closeWatchers();
    options.signal?.removeEventListener("abort", onAbort);
  };

  const onAbort = (): void => {
    stop();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  return {
    handleSessionUpdate,
    async refreshNow(): Promise<void> {
      if (stopped) return;
      await runSweep(false);
    },
    async drain(): Promise<void> {
      clearTimer();
      closeWatchers();
      try {
        await runSweep(true);
      } finally {
        stop();
      }
    },
    stop,
    activeCount(): number {
      let count = 0;
      for (const delegation of delegations.values()) {
        if (!isTerminalState(delegation.state)) count += 1;
      }
      return count;
    },
  };
}
