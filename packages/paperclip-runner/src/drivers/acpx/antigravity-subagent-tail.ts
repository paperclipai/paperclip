import { watch, type FSWatcher } from "node:fs";
import type { AcpRuntimeEvent } from "acpx/runtime";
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
  resolveAntigravityCliSandboxRootIdentity,
  resolveConfinedArtifactPath,
  sanitizeAntigravityArtifactText,
  verifyConfinedSandboxRoot,
  type AntigravityTranscriptToolCall,
  type ConfinedSandboxRootIdentity,
} from "./antigravity-subagent-artifacts.js";
import type { AntigravitySwarmDelegationMeta } from "./antigravity-subagent-lineage.js";
import {
  applySwarmBoardPost,
  applySwarmMemberSnapshot,
  canonicalChildToolCallId,
  DEFAULT_INITIAL_POLL_MS,
  DEFAULT_MAX_POLL_MS,
  evaluateChildToolEmission,
  formatToolActionSummary,
  isStoppedSwarmMember,
  isTerminalState,
  isTerminalToolStatus,
  mapToolKind,
  MAX_CHILD_TOOLS_PER_DELEGATION,
  MAX_DRAIN_CATCHUP_PASSES,
  MAX_SWEEPS,
  MAX_TRACKED_DELEGATIONS,
  normalizeUpdateStatus,
  parseDelegationToolUpdate,
  record,
  shortText,
  SWARM_BOOKKEEPING_TOOLS,
  type TrackedDelegation,
  type TrackedDelegationSeed,
} from "./antigravity-subagent-tail-helpers.js";
import { resolveWorkspaceVariants } from "./antigravity-swarm-presentation.js";
import {
  antigravityToolDetail,
  isAntigravityInternalToolCall,
} from "./antigravity-tool-identity.js";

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
  stop(): Promise<void>;
  activeCount(): number;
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
  const stopController = new AbortController();
  let parentTranscriptOffset = 0;
  let boardOffset = 0;
  let sandboxRootPromise: Promise<ConfinedSandboxRootIdentity | null> | null = null;
  let pinnedSandboxRoot: ConfinedSandboxRootIdentity | null = null;
  let stopped = false;
  let draining = false;
  let activeSweepPromise: Promise<void> | null = null;
  let rerunRequested = false;
  let sweepCount = 0;
  let currentDelayMs = initialPollMs;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const watchers = new Map<string, FSWatcher>();

  const isCancelled = (): boolean => stopped || stopController.signal.aborted;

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
    if (isCancelled()) return false;
    for (const delegation of delegations.values()) {
      if (!isTerminalState(delegation.state)) return true;
    }
    return false;
  };

  const emitProgressIfChanged = (delegation: TrackedDelegation): boolean => {
    if (isCancelled()) return false;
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
    if (isCancelled()) return false;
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
    const dedupeKey =
      call.callId ?? `${call.name}:${call.target ?? ""}:${call.summary ?? ""}:${sequenceIndex}`;
    const prev = delegation.emittedChildTools.get(dedupeKey);
    if (!prev && delegation.emittedChildTools.size >= MAX_CHILD_TOOLS_PER_DELEGATION) {
      return false;
    }
    const toolCallId =
      prev?.toolCallId ??
      canonicalChildToolCallId(
        delegation.delegationId,
        call.callId ?? `child:${delegation.emittedChildTools.size + 1}`,
      );
    const subject = formatToolActionSummary(call.name, call.summary, call.target);
    const locations =
      call.target && !call.target.startsWith("/") && !call.target.includes("..")
        ? [{ path: call.target }]
        : undefined;
    const rawOutput = call.output ?? undefined;
    const kind = mapToolKind(call.name);
    const detail = { toolName: call.name, subject };
    const decision = evaluateChildToolEmission(prev, {
      toolCallId,
      status: call.status,
      source: "artifact",
      toolName: call.name,
      kind,
      subject,
      rawOutput,
      content: undefined,
      locations,
      rawInput: undefined,
      detail,
    });
    if (!decision.emit) return false;
    delegation.emittedChildTools.set(dedupeKey, decision.nextState);
    const meta: AntigravitySwarmDelegationMeta = {
      action: "child_tool",
      delegationId: delegation.delegationId,
    };
    const event = {
      type: "tool_call",
      tag: prev ? "tool_call_update" : "tool_call",
      toolCallId: decision.nextState.toolCallId,
      kind,
      title: subject,
      text: subject,
      status: decision.effectiveStatus === "running" ? "in_progress" : decision.effectiveStatus,
      ...(locations ? { locations } : {}),
      ...(rawOutput ? { rawOutput } : {}),
      paperclipToolDetail: detail,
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

  const resolveSandboxRoot = async (): Promise<ConfinedSandboxRootIdentity | null> => {
    if (isCancelled()) return null;
    if (pinnedSandboxRoot) {
      const verified = await verifyConfinedSandboxRoot(pinnedSandboxRoot);
      if (!verified) {
        closeWatchers();
        return null;
      }
      return verified;
    }
    if (!options.stateDirectory) return null;
    if (!sandboxRootPromise) {
      sandboxRootPromise = resolveAntigravityCliSandboxRootIdentity(options.stateDirectory).then(
        (root) => {
          if (root) {
            pinnedSandboxRoot = root;
          } else {
            sandboxRootPromise = null;
          }
          return root;
        },
      );
    }
    return sandboxRootPromise;
  };

  const ensureWatcher = async (
    sandboxRoot: ConfinedSandboxRootIdentity,
    segments: readonly string[],
  ): Promise<void> => {
    if (!enableWatch || isCancelled()) return;
    const key = segments.join("/");
    if (watchers.has(key)) return;
    const dir = await resolveConfinedArtifactPath(sandboxRoot, segments, true);
    if (!dir || isCancelled() || watchers.has(key)) return;
    try {
      const watcher = watch(dir, { persistent: false }, () => {
        if (!isCancelled() && hasActiveWork()) {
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
    let sawNonBookkeepingActivity = false;
    for (let index = 0; index < toolCalls.length; index += 1) {
      const call = toolCalls[index]!;
      const isBookkeeping = SWARM_BOOKKEEPING_TOOLS.has(call.name.toLowerCase());
      if (emitChildToolFromArtifact(delegation, call, index)) {
        changed = true;
        if (!isBookkeeping) sawNonBookkeepingActivity = true;
      }
      if (!isBookkeeping) {
        const actionLine = formatToolActionSummary(call.name, call.summary, call.target);
        if (actionLine && actionLine !== delegation.progress && !isTerminalState(delegation.state)) {
          delegation.progress = actionLine;
          changed = true;
        }
      }
    }
    if (
      !terminalState &&
      sawNonBookkeepingActivity &&
      delegation.kind === "swarm" &&
      delegation.state === "waiting"
    ) {
      delegation.state = "running";
      changed = true;
    }
    if (terminalState && !isTerminalState(delegation.state)) {
      if (delegation.kind === "swarm" && terminalState === "completed") {
        if (delegation.state !== "waiting") {
          delegation.state = "waiting";
          if (!delegation.progress) delegation.progress = "Standing by on board";
          changed = true;
        }
        if (latestText && latestText !== delegation.result) {
          delegation.result = latestText;
          changed = true;
        }
      } else {
        delegation.state = terminalState;
        if (latestText) delegation.result = latestText;
        changed = true;
      }
    } else if (latestText && !isTerminalState(delegation.state) && latestText !== delegation.result) {
      delegation.result = latestText;
      changed = true;
    } else if (
      latestText &&
      delegation.kind === "invoke_subagent" &&
      isTerminalState(delegation.state) &&
      !delegation.result
    ) {
      delegation.result = latestText;
      changed = true;
    }
    if (emitProgressIfChanged(delegation)) changed = true;
    return changed;
  };

  const runSweep = async (finalDrain: boolean): Promise<{ changed: boolean; hasMore: boolean }> => {
    const signal = stopController.signal;
    if (isCancelled() || delegations.size === 0) return { changed: false, hasMore: false };
    const sandboxRoot = await resolveSandboxRoot();
    if (!sandboxRoot || isCancelled()) return { changed: false, hasMore: false };
    if (!isSafeAntigravitySegment(options.sessionId)) return { changed: false, hasMore: false };

    let changed = false;
    let hasMore = false;
    if (!finalDrain) {
      await ensureWatcher(sandboxRoot, ["brain", options.sessionId, ".system_generated"]);
      if (isCancelled()) return { changed, hasMore: false };
      await ensureWatcher(sandboxRoot, ["brain", options.sessionId, ".system_generated", "swarm"]);
      if (isCancelled()) return { changed, hasMore: false };
    }

    const parentDelta = await readConversationTranscriptIncremental(
      sandboxRoot,
      options.sessionId,
      parentTranscriptOffset,
      workspaceVariants,
      "transcript.jsonl",
      signal,
    );
    if (isCancelled()) return { changed, hasMore: false };
    if (parentDelta) {
      parentTranscriptOffset = parentDelta.nextOffset;
      if (parentDelta.hasMore) hasMore = true;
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
      signal,
    );
    if (isCancelled()) return { changed, hasMore: false };
    for (const meta of subagentMeta) {
      const normalizedConv = meta.conversationId.toLowerCase();
      let target = meta.toolCallId ? delegations.get(meta.toolCallId) : undefined;
      if (!target && !meta.toolCallId) {
        for (const candidate of delegations.values()) {
          if (candidate.childConversationId === normalizedConv) {
            target = candidate;
            break;
          }
        }
        if (!target && !childConvToDelegation.has(normalizedConv) && observedChildConvs.has(normalizedConv)) {
          const matchingUnlinked = [...delegations.values()].filter(
            (candidate) =>
              !candidate.childConversationId &&
              candidate.kind === "invoke_subagent" &&
              meta.role &&
              candidate.name.toLowerCase() === meta.role.toLowerCase(),
          );
          if (matchingUnlinked.length === 1) {
            target = matchingUnlinked[0];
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

    const membersSnapshot = await readSwarmMembersSnapshot(sandboxRoot, options.sessionId, signal);
    if (isCancelled()) return { changed, hasMore: false };
    const stoppedMembers: Array<{
      delegation: TrackedDelegation;
      member: NonNullable<typeof membersSnapshot>["members"][number];
    }> = [];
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
        if (isStoppedSwarmMember(member)) {
          if (member.model && member.model !== delegation.model) {
            delegation.model = member.model;
            changed = true;
          }
          stoppedMembers.push({ delegation, member });
          continue;
        }
        if (applySwarmMemberSnapshot(delegation, member)) {
          changed = true;
        }
        if (emitProgressIfChanged(delegation)) changed = true;
      }
    }

    const planSnapshot = await readSwarmPlanSnapshot(sandboxRoot, options.sessionId, signal);
    if (isCancelled()) return { changed, hasMore: false };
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

    const unlinkedInvoke = [...delegations.values()].filter(
      (item) =>
        item.kind === "invoke_subagent" &&
        !item.childConversationId &&
        !isTerminalState(item.state),
    );
    if (unlinkedInvoke.length > 0) {
      const unmappedObserved = [...observedChildConvs].filter(
        (convId) => !childConvToDelegation.has(convId),
      );
      if (unlinkedInvoke.length === 1 && unmappedObserved.length === 1) {
        linkChildConversation(unlinkedInvoke[0]!, unmappedObserved[0]!);
        changed = true;
      } else if (unmappedObserved.length > 0) {
        const summaries = await readConversationSummaryIndex(
          sandboxRoot,
          workspaceVariants,
          signal,
        );
        if (isCancelled()) return { changed, hasMore: false };
        for (const convId of unmappedObserved) {
          if (childConvToDelegation.has(convId)) continue;
          const summaryInfo = summaries.get(convId);
          if (!summaryInfo?.title) continue;
          const lowerTitle = summaryInfo.title.toLowerCase();
          const match = unlinkedInvoke.find(
            (item) =>
              !item.childConversationId &&
              (lowerTitle.includes(item.name.toLowerCase()) ||
                (item.summary !== null && lowerTitle.includes(item.summary.toLowerCase()))),
          );
          if (match) {
            linkChildConversation(match, convId);
            if (summaryInfo.model && !match.model) match.model = summaryInfo.model;
            if (emitProgressIfChanged(match)) changed = true;
          }
        }
      }
    }

    const pendingTranscriptDelegations = new Set<string>();
    for (const delegation of delegations.values()) {
      if (isCancelled()) return { changed, hasMore: false };
      const childConvId = delegation.childConversationId;
      if (!childConvId) continue;
      const offset = transcriptOffsets.get(childConvId) ?? 0;
      const compactDelta = await readConversationTranscriptIncremental(
        sandboxRoot,
        childConvId,
        offset,
        workspaceVariants,
        "transcript.jsonl",
        signal,
      );
      if (isCancelled()) return { changed, hasMore: false };
      if (compactDelta) {
        transcriptOffsets.set(childConvId, compactDelta.nextOffset);
        if (compactDelta.hasMore) {
          hasMore = true;
          pendingTranscriptDelegations.add(delegation.delegationId);
        }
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
        signal,
      );
      if (isCancelled()) return { changed, hasMore: false };
      if (fullDelta) {
        transcriptFullOffsets.set(childConvId, fullDelta.nextOffset);
        if (fullDelta.hasMore) {
          hasMore = true;
          pendingTranscriptDelegations.add(delegation.delegationId);
        }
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
        signal,
      );
      if (isCancelled()) return { changed, hasMore: false };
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

    const boardRead = await readSwarmBoardIncremental(
      sandboxRoot,
      options.sessionId,
      boardOffset,
      workspaceVariants,
      signal,
    );
    if (isCancelled()) return { changed, hasMore: false };
    const boardHasMore = boardRead?.hasMore ?? false;
    if (boardRead) {
      boardOffset = boardRead.nextOffset;
      if (boardRead.hasMore) hasMore = true;
      for (const post of boardRead.entries) {
        if (post.kind === "brief") continue;
        const delegationId = helperToDelegation.get(post.agent.toLowerCase());
        if (!delegationId) continue;
        const delegation = delegations.get(delegationId);
        if (!delegation) continue;
        if (applySwarmBoardPost(delegation, post) && emitProgressIfChanged(delegation)) {
          changed = true;
        }
      }
    }

    for (const { delegation, member } of stoppedMembers) {
      if (pendingTranscriptDelegations.has(delegation.delegationId) || boardHasMore) {
        continue;
      }
      if (applySwarmMemberSnapshot(delegation, member)) {
        changed = true;
      }
      if (emitProgressIfChanged(delegation)) changed = true;
    }

    return { changed, hasMore };
  };

  const scheduleSweep = (delayMs?: number): void => {
    if (isCancelled() || draining || !hasActiveWork() || sweepCount >= MAX_SWEEPS) {
      clearTimer();
      if (!hasActiveWork()) closeWatchers();
      return;
    }
    if (activeSweepPromise !== null) {
      rerunRequested = true;
      return;
    }
    if (timer !== null && delayMs === undefined) return;
    clearTimer();
    const waitMs = delayMs ?? currentDelayMs;
    timer = setTimeout(() => {
      timer = null;
      void executeScheduledSweep();
    }, waitMs);
    timer.unref?.();
  };

  const serializeSweep = async (finalDrain: boolean): Promise<void> => {
    while (activeSweepPromise !== null) {
      await activeSweepPromise.catch(() => undefined);
      if (isCancelled()) return;
    }
    if (isCancelled()) return;
    let changed = false;
    let hasMore = false;
    const run = (async () => {
      if (finalDrain) {
        for (let pass = 0; pass < MAX_DRAIN_CATCHUP_PASSES; pass += 1) {
          if (isCancelled()) break;
          const result = await runSweep(true);
          if (result.changed) changed = true;
          hasMore = result.hasMore;
          if (!hasMore) break;
        }
        return;
      }
      sweepCount += 1;
      const result = await runSweep(false);
      changed = result.changed;
      hasMore = result.hasMore;
    })();
    activeSweepPromise = run;
    try {
      await run;
    } finally {
      if (activeSweepPromise === run) {
        activeSweepPromise = null;
      }
    }
    if (finalDrain) return;
    if (isCancelled() || draining || !hasActiveWork()) {
      clearTimer();
      closeWatchers();
      return;
    }
    currentDelayMs = changed || hasMore ? initialPollMs : Math.min(maxPollMs, currentDelayMs * 2);
    if (rerunRequested || hasMore) {
      rerunRequested = false;
      scheduleSweep(10);
      return;
    }
    scheduleSweep(currentDelayMs);
  };

  const executeScheduledSweep = async (): Promise<void> => {
    if (isCancelled() || activeSweepPromise !== null || !hasActiveWork() || sweepCount >= MAX_SWEEPS) {
      if (!hasActiveWork()) closeWatchers();
      return;
    }
    await serializeSweep(false);
  };

  const registerDelegation = (entry: TrackedDelegationSeed): void => {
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
      lastMemberWakeMode: null,
      lastEmittedSignature: "",
      emittedChildTools: new Map(),
    });
    if (entry.helperKey) {
      helperToDelegation.set(entry.helperKey, entry.delegationId);
    }
  };

  const observeDelegationCall = (update: Record<string, unknown>, toolCallId: string): void => {
    const parsed = parseDelegationToolUpdate(update, toolCallId);
    if (!parsed) return;
    if (parsed.type === "register") {
      for (const entry of parsed.entries) {
        registerDelegation(entry);
      }
      if (hasActiveWork()) {
        currentDelayMs = initialPollMs;
        scheduleSweep(0);
      }
      return;
    }
    const delegationId = helperToDelegation.get(parsed.helperKey);
    if (!delegationId) return;
    const delegation = delegations.get(delegationId);
    if (delegation && !isTerminalState(delegation.state)) {
      delegation.state = "completed";
    }
    if (!hasActiveWork()) {
      clearTimer();
      closeWatchers();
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
          const incomingStatus = normalizeUpdateStatus(update.status ?? event.status);
          const prev = delegation?.emittedChildTools.get(parsedChild.callId);
          if (
            !prev &&
            delegation &&
            delegation.emittedChildTools.size >= MAX_CHILD_TOOLS_PER_DELEGATION
          ) {
            return true;
          }
          const canonicalId =
            prev?.toolCallId ?? canonicalChildToolCallId(linkedDelegationId, parsedChild.callId);
          const rawEvent = event as unknown as Record<string, unknown>;
          const eventDetail = record(rawEvent.paperclipToolDetail);
          const detail = antigravityToolDetail(update);
          const incomingSubject =
            detail?.subject ??
            shortText(eventDetail.subject, 240) ??
            shortText(update.title, 240) ??
            detail?.toolName ??
            shortText(eventDetail.toolName, 160) ??
            (rawName || null);
          const subject = sanitizeAntigravityArtifactText(
            incomingSubject ?? prev?.subject ?? "tool",
            workspaceVariants,
            240,
          );
          const mergedToolName =
            detail?.toolName ??
            shortText(eventDetail.toolName, 160) ??
            (rawName || prev?.toolName || undefined);
          const mergedKind =
            (typeof rawEvent.kind === "string" && rawEvent.kind) || prev?.kind || undefined;
          const mergedDetail =
            Object.keys(eventDetail).length > 0 || detail || mergedToolName
              ? {
                  ...eventDetail,
                  ...(detail ?? {}),
                  ...(mergedToolName ? { toolName: mergedToolName } : {}),
                  subject,
                }
              : undefined;
          const decision = evaluateChildToolEmission(prev, {
            toolCallId: canonicalId,
            status: incomingStatus,
            source: "live",
            toolName: mergedToolName ?? null,
            kind: mergedKind ?? null,
            subject,
            rawOutput: rawEvent.rawOutput ?? update.rawOutput,
            content: rawEvent.content ?? update.content,
            locations: rawEvent.locations ?? update.locations,
            rawInput: rawEvent.rawInput ?? update.rawInput,
            detail: mergedDetail,
          });
          if (!decision.emit) return true;
          delegation?.emittedChildTools.set(parsedChild.callId, decision.nextState);

          if (delegation && !isTerminalState(delegation.state)) {
            if (
              delegation.kind === "swarm" &&
              delegation.state === "waiting" &&
              (!prev || !isTerminalToolStatus(decision.effectiveStatus))
            ) {
              delegation.state = "running";
            }
            delegation.progress = subject;
            emitProgressIfChanged(delegation);
          }
          const meta: AntigravitySwarmDelegationMeta = {
            action: "child_tool",
            delegationId: linkedDelegationId,
          };
          options.pushEvent({
            ...event,
            toolCallId: canonicalId,
            tag: prev ? "tool_call_update" : event.tag,
            status:
              decision.effectiveStatus === "running"
                ? "in_progress"
                : decision.effectiveStatus,
            ...(mergedKind ? { kind: mergedKind } : {}),
            text: subject,
            title: subject,
            ...(mergedDetail ? { paperclipToolDetail: mergedDetail } : {}),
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

    if (hasActiveWork() && activeSweepPromise === null) {
      scheduleSweep();
    }
    return false;
  };

  const stop = (): Promise<void> => {
    stopped = true;
    if (!stopController.signal.aborted) {
      stopController.abort();
    }
    clearTimer();
    closeWatchers();
    rerunRequested = false;
    options.signal?.removeEventListener("abort", onAbort);
    return (activeSweepPromise ?? Promise.resolve()).catch(() => undefined);
  };

  const onAbort = (): void => {
    void stop();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  return {
    handleSessionUpdate,
    async refreshNow(): Promise<void> {
      if (isCancelled()) return;
      await serializeSweep(false);
    },
    async drain(): Promise<void> {
      draining = true;
      clearTimer();
      closeWatchers();
      rerunRequested = false;
      try {
        await serializeSweep(true);
      } finally {
        await stop();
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
