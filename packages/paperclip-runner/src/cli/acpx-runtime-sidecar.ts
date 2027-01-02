#!/usr/bin/env node
import { recordSidecarShutdownThenQueue, sidecarShutdownSnapshot } from "./acpx-sidecar-shutdown.js";
import { RUNNER_TOOL_BRIDGE_DIAGNOSTIC_CODE } from "../drivers/tool-input-coercion.js";
import {
  classifyClaudeStatusBanner,
  CONTEXT_WINDOW_EXHAUSTED_ERROR_CODE,
  createClaudeCompactionTracker,
  isClaudeContextWindowExhaustedText,
  type ClaudeCompactionLoopTrip,
} from "../drivers/acpx/claude-status-banners.js";
import { resolveGrokDisableWebSearch } from "../drivers/acpx/grok-web-search.js";
import { toolFileChangesFromAcpContent, workspaceRootsFor, type ToolFileChange } from "../tool-file-changes.js";
import { redactObservabilityDiagnostic } from "../drivers/agent-observability.js";
import { sidecarToolDetail } from "./acpx-tool-detail-redaction.js";
import { resolveClaudeEffort } from "../drivers/acpx/claude-effort.js";
import {
  applyAcpxStalledToolTerminal,
  createAcpxStalledToolWatchdog,
  resolveAcpxStalledToolTimeoutMs,
  type AcpxStalledToolWatchdog,
} from "../drivers/acpx/stalled-tool-watchdog.js";
import { acpxProviderFailure, acpxTerminalResult, type AcpxTerminalSessionFailure } from "../drivers/acpx/provider-failure.js";
import { providerFailureFromError } from "../drivers/provider-failure.js";
import { resolveGrokEffort } from "../drivers/acpx/grok-effort.js";
import { parseProviderMode } from "../contracts/provider-mode.js";
import { resolveAcpxProviderMode } from "../drivers/acpx/provider-mode.js";
import { assertAcpxExecutionAdmission, parseAcpxCandidateStartupAdmission, type AcpxCandidateStartupAdmission } from "../drivers/acpx/candidate-admission.js";
import { acpxProfileActivity, type AcpxActivityAdapter, type AcpxToolEvidence } from "../drivers/acpx/profile-activity.js";

import { resolvePiThinkingLevel } from "../drivers/acpx/pi-thinking.js";
import { createHash, randomUUID } from "node:crypto";
import { resolveCompletionContinuation } from "../drivers/completion-continuation.js";
import { createInterface } from "node:readline";
import { deliverAcpxResponse, requireAcpxResponseDelivery } from "../drivers/acpx/response-delivery.js";
import { createAcpxSidecarHostEnvironment } from "../drivers/acpx/environment.js";
import { acpxCredentialFileSourcePath } from "../drivers/acpx/credential-file.js";

import type {
  AcpElicitationContext,
  AcpElicitationRequest,
  AcpElicitationResponse,
  AcpRuntimeEvent,
  AcpPermissionRequest,
  AcpPermissionDecision,
} from "acpx/runtime";

import { acpxProfileClientCapabilities, bindAcpxExtensionTurn, validateAcpxRichEvent, createAcpxProfileExtensionAdapter, type AcpxExtensionInput } from "../drivers/acpx/profile-extensions.js";
import type { PaperclipQuestionSet } from "../contracts/question-set.js";
import { acpxToolDetailFromRuntimeEvent, acpxToolInputPath, boundedAcpMeta, canonicalProviderEventsFromAcpxRuntimeEvent, claudePlanProposalEvent, type AcpRuntimeEventShape, type CanonicalProviderEvent, createAcpxToolBoundaryMessageNormalizer, createAcpxToolEventNormalizer, createGrokMessageNormalizer } from "../provider-events.js";
import { acpxOpaqueToolItemId, createClaudeSubagentLineageTracker } from "../claude-subagent-lineage.js";
import { createAntigravitySubagentLineageTracker } from "../drivers/acpx/antigravity-subagent-lineage.js";
import { createGrokSubagentLineageTracker } from "../grok-subagent-lineage.js";
import { createCursorTaskSubagentTracker } from "../drivers/acpx/cursor-extensions.js";
import { claudeHookCanonicalEvent, claudeUserInputRead } from "../governance-events.js";
import { createPiMessageProjection, type PiProjectedMessageEvent } from "../drivers/acpx/pi-message-projection.js";
import { createKimiMessageProjection, type KimiProjectedMessageEvent } from "../drivers/acpx/kimi-message-boundary.js";
import { parseNativeRuntimeContext } from "../contracts/runtime-context.js";
import { assertSemanticInputJsonBounds } from "../contracts/semantic-input-bounds.js";
import {
  PRP_BLOCK_TOOL_NAME,
  PRP_COMPLETION_TOOL_NAME,
} from "../contracts/completion-result.js";
import {
  parseHarnessRuntimeRequestResolution,
  type HarnessRuntimeRequestResolution,
} from "../contracts/harness-driver.js";
import {
  normalizeAcpFormElicitation,
  type NormalizedAcpForm,
} from "../drivers/acpx/acp-question-adapter.js";
import { openQualifiedAcpxRuntime, AcpxProviderProcessLostError } from "../drivers/acpx/acpx-runtime-adapter.js";
import { AcpxApprovalRequiredError } from "../drivers/acpx/permission-policy.js";
import { normalizeAcpxPermission, type NormalizedAcpxPermission } from "../drivers/acpx/acp-permission-adapter.js";
import { acpxGoalProjection } from "../drivers/acpx/session-goals.js";
import { acpxProviderSessionIdentity } from "../drivers/acpx/recovery-identity.js";
import {
  assertAcpxProfileReleased,
  resolveQualifiedAcpxProfile,
  type QualifiedAcpxAgent,
} from "../drivers/acpx/qualified-profiles.js";
import {
  AcpxRuntimeHost,
  type AcpxRetainedCleanupFailure,
  type AcpxRuntimeTurn,
} from "../drivers/acpx/runtime-host.js";
import {
  ACPX_SIDECAR_MAX_FRAME_BYTES,
  ACPX_SIDECAR_PROTOCOL_VERSION,
  boundedSidecarText,
  boundedSidecarValue,
  frameAcpxToolClassification,
  parseAcpxSidecarRequest,
  record,
  acpxPlanSnapshot,
  stringifyAcpxSidecarFrame,
  text,
  type AcpxExpectedSessionIdentity,
  type AcpxSidecarEvent,
  type AcpxSidecarOpenParams,
  type AcpxSidecarRequest,
  type AcpxSidecarResponse,
} from "../drivers/acpx/sidecar-protocol.js";
import { GENERATED_ACPX_SIDECAR_OPEN_PARAMS, GENERATED_ACPX_SIDECAR_PROVIDER_POLICY_FIELDS, readGeneratedAcpxBackgroundTasks, type GeneratedAcpxBackgroundTasks } from "../drivers/acpx/generated-sidecar-contract.js";
import { safeAcpxLocations } from "./acpx-sidecar-locations.js";
import { createCopilotToolEvidence, type CopilotToolEvidence } from "../drivers/acpx/copilot-tool-evidence.js";
import { createCursorToolEvidence, type CursorToolEvidence } from "../drivers/acpx/cursor-tool-evidence.js";
import {
  persistedAcpxTurnUsage,
  persistedCursorUsageNotice,
  acpxUsageEstimateNotice,
  qualifiedAcpxUsageBreakdown,
} from "../drivers/acpx/usage-accounting.js";
import { validatePrpStructuredRunResult } from "../protocol/replay-contract.js";
import type { RunnerToolCall } from "../drivers/runner-tool-bridge.js";
import { CLAUDE_TOOL_USE_META_KEY, ClaudeToolUseAdmission } from "../drivers/acpx/claude-tool-use-admission.js";
import { CLAUDE_PROVIDER_TURN_CLOSED, parseAcpxProviderTurnArming } from "../drivers/acpx/claude-provider-turns.js";
import { GENERATED_ACPX_PROVIDER_TURN_LOST_CODE, GENERATED_ACPX_PROVIDER_TURN_ORIGIN } from "../drivers/acpx/generated-sidecar-contract.js";
import type { AcpxPlanProposal, AcpxProviderCycleStream } from "../drivers/acpx/runtime-host.js";
import {
  acpxBootstrapBlockedError,
  acpxSidecarErrorCode,
  enqueueAcpxSidecarInput,
  recordAcpxBootstrapFailure,
} from "./acpx-sidecar-input.js";
import {
  boundedIdentity,
  closeSidecarHostForCommand,
  combineSidecarAdmissionCleanups,
  hasSidecarSessionOwnership,
  observeSidecarCleanupWithin,
  parseAcpxRunAttachment,
  readSidecarHostStatusWithin,
  recoverAndCombineSidecarHostCleanup,
  reportAuthoritativeSidecarHostCleanupFailure,
  requireSidecarCommandHost,
  verifyOpenedAcpxSidecarHost,
} from "./acpx-sidecar-lifecycle.js";

import { AcpxTurnControlLedger, AcpxTurnSettledError, parseAcpxTurnControl } from "../drivers/acpx/turn-controls.js";
import { createAcpxTurnDispatchJournal } from "../drivers/acpx/turn-dispatch-journal.js";

const turnControls = new AcpxTurnControlLedger();
const MAX_PENDING_TOOLS = 512;
const MAX_PENDING_INPUTS = 16;
const MAX_BUFFERED_OUTPUT_BYTES = 4 * ACPX_SIDECAR_MAX_FRAME_BYTES;
const MAX_EVENT_PAYLOAD_BYTES = 256 * 1024;
let outputFailed = false;
process.stdout.on("error", () => {
  outputFailed = true;
  requestShutdown("ACPX sidecar output failed");
});
process.stderr.on("error", () => undefined);
let goalSourceRevision = 0;
function observedGoalProjection(...args: Parameters<typeof acpxGoalProjection>) {
  return { ...acpxGoalProjection(...args), providerRevision: ++goalSourceRevision };
}

function reportRetainedAcpxCleanupFailure(
  input: AcpxRetainedCleanupFailure,
): void {
  const errorName = input.error instanceof Error ? input.error.name : "Error";
  process.emitWarning(
    JSON.stringify({
      schema: "paperclip.runner.retained_cleanup_failure.v1",
      resource: input.resource,
      attempt: input.attempt,
      errorName,
    }),
    {
      code: "PAPERCLIP_ACPX_RETAINED_CLEANUP_FAILURE",
      type: "PaperclipRunnerCleanupWarning",
    },
  );
}

interface PendingTool {
  turnId: string;
  startedAt: number;
  settle(value: unknown): void;
  reject(error: Error): void;
  cleanup(): void;
}

interface PendingInput {
  turnId: string;
  responseDelivery: Promise<void>;
  questionSet: PaperclipQuestionSet;
  prepareResolution(resolution: HarnessRuntimeRequestResolution): () => void;
  cancel(): void;
  cleanup(): void;
}

interface PendingPermission {
  turnId: string;
  responseDelivery: Promise<void>;
  normalized: NormalizedAcpxPermission;
  deliveredEvidence?: (outcome: string) => void;
  settle(response: AcpPermissionDecision): void;
  cleanup(): void;
}

let host: AcpxRuntimeHost | null = null;
let activeHostCleanup: Promise<void> | null = null;
let failedAdmissionCleanup: Promise<void> | null = null;
let openParams: AcpxSidecarOpenParams | null = null;
let openEnvironment: NodeJS.ProcessEnv | null = null;
/** Tracks Claude compaction notice pairing and unproductive compaction loops. */
const claudeCompactionTracker = createClaudeCompactionTracker();
let runId: string | null = null;
let turnId: string | null = null;
let turnStartedInProcess = false;
/**
 * A restored session runs in a new provider process whose MCP request ids
 * restart. The controller keys semantic calls by run and call id, so prefix
 * this process's ids to keep them distinct from calls earlier in the run.
 */
let callIdNamespace: string | null = null;
let toolUseAdmission: ClaudeToolUseAdmission | null = null;
let providerTurnId: string | null = null;
let providerTurnArmed = false;
let providerTurnOffer: string | null = null;
let providerTurnArming: (() => void) | null = null;
let providerCycles: AcpxProviderCycleStream | null = null;
const PROVIDER_TURN_ARMING_WAIT_MS = 5_000;
let activeCopilotEvidence: CopilotToolEvidence | undefined;
let activeStalledToolWatchdog: AcpxStalledToolWatchdog | null = null;
let sequence = 0;
let requestSequence = 0;
let closing = false;
let shutdownRequested = false;
let pendingInput = Promise.resolve();
let bootstrapFailure: Error | null = null;
let initializedAgent: QualifiedAcpxAgent | null = null;
let initializedModel: string | null = null;
let initializedCandidateAdmission: AcpxCandidateStartupAdmission | undefined;
let grokSubagents: ReturnType<typeof createGrokSubagentLineageTracker<AcpRuntimeEventShape>> | null = null;
let inputClosed = false;
const tools = new Map<string, PendingTool>();
const abortedTools = new Map<string, string>();
const normalizingTools = new Set<string>();
const inputs = new Map<string, PendingInput>();
const permissions = new Map<string, PendingPermission>();

const lines = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
  terminal: false,
});
lines.on("line", (line) => {
  pendingInput = enqueueAcpxSidecarInput(
    pendingInput,
    () => receiveLine(line),
    (error) => diagnostic("sidecar_input_failed", safeMessage(error)),
  );
});
lines.on("close", () => {
  inputClosed = true;
  requestShutdown("sidecar stdin closed");
});
process.once("SIGTERM", () => {
  requestShutdown("sidecar received SIGTERM");
});
process.once("SIGINT", () => {
  requestShutdown("sidecar received SIGINT");
});

function requestShutdown(reason: string): void {
  if (shutdownRequested) return;
  shutdownRequested = true;
  if (!recordSidecarShutdownThenQueue(
    () => diagnostic("sidecar_shutdown_requested", JSON.stringify(sidecarShutdownSnapshot(
      reason, tools, inputs.size, permissions.size, normalizingTools.size,
    ))),
    () => {
      if (!inputClosed) lines.pause();
      pendingInput = enqueueAcpxSidecarInput(
        pendingInput,
        () => shutdown(reason),
        (error) => diagnostic("sidecar_shutdown_failed", safeMessage(error)),
      );
    },
  )) outputFailed = true;
}

async function receiveLine(line: string): Promise<void> {
  if (shutdownRequested) return;
  if (!line.trim()) return;
  if (Buffer.byteLength(line) > ACPX_SIDECAR_MAX_FRAME_BYTES) {
    diagnostic("oversized_frame", "Rejected an oversized sidecar request.");
    return;
  }
  let request: AcpxSidecarRequest;
  try {
    request = parseAcpxSidecarRequest(JSON.parse(line));
  } catch (error) {
    diagnostic("malformed_frame", safeMessage(error));
    return;
  }
  try {
    const blocked = acpxBootstrapBlockedError(
      bootstrapFailure,
      request.command,
    );
    if (blocked) throw blocked;
    response(request.id, true, await dispatch(request, request.params.performance === true ? performance.now() : 0));
  } catch (error) {
    const normalized =
      error instanceof Error ? error : new Error(String(error));
    const normalizedRecord = record(normalized);
    bootstrapFailure = recordAcpxBootstrapFailure(
      bootstrapFailure,
      request.command,
      normalized,
    );
    response(request.id, false, undefined, {
      code: safeCode(
        acpxSidecarErrorCode(normalized),
        "acpx_sidecar_command_failed",
      ),
      // Operator detail beside a typed provider cause (the Runner keeps it for diagnostics).
      message: typeof normalizedRecord.diagnostic === "string" && normalizedRecord.diagnostic
        ? safeText(normalizedRecord.diagnostic) : safeMessage(normalized),
      retryable: normalizedRecord.retryable === true,
      ...(request.command === "session.open" && initializedAgent
        ? { providerFailure: providerFailureFromError(error) ?? acpxProviderFailure(error, initializedAgent, "startup", process.env) ?? undefined } : {}),
    });
  }
}

async function dispatch(
  request: AcpxSidecarRequest,
  receivedAt = 0,
): Promise<Record<string, unknown>> {
  if (request.command === "initialize") {
    if (initializedModel)
      throw new Error("ACPX sidecar is already initialized");
    const model = requiredText(request.params.model, "model");
    const candidateAdmission = request.params.candidateAdmission === undefined ? undefined
      : parseAcpxCandidateStartupAdmission(request.params.candidateAdmission, { agent: String(request.params.agent), model });
    const agent = requireQualifiedAgent(request.params.agent, model, candidateAdmission);
    const profile = resolveQualifiedAcpxProfile(agent, model);
    initializedAgent = agent;
    initializedModel = model;
    initializedCandidateAdmission = candidateAdmission;
    toolUseAdmission = agent === "claude" ? new ClaudeToolUseAdmission() : null;
    return {
      protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION,
      sidecarPid: process.pid,
      profile,
      capabilities: {
        persistentSessions: true,
        exactModelVerification: true,
        permissions: "runner_policy",
        semanticTools: "runner_bridge",
        structuredInput: "paperclip.question_set.v1",
      },
    };
  }
  if (request.command === "session.open") {
    if (
      hasSidecarSessionOwnership(
        host,
        activeHostCleanup,
        failedAdmissionCleanup,
      )
    ) {
      throw new Error("ACPX sidecar already owns a session or its cleanup");
    }
    if (!initializedModel) throw new Error("initialize the ACPX sidecar first");
    const params = sidecarRequestContract(() => parseOpenParams(request.params));
    grokSubagents = params.agent === "grok"
      ? createGrokSubagentLineageTracker<AcpRuntimeEventShape>((id) => stableProviderIdentity(id, "tool"))
      : null;
    if (
      params.agent !== initializedAgent ||
      params.model !== initializedModel
      || canonicalJson(params.candidateAdmission ?? null) !== canonicalJson(initializedCandidateAdmission ?? null)
    ) {
      throw new Error("ACPX session profile differs from its initialization");
    }
    const openedHost = await AcpxRuntimeHost.open(
      {
        candidateAdmission: params.candidateAdmission,
        runtimeDirectory: params.runtimeDirectory,
        ...(params.harnessStateDirectory === undefined ? {} : { harnessStateDirectory: params.harnessStateDirectory }),
        normalizedSessionId: params.normalizedSessionId,
        workingDirectory: params.workingDirectory,
        agent: params.agent,
        clientCapabilities: acpxProfileClientCapabilities(params.agent),
        model: params.model,
        permissionMode: params.permissionMode,
        mode: params.mode,
        piThinkingLevel: params.piThinkingLevel,
        claudeEffort: params.claudeEffort,
        grokEffort: params.grokEffort, grokDisableWebSearch: params.grokDisableWebSearch,
        providerPolicy: params.providerPolicy,
        systemInstructions: params.systemInstructions,
        runtimeContext: params.runtimeContext,
        environment: params.agent === "claude" ? {
          ...createAcpxSidecarHostEnvironment(process.env, params.agent, params.normalizedSessionId),
          // Claude's HTTP MCP client otherwise aborts at 60s, before the
          // native Runner connection lease. Cancellation and Runner shutdown
          // still revoke the pending call; this is not a new authority lease.
          MCP_TOOL_TIMEOUT: String(60 * 60 * 1_000),
        } : createAcpxSidecarHostEnvironment(process.env, params.agent, params.normalizedSessionId),
        expectedIdentity: params.expectedIdentity,
        managedCredentialSourcePath: acpxCredentialFileSourcePath(process.env),
        assignedMcpTransport: "prp",
        semanticTools: {
          tools: params.tools,
          handler: waitForTool,
          // These calls are durable PRP requests. A controller outage must not
          // turn a queued write into a provider-visible failure and retry.
          // Runner lease expiry, turn cancellation and bridge close own them.
          timeoutMs: null,
          ...(params.agent === "claude" ? { providerToolUseIdMetaKey: CLAUDE_TOOL_USE_META_KEY } : {}),
          ...(params.agent === "copilot" ? { captureSemanticReceipt: () => activeCopilotEvidence?.captureSemanticReceipt() } : {}),
          onDiagnostic: message => diagnostic(RUNNER_TOOL_BRIDGE_DIAGNOSTIC_CODE, message),
        },
        onGoalUpdate: (goal) => {
          // Admission can emit a snapshot before the verified host is assigned.
          // session.goal.get publishes that snapshot after session.open instead.
          if (host) emit("runtime.goal", observedGoalProjection(host.goalCapability(), goal, turnId !== null));
        },
      },
      {
        retainAdmissionCleanup: retainFailedAdmissionCleanup,
        reportRetainedCleanupFailure: reportRetainedAcpxCleanupFailure,
        openRuntime: (options) =>
          openQualifiedAcpxRuntime(options, {
            retainCleanup: retainFailedAdmissionCleanup,
          }),
      },
    );
    const opened = await verifyOpenedAcpxSidecarHost(
      openedHost,
      sanitizeRuntimeStatus,
      undefined,
      retainFailedAdmissionCleanup,
    );
    host = openedHost;
    openParams = params;
    openEnvironment = params.agent === "claude"
      ? { ...createAcpxSidecarHostEnvironment(process.env, params.agent, params.normalizedSessionId), MCP_TOOL_TIMEOUT: String(60 * 60 * 1_000) }
      : createAcpxSidecarHostEnvironment(process.env, params.agent, params.normalizedSessionId);
    if (params.agent === "claude") {
      const cycles = openedHost.providerCycles?.() ?? null;
      providerCycles = cycles;
      cycles?.onWorkflow?.((event) => publishWorkflow(openedHost, event));
      if (cycles) void consumeProviderCycles(openedHost, cycles);
    }
    callIdNamespace = params.expectedIdentity === undefined
      ? null
      : `r${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    emit("runtime.process", {
      role: "sidecar",
      pid: process.pid,
      processGroupId: null,
      startedAt: new Date().toISOString(),
    });
    const bootstrapTiming = openedHost.bootstrapTiming?.();
    if (bootstrapTiming) {
      diagnostic("acpx_bootstrap_timing", JSON.stringify(bootstrapTiming));
    }
    let initialGoal: ReturnType<typeof observedGoalProjection> | undefined;
    if (typeof openedHost.goalCapability === "function" && typeof openedHost.goalSnapshot === "function") {
      try {
        const candidate = observedGoalProjection(openedHost.goalCapability(), openedHost.goalSnapshot(), false);
        if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= 64 * 1024) {
          initialGoal = candidate;
        }
      } catch {
        // Fall back to explicit session.goal.get when initial goal observation is unavailable.
      }
    }
    return {
      identity: acpxProviderSessionIdentity(
        openedHost.identity(),
        openedHost.binding(),
      ),
      sidecarPid: process.pid,
      status: opened.status,
      turnControls: openedHost.steeringCapability() ?? { steering: false, queuedFollowUp: false },
      ...(initialGoal === undefined ? {} : { goal: initialGoal }),
    };
  }
  if (request.command === "run.attach") {
    const activeHost = requireHost();
    if (turnId) throw new Error("cannot attach a run during an active turn");
    if (turnStartedInProcess) {
      const hostOpen = typeof activeHost.isClosed === "function" ? !activeHost.isClosed() : true;
      const quietIdle =
        hostOpen &&
        providerTurnId === null &&
        !providerTurnArmed &&
        providerTurnOffer === null &&
        tools.size === 0 &&
        normalizingTools.size === 0 &&
        abortedTools.size < MAX_PENDING_TOOLS &&
        inputs.size === 0 &&
        permissions.size === 0 &&
        sidecarBackgroundTasks(activeHost)?.live === 0;
      if (!quietIdle) {
        throw new Error("cannot attach another run after this sidecar started a turn");
      }
    }
    const attachedTools = parseTools(request.params.tools);
    if (
      canonicalJson(attachedTools) !== canonicalJson(openParams?.tools ?? [])
    ) {
      throw new Error("ACPX run tool catalog differs from the opened session");
    }
    const attachment = parseAcpxRunAttachment(request.params);
    if (initializedCandidateAdmission) parseAcpxCandidateStartupAdmission(initializedCandidateAdmission, { agent: initializedAgent!, model: initializedModel!, runId: attachment.runId, normalizedSessionId: openParams!.normalizedSessionId });
    if (turnStartedInProcess && !toolUseAdmission) {
      callIdNamespace = `r${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    }
    runId = attachment.runId;
    return {
      runId: attachment.runId,
      catalogRevision: attachment.catalogRevision,
    };
  }
  if (request.command === "turn.start") {
    const activeHost = requireHost();
    if (!runId) throw new Error("attach a run before starting an ACPX turn");
    if (turnId) throw new Error("ACPX sidecar already has an active turn");
    if (initializedCandidateAdmission) parseAcpxCandidateStartupAdmission(initializedCandidateAdmission, { agent: initializedAgent!, model: initializedModel!, runId, normalizedSessionId: openParams!.normalizedSessionId });
    const currentTurnId = boundedIdentity(request.params.turnId, "turnId");
    const activeAgent = openParams!.agent;
    turnId = currentTurnId;
    turnStartedInProcess = true;
    disarmProviderTurn();
    toolUseAdmission?.beginTurn(currentTurnId);
    turnControls.begin(currentTurnId);
    let runtimeTurn: AcpxRuntimeTurn;
    const extensions = bindAcpxExtensionTurn({
      adapter: createAcpxProfileExtensionAdapter(openParams!.agent, {
        workspacePath: openParams!.workingDirectory, sessionId: activeHost.identity().backendSessionId, turnId: currentTurnId,
      }),
      active: () => turnId === currentTurnId && host === activeHost,
      sessionId: activeHost.identity().backendSessionId,
      waitForInput: (input, context) => waitForExtensionInput(currentTurnId, input, context).finally(() => activeStalledToolWatchdog?.observeProgress()),
      emit: event => emit("runtime.rich_event", { ...event }, currentTurnId),
    });
    const activity = acpxProfileActivity(activeAgent);
    const toolEvidence = activity.createToolEvidence?.({
      sessionId: activeHost.identity().backendSessionId, turnId: currentTurnId,
      workingDirectory: openParams!.workingDirectory,
      active: () => turnId === currentTurnId && host === activeHost,
      emit: event => { validateAcpxRichEvent(event); emit("runtime.rich_event", { ...event }, currentTurnId); },
      unavailable: () => diagnostic(`${openParams!.agent}_evidence_unavailable`, "ACP tool evidence is incomplete; permission and terminal outcomes are unchanged."),
    });
    activeCopilotEvidence = toolEvidence && "captureSemanticReceipt" in toolEvidence ? toolEvidence as CopilotToolEvidence : undefined;
    let usageBefore: unknown;
    // ACPX reports a generic terminal error; the provider's typed reason arrives here first.
    const sessionFailure: { value?: AcpxTerminalSessionFailure } = {};
    const timed = request.params.performance === true;
    const timingStart = receivedAt;
    let statusMs = 0;
    const statusStart = timed ? performance.now() : 0;
    try {
      usageBefore = await readSidecarHostStatusWithin(activeHost);
      if (timed) statusMs = performance.now() - statusStart;
      runtimeTurn = activeHost.startTurn({
        requestId: `${runId}:${currentTurnId}`,
        text: boundedText(request.params.message, "message", 1024 * 1024),
        onExtensionRequest: extensions.onExtensionRequest,
        onExtensionNotification: extensions.onExtensionNotification,
        onPlanProposal: (proposal) => publishPlanProposal(currentTurnId, activeHost, proposal),
        onElicitation: (providerRequest, context) =>
          waitForInput(currentTurnId, providerRequest, context).finally(() => activeStalledToolWatchdog?.observeProgress()),
        onPermissionRequest: (providerRequest, context) =>
          waitForPermission(currentTurnId, activeAgent, providerRequest, context, toolEvidence).finally(() => activeStalledToolWatchdog?.observeProgress()),
        onTerminalSessionFailure: (failure) => { sessionFailure.value = failure; },
        // Lets a Runner that lost this request prove whether the prompt left.
        dispatchJournal: createAcpxTurnDispatchJournal(openParams!.runtimeDirectory, currentTurnId),
      });
    } catch (error) {
      turnId = null;
      toolUseAdmission?.endTurn(currentTurnId);
      throw error;
    }
    void pumpTurn(currentTurnId, runtimeTurn, activeHost, usageBefore, extensions.drain, activity, toolEvidence, sessionFailure);
    // Warm sessions may defer initialize until their first prompt. Publish only
    // the capabilities of that live initialized connection, never old disk state.
    const promptStart = timed ? performance.now() : 0;
    await runtimeTurn.promptStarted;
    return { ...(timed ? {timing:{statusMs, statusOffsetMs:statusStart-timingStart, promptMs:performance.now()-promptStart, promptOffsetMs:promptStart-timingStart, sidecarMs:performance.now()-timingStart}} : {}), turnId: currentTurnId, turnControls: activeHost.steeringCapability() ?? { steering: false, queuedFollowUp: false } };
  }
  if (request.command === "turn.steer") {
    const control = parseAcpxTurnControl(request.params);
    const activeHost = requireHost();
    if (!runId || control.turnId !== turnId) throw new AcpxTurnSettledError();
    const capability = activeHost.steeringCapability();
    if (!(control.mode === "steer" ? capability?.steering : capability?.queuedFollowUp)) {
      throw new Error("ACP provider did not negotiate this turn control");
    }
    turnControls.reserve(control, turnId);
    const runtimeRequestId = `${runId}:${control.turnId}`;
    if (control.mode === "steer") await activeHost.steerActiveTurn(control.message, runtimeRequestId);
    else await activeHost.queueFollowUp(control.message, runtimeRequestId);
    if (host !== activeHost || turnId !== control.turnId) throw new Error("ACP turn settled before control acknowledgement");
    return { accepted: true, turnId: control.turnId, controlId: control.controlId, mode: control.mode };
  }
  if (request.command === "session.provider_turn") {
    const arming = parseAcpxProviderTurnArming(request.params);
    if (!arming.armed) {
      disarmProviderTurn();
      return { armed: false };
    }
    const activeHost = host;
    const armed = activeHost !== null && !activeHost.isClosed() && activeHost.providerTurnsAvailable()
      && runId !== null && turnId === null && providerTurnOffer === arming.turnId;
    providerTurnOffer = null;
    providerTurnArmed = armed;
    providerTurnArming?.();
    return { armed };
  }
  if (request.command === "turn.cancel" && providerTurnId !== null && request.params.turnId === providerTurnId) {
    const activeHost = requireHost();
    providerCycles?.cancel();
    await activeHost.close({ reason: boundedOptionalText(request.params.reason, "Paperclip cancellation", 4_000) });
    return { cancelled: true, sessionClosed: activeHost.isClosed() };
  }
  if (request.command === "turn.cancel") {
    const expected = boundedIdentity(request.params.turnId, "turnId");
    if (expected !== turnId) throw new Error("cannot cancel a stale ACPX turn");
    const activeHost = requireHost();
    await activeHost.interruptActiveTurn(
      boundedOptionalText(
        request.params.reason,
        "Paperclip cancellation",
        4_000,
      ),
    );
    return { cancelled: true, sessionClosed: activeHost.isClosed() };
  }
  if (request.command === "permission.resolve") {
    const requestId = boundedIdentity(request.params.requestId, "requestId");
    const expectedTurnId = boundedIdentity(request.params.turnId, "turnId");
    const pending = permissions.get(requestId);
    if (!pending || pending.turnId !== expectedTurnId || turnId !== expectedTurnId) {
      throw new Error("permission request is stale or unknown");
    }
    const resolution = parseHarnessRuntimeRequestResolution("permission_approval", request.params.resolution);
    const decision = pending.normalized.resolve(resolution);
    if (!permissions.delete(requestId)) throw new Error("permission request lost its settlement race");
    pending.cleanup();
    const receipt = await deliverAcpxResponse(pending.responseDelivery, () => pending.settle(decision));
    pending.deliveredEvidence?.(decision.outcome);
    return receipt;
  }
  if (request.command === "input.resolve") {
    const requestId = boundedIdentity(request.params.requestId, "requestId");
    const expectedTurnId = boundedIdentity(request.params.turnId, "turnId");
    const pending = inputs.get(requestId);
    if (
      !pending ||
      pending.turnId !== expectedTurnId ||
      turnId !== expectedTurnId
    ) {
      throw new Error("input request is stale or unknown");
    }
    const resolution = parseHarnessRuntimeRequestResolution(
      "elicitation",
      request.params.resolution,
      pending.questionSet,
    );
    const deliver = pending.prepareResolution(resolution);
    if (!inputs.delete(requestId))
      throw new Error("input request lost its settlement race");
    pending.cleanup();
    return await deliverAcpxResponse(pending.responseDelivery, deliver);
  }
  if (request.command === "tool.resolve") {
    const callId = boundedIdentity(request.params.callId, "callId");
    const expectedTurnId = boundedIdentity(request.params.turnId, "turnId");
    const pending = tools.get(callId);
    if (!pending) {
      if (
        turnId === expectedTurnId &&
        abortedTools.get(callId) === expectedTurnId
      ) {
        abortedTools.delete(callId);
        return { resolved: true };
      }
      throw Object.assign(new Error("tool call is stale or unknown"), {
        code: "ACPX_TOOL_CALL_STALE",
      });
    }
    if (pending.turnId !== expectedTurnId || turnId !== expectedTurnId) {
      throw Object.assign(new Error("tool call is stale or unknown"), {
        code: "ACPX_TOOL_CALL_STALE",
      });
    }
    if (!tools.delete(callId))
      throw new Error("tool call lost its settlement race");
    pending.cleanup();
    if (request.params.error) {
      pending.reject(
        new Error(
          safeText(
            text(record(request.params.error).message, "Paperclip tool failed"),
          ),
        ),
      );
    } else {
      pending.settle(structuredClone(request.params.result));
    }
    return { resolved: true };
  }
  if (request.command === "session.read") {
    const activeHost = requireHost();
    return {
      identity: acpxProviderSessionIdentity(
        activeHost.identity(),
        activeHost.binding(),
      ),
      status: sanitizeRuntimeStatus(
        await readSidecarHostStatusWithin(activeHost),
      ),
    };
  }
  if (request.command === "session.snapshot") {
    const activeHost = requireHost();
    const status = sanitizeRuntimeStatus(await readSidecarHostStatusWithin(activeHost));
    return {
      identity: acpxProviderSessionIdentity(
        activeHost.identity(),
        activeHost.binding(),
      ),
      status,
      runId,
      turnId,
      sequence,
      pendingToolCount: tools.size,
      pendingInputCount: inputs.size,
      ...(turnId === null ? optionalBackgroundTasks(activeHost) : {}),
      pendingRuntimeRequests: [
        ...Array.from(inputs, ([requestId, pending]) => ({ requestId, type: "input", turnId: pending.turnId })),
        ...Array.from(permissions, ([requestId, pending]) => ({ requestId, type: "permission", turnId: pending.turnId })),
      ],
    };
  }
  if (request.command === "session.goal.get") {
    const activeHost = requireHost();
    return observedGoalProjection(activeHost.goalCapability(), activeHost.goalSnapshot(), turnId !== null);
  }
  if (request.command === "session.goal.set") {
    const activeHost = requireHost();
    if (Object.prototype.hasOwnProperty.call(request.params, "tokenBudget")) {
      throw new Error("The negotiated ACP goal extension does not support token budget control");
    }
    const objective = text(request.params.objective).trim();
    const status = text(request.params.status).trim();
    const action = objective
      ? "set"
      : status === "paused"
        ? "pause"
        : status === "active"
          ? "resume"
          : null;
    if (!action) throw new Error("session.goal.set requires an objective or active/paused status");
    const goal = await activeHost.controlGoal(action, objective || undefined);
    return observedGoalProjection(activeHost.goalCapability(), goal, turnId !== null);
  }
  if (request.command === "session.goal.clear") {
    const activeHost = requireHost();
    await activeHost.controlGoal("clear");
    return observedGoalProjection(activeHost.goalCapability(), null, turnId !== null);
  }
  if (request.command === "session.suspend") {
    disarmProviderTurn();
    if (turnId || tools.size > 0 || inputs.size > 0) {
      throw new Error("ACPX session is not at a safe suspension point");
    }
    // Cleanup retries must be able to reach the retained host. The command is
    // still serialized, and retainActiveHostCleanup keeps admission closed
    // until one sequential close proves ownership was released.
    const activeHost = requireHost({ allowCleanupRetry: true });
    const identity = acpxProviderSessionIdentity(
      activeHost.identity(),
      activeHost.binding(),
    );
    await closeSidecarHostForCommand(
      activeHost,
      boundedOptionalText(request.params.reason, "Paperclip suspension", 4_000),
      undefined,
      (cleanup) => retainActiveHostCleanup(activeHost, cleanup),
    );
    host = null;
    openParams = null;
    openEnvironment = null;
    runId = null;
    return { suspended: true, identity };
  }
  if (request.command === "session.close") {
    if (request.params.discardPersistentState === true) {
      throw new Error(
        "ACPX persistent state cannot be discarded by this sidecar",
      );
    }
    disarmProviderTurn();
    const closingTurnId = turnId;
    if (closingTurnId) rejectTurnWaiters(closingTurnId, "ACPX session closed");
    if (host) {
      const activeHost = host;
      await closeSidecarHostForCommand(
        activeHost,
        boundedOptionalText(request.params.reason, "Paperclip close", 4_000),
        undefined,
        (cleanup) => retainActiveHostCleanup(activeHost, cleanup),
      );
    }
    host = null;
    openParams = null;
    openEnvironment = null;
    runId = null;
    turnId = null;
    return { closed: true, discarded: false };
  }
  throw new Error("unreachable ACPX sidecar command");
}

function createRuntimeEventStep(
  currentTurnId: string,
  toolEvidence?: AcpxToolEvidence,
): { accept(event: AcpRuntimeEvent): void; settle(): void } {
  // ACP tool updates are deltas. Preserve the opening event's identity and
  // display metadata for later progress/completion frames before they cross
  // the sidecar boundary, matching the in-process ACPX driver path.
  const normalizeToolEvent = createAcpxToolEventNormalizer<AcpRuntimeEvent>();
  const piMessages = initializedAgent === "pi" ? createPiMessageProjection<AcpRuntimeEvent>() : null;
  const kimiMessages = initializedAgent === "kimi" ? createKimiMessageProjection<AcpRuntimeEvent>() : null;
  const normalizeMessage = kimiMessages ? kimiMessages.normalize : piMessages ? piMessages.normalize : initializedAgent === "grok"
    ? createGrokMessageNormalizer<AcpRuntimeEvent>()
    : initializedAgent === "antigravity"
      ? createAcpxToolBoundaryMessageNormalizer<AcpRuntimeEvent>("antigravity")
      : (event: AcpRuntimeEvent) => event;
  // Subagent lineage reads the bounded `_meta`, `rawInput`, and Antigravity
  // swarm annotations before they are dropped at this boundary. Only display
  // data leaves: a schema-checked delegation rich event and any child parent id.
  const antigravitySubagents = initializedAgent === "antigravity"
    ? createAntigravitySubagentLineageTracker<AcpRuntimeEventShape>()
    : null;
  const trackSubagents = initializedAgent === "claude"
    ? createClaudeSubagentLineageTracker<AcpRuntimeEventShape>((id) => stableProviderIdentity(id, "tool"))
    : initializedAgent === "grok"
      ? (grokSubagents ??= createGrokSubagentLineageTracker<AcpRuntimeEventShape>((id) => stableProviderIdentity(id, "tool")))
      : antigravitySubagents;
  const trackCursorTaskSubagents = initializedAgent === "cursor"
    ? createCursorTaskSubagentTracker()
    : null;
  const emitDelegationRichEvents = (
    lineageEvent: AcpRuntimeEventShape & {
      paperclipSubagent?: { delegationId?: string };
      paperclipSubagents?: readonly { delegationId?: string }[];
    },
    fallbackToolCallId: string,
  ): void => {
    if (lineageEvent.paperclipSubagents?.length) {
      for (const subagent of lineageEvent.paperclipSubagents) {
        const delegationId = acpxOpaqueToolItemId(String(subagent.delegationId ?? fallbackToolCallId));
        for (const mapped of canonicalProviderEventsFromAcpxRuntimeEvent(
          { ...lineageEvent, paperclipSubagent: subagent as never, paperclipSubagents: undefined },
          `${currentTurnId}:subagent`,
          currentTurnId,
        )) {
          if (mapped.payload.schema !== "paperclip.delegation.v1") continue;
          const rich = withDelegationIdentity(mapped, delegationId);
          try {
            validateAcpxRichEvent(rich);
            emit("runtime.rich_event", { ...rich }, currentTurnId);
          } catch {
            // Display-only lineage must never fail the provider turn.
          }
        }
      }
      return;
    }
    if (!lineageEvent.paperclipSubagent) return;
    // Rust names the tool call (and each child's parentItemId) with
    // acpx_opaque_item_id; the delegation must use the same identity.
    const delegationId = acpxOpaqueToolItemId(String(lineageEvent.paperclipSubagent.delegationId ?? fallbackToolCallId));
    for (const mapped of canonicalProviderEventsFromAcpxRuntimeEvent(lineageEvent, `${currentTurnId}:subagent`, currentTurnId)) {
      if (mapped.payload.schema !== "paperclip.delegation.v1") continue;
      const rich = withDelegationIdentity(mapped, delegationId);
      try {
        validateAcpxRichEvent(rich);
        emit("runtime.rich_event", { ...rich }, currentTurnId);
      } catch {
        // Display-only lineage must never fail the provider turn.
      }
    }
  };
  const projectToolEvent = acpxProfileActivity(openParams?.agent ?? initializedAgent).createToolEventProjection?.()
    ?? ((event: AcpRuntimeEvent) => event);
  const accept = (raw: AcpRuntimeEvent): void => {
    toolUseAdmission?.observe(currentTurnId, raw);
    toolEvidence?.tool(raw);
    const event = projectToolEvent(raw);
    if (!event) return;
    // Claude hook lifecycle rides on session_info_update `_meta`; publish it
    // as schema-validated display activity rather than a raw status event.
    const hook = claudeHookCanonicalEvent(event);
    if (hook) {
      try { validateAcpxRichEvent(hook); emit("runtime.rich_event", { ...hook }, currentTurnId); } catch { /* display only */ }
      return;
    }
    const cursorDelegation = trackCursorTaskSubagents?.(event) ?? null;
    if (cursorDelegation) {
      try {
        validateAcpxRichEvent(cursorDelegation);
        emit("runtime.rich_event", { ...cursorDelegation }, currentTurnId);
      } catch {
        // Display-only delegation projection must never fail the provider turn.
      }
      return;
    }
    const normalizedTool = normalizeToolEvent(withSidecarToolDetail(event, boundRuntimeEventForNormalization(event)));
    const lineage = trackSubagents && event.type === "tool_call" && normalizedTool.type === "tool_call" && typeof normalizedTool.toolCallId === "string"
      ? trackSubagents({
          type: "tool_call",
          toolCallId: normalizedTool.toolCallId,
          tag: event.tag,
          title: event.title,
          status: event.status,
          rawInput: event.rawInput,
          rawOutput: event.rawOutput,
          content: event.content,
          paperclipToolDetail: (event as { paperclipToolDetail?: unknown }).paperclipToolDetail,
          paperclipAntigravitySwarm: (event as { paperclipAntigravitySwarm?: unknown }).paperclipAntigravitySwarm,
          _meta: boundedAcpMeta((event as { _meta?: unknown })._meta),
        })
      : null;
    const sanitized = sanitizeRuntimeEvent(
      normalizeMessage(
        lineage?.paperclipSuppressToolExecution
          ? ({ ...normalizedTool, paperclipSuppressToolExecution: true } as unknown as AcpRuntimeEvent)
          : normalizedTool,
      ),
    );
    if (lineage?.paperclipParentToolCallId) sanitized.parentToolCallId = lineage.paperclipParentToolCallId;
    if (!lineage?.paperclipSuppressToolExecution) {
      emit("runtime.event", sanitized, currentTurnId);
    }
    if (lineage?.paperclipSubagent || lineage?.paperclipSubagents?.length) {
      emitDelegationRichEvents(lineage, String(sanitized.toolCallId));
    }
    if (lineage?.paperclipSettledSubagents?.length) {
      for (const settled of lineage.paperclipSettledSubagents) {
        const delegationId = acpxOpaqueToolItemId(settled.toolCallId);
        for (const mapped of canonicalProviderEventsFromAcpxRuntimeEvent(
          {
            type: "tool_call",
            tag: "tool_call_update",
            toolCallId: settled.toolCallId,
            status: settled.subagent.state ?? "completed",
            paperclipSubagent: settled.subagent,
          },
          `${currentTurnId}:subagent`,
          currentTurnId,
        )) {
          const rich = withDelegationIdentity(mapped, delegationId);
          try {
            validateAcpxRichEvent(rich);
            emit("runtime.rich_event", { ...rich }, currentTurnId);
          } catch {
            // Display-only lineage must never fail the provider turn.
          }
        }
      }
    }
  };
  return {
    accept,
    settle: () => {
      piMessages?.settle();
      kimiMessages?.settle();
      if (antigravitySubagents) {
        for (const settled of antigravitySubagents.settle()) {
          emitDelegationRichEvents(settled, String(settled.toolCallId ?? ""));
        }
      }
    },
  };
}

/** Turns whose native plan approval was declined after capturing the proposal. */
const planProposalTurns = new Set<string>();

function applySidecarCompactionTerminal(
  terminal: Record<string, unknown>,
  tripped: ClaudeCompactionLoopTrip | null,
  agent: string | undefined,
  sessionFailure?: AcpxTerminalSessionFailure,
): Record<string, unknown> {
  if (tripped) {
    return {
      status: "failed",
      error: {
        code: tripped.code,
        message: tripped.message,
        retryable: false,
      },
    };
  }
  if (agent === "claude" && terminal.status === "failed") {
    const err = record(terminal.error);
    const haystack = [
      text(err.message),
      text(record(err.providerFailure).message),
      sessionFailure?.title,
      sessionFailure?.details,
    ]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join("\n");
    if (haystack && isClaudeContextWindowExhaustedText(haystack)) {
      return {
        ...terminal,
        error: { ...err, code: CONTEXT_WINDOW_EXHAUSTED_ERROR_CODE, retryable: false },
      };
    }
  }
  return terminal;
}

async function pumpTurn(
  currentTurnId: string,
  runtimeTurn: AcpxRuntimeTurn,
  activeHost: AcpxRuntimeHost,
  usageBefore: unknown,
  drainExtensions: () => Promise<void>,
  activity: AcpxActivityAdapter,
  toolEvidence?: AcpxToolEvidence,
  sessionFailure: { value?: AcpxTerminalSessionFailure } = {},
): Promise<void> {
  let terminal: Record<string, unknown>;
  let compactionInterrupted = false;
  claudeCompactionTracker.beginTurn();
  const stalledToolWatchdog = createAcpxStalledToolWatchdog({
    timeoutMs: resolveAcpxStalledToolTimeoutMs(openEnvironment ?? process.env),
    isWaitingForUser: () => permissions.size > 0 || inputs.size > 0,
    onStall: (trip) => {
      diagnostic(trip.code, trip.message);
      void activeHost.interruptActiveTurn(trip.code).catch(() => undefined);
    },
  });
  activeStalledToolWatchdog = stalledToolWatchdog;
  try {
    const step = createRuntimeEventStep(currentTurnId, toolEvidence);
    for await (const event of runtimeTurn.events) {
      stalledToolWatchdog.observe(event);
      step.accept(event);
      if (!compactionInterrupted && openParams?.agent === "claude" && claudeCompactionTracker.tripped) {
        compactionInterrupted = true;
        void activeHost.interruptActiveTurn(claudeCompactionTracker.tripped.code).catch(() => undefined);
      }
    }
    const result = await runtimeTurn.result;
    if (result.status === "completed") step.settle();
    await drainExtensions();
    try {
      const usageAfter = await readSidecarHostStatusWithin(activeHost);
      try {
        const notice = activity.usageNotice?.(usageBefore, usageAfter, runtimeTurn.requestId, currentTurnId);
        if (notice) { validateAcpxRichEvent(notice); emit("runtime.rich_event", { ...notice }, currentTurnId); }
      } catch {
        // Optional diagnostics must not suppress standard usage or terminal settlement.
      }
      const usage = persistedAcpxTurnUsage(
        usageBefore,
        usageAfter,
        runtimeTurn.requestId,
        openParams?.agent,
      );
      if (usage) {
        const estimate = acpxUsageEstimateNotice(usage, `${currentTurnId}:usage-estimate`);
        if (estimate) { validateAcpxRichEvent(estimate); emit("runtime.rich_event", { ...estimate }, currentTurnId); }
        emit(
          "runtime.event",
          sanitizeRuntimeEvent(usage as unknown as AcpRuntimeEvent),
          currentTurnId,
        );
      }
    } catch (error) {
      // Missing usage must stay unknown, but an accounting read failure must
      // not replace the provider's authoritative completed/cancelled result.
      diagnostic("acpx_terminal_usage_unavailable", safeMessage(error));
    }
    terminal = openParams ? acpxTerminalResult(result, openParams.agent, process.env, sessionFailure.value) : boundedSidecarValue(result);
    terminal = applySidecarCompactionTerminal(
      terminal,
      openParams?.agent === "claude" ? claudeCompactionTracker.tripped : null,
      openParams?.agent,
      sessionFailure.value,
    );
  } catch (error) {
    terminal = {
      status: "failed",
      error: {
        ...(error instanceof AcpxApprovalRequiredError || error instanceof AcpxProviderProcessLostError ? { code: error.code } : {}),
        message: safeMessage(error),
        retryable: false,
        ...(openParams ? { providerFailure: acpxProviderFailure(error, openParams.agent, "turn", process.env, false, sessionFailure.value) ?? undefined } : {}),
      },
    };
  } finally {
    stalledToolWatchdog.dispose();
    if (activeStalledToolWatchdog === stalledToolWatchdog) activeStalledToolWatchdog = null;
    rejectTurnWaiters(currentTurnId, "ACPX turn became terminal");
    if (turnId === currentTurnId) turnId = null;
  }
  terminal = applyAcpxStalledToolTerminal(terminal, stalledToolWatchdog);
  emitSettledTurnTerminal(currentTurnId, terminal, activeHost);
}

function publishPlanProposal(currentTurnId: string, activeHost: AcpxRuntimeHost, proposal: AcpxPlanProposal): void {
  if (turnId !== currentTurnId || host !== activeHost) return;
  const event = claudePlanProposalEvent(proposal);
  validateAcpxRichEvent(event);
  emit("runtime.rich_event", { ...event }, currentTurnId);
  planProposalTurns.add(currentTurnId);
}

function emitSettledTurnTerminal(
  currentTurnId: string,
  terminal: Record<string, unknown>,
  activeHost: AcpxRuntimeHost,
  providerStarted = false,
): void {
  // Declining Claude's native plan approval interrupts its turn. The captured
  // proposal is this turn's deliverable, so the turn completes normally.
  const declinedPlan = planProposalTurns.delete(currentTurnId)
    && (terminal.status === "cancelled" || (providerStarted && terminal.status === "completed"));
  emitTurnTerminal(currentTurnId, declinedPlan ? { status: "completed", stopReason: "end_turn" } : terminal, activeHost, declinedPlan);
}

function emitTurnTerminal(
  currentTurnId: string,
  terminal: Record<string, unknown>,
  activeHost: AcpxRuntimeHost,
  declinedPlan: boolean,
): void {
  // A terminal frame is also runnerd's permission to recycle this provider.
  // Publish it only after no callback can inherit this turn's mutable binding.
  // runnerd can settle this turn offline using the same observation as session.goal.get.
  // Fall back to the original terminal frame if the observation is unavailable or too large.
  let goalAtTerminal: ReturnType<typeof observedGoalProjection> | undefined;
  try {
    goalAtTerminal = observedGoalProjection(activeHost.goalCapability(), activeHost.goalSnapshot(), turnId !== null);
  } catch {
    // The terminal stays authoritative even if the optional observation fails.
  }
  const backgroundTasks = terminal.status === "completed" && !declinedPlan ? sidecarBackgroundTasks(activeHost) : null;
  providerTurnArmed = false;
  providerTurnOffer = initializedAgent === "claude" && (backgroundTasks?.live ?? 0) > 0 ? currentTurnId : null;
  if (providerTurnOffer === null) providerTurnArming?.();
  if (goalAtTerminal || backgroundTasks) {
    const payload = { ...terminal, ...(goalAtTerminal ? { goalAtTerminal } : {}), ...(backgroundTasks ? { backgroundTasks } : {}) };
    // Rust admits the payload separately from the larger sidecar frame.
    if (Buffer.byteLength(JSON.stringify(payload)) <= MAX_EVENT_PAYLOAD_BYTES
      && emit("runtime.turn_terminal", payload, currentTurnId)) return;
  }
  emit("runtime.turn_terminal", terminal, currentTurnId);
}

async function consumeProviderCycles(activeHost: AcpxRuntimeHost, cycles: AcpxProviderCycleStream): Promise<void> {
  for (let item = await cycles.next(); item !== null; item = await cycles.next()) {
    if (item.type === "lost") providerTurnsLost(activeHost);
    if (item.type !== "started") continue;
    const currentTurnId = boundedIdentity(item.requestId, "turnId");
    if (await adoptProviderCycle(activeHost, cycles, currentTurnId)) await pumpProviderTurn(currentTurnId, cycles, activeHost);
  }
}

async function adoptProviderCycle(activeHost: AcpxRuntimeHost, cycles: AcpxProviderCycleStream, currentTurnId: string): Promise<boolean> {
  const attached = () => host === activeHost && runId !== null && !closing;
  const admissible = () => attached() && turnId === null;
  if (attached() && !providerTurnArmed && (turnId !== null || providerTurnOffer !== null)) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => providerTurnArming?.(), PROVIDER_TURN_ARMING_WAIT_MS);
      timer.unref?.();
      providerTurnArming = () => {
        clearTimeout(timer);
        providerTurnArming = null;
        resolve();
      };
    });
  }
  if (!admissible() || !providerTurnArmed) {
    disarmProviderTurn();
    cycles.drop();
    return false;
  }
  providerTurnArmed = false;
  turnId = currentTurnId;
  providerTurnId = currentTurnId;
  toolUseAdmission?.beginTurn(currentTurnId);
  const adopted = cycles.adopt({
    onPermissionRequest: (request, context) => waitForPermission(currentTurnId, "claude", request, context).finally(() => activeStalledToolWatchdog?.observeProgress()),
    onPlanProposal: (proposal) => publishPlanProposal(currentTurnId, activeHost, proposal),
    busy: () => turnId === currentTurnId && (tools.size > 0 || normalizingTools.size > 0 || permissions.size > 0 || inputs.size > 0),
  });
  if (!adopted) {
    turnId = null;
    providerTurnId = null;
    cycles.drop();
    return false;
  }
  emit("runtime.turn_started", { origin: GENERATED_ACPX_PROVIDER_TURN_ORIGIN }, currentTurnId);
  return true;
}

/**
 * A workflow keeps running after its turn. Between turns runnerd admits its
 * updates only while it waits for Claude's own next turn, so send nothing when
 * no such wait is offered or armed.
 */
function publishWorkflow(activeHost: AcpxRuntimeHost, event: CanonicalProviderEvent): void {
  if (host !== activeHost || runId === null || closing) return;
  if (turnId === null && !providerTurnArmed && providerTurnOffer === null) return;
  try {
    validateAcpxRichEvent(event);
    emit("runtime.rich_event", { ...event }, turnId);
  } catch {
    // Display-only progress must never fail the provider turn.
  }
}

function providerTurnsLost(activeHost: AcpxRuntimeHost): void {
  if (host !== activeHost || !providerTurnArmed || turnId !== null) return;
  disarmProviderTurn();
  diagnostic(GENERATED_ACPX_PROVIDER_TURN_LOST_CODE, "The provider exited while runnerd awaited Claude's own turn.");
}

function disarmProviderTurn(): void {
  providerTurnArmed = false;
  providerTurnOffer = null;
  providerTurnArming?.();
}

async function pumpProviderTurn(currentTurnId: string, cycles: AcpxProviderCycleStream, activeHost: AcpxRuntimeHost): Promise<void> {
  let terminal: Record<string, unknown>;
  let compactionInterrupted = false;
  claudeCompactionTracker.beginTurn();
  const stalledToolWatchdog = createAcpxStalledToolWatchdog({
    timeoutMs: resolveAcpxStalledToolTimeoutMs(openEnvironment ?? process.env),
    isWaitingForUser: () => permissions.size > 0 || inputs.size > 0,
    onStall: (trip) => {
      diagnostic(trip.code, trip.message);
      providerCycles?.cancel();
      void activeHost.close({ reason: trip.code }).catch(() => undefined);
    },
  });
  activeStalledToolWatchdog = stalledToolWatchdog;
  try {
    const step = createRuntimeEventStep(currentTurnId);
    let item = await cycles.next();
    for (; item?.type === "event"; item = await cycles.next()) {
      stalledToolWatchdog.observe(item.event);
      step.accept(item.event);
      if (!compactionInterrupted && openParams?.agent === "claude" && claudeCompactionTracker.tripped) {
        compactionInterrupted = true;
        providerCycles?.cancel();
        void activeHost.close({ reason: claudeCompactionTracker.tripped.code }).catch(() => undefined);
      }
    }
    const result = item?.type === "ended" ? item.result
      : { status: "failed" as const, error: { code: CLAUDE_PROVIDER_TURN_CLOSED, message: "Claude's own turn ended without its result.", retryable: false } };
    if (result.status === "completed") {
      step.settle();
      if (result.usage) emit("runtime.event", sanitizeRuntimeEvent(result.usage as unknown as AcpRuntimeEvent), currentTurnId);
      terminal = { status: "completed", stopReason: result.stopReason };
    } else if (result.status === "cancelled") {
      terminal = { status: "cancelled", stopReason: result.stopReason };
    } else {
      terminal = { status: "failed", error: result.error };
    }
    terminal = applySidecarCompactionTerminal(
      terminal,
      openParams?.agent === "claude" ? claudeCompactionTracker.tripped : null,
      openParams?.agent,
    );
  } catch (error) {
    terminal = { status: "failed", error: { message: safeMessage(error), retryable: false } };
  } finally {
    stalledToolWatchdog.dispose();
    if (activeStalledToolWatchdog === stalledToolWatchdog) activeStalledToolWatchdog = null;
    rejectTurnWaiters(currentTurnId, "ACPX turn became terminal");
    if (turnId === currentTurnId) turnId = null;
    if (providerTurnId === currentTurnId) providerTurnId = null;
  }
  terminal = applyAcpxStalledToolTerminal(terminal, stalledToolWatchdog);
  emitSettledTurnTerminal(currentTurnId, terminal, activeHost, true);
}

function optionalBackgroundTasks(activeHost: AcpxRuntimeHost): { backgroundTasks?: GeneratedAcpxBackgroundTasks } {
  const backgroundTasks = sidecarBackgroundTasks(activeHost);
  return backgroundTasks ? { backgroundTasks } : {};
}

function sidecarBackgroundTasks(activeHost: AcpxRuntimeHost): GeneratedAcpxBackgroundTasks | null {
  if (initializedAgent === null) return null;
  if (initializedAgent === "claude" && !toolUseAdmission?.hasRoomForAnotherTurn()) return null;
  try {
    const state = readGeneratedAcpxBackgroundTasks(activeHost.backgroundTaskState());
    if (state === null) return null;
    if (initializedAgent !== "claude" && state.live !== 0) return null;
    return state;
  } catch {
    return null;
  }
}

async function waitForTool(call: RunnerToolCall, internal = false): Promise<unknown> {
  const cycleDecision = providerCycles?.decisionFor(call.providerToolUseId);
  if (cycleDecision) await cycleDecision;
  const activeTurnId = turnId;
  const activeRunId = runId;
  if (!activeTurnId || !activeRunId || call.signal.aborted) {
    throw new Error("ACPX tool call is not bound to an active turn");
  }
  let callId: string;
  if (toolUseAdmission && !internal) {
    callId = boundedIdentity(await toolUseAdmission.admit(activeTurnId, call.providerToolUseId, call.signal), "callId");
    if (turnId !== activeTurnId || runId !== activeRunId || call.signal.aborted) {
      throw new Error("ACPX tool call is not bound to an active turn");
    }
  } else {
    const providerCallId = boundedIdentity(call.callId, "callId");
    callId = callIdNamespace === null
      ? providerCallId
      : boundedIdentity(`${callIdNamespace}:${providerCallId}`, "callId");
  }
  if (tools.has(callId) || normalizingTools.has(callId) || abortedTools.has(callId))
    throw new Error("ACPX tool call is duplicated");
  const operationId = boundedIdentity(call.tool, "operationId");
  if (tools.size + normalizingTools.size >= MAX_PENDING_TOOLS) {
    throw new Error("ACPX pending tool limit reached");
  }
  if (
    operationId === PRP_COMPLETION_TOOL_NAME ||
    operationId === PRP_BLOCK_TOOL_NAME
  ) {
    let completionInput: unknown;
    normalizingTools.add(callId);
    try {
      completionInput = await resolveCompletionContinuation(call.arguments, activeRunId, () => waitForTool({
        tool: "get_task_context", callId: `continuation:${randomUUID()}`, arguments: {}, signal: call.signal,
      }, true));
    } finally {
      normalizingTools.delete(callId);
    }
    if (turnId !== activeTurnId || runId !== activeRunId || call.signal.aborted) {
      throw new Error("ACPX completion was cancelled or its binding changed");
    }
    const validation = validatePrpStructuredRunResult(completionInput);
    if (!validation.ok) {
      throw new Error("ACPX semantic result failed PRP schema validation");
    }
    const blocked = validation.result.reportedWorkDisposition === "blocked";
    if (
      (operationId === PRP_BLOCK_TOOL_NAME && !blocked) ||
      (operationId === PRP_COMPLETION_TOOL_NAME && blocked)
    ) {
      throw new Error(
        "ACPX semantic result disposition does not match its terminal operation",
      );
    }
    // Semantic result identity must survive the wire encoder unchanged. Its
    // display-text Unicode repair is unsuitable for authenticated result data.
    try {
      if (stringifyAcpxSidecarFrame(validation.result) !== JSON.stringify(validation.result)) {
        throw new Error("Semantic input changes during encoding");
      }
    } catch {
      throw new Error("ACPX semantic result cannot be encoded without changing its identity");
    }
    // The authenticated runner bridge must admit this built-in invocation
    // before the provider sees a result. Keep the call pending until runnerd
    // sends tool.resolve after the server's completion feedback accepts it.
    // This is the same roundtrip used by ordinary dynamic tools; emitting a
    // local semantic_result here would let an invalid review handoff appear
    // accepted before the server has checked it.
    const commitNormalizedInput = call.captureNormalizedInput?.(validation.result);
    const forwarded = emit(
      "runtime.tool_called",
      {
        callId,
        operationId,
        input: validation.result,
      },
      activeTurnId,
    );
    if (!forwarded) throw new Error("ACPX semantic tool call exceeds the sidecar frame limit");
    return await new Promise((settle, reject) => {
      const abort = () => {
        const pending = tools.get(callId);
        if (!pending || !tools.delete(callId)) return;
        pending.cleanup();
        reject(new Error("ACPX tool call was cancelled"));
      };
      call.signal.addEventListener("abort", abort, { once: true });
      tools.set(callId, {
        turnId: activeTurnId,
        startedAt: performance.now(),
        settle: (result) => {
          // A pipe write alone does not prove receiver admission. Only this
          // call's turn-bound tool.resolve success confirms runnerd accepted
          // the validated body; rejection, cancellation and timeout stay null.
          commitNormalizedInput?.();
          settle(result);
        },
        reject,
        cleanup: () => call.signal.removeEventListener("abort", abort),
      });
      if (call.signal.aborted) abort();
    });
  }
  const toolCall = { callId, operationId, input: record(call.arguments) };
  let encodedToolCall: string;
  try { encodedToolCall = stringifyAcpxSidecarFrame(toolCall); } catch {
    throw new Error("ACPX tool arguments cannot be encoded for the Runner");
  }
  if (Buffer.byteLength(encodedToolCall) > MAX_EVENT_PAYLOAD_BYTES) {
    throw new Error(`ACPX tool arguments exceed the ${MAX_EVENT_PAYLOAD_BYTES / 1024} KiB tool-call limit`);
  }
  assertSemanticInputJsonBounds(toolCall.input, "ACPX tool arguments");
  if (!emit("runtime.tool_called", toolCall, activeTurnId)) {
    throw new Error("ACPX tool call exceeds the sidecar frame limit");
  }
  return await new Promise((settle, reject) => {
    const abort = () => {
      const pending = tools.get(callId);
      if (!pending || !tools.delete(callId)) return;
      pending.cleanup();
      if (turnId === activeTurnId) {
        if (abortedTools.size >= MAX_PENDING_TOOLS) {
          const oldest = abortedTools.keys().next().value;
          if (oldest !== undefined) abortedTools.delete(oldest);
        }
        abortedTools.set(callId, activeTurnId);
      }
      reject(new Error("ACPX tool call was cancelled"));
    };
    call.signal.addEventListener("abort", abort, { once: true });
    tools.set(callId, {
      turnId: activeTurnId,
      startedAt: performance.now(),
      settle,
      reject,
      cleanup: () => call.signal.removeEventListener("abort", abort),
    });
    if (call.signal.aborted) abort();
  });
}

async function waitForPermission(
  activeTurnId: string,
  agent: QualifiedAcpxAgent,
  request: AcpPermissionRequest,
  context: { signal: AbortSignal; responseDelivery?: Promise<void> },
  toolEvidence?: AcpxToolEvidence,
): Promise<AcpPermissionDecision> {
  const { signal } = context;
  if (turnId !== activeTurnId || signal.aborted || permissions.size >= MAX_PENDING_INPUTS) {
    return { outcome: "cancel" };
  }
  const normalized = normalizeAcpxPermission(request, {
    provider: agent, workingDirectory: openParams?.workingDirectory,
    ...(["pi", "copilot"].includes(agent) ? { allowAlwaysScope: "session" } : {}),
  });
  const responseDelivery = requireAcpxResponseDelivery(context);
  const requestId = stableRequestId(activeTurnId, ++requestSequence, normalized.toolCallId);
  return await new Promise((settle) => {
    const abort = () => {
      if (!permissions.delete(requestId)) return;
      signal.removeEventListener("abort", abort);
      settle({ outcome: "cancel" });
    };
    permissions.set(requestId, {
      turnId: activeTurnId, normalized, settle, responseDelivery,
      deliveredEvidence: toolEvidence?.permission(request, requestId, normalized.choices.map(choice => choice.key)),
      cleanup: () => signal.removeEventListener("abort", abort),
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    emit("runtime.permission_requested", {
      requestId, kind: normalized.kind, title: normalized.title,
      toolCallId: normalized.toolCallId, choices: normalized.choices,
      origin: { adapter: "acpx-runtime-sidecar", provider: agent, method: "session/request_permission" },
    }, activeTurnId);
  });
}

async function waitForInput(
  activeTurnId: string,
  request: AcpElicitationRequest,
  context: AcpElicitationContext,
): Promise<AcpElicitationResponse> {
  if (turnId !== activeTurnId || context.signal.aborted) {
    return { action: "cancel" };
  }
  if (inputs.size >= MAX_PENDING_INPUTS) {
    diagnostic(
      "runtime_input_limit_reached",
      "The active ACPX turn has too many pending input requests.",
    );
    return { action: "cancel" };
  }
  let normalized: NormalizedAcpForm | null;
  try {
    normalized = normalizeAcpFormElicitation(request);
  } catch (error) {
    diagnostic("runtime_input_rejected", safeMessage(error));
    return { action: "cancel" };
  }
  if (!normalized) {
    diagnostic(
      "runtime_input_unsupported",
      "The ACPX provider requested an unsupported input mode.",
    );
    return { action: "cancel" };
  }
  if (
    normalized.questionSet.questions.some(
      (question) => question.textValidation?.pattern !== undefined,
    )
  ) {
    diagnostic(
      "runtime_input_pattern_unsupported",
      "ACPX form patterns require a bounded regular expression dialect.",
    );
    return { action: "cancel" };
  }
  return await waitForExtensionInput(activeTurnId, {
    method: "elicitation/create", questionSet: normalized.questionSet,
    resolve: resolution => elicitationResponse(normalized, resolution) as unknown as Record<string, unknown>,
    cancel: () => ({ action: "cancel" }),
  }, context) as unknown as AcpElicitationResponse;
}

async function waitForExtensionInput(
  activeTurnId: string,
  input: AcpxExtensionInput,
  context: { requestId: string | number | null; signal: AbortSignal; responseDelivery?: Promise<void> },
): Promise<Record<string, unknown>> {
  if (turnId !== activeTurnId || context.signal.aborted || inputs.size >= MAX_PENDING_INPUTS) return input.cancel();
  const responseDelivery = requireAcpxResponseDelivery(context);
  const toolCallId = acpxProfileActivity(openParams?.agent ?? initializedAgent).inputToolIdentity?.(input);
  const requestId = stableRequestId(activeTurnId, ++requestSequence, context.requestId);
  return await new Promise((settle) => {
    const abort = () => {
      const pending = inputs.get(requestId);
      if (!pending || !inputs.delete(requestId)) return;
      pending.cleanup();
      settle(input.cancel());
    };
    inputs.set(requestId, {
      turnId: activeTurnId, questionSet: input.questionSet, responseDelivery,
      prepareResolution: resolution => {
        const response = input.resolve(resolution);
        return () => settle(response);
      },
      cancel: () => settle(input.cancel()),
      cleanup: () => context.signal.removeEventListener("abort", abort),
    });
    context.signal.addEventListener("abort", abort, { once: true });
    emit("runtime.input_requested", {
      requestId, questionSet: input.questionSet,
      ...(toolCallId === undefined ? {} : { toolCallId }),
      origin: { adapter: "acpx-runtime-sidecar", provider: openParams?.agent ?? initializedAgent ?? "unknown", method: input.method },
    }, activeTurnId);
    if (context.signal.aborted) abort();
  });
}

function elicitationResponse(
  normalized: NormalizedAcpForm,
  resolution: HarnessRuntimeRequestResolution,
): AcpElicitationResponse {
  if (resolution.action === "submit") {
    if (!("response" in resolution)) {
      throw new Error("ACPX form submission requires a canonical response");
    }
    return normalized.accept(resolution.response);
  }
  if (resolution.action === "decline" || resolution.action === "cancel") {
    return { action: resolution.action };
  }
  throw new Error("unsupported ACPX input resolution action");
}

function rejectTurnWaiters(terminalTurnId: string, message: string): void {
  toolUseAdmission?.endTurn(terminalTurnId);
  for (const [requestId, pending] of permissions) {
    if (pending.turnId !== terminalTurnId || !permissions.delete(requestId)) continue;
    pending.cleanup();
    pending.settle({ outcome: "cancel" });
  }
  for (const [callId, pending] of tools) {
    if (pending.turnId !== terminalTurnId || !tools.delete(callId)) continue;
    pending.cleanup();
    pending.reject(new Error(message));
  }
  for (const [callId, abortedTurnId] of abortedTools) {
    if (abortedTurnId === terminalTurnId) abortedTools.delete(callId);
  }
  for (const [requestId, pending] of inputs) {
    if (pending.turnId !== terminalTurnId || !inputs.delete(requestId))
      continue;
    pending.cleanup();
    pending.cancel();
  }
}

type BoundedRuntimeToolEvent = AcpRuntimeEvent & {
  paperclipBoundedTool: true;
  inputUpdated: boolean;
  paperclipOutput: Record<string, unknown>;
  paperclipFileChanges: ToolFileChange[] | null;
};

/**
 * Read tool facts (native name, command, exit, refusal reason) from the raw
 * update before rawInput is dropped, and attest a file-path argument as a
 * workspace-relative location when the provider sent no location.
 */
function withSidecarToolDetail(raw: AcpRuntimeEvent, bounded: AcpRuntimeEvent): AcpRuntimeEvent {
  if (raw.type !== "tool_call" || bounded.type !== "tool_call") return bounded;
  // A provider projection (profile-activity.ts) may already name the tool.
  const detail = { ...acpxToolDetailFromRuntimeEvent(raw), ...record(record(raw).paperclipToolDetail) };
  const inputPath = bounded.locations?.length ? undefined : acpxToolInputPath(raw);
  const locations = inputPath
    ? safeAcpxLocations([{ path: inputPath }], openParams?.workingDirectory, bounded.kind, bounded.title)
    : undefined;
  return {
    ...bounded,
    ...(locations?.length ? { locations } : {}),
    paperclipToolDetail: detail,
  } as AcpRuntimeEvent;
}

/** Re-key a single-child delegation event to the Rust tool identity. */
function withDelegationIdentity(
  event: ReturnType<typeof canonicalProviderEventsFromAcpxRuntimeEvent>[number],
  id: string,
): ReturnType<typeof canonicalProviderEventsFromAcpxRuntimeEvent>[number] {
  if (event.payload.schema !== "paperclip.delegation.v1") return event;
  const children = Array.isArray(event.payload.children)
    ? event.payload.children.map((child) => ({ ...(child as Record<string, unknown>), childId: id }))
    : [];
  return { ...event, itemId: id, payload: { ...event.payload, delegationId: id, children } };
}

let cachedWorkspaceRoots: { directory: string; roots: string[] } | null = null;
function sidecarWorkspaceRoots(): string[] {
  const directory = openParams?.workingDirectory;
  if (!directory) return [];
  if (cachedWorkspaceRoots?.directory !== directory) {
    cachedWorkspaceRoots = { directory, roots: workspaceRootsFor(directory) };
  }
  return cachedWorkspaceRoots.roots;
}

function boundRuntimeEventForNormalization(
  event: AcpRuntimeEvent,
): AcpRuntimeEvent {
  if (event.type !== "tool_call") return event;
  const title = boundedOptionalText(event.title, "", 4_000) || undefined;
  const kind = boundedOptionalText(event.kind, "", 4_000) || undefined;
  return {
    type: "tool_call",
    toolCallId:
      typeof event.toolCallId === "string" && event.toolCallId.trim()
        ? stableProviderIdentity(event.toolCallId, "tool")
        : undefined,
    title,
    kind,
    locations: safeAcpxLocations(
      event.locations,
      openParams?.workingDirectory,
      kind,
      title,
    ),
    text: boundedOptionalText(event.text, "", 4_000),
    status: boundedOptionalText(event.status, "", 100),
    tag: boundedOptionalText(event.tag, "", 160),
    // Keep only whether this update carried input; rawInput is intentionally dropped.
    inputUpdated: Object.prototype.hasOwnProperty.call(event, "rawInput") && event.rawInput !== undefined,
    paperclipBoundedTool: true,
    paperclipOutput: safeOutput(event.rawOutput),
    // ACP `diff` content (Claude Edit/Write) as bounded workspace-relative
    // patches; runner-core re-validates them before the canonical event.
    paperclipFileChanges: toolFileChangesFromAcpContent(
      event.content,
      event.locations,
      sidecarWorkspaceRoots(),
    ),
  } as BoundedRuntimeToolEvent;
}

function sanitizeRuntimeEvent(event: PiProjectedMessageEvent<AcpRuntimeEvent> & KimiProjectedMessageEvent<AcpRuntimeEvent>): Record<string, unknown> {
  const runtimeType = text(record(event).type);
  const planEntries = acpxPlanSnapshot(event);
  if (planEntries) return { type: "plan", entries: planEntries };
  const statusNotice = claudeStatusBannerNotice(event);
  if (statusNotice) return statusNotice;
  if (event.type === "text_delta") {
    return {
      type: event.stream === "thought" ? "thinking" : "text_delta",
      text: boundedOptionalText(event.text, "", 64 * 1024),
      stream: event.stream,
      tag: event.tag ?? null,
      ...(event.piMessageBoundary ? { piMessageBoundary: event.piMessageBoundary } : {}),
      ...(event.piMessageHistory ? { piMessageHistory: true } : {}),
      ...(event.assistantMessageBoundary ? { assistantMessageBoundary: event.assistantMessageBoundary } : {}),
      ...(event.assistantMessageHistory ? { assistantMessageHistory: true } : {}),
      messageId:
        typeof event.messageId === "string" && event.messageId.length > 0
          ? stableProviderIdentity(event.messageId, "message")
          : null,
    };
  }
  if (event.type === "status") {
    return boundedSidecarValue({
      type: "status",
      text: boundedOptionalText(event.text, "", 4_000),
      tag: event.tag ?? null,
      used: safeNonNegativeNumber(event.used),
      size: safeNonNegativeNumber(event.size),
      ...safeUsage(event.cost, event.breakdown),
      ...safeRateLimit(event),
      ...(claudeUserInputRead(event) ? { userInputRead: true } : {}),
    });
  }
  if (event.type === "tool_call") {
    const boundedTool = event as BoundedRuntimeToolEvent;
    const toolCallId =
      typeof event.toolCallId === "string" && event.toolCallId.trim()
        ? stableProviderIdentity(event.toolCallId, "tool")
        : null;
    if (toolCallId === null) {
      return {
        type: "provider_notice",
        severity: "warning",
        category: "acpx_tool_identity_missing",
        summary:
          "The qualified ACP agent emitted a tool update without a stable tool-call identity.",
      };
    }
    // Classification and the consumer must see the same title bytes. In
    // particular, a mutation token beyond the transport bound must not grant a
    // create-target attestation that runner-core cannot independently verify.
    const toolTitle =
      typeof event.title === "string"
        ? boundedSidecarText(event.title, 4_000)
        : null;
    // Classify the complete provider kind before retaining its bounded display
    // prefix. The canonical operation keeps runner-core and the location
    // attestation decision aligned even when the mutation token is outside the
    // retained prefix.
    const toolClassification = frameAcpxToolClassification(
      event.kind,
      toolTitle,
    );
    const toolCallIdentity = {
      type: "tool_call",
      toolCallId,
      tag:
        typeof event.tag === "string"
          ? boundedSidecarText(event.tag, 160)
          : null,
      status:
        typeof event.status === "string"
          ? boundedSidecarText(event.status, 100)
          : null,
      title: toolTitle,
      text: boundedOptionalText(event.text, "", 4_000) || null,
      // Preserve only the presence bit; rawInput itself never crosses the sidecar boundary.
      inputUpdated: boundedTool.paperclipBoundedTool === true
        ? boundedTool.inputUpdated
        : Object.prototype.hasOwnProperty.call(event, "rawInput") && event.rawInput !== undefined,
      ...toolClassification,
    };
    return boundedSidecarValue(
      {
        ...toolCallIdentity,
        locations:
          boundedTool.paperclipBoundedTool === true
            ? (event.locations ?? [])
            : safeAcpxLocations(
                event.locations,
                openParams?.workingDirectory,
                event.kind,
                toolTitle,
              ),
        ...(boundedTool.paperclipBoundedTool === true
          ? boundedTool.paperclipOutput
          : safeOutput(event.rawOutput)),
        ...sidecarToolDetail(record(event).paperclipToolDetail),
        ...(boundedTool.paperclipBoundedTool === true && boundedTool.paperclipFileChanges
          ? { fileChanges: boundedTool.paperclipFileChanges }
          : {}),
      },
      128 * 1024,
      toolCallIdentity,
    );
  }
  if (event.type === "error") {
    return {
      type: "error",
      code: event.code?.slice(0, 160) ?? null,
      message: safeText(event.message),
      retryable: event.retryable ?? false,
    };
  }
  if (event.type === "done") {
    return {
      type: "done",
      stopReason: event.stopReason?.slice(0, 160) ?? null,
    };
  }
  return {
    type: "provider_notice",
    category: `unclassified_acp_${safeCode(record(event).type, "unknown")}`,
    summary: "The qualified ACP agent emitted an unclassified runtime update.",
  };
}

/** Claude harness lifecycle text becomes a status notice, never part of the answer. */
function claudeStatusBannerNotice(event: AcpRuntimeEvent): Record<string, unknown> | null {
  if (initializedAgent !== "claude") return null;
  if (event.type === "tool_call") {
    claudeCompactionTracker.observeProgress();
    return null;
  }
  if (event.type !== "text_delta" || event.stream === "thought") return null;
  const banner = classifyClaudeStatusBanner(event.text, typeof event.messageId === "string" && event.messageId ? event.messageId : null);
  if (!banner) {
    if (event.text.trim().length > 0) claudeCompactionTracker.observeProgress();
    return null;
  }
  const { noticeSequence } = claudeCompactionTracker.observeBanner(banner);
  return {
    type: "provider_notice",
    severity: banner.severity,
    category: banner.category,
    summary: banner.summary,
    ...(banner.category === "context_compaction" ? { noticeKey: `compaction-${noticeSequence}` } : {}),
    ...(banner.phase || banner.details.length > 0
      ? { details: [...(banner.phase ? [{ name: "Phase", value: banner.phase }] : []), ...banner.details] }
      : {}),
  };
}

function sanitizeRuntimeStatus(value: unknown): Record<string, unknown> {
  const status = record(value);
  const models = record(status.models);
  return boundedSidecarValue(
    {
      summary: safeText(text(status.summary)).slice(0, 4_000) || null,
      agentSessionId:
        safeText(text(status.agentSessionId)).slice(0, 240) || null,
      models: {
        currentModelId:
          safeText(text(models.currentModelId)).slice(0, 240) || null,
        availableModelCount: Array.isArray(models.availableModelIds)
          ? Math.min(models.availableModelIds.length, 100_000)
          : 0,
      },
    },
    32 * 1024,
  );
}

/**
 * Claude forwards its SDK `rate_limit_event` as
 * `usage_update._meta["_claude/rateLimit"]`. Pass only the window fields the
 * rate-limit normalizer reads; billing and overage details stay behind.
 */
function safeRateLimit(event: unknown): Record<string, unknown> {
  const raw = record(event);
  if (raw.tag !== "usage_update") return {};
  const info = record(record(raw._meta)["_claude/rateLimit"]);
  if (Object.keys(info).length === 0) return {};
  const status = ["allowed", "allowed_warning", "rejected"].includes(String(info.status)) ? info.status : null;
  const rateLimitType = typeof info.rateLimitType === "string" && /^[a-z0-9_]{1,64}$/.test(info.rateLimitType)
    ? info.rateLimitType
    : null;
  const utilization = typeof info.utilization === "number" && Number.isFinite(info.utilization) && info.utilization >= 0
    ? Math.min(info.utilization, 10)
    : null;
  const resetsAt = safeNonNegativeNumber(info.resetsAt);
  if (status === null && utilization === null) return {};
  return { rateLimit: { status, rateLimitType, utilization, resetsAt } };
}

function safeUsage(cost: unknown, breakdown: unknown): Record<string, unknown> {
  const nativeCost = record(cost);
  const nativeBreakdown = record(
    qualifiedAcpxUsageBreakdown(initializedAgent, breakdown),
  );
  return {
    cost:
      cost === undefined || cost === null
        ? null
        : {
            amount: safeNonNegativeNumber(nativeCost.amount),
            ...(nativeCost.basis === "turn" ? { basis: "turn" } : {}),
            currency: safeText(text(nativeCost.currency)).slice(0, 16) || null,
          },
    breakdown:
      breakdown === undefined || breakdown === null
        ? null
        : {
            inputTokens: safeNonNegativeNumber(nativeBreakdown.inputTokens),
            outputTokens: safeNonNegativeNumber(nativeBreakdown.outputTokens),
            cachedReadTokens: safeNonNegativeNumber(
              nativeBreakdown.cachedReadTokens,
            ),
            cachedWriteTokens: safeNonNegativeNumber(
              nativeBreakdown.cachedWriteTokens,
            ),
            thoughtTokens: safeNonNegativeNumber(nativeBreakdown.thoughtTokens),
            totalTokens: safeNonNegativeNumber(nativeBreakdown.totalTokens),
          },
  };
}

function safeNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function safeOutput(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) {
    return {
      output: null,
      outputBytes: 0,
      outputTruncated: false,
      outputDigest: null,
    };
  }
  let raw: string;
  try {
    raw = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return {
      output: null,
      outputBytes: 0,
      outputTruncated: false,
      outputDigest: null,
    };
  }
  if (!raw) {
    return {
      output: null,
      outputBytes: 0,
      outputTruncated: false,
      outputDigest: null,
    };
  }
  const redacted = redactSecrets(raw);
  const bytes = Buffer.from(redacted);
  return {
    output: bytes
      .subarray(Math.max(0, bytes.length - 64 * 1024))
      .toString("utf8"),
    outputBytes: bytes.length,
    outputTruncated: bytes.length > 64 * 1024,
    outputDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
  };
}

// Generated from the sidecar schema's closed session.open parameter set.
const OPEN_PARAMS: ReadonlySet<string> = new Set(GENERATED_ACPX_SIDECAR_OPEN_PARAMS);

/**
 * A request the sidecar refuses by its own parameter contract (Runner and
 * sidecar disagree) carries a closed code, so the Runner names the class.
 * The messages are the sidecar's own text; typed refusals keep their code.
 */
function sidecarRequestContract<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof Error && typeof (error as Error & { code?: unknown }).code !== "string") {
      Object.assign(error, { code: "ACPX_SIDECAR_REQUEST_INVALID", retryable: false });
    }
    throw error;
  }
}

function parseOpenParams(
  value: Record<string, unknown>,
): AcpxSidecarOpenParams {
  if (Object.keys(value).some(key => !OPEN_PARAMS.has(key))) throw new Error("ACPX open parameters include an unsupported field");
  const model = requiredText(value.model, "model");
  const candidateAdmission = value.candidateAdmission === undefined ? undefined
    : parseAcpxCandidateStartupAdmission(value.candidateAdmission, { agent: String(value.agent), model, normalizedSessionId: String(value.normalizedSessionId) });
  const agent = requireQualifiedAgent(value.agent, model, candidateAdmission);
  // The adapter registry decides which agents take a provider mode, and which modes.
  const mode = resolveAcpxProviderMode(agent, value.mode);
  const piThinkingLevel = resolvePiThinkingLevel(agent, value.piThinkingLevel);
  const claudeEffort = resolveClaudeEffort(agent, value.claudeEffort);
  const grokEffort = resolveGrokEffort(agent, value.grokEffort);
  const grokDisableWebSearch = resolveGrokDisableWebSearch(agent, value.grokDisableWebSearch);
  resolveQualifiedAcpxProfile(agent, model);
  if (
    value.providerSessionKey !== undefined &&
    value.providerSessionKey !== null
  ) {
    throw new Error(
      "ACPX replacement provider sessions are not available in this release",
    );
  }
  return {
    ...(candidateAdmission ? { candidateAdmission } : {}),
    runtimeDirectory: requiredText(value.runtimeDirectory, "runtimeDirectory"),
    ...(value.harnessStateDirectory === undefined
      ? {}
      : { harnessStateDirectory: requiredText(value.harnessStateDirectory, "harnessStateDirectory") }),
    normalizedSessionId: boundedIdentity(
      value.normalizedSessionId,
      "normalizedSessionId",
    ),
    workingDirectory: requiredText(value.workingDirectory, "workingDirectory"),
    agent,
    model,
    permissionMode: requiredPermissionMode(value.permissionMode),
    ...(mode === undefined ? {} : { mode }),
    ...(piThinkingLevel ? { piThinkingLevel } : {}),
    ...(claudeEffort ? { claudeEffort } : {}),
    ...(grokEffort ? { grokEffort } : {}),
    ...(grokDisableWebSearch === undefined ? {} : { grokDisableWebSearch }),
    permissionModePinned: value.permissionModePinned === true,
    ...(value.providerPolicy == null ? {} : { providerPolicy: parseProviderPolicy(value.providerPolicy) }),
    systemInstructions: boundedText(
      value.systemInstructions,
      "systemInstructions",
      1024 * 1024,
    ),
    runtimeContext: value.runtimeContext == null
      ? null
      : parseNativeRuntimeContext(value.runtimeContext),
    tools: parseTools(value.tools),
    ...(value.expectedIdentity === undefined || value.expectedIdentity === null
      ? {}
      : { expectedIdentity: parseExpectedIdentity(value.expectedIdentity) }),
  };
}

function parseProviderPolicy(value: unknown): { readOnly: boolean } {
  const policy = record(value);
  if (typeof policy.readOnly !== "boolean"
    || Object.keys(policy).some(key => !(GENERATED_ACPX_SIDECAR_PROVIDER_POLICY_FIELDS as readonly string[]).includes(key))) {
    throw new Error("providerPolicy requires only an explicit readOnly boolean");
  }
  return { readOnly: policy.readOnly };
}

function parseTools(value: unknown): Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(value) || value.length > 512) {
    throw new Error("tools must be an array with at most 512 entries");
  }
  return value.map((tool, index) => {
    if (typeof tool !== "object" || tool === null || Array.isArray(tool)) {
      throw new Error(`tool ${index + 1} must be an object`);
    }
    return structuredClone(tool as Record<string, unknown>);
  });
}

function parseExpectedIdentity(value: unknown): AcpxExpectedSessionIdentity {
  const input = record(value);
  if (input.kind !== "acpx")
    throw new Error("ACPX recovery identity kind is invalid");
  return {
    kind: "acpx",
    normalizedSessionId: boundedIdentity(
      input.normalizedSessionId,
      "expected normalizedSessionId",
    ),
    acpxRecordId: boundedIdentity(input.acpxRecordId, "expected acpxRecordId"),
    backendSessionId: boundedIdentity(
      input.backendSessionId,
      "expected backendSessionId",
    ),
    agentSessionId: boundedIdentity(
      input.agentSessionId,
      "expected agentSessionId",
    ),
    profileDigest: digest(input.profileDigest, "expected profileDigest"),
    workspaceDigest: digest(input.workspaceDigest, "expected workspaceDigest"),
    requestedModel: boundedIdentity(
      input.requestedModel,
      "expected requestedModel",
    ),
    effectiveModel: boundedIdentity(
      input.effectiveModel,
      "expected effectiveModel",
    ),
    ...(input.permissionMode === undefined
      ? {}
      : { permissionMode: requiredPermissionMode(input.permissionMode) }),
    ...(input.mode === undefined ? {} : { mode: parseProviderMode(input.mode) }),
    ...(input.piThinkingLevel === undefined ? {} : { piThinkingLevel: resolvePiThinkingLevel("pi", input.piThinkingLevel) }),
    ...(input.claudeEffort === undefined ? {} : { claudeEffort: resolveClaudeEffort("claude", input.claudeEffort) }),
    ...(input.grokEffort === undefined ? {} : { grokEffort: resolveGrokEffort("grok", input.grokEffort) }),
    ...(input.grokDisableWebSearch === undefined ? {} : { grokDisableWebSearch: resolveGrokDisableWebSearch("grok", input.grokDisableWebSearch) }),
    providerLifetimeFenceCandidates: requiredFenceCandidates(
      input.providerLifetimeFenceCandidates,
    ),
  };
}

function requiredFenceCandidates(
  value: unknown,
): readonly [number, number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    value.some(
      (port) => !Number.isSafeInteger(port) || port < 49_152 || port > 65_535,
    ) ||
    new Set(value).size !== 3
  ) {
    throw new Error(
      "providerLifetimeFenceCandidates must be three distinct private ports",
    );
  }
  return Object.freeze([...value]) as readonly [number, number, number];
}

function requiredCursorMode(value: unknown): "agent" | "plan" | "ask" {
  if (value === "agent" || value === "plan" || value === "ask") return value;
  throw new Error("mode must be agent, plan, or ask");
}

function requiredPermissionMode(
  value: unknown,
): AcpxSidecarOpenParams["permissionMode"] {
  if (
    value === "approve-all" ||
    value === "approve-paperclip" ||
    value === "approve-reads" ||
    value === "deny-all"
  ) {
    return value;
  }
  throw new Error(
    "permissionMode must be approve-all, approve-paperclip, approve-reads, or deny-all",
  );
}

function emit(
  eventType: AcpxSidecarEvent["eventType"],
  payload: Record<string, unknown>,
  eventTurnId: string | null = turnId,
): boolean {
  if (!outputFailed && isCoalescibleDelta(eventType, payload) && stdoutBackedUp()) {
    return holdDelta(eventTurnId, payload);
  }
  releaseHeldDelta();
  return writeEvent(runId, eventTurnId, eventType, payload);
}

function writeEvent(
  eventRunId: string | null,
  eventTurnId: string | null,
  eventType: AcpxSidecarEvent["eventType"],
  payload: Record<string, unknown>,
): boolean {
  if (sequence >= Number.MAX_SAFE_INTEGER) {
    throw new Error("ACPX sidecar event sequence exhausted");
  }
  const accepted = writeFrame({
    protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION,
    sequence: sequence + 1,
    eventType,
    runId: eventRunId,
    turnId: eventTurnId,
    payload,
  });
  // A dropped frame never entered the stream and must not consume an identity.
  if (accepted) sequence++;
  return accepted;
}

const DELTA_COALESCE_BACKLOG_BYTES = 64 * 1024;
// The runner redacts each delta, then keeps 4,000 characters of it. Redaction
// turns at most 2.5n + 1.5 bytes out of n ("jwt=x " becomes "jwt=[REDACTED] "),
// so a merge of 1,536 bytes stays under 3,842 bytes and is never cut.
const DELTA_COALESCE_MAX_UTF8_BYTES = 1_536;
const DELTA_COALESCE_RECHECK_MS = 250;
const COALESCIBLE_DELTA_KEYS = new Set(["type", "text", "stream", "tag", "messageId"]);
type HeldDelta = {
  runId: string | null;
  turnId: string | null;
  payload: Record<string, unknown> & { text: string };
  bytes: number;
};
let heldDelta: HeldDelta | null = null;
let heldDeltaTimer: ReturnType<typeof setTimeout> | null = null;

function isCoalescibleDelta(
  eventType: AcpxSidecarEvent["eventType"],
  payload: Record<string, unknown>,
): payload is Record<string, unknown> & { text: string } {
  return eventType === "runtime.event"
    && (payload.type === "thinking" || payload.type === "text_delta")
    && typeof payload.text === "string"
    && Object.keys(payload).every((key) => COALESCIBLE_DELTA_KEYS.has(key));
}

function stdoutBackedUp(): boolean {
  return process.stdout.writableLength >= DELTA_COALESCE_BACKLOG_BYTES;
}

function joinsSurrogatePair(left: string, right: string): boolean {
  const last = left.charCodeAt(left.length - 1);
  const first = right.charCodeAt(0);
  return (last >= 0xd800 && last <= 0xdbff) || (first >= 0xdc00 && first <= 0xdfff);
}

function extendsHeldDelta(
  eventTurnId: string | null,
  payload: Record<string, unknown> & { text: string },
  bytes: number,
): boolean {
  const held = heldDelta;
  return held !== null
    && held.runId === runId
    && held.turnId === eventTurnId
    && held.payload.type === payload.type
    && held.payload.stream === payload.stream
    && held.payload.tag === payload.tag
    && held.payload.messageId === payload.messageId
    && held.bytes + bytes <= DELTA_COALESCE_MAX_UTF8_BYTES
    && !joinsSurrogatePair(held.payload.text, payload.text);
}

function holdDelta(
  eventTurnId: string | null,
  payload: Record<string, unknown> & { text: string },
): boolean {
  const bytes = Buffer.byteLength(payload.text);
  if (heldDelta !== null && extendsHeldDelta(eventTurnId, payload, bytes)) {
    heldDelta.payload.text += payload.text;
    heldDelta.bytes += bytes;
    return true;
  }
  releaseHeldDelta();
  heldDelta = { runId, turnId: eventTurnId, payload: { ...payload }, bytes };
  scheduleHeldDeltaRelease();
  return true;
}

function releaseHeldDelta(): boolean {
  const held = heldDelta;
  if (held === null) return true;
  heldDelta = null;
  return writeEvent(held.runId, held.turnId, "runtime.event", held.payload);
}

function scheduleHeldDeltaRelease(): void {
  if (heldDeltaTimer !== null) return;
  heldDeltaTimer = setTimeout(() => {
    heldDeltaTimer = null;
    if (heldDelta === null) return;
    if (stdoutBackedUp() && !outputFailed) scheduleHeldDeltaRelease();
    else releaseHeldDelta();
  }, DELTA_COALESCE_RECHECK_MS);
}

function diagnostic(code: string, message: string): void {
  const safe = safeText(message);
  process.stderr.write(`[paperclip-acpx-sidecar] ${code}: ${safe}\n`);
  emit("runtime.diagnostic", { code: code.slice(0, 160), message: safe });
}

function response(
  id: number,
  ok: boolean,
  result?: Record<string, unknown>,
  error?: AcpxSidecarResponse["error"],
): void {
  writeFrame({
    protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION,
    id,
    ok,
    ...(result ? { result } : {}),
    ...(error ? { error } : {}),
  });
}

function writeFrame(value: AcpxSidecarEvent | AcpxSidecarResponse): boolean {
  if (heldDelta !== null) releaseHeldDelta();
  if (outputFailed) return false;
  const line = stringifyAcpxSidecarFrame(value);
  const bytes = Buffer.byteLength(line);
  if (bytes > ACPX_SIDECAR_MAX_FRAME_BYTES) {
    process.stderr.write("[paperclip-acpx-sidecar] output_frame_too_large\n");
    return false;
  }
  if (process.stdout.writableLength + bytes + 1 > MAX_BUFFERED_OUTPUT_BYTES) {
    outputFailed = true;
    process.stderr.write("[paperclip-acpx-sidecar] output_buffer_limit_exceeded\n");
    requestShutdown("ACPX sidecar output buffer limit exceeded");
    return false;
  }
  process.stdout.write(`${line}\n`);
  // Writable.write(false) accepted the bytes into its queue; it signals
  // backpressure, not a rejected frame. A synchronous write error still throws.
  return true;
}

function requireHost(
  options: { allowCleanupRetry?: boolean } = {},
): AcpxRuntimeHost {
  return requireSidecarCommandHost(host, activeHostCleanup, options);
}

function requireQualifiedAgent(value: unknown, model?: string, candidateAdmission?: AcpxCandidateStartupAdmission): QualifiedAcpxAgent {
  if (value !== "grok" && value !== "codex" && value !== "claude" && value !== "pi" && value !== "cursor" && value !== "copilot" && value !== "kimi" && value !== "antigravity") {
    throw new Error("ACPX agent must be claude, codex, grok, cursor, copilot, kimi, pi, or antigravity");
  }
  if (candidateAdmission) assertAcpxExecutionAdmission(resolveQualifiedAcpxProfile(value, model ?? ""), candidateAdmission);
  else assertAcpxProfileReleased(value);
  return value;
}

function requiredText(value: unknown, field: string): string {
  const result = text(value).trim();
  if (!result) throw new Error(`${field} is required`);
  return result;
}

function boundedText(value: unknown, field: string, maxBytes: number): string {
  const result = requiredText(value, field);
  if (Buffer.byteLength(result) > maxBytes) {
    throw new Error(`${field} exceeds its byte limit`);
  }
  return result;
}

function boundedOptionalText(
  value: unknown,
  fallback: string,
  maxBytes: number,
): string {
  const result = text(value, fallback);
  const bytes = Buffer.from(result);
  return bytes.length <= maxBytes
    ? result
    : bytes.subarray(0, maxBytes).toString("utf8");
}

function safeCode(value: unknown, fallback: string): string {
  const code = text(value, fallback)
    .replace(/[^A-Za-z0-9._:-]+/g, "_")
    .slice(0, 160);
  return code || fallback;
}

function digest(value: unknown, field: string): string {
  const result = requiredText(value, field);
  if (!/^sha256:[a-f0-9]{64}$/.test(result)) {
    throw new Error(`${field} is invalid`);
  }
  return result;
}

function stableRequestId(
  activeTurnId: string,
  index: number,
  nativeRequestId: string | number | null,
): string {
  const digest = createHash("sha256")
    .update(
      `${activeTurnId}:${index}:${typeof nativeRequestId}:${String(nativeRequestId)}`,
    )
    .digest("hex")
    .slice(0, 24);
  return `acpx-input-${digest}`;
}

function stableProviderIdentity(value: string, kind: string): string {
  // Adapters normalize native tool IDs before the shared sidecar bound.
  const activity = acpxProfileActivity(openParams?.agent ?? initializedAgent);
  if (kind === "tool" && activity.toolIdentity) return activity.toolIdentity(value);
  if (Buffer.byteLength(value) <= 240 && !/[\u0000-\u001f\u007f]/.test(value)) {
    return value;
  }
  const digest = createHash("sha256")
    .update("paperclip.acpx.provider-identity.v1\0")
    .update(kind)
    .update("\0")
    .update(value)
    .digest("hex");
  return `acpx-${kind}-${digest}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function safeText(value: unknown, maxBytes = 8_192): string {
  const message = redactSecrets(text(value, String(value)));
  const bytes = Buffer.from(message);
  return bytes.length <= maxBytes
    ? message
    : bytes.subarray(0, maxBytes).toString("utf8");
}

function redactSecrets(value: string): string {
  return redactObservabilityDiagnostic(value, process.env).replace(
    /(key|token|secret|password|authorization)\s*[:=]\s*[^\s,}\]]+/gi,
    "$1=[REDACTED]",
  );
}

function safeMessage(error: unknown): string {
  return safeText(error instanceof Error ? error.message : error);
}

async function shutdown(reason: string): Promise<void> {
  if (closing) return;
  closing = true;
  if (turnId) rejectTurnWaiters(turnId, reason);
  const cleanupOwners: Array<{
    kind: "active_host" | "failed_admission";
    cleanup: Promise<void>;
  }> = [];
  if (activeHostCleanup) {
    // A timed-out close or suspension already owns sequential provider
    // cleanup. Join that exact owner; starting another host.close here would
    // overlap it and still lose its eventual failure.
    cleanupOwners.push({ kind: "active_host", cleanup: activeHostCleanup });
  } else if (host) {
    const activeHost = host;
    const cleanup = activeHost.close({ reason });
    retainActiveHostCleanup(activeHost, cleanup);
    cleanupOwners.push({ kind: "active_host", cleanup });
  }
  if (failedAdmissionCleanup) {
    cleanupOwners.push({
      kind: "failed_admission",
      cleanup: failedAdmissionCleanup,
    });
  }
  let cleanupIncomplete = false;
  const outcomes = await Promise.all(
    cleanupOwners.map(async (owner) => ({
      ...owner,
      outcome: await observeSidecarCleanupWithin(owner.cleanup),
    })),
  );
  for (const { kind, outcome } of outcomes) {
    if (outcome.status === "deferred") {
      cleanupIncomplete = true;
      diagnostic(
        kind === "active_host"
          ? "active_host_cleanup_deferred"
          : "failed_admission_cleanup_deferred",
        kind === "active_host"
          ? "ACPX active-host cleanup exceeded the bounded shutdown wait."
          : "ACPX failed-admission cleanup remains owned after the bounded shutdown wait.",
      );
    } else if (outcome.status === "failed") {
      cleanupIncomplete = true;
      diagnostic(
        kind === "active_host"
          ? "active_host_cleanup_failed"
          : "failed_admission_cleanup_failed",
        safeMessage(outcome.error),
      );
    }
  }
  if (!cleanupIncomplete) host = null;
  openParams = null;
  runId = null;
  turnId = null;
  lines.close();
  process.stdin.pause();
  process.exitCode = cleanupIncomplete || outputFailed ? 1 : 0;
}

function retainActiveHostCleanup(
  activeHost: AcpxRuntimeHost,
  cleanup: Promise<void>,
): void {
  const prior = activeHostCleanup;
  const retained = closing
    ? cleanup
    : recoverAndCombineSidecarHostCleanup(activeHost, cleanup, prior);
  activeHostCleanup = retained;
  void retained
    .then(
      () => {
        if (host === activeHost) {
          host = null;
          openParams = null;
          runId = null;
          turnId = null;
        }
      },
      (error: unknown) => {
        reportAuthoritativeSidecarHostCleanupFailure(
          closing,
          activeHostCleanup,
          retained,
          error,
          (authoritativeError) => {
            diagnostic(
              "active_host_cleanup_failed",
              safeMessage(authoritativeError),
            );
            requestShutdown("ACPX active-host cleanup could not recover");
          },
        );
      },
    )
    .finally(() => {
      if (activeHostCleanup === retained) activeHostCleanup = null;
    });
}

function retainFailedAdmissionCleanup(cleanup: Promise<void>): void {
  const prior = failedAdmissionCleanup;
  const retained = combineSidecarAdmissionCleanups(
    prior ? [prior, cleanup] : [cleanup],
  );
  failedAdmissionCleanup = retained;
  void retained.then(
    () => {
      if (failedAdmissionCleanup === retained) failedAdmissionCleanup = null;
    },
    (error: unknown) => {
      // A rejected cleanup can mean the provider survived termination. Keep
      // the admission guard owned and retire this sidecar; never turn rejection
      // into a successful settlement that permits a second provider.
      diagnostic("failed_admission_cleanup_failed", safeMessage(error));
      requestShutdown("ACPX failed-admission cleanup could not recover");
    },
  );
}
