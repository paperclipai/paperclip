import { AcpxRecoveryIdentityMismatch, assertAcpxProviderSessionIds } from "./recovery-identity.js";
import { admitAcpxSessionContext } from "./session-context-admission.js";
import { createKimiInstructionAdmission } from "./kimi-instructions.js";
import { kimiReadOnlyPermissionAllowed } from "./kimi-config.js";
import { createGrokLiveSteering, grokBackgroundCommandRequest, grokInterjectRequest, type GrokLiveSteering } from "./grok-live-steering.js";
import { createGrokPromptUsageCollector } from "./grok-usage.js";
import { resolveGrokDisableWebSearch } from "./grok-web-search.js";
import { resolveGrokEffort, createGrokEffortAdmission } from "./grok-effort.js";
import { createGrokSessionOpenGuard } from "./grok-session-rules.js";
import { createGrokSubagentProtocolGuard } from "./grok-subagent-protocol.js";
import { resolveClaudeEffort, createClaudeEffortAdmission } from "./claude-effort.js";
import { CLAUDE_ASYNC_TASKS_CAPABILITY } from "./claude-background-tasks.js";
import { ClaudeWorkflowTracker } from "./claude-workflows.js";
import { ClaudeProviderCycles } from "./claude-provider-turns.js";
import { createAcpxInlineImageTracker, type AcpxInlineImageTracker } from "./acp-inline-images.js";
import { createAcpxProviderBackgroundTracker, type AcpxProviderBackgroundTracker } from "./provider-background-work.js";
import { ANTIGRAVITY_MODEL_UNAVAILABLE, acpxProviderFailure, acpxTypedSessionFailureClientCapabilities, acpxTypedTerminalSessionFailure, type AcpxTerminalSessionFailure } from "./provider-failure.js";
import type { QualifiedAcpxAgent } from "./qualified-profiles.js";
import { AcpxTurnSettledError, type AcpxTurnControlMode } from "./turn-controls.js";
import type { ProviderFailure } from "../../contracts/provider-failure.generated.js";
import { createPiThinkingAdmission, resolvePiThinkingLevel } from "./pi-thinking.js";
import { usesPreconfiguredHome } from "../preconfigured-home.js";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  createAcpRuntime,
  createAgentRegistry,
  createRuntimeStore,
  encodeAcpxRuntimeHandleState,
  type AcpAgentRegistry,
  type AcpRuntime,
  type AcpRuntimeHandle,
  type AcpRuntimeOptions,
  type AcpRuntimeTurnResult,
  type AcpSessionRecord,
  type AcpSessionStore,
} from "acpx/runtime";

import type {
  AcpxPlanProposal,
  AcpxProviderCycleStream,
  AcpxRuntimeGoalCapability,
  AcpxRuntimeGoalSnapshot,
  AcpxRuntimeSteeringCapability,
  AcpxRuntimePort,
  AcpxRuntimePortIdentity,
  AcpxRuntimePortOpenOptions,
  AcpxRuntimeTurn,
} from "./runtime-host.js";
import {
  assertVerifiedAcpxProviderPlatform,
  awaitVerifiedAcpxProviderExit,
  awaitVerifiedAcpxProviderOwnership,
} from "./installation-integrity.js";
import { createAcpxPromptReceiptCollector } from "./prompt-receipts.js";
import { createAcpxEffectiveModelGate, type AcpxEffectiveModelGate, type AcpxModelStatus } from "./model-verification.js";
import { AcpxApprovalRequiredError, decideAcpxPermission } from "./permission-policy.js";
import { ACPX_CAPABILITY_PROFILES } from "./capability-profiles.js";
import { createCursorInstructionAdmission } from "./cursor-instructions.js";
import { createAcpxModeBinding } from "./provider-mode.js";
import { openAntigravityAcpRuntime } from "./antigravity-acp-runtime.js";
import { openAntigravitySwarmRuntime } from "./antigravity-swarm-runtime.js";
import { isAntigravitySwarmRoute } from "./antigravity-swarm-route.js";
import { isAcpPromptRequest, type AcpxTurnDispatchJournal } from "./turn-dispatch-journal.js";
import { assertCopilotPromptPolicy, createCopilotPolicyEnforcement, type CopilotPolicyEnforcement } from "./copilot-policy.js";
import { acpxElicitationHandler, createAcpxPermissionReplyConfirmations, withReturnedResponseDelivery, type AcpxHostExtensionRequestHandler, type AcpxHostPermissionHandler } from "./interaction-delivery.js";

const VERIFIED_COMMAND_SENTINEL = "paperclip-verified-acpx-command";
const DEFAULT_RUNTIME_CLOSE_TIMEOUT_MS = 2_000;
const MAX_ADMISSION_CLEANUP_RETRY_ATTEMPTS = 3;
const MAX_ADMISSION_CLEANUP_ATTEMPTS = 1 + MAX_ADMISSION_CLEANUP_RETRY_ATTEMPTS;
const RETAINED_ADMISSION_CLEANUP_RETRY_MIN_MS = 10;
const RETAINED_ADMISSION_CLEANUP_RETRY_MAX_MS = 100;
const PROVIDER_TERM_EXIT_TIMEOUT_MS = 2_000;
const PROVIDER_KILL_EXIT_TIMEOUT_MS = 2_000;
const PROVIDER_SHUTDOWN_SCHEDULING_MARGIN_MS = 1_000;
const MAX_LATE_RUNTIME_CLEANUP_RECONCILIATION_ATTEMPTS = 3;
// Production shutdown waits for the protocol close bound before beginning the
// sequential TERM/KILL verification windows plus a finite scheduling margin.
// Keep this exported package-local bound aligned with the complete
// implementation.
export const DEFAULT_CODEX_ACPX_RUNTIME_SHUTDOWN_BOUND_MS =
  DEFAULT_RUNTIME_CLOSE_TIMEOUT_MS +
  PROVIDER_TERM_EXIT_TIMEOUT_MS +
  PROVIDER_KILL_EXIT_TIMEOUT_MS +
  PROVIDER_SHUTDOWN_SCHEDULING_MARGIN_MS;
// A close may outlive its caller-facing wait bound. Keep every exact attempt
// owned until it settles. A handle never starts a second protocol close while
// the first remains unresolved; late failure can start bounded reconciliation
// only after the exact attempt reaches a terminal outcome.
const activeRuntimeCleanupOwners = new Set<Promise<unknown>>();
const activeCodexRuntimeCleanupOwners = new Set<Promise<unknown>>();
// Provider initialization may include a cold native app-server start on a
// minimally provisioned runner. Keep admission finite while allowing the
// qualified runtime enough time to complete that local handshake.
const SESSION_HANDSHAKE_TIMEOUT_MS = 30_000;

/**
 * Pi and Claude get the same 60 s cold session.open bound as the runner's
 * sidecar and the controller's cold admission budget. A cold Claude handshake
 * exceeded 30 s on a loaded host; a shorter inner bound would fail first.
 */
export function acpxSessionHandshakeTimeoutMs(agent: string): number {
  return agent === "pi" || agent === "claude" ? 60_000 : SESSION_HANDSHAKE_TIMEOUT_MS;
}

interface GoalAwareAcpRuntime extends AcpRuntime {
  requestExtension?(input: {
    handle: AcpRuntimeHandle;
    method: string;
    params: Record<string, unknown>;
    sessionMode?: "persistent" | "oneshot";
  }): Promise<Record<string, unknown>>;
}

interface AcpxRuntimeGoalState {
  capability: AcpxRuntimeGoalCapability | null;
  snapshot: AcpxRuntimeGoalSnapshot | null;
  revision: number;
  observedSnapshot: boolean;
}

interface AcpxRuntimeExtensionTurn {
  requestId: string;
  sessionId: string;
  controller: AbortController;
  signal: AbortSignal;
  promptStarted: Promise<void>;
  onRequest?: AcpxHostExtensionRequestHandler;
  onNotification?: AcpRuntimeOptions["onExtensionNotification"];
  onPlanProposal?: (proposal: AcpxPlanProposal) => void;
}

interface AcpxRuntimeExtensionBoundary {
  active: AcpxRuntimeExtensionTurn | null;
  sessionIds: Set<string>;
  steering: AcpxRuntimeSteeringCapability | null;
  backgroundCommand?: (sessionId: string, toolCallId: string) => void;
  /** The started turn whose first session/prompt request is not yet written. */
  promptDispatch: { turn: AcpxRuntimeExtensionTurn; journal: AcpxTurnDispatchJournal; failure?: { error: unknown } } | null;
}

const CLAUDE_STEERING_REMINDER = "<system-reminder>The user sent this message while you work. Before your next tool call, write one short message to the user that says what you understood or changed. Then continue. The person keeps only your final response of this turn; the messages before it fold away with the work. If you already answered an earlier message in this turn, put that answer into the final response again, complete. If a command moved to the background, its result arrives by itself: do not start another command only to wait for it, and do not tell the user about background commands or their notices.</system-reminder>";

function activeTurnControlRequest(agent: QualifiedAcpxAgent, mode: AcpxTurnControlMode, sessionId: string, text: string): {
  method: string;
  params: Record<string, unknown>;
  accepted(response: Record<string, unknown>): boolean;
} {
  if (agent === "claude") return {
    method: "_session/steering",
    params: {
      sessionId, prompt: [
        { type: "text", text: text.trimStart().startsWith("/") ? `Message:\n${text}` : text },
        { type: "text", text: CLAUDE_STEERING_REMINDER },
      ],
      _meta: { steering: { idleBehavior: "promptRequired", priority: "next" } },
    },
    accepted: (response) => response.outcome === "injected",
  };
  if (agent === "grok") return grokInterjectRequest(sessionId, text, `paperclip-${randomUUID()}`);
  return {
    method: mode === "steer" ? "pi/steer" : "pi/follow_up",
    params: { sessionId, message: text },
    accepted: (response) => response.accepted === true,
  };
}

/**
 * Claude Code's ExitPlanMode permission request (claude-agent-acp titles it
 * "Approve Plan" with ACP kind `switch_mode`) carries the proposed plan as
 * `toolCall.rawInput.plan`. Returns null for every other request.
 */
export function claudeExitPlanModeProposal(request: { raw?: unknown }): AcpxPlanProposal | null {
  const raw = request.raw && typeof request.raw === "object" ? request.raw as Record<string, unknown> : {};
  const toolCall = raw.toolCall && typeof raw.toolCall === "object" ? raw.toolCall as Record<string, unknown> : {};
  if (toolCall.kind !== "switch_mode") return null;
  const input = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput as Record<string, unknown> : {};
  const markdown = typeof input.plan === "string" ? input.plan.trim() : "";
  if (!markdown) return null;
  const toolCallId = typeof toolCall.toolCallId === "string" && toolCall.toolCallId.trim()
    ? toolCall.toolCallId.trim() : "claude-exit-plan-mode";
  return { toolCallId, markdown };
}

export class AcpxProviderProcessLostError extends Error {
  readonly code = "ACPX_PROVIDER_PROCESS_LOST";
  constructor(message = "The owned ACPX provider exited during its active turn") {
    super(message);
    this.name = "AcpxProviderProcessLostError";
  }
}

class AcpxRuntimeCloseTimeoutError extends Error {
  constructor() {
    super("ACPX runtime close timed out");
    this.name = "AcpxRuntimeCloseTimeoutError";
  }
}

class AcpxRuntimeCloseFinalTimeoutError extends Error {
  constructor() {
    super("ACPX runtime close remained pending after its final cleanup watch");
    this.name = "AcpxRuntimeCloseFinalTimeoutError";
  }
}

class AcpxSessionHandshakeTimeoutError extends Error {
  readonly code = "ACPX_SESSION_HANDSHAKE_TIMEOUT";

  constructor() {
    super("ACPX session handshake exceeded its admission deadline");
    this.name = "AcpxSessionHandshakeTimeoutError";
  }
}

export interface QualifiedAcpxRuntimeDependencies {
  createRuntime?: (options: AcpRuntimeOptions) => AcpRuntime;
  createRegistry?: (input: {
    overrides: Record<string, string | string[]>;
  }) => AcpAgentRegistry;
  createStore?: (input: { stateDir: string }) => AcpSessionStore;
  runtimeCloseTimeoutMs?: number;
  /** Internal test seam for the provider-session admission deadline. */
  sessionHandshakeTimeoutMs?: number;
  /** Internal test seam for verified guardian ownership transfer. */
  awaitProviderOwnership?: (child: ChildProcess) => Promise<void>;
  /** Internal test seam for independent provider-exit proof. */
  awaitProviderExit?: (child: ChildProcess) => Promise<void>;
  /** Retains autonomous cleanup ownership across the sidecar lifecycle. */
  retainCleanup?: (cleanup: Promise<void>) => void;
  /** Internal test seam for the fail-closed platform admission boundary. */
  platform?: NodeJS.Platform;
}

/**
 * Adapt the pinned ACPX library to Paperclip's admitted runtime port. The
 * executable, launch environment, and spawn cwd stay host-owned and are never
 * persisted in ACPX's session options.
 */
export async function openQualifiedAcpxRuntime(
  options: AcpxRuntimePortOpenOptions,
  dependencies: QualifiedAcpxRuntimeDependencies = {},
): Promise<AcpxRuntimePort> {
  if (options.signal?.aborted) {
    // The host may have already transferred its staged credential to this
    // pending admission before this microtask begins. No adapter resources
    // exist yet, so publish an already-complete cleanup proof before preserving
    // the caller's exact abort reason.
    options.retainFailedAdmissionCleanup(Promise.resolve());
    throw options.signal.reason;
  }
  // Verified ACPX command admission already fails closed on Windows because
  // Node cannot atomically open the provider executable with O_NOFOLLOW there.
  // Reject at the adapter boundary too: allowing a fabricated command lease to
  // start a provider would create a cleanup state that cannot guarantee both a
  // bounded sidecar exit and retained ownership of an unresponsive process
  // tree when Node cannot safely signal a verified provider process group.
  assertVerifiedAcpxProviderPlatform(dependencies.platform ?? process.platform);
  options.signal?.throwIfAborted();
  // Antigravity runs Google's pinned `agy acp` CLI directly (never through ACPX):
  // trusted `/swarm` turns use `antigravity-swarm-runtime.ts`, and ordinary turns
  // use `antigravity-acp-runtime.ts`.
  if (isAntigravitySwarmRoute(options.profile.agent, options.mode)) return openAntigravitySwarmRuntime(options);
  if (options.profile.agent === "antigravity") return openAntigravityAcpRuntime(options);
  const credentialFenceFds = options.credentialFenceFds;
  if (
    !Array.isArray(credentialFenceFds) ||
    credentialFenceFds.length !== 2 ||
    credentialFenceFds.some(
      (fd) => !Number.isSafeInteger(fd) || (fd as number) < 0,
    ) ||
    credentialFenceFds[0] === credentialFenceFds[1] ||
    typeof options.activateCredentialFenceOwner !== "function"
  ) {
    throw new Error(
      "The production ACPX runtime requires an inherited provider-lifetime fence",
    );
  }

  const preconfigured = usesPreconfiguredHome(options.launchEnvironment);
  if (preconfigured && options.profile.agent === "codex") throw new Error("preconfigured ACPX Codex cannot protect Runner state; use native Codex or isolated mode");
  const createRegistry = dependencies.createRegistry ?? createAgentRegistry;
  const createStore = dependencies.createStore ?? createRuntimeStore;
  const createRuntime = dependencies.createRuntime ?? createAcpRuntime;
  const runtimeCloseTimeoutMs =
    dependencies.runtimeCloseTimeoutMs ?? DEFAULT_RUNTIME_CLOSE_TIMEOUT_MS;
  const retainedCleanupOwners = new WeakSet<Promise<void>>();
  const retainCleanup = (cleanup: Promise<void>): void => {
    if (retainedCleanupOwners.has(cleanup)) {
      return;
    }
    retainedCleanupOwners.add(cleanup);
    dependencies.retainCleanup?.(cleanup);
    retainCodexRuntimeCleanup(cleanup);
  };
  const children = new SpawnedChildSet(
    retainCleanup,
    dependencies.awaitProviderOwnership,
    dependencies.awaitProviderExit,
  );
  const baseStore = createStore({ stateDir: options.stateDirectory });
  let failedHandshakeHandle: AcpRuntimeHandle | null = null;
  let admissionCleanup: RuntimeAdmissionCleanup | null = null;
  const rememberHandshakeHandle = (record: AcpSessionRecord): void => {
    const runtimeSessionName = record.name?.trim();
    if (
      typeof record.acpxRecordId !== "string" ||
      record.acpxRecordId.length === 0 ||
      !runtimeSessionName ||
      record.cwd !== options.cwd
    ) {
      return;
    }
    const rememberedHandle: AcpRuntimeHandle = {
      sessionKey: options.providerSessionKey,
      backend: "acpx",
      runtimeSessionName: encodeAcpxRuntimeHandleState({
        name: runtimeSessionName,
        agent: options.profile.agent,
        cwd: record.cwd,
        mode: "persistent",
        acpxRecordId: record.acpxRecordId,
        backendSessionId: record.acpSessionId,
        agentSessionId: record.agentSessionId,
      }),
      cwd: record.cwd,
      acpxRecordId: record.acpxRecordId,
      backendSessionId: record.acpSessionId,
      ...(record.agentSessionId
        ? { agentSessionId: record.agentSessionId }
        : {}),
    };
    failedHandshakeHandle = rememberedHandle;
    if (options.signal?.aborted && admissionCleanup !== null) {
      retainCleanup(
        admissionCleanup.runRetained(
          rememberedHandle,
          "ACPX runtime admission aborted",
        ),
      );
    }
  };
  // A reused session may never reinitialize its agent. Its goal capability is
  // kept beside the agent capabilities ACPX already saves, and restored with
  // them, so goal controls and Pi steering stay available after a restore.
  // `null` means the latest initialize advertised no goal support.
  let initializedGoalCapability: AcpxRuntimeGoalCapability | null | undefined;
  let connectOnOpenKey: string | null = null;
  const sessionStore: AcpSessionStore = {
    async load(sessionId) {
      if (sessionId === connectOnOpenKey) return undefined;
      const record = await baseStore.load(sessionId);
      if (record !== undefined) {
        rememberHandshakeHandle(record);
        const capabilities = objectRecord(record.agentCapabilities);
        const stored = objectRecord(capabilities._meta)[GOAL_CAPABILITY_META_KEY];
        // A session saved by ACPX 0.13.1 kept goal support in its own field.
        const legacy = stored === undefined ? await legacyGoalCapability(options.stateDirectory, record.acpxRecordId) : null;
        // Persist it under the current key on the next save.
        if (legacy && initializedGoalCapability === undefined) initializedGoalCapability = legacy;
        const goal = stored ?? legacy ?? undefined;
        applyAgentInitialize({ agentCapabilities: capabilities, ...(goal === undefined ? {} : { _meta: { goal } }) });
      }
      return record;
    },
    async save(record) {
      // ACPX has already created this runtime-owned identity before it asks
      // the store to persist it. Capture cleanup authority first so a storage
      // rejection cannot orphan the live session created by the handshake.
      rememberHandshakeHandle(record);
      await baseStore.save(withPersistedGoalCapability(record, initializedGoalCapability));
    },
  };
  const bootStartedAtMs = performance.now();
  let bootstrapActive = true;
  const emitBootSpan = (name: string, startedAtMs: number) => {
    options.onBootstrapSpan?.({
      name,
      startOffsetMs: Math.max(0, startedAtMs - bootStartedAtMs),
      durationMs: Math.max(0, performance.now() - startedAtMs),
    });
  };
  const bootRpcStartedAt = new Map<string | number, { name: string; startedAtMs: number }>();
  const observeBootstrapSpans = (direction: "inbound" | "outbound", message: unknown): void => {
    if (!bootstrapActive || !options.onBootstrapSpan) return;
    const value = objectRecord(message);
    const id = value.id;
    if (typeof id !== "string" && typeof id !== "number") return;
    if (direction === "outbound") {
      if (bootRpcStartedAt.size >= 16) return;
      if (value.method === "initialize") {
        bootRpcStartedAt.set(id, { name: "acpx.initialize", startedAtMs: performance.now() });
      } else if (value.method === "session/new" || value.method === "session/load" || value.method === "session/resume") {
        bootRpcStartedAt.set(id, { name: "acpx.session_open", startedAtMs: performance.now() });
      }
      return;
    }
    if (value.method !== undefined) return;
    const pending = bootRpcStartedAt.get(id);
    if (!pending) return;
    bootRpcStartedAt.delete(id);
    emitBootSpan(pending.name, pending.startedAtMs);
  };
  const claudePlanModeTracker = options.profile.agent === "claude" && options.readOnly === true && !preconfigured
    ? (() => {
        let confirmedPlan = false;
        const pending = new Map<string | number, "session" | "config">();
        return {
          connect() {
            confirmedPlan = false;
            pending.clear();
          },
          isConfirmedPlan() {
            return confirmedPlan;
          },
          observe(direction: "inbound" | "outbound", message: unknown) {
            const value = objectRecord(message);
            const params = objectRecord(value.params);
            if (direction === "outbound") {
              const id = value.id;
              if (typeof id !== "string" && typeof id !== "number") return;
              if (value.method === "session/new" || value.method === "session/load" || value.method === "session/resume") {
                confirmedPlan = false;
                if (pending.size < 16) pending.set(id, "session");
              } else if (value.method === "session/set_config_option") {
                if (params.configId === "mode") confirmedPlan = false;
                if (pending.size < 16) pending.set(id, "config");
              } else if (value.method === "session/set_mode") {
                confirmedPlan = false;
                if (pending.size < 16) pending.set(id, "config");
              }
              return;
            }
            if (value.method === "session/update") {
              const update = objectRecord(params.update);
              if (update.sessionUpdate === "current_mode_update" && update.currentModeId !== "plan") {
                confirmedPlan = false;
              } else if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
                const modeEntries = update.configOptions.filter(entry => objectRecord(entry).id === "mode");
                if (modeEntries.length > 0 && (modeEntries.length !== 1 || objectRecord(modeEntries[0]).currentValue !== "plan")) {
                  confirmedPlan = false;
                }
              }
              return;
            }
            const id = value.id;
            if (value.method !== undefined || (typeof id !== "string" && typeof id !== "number")) return;
            const kind = pending.get(id);
            if (!kind) return;
            pending.delete(id);
            if (value.error !== undefined) {
              confirmedPlan = false;
              return;
            }
            const result = objectRecord(value.result);
            const modeEntries = Array.isArray(result.configOptions)
              ? result.configOptions.filter(entry => objectRecord(entry).id === "mode")
              : [];
            if (modeEntries.length > 1) {
              confirmedPlan = false;
              return;
            }
            const hasConfigMode = modeEntries.length === 1;
            const configMode = hasConfigMode ? objectRecord(modeEntries[0]).currentValue : undefined;
            const reportedMode = objectRecord(result.modes).currentModeId;
            const hasReportedMode = typeof reportedMode === "string" && reportedMode.length > 0;
            if (kind === "session") {
              confirmedPlan = (hasReportedMode || hasConfigMode)
                && (!hasReportedMode || reportedMode === "plan")
                && (!hasConfigMode || configMode === "plan");
            } else if (hasReportedMode || hasConfigMode) {
              confirmedPlan = (!hasReportedMode || reportedMode === "plan")
                && (!hasConfigMode || configMode === "plan");
            }
          },
        };
      })()
    : null;
  const initializeRequests = new Set<string | number>();
  const observeAgentInitialize = (direction: "inbound" | "outbound", message: unknown): void => {
    const value = objectRecord(message);
    const id = value.id;
    if (typeof id !== "string" && typeof id !== "number") return;
    if (direction === "outbound") {
      if (value.method === "initialize" && initializeRequests.size < 16) initializeRequests.add(id);
      return;
    }
    if (value.method !== undefined || !initializeRequests.delete(id) || value.result === undefined) return;
    initializedGoalCapability = goalCapabilityFromAcpMessage({ result: value.result });
    applyAgentInitialize(value.result);
  };
  const applyAgentInitialize = (result: unknown): void => {
    const capability = goalCapabilityFromAcpMessage({ result });
    if (capability) goalState.capability = capability;
    // Only the runner-owned Pi and Claude wrappers have an admitted steering
    // contract. Never infer it from generic ACP prompt support or native-only
    // features: an unpatched Claude wrapper also advertises steering, but its
    // steer aborts the running generation.
    const metadata = objectRecord(objectRecord(objectRecord(result).agentCapabilities)._meta);
    const pi = objectRecord(metadata.paperclipPi);
    const claude = objectRecord(metadata.paperclipClaude);
    extensionBoundary.steering = options.profile.agent === "pi" && pi.version === 1
      ? { steering: pi.steering === true, queuedFollowUp: pi.queuedFollowUp === true }
      : options.profile.agent === "claude" && claude.version === 1
        ? { steering: claude.steering === true, queuedFollowUp: false }
        // Grok Build does not advertise its interject method. The admitted
        // binary is pinned by digest, so its presence is known.
        : options.profile.agent === "grok" ? { steering: true, queuedFollowUp: false } : null;
  };
  const runnerOwnedMcpServerNames = new Set(
    options.mcpServers
      .filter((server) => server.runnerOwned)
      .map((server) => server.name),
  );
  const permissionBoundary: {
    active: AbortController | null;
    hasAdmittedTurn: boolean;
    handler?: AcpxHostPermissionHandler;
  } = { active: null, hasAdmittedTurn: false };
  const extensionProfile = ACPX_CAPABILITY_PROFILES[options.profile.agent];
  const extensionRequests = new Set(extensionProfile.extensionRequests);
  const extensionNotifications = new Set(extensionProfile.extensionNotifications);
  const promptUsage = options.profile.agent === "grok" ? createGrokPromptUsageCollector() : undefined;
  const grokSteering = options.profile.agent === "grok" ? createGrokLiveSteering({
    // ACPX can cancel only its own prompt, and this turn has none.
    cancelStrayTurn: (sessionId) => {
      const input = agentProcess?.stdin;
      if (input?.writable) input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })}\n`);
    },
    backgroundCommand: (sessionId, toolCallId) => extensionBoundary.backgroundCommand?.(sessionId, toolCallId),
  }) : null;
  let agentProcess: ChildProcess | null = null;
  const promptReceipts = createAcpxPromptReceiptCollector(options.profile.agent);
  const providerCycleTurn: { active: AcpxRuntimeExtensionTurn | null } = { active: null };
  const permissionReplies = createAcpxPermissionReplyConfirmations();
  const modelGate = createAcpxEffectiveModelGate(options.profile.reportedModelId);
  // Copilot's admitted permission policy is enforced from the observed wire:
  // a violation stops the provider and refuses every later prompt.
  const copilotPolicy = options.profile.agent === "copilot"
    ? createCopilotPolicyEnforcement(options.profile.reportedModelId, (error) => {
      permissionBoundary.active?.abort(error);
      extensionBoundary.active?.controller.abort(error);
      void children.terminate().catch(() => undefined);
    })
    : null;
  const extensionBoundary: AcpxRuntimeExtensionBoundary = {
    active: null, sessionIds: new Set(), steering: null, promptDispatch: null,
  };
  const inlineImages = createAcpxInlineImageTracker(options.cwd);
  const providerBackgroundWork =
    options.profile.agent !== "claude" && options.profile.agent !== "grok"
      ? createAcpxProviderBackgroundTracker(options.profile.agent)
      : null;
  const claudeWorkflows = options.profile.agent === "claude" ? new ClaudeWorkflowTracker() : null;
  const providerCycles = options.profile.agent === "claude" ? new ClaudeProviderCycles({
    sessionId: () => extensionBoundary.sessionIds.values().next().value ?? null,
    promptActive: () => extensionBoundary.active !== null && extensionBoundary.active !== providerCycleTurn.active,
    cwd: options.cwd,
  }) : null;
  const ownsExtensionTurn = (active: AcpxRuntimeExtensionTurn, params: Record<string, unknown>): boolean =>
    extensionBoundary.active === active && !active.signal.aborted
      && (params.sessionId === undefined || (typeof params.sessionId === "string" && extensionBoundary.sessionIds.has(params.sessionId)));
  const goalState: AcpxRuntimeGoalState = {
    capability: null,
    snapshot: null,
    revision: 0,
    observedSnapshot: false,
  };
  const acceptGoalNotification = (message: unknown): void => {
    const update = goalSnapshotFromAcpMessage(message);
    if (!update.seen) return;
    const unchanged =
      goalState.observedSnapshot &&
      JSON.stringify(goalState.snapshot) === JSON.stringify(update.goal);
    goalState.observedSnapshot = true;
    goalState.snapshot = update.goal;
    if (unchanged) return;
    goalState.revision += 1;
    options.onGoalUpdate?.(
      update.goal === null ? null : structuredClone(update.goal),
    );
  };
  const commandLaunches = { count: 0, refreshConsumedCommand: options.refreshConsumedCommand };
  const modeBinding = createAcpxModeBinding(options.profile.agent, options.mode);
  const selectedPiThinkingLevel = resolvePiThinkingLevel(options.profile.agent, options.piThinkingLevel);
  const piThinking = selectedPiThinkingLevel ? createPiThinkingAdmission(selectedPiThinkingLevel, { restoring: options.resumeIdentity !== undefined }) : undefined;
  const selectedClaudeEffort = resolveClaudeEffort(options.profile.agent, options.claudeEffort);
  const selectedGrokEffort = resolveGrokEffort(options.profile.agent, options.grokEffort);
  const grokDisableWebSearch = resolveGrokDisableWebSearch(options.profile.agent, options.grokDisableWebSearch);
  const effortAdmission = selectedClaudeEffort ? createClaudeEffortAdmission(selectedClaudeEffort)
    : selectedGrokEffort ? createGrokEffortAdmission(selectedGrokEffort, options.profile.reportedModelId) : undefined;
  const instructionAdmission = options.profile.agent === "kimi"
    ? createKimiInstructionAdmission(options.systemInstructions)
    : options.profile.agent === "cursor"
    ? createCursorInstructionAdmission(options.systemInstructions)
    : null;
  const contextAdmission = instructionAdmission;
  const mcpBearerVariable = (index: number): string | undefined =>
    options.profile.agent === "claude" ? `PAPERCLIP_ACPX_MCP_BEARER_${index}` : undefined;
  const mcpBearerEnvironment = Object.fromEntries(options.mcpServers.flatMap((server, index) => {
    const name = mcpBearerVariable(index);
    return name && "url" in server ? [[name, server.bearerToken]] : [];
  }));
  const mcpBearerCredential = (index: number, bearerToken: string): string => {
    const name = mcpBearerVariable(index);
    return name ? `\${${name}}` : bearerToken;
  };
  // The agent's complete launch environment. ACPX's own environment handling
  // (credential checks, ACP terminals) keeps reading this process's environment.
  const agentEnvironment = (): Record<string, string> => ({
    ...definedEnvironment(options.launchEnvironment),
    ...(options.profile.agent === "claude"
      ? {
          ...(preconfigured ? {
            // Advertise the requested exact ID without rewriting user settings.
            ANTHROPIC_MODEL: options.profile.reportedModelId,
            ANTHROPIC_CUSTOM_MODEL_OPTION: options.profile.reportedModelId,
          } : { PAPERCLIP_ACPX_ISOLATED_CONTEXT: "1" }),
          // This URL comes from the runner-owned authenticated tool bridge,
          // never provider-supplied permission-request metadata.
          PAPERCLIP_ACPX_TASK_TOOL_BRIDGE_URL: options.mcpServers.find(
            (server): server is Extract<typeof server, { url: string }> => "url" in server && server.runnerOwned && server.name === "paperclip",
          )?.url ?? "",
          ...mcpBearerEnvironment,
        }
      : {}),
  });
  const runtimeOptions: AcpRuntimeOptions = {
    cwd: options.cwd,
    ...(instructionAdmission || modeBinding ? { protocolGuardFactory: () => {
      const instructions = instructionAdmission?.createGuard();
      const mode = modeBinding?.createGuard();
      return (direction: "inbound" | "outbound", message: unknown) => { instructions?.(direction, message); mode?.(direction, message); };
    } } : {}),
    ...(piThinking ? { protocolGuardFactory: () => piThinking.createGuard() } : {}),
    ...(options.profile.agent === "grok" ? { protocolGuardFactory: () => {
      const open = createGrokSessionOpenGuard({ rules: options.systemInstructions ?? "", model: options.profile.reportedModelId });
      const effort = effortAdmission?.createGuard();
      const subagents = createGrokSubagentProtocolGuard();
      return (direction: "inbound" | "outbound", message: unknown) => { open(direction, message); effort?.(direction, message); subagents(direction, message); };
    } } : effortAdmission ? { protocolGuardFactory: () => effortAdmission.createGuard() } : {}),
    sessionStore,
    agentRegistry: createRegistry({
      // Preserve Claude's ACP capability identity. This is metadata only: the
      // spawn callback below always launches the verified command lease.
      overrides: { [options.profile.agent]: options.profile.agent === "grok"
        ? ["/paperclip-verified/grok", "agent", "stdio"]
        : [options.profile.agent === "claude" ? "/paperclip-verified/claude-agent-acp" : VERIFIED_COMMAND_SENTINEL] },
    }),
    // ACPX does not know the Paperclip-specific mode. Exact SDK rules allow
    // admitted actions; all remaining requests keep its closed read policy.
    permissionMode: options.permissionMode === "approve-paperclip"
      ? "approve-reads"
      : options.permissionMode,
    elicitationModes: ["form"],
    ...(options.profile.agent === "grok" ? { terminal: false } : {}),
    clientCapabilities: acpxTypedSessionFailureClientCapabilities(
      options.clientCapabilities,
      providerCycles ? [CLAUDE_ASYNC_TASKS_CAPABILITY] : [],
    ),
    extensionMethods: [...new Set([...extensionRequests, ...extensionNotifications])],
    onExtensionRequest: async (method, params, context) => {
      const active = extensionBoundary.active;
      if (!extensionRequests.has(method) || !active?.onRequest || !ownsExtensionTurn(active, params) || context.signal.aborted) {
        throw new Error("ACPX extension request does not own an admitted active turn");
      }
      const signal = AbortSignal.any([active.signal, context.signal]);
      // Cursor's native extensions omit sessionId. Only after admission may
      // that omission inherit this exact prompt's ACP wire session identity.
      const boundParams = params.sessionId === undefined ? { ...params, sessionId: active.sessionId } : params;
      const onRequest = active.onRequest;
      return await withReturnedResponseDelivery(
        (responseDelivery) => abortableExtensionResult(onRequest(method, boundParams, { requestId: context.requestId, signal, responseDelivery }), signal),
        (response) => {
          signal.throwIfAborted();
          if (!ownsExtensionTurn(active, params)) throw new Error("ACPX extension request turn expired");
          return response;
        },
      );
    },
    onExtensionNotification: (method, params) => {
      const active = extensionBoundary.active;
      if (!extensionNotifications.has(method) || !active?.onNotification || !ownsExtensionTurn(active, params)) return;
      active.onNotification(method, params.sessionId === undefined ? { ...params, sessionId: active.sessionId } : params);
    },
    nonInteractivePermissions: "fail",
    permissionPolicy: {
      ...options.permissionPolicy,
      autoApprove: options.permissionPolicy.autoApprove
        ? [...options.permissionPolicy.autoApprove]
        : undefined,
      escalate: options.permissionPolicy.escalate
        ? [...options.permissionPolicy.escalate]
        : undefined,
    },
    mcpServers: options.mcpServers.map((server, index) => "command" in server ? {
      name: server.name, command: server.command, args: server.args,
      env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
    } : ({
      type: "http" as const,
      name: server.name,
      url: server.url,
      headers: [
        { name: "Authorization", value: `Bearer ${mcpBearerCredential(index, server.bearerToken)}` },
      ],
    })),
    onPermissionRequest: async (request, context) => {
      if (copilotPolicy?.violation) return { outcome: "cancel" };
      const rawSessionId = objectRecord(request.raw).sessionId;
      if (!extensionBoundary.sessionIds.has(request.sessionId)
        || (rawSessionId !== undefined && rawSessionId !== request.sessionId)) {
        return { outcome: "reject_once" };
      }
      const cycleDecision = providerCycles?.decisionFor(objectRecord(objectRecord(request.raw).toolCall).toolCallId);
      if (cycleDecision && !(await cycleDecision)) return { outcome: "cancel" };
      if ((permissionBoundary.hasAdmittedTurn && !extensionBoundary.active)
        || extensionBoundary.active?.signal.aborted || context.signal.aborted) return { outcome: "cancel" };
      if (options.profile.agent === "claude") {
        const plan = claudeExitPlanModeProposal(request);
        if (plan !== null) {
          // Paperclip owns plan approval. Record the proposal for the issue's
          // Plan document and approval gate, then decline Claude's native
          // "Ready to code?" prompt so the turn ends without implementing.
          extensionBoundary.active?.onPlanProposal?.(plan);
          return { outcome: "reject_once" };
        }
      }
      if (options.profile.agent === "kimi" && options.readOnly === true
        && !kimiReadOnlyPermissionAllowed(request, runnerOwnedMcpServerNames)) return { outcome: "reject_once" };
      const disposition = decideAcpxPermission(
        options.profile.agent,
        options.permissionMode,
        request,
        {
          runnerOwnedMcpServerNames,
          allConfiguredMcpServersAreRunnerOwned:
            options.mcpServers.length > 0 &&
            options.mcpServers.every((server) => server.runnerOwned),
        },
      );
      if (disposition === "delegate") {
        const active = permissionBoundary.active;
        const turn = extensionBoundary.active;
        const handler = permissionBoundary.handler;
        if (active && turn && handler && !active.signal.aborted && !turn.signal.aborted && !context.signal.aborted) {
          // Capture this turn's callback before awaiting. A session-lifetime
          // callback must never acquire the next turn's approval authority.
          const signal = AbortSignal.any([active.signal, turn.signal, context.signal]);
          const reply = permissionReplies.bind(request, signal);
          let decision: Awaited<ReturnType<AcpxHostPermissionHandler>>;
          try {
            decision = await handler(request, { signal, responseDelivery: reply.delivery });
          } catch (error) {
            reply.fail(new Error("ACP permission callback failed before its decision was returned"));
            throw error;
          }
          if (permissionBoundary.active !== active || extensionBoundary.active !== turn || active.signal.aborted || turn.signal.aborted || context.signal.aborted) {
            reply.select({ outcome: "cancel" });
            return { outcome: "cancel" };
          }
          const selected = decision ?? { outcome: "cancel" as const };
          reply.select(selected);
          return selected;
        }
        // This runtime has no interactive approval bridge. Stop the active
        // turn instead of asking the model to recover from an unexplained
        // denial or wait for an approval that nobody can answer.
        permissionBoundary.active?.abort(new AcpxApprovalRequiredError());
        return { outcome: "reject_once" };
      }
      return { outcome: disposition };
    },
    onAcpMessage: (direction, message) => {
      observeBootstrapSpans(direction, message);
      claudePlanModeTracker?.observe(direction, message);
      providerCycles?.observe(direction, message);
      observeAgentInitialize(direction, message);
      copilotPolicy?.observe(direction, message);
      modelGate.observe(direction, message);
      // Goal updates belong to this runtime's own ACP session, not Cursor children.
      if (direction === "inbound" && (extensionBoundary.sessionIds.size === 0
        || extensionBoundary.sessionIds.has(String(objectRecord(objectRecord(message).params).sessionId)))) {
        acceptGoalNotification(message);
        if (objectRecord(message).method === "session/update") {
          claudeWorkflows?.observe(objectRecord(objectRecord(message).params).update);
        }
      }
      permissionReplies.observe(direction, message);
      grokSteering?.observe(direction, message);
      providerBackgroundWork?.observe(direction, message);
      inlineImages.observe(direction, message);
      const active = extensionBoundary.active;
      // ACPX calls this synchronously before it writes an outbound message to
      // the provider stream, so the record is durable before the prompt leaves.
      // ACPX 0.22 swallows observer errors: keep a failed write for the turn's
      // assertActive, which ACPX calls next and which aborts the prompt write.
      const dispatch = extensionBoundary.promptDispatch;
      if (direction === "outbound" && dispatch && dispatch.turn === active && isAcpPromptRequest(message)) {
        extensionBoundary.promptDispatch = null;
        try {
          dispatch.journal.markDispatched();
        } catch (error) {
          dispatch.failure = { error };
        }
      }
      if (active && (direction === "inbound" || !active.signal.aborted)) {
        promptUsage?.observe(direction, message);
        promptReceipts?.observe(direction, message);
      }
    },
    spawnAgent: (input) => {
      // ACPX can invoke this callback after its handshake caller has already
      // been cancelled. Check at the last host-owned boundary so a late
      // handshake cannot create a provider process after authority is gone.
      options.signal?.throwIfAborted();
      options.assertWorkspaceHeld?.();
      commandLaunches.count += 1;
      // Each stdio connection starts with fresh Copilot admission state.
      copilotPolicy?.connect();
      providerBackgroundWork?.connect();
      modelGate.connect();
      bootRpcStartedAt.clear();
      claudePlanModeTracker?.connect();
      agentProcess = options.command.spawn(input.args, { ...input.options, env: agentEnvironment() }, {
        credentialFenceFds,
        activateCredentialFenceOwner: options.activateCredentialFenceOwner!,
      }) as ChildProcess;
      return children.add(agentProcess);
    },
  };
  const runtime = createRuntime(runtimeOptions) as GoalAwareAcpRuntime;
  admissionCleanup = new RuntimeAdmissionCleanup(
    runtime,
    children,
    runtimeCloseTimeoutMs,
  );

  let handle: AcpRuntimeHandle | null = null;
  const ensuredSession = Promise.resolve()
    .then(async () => {
      const expected = options.resumeIdentity;
      if (!expected) return resetAbandonedBootstrapRecord(baseStore, options.providerSessionKey);
      if (expected.acpxRecordId !== options.providerSessionKey) {
        throw new AcpxRecoveryIdentityMismatch("acpxRecordId");
      }
      const saved = await baseStore.load(options.providerSessionKey);
      if (saved) {
        assertPersistedSessionIdentity(saved, expected);
        if (saved.acpx?.reset_on_next_ensure === true) {
          throw new AcpxRecoveryIdentityMismatch("reset_on_next_ensure");
        }
        if (connectsOnOpen(options.profile.agent, saved)) connectOnOpenKey = options.providerSessionKey;
      }
    })
    .then(async () => {
      const ensureStartedAtMs = performance.now();
      const ensured = await runtime.ensureSession({
        sessionKey: options.providerSessionKey,
        ...(options.resumeIdentity ? { resumeSessionId: options.resumeIdentity.backendSessionId } : {}),
        agent: options.profile.agent,
        mode: "persistent",
        cwd: options.cwd,
        sessionOptions: {
          // Forward the requested model unchanged; verify the provider's
          // reported selection before admitting a billable prompt. Grok binds
          // its model when the native session opens and rejects any later
          // selection, so ACPX must not replay one after a load.
          ...(options.profile.agent === "grok" ? {} : { model: options.profile.reportedModelId }),
          ...(preconfigured && options.profile.agent === "claude" ? {
            allowedTools: options.mcpServers
              .filter(server => server.runnerOwned && server.name.startsWith("paperclip_runner_"))
              .map(server => `mcp__${server.name}__*`),
          } : {}),
          ...(options.systemInstructions
            ? { systemPrompt: { append: options.systemInstructions } }
            : {}),
        },
      });
      emitBootSpan("acpx.ensure_session", ensureStartedAtMs);
      return ensured;
    });
  const revealSavedRecord = () => { connectOnOpenKey = null; };
  void ensuredSession.then(revealSavedRecord, revealSavedRecord);
  const handshake = (contextAdmission || modeBinding
    ? ensuredSession.then(async (ensuredHandle) => {
        handle = ensuredHandle;
        options.signal?.throwIfAborted();
        const configStartedAtMs = performance.now();
        let ranConfigAdmission = false;
        if (contextAdmission) {
          ranConfigAdmission = true;
          await admitAcpxSessionContext(contextAdmission, {
            providerSpawned: commandLaunches.count > 0,
            load: async () => {
              // A fresh ACPX manager may reuse a saved record without spawning.
              // Its supported exact-model control forces session/load and the
              // current instruction acknowledgement before host admission.
              if (!runtime.setConfigOption) {
                throw new Error("Cold instruction admission requires exact model configuration");
              }
              await runtime.setConfigOption({
                handle: ensuredHandle, key: "model", value: options.profile.reportedModelId,
              });
              // Match runtimePort.setModel: settle ownership of the temporary
              // control connection before retiring its consumed command lease.
              await children.verifyLifetimeOwnership();
            },
            refreshCommand: async () => {
              options.signal?.throwIfAborted();
              await commandLaunches.refreshConsumedCommand?.();
            },
          });
        }
        if (modeBinding && !modeBinding.isReady()) {
          ranConfigAdmission = true;
          if (!runtime.setConfigOption) throw new Error("Provider mode admission requires native mode configuration");
          await runtime.setConfigOption({ handle: ensuredHandle, key: modeBinding.configKey, value: modeBinding.selectedMode });
          contextAdmission?.assertReady();
          modeBinding.assertReady();
          await children.verifyLifetimeOwnership();
          options.signal?.throwIfAborted();
          await commandLaunches.refreshConsumedCommand?.();
        }
        if (ranConfigAdmission) emitBootSpan("acpx.config_admission", configStartedAtMs);
        return ensuredHandle;
      }) : piThinking ? ensuredSession.then(async (ensuredHandle) => {
        handle = ensuredHandle;
        options.signal?.throwIfAborted();
        if (!piThinking.isReady()) {
          const configStartedAtMs = performance.now();
          if (!runtime.setConfigOption) throw new Error("Pi thinking admission requires native configuration");
          await runtime.setConfigOption({ handle: ensuredHandle, key: "thought_level", value: selectedPiThinkingLevel! });
          piThinking.assertReady();
          await children.verifyLifetimeOwnership();
          options.signal?.throwIfAborted();
          await commandLaunches.refreshConsumedCommand?.();
          emitBootSpan("acpx.config_admission", configStartedAtMs);
        }
        return ensuredHandle;
      }) : effortAdmission ? ensuredSession.then(async (ensuredHandle) => {
        handle = ensuredHandle;
        options.signal?.throwIfAborted();
        if (!effortAdmission.isReady()) {
          const configStartedAtMs = performance.now();
          const spawnsBeforeControl = commandLaunches.count;
          if (selectedGrokEffort) {
            if (!runtime.requestExtension) throw new Error("Grok admission requires native session inspection");
            await runtime.requestExtension({ handle: ensuredHandle, method: "_x.ai/session/info",
              params: { sessionId: requireIdentity(ensuredHandle).backendSessionId }, sessionMode: "persistent" });
          } else {
            if (!runtime.setConfigOption) throw new Error("Effort admission requires native configuration");
            await runtime.setConfigOption({ handle: ensuredHandle, key: "effort", value: selectedClaudeEffort! });
          }
          effortAdmission.assertReady();
          await children.verifyLifetimeOwnership();
          options.signal?.throwIfAborted();
          // Fresh sessions retain their initialized provider. Only a cold
          // control connection consumes another single-use launch snapshot.
          if (commandLaunches.count > spawnsBeforeControl) {
            await commandLaunches.refreshConsumedCommand?.();
          }
          emitBootSpan("acpx.config_admission", configStartedAtMs);
        }
        return ensuredHandle;
      }) : ensuredSession)
    .catch((error: unknown) => {
      // The closed code below cannot say why the provider session did not
      // start, so every ensure rejection keeps its redacted explanation. An
      // abort reason is Runner cancellation, not a provider explanation.
      const providerFailure = acpxProviderFailure(error, options.profile.agent, "startup",
        options.launchEnvironment, options.signal?.aborted !== true);
      throw classifySessionEnsureFailure(error, providerFailure);
    });
  let lateCleanup: Promise<void> | null = null;
  try {
    const boundedHandshake = boundedSessionHandshake(
      handshake,
      dependencies.sessionHandshakeTimeoutMs ?? acpxSessionHandshakeTimeoutMs(options.profile.agent),
    );
    handle = options.signal
      ? await raceRuntimeHandshakeWithAbort(boundedHandshake, options.signal)
      : await boundedHandshake;
    contextAdmission?.assertReady();
    modeBinding?.assertReady();
    piThinking?.assertReady();
    effortAdmission?.assertReady();
    // A read-only (Planning) Claude run uses Claude Code's native plan mode, so
    // the model proposes through ExitPlanMode instead of editing.
    if (options.profile.agent === "claude" && options.readOnly === true && !preconfigured && !claudePlanModeTracker?.isConfirmedPlan()) {
      if (!runtime.setConfigOption) throw new Error("Claude plan mode requires native mode configuration");
      const planModeStartedAtMs = performance.now();
      const spawnsBeforeControl = commandLaunches.count;
      await runtime.setConfigOption({ handle, key: "mode", value: "plan" });
      if (commandLaunches.count > spawnsBeforeControl) await commandLaunches.refreshConsumedCommand?.();
      emitBootSpan("acpx.plan_mode", planModeStartedAtMs);
    }
    // A provider can answer only after the verified sentinel is armed, but do
    // not admit the session until the owner has observed that exact handoff.
    const ownershipStartedAtMs = performance.now();
    await children.verifyLifetimeOwnership();
    emitBootSpan("acpx.lifetime_ownership", ownershipStartedAtMs);
    // The handshake or lifetime-ownership observation can settle in the same
    // turn as cancellation. Never admit that newly acquired authority.
    options.signal?.throwIfAborted();
    bootstrapActive = false;
  } catch (error) {
    bootstrapActive = false;
    const aborted = options.signal?.aborted === true;
    if (aborted || error instanceof AcpxSessionHandshakeTimeoutError) {
      lateCleanup = lateHandshakeCleanup(
        handshake,
        admissionCleanup,
        aborted
          ? "ACPX runtime admission aborted"
          : "ACPX session handshake completed after its admission deadline",
      );
      retainCleanup(lateCleanup);
    }
    const cleanupHandle = handle ?? failedHandshakeHandle;
    const cleanupReason = aborted
      ? "ACPX runtime admission aborted"
      : "ACPX session handshake failed";
    const cleanupErrors = await admissionCleanup.run(
      cleanupHandle,
      cleanupReason,
    );
    const retainedCleanup =
      cleanupErrors.length === 0
        ? Promise.resolve()
        : admissionCleanup.runRetained(cleanupHandle, cleanupReason);
    const cleanupProof =
      lateCleanup === null
        ? retainedCleanup
        : Promise.all([retainedCleanup, lateCleanup]).then(() => undefined);
    options.retainFailedAdmissionCleanup(cleanupProof);
    retainCleanup(cleanupProof);
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        "ACPX session handshake and runtime cleanup failed",
      );
    }
    throw error;
  }

  // Assigned by the successful handshake above. Keeping this assertion at the
  // boundary makes it impossible to construct a port from a cancelled or
  // otherwise absent ACPX session.
  if (handle === null)
    throw new Error("ACPX runtime omitted its session handle");
  try {
    return runtimePort(
      options.profile.agent,
      runtime,
      handle,
      { ...requireIdentity(handle), ...(modeBinding ? { mode: modeBinding.selectedMode } : {}), ...(selectedPiThinkingLevel ? { piThinkingLevel: selectedPiThinkingLevel } : {}), ...(selectedClaudeEffort ? { claudeEffort: selectedClaudeEffort } : {}), ...(selectedGrokEffort ? { grokEffort: selectedGrokEffort } : {}), ...(grokDisableWebSearch === undefined ? {} : { grokDisableWebSearch }) },
      baseStore,
      children,
      runtimeCloseTimeoutMs,
      goalState,
      commandLaunches,
      permissionBoundary,
      extensionBoundary,
      options.profile.agent === "copilot",
      options.profile.agent === "copilot" ? assertCopilotPromptPolicy : undefined,
      promptUsage,
      copilotPolicy,
      modelGate,
      promptReceipts,
      providerCycles && claudeWorkflows ? { cycles: providerCycles, turn: providerCycleTurn, workflows: claudeWorkflows } : null,
      grokSteering,
      inlineImages,
      providerBackgroundWork,
    );
  } catch (error) {
    const cleanupReason = "ACPX runtime identity validation failed";
    const cleanupErrors = await admissionCleanup.run(handle, cleanupReason);
    const cleanupProof =
      cleanupErrors.length === 0
        ? Promise.resolve()
        : admissionCleanup.runRetained(handle, cleanupReason);
    options.retainFailedAdmissionCleanup(cleanupProof);
    retainCleanup(cleanupProof);
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        "ACPX runtime identity validation and cleanup failed",
      );
    }
    throw error;
  }
}

function classifySessionEnsureFailure(error: unknown, providerFailure: ProviderFailure | null): Error {
  const failure = error instanceof Error ? error
    : Object.assign(new Error("ACPX session ensure rejected a non-error"), { code: "ACPX_SESSION_ENSURE_NON_ERROR" });
  const details = failure as Error & Record<string, unknown>;
  if (typeof details.code !== "string" || details.code.length === 0) {
    details.code =
      failure instanceof TypeError
        ? "ACPX_SESSION_ENSURE_TYPE_ERROR"
        : "ACPX_SESSION_ENSURE_FAILED";
  }
  // Keep a cause that an inner layer already attached.
  if (providerFailure && !Object.hasOwn(failure, "providerFailure")) {
    Object.defineProperty(failure, "providerFailure", { value: providerFailure, enumerable: false });
  }
  return failure;
}

function raceRuntimeHandshakeWithAbort<T>(
  handshake: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (operation: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      operation();
    };
    const onAbort = (): void => settle(() => reject(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    void handshake.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

function retainCodexRuntimeCleanup(cleanup: Promise<unknown>): void {
  activeCodexRuntimeCleanupOwners.add(cleanup);
  void cleanup
    .finally(() => activeCodexRuntimeCleanupOwners.delete(cleanup))
    .catch(() => undefined);
}

type RuntimeAdmissionCleanupTarget = {
  handle: AcpRuntimeHandle | null;
  reason: string;
  cleanup: Promise<void> | null;
};

class RuntimeAdmissionCleanup {
  readonly #closedHandles = new Set<string>();
  readonly #activeHandleAttempts = new Map<
    string,
    Promise<unknown | undefined>
  >();
  readonly #handleAttemptCounts = new Map<string, number>();
  readonly #registeredTargets = new Map<
    string,
    RuntimeAdmissionCleanupTarget
  >();
  readonly #targetAliases = new Map<string, string>();
  #tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly runtime: AcpRuntime,
    private readonly children: SpawnedChildSet,
    private readonly runtimeCloseTimeoutMs: number,
  ) {}

  run(handle: AcpRuntimeHandle | null, reason: string): Promise<unknown[]> {
    const targetKey = this.#resolveTargetKey(
      runtimeAdmissionCleanupTargetKey(handle),
      handle,
    );
    return this.#runAttempt(targetKey, handle, reason).then(
      ({ errors }) => errors,
    );
  }

  runRetained(handle: AcpRuntimeHandle | null, reason: string): Promise<void> {
    const rawTargetKey = runtimeAdmissionCleanupTargetKey(handle);
    const targetKey = this.#resolveTargetKey(rawTargetKey, handle);
    const existing = this.#registeredTargets.get(targetKey);
    if (existing !== undefined) {
      if (existing.handle === null) existing.handle = handle;
      else if (handle !== null) {
        existing.handle = preferRuntimeAdmissionCleanupHandle(
          existing.handle,
          handle,
        );
      }
      this.#targetAliases.set(rawTargetKey, targetKey);
      return existing.cleanup!;
    }
    const target: RuntimeAdmissionCleanupTarget = {
      handle,
      reason,
      cleanup: null,
    };
    this.#registeredTargets.set(targetKey, target);
    this.#targetAliases.set(rawTargetKey, targetKey);
    const cleanup = this.#retryRetained(targetKey, target);
    target.cleanup = cleanup;
    return cleanup;
  }

  #resolveTargetKey(
    rawTargetKey: string,
    handle: AcpRuntimeHandle | null,
  ): string {
    const aliasedTargetKey = this.#targetAliases.get(rawTargetKey);
    if (aliasedTargetKey !== undefined) return aliasedTargetKey;
    if (handle === null) return rawTargetKey;
    const recordId = nonEmptyRuntimeIdentity(handle.acpxRecordId);
    const sessionTargetKey = runtimeAdmissionCleanupSessionTargetKey(handle);
    if (recordId !== undefined) {
      const fallbackTargetKey =
        this.#targetAliases.get(sessionTargetKey) ?? sessionTargetKey;
      const fallbackHandle =
        this.#registeredTargets.get(fallbackTargetKey)?.handle;
      if (
        fallbackHandle != null &&
        nonEmptyRuntimeIdentity(fallbackHandle.acpxRecordId) === undefined &&
        sameRuntimeAdmissionCleanupOwner(fallbackHandle, handle)
      ) {
        this.#targetAliases.set(rawTargetKey, fallbackTargetKey);
        return fallbackTargetKey;
      }
      return rawTargetKey;
    }
    const compatibleRecordTargets = [
      ...this.#registeredTargets.entries(),
    ].filter(
      ([, target]) =>
        target.handle !== null &&
        nonEmptyRuntimeIdentity(target.handle.acpxRecordId) !== undefined &&
        sameRuntimeAdmissionCleanupOwner(target.handle, handle),
    );
    return compatibleRecordTargets.length === 1
      ? compatibleRecordTargets[0]![0]
      : rawTargetKey;
  }

  async #retryRetained(
    targetKey: string,
    target: RuntimeAdmissionCleanupTarget,
  ): Promise<void> {
    let runtimeTerminalError: unknown | null = null;
    let processErrors: unknown[] = [];
    let retryDelayMs = RETAINED_ADMISSION_CLEANUP_RETRY_MIN_MS;
    for (;;) {
      const attempt = await this.#runAttempt(
        targetKey,
        runtimeTerminalError === null ? target.handle : null,
        target.reason,
      );
      let runtimeError = attempt.runtimeError;
      processErrors = attempt.processErrors;
      if (attempt.pendingRuntimeClose !== undefined) {
        // The configured timeout bounds the caller-facing pass, not the exact
        // close promise. Give that exact promise one final bounded watch. A
        // late rejection can then admit the next actual close attempt, while
        // a second timeout terminalizes protocol cleanup without overlap.
        const lateOutcome = await closeOutcomeWithin(
          attempt.pendingRuntimeClose,
          this.runtimeCloseTimeoutMs,
        );
        if (lateOutcome instanceof AcpxRuntimeCloseTimeoutError) {
          runtimeTerminalError = new AcpxRuntimeCloseFinalTimeoutError();
          runtimeError = runtimeTerminalError;
        } else {
          runtimeError = lateOutcome;
        }
      }
      if (
        runtimeTerminalError === null &&
        runtimeError !== undefined &&
        (this.#handleAttemptCounts.get(targetKey) ?? 0) >=
          MAX_ADMISSION_CLEANUP_ATTEMPTS
      ) {
        runtimeTerminalError = new AggregateError(
          [runtimeError],
          `ACPX failed-admission cleanup exhausted ${MAX_ADMISSION_CLEANUP_RETRY_ATTEMPTS} retry attempts`,
        );
      }
      const runtimeNeedsRetry =
        runtimeTerminalError === null &&
        runtimeError !== undefined &&
        !this.#closedHandles.has(targetKey);
      const processNeedsRetry = processErrors.length > 0;
      if (!runtimeNeedsRetry && !processNeedsRetry) {
        if (runtimeTerminalError === null) return;
        throw runtimeTerminalError;
      }
      // Runtime close retries are bounded above, but a live provider cannot
      // be abandoned merely because its first termination passes failed.
      // Keep this retained owner active with bounded backoff until process
      // exit is observed. Once the process is gone, any terminal protocol
      // cleanup error is still reported to the owner below.
      await delay(retryDelayMs);
      retryDelayMs = Math.min(
        retryDelayMs * 2,
        RETAINED_ADMISSION_CLEANUP_RETRY_MAX_MS,
      );
    }
  }

  #runAttempt(
    targetKey: string,
    handle: AcpRuntimeHandle | null,
    reason: string,
  ): Promise<{
    errors: unknown[];
    runtimeError: unknown | undefined;
    processErrors: unknown[];
    pendingRuntimeClose?: Promise<unknown | undefined>;
  }> {
    const cleanup = this.#tail.then(async () => {
      const errors: unknown[] = [];
      let runtimeError: unknown | undefined;
      let pendingRuntimeClose: Promise<unknown | undefined> | undefined;
      if (handle !== null && !this.#closedHandles.has(targetKey)) {
        const runtimeOutcome = await this.#closeHandleWithin(
          targetKey,
          handle,
          reason,
        );
        runtimeError = runtimeOutcome.error;
        if (runtimeError !== undefined) errors.push(runtimeError);
        pendingRuntimeClose = runtimeOutcome.pendingAttempt;
      }
      const processErrors = await this.children.terminate();
      errors.push(...processErrors);
      return {
        errors,
        runtimeError,
        processErrors,
        ...(pendingRuntimeClose === undefined ? {} : { pendingRuntimeClose }),
      };
    });
    this.#tail = cleanup.then(
      () => undefined,
      () => undefined,
    );
    return cleanup;
  }

  async #closeHandleWithin(
    targetKey: string,
    handle: AcpRuntimeHandle,
    reason: string,
  ): Promise<{
    error: unknown | undefined;
    pendingAttempt?: Promise<unknown | undefined>;
  }> {
    let attempt = this.#activeHandleAttempts.get(targetKey);
    if (attempt === undefined) {
      const attemptCount = this.#handleAttemptCounts.get(targetKey) ?? 0;
      if (attemptCount >= MAX_ADMISSION_CLEANUP_ATTEMPTS) {
        return {
          error: new Error(
            `ACPX failed-admission cleanup exhausted ${MAX_ADMISSION_CLEANUP_RETRY_ATTEMPTS} retry attempts`,
          ),
        };
      }
      this.#handleAttemptCounts.set(targetKey, attemptCount + 1);
      attempt = runtimeCloseOutcome(this.runtime, {
        handle,
        reason,
        discardPersistentState: false,
      });
      this.#activeHandleAttempts.set(targetKey, attempt);
      void attempt.then((error) => {
        if (this.#activeHandleAttempts.get(targetKey) === attempt) {
          this.#activeHandleAttempts.delete(targetKey);
        }
        if (error === undefined) this.#closedHandles.add(targetKey);
      });
    }
    const error = await closeOutcomeWithin(attempt, this.runtimeCloseTimeoutMs);
    return error instanceof AcpxRuntimeCloseTimeoutError
      ? { error, pendingAttempt: attempt }
      : { error };
  }
}

function runtimeAdmissionCleanupTargetKey(
  handle: AcpRuntimeHandle | null,
): string {
  if (handle === null) return JSON.stringify(["children"]);
  const recordId = nonEmptyRuntimeIdentity(handle.acpxRecordId);
  return recordId === undefined
    ? runtimeAdmissionCleanupSessionTargetKey(handle)
    : JSON.stringify(["record", recordId]);
}

function runtimeAdmissionCleanupSessionTargetKey(
  handle: AcpRuntimeHandle,
): string {
  return JSON.stringify(["session", handle.sessionKey]);
}

function preferRuntimeAdmissionCleanupHandle(
  current: AcpRuntimeHandle,
  incoming: AcpRuntimeHandle,
): AcpRuntimeHandle {
  const currentRecordId = nonEmptyRuntimeIdentity(current.acpxRecordId);
  const incomingRecordId = nonEmptyRuntimeIdentity(incoming.acpxRecordId);
  if (
    !sameRuntimeAdmissionCleanupOwner(current, incoming) ||
    (currentRecordId !== undefined && incomingRecordId !== currentRecordId)
  ) {
    return current;
  }
  const currentAgentSessionId = nonEmptyRuntimeIdentity(current.agentSessionId);
  const incomingAgentSessionId = nonEmptyRuntimeIdentity(
    incoming.agentSessionId,
  );
  if (
    currentAgentSessionId !== undefined &&
    incomingAgentSessionId !== undefined &&
    incomingAgentSessionId !== currentAgentSessionId
  ) {
    return current;
  }
  const backendSessionId =
    nonEmptyRuntimeIdentity(incoming.backendSessionId) ??
    nonEmptyRuntimeIdentity(current.backendSessionId);
  const agentSessionId = incomingAgentSessionId ?? currentAgentSessionId;
  return {
    ...current,
    ...incoming,
    ...((incomingRecordId ?? currentRecordId) === undefined
      ? {}
      : { acpxRecordId: incomingRecordId ?? currentRecordId }),
    ...(backendSessionId === undefined ? {} : { backendSessionId }),
    ...(agentSessionId === undefined ? {} : { agentSessionId }),
  };
}

function sameRuntimeAdmissionCleanupOwner(
  current: AcpRuntimeHandle,
  incoming: AcpRuntimeHandle,
): boolean {
  return (
    current.sessionKey === incoming.sessionKey &&
    current.backend === incoming.backend &&
    current.cwd === incoming.cwd
  );
}

function nonEmptyRuntimeIdentity(
  value: string | undefined,
): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const CONNECT_ON_OPEN_AGENTS: ReadonlySet<string> = new Set(["claude", "grok"]);

function connectsOnOpen(agent: string, record: AcpSessionRecord): boolean {
  if (!CONNECT_ON_OPEN_AGENTS.has(agent)) return false;
  return record.lastPromptAt !== undefined || record.acpx?.session_origin === "resume";
}

/**
 * A fresh open has no runner-recorded provider identity, so a saved record for
 * its session key was left by an earlier bootstrap of the same session that
 * stopped before any prompt (for example a session.open the controller gave up
 * on). Its provider session was never used and may not be resumable: Claude
 * saves nothing until the first prompt. Ask ACPX to start a new session instead
 * of reusing it. A record that holds any conversation is left unchanged.
 */
export async function resetAbandonedBootstrapRecord(store: AcpSessionStore, sessionKey: string): Promise<boolean> {
  const record = await store.load(sessionKey);
  if (!record || record.acpx?.reset_on_next_ensure === true) return false;
  if (record.acpx?.session_origin === "resume") return false;
  // Only a record that provably holds no conversation qualifies.
  if (!Array.isArray(record.messages) || record.messages.length > 0 || record.lastSeq !== 0 ||
      record.lastPromptAt !== undefined) return false;
  await store.save({ ...record, acpx: { ...record.acpx, reset_on_next_ensure: true } });
  return true;
}

async function boundedSessionHandshake(
  handshake: Promise<AcpRuntimeHandle>,
  timeoutMs: number,
): Promise<AcpRuntimeHandle> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      handshake,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new AcpxSessionHandshakeTimeoutError()),
          timeoutMs,
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function lateHandshakeCleanup(
  handshake: Promise<AcpRuntimeHandle>,
  cleanup: RuntimeAdmissionCleanup,
  reason: string,
): Promise<void> {
  return handshake.then(
    (lateHandle) => cleanup.runRetained(lateHandle, reason),
    () => undefined,
  );
}

function runtimePort(
  agent: QualifiedAcpxAgent,
  runtime: GoalAwareAcpRuntime,
  handle: AcpRuntimeHandle,
  identity: AcpxRuntimePortIdentity,
  sessionStore: AcpSessionStore,
  children: SpawnedChildSet,
  runtimeCloseTimeoutMs: number,
  goalState: AcpxRuntimeGoalState,
  commandLaunches: { count: number; refreshConsumedCommand?: () => Promise<void> },
  permissionBoundary: { active: AbortController | null; hasAdmittedTurn: boolean; handler?: AcpxHostPermissionHandler },
  extensionBoundary: AcpxRuntimeExtensionBoundary,
  monitorProviderDeath: boolean,
  assertPromptPolicy?: (text: string) => void,
  promptUsage?: ReturnType<typeof createGrokPromptUsageCollector>,
  copilotPolicy?: CopilotPolicyEnforcement | null,
  modelGate?: AcpxEffectiveModelGate,
  promptReceipts?: ReturnType<typeof createAcpxPromptReceiptCollector>,
  providerCycles?: { cycles: ClaudeProviderCycles; turn: { active: AcpxRuntimeExtensionTurn | null }; workflows: ClaudeWorkflowTracker } | null,
  grokSteering?: GrokLiveSteering | null,
  inlineImages?: AcpxInlineImageTracker | null,
  providerBackgroundWork?: AcpxProviderBackgroundTracker | null,
): AcpxRuntimePort {
  extensionBoundary.sessionIds = new Set([identity.backendSessionId]);
  let cycleStream: AcpxProviderCycleStream | null = null;
  let extensionControls: Promise<void> = Promise.resolve();
  extensionBoundary.backgroundCommand = (sessionId, toolCallId) => {
    if (!extensionBoundary.active || extensionBoundary.active.signal.aborted) return;
    void runtime.requestExtension?.({
      handle, ...grokBackgroundCommandRequest(sessionId, toolCallId), sessionMode: "persistent",
    }).catch(() => undefined);
  };
  const controlActiveTurn = (mode: AcpxTurnControlMode, text: string, requestId: string): Promise<void> => {
    const active = extensionBoundary.active;
    const supported = mode === "steer"
      ? extensionBoundary.steering?.steering : extensionBoundary.steering?.queuedFollowUp;
    if (!supported || !runtime.requestExtension) {
      return Promise.reject(new Error("ACPX extension control does not own a supported active turn"));
    }
    if (!active || active.requestId !== requestId || active.signal.aborted) {
      return Promise.reject(new AcpxTurnSettledError());
    }
    if (!text.trim() || Buffer.byteLength(text, "utf8") > 65_536 || text.includes("\0")) {
      return Promise.reject(new Error("ACPX extension control message is invalid"));
    }
    const send = async (): Promise<void> => {
      await abortableExtensionResult(active.promptStarted, active.signal);
      active.signal.throwIfAborted();
      if (extensionBoundary.active !== active) throw new Error("ACPX extension control turn expired");
      const control = activeTurnControlRequest(agent, mode, identity.backendSessionId, text);
      const response = await abortableExtensionResult(runtime.requestExtension!({
        handle, method: control.method, params: control.params, sessionMode: "persistent",
      }), active.signal).catch((error: unknown) => {
        if (grokSteering?.turnAnswered()) throw new AcpxTurnSettledError();
        throw error;
      });
      if (grokSteering?.turnAnswered()) throw new AcpxTurnSettledError();
      active.signal.throwIfAborted();
      if (extensionBoundary.active !== active) throw new Error("ACPX extension control turn expired");
      if (response.outcome === "promptRequired") throw new AcpxTurnSettledError();
      if (!control.accepted(response)) throw new Error("ACPX extension control was not acknowledged");
      grokSteering?.steered();
    };
    const delivery = extensionControls.then(send);
    // Preserve caller ordering without letting one rejection deadlock later calls.
    extensionControls = delivery.catch(() => undefined);
    return delivery;
  };
  type RuntimeCloseAttempt = {
    readonly outcome: Promise<unknown | null>;
    readonly reconciliationGeneration: number;
    readonly origin:
      | { readonly kind: "external" }
      | {
          readonly kind: "reconciliation";
          readonly generation: number;
          readonly attemptNumber: number;
        };
    pendingExternalIntent: boolean;
  };
  let runtimeClosed = false;
  let runtimeShutdown: Promise<unknown | null> | undefined;
  let providerProcessLost = false;
  let runtimeCloseAttempt: RuntimeCloseAttempt | undefined;
  let lateReconciliationOwner: Promise<void> | undefined;
  // Each independently observed late failure receives a bounded reconciliation
  // budget. Exhausting retries for an older generation must not prevent a newer
  // late failure from acquiring its own recovery owner.
  let lateReconciliationAttemptGeneration = 0;
  let lateReconciliationAttempts = 0;
  let lateFailureGeneration = 0;
  let reconciledLateFailureGeneration = 0;
  const watchedReleasedAttempts = new Set<RuntimeCloseAttempt>();

  const hasUnreconciledLateFailure = (): boolean =>
    reconciledLateFailureGeneration < lateFailureGeneration;

  const consumePendingExternalIntent = (
    attempt: RuntimeCloseAttempt,
    failed: boolean,
  ): boolean => {
    const pending = attempt.pendingExternalIntent;
    attempt.pendingExternalIntent = false;
    return (
      pending &&
      failed &&
      attempt.origin.kind === "reconciliation" &&
      attempt.origin.attemptNumber >=
        MAX_LATE_RUNTIME_CLEANUP_RECONCILIATION_ATTEMPTS
    );
  };

  const scheduleLateFailureReconciliation = (): void => {
    if (
      runtimeCloseAttempt ||
      lateReconciliationOwner ||
      !hasUnreconciledLateFailure()
    ) {
      return;
    }
    if (lateReconciliationAttemptGeneration !== lateFailureGeneration) {
      lateReconciliationAttemptGeneration = lateFailureGeneration;
      lateReconciliationAttempts = 0;
    }
    if (
      lateReconciliationAttempts >=
      MAX_LATE_RUNTIME_CLEANUP_RECONCILIATION_ATTEMPTS
    ) {
      return;
    }
    const attemptGeneration = lateFailureGeneration;
    const attemptNumber = lateReconciliationAttempts + 1;
    lateReconciliationAttempts = attemptNumber;
    let retry = false;
    const reconciliation = closeRuntime({
      reason: `ACPX late protocol cleanup reconciliation ${attemptNumber}`,
      reconciliation: {
        generation: attemptGeneration,
        attemptNumber,
      },
    }).then(
      () => {
        if (hasUnreconciledLateFailure()) {
          retry =
            lateFailureGeneration === attemptGeneration &&
            attemptNumber < MAX_LATE_RUNTIME_CLEANUP_RECONCILIATION_ATTEMPTS;
        }
      },
      () => {
        retry =
          lateFailureGeneration === attemptGeneration &&
          attemptNumber < MAX_LATE_RUNTIME_CLEANUP_RECONCILIATION_ATTEMPTS;
      },
    );
    const owner = reconciliation.finally(() => {
      if (lateReconciliationOwner === owner)
        lateReconciliationOwner = undefined;
      if (retry || hasUnreconciledLateFailure()) {
        queueMicrotask(scheduleLateFailureReconciliation);
      }
    });
    lateReconciliationOwner = owner;
    retainRuntimeCleanupOwner(owner);
  };

  const watchPendingAttempt = (
    attempt: RuntimeCloseAttempt,
    processCleanupSucceeded: boolean,
  ): void => {
    if (watchedReleasedAttempts.has(attempt)) return;
    watchedReleasedAttempts.add(attempt);
    void attempt.outcome.then((error) => {
      watchedReleasedAttempts.delete(attempt);
      if (runtimeCloseAttempt === attempt) runtimeCloseAttempt = undefined;
      const renewForExternalIntent = consumePendingExternalIntent(
        attempt,
        error !== null || !processCleanupSucceeded,
      );
      if (renewForExternalIntent) lateFailureGeneration += 1;
      if (error === null) {
        if (processCleanupSucceeded) {
          reconciledLateFailureGeneration = Math.max(
            reconciledLateFailureGeneration,
            attempt.reconciliationGeneration,
          );
          runtimeClosed = !hasUnreconciledLateFailure();
          if (runtimeClosed) void shutdownClosedRuntime();
        }
        scheduleLateFailureReconciliation();
        return;
      }
      // A newer successful close cannot erase an older outcome that had not
      // settled yet. Re-open cleanup state and autonomously create a bounded
      // reconciliation generation so the late failure is not suppression-only.
      // An autonomous failure remains charged to the budget of the generation
      // that created it. If external callers coalesced onto the exhausted final
      // attempt, their single batched intent creates exactly one new generation;
      // joins on earlier attempts are satisfied by the remaining same-generation
      // retries.
      if (attempt.origin.kind === "external") {
        lateFailureGeneration += 1;
      }
      runtimeClosed = false;
      scheduleLateFailureReconciliation();
    });
  };

  const shutdownClosedRuntime = (): Promise<unknown | null> => {
    runtimeShutdown ??= boundedCloseOutcome(ownedRuntimeShutdownOutcome(runtime), runtimeCloseTimeoutMs);
    return runtimeShutdown;
  };

  async function closeRuntime(input: {
    reason: string;
    reconciliation?: {
      generation: number;
      attemptNumber: number;
    };
  }): Promise<void> {
    extensionBoundary.active?.controller.abort(new Error("ACPX runtime is closing"));
    if (runtimeClosed) {
      const shutdownError = await shutdownClosedRuntime();
      if (shutdownError !== null) {
        throw new AggregateError([shutdownError], "ACPX runtime and provider cleanup failed");
      }
      return;
    }
    if (
      runtimeCloseAttempt?.origin.kind === "reconciliation" &&
      input.reconciliation === undefined
    ) {
      // Preserve the attempt's autonomous origin while remembering that one or
      // more external callers requested a fresh cleanup observation. The exact
      // outcome consumes this bit, so coalesced callers cannot mint generations
      // independently.
      runtimeCloseAttempt.pendingExternalIntent = true;
    }
    if (!runtimeCloseAttempt) {
      // A close can reconcile only failures already known when its protocol
      // attempt begins. A released older attempt may reject while this one is
      // in flight; that later generation must trigger a subsequent close.
      runtimeCloseAttempt = {
        outcome: ownedRuntimeCloseOutcome(runtime, handle, input.reason),
        reconciliationGeneration:
          input.reconciliation?.generation ?? lateFailureGeneration,
        origin:
          input.reconciliation === undefined
            ? { kind: "external" }
            : {
                kind: "reconciliation",
                generation: input.reconciliation.generation,
                attemptNumber: input.reconciliation.attemptNumber,
              },
        pendingExternalIntent: false,
      };
    }
    const observedAttempt = runtimeCloseAttempt;
    const processCleanup = terminateChildrenAfterCloseBound(
      observedAttempt.outcome,
      children,
      runtimeCloseTimeoutMs,
    );
    // The caller may stop waiting, but the exact ACPX protocol cleanup stays
    // owned and remains this handle's sole close attempt until it settles.
    // Provider termination still proceeds at the deadline.
    const [closeError, processErrors] = await Promise.all([
      boundedCloseOutcome(observedAttempt.outcome, runtimeCloseTimeoutMs),
      processCleanup,
    ]);
    if (closeError instanceof AcpxRuntimeCloseTimeoutError) {
      watchPendingAttempt(observedAttempt, processErrors.length === 0);
    } else {
      if (
        consumePendingExternalIntent(
          observedAttempt,
          closeError !== null || processErrors.length > 0,
        )
      ) {
        lateFailureGeneration += 1;
      }
      if (runtimeCloseAttempt === observedAttempt) {
        runtimeCloseAttempt = undefined;
      }
    }
    if (processErrors.length === 0 && closeError === null) {
      reconciledLateFailureGeneration = Math.max(
        reconciledLateFailureGeneration,
        observedAttempt.reconciliationGeneration,
      );
      runtimeClosed = !hasUnreconciledLateFailure();
    } else {
      runtimeClosed = false;
    }
    const shutdownError = runtimeClosed ? await shutdownClosedRuntime() : null;
    scheduleLateFailureReconciliation();
    if (closeError !== null || processErrors.length > 0 || shutdownError !== null) {
      const errors = [closeError, ...processErrors, shutdownError].filter(
        (error): error is unknown => error !== null,
      );
      throw new AggregateError(
        errors,
        "ACPX runtime and provider cleanup failed",
      );
    }
  }

  const port: AcpxRuntimePort = {
    async identity() {
      return structuredClone(identity);
    },
    async getStatus() {
      const status = await persistedRuntimeStatus(sessionStore, handle, identity);
      return {
        ...status,
        ...(promptUsage ? { terminalPromptUsage: promptUsage.snapshot() } : {}),
        ...promptReceipts?.statusFields(),
      };
    },
    steeringCapability() {
      return extensionBoundary.steering === null ? null : structuredClone(extensionBoundary.steering);
    },
    steerActiveTurn: (text, requestId) => controlActiveTurn("steer", text, requestId),
    queueFollowUp: (text, requestId) => controlActiveTurn("follow_up", text, requestId),
    goalCapability() {
      return goalState.capability === null
        ? null
        : structuredClone(goalState.capability);
    },
    backgroundTaskState() {
      if (
        providerProcessLost ||
        runtimeClosed ||
        runtimeCloseAttempt !== undefined ||
        extensionBoundary.active !== null
      ) {
        return null;
      }
      if (agent === "claude") {
        return providerCycles?.cycles.backgroundTasks() ?? null;
      }
      if (agent === "grok") {
        return grokSteering && !grokSteering.hasBackgroundedWork() ? { live: 0 } : null;
      }
      if (agent === "copilot" && copilotPolicy?.violation) {
        return null;
      }
      if (providerBackgroundWork && !providerBackgroundWork.isQuiet()) {
        return null;
      }
      return { live: 0 };
    },
    providerCycles() {
      providerCycles?.cycles.subscribe();
      return cycleStream;
    },
    providerTurnsAvailable() {
      return providerCycles !== null && providerCycles !== undefined && !providerCycles.cycles.retired
        && !providerProcessLost && !runtimeClosed && !runtimeCloseAttempt;
    },
    goalSnapshot() {
      return goalState.snapshot === null
        ? null
        : structuredClone(goalState.snapshot);
    },
    async controlGoal(action, objective) {
      const capability = goalState.capability;
      if (!capability || !capability.actions.includes(action)) {
        throw new Error(`ACPX session goal action ${action} is unavailable`);
      }
      if (!runtime.requestExtension) {
        throw new Error("ACPX runtime does not expose extension requests");
      }
      const revisionBeforeControl = goalState.revision;
      await runtime.requestExtension({
        handle,
        method: capability.controlMethod,
        params: {
          sessionId: identity.agentSessionId,
          action,
          ...(action === "set" ? { objective } : {}),
        },
        sessionMode: "persistent",
      });
      const shouldRepairMissingSetSnapshot =
        action === "set" &&
        Boolean(objective?.trim()) &&
        goalState.snapshot === null;
      const shouldRepairStaleClearSnapshot =
        action === "clear" && goalState.snapshot !== null;
      if (
        goalState.revision === revisionBeforeControl ||
        shouldRepairMissingSetSnapshot ||
        shouldRepairStaleClearSnapshot
      ) {
        const now = Date.now();
        if (action === "set" && objective?.trim()) {
          goalState.snapshot = {
            objective: objective.trim(),
            status: "active",
            createdAt: now,
            updatedAt: now,
          };
        } else if (
          (action === "pause" || action === "resume") &&
          goalState.snapshot
        ) {
          goalState.snapshot = {
            ...goalState.snapshot,
            status: action === "pause" ? "paused" : "active",
            updatedAt: now,
          };
        } else if (action === "clear") {
          goalState.snapshot = null;
        }
        goalState.revision += 1;
      }
      return goalState.snapshot === null
        ? null
        : structuredClone(goalState.snapshot);
    },
    ...(runtime.setConfigOption
      ? {
          async setModel(model: string) {
            // A restored handle can be lazy: selecting the pinned model may
            // launch its first provider before any prompt. Admit that spawn
            // only for this control call, and verify ownership before return.
            const finishOwnershipAdmission =
              children.beginLifetimeOwnershipAdmission();
            const spawnsBeforeControl = commandLaunches.count;
            try {
              await runtime.setConfigOption?.({
                handle,
                key: "model",
                value: model,
              });
            } finally {
              await finishOwnershipAdmission();
            }
            // Cold ACP config calls open and close a temporary connection.
            // A later prompt needs a newly verified single-use launch snapshot.
            if (commandLaunches.count > spawnsBeforeControl) {
              await commandLaunches.refreshConsumedCommand?.();
            }
          },
        }
      : {}),
    startTurn(input) {
      copilotPolicy?.assertActive();
      if (providerProcessLost) throw new AcpxProviderProcessLostError();
      assertPromptPolicy?.(input.text);
      if (extensionBoundary.active) throw new Error("ACPX runtime already has an active turn");
      // Record the turn before any provider work can send its prompt.
      const dispatchJournal = input.dispatchJournal?.markReceived() ? input.dispatchJournal : null;
      const approval = new AbortController();
      const controller = new AbortController();
      const providerDeath = new AbortController();
      const extensionTurn: AcpxRuntimeExtensionTurn = {
        requestId: input.requestId, sessionId: identity.backendSessionId, controller,
        signal: input.signal ? AbortSignal.any([controller.signal, input.signal, approval.signal]) : AbortSignal.any([controller.signal, approval.signal]),
        promptStarted: Promise.resolve(),
        onRequest: input.onExtensionRequest, onNotification: input.onExtensionNotification,
        onPlanProposal: input.onPlanProposal,
      };
      extensionBoundary.active = extensionTurn;
      const promptDispatch: AcpxRuntimeExtensionBoundary["promptDispatch"] = dispatchJournal ? { turn: extensionTurn, journal: dispatchJournal } : null;
      extensionBoundary.promptDispatch = promptDispatch;
      promptUsage?.begin(input.requestId, identity.backendSessionId);
      promptReceipts?.begin(input.requestId, identity.backendSessionId);
      grokSteering?.begin(identity.backendSessionId);
      inlineImages?.begin(identity.backendSessionId);
      // A guardian can outlive the provider while ACP awaits a callback.
      // Native exit or a typed ACP agent disconnect retires this turn; losing
      // the controller connection must preserve deliverable input instead.
      // Cleanup still requires the independent provider-only lifetime proof.
      const retireProviderTurn = (error = new AcpxProviderProcessLostError()): void => {
        providerProcessLost = true;
        providerDeath.abort(error);
        approval.abort(error);
        controller.abort(error);
      };
      const stopWatchingProviderExit = !monitorProviderDeath
        ? () => undefined
        : children.watchProviderExit(() => {
          if (!runtimeCloseAttempt && !runtimeClosed && !extensionTurn.signal.aborted && extensionBoundary.active === extensionTurn) {
            retireProviderTurn();
          }
        });
      const releaseExtensionTurn = (): void => {
        stopWatchingProviderExit();
        controller.abort(new Error("ACPX extension turn expired"));
        if (extensionBoundary.active === extensionTurn) extensionBoundary.active = null;
        if (extensionBoundary.promptDispatch?.turn === extensionTurn) extensionBoundary.promptDispatch = null;
      };
      permissionBoundary.hasAdmittedTurn = true;
      permissionBoundary.active = approval;
      permissionBoundary.handler = input.onPermissionRequest;
      const finishOwnershipAdmission =
        children.beginLifetimeOwnershipAdmission();
      let turn: AcpxRuntimeTurn;
      try {
        turn = runtime.startTurn({
          handle,
          text: input.text,
          mode: "prompt",
          requestId: input.requestId,
          signal: input.signal
            ? AbortSignal.any([input.signal, approval.signal])
            : approval.signal,
          ...(input.onElicitation
            ? { onElicitation: acpxElicitationHandler(input.onElicitation) }
            : {}),
          assertActive: () => {
            if (promptDispatch?.failure) throw promptDispatch.failure.error;
            copilotPolicy?.assertActive();
            modelGate?.assertActive();
          },
        });
      } catch (error) {
        releaseExtensionTurn();
        if (permissionBoundary.active === approval) { permissionBoundary.active = null; permissionBoundary.handler = undefined; }
        void finishOwnershipAdmission().catch(() => undefined);
        throw error;
      }
      const guarded = turnWithVerifiedLifetimeOwnership(turn, finishOwnershipAdmission);
      const promptStarted = abortableExtensionResult(guarded.promptStarted, providerDeath.signal);
      void promptStarted.catch(() => undefined);
      extensionTurn.promptStarted = promptStarted;
      const result = abortableExtensionResult(guarded.result, providerDeath.signal).then(
        (settled) => {
          copilotPolicy?.assertActive();
          const value = typedTerminalTurnResult(settled, input.onTerminalSessionFailure);
          if (monitorProviderDeath && value.status === "failed"
            && (value.error?.code === "AGENT_DISCONNECTED" || value.error?.detailCode === "AGENT_DISCONNECTED")) {
            // ACP can terminalize before the independent exit observer runs.
            // Retire callbacks and the session before finally removes the
            // observer, so a late answer cannot admit another native turn.
            retireProviderTurn(new AcpxProviderProcessLostError("The owned ACPX provider disconnected during its active turn"));
          }
          approval.signal.throwIfAborted();
          // ACPX may resolve its own permission policy before invoking the
          // host callback. Keep that typed denial on the same runner outcome.
          if (value.status === "failed" && value.error?.code === "PERMISSION_PROMPT_UNAVAILABLE") {
            throw new AcpxApprovalRequiredError();
          }
          return value;
        },
        (error: unknown) => { copilotPolicy?.assertActive(); approval.signal.throwIfAborted(); throw error; },
      ).finally(() => {
        releaseExtensionTurn();
        if (permissionBoundary.active === approval) { permissionBoundary.active = null; permissionBoundary.handler = undefined; approval.abort(); }
      });
      void result.catch(() => undefined);
      return {
        ...guarded,
        promptStarted,
        result,
        cancel: (input) => {
          controller.abort(new Error("ACPX extension turn cancelled"));
          return guarded.cancel(input);
        },
        closeStream: (input) => {
          controller.abort(new Error("ACPX extension stream closed"));
          return guarded.closeStream(input);
        },
        events: (async function* () {
          const iterator = guarded.events[Symbol.asyncIterator]();
          let yieldedTextChunkCount = 0;
          try {
            for (;;) {
              const next = await abortableExtensionResult(iterator.next(), providerDeath.signal);
              if (next.done) break;
              approval.signal.throwIfAborted();
              if (inlineImages) {
                for (const imageEvent of await inlineImages.drainReady(yieldedTextChunkCount)) {
                  yield imageEvent;
                }
              }
              if (grokSteering) yield* grokSteering.takeReads();
              yield next.value;
              if (next.value.type === "text_delta" && next.value.stream !== "thought") {
                yieldedTextChunkCount += 1;
              }
            }
            if (inlineImages) {
              for (const imageEvent of await inlineImages.drainRemaining()) {
                yield imageEvent;
              }
            }
          } catch (error) {
            approval.signal.throwIfAborted();
            throw error;
          } finally {
            // A broken provider may never release its iterator. Observe its
            // eventual close without delaying the failed turn's publication.
            void iterator.return?.().catch(() => undefined);
          }
          approval.signal.throwIfAborted();
          // Copilot's transport can end its event iterator before independent
          // provider-exit proof settles the pending permission and turn result.
          // Do not publish a successful stream end while that turn still owns
          // an unanswered callback or an unreported failure.
          if (monitorProviderDeath) await result;
        })(),
      };
    },
    close: (input) => {
      providerCycles?.cycles.close();
      providerCycles?.workflows.dispose();
      return closeRuntime(input);
    },
  };
  if (providerCycles) {
    const { cycles, turn: cycleTurn, workflows } = providerCycles;
    let started: string | null = null;
    let approval: AbortController | null = null;
    const release = (): void => {
      const extensionTurn = cycleTurn.active;
      const adopted = approval;
      cycleTurn.active = null;
      approval = null;
      if (!extensionTurn || !adopted) return;
      extensionTurn.controller.abort(new Error("ACPX provider turn expired"));
      if (extensionBoundary.active === extensionTurn) extensionBoundary.active = null;
      if (permissionBoundary.active === adopted) {
        permissionBoundary.active = null;
        permissionBoundary.handler = undefined;
        adopted.abort();
      }
    };
    children.watchProviderExit(() => {
      if (cycleTurn.active) providerProcessLost = true;
      cycles.lost();
      workflows.dispose();
    });
    cycleStream = {
      async next() {
        const item = await cycles.next();
        if (item?.type === "started") started = item.requestId;
        else if (item?.type !== "event") release();
        return item;
      },
      adopt(binding) {
        if (started === null || extensionBoundary.active || providerProcessLost || runtimeClosed || runtimeCloseAttempt) return false;
        approval = new AbortController();
        const controller = new AbortController();
        const extensionTurn: AcpxRuntimeExtensionTurn = {
          requestId: started, sessionId: identity.backendSessionId, controller,
          signal: AbortSignal.any([controller.signal, approval.signal]), promptStarted: Promise.resolve(),
          onPlanProposal: binding.onPlanProposal,
        };
        cycleTurn.active = extensionTurn;
        extensionBoundary.active = extensionTurn;
        permissionBoundary.hasAdmittedTurn = true;
        permissionBoundary.active = approval;
        permissionBoundary.handler = binding.onPermissionRequest;
        cycles.adopt(binding.busy);
        return true;
      },
      drop: () => cycles.drop(),
      cancel: () => cycles.cancel(),
      decisionFor: (toolCallId) => cycles.decisionFor(toolCallId),
      onWorkflow: (publish) => workflows.subscribe(publish),
    };
  }
  return port;
}

function turnWithVerifiedLifetimeOwnership(
  turn: AcpxRuntimeTurn,
  finishOwnershipAdmission: () => Promise<void>,
): AcpxRuntimeTurn {
  // A persisted ACPX session can be loaded without starting an agent process.
  // Keep the narrowly scoped turn admission open until either the provider has
  // accepted the prompt or the turn has already terminalized. The synchronous
  // stable-empty seal in SpawnedChildSet then rejects every later spawn.
  const reachedAdmissionBoundary = Promise.race([
    turn.promptStarted.then(
      () => undefined,
      () => undefined,
    ),
    turn.result.then(
      () => undefined,
      () => undefined,
    ),
  ]);
  const ownershipVerified = reachedAdmissionBoundary.then(() =>
    finishOwnershipAdmission(),
  );
  void ownershipVerified.catch(() => undefined);
  const promptStarted = ownershipVerified.then(() => turn.promptStarted);
  const result = ownershipVerified.then(() => turn.result);
  // Some consumers (including the sidecar) drain events and await the result
  // without awaiting this optional admission signal. Observe its rejection
  // immediately so a failed cold start cannot terminate the host process as an
  // unhandled rejection. Keep the original rejected promise for consumers.
  void promptStarted.catch(() => undefined);
  // Event drains can fail before their caller reaches the result promise.
  void result.catch(() => undefined);
  return {
    requestId: turn.requestId,
    promptStarted,
    events: eventsAfterLifetimeOwnership(turn.events, ownershipVerified),
    result,
    cancel: (input) => turn.cancel(input),
    closeStream: (input) => turn.closeStream(input),
  };
}

async function* eventsAfterLifetimeOwnership<T>(
  events: AsyncIterable<T>,
  ownershipVerified: Promise<void>,
): AsyncIterable<T> {
  await ownershipVerified;
  yield* events;
}

function assertPersistedSessionIdentity(record: AcpSessionRecord, identity: AcpxRuntimePortIdentity): void {
  assertAcpxProviderSessionIds(identity, {
    acpxRecordId: record.acpxRecordId,
    backendSessionId: record.acpSessionId,
    agentSessionId: nonEmptyRuntimeIdentity(record.agentSessionId) ?? record.acpSessionId,
  });
}

async function persistedRuntimeStatus(
  sessionStore: AcpSessionStore,
  handle: AcpRuntimeHandle,
  identity: AcpxRuntimePortIdentity,
): Promise<AcpxModelStatus> {
  const recordId = handle.acpxRecordId ?? handle.sessionKey;
  const record = await sessionStore.load(recordId);
  if (!record) {
    throw Object.assign(
      new Error("The pinned ACPX runtime omitted its persisted session record"),
      { code: "ACPX_PERSISTED_SESSION_MISSING" },
    );
  }
  assertPersistedSessionIdentity(record, identity);
  const currentModelId = record.acpx?.current_model_id;
  const availableModelIds = record.acpx?.available_models;
  return {
    summary: [
      `session=${record.acpxRecordId}`,
      `backendSessionId=${record.acpSessionId}`,
      `agentSessionId=${identity.agentSessionId}`,
      record.closed === true ? "closed" : "open",
    ].join(" "),
    acpxRecordId: record.acpxRecordId,
    backendSessionId: record.acpSessionId,
    agentSessionId: identity.agentSessionId,
    lastRequestId: record.lastRequestId,
    requestTokenUsage: structuredClone(record.request_token_usage ?? {}),
    promptMessageIds: (record.messages ?? []).flatMap(message => typeof message === "object" && message !== null && "User" in message ? [message.User.id] : []),
    usageCost: structuredClone(record.cumulative_cost),
    ...(currentModelId === undefined && !availableModelIds?.length
      ? {}
      : {
          models: {
            ...(currentModelId === undefined ? {} : { currentModelId }),
            availableModelIds: availableModelIds ? [...availableModelIds] : [],
          },
        }),
  };
}

function runtimeCloseOutcome(
  runtime: AcpRuntime,
  input: Parameters<AcpRuntime["close"]>[0],
): Promise<unknown | undefined> {
  return Promise.resolve()
    .then(() => runtime.close(input))
    .then(
      () => undefined,
      (error: unknown) => error,
    );
}

async function closeOutcomeWithin(
  closeOutcome: Promise<unknown | undefined>,
  timeoutMs: number,
): Promise<unknown | undefined> {
  const boundedTimeoutMs = Math.max(1, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutOutcome = new Promise<Error>((resolve) => {
    timer = setTimeout(
      () => resolve(new AcpxRuntimeCloseTimeoutError()),
      boundedTimeoutMs,
    );
  });
  const outcome = await Promise.race([closeOutcome, timeoutOutcome]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

function ownedRuntimeCloseOutcome(
  runtime: AcpRuntime,
  handle: AcpRuntimeHandle,
  reason: string,
): Promise<unknown | null> {
  const cleanup = Promise.resolve()
    .then(() =>
      runtime.close({ handle, reason, discardPersistentState: false }),
    )
    .then(
      () => null,
      (error: unknown) => error,
    );
  return retainRuntimeCleanupOwner(cleanup);
}

function ownedRuntimeShutdownOutcome(runtime: AcpRuntime): Promise<unknown | null> {
  return retainRuntimeCleanupOwner(
    Promise.resolve()
      .then(() => runtime.shutdown?.())
      .then(
        () => null,
        (error: unknown) => error,
      ),
  );
}

function retainRuntimeCleanupOwner<T>(cleanup: Promise<T>): Promise<T> {
  activeRuntimeCleanupOwners.add(cleanup);
  void cleanup
    .finally(() => activeRuntimeCleanupOwners.delete(cleanup))
    .catch(() => undefined);
  return cleanup;
}

async function terminateChildrenAfterCloseBound(
  closeOutcome: Promise<unknown | null>,
  children: SpawnedChildSet,
  timeoutMs: number,
): Promise<unknown[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closeOutcome.then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(1, Math.floor(timeoutMs)));
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return await children.terminate();
}

async function boundedCloseOutcome(
  closeOutcome: Promise<unknown | null>,
  timeoutMs: number,
): Promise<unknown | null> {
  const boundedTimeoutMs = Math.max(1, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    closeOutcome.then((error) => ({ error })),
    new Promise<{ error: unknown }>((resolve) => {
      timer = setTimeout(
        () => resolve({ error: new AcpxRuntimeCloseTimeoutError() }),
        boundedTimeoutMs,
      );
      timer.unref();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return outcome.error;
}

function delay(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs));
}

type ProviderExitOutcome = { exited: true } | { exited: false; error: unknown };

class ProviderExitObservation {
  #outcome: ProviderExitOutcome | null = null;
  readonly #observers = new Set<(outcome: ProviderExitOutcome) => void>();

  constructor(providerExit: Promise<void>) {
    void providerExit.then(
      () => this.#settle({ exited: true }),
      (error: unknown) => this.#settle({ exited: false, error }),
    );
  }

  observe(observer: (outcome: ProviderExitOutcome) => void): void {
    if (this.#outcome) observer(this.#outcome);
    else this.#observers.add(observer);
  }

  async waitWithin(
    timeoutMs: number,
  ): Promise<{ exited: boolean; error?: unknown }> {
    if (this.#outcome) return this.#outcome;
    return await new Promise((resolve) => {
      const finish = (outcome: ProviderExitOutcome | { exited: false }) => {
        clearTimeout(timer);
        this.#observers.delete(finish);
        resolve(outcome);
      };
      const timer = setTimeout(() => finish({ exited: false }), timeoutMs);
      timer.unref();
      this.#observers.add(finish);
      if (this.#outcome) finish(this.#outcome);
    });
  }

  #settle(outcome: ProviderExitOutcome): void {
    if (this.#outcome) return;
    this.#outcome = outcome;
    for (const observer of this.#observers) observer(outcome);
    this.#observers.clear();
  }
}

class SpawnedChildSet {
  readonly #children = new Set<ChildProcess>();
  readonly #errors = new Set<unknown>();
  readonly #providerExits = new Map<ChildProcess, ProviderExitObservation>();
  readonly #terminations = new Map<ChildProcess, Promise<unknown[]>>();
  readonly #lifetimeOwnership: Promise<void>[] = [];
  readonly #exitWatchers = new Set<() => void>();
  #lifetimeOwnershipSealed = false;
  #sealed = false;

  constructor(
    private readonly retainCleanup?: (cleanup: Promise<void>) => void,
    private readonly awaitProviderOwnership: (
      child: ChildProcess,
    ) => Promise<void> = awaitVerifiedAcpxProviderOwnership,
    private readonly awaitProviderExit: (
      child: ChildProcess,
    ) => Promise<void> = awaitVerifiedAcpxProviderExit,
  ) {}

  add(child: ChildProcess): ChildProcess {
    let exitProof: Promise<void>;
    try {
      exitProof = this.awaitProviderExit(child);
    } catch (error) {
      exitProof = Promise.reject(error);
    }
    const providerExit = new ProviderExitObservation(exitProof);
    this.#providerExits.set(child, providerExit);
    this.#track(child, providerExit);
    const ownership = this.awaitProviderOwnership(child);
    void ownership.catch(() => undefined);
    this.#lifetimeOwnership.push(ownership);
    if (this.#sealed || this.#lifetimeOwnershipSealed) {
      // Once the stable-empty cleanup point is sealed, ACPX no longer has
      // authority to create provider work. Retain an immediate-kill attempt
      // through exit verification before rejecting the spawn itself.
      const termination = this.#startTermination(child, true);
      const cleanup = termination.then((errors) => {
        if (errors.length > 0) {
          throw new AggregateError(
            errors,
            "ACPX post-seal provider cleanup failed",
          );
        }
      });
      this.retainCleanup?.(cleanup);
      void cleanup.catch(() => undefined);
      throw new Error(
        this.#sealed
          ? "ACPX provider spawned after cleanup was sealed"
          : "ACPX provider spawned after ownership admission was sealed",
      );
    }
    return child;
  }

  async verifyLifetimeOwnership(): Promise<void> {
    try {
      for (;;) {
        const ownership = this.#lifetimeOwnership.splice(0);
        if (ownership.length === 0) {
          // This check and seal are synchronous. Any spawn added while an
          // earlier batch was pending is observed by the next loop iteration;
          // no later provider can race admission after the stable-empty point.
          this.#lifetimeOwnershipSealed = true;
          return;
        }
        await Promise.all(ownership);
      }
    } catch (error) {
      this.#lifetimeOwnershipSealed = true;
      throw error;
    }
  }

  beginLifetimeOwnershipAdmission(): () => Promise<void> {
    if (this.#sealed) {
      throw new Error("ACPX provider ownership admission is closed");
    }
    if (!this.#lifetimeOwnershipSealed) {
      throw new Error("ACPX provider ownership admission is already active");
    }
    this.#lifetimeOwnershipSealed = false;
    let finished = false;
    return async () => {
      if (finished) return;
      finished = true;
      await this.verifyLifetimeOwnership();
    };
  }

  watchProviderExit(observer: () => void): () => void {
    this.#exitWatchers.add(observer);
    return () => { this.#exitWatchers.delete(observer); };
  }

  #track(child: ChildProcess, providerExit: ProviderExitObservation): void {
    this.#children.add(child);
    const onError = (error: unknown) => this.#errors.add(error);
    let guardianExited = !running(child);
    let providerExited = false;
    const forgetIfReleased = () => {
      if (!guardianExited || !providerExited) return;
      this.#children.delete(child);
      this.#providerExits.delete(child);
      child.off("error", onError);
      child.off("exit", onGuardianExit);
      child.off("close", onGuardianExit);
    };
    const onGuardianExit = () => {
      guardianExited = true;
      forgetIfReleased();
    };
    // ChildProcess reports some spawn and signal-delivery failures through an
    // asynchronous `error` event. Observe those for the child's whole tracked
    // lifetime so cleanup can report them instead of crashing runnerd.
    child.on("error", onError);
    child.once("exit", onGuardianExit);
    child.once("close", onGuardianExit);
    providerExit.observe((outcome) => {
      if (outcome.exited) {
        providerExited = true;
        for (const observer of this.#exitWatchers) observer();
        forgetIfReleased();
      } else {
        this.#errors.add(outcome.error);
      }
    });
  }

  async terminate(): Promise<unknown[]> {
    // Revoke spawn authority synchronously before the first await. Children
    // already owned here receive the normal TERM/KILL sequence; every later
    // spawn is rejected and its independently retained post-seal cleanup
    // cannot extend this caller-facing shutdown without bound.
    this.#sealed = true;
    for (const child of this.#children) this.#startTermination(child);
    const ownedTerminations = [...this.#terminations.values()];
    const errors = (await Promise.all(ownedTerminations)).flat();
    // A failed spawn or signal can emit `error` and then `close` before this
    // method snapshots the live children. Keep those errors independently of
    // child membership and report each object once after all owned attempts.
    for (const error of this.#errors) pushUnique(errors, error);
    this.#errors.clear();
    return errors;
  }

  #startTermination(
    child: ChildProcess,
    immediateKill = false,
  ): Promise<unknown[]> {
    const existing = this.#terminations.get(child);
    if (existing) return existing;
    const providerExit =
      this.#providerExits.get(child) ??
      new ProviderExitObservation(
        Promise.reject(new Error("ACPX provider exit proof is unavailable")),
      );
    const termination = (
      immediateKill
        ? terminatePostSealChild(child, providerExit)
        : terminateChild(child, providerExit)
    ).catch((error: unknown) => [error]);
    this.#terminations.set(child, termination);
    termination.then(() => {
      if (this.#terminations.get(child) === termination) {
        this.#terminations.delete(child);
      }
    });
    return termination;
  }
}

async function terminatePostSealChild(
  child: ChildProcess,
  providerExit: ProviderExitObservation,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  // Verified production children override ChildProcess.kill so this SIGKILL
  // request revokes the owner pipe and wakes the live guardian, which retains
  // authority to reap the whole group. Never copy the numeric PGID into a
  // later signal owner.
  const killOutcome = await signalAndWaitForVerifiedProviderExit(
    child,
    "SIGKILL",
    PROVIDER_KILL_EXIT_TIMEOUT_MS,
    providerExit,
  );
  for (const error of killOutcome.errors) pushUnique(errors, error);
  if (!killOutcome.exited) {
    errors.push(
      new Error("ACPX post-seal provider did not exit after SIGKILL"),
    );
  }
  return errors;
}

async function terminateChild(
  child: ChildProcess,
  providerExit: ProviderExitObservation,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  const terminateOutcome = await signalAndWaitForVerifiedProviderExit(
    child,
    "SIGTERM",
    PROVIDER_TERM_EXIT_TIMEOUT_MS,
    providerExit,
  );
  for (const error of terminateOutcome.errors) pushUnique(errors, error);
  if (!terminateOutcome.exited) {
    errors.push(new Error("ACPX provider did not exit after SIGTERM"));
    // A live verified guardian still pins the PGID. Its protected `kill`
    // override revokes the owner pipe and wakes it to reap the group. If the
    // guardian already exited, do not signal a saved identifier; retain local
    // cleanup while waiting for the provider-only descriptor to reach EOF.
    const killOutcome = await signalAndWaitForVerifiedProviderExit(
      child,
      "SIGKILL",
      PROVIDER_KILL_EXIT_TIMEOUT_MS,
      providerExit,
    );
    for (const error of killOutcome.errors) pushUnique(errors, error);
    if (!killOutcome.exited) {
      errors.push(new Error("ACPX provider did not exit after SIGKILL"));
    }
  }
  // Never unref a child whose guardian exit and provider-only EOF were not
  // both observed. Local cleanup retains it instead of transferring a reusable
  // PGID or releasing credential ownership early.
  return errors;
}

function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function signalAndWaitForVerifiedProviderExit(
  child: ChildProcess,
  signal: NodeJS.Signals,
  timeoutMs: number,
  providerExit: ProviderExitObservation,
): Promise<{ exited: boolean; errors: unknown[] }> {
  const [guardian, provider] = await Promise.all([
    signalAndWaitForExit(child, signal, timeoutMs),
    providerExit.waitWithin(timeoutMs),
  ]);
  const errors: unknown[] = [];
  if (guardian.error !== undefined) pushUnique(errors, guardian.error);
  if (provider.error !== undefined) pushUnique(errors, provider.error);
  return {
    exited: guardian.exited && provider.exited,
    errors,
  };
}

async function signalAndWaitForExit(
  child: ChildProcess,
  signal: NodeJS.Signals,
  timeoutMs: number,
): Promise<{ exited: boolean; error?: unknown }> {
  if (!running(child)) return { exited: true };
  return await new Promise<{ exited: boolean; error?: unknown }>((resolve) => {
    let settled = false;
    const finish = (outcome: { exited: boolean; error?: unknown }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
      child.off("error", onError);
      resolve(outcome);
    };
    const onExit = () => finish({ exited: true });
    const onError = (error: unknown) => finish({ exited: false, error });
    const timer = setTimeout(() => finish({ exited: false }), timeoutMs);
    timer.unref();
    child.once("exit", onExit);
    child.once("close", onExit);
    child.once("error", onError);
    if (!running(child)) {
      finish({ exited: true });
      return;
    }
    try {
      child.kill(signal);
      if (!running(child)) finish({ exited: true });
    } catch (error) {
      finish({ exited: false, error });
    }
  });
}

function pushUnique(errors: unknown[], error: unknown): void {
  if (!errors.includes(error)) errors.push(error);
}

function objectRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function abortableExtensionResult<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let rejectAbort: (() => void) | undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => reject(signal.reason ?? new Error("ACPX extension turn expired"));
    signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try { return await Promise.race([result, cancellation]); }
  finally { if (rejectAbort) signal.removeEventListener("abort", rejectAbort); }
}

function goalCapabilityFromAcpMessage(
  message: unknown,
): AcpxRuntimeGoalCapability | null {
  const result = objectRecord(objectRecord(message).result);
  const goal = objectRecord(objectRecord(result._meta).goal);
  const actions = Array.isArray(goal.actions)
    ? goal.actions.filter(
        (action): action is "set" | "pause" | "resume" | "clear" =>
          action === "set" ||
          action === "pause" ||
          action === "resume" ||
          action === "clear",
      )
    : [];
  if (
    goal.version !== 1 ||
    goal.controlMethod !== "_session/goal" ||
    !actions.includes("set") ||
    !actions.includes("clear")
  ) {
    return null;
  }
  return { version: 1, controlMethod: goal.controlMethod, actions };
}

function goalSnapshotFromAcpMessage(message: unknown): {
  seen: boolean;
  goal: AcpxRuntimeGoalSnapshot | null;
} {
  const envelope = objectRecord(message);
  const update =
    envelope.method === "session/update"
      ? objectRecord(objectRecord(envelope.params).update ?? envelope.params)
      : Object.prototype.hasOwnProperty.call(envelope, "update")
        ? objectRecord(envelope.update)
        : envelope.sessionUpdate === "session_info_update"
          ? envelope
          : null;
  if (update === null) return { seen: false, goal: null };
  const meta = objectRecord(update._meta);
  if (!Object.prototype.hasOwnProperty.call(meta, "goal")) {
    return { seen: false, goal: null };
  }
  if (meta.goal === null) return { seen: true, goal: null };
  const goal = objectRecord(meta.goal);
  const objective =
    typeof goal.objective === "string" ? goal.objective.trim() : "";
  const status = goal.status;
  if (
    objective.length === 0 ||
    objective.length > 4_000 ||
    (status !== "active" &&
      status !== "paused" &&
      status !== "blocked" &&
      status !== "limited" &&
      status !== "complete")
  ) {
    return { seen: false, goal: null };
  }
  const optionalNumber = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : undefined;
  const optionalTimestamp = (
    value: unknown,
  ): number | string | null | undefined =>
    value === null || typeof value === "string" || typeof value === "number"
      ? value
      : undefined;
  return {
    seen: true,
    goal: {
      objective,
      status,
      tokenBudget:
        goal.tokenBudget === null ? null : optionalNumber(goal.tokenBudget),
      tokensUsed: optionalNumber(goal.tokensUsed),
      timeUsedSeconds: optionalNumber(goal.timeUsedSeconds),
      iterations: optionalNumber(goal.iterations),
      lastReason:
        goal.lastReason === null || typeof goal.lastReason === "string"
          ? goal.lastReason
          : undefined,
      createdAt: optionalTimestamp(goal.createdAt),
      updatedAt: optionalTimestamp(goal.updatedAt),
    },
  };
}

function requireIdentity(handle: AcpRuntimeHandle): AcpxRuntimePortIdentity {
  const acpxRecordId = nonEmptyRuntimeIdentity(handle.acpxRecordId);
  if (!acpxRecordId) throw new Error("ACPX runtime omitted acpxRecordId");
  const backendSessionId = nonEmptyRuntimeIdentity(handle.backendSessionId);
  if (!backendSessionId) {
    throw new Error("ACPX runtime omitted backendSessionId");
  }
  return {
    acpxRecordId,
    backendSessionId,
    // ACPX agents do not all advertise a distinct native thread identity.
    // In that case the backend ID is the real ACP protocol session, so retain
    // it explicitly rather than inventing a Paperclip-owned identifier.
    agentSessionId:
      nonEmptyRuntimeIdentity(handle.agentSessionId) ?? backendSessionId,
  };
}

function definedEnvironment(
  environment: Readonly<NodeJS.ProcessEnv>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

/** A typed AIR session failure fails the turn even though ACP reported a normal stop. */
export function typedTerminalTurnResult(
  result: AcpRuntimeTurnResult,
  onFailure?: (failure: AcpxTerminalSessionFailure) => void,
): AcpRuntimeTurnResult {
  if (result.status === "failed") return result;
  const failure = acpxTypedTerminalSessionFailure(result._meta);
  if (!failure) return result;
  try {
    onFailure?.(failure);
  } catch {
    // Diagnostics cannot change the failed terminal outcome.
  }
  const provider = failure.provider;
  if (provider?.kind === "model_unavailable") {
    // Permanent: never an accepted result and never retried as capacity. The
    // server words it from these fields, without provider text.
    const error = { message: "The selected model is not available for this connection.",
      code: ANTIGRAVITY_MODEL_UNAVAILABLE, retryable: false,
      ...(provider.model ? { model: provider.model } : {}), ...(provider.route ? { route: provider.route } : {}) };
    return { status: "failed", error };
  }
  return { status: "failed", error: { message: `ACP agent reported a terminal ${failure.category} failure.`, code: "RUNTIME" } };
}

const GOAL_CAPABILITY_META_KEY = "paperclip.goalCapability";

/** Store the agent's goal capability under a Paperclip key ACPX persists verbatim. */
function withPersistedGoalCapability(
  record: AcpSessionRecord,
  capability: AcpxRuntimeGoalCapability | null | undefined,
): AcpSessionRecord {
  // Unknown since the last load: keep whatever the record already carries.
  if (capability === undefined || record.agentCapabilities === undefined) return record;
  const { [GOAL_CAPABILITY_META_KEY]: _previous, ...meta } = objectRecord(record.agentCapabilities._meta);
  return {
    ...record,
    agentCapabilities: {
      ...record.agentCapabilities,
      _meta: capability === null ? meta : { ...meta, [GOAL_CAPABILITY_META_KEY]: structuredClone(capability) },
    },
  };
}

/**
 * ACPX 0.13.1 with Paperclip's patch saved an agent's goal support as the
 * record field `agent_goal_capability`. ACPX 0.22 drops unknown fields when it
 * parses a record, so read that field from the saved file itself.
 */
async function legacyGoalCapability(stateDirectory: string, recordId: string): Promise<AcpxRuntimeGoalCapability | null> {
  try {
    const raw = JSON.parse(await readFile(join(stateDirectory, "sessions", `${encodeURIComponent(recordId)}.json`), "utf8"));
    const legacy = objectRecord(objectRecord(raw).agent_goal_capability);
    if (Object.keys(legacy).length === 0) return null;
    return goalCapabilityFromAcpMessage({ result: { _meta: { goal: {
      version: legacy.version, controlMethod: legacy.control_method, actions: legacy.actions,
    } } } });
  } catch {
    return null;
  }
}
