import { type CodexUsageBaseline, codexRunUsage } from "./codex-usage-baseline.js";
import type { ProviderRateLimitSnapshot } from "../provider-rate-limits.js";
import { workspaceRootsFor } from "../../tool-file-changes.js";
import type { CodexSubagentMetadata } from "../../provider-events.js";
import type {
  HarnessRuntimeRequest,
  HarnessSessionRecoveryOptions,
  HarnessThreadGoal,
  HarnessThreadLineageEntry,
  PersistedHarnessSemanticResult,
  PersistedHarnessSession,
  PersistedHarnessTurnTerminal,
} from "../../contracts/harness-driver.js";
import {
  HarnessCapabilityUnavailableError,
  HarnessReconciliationError,
  HarnessStaleTurnError,
  harnessRuntimeInputExpiredOutcome,
  harnessRuntimeRequestOutcome,
} from "../../contracts/harness-driver.js";
import type { CodexTaskEnvelope } from "../../contracts/codex.js";
import { NativeSessionProtocolIntegrityError } from "../../contracts/native-session-backend.js";
import {
  validatePrpStructuredRunResult,
  type PrpEvent,
  type PrpStructuredRunResult,
} from "../../protocol/replay-contract.js";
import type { CodexAppServerTransport } from "./app-server-transport.js";
import { redactCodexDiagnostic } from "./app-server-transport.js";
import { safeCodexRequestResponse as safeRequestResponse } from "./codex-thread-normalization.js";
import type {
  CodexAppServerDriverOptions,
  CodexCapabilities,
  CodexGoalAvailability,
  OpenedCodexThread,
  PendingRuntimeRequest,
} from "./codex-driver-types.js";
import { canonicalJson, record } from "./codex-driver-values.js";

class AsyncQueue<T> implements AsyncIterable<T> {
  #values: T[] = [];
  #waiters: Array<{
    resolve: (value: IteratorResult<T>) => void;
    reject: (error: Error) => void;
  }> = [];
  #closed = false;
  #failure: Error | null = null;

  push(value: T): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter === undefined) this.#values.push(value);
    else waiter.resolve({ value, done: false });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0))
      waiter.resolve({ value: undefined, done: true });
  }

  reopen(): void {
    if (this.#failure !== null) throw this.#failure;
    this.#closed = false;
  }

  fail(error: Error): void {
    this.#failure ??= error;
    this.#closed = true;
    // Integrity failure takes precedence over a buffered semantic/terminal
    // suffix, including one whose consumer has not started reading yet.
    this.#values = [];
    for (const waiter of this.#waiters.splice(0)) waiter.reject(this.#failure);
  }

  clear(): void {
    this.#values = [];
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        if (this.#failure !== null) throw this.#failure;
        const value = this.#values.shift();
        if (value !== undefined) return { value, done: false };
        if (this.#closed) return { value: undefined, done: true };
        return new Promise((resolve, reject) =>
          this.#waiters.push({ resolve, reject }),
        );
      },
    };
  }
}

const MAX_BOUNDARY_SNAPSHOTS = 8;

export abstract class CodexSessionState {
  readonly transport: CodexAppServerTransport;
  runId: string;
  readonly normalizedSessionId: string;
  readonly opened: OpenedCodexThread;
  readonly taskEnvelope: CodexTaskEnvelope;
  readonly conversationMode: "task" | "direct" | "prepared";
  readonly now: () => Date;
  readonly runnerInstanceId: string;
  readonly driverKind: string;
  readonly capabilities: CodexCapabilities;
  readonly goalCapability: NonNullable<
    CodexAppServerDriverOptions["goalCapability"]
  >;
  readonly goalAvailability: CodexGoalAvailability;
  readonly goalReasonCode: string | null;
  readonly goalReason: string | null;
  readonly skillInputs: NonNullable<CodexAppServerDriverOptions["skillInputs"]>;
  readonly reasoningEffort: string | undefined;
  readonly diagnosticEnvironment: NodeJS.ProcessEnv;
  readonly dynamicTools: readonly Readonly<Record<string, unknown>>[];
  readonly completionFeedback: CodexAppServerDriverOptions["completionFeedback"];
  readonly dynamicToolHandler: CodexAppServerDriverOptions["dynamicToolHandler"];
  readonly eventQueue = new AsyncQueue<PrpEvent>();
  sourceSequence: number;
  activeTurnId: string | null;
  usageSnapshot: Record<string, unknown> | null = null;
  codexUsageBaseline: CodexUsageBaseline | null = null;
  /** Latest provider-reported context occupancy, outside a compaction. */
  lastContextUsedTokens: number | null = null;
  /**
   * Context sizes around an in-progress provider compaction. Codex reports the
   * compacted size while its compaction item is still open, so the divider's
   * "before → after" is captured here rather than from neighbouring events.
   */
  compactionContext: { preTokens: number | null; postTokens: number | null } | null = null;
  /** Latest account rate-limit snapshot, merged across sparse updates. */
  rateLimits: ProviderRateLimitSnapshot | null = null;
  rateLimitNoticeSequence = 0;
  result: PrpStructuredRunResult | null = null;
  resultFingerprint: string | null = null;
  readonly normalizeReplayPayload?: HarnessSessionRecoveryOptions["normalizeReplayPayload"];
  resultCallId: string | null = null;
  resultTurnId: string | null = null;
  turnStartPending = false;
  pendingRunAttachment: { runId: string; settled: Promise<void> } | null = null;
  /**
   * Resolves once a pending turn/start settles, on the accepted path or on a
   * provider rejection. A terminal notification for that turn must wait on
   * this promise, so turn.accepted always precedes any terminal event for
   * the same turn even when the provider notifies the terminal turn before
   * the turn/start response arrives.
   */
  turnStartSettled: Promise<void> = Promise.resolve();
  recoveryReconciled: Promise<void> = Promise.resolve();
  protocolFailed = false;
  protocolFailureCode: string | null = null;
  protocolFailureMessage: string | null = null;
  protocolIntegrityFailure: NativeSessionProtocolIntegrityError | null = null;
  terminal = false;
  dispositionOnlyRecoveryAvailable = false;
  dispositionOnlyRecoveryConsumed = false;
  dispositionOnlyRecoveryTurnId: string | null = null;
  /**
   * A restart continuation borrows the one-shot disposition marker so a
   * crash during it can adopt the accepted turn. It is not the disposition
   * request: if it completes without a result, the allowance is returned.
   * In memory only; a checkpoint taken during the continuation keeps the
   * stricter consumed marker.
   */
  restartContinuationTurnId: string | null = null;
  awaitingProviderTurn = false;
  turnStarted = false;
  readonly terminalTurns = new Map<string, string>();
  /**
   * Turns already terminal in the checkpoint this session was restored from.
   * A replacement runner can re-deliver their committed history as live
   * notifications; those replays are not new provider activity.
   */
  readonly restoredTerminalTurns = new Set<string>();
  /**
   * Turns that an earlier session generation accepted: every turn this
   * session restored from its checkpoint. With the turns settled in this
   * generation they form the history set (see isHistoryTurn).
   */
  readonly priorGenerationTurns = new Set<string>();
  /**
   * A turn the runner accepted for an earlier generation that the restore did not find live.
   * Its replayed start and items are history; only a restart-loss terminal confirms it lost.
   * Any other outcome it reports (a terminal or a result) fails closed rather than being dropped.
   */
  readonly unconfirmedLostTurns = new Set<string>();
  readonly workspaceChangesByTurn = new Map<string, Record<string, unknown>>();
  readonly emittedFileReferences = new Set<string>();
  #workspaceRoots: string[] | null = null;
  /** Working directory and its realpath, for making provider file paths relative. */
  get workspaceRoots(): string[] {
    this.#workspaceRoots ??= workspaceRootsFor(this.opened.context.workingDirectory);
    return this.#workspaceRoots;
  }
  readonly itemChannels = new Map<
    string,
    "progress" | "final" | "summary" | "detail" | "unknown"
  >();
  readonly pendingRuntimeRequestMap = new Map<string, PendingRuntimeRequest>();
  notificationIdentityDiagnostics = 0;
  readonly lineageByThread = new Map<string, HarnessThreadLineageEntry>();
  readonly descendantThreadIds = new Set<string>();
  readonly descendantOwnerTurnByThread = new Map<string, string>();
  readonly descendantOwnerTurnByChildTurn = new Map<string, string>();
  readonly restoredUnownedDescendants = new Set<string>();
  readonly codexSubagents = new Map<string, CodexSubagentMetadata>();
  currentGoal: HarnessThreadGoal | null = null;
  interruptQueued = false;
  steerSequence = 0;
  readonly acknowledgedSteeringCorrelations = new Map<string, string>();
  interruptSequence = 0;

  constructor(input: {
    transport: CodexAppServerTransport;
    runId: string;
    normalizedSessionId: string;
    opened: OpenedCodexThread;
    taskEnvelope: CodexTaskEnvelope;
    conversationMode: "task" | "direct" | "prepared";
    resumed: boolean;
    activeTurnId?: string | null;
    semanticResult?: PersistedHarnessSemanticResult | null;
    normalizeReplayPayload?: HarnessSessionRecoveryOptions["normalizeReplayPayload"];
    terminalTurns?: PersistedHarnessTurnTerminal[];
    codexUsageBaseline?: CodexUsageBaseline;
    dispositionOnlyRecoveryConsumed?: boolean;
    dispositionOnlyRecoveryTurnId?: string | null;
    awaitingProviderTurn?: boolean;
    /** A recovered turn whose turn.accepted the previous controller never emitted. */
    adoptedAcceptedTurnId?: string | null;
    /** A turn the runner accepted for an earlier generation that the restore lost. */
    lostAcceptedTurnId?: string | null;
    stalePendingRuntimeRequests?: HarnessRuntimeRequest[];
    lineage?: HarnessThreadLineageEntry[];
    descendantOwnerTurns?: Record<string, string>;
    goal?: HarnessThreadGoal | null;
    sourceSequence: number;
    now: () => Date;
    runnerInstanceId: string;
    driverKind: string;
    capabilities: CodexCapabilities;
    goalCapability: NonNullable<CodexAppServerDriverOptions["goalCapability"]>;
    goalAvailability: CodexGoalAvailability;
    goalReasonCode: string | null;
    goalReason: string | null;
    skillInputs?: CodexAppServerDriverOptions["skillInputs"];
    reasoningEffort?: string;
    diagnosticEnvironment?: NodeJS.ProcessEnv;
    dynamicTools: readonly Readonly<Record<string, unknown>>[];
    completionFeedback?: CodexAppServerDriverOptions["completionFeedback"];
    dynamicToolHandler?: CodexAppServerDriverOptions["dynamicToolHandler"];
  }) {
    this.codexUsageBaseline = input.codexUsageBaseline ?? null;
    if (this.codexUsageBaseline) this.usageSnapshot = codexRunUsage(this.codexUsageBaseline);
    this.transport = input.transport;
    this.runId = input.runId;
    this.sourceSequence = 0;
    this.normalizedSessionId = input.normalizedSessionId;
    this.opened = input.opened;
    this.taskEnvelope = input.taskEnvelope;
    this.conversationMode = input.conversationMode;
    this.activeTurnId = input.activeTurnId ?? null;
    this.sourceSequence = input.sourceSequence;
    this.now = input.now;
    this.runnerInstanceId = input.runnerInstanceId;
    this.driverKind = input.driverKind;
    this.capabilities = input.capabilities;
    this.goalCapability = input.goalCapability;
    this.goalAvailability = input.goalAvailability;
    this.goalReasonCode = input.goalReasonCode;
    this.goalReason = input.goalReason;
    this.skillInputs = structuredClone(input.skillInputs ?? []);
    this.reasoningEffort = input.reasoningEffort;
    this.diagnosticEnvironment = input.diagnosticEnvironment ?? {};
    this.dynamicTools = input.dynamicTools;
    this.dynamicToolHandler = input.dynamicToolHandler;
    this.completionFeedback = input.completionFeedback;
    this.currentGoal = input.goal === undefined ? null : structuredClone(input.goal);
    for (const entry of input.lineage ?? [input.opened.lineage]) {
      this.lineageByThread.set(entry.threadId, structuredClone(entry));
    }
    if (!this.lineageByThread.has(input.opened.lineage.threadId)) {
      this.lineageByThread.set(
        input.opened.lineage.threadId,
        structuredClone(input.opened.lineage),
      );
    }
    this.normalizeReplayPayload = input.normalizeReplayPayload;
    if (input.semanticResult) {
      const validation = validatePrpStructuredRunResult(
        input.semanticResult.result,
      );
      if (
        !validation.ok ||
        canonicalJson(validation.result) !== input.semanticResult.fingerprint
      ) {
        throw new HarnessReconciliationError(
          "persisted semantic result fingerprint is invalid",
        );
      }
      this.result = structuredClone(validation.result);
      this.resultFingerprint = input.semanticResult.fingerprint;
      this.resultCallId = input.semanticResult.callId ?? null;
      this.resultTurnId = input.semanticResult.turnId;
    }
    for (const terminal of input.terminalTurns ?? []) {
      if (
        !terminal.turnId ||
        !terminal.fingerprint ||
        this.terminalTurns.has(terminal.turnId)
      ) {
        throw new HarnessReconciliationError(
          "persisted terminal turn fingerprints are invalid",
        );
      }
      this.terminalTurns.set(terminal.turnId, terminal.fingerprint);
      this.restoredTerminalTurns.add(terminal.turnId);
    }
    if (this.activeTurnId && this.terminalTurns.has(this.activeTurnId)) {
      this.activeTurnId = null;
    }
    if (input.descendantOwnerTurns) {
      for (const [childId, ownerTurnId] of Object.entries(input.descendantOwnerTurns)) {
        if (
          childId.length === 0 ||
          childId.length > 240 ||
          childId === input.opened.threadId ||
          typeof ownerTurnId !== "string" ||
          ownerTurnId.length === 0 ||
          ownerTurnId.length > 240 ||
          this.descendantOwnerTurnByThread.size >= 4_096
        ) {
          continue;
        }
        this.descendantThreadIds.add(childId);
        this.descendantOwnerTurnByThread.set(childId, ownerTurnId);
      }
    }
    if (input.resumed) {
      for (const threadId of this.lineageByThread.keys()) {
        if (threadId === input.opened.threadId || this.descendantOwnerTurnByThread.has(threadId)) {
          continue;
        }
        if (this.activeTurnId !== null && this.terminalTurns.size === 0) {
          this.descendantOwnerTurnByThread.set(threadId, this.activeTurnId);
        } else {
          this.restoredUnownedDescendants.add(threadId);
        }
      }
    }
    this.awaitingProviderTurn = input.awaitingProviderTurn === true && this.activeTurnId === null
      && this.result === null && this.terminalTurns.size > 0;
    const dispositionOnlyRecoveryPreviouslyConsumed =
      input.dispositionOnlyRecoveryConsumed ?? false;
    const dispositionOnlyRecoveryTurnId =
      input.dispositionOnlyRecoveryTurnId ?? null;
    const settledSemanticResult =
      this.conversationMode === "task"
      && this.result !== null
      && this.resultTurnId !== null
      && this.terminalTurns.has(this.resultTurnId);
    const consumedResultlessRecovery =
      input.resumed
      && this.conversationMode === "task"
      && this.result === null
      && this.activeTurnId === null
      && dispositionOnlyRecoveryPreviouslyConsumed;
    // Once the one-shot disposition allowance was consumed, only affirmative
    // provider history can release it or recover its active turn. Missing or
    // malformed history is ambiguous, so a reconstructed session with no
    // active turn must remain closed to further provider submissions. A bound
    // terminal fingerprint is stronger completion evidence, but it is not
    // required to preserve ownership across an ambiguous crash boundary.
    this.terminal = settledSemanticResult || consumedResultlessRecovery;
    this.dispositionOnlyRecoveryAvailable =
      input.resumed &&
      this.conversationMode === "task" &&
      this.terminalTurns.size > 0 &&
      this.result === null &&
      !dispositionOnlyRecoveryPreviouslyConsumed;
    // Recovery itself does not consume the allowance. A checkpoint can occur
    // before startTurn, and consuming it here would strand the run if the
    // process crashed at that boundary. startTurn consumes it in memory; a
    // later recovery adopts provider evidence for an accepted, uncheckpointed
    // turn before deciding whether another submission is safe.
    this.dispositionOnlyRecoveryConsumed =
      dispositionOnlyRecoveryPreviouslyConsumed;
    this.dispositionOnlyRecoveryTurnId = dispositionOnlyRecoveryTurnId;
    for (const turnId of this.terminalTurns.keys()) this.priorGenerationTurns.add(turnId);
    // The checkpoint's active turn (or one the previous controller's runner
    // accepted) also belongs to an earlier generation. isHistoryTurn keeps it
    // live while it stays active; once reconcile settles it, its late reports
    // are history too.
    if (input.lostAcceptedTurnId && input.lostAcceptedTurnId !== this.activeTurnId
      && !this.terminalTurns.has(input.lostAcceptedTurnId))
      this.unconfirmedLostTurns.add(input.lostAcceptedTurnId);
    for (const turnId of [input.activeTurnId, input.adoptedAcceptedTurnId])
      if (turnId) this.priorGenerationTurns.add(turnId);
    if (dispositionOnlyRecoveryTurnId && dispositionOnlyRecoveryTurnId !== this.activeTurnId)
      this.priorGenerationTurns.add(dispositionOnlyRecoveryTurnId);
  }

  requireActiveTurn(turnId: string, operation: string): void {
    if (this.activeTurnId !== turnId) {
      this.emit("harness.diagnostic", {
        code: "stale_turn_rejected",
        operation,
        turnId,
        activeTurnId: this.activeTurnId,
        message: `Rejected ${operation} for a stale turn identity.`,
      });
      throw new HarnessStaleTurnError(turnId);
    }
  }

  cancelPendingRequests(reason: string): void {
    for (const pending of this.pendingRuntimeRequestMap.values()) {
      this.emit(
        pending.request.input === undefined ? "runtime_request.cancelled" : "runtime_request.expired",
        pending.request.input === undefined
          ? harnessRuntimeRequestOutcome(pending.request, { reason })
          : harnessRuntimeInputExpiredOutcome(pending.request, "provider_process_lost"),
        { turnId: pending.request.turnId, itemId: pending.request.itemId },
      );
      pending.settle(safeRequestResponse(pending.request.method, "cancel"));
    }
    this.pendingRuntimeRequestMap.clear();
  }

  expirePendingInputRequestsAfterProviderLoss(): void {
    for (const [requestId, pending] of this.pendingRuntimeRequestMap) {
      if (pending.request.input === undefined) continue;
      this.emit(
        "runtime_request.expired",
        harnessRuntimeInputExpiredOutcome(pending.request, "provider_process_lost"),
        { turnId: pending.request.turnId, itemId: pending.request.itemId },
      );
      pending.settle(safeRequestResponse(pending.request.method, "cancel"));
      this.pendingRuntimeRequestMap.delete(requestId);
    }
  }

  /**
   * True for a notification that only replays a turn restored as terminal.
   * The caller drops it without emitting turn or item events; its terminal
   * fingerprint was already committed, and turn/completed still checks it.
   */
  isRestoredTerminalReplay(turnId: string): boolean {
    return this.restoredTerminalTurns.has(turnId) && this.isHistoryTurn(turnId);
  }

  /**
   * The one stale-event rule (durable-ownership plan, section G). A provider
   * event that names a turn which is not the active turn, and which an earlier
   * session generation accepted (restored from the checkpoint, or reported
   * lost on restore) or this generation already settled, is history: it is
   * recorded and never fails the current turn. A turn this session never saw
   * is not history and still fails closed.
   */
  isHistoryTurn(turnId: string): boolean {
    return turnId.length > 0
      && !this.protocolFailed
      && turnId !== this.activeTurnId
      && (this.priorGenerationTurns.has(turnId) || this.restoredTerminalTurns.has(turnId)
        || this.terminalTurns.has(turnId) || this.unconfirmedLostTurns.has(turnId));
  }

  /** Every turn the history rule covers, for classifiers that take a set. */
  historyTurnIds(): Set<string> {
    return new Set([...this.priorGenerationTurns, ...this.restoredTerminalTurns, ...this.terminalTurns.keys()]);
  }

  recordHistoryEvent(kind: string, turnId: string): void {
    if (this.notificationIdentityDiagnostics >= 32) return;
    this.notificationIdentityDiagnostics += 1;
    this.emit("harness.diagnostic", {
      code: "provider_notification_identity",
      classification: "stale_generation_event",
      kind: kind.slice(0, 128),
      expectedTurnId: this.activeTurnId,
      receivedTurnId: turnId.slice(0, 256),
    });
  }

  notificationNamesActiveTurn(turnId: string, kind: string): boolean {
    if (this.isHistoryTurn(turnId)) {
      this.recordHistoryEvent(kind, turnId);
      return false;
    }
    if (
      this.protocolFailed ||
      this.terminal ||
      turnId.length === 0 ||
      this.activeTurnId === null ||
      turnId !== this.activeTurnId
    ) {
      this.failProtocol(
        "turn_binding_mismatch",
        `Provider ${kind} did not name the active turn.`,
      );
      return false;
    }
    return true;
  }

  requireCapability(operation: keyof CodexCapabilities): void {
    if (!this.capabilities[operation])
      throw this.unsupported(operation, "capability not advertised");
  }

  unsupported(
    operation: string,
    detail: unknown,
  ): HarnessCapabilityUnavailableError {
    this.rethrowProtocolIntegrity(detail);
    const error = new HarnessCapabilityUnavailableError(
      operation,
      redactCodexDiagnostic(String(detail)),
    );
    this.diagnoseUnsupported(operation, error.message);
    return error;
  }

  diagnoseUnsupported(
    operation: string,
    detail = "operation is not available",
  ): void {
    this.emit("harness.diagnostic", {
      code: "unsupported_operation",
      operation,
      message: redactCodexDiagnostic(detail),
    });
  }

  assertProtocolIntegrity(): void {
    if (this.protocolIntegrityFailure !== null)
      throw this.protocolIntegrityFailure;
  }

  rethrowProtocolIntegrity(error: unknown): void {
    if (!(error instanceof NativeSessionProtocolIntegrityError)) return;
    this.failProtocolIntegrity(error);
    this.assertProtocolIntegrity();
  }

  failProtocolIntegrity(error: NativeSessionProtocolIntegrityError): void {
    this.protocolIntegrityFailure ??= error;
    this.protocolFailed = true;
    this.protocolFailureCode = this.protocolIntegrityFailure.code;
    this.protocolFailureMessage = this.protocolIntegrityFailure.message;
    this.terminal = true;
    this.result = null;
    this.resultFingerprint = null;
    this.resultCallId = null;
    this.resultTurnId = null;
    // Fail the stream before settling pending local RPCs: a synthetic input
    // expiration or terminal event must not turn corruption into a safe wait.
    this.eventQueue.fail(this.protocolIntegrityFailure);
    this.cancelPendingRequests("protocol_integrity_failed");
    // The owning runtime still performs and awaits exact transport cleanup.
  }

  failProtocol(code: string, message: string): void {
    if (this.protocolFailed) return;
    this.protocolFailed = true;
    this.protocolFailureCode = code;
    this.protocolFailureMessage = redactCodexDiagnostic(message);
    this.cancelPendingRequests("protocol_failed");
    this.emit("session.failed", {
      code,
      message: redactCodexDiagnostic(message),
      recoverable: false,
    });
    if (!this.terminal && this.activeTurnId !== null) {
      const turnId = this.activeTurnId;
      this.emit(
        "turn.failed",
        { status: "failed", error: { code, message: this.protocolFailureMessage, recoverable: false } },
        { turnId },
      );
      this.terminalTurns.set(turnId, canonicalJson({ protocolFailure: code }));
      this.activeTurnId = null;
    }
    this.terminal = true;
    this.eventQueue.close();
    // Notification failure can initiate cleanup before the owning runtime joins
    // it. Observe this background rejection immediately so a deleted remote
    // sandbox cannot crash the controller. The transport retains its original
    // close promise: the owner's awaited session.close still receives any
    // cleanup failure and must not treat it as confirmed termination.
    void this.transport.close(`protocol_failure:${code}`).catch(() => undefined);
  }

  emit(
    eventType: PrpEvent["eventType"],
    payload: Record<string, unknown>,
    refs: { turnId?: string; itemId?: string } = {},
  ): void {
    const sourceSeq = ++this.sourceSequence;
    this.eventQueue.push({
      schema: "paperclip.prp.event.v1",
      sourceEventId: `${this.runnerInstanceId}:${this.runId}:${sourceSeq}`,
      sourceSeq,
      sourceInstanceId: this.runnerInstanceId,
      sourceKind: "runner",
      runId: this.runId,
      normalizedSessionId: this.normalizedSessionId,
      ...(refs.turnId ? { turnId: refs.turnId } : {}),
      ...(refs.itemId ? { itemId: refs.itemId } : {}),
      eventType,
      schemaVersion: 1,
      priority: eventType === "run.result.proposed" || eventType === "auth.credentials.updated" ? 0 : 1,
      emittedAt: this.now().toISOString(),
      payload,
    });
  }

  protected abstract persistedSnapshot(): PersistedHarnessSession;

  readonly #boundarySnapshots = new Map<number, PersistedHarnessSession>();

  captureBoundary(sourceSeq: number): void {
    this.#boundarySnapshots.set(sourceSeq, structuredClone({ ...this.persistedSnapshot(), lastSourceSequence: sourceSeq }));
    for (const seq of this.#boundarySnapshots.keys()) {
      if (this.#boundarySnapshots.size <= MAX_BOUNDARY_SNAPSHOTS) break;
      this.#boundarySnapshots.delete(seq);
    }
  }

  boundarySnapshot(sourceSeq: number): PersistedHarnessSession | null {
    this.assertProtocolIntegrity();
    const snapshot = this.#boundarySnapshots.get(sourceSeq);
    for (const seq of [...this.#boundarySnapshots.keys()]) if (seq <= sourceSeq) this.#boundarySnapshots.delete(seq);
    return snapshot === undefined ? null : structuredClone(snapshot);
  }

  emitGoalCapabilities(): void {
    this.emitV2("session.capabilities.updated", {
      sessionGoals:
        this.goalAvailability === "available" && this.capabilities.goals
          ? {
              availability: "available",
              actions: [...this.goalCapability.actions],
              autonomousUpdates: this.goalCapability.autonomousUpdates,
              persistentAcrossResume:
                this.goalCapability.persistentAcrossResume,
              maxObjectiveChars: this.goalCapability.maxObjectiveChars,
              tokenBudgetControl: this.goalCapability.tokenBudgetControl,
              usageReporting: this.goalCapability.usageReporting,
            }
          : {
              availability: this.goalAvailability,
              actions: [],
              autonomousUpdates: false,
              persistentAcrossResume: false,
              maxObjectiveChars: 4_000,
              tokenBudgetControl: false,
              usageReporting: false,
              reasonCode:
                this.goalReasonCode ?? "codex_goal_api_unavailable",
              reason:
                this.goalReason
                ?? "This Codex app-server does not expose thread goals.",
            },
    });
  }

  emitGoalEvent(
    eventType:
      | "session.goal.snapshot"
      | "session.goal.updated"
      | "session.goal.cleared",
    goal: HarnessThreadGoal | null,
    extra: Record<string, unknown> = {},
  ): void {
    this.emitV2(eventType, {
      goal:
        goal === null
          ? null
          : normalizedGoalSnapshot(goal, this.activeTurnId !== null),
      ...extra,
    });
  }

  private emitV2(
    eventType:
      | "session.capabilities.updated"
      | "session.goal.snapshot"
      | "session.goal.updated"
      | "session.goal.cleared",
    payload: Record<string, unknown>,
  ): void {
    const sourceSeq = ++this.sourceSequence;
    this.eventQueue.push({
      schema: "paperclip.prp.event.v2",
      sourceEventId: `${this.runnerInstanceId}:${this.runId}:${sourceSeq}`,
      sourceSeq,
      sourceInstanceId: this.runnerInstanceId,
      sourceKind: "runner",
      runId: this.runId,
      normalizedSessionId: this.normalizedSessionId,
      ...(this.activeTurnId ? { turnId: this.activeTurnId } : {}),
      eventType,
      schemaVersion: 2,
      priority: 0,
      emittedAt: this.now().toISOString(),
      payload,
    } as PrpEvent);
  }
}

function normalizedGoalSnapshot(
  goal: HarnessThreadGoal,
  workingNow: boolean,
): Record<string, unknown> {
  const isoTimestamp = (value: number): string | null => {
    if (!Number.isFinite(value) || value <= 0) return null;
    const milliseconds = value < 10_000_000_000 ? value * 1_000 : value;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };
  const status =
    goal.status === "usageLimited"
      ? "usage_limited"
      : goal.status === "budgetLimited"
        ? "budget_limited"
        : goal.status;
  return {
    objective: goal.objective,
    status,
    tokenBudget: goal.tokenBudget,
    tokensUsed: goal.tokensUsed,
    elapsedSeconds: goal.timeUsedSeconds,
    iterations: 0,
    lastReason: null,
    createdAt: isoTimestamp(goal.createdAt),
    updatedAt: isoTimestamp(goal.updatedAt),
    completedAt: goal.status === "complete" ? isoTimestamp(goal.updatedAt) : null,
    workingNow,
  };
}

export type CodexSessionStateInput = ConstructorParameters<typeof CodexSessionState>[0];

export function initializeCodexSessionEvents(
  state: CodexSessionState,
  input: CodexSessionStateInput,
): void {
    state.emit(input.resumed ? "session.resumed" : "session.started", {
      driverSessionId: input.opened.threadId,
      providerSessionId: input.opened.providerSessionId,
      context: input.opened.context,
    });
    state.emitGoalCapabilities();
    state.emitGoalEvent("session.goal.snapshot", state.currentGoal, {
      workingNow: state.activeTurnId !== null,
    });
    // Recovery adopted a turn the runner accepted for the previous controller,
    // which died before emitting turn.accepted. Emit it before any of that
    // turn's notifications so its later terminal keeps the normal order.
    if (input.adoptedAcceptedTurnId && input.adoptedAcceptedTurnId === state.activeTurnId) {
      state.emit("turn.accepted", { turnId: input.adoptedAcceptedTurnId }, { turnId: input.adoptedAcceptedTurnId });
    }
    for (const stale of input.stalePendingRuntimeRequests ?? []) {
      state.emit(
        "runtime_request.cancelled",
        harnessRuntimeRequestOutcome(stale, { reason: "transport_recovered" }),
        { turnId: stale.turnId, itemId: stale.itemId },
      );
    }
    state.emit(
      "item.completed",
      {
        kind: "thread_lineage",
        text: `Root thread ${input.opened.threadId}`,
        lineage: input.opened.lineage,
      },
      { itemId: `thread:${input.opened.threadId}` },
    );
    state.emit(
      "item.completed",
      {
        kind: "model",
        text: `${input.opened.context.model} (${input.opened.context.modelProvider})`,
        model: {
          name: input.opened.context.model,
          provider: input.opened.context.modelProvider,
          codexVersion: input.opened.context.codexVersion,
        },
      },
      { itemId: `${input.opened.threadId}:model` },
    );
}
