import { watchTurnChanges } from "./codex-turn-changes.js";
import { readCodexThreadState, readCodexTurnMetadata, readCodexTurnItems } from "./codex-history.js";
import type { DurableRecoveryIdentity } from "../../contracts/durable-recovery.js";
import { codexRunUsage, codexUsageBaselineForNextRun, observeCodexUsage } from "./codex-usage-baseline.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { NativeProviderTerminalFailure, NativeSessionProtocolIntegrityError } from "../../contracts/native-session-backend.js";
import { forwardSessionConsumptionFailureCause } from "../../native-session-consumption-cause.js";

import type {
  HarnessGoalOperation,
  HarnessRuntimeRequest,
  HarnessRuntimeRequestHandoff,
  HarnessRuntimeRequestResolution,
  HarnessSession,
  HarnessThreadGoal,
  HarnessThreadLineageEntry,
  PersistedHarnessSession,
} from "../../contracts/harness-driver.js";
import {
  HarnessCapabilityUnavailableError,
  HarnessOperationAlreadyTerminalError,
  HarnessReconciliationError,
  HarnessStaleTurnError,
  harnessRuntimeInputExpiredOutcome,
  harnessRuntimeRequestOutcome,
  parseHarnessRuntimeRequestResolution,
} from "../../contracts/harness-driver.js";
import type { NativeUserMessage } from "../../contracts/types.js";
import type { NativeRunRuntimeGrant } from "../../contracts/runtime-context.js";
import {
  CODEX_RESULT_OUTPUT_SCHEMA,
  type CodexModelContextSnapshot,
} from "../../contracts/codex.js";
import type { PrpEvent } from "../../protocol/replay-contract.js";
import { boundedCodexPayload as boundedPayload } from "./codex-boundaries.js";
import {
  CodexRpcError,
  redactCodexDiagnostic,
} from "./app-server-transport.js";
import { runtimeRequestResponse } from "./codex-question-adapter.js";
import {
  CODEX_PLANNING_PERMISSION_PROFILE as PLANNING_PERMISSION_PROFILE,
  CODEX_SKILLLESS_PERMISSION_PROFILE as SKILLLESS_PERMISSION_PROFILE,
} from "./codex-security-config.js";
import {
  parseCodexThreadGoal as parseThreadGoal,
  safeCodexRequestResponse as safeRequestResponse,
} from "./codex-thread-normalization.js";
import {
  CodexSessionState,
  initializeCodexSessionEvents,
  type CodexSessionStateInput,
} from "./codex-session-state.js";
import { pumpNotifications } from "./codex-session-notifications.js";
import { handleServerRequest } from "./codex-session-server-requests.js";
import {
  mapTerminalTurn,
  settleRestoreLostTurnWithHeldResult,
  settledTerminalReplayConflict,
} from "./codex-session-terminal.js";
import { boundedText, record, text, userInput } from "./codex-driver-values.js";

/** TurnStartParams.summary: provider-written reasoning summaries for every turn. */
export const CODEX_REASONING_SUMMARY = "auto";

const CODEX_STEERING_REMINDER = "<system-reminder>The user sent this message while you work. Before your next tool call or wait, write one short message to the user that says what you understood or changed. Do this also when the message only repeats or confirms something, and when an earlier message already got such an answer. Then continue. The person keeps only your final response of this turn; the messages before it fold away with the work. If you already answered an earlier message in this turn, put that answer into the final response again, complete.</system-reminder>";

/** Bounded backoff for transient Codex history flush lag when reconciling a persisted active turn. */
const MISSING_TURN_RECONCILE_RETRY_DELAYS_MS = [100, 250, 500] as const;

export class CodexHarnessSession
  extends CodexSessionState
  implements HarnessSession
{
  #deferredNotificationPump = false;
  #reconcileRetryAbort = new AbortController();

  constructor(input: CodexSessionStateInput) {
    super(input);
    this.transport.setServerRequestHandler((request) =>
      handleServerRequest(this, request),
    );
    const restored = this.transport.takeRestoredRuntimeRequests?.() ?? [];
    const restoredIds = new Set(restored.map(request => String(request.id)));
    initializeCodexSessionEvents(this, {
      ...input,
      stalePendingRuntimeRequests: input.stalePendingRuntimeRequests?.filter(request => !restoredIds.has(request.requestId)),
    });
    for (const request of restored) {
      void handleServerRequest(this, request, { restored: true }).catch(error => this.failProtocol(
        "runtime_request_recovery_failed", error instanceof Error ? error.message : String(error),
      ));
    }
    if (this.terminal && !this.awaitingProviderTurn) {
      this.#deferredNotificationPump = true;
      this.eventQueue.close();
    } else {
      void pumpNotifications(this);
    }
  }

  downloadAttachment(grant: Parameters<NonNullable<HarnessSession["downloadAttachment"]>>[0]) {
    return this.transport.downloadAttachment?.(grant) ?? Promise.resolve(null);
  }

  supportsTurnReasoning(): boolean {
    return this.transport.supportsTurnReasoning?.() === true;
  }

  turnControlCapabilities() {
    if (this.driverKind === "acpx_runtime") {
      return this.transport.turnControlCapabilities?.() ?? { steering: false, queuedFollowUp: false };
    }
    return { steering: this.capabilities.steering, queuedFollowUp: false };
  }

  ids(): ReturnType<HarnessSession["ids"]> {
    return {
      driverSessionId: this.opened.threadId,
      providerSessionId: this.opened.providerSessionId,
      displayId: this.opened.threadId,
    };
  }

  beginRunAttachment(input: { runId: string }): boolean {
    if (this.protocolIntegrityFailure !== null || this.turnStartPending || this.pendingRunAttachment !== null || !input.runId) return false;
    return this.transport.beginRunAttachment?.(input) ?? false;
  }

  async attachRun(input: { runId: string; currentRunGrant?: NativeRunRuntimeGrant; completionContract?: { revision: string; criterionIds: readonly string[] } }): Promise<void> {
    this.assertProtocolIntegrity();
    const transportOwnsQuiescence = this.transport.attachRun !== undefined;
    if (
      this.turnStartPending || this.pendingRunAttachment !== null ||
      (!transportOwnsQuiescence &&
        (this.activeTurnId !== null || this.pendingRuntimeRequestMap.size > 0))
    ) {
      throw new Error("codex_run_attach_busy");
    }
    if (!input.runId) throw new Error("codex_run_attach_invalid");
    let settle!: () => void;
    this.pendingRunAttachment = { runId: input.runId, settled: new Promise<void>(resolve => { settle = resolve; }) };
    try {
      await this.transport.attachRun?.({
        runId: input.runId,
        turnId: `turn_attachment_${randomUUID().replaceAll("-", "")}`,
        itemId: `item_attachment_${randomUUID().replaceAll("-", "")}`,
        ...(input.currentRunGrant ? { currentRunGrant: structuredClone(input.currentRunGrant) } : {}),
        ...(input.completionContract ? { completionContract: structuredClone(input.completionContract) } : {}),
      });
      this.assertProtocolIntegrity();
      if (transportOwnsQuiescence) {
        // Runnerd's attachment contract performs two durable readiness probes,
        // drains the settled provider tail, and rotates authority atomically.
        // Its proof supersedes host reducer state that can remain stale when a
        // semantic-result consumer stops before the interrupt terminal arrives.
        // Drop only the prior run's already-proven-settled buffered suffix.
        this.activeTurnId = null;
        this.pendingRuntimeRequestMap.clear();
        this.eventQueue.clear();
      }
      if (this.codexUsageBaseline && input.runId !== this.runId) {
        this.codexUsageBaseline = codexUsageBaselineForNextRun(this.codexUsageBaseline);
        this.usageSnapshot = codexRunUsage(this.codexUsageBaseline);
      }
      this.runId = input.runId;
      this.result = null;
      this.resultFingerprint = null;
      this.resultCallId = null;
      this.resultTurnId = null;
      this.dispositionOnlyRecoveryConsumed = false;
      this.dispositionOnlyRecoveryTurnId = null;
      this.restartContinuationTurnId = null;
      this.terminal = false;
      this.terminalTurns.clear();
      this.turnStarted = false;
      this.protocolFailed = false;
      this.protocolFailureCode = null;
      this.protocolFailureMessage = null;
      if (this.#deferredNotificationPump) {
        this.eventQueue.reopen();
        this.#deferredNotificationPump = false;
        void pumpNotifications(this);
      }
      this.emit("run.attached", { runId: input.runId, sameSession: true });
    } finally {
      this.pendingRunAttachment = null;
      settle();
    }
  }

  contextSnapshot(): CodexModelContextSnapshot {
    return structuredClone(this.opened.context);
  }

  events(): AsyncIterable<PrpEvent> {
    return this.eventQueue;
  }

  async startTurn(input: {
    message: NativeUserMessage;
    /** Set by orchestration only after successful provider-session recovery. */
    continuation?: true;
    /** Set by orchestration only for the one-shot in-session disposition-only recovery turn. */
    dispositionOnlyRecovery?: true;
    requestedCollaborationMode?: "default" | "plan";
    /** OpenCode/OpenRouter only. Applies to this turn, never subsequent turns. */
    reasoningMode?: "default" | "disabled";
    /** Run the provider's context compaction as this turn. */
    compact?: true;
    /** Last context occupancy recorded before a compaction turn. */
    contextTokensBefore?: number;
  }): Promise<{
    turnId: string;
    effectiveCollaborationMode: "default" | "plan";
  }> {
    this.assertProtocolIntegrity();
    if (input.compact === true && (input.reasoningMode !== undefined || this.dispositionOnlyRecoveryAvailable || input.dispositionOnlyRecovery === true)) {
      throw this.unsupported("context compaction", "compaction cannot combine with reasoning or disposition recovery");
    }
    // A compaction-only run resumes the session without a fresh usage report;
    // seed the "before" size the divider shows from Paperclip's last reading.
    if (input.compact === true && input.contextTokensBefore !== undefined) {
      this.lastContextUsedTokens ??= input.contextTokensBefore;
    }
    if (input.reasoningMode !== undefined && !this.supportsTurnReasoning()) {
      throw new Error("Per-turn reasoning is not supported by this provider");
    }
    if (this.protocolFailed && this.protocolFailureCode) {
      throw new NativeProviderTerminalFailure(this.protocolFailureCode, false, this.protocolFailureMessage ?? undefined);
    }
    const inSessionDispositionRecovery =
      input.dispositionOnlyRecovery === true &&
      !this.dispositionOnlyRecoveryConsumed &&
      this.result === null &&
      ((this.conversationMode === "task" && this.terminal) ||
        (this.conversationMode === "prepared" && !this.terminal)) &&
      this.currentGoal?.status !== "active" &&
      !this.awaitingProviderTurn;
    if (
      (this.terminal && !inSessionDispositionRecovery) ||
      (input.dispositionOnlyRecovery === true && !inSessionDispositionRecovery) ||
      this.protocolFailed ||
      this.activeTurnId !== null ||
      this.turnStartPending
    ) {
      throw this.unsupported(
        "turn start",
        this.protocolFailureCode === null
          ? "session cannot start another turn"
          : `session failed protocol validation: ${this.protocolFailureCode} (${this.protocolFailureMessage ?? "no detail"})`,
      );
    }
    const dispositionOnlyRecovery =
      this.dispositionOnlyRecoveryAvailable || inSessionDispositionRecovery;
    const wasTerminal = this.terminal;
    if (inSessionDispositionRecovery && wasTerminal) {
      this.terminal = false;
    }
    // A native continuation or disposition-only recovery turn already runs in
    // this session. Do not wrap it in the prior task objective/constraints
    // or re-invoke a skill whose instructions are already in this session.
    const continuationTurn = input.continuation === true;
    const turnSkills = continuationTurn || dispositionOnlyRecovery ? [] : this.skillInputs;
    const taskText =
      this.conversationMode === "direct" || this.conversationMode === "prepared"
        ? input.message.text
        : dispositionOnlyRecovery || continuationTurn
          ? input.message.text
          : JSON.stringify({
              task: this.taskEnvelope,
              message: input.message.text,
            });
    const effectiveCollaborationMode = this.opened.context.collaborationMode;
    if (
      input.requestedCollaborationMode &&
      input.requestedCollaborationMode !== effectiveCollaborationMode
    ) {
      throw new Error(
        `collaboration_mode_mismatch: requested ${input.requestedCollaborationMode}, effective ${effectiveCollaborationMode}`,
      );
    }
    if (dispositionOnlyRecovery) {
      // Prevent a second submission in this process. The resulting accepted
      // turn id is checkpointed by orchestration; if the process dies before
      // that checkpoint, recoverSession adopts the provider-side turn.
      this.dispositionOnlyRecoveryAvailable = false;
      this.dispositionOnlyRecoveryConsumed = true;
      this.dispositionOnlyRecoveryTurnId = null;
    }
    this.awaitingProviderTurn = false;
    // The submitted text is part of the canonical record so a tracer can show
    // the operator's own message without keeping shadow state next to the
    // reducer. A compaction turn submits no message.
    if (input.compact !== true) this.emit("turn.submitted", {
      envelopeSchema: this.taskEnvelope.schema,
      text: input.message.text,
      ...(turnSkills.length ? { skillInputs: turnSkills } : {}),
      requestedCollaborationMode:
        input.requestedCollaborationMode ?? effectiveCollaborationMode,
      effectiveCollaborationMode,
    });
    this.turnStartPending = true;
    let releaseTurnStartSettled: () => void = () => {};
    this.turnStartSettled = new Promise((resolve) => {
      releaseTurnStartSettled = resolve;
    });
    let response: Record<string, unknown>;
    const requestedMode = this.opened.context.collaborationMode;
    try {
      // Compaction runs as the provider's own turn. Codex's response carries
      // no turn; the runnerd transport binds it and answers like turn/start.
      response = input.compact === true
        ? await this.transport.request("thread/compact/start", { threadId: this.opened.threadId })
        : await this.transport.request("turn/start", {
        threadId: this.opened.threadId,
        ...(input.reasoningMode === undefined ? {} : { reasoningMode: input.reasoningMode }),
        ...(this.reasoningEffort ? { effort: this.reasoningEffort } : {}),
        // Codex resolves an unset summary from the model, and current models
        // resolve it to "none": reasoning items then carry no text at all.
        // Request provider-written summaries so the task chat can show them.
        ...(this.driverKind === "codex_app_server" ? { summary: CODEX_REASONING_SUMMARY } : {}),
        cwd: this.opened.context.workingDirectory,
        permissions:
          text(record(record(this.opened.context.sandbox).permissionProfile).id) || (requestedMode === "plan"
            ? PLANNING_PERMISSION_PROFILE
            : SKILLLESS_PERMISSION_PROFILE),
        runtimeWorkspaceRoots: [this.opened.context.workingDirectory],
        ...(this.opened.collaborationMode === null
          ? {}
          : { collaborationMode: this.opened.collaborationMode }),
        input: [
          userInput({
            role: "user",
            text: turnSkills.length
              ? `${turnSkills.map((skill) => `$${skill.name}`).join(" ")}\n\n${taskText}`
              : taskText,
          }),
          ...turnSkills,
        ],
        ...(this.conversationMode === "direct"
          ? {}
          : { outputSchema: CODEX_RESULT_OUTPUT_SCHEMA }),
      });
    } catch (error) {
      // A turn/started notification can arrive and mark a turn active while
      // turn/start is still pending. The turn/start request just rejected,
      // so no turn was accepted. Roll that optimistic state back so a
      // terminal notification for it cannot pass the active-turn check below
      // and release a terminal event for a turn that was never accepted.
      this.activeTurnId = null;
      this.turnStarted = false;
      if (dispositionOnlyRecovery) {
        if (error instanceof CodexRpcError) {
          // A JSON-RPC error is a definite provider rejection: no turn was
          // accepted, so the one-shot recovery allowance remains available.
          this.dispositionOnlyRecoveryAvailable = !inSessionDispositionRecovery;
          this.dispositionOnlyRecoveryConsumed = false;
          this.dispositionOnlyRecoveryTurnId = null;
          if (inSessionDispositionRecovery && wasTerminal) this.terminal = true;
        } else {
          // A transport failure is ambiguous. Recovery must inspect the
          // provider thread before deciding whether this submission landed.
          this.terminal = true;
        }
      }
      if (this.protocolFailed && !(error instanceof CodexRpcError) && !(error instanceof NativeSessionProtocolIntegrityError)) {
        // This session's own protocol failure closed the transport, so the
        // start then reports a lost runner. Keep the cause that ended it.
        throw new Error(
          `codex_turn_start_protocol_failure: ${this.protocolFailureCode}: ${this.protocolFailureMessage}`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      this.turnStartPending = false;
      // Release a terminal notification that arrived and parked itself
      // while this turn/start was in flight. This runs before turn.accepted
      // below, in the same synchronous continuation, so a released waiter
      // never observes the terminal turn ahead of turn.accepted.
      releaseTurnStartSettled();
    }
    this.assertProtocolIntegrity();
    const turn = record(response.turn);
    // A direct Codex app-server answers thread/compact/start with `{}`; its
    // compaction turn is known only from a turn/started that already arrived.
    const turnId = text(turn.id) || (input.compact === true ? (this.activeTurnId ?? "") : "");
    if (turnId.length === 0) {
      // A start notification is only optimistic until the response validates.
      // Clear it before released semantic/terminal waiters can observe an
      // active turn for a request that was never accepted.
      this.activeTurnId = null;
      this.turnStarted = false;
      throw new Error("Codex turn response omitted turn.id");
    }
    if (this.activeTurnId !== null && this.activeTurnId !== turnId) {
      this.failProtocol(
        "turn_start_mismatch",
        "turn/start response disagreed with turn/started",
      );
      throw new Error("Codex turn identity changed during start");
    }
    this.activeTurnId ??= turnId;
    if (dispositionOnlyRecovery) {
      this.dispositionOnlyRecoveryTurnId = turnId;
    }
    this.restartContinuationTurnId = dispositionOnlyRecovery && continuationTurn ? turnId : null;
    this.emit("turn.accepted", { turnId }, { turnId });
    if (this.interruptQueued) {
      this.interruptQueued = false;
      await this.#sendInterrupt(turnId, "queued_before_start");
    }
    return {
      turnId,
      effectiveCollaborationMode,
      ...(this.restartContinuationTurnId === turnId ? { borrowedDispositionMarker: true as const } : {}),
    };
  }

  async steer(input: {
    mode?: "steer" | "follow_up";
    turnId: string;
    message: NativeUserMessage;
    correlationId?: string;
  }): Promise<void> {
    this.assertProtocolIntegrity();
    const controls = this.turnControlCapabilities();
    if (!(input.mode === "follow_up" ? controls.queuedFollowUp : controls.steering)) {
      throw this.unsupported("steering", "requested turn control was not negotiated");
    }
    this.requireActiveTurn(input.turnId, "steering");
    if (input.correlationId) {
      const acknowledgedTurnId = this.acknowledgedSteeringCorrelations.get(
        input.correlationId,
      );
      if (acknowledgedTurnId) {
        if (this.driverKind === "acpx_runtime") throw new Error("ACP turn control correlation was already acknowledged");
        if (acknowledgedTurnId !== input.turnId)
          throw new HarnessOperationAlreadyTerminalError("steering");
        return;
      }
    }
    try {
      await this.transport.request("turn/steer", {
        threadId: this.opened.threadId,
        input: [
          userInput(input.message),
          ...(this.driverKind === "codex_app_server" && input.mode !== "follow_up"
            ? [userInput({ role: "user", text: CODEX_STEERING_REMINDER })] : []),
        ],
        expectedTurnId: input.turnId,
        correlationId: input.correlationId,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
      });
      if (this.activeTurnId !== input.turnId) {
        throw new HarnessOperationAlreadyTerminalError("steering");
      }
      if (input.correlationId) {
        this.acknowledgedSteeringCorrelations.set(
          input.correlationId,
          input.turnId,
        );
      }
      this.emit(
        "item.completed",
        {
          kind: "steering_acknowledgement",
          text: input.mode === "follow_up" ? "Follow-up queued by the active provider." : "Steering acknowledged for the active turn.",
          ...(this.driverKind === "acpx_runtime" ? { mode: input.mode ?? "steer" } : {}),
          status: "acknowledged",
        },
        {
          turnId: input.turnId,
          itemId: input.correlationId
            ? `${input.turnId}:steer:${input.correlationId}`
            : `${input.turnId}:steer:${++this.steerSequence}`,
        },
      );
    } catch (error) {
      if (error instanceof HarnessOperationAlreadyTerminalError) throw error;
      this.rethrowProtocolIntegrity(error);
      const detail = redactCodexDiagnostic(String(error));
      if (/unsupported|unavailable|capability|method not found/i.test(detail)) {
        throw this.unsupported("steering", detail);
      }
      // Steering rejection is a retryable operation failure, not evidence
      // that the provider lacks the capability. Preserve that distinction for
      // the control plane while keeping provider diagnostics redacted.
      throw new Error(detail);
    }
  }

  async interrupt(input: { turnId?: string; reason?: string }): Promise<void> {
    this.requireCapability("interruption");
    if (this.turnStartPending && this.activeTurnId === null) {
      this.interruptQueued = true;
      this.emit(
        "item.completed",
        {
          kind: "interrupt_acknowledgement",
          text: "Interrupt queued until the provider assigns the turn identity.",
          status: "queued",
        },
        { itemId: `interrupt:queued:${++this.interruptSequence}` },
      );
      return;
    }
    if (this.awaitingProviderTurn && this.activeTurnId === null && !this.turnStartPending) {
      this.awaitingProviderTurn = false;
      this.emit(
        "item.completed",
        {
          kind: "interrupt_acknowledgement",
          text: "Paperclip stopped waiting for the provider's own next turn.",
          status: "provider_turn_wait_ended",
          reason: boundedText(input.reason),
        },
        { itemId: `interrupt:provider-turn-wait:${++this.interruptSequence}` },
      );
      return;
    }
    if (this.terminal || this.activeTurnId === null) {
      throw new HarnessOperationAlreadyTerminalError("interruption");
    }
    const turnId = input.turnId ?? this.activeTurnId;
    this.requireActiveTurn(turnId, "interruption");
    await this.#sendInterrupt(turnId, input.reason);
  }

  async #sendInterrupt(turnId: string, reason?: string): Promise<void> {
    try {
      await this.transport.request("turn/interrupt", {
        threadId: this.opened.threadId,
        turnId,
        ...(reason ? { reason: boundedText(reason) } : {}),
      });
      if (this.activeTurnId !== turnId) {
        throw new HarnessOperationAlreadyTerminalError("interruption");
      }
      this.emit(
        "item.completed",
        {
          kind: "interrupt_acknowledgement",
          text: "Interrupt accepted for the active turn.",
          status: "acknowledged",
          reason: boundedText(reason),
        },
        {
          turnId,
          itemId: `${turnId}:interrupt:${++this.interruptSequence}`,
        },
      );
    } catch (error) {
      if (error instanceof HarnessOperationAlreadyTerminalError) throw error;
      throw this.unsupported("interruption", error);
    }
  }

  pendingRuntimeRequests(): HarnessRuntimeRequest[] {
    return [...this.pendingRuntimeRequestMap.values()].map(({ request }) =>
      structuredClone(request),
    );
  }

  async resolveRuntimeRequest(input: {
    requestId: string;
    turnId: string;
    resolution: HarnessRuntimeRequestResolution;
  }): Promise<void> {
    this.assertProtocolIntegrity();
    this.requireCapability("runtimeRequestResolution");
    const pending = this.pendingRuntimeRequestMap.get(input.requestId);
    if (pending === undefined) {
      throw new HarnessCapabilityUnavailableError(
        "runtime request resolution",
        `request ${input.requestId} is no longer pending`,
      );
    }
    if (
      pending.request.turnId !== input.turnId ||
      this.activeTurnId !== input.turnId
    ) {
      throw new HarnessStaleTurnError(input.turnId);
    }
    const resolution = parseHarnessRuntimeRequestResolution(
      pending.request.requestKind,
      input.resolution,
      pending.request.input,
    );
    if (pending.settlingResolution !== undefined) {
      throw new HarnessCapabilityUnavailableError(
        "runtime request resolution",
        `request ${input.requestId} is already settling`,
      );
    }
    const response = runtimeRequestResponse(
      pending.request,
      resolution,
      pending.responseContext,
    );
    pending.settlingResolution = structuredClone(resolution);
    try {
      await this.transport.resolveRuntimeRequest?.({
        requestId: input.requestId,
        turnId: input.turnId,
        resolution,
      });
    } catch (error) {
      if (this.pendingRuntimeRequestMap.get(input.requestId) === pending) {
        pending.settlingResolution = undefined;
      }
      throw error;
    }
    if (!this.pendingRuntimeRequestMap.delete(input.requestId)) return;
    this.emit(
      "runtime_request.resolved",
      harnessRuntimeRequestOutcome(pending.request, {
        action: resolution.action,
        ...(resolution.action === "submit" && "response" in resolution
          ? { response: resolution.response }
          : {}),
      }),
      { turnId: input.turnId, itemId: pending.request.itemId },
    );
    pending.settle(response);
  }

  handoffRuntimeRequest(input: {
    requestId: string;
    turnId: string;
    reason: "durable_handoff";
    signal: AbortSignal;
  }): HarnessRuntimeRequestHandoff {
    this.assertProtocolIntegrity();
    if (input.signal.aborted) {
      return { result: "already_settled", cleanup: Promise.resolve() };
    }
    this.requireCapability("runtimeRequestResolution");
    const pending = this.pendingRuntimeRequestMap.get(input.requestId);
    if (
      pending === undefined ||
      pending.request.input === undefined ||
      pending.request.turnId !== input.turnId ||
      this.activeTurnId !== input.turnId ||
      pending.settlingResolution !== undefined
    )
      return { result: "already_settled", cleanup: Promise.resolve() };
    if (!this.pendingRuntimeRequestMap.delete(input.requestId)) {
      return { result: "already_settled", cleanup: Promise.resolve() };
    }
    this.emit(
      "runtime_request.expired",
      harnessRuntimeInputExpiredOutcome(pending.request, input.reason),
      { turnId: input.turnId, itemId: pending.request.itemId },
    );
    pending.settle(safeRequestResponse(pending.request.method, "cancel"));
    const cleanup = Promise.allSettled([
      Promise.resolve().then(() =>
        this.transport.resolveRuntimeRequest?.({
          requestId: input.requestId,
          turnId: input.turnId,
          resolution: { action: "cancel" },
        }),
      ),
      Promise.resolve().then(() =>
        this.transport.request("turn/interrupt", {
          threadId: this.opened.threadId,
          turnId: input.turnId,
        }),
      ),
    ]).then(() => undefined);
    return { result: "handed_off", cleanup };
  }

  async goal(input: HarnessGoalOperation): Promise<HarnessThreadGoal | null> {
    this.assertProtocolIntegrity();
    this.requireCapability("goals");
    if (
      input.action !== "get"
      && !this.goalCapability.actions.includes(input.action)
    ) {
      throw this.unsupported(
        `goal ${input.action}`,
        "capability action not advertised",
      );
    }
    const expectsIdleAutostart =
      this.activeTurnId === null
      && !this.turnStartPending
      && (input.action === "resume"
        || (input.action === "set" && (input.status ?? "active") === "active"));
    if (expectsIdleAutostart) {
      // Codex activates an idle goal by starting a provider turn without a
      // turn/start response. Keep the expectation armed until turn/started
      // supplies the authoritative turn id; the notification may arrive
      // after thread/goal/set has already returned.
      this.turnStartPending = true;
    }
    let method: string;
    let params: Record<string, unknown> = { threadId: this.opened.threadId };
    if (input.action === "get") {
      method = "thread/goal/get";
    } else if (input.action === "clear") {
      method = "thread/goal/clear";
    } else {
      method = "thread/goal/set";
      if (input.action === "set") {
        params = {
          ...params,
          objective: input.objective,
          status: input.status ?? "active",
          ...(input.tokenBudget !== undefined
            ? { tokenBudget: input.tokenBudget }
            : {}),
        };
      } else {
        params = {
          ...params,
          status: input.action === "pause" ? "paused" : "active",
        };
      }
    }
    try {
      const response = await this.transport.request(method, params);
      this.assertProtocolIntegrity();
      const goal =
        input.action === "clear" ? null : parseThreadGoal(response.goal);
      if (!["get", "clear"].includes(input.action) && goal === null) {
        throw new Error(`${method} omitted its goal`);
      }
      this.currentGoal = goal;
      const kind = input.action === "clear" ? "goal_cleared" : "goal";
      this.emit(
        "item.completed",
        {
          kind,
          text:
            goal === null
              ? input.action === "clear"
                ? "Thread goal cleared."
                : "No thread goal is configured."
              : `Thread goal ${goal.status}: ${goal.objective}`,
          action: input.action,
          goal,
        },
        { itemId: `${this.opened.threadId}:goal:${this.sourceSequence + 1}` },
      );
      this.emitGoalEvent(
        input.action === "clear"
          ? "session.goal.cleared"
          : input.action === "get"
            ? "session.goal.snapshot"
            : "session.goal.updated",
        goal,
        {
          ...(input.requestId ? { requestId: input.requestId } : {}),
          workingNow: this.activeTurnId !== null,
        },
      );
      return goal === null ? null : structuredClone(goal);
    } catch (error) {
      this.rethrowProtocolIntegrity(error);
      if (expectsIdleAutostart && error instanceof CodexRpcError) {
        // A JSON-RPC error is a definite provider rejection. Transport and
        // protocol failures are ambiguous and deliberately retain the pending
        // start so another command cannot create competing provider work.
        this.turnStartPending = false;
      }
      throw this.unsupported(`goal ${input.action}`, error);
    }
  }

  lineage(): HarnessThreadLineageEntry[] {
    this.assertProtocolIntegrity();
    return [...this.lineageByThread.values()].map((entry) =>
      structuredClone(entry),
    );
  }

  async read(): Promise<Record<string, unknown>> {
    this.assertProtocolIntegrity();
    this.requireCapability("read");
    try {
      const snapshot = await readCodexThreadState(this.transport, this.opened.threadId);
      this.assertProtocolIntegrity();
      return snapshot;
    } catch (error) {
      this.rethrowProtocolIntegrity(error);
      throw this.unsupported("read", error);
    }
  }

  reconcile(options?: { signal?: AbortSignal }): Promise<Record<string, unknown>> {
    const reconciled = this.#reconcile(options?.signal);
    this.recoveryReconciled = reconciled.then(() => undefined, () => undefined);
    return reconciled;
  }

  async #reconcile(signal?: AbortSignal): Promise<Record<string, unknown>> {
    this.assertProtocolIntegrity();
    this.requireCapability("reconciliation");
    const duringRead = watchTurnChanges(this);
    const snapshot = await this.read();
    const thread = record(snapshot.thread);
    if (text(thread.id) !== this.opened.threadId) {
      throw new HarnessReconciliationError(
        "thread/read returned a different driver session",
      );
    }
    const providerSessionId = text(thread.sessionId);
    if (
      this.opened.providerSessionId !== null &&
      providerSessionId !== this.opened.providerSessionId
    ) {
      throw new HarnessReconciliationError(
        "thread/read returned a different provider session",
      );
    }
    let turns = await readCodexTurnMetadata(this.transport, this.opened.threadId);
    const retrySignal = signal
      ? AbortSignal.any([this.#reconcileRetryAbort.signal, signal])
      : this.#reconcileRetryAbort.signal;
    for (const delayMs of MISSING_TURN_RECONCILE_RETRY_DELAYS_MS) {
      const pendingTurnId = this.activeTurnId;
      if (
        pendingTurnId === null ||
        duringRead.started(pendingTurnId) ||
        (this.result !== null && this.resultTurnId === pendingTurnId) ||
        turns.some((turn) => text(turn.id) === pendingTurnId) ||
        retrySignal.aborted
      ) {
        break;
      }
      try {
        await delay(delayMs, undefined, { signal: retrySignal });
      } catch {
        if (signal?.aborted) signal.throwIfAborted();
        break;
      }
      if (signal?.aborted) signal.throwIfAborted();
      this.assertProtocolIntegrity();
      const currentTurnId = this.activeTurnId;
      if (
        currentTurnId === null ||
        duringRead.started(currentTurnId) ||
        (this.result !== null && this.resultTurnId === currentTurnId)
      ) {
        break;
      }
      turns = await readCodexTurnMetadata(this.transport, this.opened.threadId);
      if (signal?.aborted) signal.throwIfAborted();
      this.assertProtocolIntegrity();
    }
    thread.turns = turns;
    for (const turn of turns) {
      if ((text(turn.id) === this.activeTurnId || this.terminalTurns.has(text(turn.id)))
        && text(turn.status) !== "inProgress") {
        turn.items = await readCodexTurnItems(this.transport, this.opened.threadId, text(turn.id));
        turn.itemsView = "full";
      }
    }
    const reconciledUsage = boundedPayload(
      record(thread.tokenUsage ?? snapshot.tokenUsage),
    );
    if (Object.keys(reconciledUsage).length > 0) {
      if (this.driverKind === "codex_app_server" && this.codexUsageBaseline) {
        this.codexUsageBaseline = observeCodexUsage(
          this.codexUsageBaseline,
          reconciledUsage.total,
          false,
        );
        // Only an active turn's report belongs to this run. An idle thread read
        // can include late usage that no run has been charged for yet.
        if (this.activeTurnId !== null) this.codexUsageBaseline.accounted = { ...this.codexUsageBaseline.latest };
        this.usageSnapshot = {
          ...reconciledUsage,
          ...codexRunUsage(this.codexUsageBaseline),
        };
      } else {
        this.usageSnapshot = reconciledUsage;
      }
    }
    const activeTurns = turns.filter(
      (turn) => text(turn.status) === "inProgress" && !duringRead.ended(text(turn.id)),
    );
    const expectedTurnId = this.activeTurnId;
    const unexpectedActive = activeTurns.find(
      (turn) => text(turn.id) !== expectedTurnId,
    );
    const expectedIndex = turns.findIndex((turn) => text(turn.id) === expectedTurnId);
    const awaitedProviderTurn = unexpectedActive !== undefined && activeTurns.length === 1 && expectedIndex >= 0
      && turns.indexOf(unexpectedActive) > expectedIndex && text(turns[expectedIndex]!.status) === "completed"
      && turns[expectedIndex]!.awaitingProviderTurn === true;
    const unexpectedActiveTurn = () => new HarnessReconciliationError(
      `thread/read exposed active turn ${text(unexpectedActive?.id)} instead of persisted active turn ${expectedTurnId ?? "none"}`,
    );
    const lastTerminalIndex = turns.findLastIndex((turn) => this.terminalTurns.has(text(turn.id)));
    const awaitedWhileWaiting = unexpectedActive !== undefined && activeTurns.length === 1 && expectedTurnId === null
      && this.awaitingProviderTurn && lastTerminalIndex >= 0 && turns.indexOf(unexpectedActive) > lastTerminalIndex;
    if (unexpectedActive !== undefined && !awaitedProviderTurn && !awaitedWhileWaiting) throw unexpectedActiveTurn();

    let reconciledTerminalTurnId: string | null = null;
    const expectedTurn = turns.find((turn) => text(turn.id) === expectedTurnId);
    if (expectedTurnId !== null && (expectedTurn !== undefined || !duringRead.started(expectedTurnId))) {
      if (expectedTurn === undefined && this.result !== null && this.resultTurnId === expectedTurnId) {
        // Provider history can lose a turn whose process was killed before its
        // terminal was flushed. Paperclip already holds the semantic result this
        // exact turn proposed, so that durable result is the turn's outcome:
        // settle it rather than fail recovery and rerun finished work. Without
        // such a result the outcome stays unknown and recovery fails closed.
        // (A turn reported lost on restore settles the same way in
        // mapTerminalTurn.)
        reconciledTerminalTurnId = expectedTurnId;
        mapTerminalTurn(this, { id: expectedTurnId, status: "completed", items: [] }, expectedTurnId, true);
      } else if (expectedTurn === undefined) {
        throw new HarnessReconciliationError(
          `persisted active turn ${expectedTurnId} is missing from thread/read`,
        );
      } else {
        const status = text(expectedTurn.status);
        if (status === "inProgress") {
          this.activeTurnId = expectedTurnId;
        } else if (
          ["completed", "failed", "interrupted", "cancelled"].includes(status)
        ) {
          reconciledTerminalTurnId = expectedTurnId;
          mapTerminalTurn(this, expectedTurn, expectedTurnId, true, expectedTurn.awaitingProviderTurn === true);
        } else {
          throw new HarnessReconciliationError(
            `persisted active turn ${expectedTurnId} has unreconcilable status ${status || "missing"}`,
          );
        }
      }
    }
    if (awaitedProviderTurn && !this.awaitingProviderTurn) throw unexpectedActiveTurn();

    for (const [turnId, fingerprint] of this.terminalTurns) {
      const reported = turns.find((turn) => text(turn.id) === turnId);
      if (reported === undefined || (duringRead.ended(turnId) && text(reported.status) === "inProgress")) continue;
      // A turn settled from its held result keeps that outcome when the
      // restored runner later reports the same turn lost on restore.
      const observed = settleRestoreLostTurnWithHeldResult(this, reported, turnId);
      if (
        !["completed", "failed", "interrupted", "cancelled"].includes(
          text(observed.status),
        )
      ) {
        throw new HarnessReconciliationError(
          `previously terminal turn ${turnId} is no longer terminal in thread/read`,
        );
      }
      const conflict = settledTerminalReplayConflict(this, reported, observed, fingerprint);
      if (conflict !== null) {
        throw new HarnessReconciliationError(
          `previously terminal turn ${turnId} ${conflict.message}`,
        );
      }
    }
    this.emit("session.reconciled", {
      providerSessionId: this.opened.providerSessionId,
      turnCount: turns.length,
      activeTurnId: this.activeTurnId,
      terminalTurnId: reconciledTerminalTurnId,
    });
    return snapshot;
  }

  async usage(): Promise<Record<string, unknown> | null> {
    this.assertProtocolIntegrity();
    this.requireCapability("usage");
    return this.usageSnapshot === null
      ? null
      : structuredClone(this.usageSnapshot);
  }

  async snapshot(): Promise<PersistedHarnessSession> {
    this.assertProtocolIntegrity();
    return this.persistedSnapshot();
  }

  protected persistedSnapshot(): PersistedHarnessSession {
    return {
      driverKind: this.driverKind,
      workingDirectory: this.opened.context.workingDirectory,
      driverSessionId: this.opened.threadId,
      providerSessionId: this.opened.providerSessionId,
      ...(this.opened.providerIdentity === undefined
        ? {}
        : { providerIdentity: structuredClone(this.opened.providerIdentity) }),
      runId: this.runId,
      normalizedSessionId: this.normalizedSessionId,
      activeTurnId: this.activeTurnId,
      semanticResult:
        this.result === null ||
        this.resultFingerprint === null ||
        this.resultTurnId === null
          ? null
          : {
              result: structuredClone(this.result),
              fingerprint: this.resultFingerprint,
              callId: this.resultCallId,
              turnId: this.resultTurnId,
            },
      ...(this.codexUsageBaseline ? { codexUsageBaseline: structuredClone(this.codexUsageBaseline) } : {}),
      terminalTurns: [...this.terminalTurns].map(([turnId, fingerprint]) => ({
        turnId,
        fingerprint,
      })),
      dispositionOnlyRecoveryConsumed: this.dispositionOnlyRecoveryConsumed,
      dispositionOnlyRecoveryTurnId: this.dispositionOnlyRecoveryTurnId,
      pendingRuntimeRequests: this.pendingRuntimeRequests(),
      goal:
        this.currentGoal === null ? null : structuredClone(this.currentGoal),
      lineage: this.lineage(),
      ...(this.descendantOwnerTurnByThread.size > 0
        ? { descendantOwnerTurns: Object.fromEntries(this.descendantOwnerTurnByThread) }
        : {}),
      lastSourceSequence: this.sourceSequence,
      ...(this.awaitingProviderTurn ? { awaitingProviderTurn: true } : {}),
    };
  }

  async settleCancelledTurn(input: { turnId: string; reason: string }) {
    this.assertProtocolIntegrity();
    if (this.activeTurnId !== null && this.activeTurnId !== input.turnId) return null;
    const receipt = await this.transport.settleCancelledTurn?.(input) ?? null;
    this.assertProtocolIntegrity();
    if (receipt) {
      this.cancelPendingRequests("session_closed");
      this.activeTurnId = null;
      this.eventQueue.close();
    }
    return receipt;
  }

  // `force` is part of the contract. Codex closes the same way with or without it.
  async close(input: { reason: string; force?: boolean; retainUnsettledRemoteRunner?: boolean }): Promise<void> {
    this.#reconcileRetryAbort.abort();
    this.cancelPendingRequests("session_closed");
    this.eventQueue.close();
    forwardSessionConsumptionFailureCause(this, this.transport);
    // Untyped callers (for example generated scripts) may still omit the input.
    await this.transport.close(input?.reason, { retainUnsettledRemoteRunner: input?.retainUnsettledRemoteRunner === true });
  }

  async release(): Promise<DurableRecoveryIdentity | false> {
    this.assertProtocolIntegrity();
    return this.transport.release?.() ?? false;
  }

  async retireReleasedController(): Promise<{ source: DurableRecoveryIdentity; runner: { version: string; digest: string } } | null> {
    this.assertProtocolIntegrity();
    return this.transport.retireReleasedController?.() ?? null;
  }

  async detachControllerForRestart(): Promise<void> {
    this.#reconcileRetryAbort.abort();
    if (this.transport.detachControllerForRestart === undefined) return;
    await this.transport.detachControllerForRestart();
    // The next controller replays the runner journal. End this controller's
    // stream without its buffered suffix so the detached consumer unwinds
    // instead of waiting for provider events that will never arrive here.
    // Pending runtime requests stay open for the adopting controller.
    this.eventQueue.clear();
    this.eventQueue.close();
  }
}
