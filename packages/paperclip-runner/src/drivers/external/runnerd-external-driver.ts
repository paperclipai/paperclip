import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { resolveCompletionContinuation } from "../completion-continuation.js";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { waitPollDelay } from "../../live/poll-backoff.js";
import type { HarnessRuntimeRequest, HarnessRuntimeRequestHandoff, HarnessRuntimeRequestResolution, HarnessDriver, HarnessDriverDescriptor, HarnessSession, OpenHarnessSessionInput, PersistedHarnessSession } from "../../contracts/harness-driver.js";
import type { NativeExecutionInputV6, NativeExecutionInputV8 } from "../../contracts/native-execution.js";
import { DUET_BRIDGE_REVISION, type ExternalProviderPort, type ExternalBotProviderKind } from "../../contracts/external-provider.js";
import type { PrpEvent } from "../../protocol/replay-contract.js";
import { validatePrpStructuredRunResult } from "../../protocol/replay-contract.js";
import { DurablePrpControlPlane, spawnRunner, waitForProcess, type RunnerProcessHandle, type DurablePrpControlPlaneOptions } from "../../control-plane/durable-prp-control-plane.js";
import type { DurableRecoveryIdentity } from "../../contracts/durable-recovery.js";
import { authorizedToolSetForProvider, defaultCapabilityRunnerdBinary, readRunnerdArtifactBinding, type CapabilityRunnerdCodexTransportOptions } from "../../live/runnerd-codex-transport.js";
import { codexSemanticToolSpecs } from "../codex/codex-driver-values.js";
import { nativeSystemInstructions } from "../../backends/runtime-context.js";
import { parsePaperclipQuestionSet } from "../../contracts/question-set.js";
import type { CodexNativeSessionBackendOptions } from "../../backends/codex-native-backend.js";

export interface RunnerdExternalDriverOptions {
  execution: NativeExecutionInputV6 | NativeExecutionInputV8;
  stateDirectory: string;
  identity: DurableRecoveryIdentity;
  port: ExternalProviderPort;
  runnerBinary?: string;
  runnerArtifact?: { version: string; digest: string };
  runnerReconnectGraceMs?: number;
  recoverSemanticToolInput?: DurablePrpControlPlaneOptions["recoverSemanticToolInput"];
  runnerStateDirectory?: string;
  runnerProcessLauncher?: CapabilityRunnerdCodexTransportOptions["runnerProcessLauncher"];
  /** Reads the checkpoint from the execution target. Missing state cannot authorize replay. */
  readProviderState?: () => Promise<Record<string, unknown> | null>;
  controlPlaneRegistration?: CapabilityRunnerdCodexTransportOptions["controlPlaneRegistration"];
  onSpawn?: CodexNativeSessionBackendOptions["onSpawn"];
  dynamicTools?: CodexNativeSessionBackendOptions["dynamicTools"];
  dynamicToolHandler?: CodexNativeSessionBackendOptions["dynamicToolHandler"];
  completionFeedback?: CodexNativeSessionBackendOptions["completionFeedback"];
  adoptExistingRunner?: CapabilityRunnerdCodexTransportOptions["adoptExistingRunner"];
}

export interface ExternalProviderCodec {
  provider: ExternalBotProviderKind | "muse";
  driverKind: `${ExternalBotProviderKind}_mcp` | "muse_external";
  displayName: string;
  revision: "dot-mcp-v1" | "grok-bot-mcp-v1" | typeof DUET_BRIDGE_REVISION | "muse-v1";
  checkpointFile: string;
  checkpointSchema: string;
  commandPrefix: "dot" | "muse";
  combinedStartup?: boolean;
  completionGuidance: string;
  acceptedReportInstructions?: string;
  runtimeRequestResolution: boolean;
}
export const DOT_EXTERNAL_CODEC: ExternalProviderCodec = {
  provider: "openai_dot", driverKind: "openai_dot_mcp", displayName: "OpenAI Dot", revision: "dot-mcp-v1",
  checkpointFile: "dot-provider-state.json", checkpointSchema: "paperclip.runner.dot-provider-state.v1", commandPrefix: "dot",
  completionGuidance: "paperclip_dot_finish", runtimeRequestResolution: false, combinedStartup: true,
};
export const GROK_EXTERNAL_CODEC: ExternalProviderCodec = {
  provider: "grok_bot", driverKind: "grok_bot_mcp", displayName: "Grok Bot", revision: "grok-bot-mcp-v1",
  checkpointFile: "dot-provider-state.json", checkpointSchema: "paperclip.runner.dot-provider-state.v1", commandPrefix: "dot",
  completionGuidance: "paperclip_grok_finish", runtimeRequestResolution: false, combinedStartup: true,
  acceptedReportInstructions: "Before replying, call paperclip_grok_finish. Set reportRequestId to the accepted report tool requestId when supported, or pass the exact completionReport as result. Use one stable finish requestId distinct from the report requestId. If you already sent the finish, check paperclip_grok_operation_status with that finish requestId before retrying.",
};
export const DUET_EXTERNAL_CODEC: ExternalProviderCodec = {
  provider: "claude_duet", driverKind: "claude_duet_mcp", displayName: "Claude Duet", revision: DUET_BRIDGE_REVISION,
  checkpointFile: "dot-provider-state.json", checkpointSchema: "paperclip.runner.dot-provider-state.v1", commandPrefix: "dot",
  completionGuidance: "paperclip_duet_finish", runtimeRequestResolution: false, combinedStartup: true,
};
export const MUSE_EXTERNAL_CODEC: ExternalProviderCodec = {
  provider: "muse", driverKind: "muse_external", displayName: "Muse", revision: "muse-v1",
  checkpointFile: "muse-provider-state.json", checkpointSchema: "paperclip.runner.muse-provider-state.v1", commandPrefix: "muse",
  completionGuidance: "the private client's finish command", runtimeRequestResolution: true, combinedStartup: true,
};
const capabilities = {
  resume: false, typedEvents: true, steering: false, interruption: false,
  structuredResult: true, read: true, reconciliation: true, usage: false,
  dynamicTools: true, unsupported: ["resume", "steering", "interruption", "usage", "goals", "runtimeRequestResolution", "threadLineage"],
};

/** The admission path can inspect Dot without allocating a broker port or Runner. */
export function describeRunnerdExternalDriver(codec: ExternalProviderCodec): HarnessDriverDescriptor {
  return { kind: codec.driverKind, displayName: codec.displayName, version: codec.revision, protocolVersion: "prp.v3",
    capabilities: { ...structuredClone(capabilities), completionBoundary: "paperclip_work_session", providerTermination: "unavailable", providerTranscriptStreaming: false, runtimeRequestResolution: codec.runtimeRequestResolution,
      ...(codec.runtimeRequestResolution ? { runtimeRequestHandoff: true } : {}),
      unsupported: capabilities.unsupported.filter(name => !codec.runtimeRequestResolution || name !== "runtimeRequestResolution") }, runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" } };
}

/** Thin SDK projection. Rust owns every lifecycle decision and durable receipt. */
export class RunnerdExternalDriver implements HarnessDriver {
  constructor(readonly options: RunnerdExternalDriverOptions, readonly codec: ExternalProviderCodec) {}
  async descriptor() {
    return describeRunnerdExternalDriver(this.codec);
  }
  async openSession(input: OpenHarnessSessionInput): Promise<HarnessSession> {
    if (input.runId !== this.options.identity.runId || input.normalizedSessionId !== this.options.identity.normalizedSessionId) {
      throw new Error(`${this.codec.commandPrefix}_runner_identity_mismatch`);
    }
    input.signal?.throwIfAborted();
    const session = new RunnerdExternalSession(this.options, this.codec);
    try { await session.open(input.signal); return session; }
    catch (error) { await session.detachControllerForRestart().catch(() => {}); throw error; }
  }
  async recoverSession(snapshot: PersistedHarnessSession, options: { signal: AbortSignal }) {
    if (snapshot.driverKind !== this.codec.driverKind || snapshot.runId !== this.options.identity.runId
        || snapshot.driverSessionId !== this.options.identity.normalizedSessionId || snapshot.providerSessionId != null) {
      return { recovered: false, reason: `${this.codec.displayName} bridge checkpoint identity mismatch` };
    }
    let saved: Record<string, unknown> | null;
    try { saved = await readProviderCheckpoint(this.options, this.codec); }
    catch { return { recovered: false, reason: `${this.codec.displayName} bridge checkpoint invalid; external work requires reconciliation` }; }
    if (!saved) return { recovered: false, reason: `${this.codec.displayName} bridge checkpoint missing; external work requires reconciliation` };
    if (!checkpointMatchesProvider(saved, this.codec) || saved.runId !== snapshot.runId || saved.sessionId !== snapshot.driverSessionId || saved.turnId !== this.options.identity.turnId) {
      return { recovered: false, reason: `${this.codec.displayName} bridge checkpoint authority mismatch` };
    }
    return { recovered: true, session: await this.openSession({ runId: snapshot.runId,
      normalizedSessionId: snapshot.driverSessionId, workingDirectory: this.options.stateDirectory, signal: options.signal }) };
  }
}

function checkpointMatchesProvider(state: Record<string, unknown>, codec: ExternalProviderCodec): boolean {
  return state.schema === codec.checkpointSchema && runtimeRequestPayload(state.descriptor)?.kind === codec.provider;
}

export function externalRunnerExitMessage(result: Awaited<RunnerProcessHandle["completion"]>, commandPrefix: ExternalProviderCodec["commandPrefix"] = "dot"): string {
  const diagnostics = result.stderr ?? "";
  const reasons = [
    ["transport_reconnect_grace_exceeded", "transport reconnect grace exceeded"],
    ["transport_reconnect_deadline_exceeded", "transport reconnect deadline elapsed"],
    ["lease_expired_requires_bootstrap", "connection lease expired"],
  ] as const;
  const reason = reasons.find(([code, message]) => diagnostics.includes(code) || diagnostics.includes(message))?.[0];
  return `${commandPrefix}_runner_process_exited_recovery_required: code=${result.code} signal=${result.signal}${reason ? ` reason=${reason}` : ""}`;
}

export function runnerDisconnectDiagnostic(core: Pick<DurablePrpControlPlane, "runnerDisconnectedForMs">): string {
  const disconnectedMs = core.runnerDisconnectedForMs();
  return `disconnectedMs=${disconnectedMs ?? "none"}`;
}

async function readProviderCheckpoint(options: RunnerdExternalDriverOptions, codec: ExternalProviderCodec): Promise<Record<string, unknown> | null> {
  if (options.readProviderState) return options.readProviderState();
  const path = resolve(options.runnerStateDirectory ?? resolve(options.stateDirectory, "runner"), codec.checkpointFile);
  if (!existsSync(path)) return null;
  if (statSync(path).size > 32 * 1024 * 1024) throw new Error(`${codec.commandPrefix}_provider_checkpoint_too_large`);
  return JSON.parse(readFileSync(path, "utf8"));
}

class RunnerdExternalSession implements HarnessSession {
  readonly replaysSettledResult = true;
  #core: DurablePrpControlPlane | null = null;
  #process: RunnerProcessHandle | null = null;
  #events: PrpEvent[] = [];
  #waiters = new Set<() => void>();
  #unsubscribeCoreState: (() => void) | null = null;
  #release: (() => Promise<void> | void) | null = null;
  #detachPort: (() => Promise<void>) | null = null;
  #closed = false;
  #failure: Error | null = null;
  #dispatchRefusal: Error | null = null;
  #refusalClose: Promise<void> | null = null;
  #resolvingRequests = new Set<string>();
  readonly handoffRuntimeRequest?: NonNullable<HarnessSession["handoffRuntimeRequest"]>;
  constructor(readonly options: RunnerdExternalDriverOptions, readonly codec: ExternalProviderCodec) {
    if (codec.runtimeRequestResolution) this.handoffRuntimeRequest = input => this.#handoffRuntimeRequest(input);
  }
  #handoffRuntimeRequest(input: Parameters<NonNullable<HarnessSession["handoffRuntimeRequest"]>>[0]): HarnessRuntimeRequestHandoff {
    if (input.signal.aborted || this.#closed || this.#failure || input.turnId !== this.options.identity.turnId
        || Date.now() >= this.options.execution.provider.binding.expiresAtUnixMs
        || this.#resolvingRequests.has(input.requestId)
        || this.#events.some(event => ["turn.completed", "turn.cancelled", "turn.failed", "run.terminal"].includes(event.eventType))
        || !this.pendingRuntimeRequests().some(request => request.requestId === input.requestId && request.turnId === input.turnId)) {
      return { result: "already_settled", cleanup: Promise.resolve() };
    }
    // Rust checkpoints the pending request before publishing its ACKed created
    // event. That same request already owns the durable external wait; no
    // process-bound RPC needs expiring, interruption, or a second question card.
    // A late answer still resolves and is ingested on this exact active turn.
    return { result: "handed_off", cleanup: Promise.resolve() };
  }
  ids() { return { driverSessionId: this.options.identity.normalizedSessionId, providerSessionId: null, displayId: this.codec.displayName }; }

  async open(signal?: AbortSignal) {
    const o = this.options;
    if (o.execution.provider.kind !== this.codec.provider || (this.codec.runtimeRequestResolution && !o.port.inputAvailable)) {
      throw new Error("external_runner_provider_contract_mismatch");
    }
    mkdirSync(o.stateDirectory, { recursive: true, mode: 0o700 });
    const runnerState = o.runnerStateDirectory ?? resolve(o.stateDirectory, "runner");
    if (!o.runnerProcessLauncher) mkdirSync(runnerState, { recursive: true, mode: 0o700 });
    const binary = o.runnerBinary ?? defaultCapabilityRunnerdBinary();
    const artifact = o.runnerArtifact ?? readRunnerdArtifactBinding(binary);
    const handleSemanticInput: NonNullable<DurablePrpControlPlaneOptions["onSemanticToolInput"]> = async call => {
      if (call.operationId === "paperclip_finish" || call.operationId === "paperclip_block") {
        let completionInput: unknown;
        try {
          completionInput = await resolveCompletionContinuation(call.input, o.identity.runId,
            o.dynamicToolHandler ? () => o.dynamicToolHandler!({
              tool: "get_task_context", callId: `${call.callId}:continuation`,
              threadId: o.identity.normalizedSessionId, turnId: o.identity.turnId, arguments: {},
            }) : undefined);
        } catch (error) {
          return { result: { error: error instanceof Error ? error.message : "Completion rejected" }, isError: true };
        }
        const result = validatePrpStructuredRunResult(completionInput);
        if (!result.ok || (call.operationId === "paperclip_block") !== (result.ok && result.result.reportedWorkDisposition === "blocked")) {
          return { result: { error: "Invalid completion report. Use the admitted completion contract and the correct completion tool." }, isError: true };
        }
        try {
          const feedback = await o.completionFeedback?.(result.result) ?? "Completion accepted; finish the external turn.";
          const instructions = this.codec.acceptedReportInstructions;
          return { result: {
            accepted: true,
            completionReport: result.result,
            feedback: instructions ? `${instructions} ${feedback}` : feedback,
          } };
        } catch (error) {
          return { result: { error: error instanceof Error ? error.message : "Completion rejected" }, isError: true };
        }
      }
      if (!o.dynamicToolHandler) throw new Error("dot_semantic_authority_unavailable");
      const result = await o.dynamicToolHandler({ tool: call.operationId, callId: call.callId,
        threadId: o.identity.normalizedSessionId, turnId: o.identity.turnId, arguments: call.input });
      const outcome = result && typeof result === "object" ? (result as Record<string, unknown>).outcome : undefined;
      return { result, isError: typeof outcome === "string" && !["completed", "succeeded", "success"].includes(outcome) };
    };
    const core = this.#core = new DurablePrpControlPlane({
      identity: o.identity, stateDirectory: resolve(o.stateDirectory, "control-plane"),
      expectedRunnerVersion: artifact.version, expectedRunnerDigest: artifact.digest,
      connectionLeaseTtlMs: Math.min(7_200_000, Math.max(60_000, o.execution.provider.binding.expiresAtUnixMs - Date.now())),
      onProtocolIntegrityError: error => { this.#failure = error; this.#wake(); },
      onCommittedEvent: async event => {
        if (event.eventType === "external_provider.dispatch_requested") {
          if (this.#dispatchRefusal && event.payload.kind !== "authority_revoked") throw this.#dispatchRefusal;
          const cancel = this.#cancelCommand;
          try {
            const decision = await o.port.dispatch({
              sourceEventId: event.sourceEventId, payload: event.payload,
              cancellationJournaled: core.getCommand(cancel.id)?.type === cancel.type,
            });
            if (decision === "cancel") core.queueCommand(cancel.type, cancel.payload, cancel.id, true);
          } catch (error) {
            if (this.codec.provider === "openai_dot" && error instanceof Error &&
                "code" in error && error.code === "configuration_incomplete") {
              this.#dispatchRefusal = error;
              this.#failure ??= error;
              this.#wake();
            }
            throw error;
          }
        }
        if (event.eventType === "external_provider.operation_settled") await o.port.settle(event);
        if (event.eventType === "external_provider.input_available") {
          if (!o.port.inputAvailable) throw new Error("external_input_delivery_unavailable");
          await o.port.inputAvailable(event);
        }
        if (!this.#events.some(e => e.sourceEventId === event.sourceEventId)) this.#events.push(event);
        this.#wake();
      },
      onSemanticToolInput: handleSemanticInput,
      recoverSemanticToolInput: async call =>
        call.operationId === "paperclip_finish" || call.operationId === "paperclip_block"
          ? handleSemanticInput(call) : o.recoverSemanticToolInput?.(call) ?? null,
    });
    // Rehydrate the projection from the authenticated transport journal. Broker
    // persistence happens before ACK, so these events have durable projections.
    this.#unsubscribeCoreState = core.onReadableStateChange(() => this.#wake());
    this.#events = core.store.state.committedEvents.map(e => e.envelope.payload as unknown as PrpEvent);
    const registration = o.controlPlaneRegistration ? await o.controlPlaneRegistration(core, o.identity, signal) : null;
    this.#release = registration?.release ?? null;
    if (!registration) await core.start();
    signal?.throwIfAborted();
    if (!o.adoptExistingRunner) {
      const ticket = core.issueBootstrapTicket(60_000);
      await core.flushCheckpoint();
      this.#process = spawnRunner({
        processLauncher: o.runnerProcessLauncher, isRunnerConnected: () => core.activeRunnerConnectionCount() > 0, connectUrl: registration?.connectUrl ?? (registration?.connection ? undefined : core.connectUrl),
        connection: registration?.connection, stateDirectory: runnerState, identity: o.identity,
        ticket, runnerBinaryPath: binary,
        runnerVersion: artifact.version, runnerDigest: artifact.digest,
        maxOutboxBytes: 16 * 1024 * 1024, p0ReserveBytes: 1024 * 1024,
        // A managed controller rollout can outlast a minute. Task authority
        // remains gated by the current controller lease throughout the gap.
        maxRuntimeMs: 0, reconnectGraceMs: o.runnerReconnectGraceMs ?? (o.runnerProcessLauncher ? 300_000 : 60_000),
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
        // No agent, OAuth, ChatGPT or provider API credentials are inherited.
        environment: { PATH: process.env.PATH },
      });
      const pid = this.#process.child.pid;
      if (pid && !o.runnerProcessLauncher) await o.onSpawn?.({ pid, processGroupId: this.#process.processGroupId ?? null,
        startedAt: this.#process.startedAt ?? new Date().toISOString() });
      void this.#process.completion.then(result => {
        if (this.#closed) return;
        // Rust exits after the authenticated shutdown receipt is committed and
        // ACKed. That exit can precede the SDK's next command poll.
        // Remote monitors do not report an exit code. The authenticated,
        // persisted receipt is the evidence of shutdown, for either launcher.
        if (core.getCommand(`${this.codec.commandPrefix}_shutdown`)?.status === "completed") return;
        this.#failure ??= new Error(`${externalRunnerExitMessage(result, this.codec.commandPrefix)} ${runnerDisconnectDiagnostic(core)}`);
        this.#wake();
      }, () => {
        if (this.#closed || core.getCommand(`${this.codec.commandPrefix}_shutdown`)?.status === "completed") return;
        this.#failure ??= new Error(`${this.codec.commandPrefix}_runner_process_exited_recovery_required: ${runnerDisconnectDiagnostic(core)}`);
        this.#wake();
      });
    } else if (!await o.adoptExistingRunner.isAlive()) { throw new Error("dot_runner_adoption_failed"); }
    await registration?.activate?.();
    await registration?.ready?.();
    if (registration?.failure) void registration.failure.catch(error => {
      if (!this.#closed) { this.#failure = error instanceof Error ? error : new Error("dot_runner_transport_failed"); this.#wake(); }
    });
    const checkpoint = await readProviderCheckpoint(o, this.codec);
    if (!checkpoint && this.#events.some(event => event.eventType === "external_provider.dispatch_requested")) {
      throw new Error(`${this.codec.commandPrefix}_provider_checkpoint_missing_reconciliation_required`);
    }
    if (checkpoint && (!checkpointMatchesProvider(checkpoint, this.codec)
      || checkpoint.runId !== o.identity.runId || checkpoint.sessionId !== o.identity.normalizedSessionId
      || checkpoint.turnId !== o.identity.turnId)) throw new Error("dot_runner_checkpoint_authority_mismatch");
    this.#detachPort = await o.port.attach(async operation => {
      await this.#command("external_provider.operation", { ...operation }, `${this.codec.commandPrefix}_operation_${operation.requestId}`);
    }, () => this.interrupt(), !!checkpoint, () => !this.#closed && !this.#failure && core.activeRunnerConnectionCount() > 0);
    const prefix = this.codec.commandPrefix;
    const attachId = `${prefix}_attach`;
    const prepareId = `${prefix}_prepare`;
    const openId = `${prefix}_open`;
    const savedAttach = core.getCommand(attachId);
    const savedPrepare = core.getCommand(prepareId);
    const useAttach = this.codec.combinedStartup && (savedAttach !== undefined
      || (!checkpoint && !o.adoptExistingRunner && !savedPrepare && !core.getCommand(openId)));
    const startupType = useAttach ? "run.attach" : "run.prepare";
    const savedStartup = useAttach ? savedAttach : savedPrepare;
    const currentTools = [...o.dynamicTools ?? [], ...codexSemanticToolSpecs()];
    const startupTools = (checkpoint || o.adoptExistingRunner) && savedStartup?.type === startupType
      ? withJournaledToolDescriptions(currentTools, savedStartup.payload.authorizedTools)
      : currentTools;
    const preparation = {
      provider: { kind: this.codec.provider, ...o.execution.provider.binding,
        instructions: `${nativeSystemInstructions(o.execution)}\n\nAccept the assignment before calling tools. Invoke paperclip_finish or paperclip_block, then submit the same structured result with ${this.codec.completionGuidance}. Keep request IDs stable across retries.` },
      authorizedTools: authorizedToolSetForProvider(undefined, startupTools),
      completionContract: { revision: o.execution.completionContract.contract.revision,
        criterionIds: o.execution.completionContract.contract.criteria.map(c => c.id) },
    };
    try {
      await this.#command(startupType, preparation, useAttach ? attachId : prepareId);
      if (!useAttach) await this.#command("session.open", {}, openId);
    } catch (error) {
      if (error !== this.#dispatchRefusal) throw error;
      return;
    }
    await core.recoverPendingSemanticInputs();
    signal?.throwIfAborted();
  }

  async #command(type: string, payload: Record<string, unknown>, id: string) {
    if (!this.#core || this.#closed) throw new Error("dot_runner_unavailable");
    this.#core.queueCommand(type, payload, id, true);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (this.#failure) throw this.#failure;
      if (this.#closed) throw new Error("dot_runner_unavailable");
      const command = this.#core.getCommand(id);
      if (command?.status === "completed") return (command.result?.result ?? {}) as Record<string, unknown>;
      if (command && ["failed", "rejected"].includes(command.status)) {
        const error = new Error("dot_runner_operation_rejected");
        Object.assign(error, { dotOperationRejected: true });
        throw error;
      }
      if (command?.status === "indeterminate") throw new Error("dot_runner_operation_unknown_reconcile_required");
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          this.#waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(remainingMs, 50));
        timer.unref?.();
        this.#waiters.add(wake);
      });
    }
    throw new Error("dot_runner_command_pending_reconcile_with_same_request_id");
  }
  async startTurn(input: { message: { text: string } }) {
    if (this.#dispatchRefusal) throw this.#dispatchRefusal;
    await this.#command("turn.start", { text: input.message.text }, `${this.codec.commandPrefix}_start`);
    return { turnId: this.options.identity.turnId };
  }
  #wake() { for (const wake of this.#waiters) wake(); this.#waiters.clear(); }
  async *events(): AsyncIterable<PrpEvent> {
    let index = 0;
    while (!this.#closed) {
      while (index < this.#events.length) { const event = this.#events[index++]!; yield event; if (event.eventType === "run.terminal") return; }
      if (this.#failure) throw this.#failure;
      await new Promise<void>(resolve => this.#waiters.add(resolve));
    }
  }
  pendingRuntimeRequests(): HarnessRuntimeRequest[] {
    if (!this.codec.runtimeRequestResolution) return [];
    const settled = new Set(this.#events.filter(event => ["runtime_request.resolved", "runtime_request.cancelled", "runtime_request.expired"].includes(event.eventType))
      .map(event => runtimeRequestPayload(event.payload.request)?.requestId ?? event.payload.requestId));
    return this.#events.filter(event => event.eventType === "runtime_request.created").flatMap(event => {
      const request = runtimeRequestPayload(event.payload.request);
      if (!request || typeof request.requestId !== "string" || settled.has(request.requestId)) return [];
      return [{ requestId: request.requestId, requestKind: "user_input" as const, method: "request_user_input",
        turnId: this.options.identity.turnId, itemId: this.options.identity.itemId,
        status: "pending" as const, prompt: String(request.prompt ?? "Muse requests user input."), details: {},
        input: parsePaperclipQuestionSet(request.input), origin: { adapter: this.codec.revision, provider: this.codec.provider, method: "request_user_input" } }];
    });
  }
  async resolveRuntimeRequest(input: { commandId?: string; requestId: string; turnId: string; resolution: HarnessRuntimeRequestResolution }): Promise<void> {
    if (!this.codec.runtimeRequestResolution || input.turnId !== this.options.identity.turnId
        || input.resolution.action !== "submit" || !("response" in input.resolution)) {
      throw new Error("external_runtime_request_resolution_invalid");
    }
    const defaultCommandId = `${this.codec.commandPrefix}_resolve_${input.requestId}`;
    const commandId = input.commandId ?? (defaultCommandId.length <= 160 ? defaultCommandId
      : `${this.codec.commandPrefix}_resolve_.${createHash("sha256").update(input.requestId).digest("hex")}`);
    this.#resolvingRequests.add(input.requestId);
    try {
      await this.#command("request.resolve", { requestId: input.requestId, response: input.resolution.response }, commandId);
    } catch (error) {
      // A rejected answer did not settle the request. Unknown deliveries retain
      // the resolving barrier until their exact command receipt is reconciled.
      if (error instanceof Error && "dotOperationRejected" in error && error.dotOperationRejected === true) {
        this.#resolvingRequests.delete(input.requestId);
      }
      throw error;
    }
  }
  async read() { return await this.#command("session.snapshot", {}, `${this.codec.commandPrefix}_snapshot_${randomUUID()}`); }
  async reconcile() { return { ...await this.read(), externalStopConfirmed: false, usage: null, cost: null }; }
  async usage() { return null; }
  get #cancelCommand() { return { type: "run.cancel", payload: {}, id: `${this.codec.commandPrefix}_cancel` }; }
  async interrupt() {
    const cancel = this.#cancelCommand;
    await this.#command(cancel.type, cancel.payload, cancel.id);
  }
  checkProtocolIntegrityIfIdle(): boolean {
    return this.#core?.checkProtocolIntegrityIfIdle() === true && !this.#closed && this.#failure === null;
  }
  async snapshot(): Promise<PersistedHarnessSession> {
    const state = await this.read();
    // Target-owned state is authoritative. Also retain the controller's recovery
    // evidence through the supplied reader after this authenticated snapshot.
    if (this.options.readProviderState && !await readProviderCheckpoint(this.options, this.codec)) {
      throw new Error(`${this.codec.commandPrefix}_provider_checkpoint_missing_reconciliation_required`);
    }
    const proposed = this.#events.findLast(event => event.eventType === "run.result.proposed");
    const result = proposed ? validatePrpStructuredRunResult(proposed.payload) : null;
    const terminal = this.#events.findLast(event => event.eventType === "run.terminal");
    return { driverKind: this.codec.driverKind, driverSessionId: this.ids().driverSessionId,
      providerSessionId: null, runId: this.options.identity.runId,
      normalizedSessionId: this.options.identity.normalizedSessionId,
      activeTurnId: typeof state.activeProviderTurnId === "string" ? state.activeProviderTurnId : null,
      semanticResult: result?.ok ? { result: result.result, turnId: this.options.identity.turnId, fingerprint: JSON.stringify(result.result) } : null,
      terminalTurns: terminal ? [{ turnId: this.options.identity.turnId, fingerprint: JSON.stringify(terminal.payload) }] : [],
      pendingRuntimeRequests: this.pendingRuntimeRequests(),
      providerRecoveryPolicy: "same_session_only",
      lastSourceSequence: this.#events.at(-1)?.sourceSeq ?? 0 };
  }
  async detachControllerForRestart() {
    this.#closed = true;
    this.#unsubscribeCoreState?.();
    this.#unsubscribeCoreState = null;
    this.#wake();
    await this.#detachPort?.(); await this.#release?.(); await this.#core?.stop();
    await this.#core?.drainPendingConnectionProcessing();
    this.#core?.retireSemanticToolCallbacks();
  }
  async #closeRefusedDispatch() {
    if (this.#process) {
      if (this.#process.child.exitCode === null && !this.#process.child.signalCode && !this.#process.isExitConfirmed?.()) {
        this.#process.child.kill("SIGTERM");
      }
      await waitForProcess(this.#process);
    } else {
      const adopted = this.options.adoptExistingRunner;
      if (!adopted) throw new Error("dot_runner_refused_offer_exit_unconfirmed");
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const verifyExit = async () => {
        if (!await adopted.isAlive()) return;
        if (timedOut) return;
        const signaled = await adopted.signal?.("SIGTERM");
        if (!signaled) {
          if (!await adopted.isAlive()) return;
          throw new Error("dot_runner_refused_offer_exit_unconfirmed");
        }
        while (!timedOut && await adopted.isAlive()) await waitPollDelay(50);
      };
      try {
        await Promise.race([
          verifyExit(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(new Error("dot_runner_refused_offer_exit_unconfirmed"));
            }, 15_000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    await this.detachControllerForRestart();
  }
  async close(input: { reason: string; force?: boolean }) {
    if (this.#closed) return;
    if (this.#dispatchRefusal) {
      return this.#refusalClose ??= this.#closeRefusedDispatch().catch(error => {
        this.#refusalClose = null;
        throw error;
      });
    }
    if (input.force) await this.interrupt();
    await this.#command("session.close", {}, `${this.codec.commandPrefix}_close`);
    await this.#command("runner.shutdown", {}, `${this.codec.commandPrefix}_shutdown`);
    await this.detachControllerForRestart();
  }
}

function withJournaledToolDescriptions(tools: readonly Readonly<Record<string, unknown>>[], savedCatalog: unknown) {
  const operations = runtimeRequestPayload(savedCatalog)?.operations;
  if (!Array.isArray(operations)) return tools;
  const descriptions = new Map<string, string>();
  for (const value of operations) {
    const operation = runtimeRequestPayload(value);
    if (typeof operation?.operationId === "string" && typeof operation.description === "string") {
      descriptions.set(operation.operationId, operation.description);
    }
  }
  return tools.map(tool => {
    const description = descriptions.get(String(tool.name ?? ""));
    return description === undefined || description === tool.description ? tool : { ...tool, description };
  });
}

function runtimeRequestPayload(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}
