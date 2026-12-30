import {
  withRecoveryCause,
  type HarnessDriver,
  type HarnessSession,
  type HarnessSessionRecoveryOptions,
  type PersistedHarnessSession,
} from "../contracts/harness-driver.js";
import type { DurableRecoveryIdentity } from "../contracts/durable-recovery.js";
import type {
  NativeSession,
  NativeSessionBackend,
  NativeSessionBackendDescriptor,
  NativeSessionRecoveryOptions,
  NativeSessionRecoveryResult,
  NativeSessionSnapshotOptions,
  OpenNativeSessionInput,
  PersistedNativeSession,
} from "../contracts/native-session-backend.js";
import {
  NATIVE_RESTART_INTERRUPTION_CODE,
  NativeSessionProtocolIntegrityError,
} from "../contracts/native-session-backend.js";
import { forwardSessionConsumptionFailureCause } from "../native-session-consumption-cause.js";
import type { NativeRunRuntimeGrant } from "../contracts/runtime-context.js";
import type {
  PrpEvent,
  PrpTerminalState,
} from "../protocol/replay-contract.js";

const MAX_RECOVERY_TERMINAL_TURNS = 4_096;
const MAX_RECOVERY_TERMINAL_BYTES = 8 * 1024 * 1024;
const MAX_RECOVERY_TERMINAL_FINGERPRINT_BYTES = 256 * 1024;
const MAX_RECOVERY_SEMANTIC_RESULT_BYTES = 8 * 1024 * 1024;
const MAX_RECOVERY_SEMANTIC_RESULT_NODES = 65_536;
const MAX_RECOVERY_SEMANTIC_RESULT_DEPTH = 128;

/**
 * Package-owned adapter from the concrete harness driver contract to the
 * normalized session boundary consumed by Paperclip. Provider mechanics stay
 * behind HarnessDriver; the control plane sees only PRP events and results.
 */
export class HarnessDriverBackend implements NativeSessionBackend {
  readonly #driver: HarnessDriver;

  constructor(driver: HarnessDriver, readonly preparedTaskConstraints?: readonly string[], private readonly terminalDrainTimeoutMs?: number) {
    this.#driver = driver;
  }

  async descriptor(): Promise<NativeSessionBackendDescriptor> {
    const descriptor = await this.#driver.descriptor();
    return {
      kind: "runner",
      name: descriptor.kind,
      version: descriptor.version,
      capabilities: structuredClone(descriptor.capabilities),
      runtimeContextCapabilities:
        descriptor.runtimeContextCapabilities === undefined
          ? undefined
          : structuredClone(descriptor.runtimeContextCapabilities),
    };
  }

  async openSession(input: OpenNativeSessionInput): Promise<NativeSession> {
    const session = await this.#driver.openSession({
      runId: input.identity.runId,
      normalizedSessionId: input.identity.sessionId,
      workingDirectory: input.workingDirectory ?? process.cwd(),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    try {
      assertProviderSessionIdentity(
        session,
        (await this.#driver.descriptor()).kind,
        "session.open",
      );
    } catch (error) {
      await session
        .close({
          reason: "provider session bootstrap returned an incomplete identity",
          force: true,
        })
        .catch(() => undefined);
      throw error;
    }
    return new HarnessNativeSession(input, session, undefined, (await this.#driver.descriptor()).capabilities.steering, this.terminalDrainTimeoutMs);
  }

  async recoverSession(
    snapshot: PersistedNativeSession,
    options: NativeSessionRecoveryOptions,
  ): Promise<NativeSessionRecoveryResult> {
    if (this.#driver.recoverSession === undefined) {
      return { recovered: false, reason: "driver does not support recovery" };
    }
    const prevalidationFailure = recoveryPrevalidationFailure(snapshot);
    if (prevalidationFailure !== null) {
      return { recovered: false, reason: prevalidationFailure };
    }
    const recoveredSemanticTurn = completedSemanticTurn(snapshot);
    const semanticTurnId =
      recoveredSemanticTurn?.turnId ??
      snapshot.activeTurnId ??
      snapshot.terminalTurns?.at(-1)?.turnId ??
      null;
    const recoveredTerminal =
      recoveredSemanticTurn && snapshot.semanticResult
        ? {
            schema: "paperclip.prp.terminal.v1" as const,
            turnTerminalState: "completed" as const,
            runTerminalState: "succeeded" as const,
            reportedWorkDisposition:
              snapshot.semanticResult.reportedWorkDisposition,
          }
        : (snapshot.terminal ?? null);
    // `null` is a durable "no active turn" checkpoint. Only an omitted legacy
    // field may use the compatibility fallback; nullish coalescing here would
    // otherwise turn a settled semantic or terminal turn back into an active
    // one on every subsequent recovery.
    const activeTurnId =
      snapshot.activeTurnId === undefined
        ? (recoveredSemanticTurn?.turnId ??
          snapshot.terminalTurns?.at(-1)?.turnId ??
          null)
        : snapshot.activeTurnId;
    const persisted: PersistedHarnessSession = {
      driverKind: snapshot.driverKind ?? snapshot.backendKind,
      driverSessionId: snapshot.sessionId,
      providerSessionId: snapshot.providerSessionId,
      ...(snapshot.providerIdentity === undefined
        ? {}
        : { providerIdentity: structuredClone(snapshot.providerIdentity) }),
      ...(snapshot.workingDirectory === undefined
        ? {}
        : { workingDirectory: snapshot.workingDirectory }),
      ...(snapshot.harnessStateDirectory === undefined
        ? {}
        : { harnessStateDirectory: snapshot.harnessStateDirectory }),
      ...(snapshot.codexUsageBaseline === undefined
        ? {}
        : { codexUsageBaseline: structuredClone(snapshot.codexUsageBaseline) }),
      ...(snapshot.providerRecoveryPolicy === undefined
        ? {}
        : { providerRecoveryPolicy: snapshot.providerRecoveryPolicy }),
      runId: snapshot.identity.runId,
      normalizedSessionId: snapshot.identity.sessionId,
      activeTurnId,
      lastSourceSequence: parseCursor(snapshot.cursor),
      ...(snapshot.semanticResult === undefined ||
      snapshot.semanticResult === null
        ? {}
        : {
            semanticResult: {
              result: snapshot.semanticResult,
              fingerprint: canonicalJson(snapshot.semanticResult),
              turnId: semanticTurnId ?? "recovered",
            },
          }),
      terminalTurns: snapshot.terminalTurns ?? [],
      dispositionOnlyRecoveryConsumed:
        snapshot.dispositionOnlyRecoveryConsumed ?? false,
      dispositionOnlyRecoveryTurnId:
        snapshot.dispositionOnlyRecoveryTurnId ?? null,
      pendingRuntimeRequests: snapshot.pendingRuntimeRequests ?? [],
      goal: snapshot.goal ?? null,
      lineage: snapshot.lineage ?? [],
      ...(snapshot.awaitingProviderTurn === true ? { awaitingProviderTurn: true } : {}),
    };
    const recoveryOptions: HarnessSessionRecoveryOptions = {
      signal: options.signal,
      normalizeReplayPayload: options.normalizeReplayPayload,
    };
    const recovered = await this.#driver.recoverSession(
      persisted,
      recoveryOptions,
    );
    if (!recovered.recovered || recovered.session === undefined) {
      return withRecoveryCause({
        recovered: false,
        reason: recovered.reason,
        ...(recovered.failureClass ? { failureClass: recovered.failureClass } : {}),
        ...(recovered.resumeStateUnavailable ? { resumeStateUnavailable: true as const } : {}),
        ...(recovered.runnerExitConfirmed ? { runnerExitConfirmed: true as const } : {}),
      }, recovered.cause);
    }
    try {
      assertProviderSessionIdentity(
        recovered.session,
        (await this.#driver.descriptor()).kind,
        "session.recover",
      );
    } catch (error) {
      await recovered.session
        .close({
          reason: "provider session recovery returned an incomplete identity",
          force: true,
        })
        .catch(() => undefined);
      throw error;
    }
    return {
      recovered: true,
      session: new HarnessNativeSession(
        { identity: snapshot.identity },
        recovered.session,
        recoveredTerminal,
        (await this.#driver.descriptor()).capabilities.steering,
        this.terminalDrainTimeoutMs,
        options.normalizeReplayPayload,
      ),
    };
  }
}

function completedSemanticTurn(
  snapshot: PersistedNativeSession,
): { turnId: string; fingerprint: string } | null {
  if (
    snapshot.semanticResult === undefined ||
    snapshot.semanticResult === null
  ) {
    return null;
  }
  const semanticFingerprint = canonicalJson(snapshot.semanticResult);
  const terminalTurns = snapshot.terminalTurns ?? [];
  for (let index = terminalTurns.length - 1; index >= 0; index -= 1) {
    const terminal = terminalTurns[index]!;
    if (snapshot.activeSemanticTurnId && snapshot.activeSemanticTurnId === snapshot.activeTurnId && terminal.turnId !== snapshot.activeTurnId) continue;
    try {
      const value: unknown = JSON.parse(terminal.fingerprint);
      const record = plainRecord(value);
      if (
        record?.status === "completed" &&
        record.semanticResult === semanticFingerprint
      ) {
        return terminal;
      }
    } catch {
      // Non-canonical or legacy terminal fingerprints cannot prove completion.
    }
  }
  return null;
}

function recoveryPrevalidationFailure(
  snapshot: PersistedNativeSession,
): string | null {
  if (
    snapshot.terminalTurns !== undefined &&
    !Array.isArray(snapshot.terminalTurns)
  ) {
    return "persisted harness terminal history is invalid";
  }
  const terminalTurns = snapshot.terminalTurns ?? [];
  if (terminalTurns.length > MAX_RECOVERY_TERMINAL_TURNS) {
    return "persisted harness terminal history exceeds its recovery limit";
  }
  let terminalBytes = 0;
  for (const terminal of terminalTurns) {
    if (
      typeof terminal?.turnId !== "string" ||
      typeof terminal.fingerprint !== "string"
    ) {
      return "persisted harness terminal history is invalid";
    }
    if (
      terminal.turnId.length > MAX_RECOVERY_TERMINAL_BYTES ||
      terminal.fingerprint.length > MAX_RECOVERY_TERMINAL_FINGERPRINT_BYTES
    ) {
      return "persisted harness terminal history exceeds its recovery limit";
    }
    const fingerprintBytes = Buffer.byteLength(terminal.fingerprint);
    terminalBytes += Buffer.byteLength(terminal.turnId) + fingerprintBytes;
    if (
      fingerprintBytes > MAX_RECOVERY_TERMINAL_FINGERPRINT_BYTES ||
      terminalBytes > MAX_RECOVERY_TERMINAL_BYTES
    ) {
      return "persisted harness terminal history exceeds its recovery limit";
    }
  }
  if (
    snapshot.semanticResult !== undefined &&
    snapshot.semanticResult !== null &&
    !isBoundedPersistedJson(
      snapshot.semanticResult,
      MAX_RECOVERY_SEMANTIC_RESULT_BYTES,
    )
  ) {
    return "persisted harness semantic result exceeds its recovery limit";
  }
  return null;
}

/** Measure persisted JSON without first serializing or cloning the payload. */
function isBoundedPersistedJson(value: unknown, maxBytes: number): boolean {
  let bytes = 0;
  let nodes = 0;
  const ancestors = new WeakSet<object>();
  const add = (amount: number): boolean => {
    bytes += amount;
    return bytes <= maxBytes;
  };
  const visit = (candidate: unknown, depth: number): boolean => {
    nodes += 1;
    if (
      nodes > MAX_RECOVERY_SEMANTIC_RESULT_NODES ||
      depth > MAX_RECOVERY_SEMANTIC_RESULT_DEPTH
    ) {
      return false;
    }
    if (candidate === null) return add(4);
    switch (typeof candidate) {
      case "string":
        return candidate.length + 2 <= maxBytes - bytes
          ? add(jsonStringBytes(candidate, maxBytes - bytes))
          : false;
      case "boolean":
        return add(candidate ? 4 : 5);
      case "number":
        return Number.isFinite(candidate)
          ? add(String(candidate).length)
          : false;
      case "object":
        break;
      default:
        return false;
    }
    if (ancestors.has(candidate)) return false;
    ancestors.add(candidate);
    try {
      if (Array.isArray(candidate)) {
        if (!add(2)) return false;
        for (let index = 0; index < candidate.length; index += 1) {
          if (index > 0 && !add(1)) return false;
          if (!visit(candidate[index], depth + 1)) return false;
        }
        return true;
      }
      const prototype = Object.getPrototypeOf(candidate);
      if (prototype !== Object.prototype && prototype !== null) return false;
      if (!add(2)) return false;
      let propertyCount = 0;
      for (const key in candidate as Record<string, unknown>) {
        if (!Object.prototype.hasOwnProperty.call(candidate, key)) continue;
        if (propertyCount > 0 && !add(1)) return false;
        propertyCount += 1;
        if (
          key.length + 3 > maxBytes - bytes ||
          !add(jsonStringBytes(key, maxBytes - bytes) + 1) ||
          !visit((candidate as Record<string, unknown>)[key], depth + 1)
        ) {
          return false;
        }
      }
      return true;
    } finally {
      ancestors.delete(candidate);
    }
  };
  try {
    return visit(value, 0);
  } catch {
    return false;
  }
}

function jsonStringBytes(value: string, maxBytes: number): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code <= 0x1f) {
      bytes += [0x08, 0x09, 0x0a, 0x0c, 0x0d].includes(code) ? 2 : 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return maxBytes + 1;
  }
  return bytes;
}

function assertProviderSessionIdentity(
  session: HarnessSession,
  provider: string,
  stage: "session.open" | "session.recover",
): void {
  const ids = session.ids();
  const external = provider === "openai_dot_mcp" || provider === "grok_bot_mcp" || provider === "claude_duet_mcp" || provider === "muse_external";
  if (
    typeof ids.driverSessionId !== "string" ||
    ids.driverSessionId.trim().length === 0 ||
    (!external && (typeof ids.providerSessionId !== "string" || ids.providerSessionId.trim().length === 0))
    || (external && ids.providerSessionId !== null)
  ) {
    throw new Error(
      `provider_initialize_protocol_error: provider=${provider} stage=${stage} missing durable provider session identity`,
    );
  }
}

class HarnessNativeSession implements NativeSession {
  #input: OpenNativeSessionInput;
  readonly #session: HarnessSession;
  #terminal: PrpTerminalState | null = null;
  #explicitlyCancelled = false;
  #stopRequested = false;
  #providerTurnWaitEnded = false;
  #protocolIntegrityFailure: NativeSessionProtocolIntegrityError | null = null;

  #assertProtocolIntegrity(): void {
    if (this.#protocolIntegrityFailure !== null)
      throw this.#protocolIntegrityFailure;
  }

  #rethrowProtocolIntegrity(error: unknown): void {
    if (!(error instanceof NativeSessionProtocolIntegrityError)) return;
    this.#protocolIntegrityFailure ??= error;
    this.#terminal = null;
    throw this.#protocolIntegrityFailure;
  }

  async #harnessSnapshot(sourceSeq?: number): Promise<PersistedHarnessSession> {
    this.#assertProtocolIntegrity();
    try {
      const boundary = sourceSeq === undefined ? null : this.#session.boundarySnapshot?.(sourceSeq) ?? null;
      const snapshot = boundary ?? await this.#session.snapshot();
      this.#assertProtocolIntegrity();
      return snapshot;
    } catch (error) {
      this.#rethrowProtocolIntegrity(error);
      throw error;
    }
  }

  async #withProtocolIntegrity<T>(operation: () => T | Promise<T>): Promise<T> {
    this.#assertProtocolIntegrity();
    try {
      const value = await operation();
      this.#assertProtocolIntegrity();
      return value;
    } catch (error) {
      this.#rethrowProtocolIntegrity(error);
      throw error;
    }
  }

  readonly #steeringSupported: boolean;

  constructor(
    input: OpenNativeSessionInput,
    session: HarnessSession,
    terminal?: PrpTerminalState | null,
    steeringSupported = false,
    private readonly terminalDrainTimeoutMs?: number,
    private readonly normalizeReplayPayload?: NativeSessionRecoveryOptions["normalizeReplayPayload"],
  ) {
    this.#steeringSupported = steeringSupported;
    this.#input = structuredClone(input);
    this.#session = session;
    this.#terminal = terminal === undefined ? null : structuredClone(terminal);
  }

  identity() {
    return structuredClone(this.#input.identity);
  }

  downloadAttachment(grant: Parameters<NonNullable<NativeSession["downloadAttachment"]>>[0]) {
    return this.#session.downloadAttachment?.(grant) ?? Promise.resolve(null);
  }

  async capabilities() {
    const negotiated = this.#session.turnControlCapabilities?.();
    return {
      resume: true,
      typedEvents: true,
      perTurnReasoning: this.#session.supportsTurnReasoning?.() === true,
      steering: (negotiated?.steering ?? this.#steeringSupported) && this.#session.steer !== undefined,
      queuedFollowUp: negotiated?.queuedFollowUp === true && this.#session.steer !== undefined,
      interruption: this.#session.interrupt !== undefined,
      structuredResult: true,
      read: this.#session.read !== undefined,
      reconciliation: this.#session.reconcile !== undefined,
      usage: this.#session.usage !== undefined,
      runtimeRequestResolution:
        this.#session.resolveRuntimeRequest !== undefined,
      runtimeRequestHandoff: this.#session.handoffRuntimeRequest !== undefined,
      goals: this.#session.goal !== undefined,
      threadLineage: this.#session.lineage !== undefined,
    };
  }

  beginRunAttachment(input: { identity: OpenNativeSessionInput["identity"] }): boolean {
    const currentIdentity = this.#input.identity;
    if (this.#protocolIntegrityFailure !== null || this.#session.beginRunAttachment === undefined
      || input.identity.sessionId !== currentIdentity.sessionId || input.identity.companyId !== currentIdentity.companyId
      || input.identity.issueId !== currentIdentity.issueId || input.identity.agentId !== currentIdentity.agentId) return false;
    return this.#session.beginRunAttachment({ runId: input.identity.runId });
  }

  async attachRun(input: {
    identity: OpenNativeSessionInput["identity"];
    currentRunGrant?: NativeRunRuntimeGrant;
    completionContract?: { revision: string; criterionIds: readonly string[] };
  }): Promise<void> {
    this.#assertProtocolIntegrity();
    const currentIdentity = this.#input.identity;
    if (
      input.identity.sessionId !== currentIdentity.sessionId ||
      input.identity.companyId !== currentIdentity.companyId ||
      input.identity.issueId !== currentIdentity.issueId ||
      input.identity.agentId !== currentIdentity.agentId
    ) {
      throw new Error("native_session_attach_binding_mismatch");
    }
    if (this.#session.attachRun === undefined) {
      throw new Error("native_session_multi_run_unavailable");
    }
    try {
      await this.#session.attachRun({ runId: input.identity.runId,
        ...(input.currentRunGrant ? { currentRunGrant: structuredClone(input.currentRunGrant) } : {}),
        ...(input.completionContract ? { completionContract: structuredClone(input.completionContract) } : {}),
      });
      this.#assertProtocolIntegrity();
    } catch (error) {
      this.#rethrowProtocolIntegrity(error);
      throw error;
    }
    this.#input = { ...this.#input, identity: structuredClone(input.identity) };
    this.#terminal = null;
    this.#explicitlyCancelled = false;
    this.#stopRequested = false;
    this.#providerTurnWaitEnded = false;
  }

  async release(): Promise<DurableRecoveryIdentity | false> {
    this.#assertProtocolIntegrity();
    return this.#session.release?.() ?? false;
  }

  async retireReleasedController(): Promise<{ source: DurableRecoveryIdentity; runner: { version: string; digest: string } } | null> {
    this.#assertProtocolIntegrity();
    return this.#session.retireReleasedController?.() ?? null;
  }

  async detachControllerForRestart(): Promise<void> {
    if (this.#session.detachControllerForRestart === undefined) return;
    await this.#session.detachControllerForRestart();
  }

  async *events(): AsyncIterable<PrpEvent> {
    this.#assertProtocolIntegrity();
    let sourceInstanceId: string | null = null;
    let lastSourceSequence = 0;
    let sawTerminal = false;
    let synthesizedProviderFailure = false;
    let streamFailure: unknown = null;
    const observedPendingInputs = new Map<string, Record<string, unknown>>();
    try {
      for await (const providerEvent of this.#session.events()) {
        // Stop may win publication after the provider result already settled.
        // Preserve that terminal proof, with the operator's cancelled disposition.
        let event = providerEvent;
        if (this.#explicitlyCancelled && providerEvent.eventType === "turn.completed") {
          event = {
            ...providerEvent,
            eventType: "turn.cancelled",
            payload: {
              ...providerEvent.payload,
              status: "cancelled",
              providerTerminalState: "completed",
              reason: "cancelled_after_provider_completed",
            },
          };
        } else if (this.#explicitlyCancelled && providerEvent.eventType === "run.terminal"
          && providerEvent.payload.runTerminalState === "succeeded") {
          event = {
            ...providerEvent,
            payload: {
              ...providerEvent.payload,
              turnTerminalState: "cancelled",
              runTerminalState: "cancelled",
              reportedWorkDisposition: "yielded",
            },
          };
        }
        const isCancellationEvent =
          event.eventType === "turn.cancelled" ||
          event.eventType === "turn.interrupted" ||
          // Failure is an authoritative terminal fact, not accepted output.
          // Dropping it after Stop leaves the controller waiting until timeout.
          event.eventType === "turn.failed" ||
          event.eventType === "runtime_request.cancelled" ||
          event.eventType === "runtime_request.expired" ||
          (event.eventType === "run.terminal" && ["failed", "cancelled"].includes(String(event.payload.runTerminalState))) ||
          (event.eventType === "item.completed" &&
            event.payload.kind === "interrupt_acknowledgement");
        // Accounting for work already performed survives cancellation. It grants
        // no tool, message, semantic-result, or continuation authority.
        const isUsageReceipt = event.eventType === "item.completed" && event.payload.kind === "usage";
        if (this.#explicitlyCancelled && !isCancellationEvent && !isUsageReceipt) continue;
        sourceInstanceId = event.sourceInstanceId;
        lastSourceSequence = Math.max(lastSourceSequence, event.sourceSeq);
        if (event.eventType === "runtime_request.created") {
          const request = plainRecord(event.payload.request);
          if (
            request?.schema === "paperclip.runtime_request.v2" &&
            request.type === "input" &&
            typeof request.requestId === "string"
          )
            observedPendingInputs.set(
              request.requestId,
              structuredClone(request),
            );
        } else if (
          [
            "runtime_request.resolved",
            "runtime_request.cancelled",
            "runtime_request.expired",
          ].includes(event.eventType)
        ) {
          const requestId =
            typeof event.payload.requestId === "string"
              ? event.payload.requestId
              : null;
          if (requestId) observedPendingInputs.delete(requestId);
        }
        if (event.eventType === "turn.started"
          || (event.eventType === "turn.completed" && event.payload.awaitingProviderTurn === true)) {
          this.#providerTurnWaitEnded = false;
        }
        if (event.eventType === "item.completed"
          && event.payload.status === "provider_turn_wait_ended") {
          this.#providerTurnWaitEnded = true;
          if (this.#explicitlyCancelled) {
            this.#terminal = {
              schema: "paperclip.prp.terminal.v1",
              turnTerminalState: "cancelled",
              runTerminalState: "cancelled",
              reportedWorkDisposition: "yielded",
            };
          }
        }
        if (event.eventType === "run.terminal") {
          sawTerminal = true;
          this.#terminal = structuredClone(event.payload as PrpTerminalState);
        } else if (
          [
            "turn.completed",
            "turn.failed",
            "turn.interrupted",
            "turn.cancelled",
          ].includes(event.eventType)
        ) {
          sawTerminal = true;
          const snapshot = await this.#harnessSnapshot();
          const disposition =
            snapshot.semanticResult?.result.reportedWorkDisposition ??
            "yielded";
          if (
            event.payload.awaitingProviderTurn !== true &&
            !isEventConsumptionRestoreFailure(event)
          ) {
            this.#terminal = {
              schema: "paperclip.prp.terminal.v1",
              turnTerminalState:
                event.eventType === "turn.completed"
                  ? "completed"
                  : event.eventType === "turn.failed"
                    ? "failed"
                    : event.eventType === "turn.interrupted"
                      ? "interrupted"
                      : "cancelled",
              runTerminalState:
                event.eventType === "turn.completed"
                  ? "succeeded"
                  : event.eventType === "turn.failed"
                    ? "failed"
                    : "cancelled",
              reportedWorkDisposition: disposition,
            };
          }
        }
        yield structuredClone(event);
      }
    } catch (error) {
      this.#rethrowProtocolIntegrity(error);
      streamFailure = error;
    }

    // The provider can disappear while its native RPC is awaiting the user.
    // Emit one canonical terminal fact and replace the stream failure with a
    // governed wait; the control plane can materialize the continuation without
    // ever trying to replay the dead provider request.
    if (!sawTerminal && !this.#explicitlyCancelled && sourceInstanceId) {
      const snapshot = await this.#harnessSnapshot().catch((error) => {
        this.#rethrowProtocolIntegrity(error);
        return null;
      });
      let providerLossTurnId: string | undefined;
      for (const request of observedPendingInputs.values()) {
        const sourceSeq =
          Math.max(lastSourceSequence, snapshot?.lastSourceSequence ?? 0) + 1;
        lastSourceSequence = sourceSeq;
        const requestId = String(request.requestId);
        const turnId =
          typeof request.turnId === "string" ? request.turnId : undefined;
        providerLossTurnId ??= turnId;
        const itemId =
          typeof request.itemId === "string" ? request.itemId : requestId;
        yield {
          schema: "paperclip.prp.event.v1",
          sourceEventId: `${sourceInstanceId}:${this.#input.identity.runId}:${sourceSeq}`,
          sourceSeq,
          sourceInstanceId,
          sourceKind: "runner",
          runId: this.#input.identity.runId,
          normalizedSessionId: this.#input.identity.sessionId,
          ...(turnId ? { turnId } : {}),
          itemId,
          eventType: "runtime_request.expired",
          schemaVersion: 1,
          priority: 0,
          emittedAt: new Date().toISOString(),
          payload: {
            requestId,
            ...(turnId ? { turnId } : {}),
            itemId,
            requestKind: "runtime",
            reason: "provider_process_lost",
            replayAllowed: false,
            requestType: "input",
            ...(plainRecord(request.origin)?.adapter
              ? { adapter: plainRecord(request.origin)?.adapter }
              : {}),
            request: structuredClone(request),
          },
        };
      }
      if (providerLossTurnId) {
        // Expiring input preserves its durable human fallback. The unexpected
        // transport loss remains a failed provider execution, never a yield.
        const sourceSeq =
          Math.max(lastSourceSequence, snapshot?.lastSourceSequence ?? 0) + 1;
        lastSourceSequence = sourceSeq;
        synthesizedProviderFailure = true;
        sawTerminal = true;
        this.#terminal = {
          schema: "paperclip.prp.terminal.v1",
          turnTerminalState: "failed",
          runTerminalState: "failed",
          reportedWorkDisposition: "yielded",
        };
        yield {
          schema: "paperclip.prp.event.v1",
          sourceEventId: `${sourceInstanceId}:${this.#input.identity.runId}:${sourceSeq}`,
          sourceSeq,
          sourceInstanceId,
          sourceKind: "runner",
          runId: this.#input.identity.runId,
          normalizedSessionId: this.#input.identity.sessionId,
          turnId: providerLossTurnId,
          eventType: "turn.failed",
          schemaVersion: 1,
          priority: 0,
          emittedAt: new Date().toISOString(),
          payload: { status: "failed", reason: "provider_process_lost" },
        };
      }
    }
    if (streamFailure && !synthesizedProviderFailure) throw streamFailure;
  }

  async startTurn(input: Parameters<HarnessSession["startTurn"]>[0]) {
    this.#assertProtocolIntegrity();
    // Stop can arrive after session publication but before the first turn.
    // The provider has no active turn to interrupt yet. Do not launch work
    // whose events cancellation would suppress and leave the owner waiting.
    if (this.#explicitlyCancelled) throw new Error("native_session_cancelled");
    if (input.reasoningMode !== undefined && this.#session.supportsTurnReasoning?.() !== true) {
      throw new Error("Per-turn reasoning is not supported by this provider");
    }
    this.#terminal = null;
    try {
      const started = await this.#session.startTurn(input);
      this.#assertProtocolIntegrity();
      return started;
    } catch (error) {
      this.#rethrowProtocolIntegrity(error);
      throw error;
    }
  }

  steer(input: {
    mode?: "steer" | "follow_up";
    turnId: string;
    message: { role: "user"; text: string };
    correlationId?: string;
  }) {
    this.#assertProtocolIntegrity();
    const negotiated = this.#session.turnControlCapabilities?.();
    const supported = input.mode === "follow_up" ? negotiated?.queuedFollowUp === true : (negotiated?.steering ?? this.#steeringSupported);
    if (!supported || this.#session.steer === undefined) throw new Error("steering or queued follow-up is unavailable");
    return this.#withProtocolIntegrity(() => this.#session.steer!(input));
  }

  interrupt(input: { turnId?: string; reason?: string }) {
    if (this.#session.interrupt === undefined)
      throw new Error("interruption is unavailable");
    return this.#session.interrupt(input);
  }

  revokeTurnPublication() {
    this.#explicitlyCancelled = true;
    this.#stopRequested = true;
  }

  settleCancelledTurn(input: { turnId: string; reason: string }) {
    this.#assertProtocolIntegrity();
    if (!this.#explicitlyCancelled) throw new Error("native_turn_cancellation_required");
    return this.#withProtocolIntegrity(() => this.#session.settleCancelledTurn?.(input) ?? null);
  }

  cancel(input: { reason: string; signal: AbortSignal; failureCleanup?: boolean }) {
    if (input.signal.aborted) {
      throw (
        input.signal.reason ?? new Error("native session cancellation aborted")
      );
    }
    forwardSessionConsumptionFailureCause(this, this.#session);
    // This flag is the adapter's synchronous publication boundary. Provider
    // interruption happens afterward as passive cleanup, so a slow or broken
    // transport cannot synthesize or publish new accepted output for the turn.
    if (input.failureCleanup === true) this.#explicitlyCancelled = true;
    else this.revokeTurnPublication();
    const interrupt = this.#session.interrupt;
    return {
      ...(this.terminalDrainTimeoutMs === undefined ? {} : { terminalDrainTimeoutMs: this.terminalDrainTimeoutMs }),
      cleanup:
        interrupt === undefined
          ? Promise.resolve()
          : Promise.resolve().then(() =>
              interrupt.call(this.#session, {
                reason: input.reason,
                signal: input.signal,
              }),
            ),
    };
  }

  resolveRuntimeRequest(input: {
    commandId?: string;
    requestId: string;
    turnId: string;
    resolution: Parameters<
      NonNullable<HarnessSession["resolveRuntimeRequest"]>
    >[0]["resolution"];
  }) {
    this.#assertProtocolIntegrity();
    if (this.#session.resolveRuntimeRequest === undefined) {
      throw new Error("native_runtime_request_resolution_unavailable");
    }
    return this.#withProtocolIntegrity(() => this.#session.resolveRuntimeRequest!(input));
  }

  handoffRuntimeRequest(input: {
    requestId: string;
    turnId: string;
    reason: "durable_handoff";
    signal: AbortSignal;
  }) {
    this.#assertProtocolIntegrity();
    if (this.#session.handoffRuntimeRequest === undefined) {
      throw new Error("native_runtime_request_handoff_unavailable");
    }
    return this.#session.handoffRuntimeRequest(input);
  }

  goal(input: Parameters<NonNullable<HarnessSession["goal"]>>[0]) {
    this.#assertProtocolIntegrity();
    if (this.#session.goal === undefined) {
      throw new Error("native_session_goal_unavailable");
    }
    return this.#withProtocolIntegrity(() => this.#session.goal!(input));
  }

  async result() {
    this.#assertProtocolIntegrity();
    if (this.#explicitlyCancelled) return null;
    const snapshot = await this.#harnessSnapshot();
    if (
      snapshot.semanticResult === undefined ||
      snapshot.semanticResult === null
    ) {
      return null;
    }
    if (this.#terminal === null) {
      return null;
    }
    return {
      result: structuredClone(snapshot.semanticResult.result),
      terminal: structuredClone(this.#terminal),
      turnId: snapshot.semanticResult.turnId,
    };
  }

  checkProtocolIntegrityIfIdle(): boolean {
    this.#assertProtocolIntegrity();
    try {
      return this.#session.checkProtocolIntegrityIfIdle?.() === true;
    } catch (error) {
      this.#rethrowProtocolIntegrity(error);
      return false;
    }
  }

  async snapshot(options?: NativeSessionSnapshotOptions): Promise<PersistedNativeSession> {
    this.#assertProtocolIntegrity();
    const snapshot = await this.#harnessSnapshot(options?.sourceSeq);
    return this.#projectSnapshot(snapshot);
  }

  recoverySnapshot(saved: PersistedNativeSession) {
    return this.#withProtocolIntegrity(async () => this.#verifyRecovery(saved, await this.#harnessSnapshot()));
  }

  #verifyRecovery(saved: PersistedNativeSession, snapshot: PersistedHarnessSession) {
    const checkpoint = this.#projectSnapshot(snapshot);
    if (!this.#session.replaysSettledResult || !saved.semanticResult ||
        saved.terminal?.turnTerminalState !== "completed" || saved.activeTurnId !== null ||
        saved.terminalTurns?.length !== 1) {
      return { checkpoint, settledResultTurnId: null };
    }
    const savedTurn = saved.terminalTurns[0]!;
    const replayedTurn = checkpoint.terminalTurns?.[0];
    const normalizedResult = (result: PrpEvent["payload"]) => canonicalJson(this.normalizeReplayPayload?.(result) ?? result);
    if (!snapshot.semanticResult || !checkpoint.semanticResult) {
      throw new NativeSessionProtocolIntegrityError("source_event_replay_conflict", "Successful replay of a settled turn omitted its required result.");
    }
    if (!savedTurn.turnId || snapshot.semanticResult.turnId !== savedTurn.turnId ||
        checkpoint.activeTurnId !== null || checkpoint.terminalTurns?.length !== 1 ||
        replayedTurn?.turnId !== savedTurn.turnId || replayedTurn.fingerprint !== savedTurn.fingerprint ||
        normalizedResult(checkpoint.semanticResult) !== normalizedResult(saved.semanticResult) ||
        canonicalJson(checkpoint.terminal) !== canonicalJson(saved.terminal)) {
      throw new NativeSessionProtocolIntegrityError("source_event_replay_conflict", "Recovered completion differs from the saved terminal turn.");
    }
    return { checkpoint, settledResultTurnId: savedTurn.turnId };
  }

  #projectSnapshot(snapshot: PersistedHarnessSession): PersistedNativeSession {
    return {
      backendKind: "runner",
      driverKind: snapshot.driverKind,
      sessionId: snapshot.driverSessionId,
      identity: structuredClone(this.#input.identity),
      providerSessionId: snapshot.providerSessionId,
      ...(snapshot.providerIdentity === undefined
        ? {}
        : { providerIdentity: structuredClone(snapshot.providerIdentity) }),
      ...(snapshot.workingDirectory === undefined
        ? {}
        : { workingDirectory: snapshot.workingDirectory }),
      ...(snapshot.harnessStateDirectory === undefined
        ? {}
        : { harnessStateDirectory: snapshot.harnessStateDirectory }),
      ...(snapshot.codexUsageBaseline === undefined
        ? {}
        : { codexUsageBaseline: structuredClone(snapshot.codexUsageBaseline) }),
      ...(snapshot.providerRecoveryPolicy === undefined
        ? {}
        : { providerRecoveryPolicy: snapshot.providerRecoveryPolicy }),
      cursor:
        snapshot.lastSourceSequence === undefined
          ? null
          : String(snapshot.lastSourceSequence),
      semanticResult: this.#explicitlyCancelled
        ? null
        : (snapshot.semanticResult?.result ?? null),
      ...(!this.#explicitlyCancelled && snapshot.activeTurnId && snapshot.semanticResult?.turnId === snapshot.activeTurnId
        ? { activeSemanticTurnId: snapshot.activeTurnId } : {}),
      terminal: this.#terminal,
      // Harness snapshots use an explicit null to record a settled turn. Keep
      // the semantic-result fallback solely for legacy snapshots that omitted
      // activeTurnId, or a later recovery can replay the terminal turn.
      activeTurnId: this.#explicitlyCancelled
        ? null
        : snapshot.activeTurnId === undefined
          ? (snapshot.semanticResult?.turnId ?? null)
          : snapshot.activeTurnId,
      terminalTurns: snapshot.terminalTurns ?? [],
      dispositionOnlyRecoveryConsumed:
        snapshot.dispositionOnlyRecoveryConsumed ?? false,
      dispositionOnlyRecoveryTurnId:
        snapshot.dispositionOnlyRecoveryTurnId ?? null,
      pendingRuntimeRequests: snapshot.pendingRuntimeRequests ?? [],
      goal: snapshot.goal ?? null,
      lineage: snapshot.lineage ?? [],
      ...(snapshot.awaitingProviderTurn === true && !this.#providerTurnWaitEnded ? { awaitingProviderTurn: true } : {}),
    };
  }

  async usage(): Promise<Record<string, unknown> | null> {
    return this.#withProtocolIntegrity(() => this.#session.usage?.() ?? null);
  }

  close(input: { reason: string }) {
    forwardSessionConsumptionFailureCause(this, this.#session);
    return this.#session.close({ ...input, retainUnsettledRemoteRunner: !this.#stopRequested && this.#protocolIntegrityFailure === null });
  }
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isEventConsumptionRestoreFailure(event: PrpEvent): boolean {
  if (event.eventType !== "turn.failed") return false;
  const err = plainRecord(event.payload.error);
  return (
    err?.code === NATIVE_RESTART_INTERRUPTION_CODE &&
    err.eventConsumptionFailure === true
  );
}

export function createHarnessDriverBackend(
  driver: HarnessDriver,
): NativeSessionBackend {
  return new HarnessDriverBackend(driver);
}

function parseCursor(cursor: string | null | undefined): number | undefined {
  if (cursor === undefined || cursor === null || cursor === "")
    return undefined;
  const parsed = Number(cursor);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}
