import { hasGrokChatOfferMarkdown } from "../../lib/task-markdown-context.js";
import { usesLiveApps } from "../native-runtime/app-tool-contract.js";
import { assertPaperclipRunnerBinaryConfiguration } from "../native-runtime/native-codex-runner.js";
import { hasRecordedAntigravitySwarmRequest, resolveAntigravitySwarmRun } from "../antigravity-swarm.js";
import { antigravityForcesSameSessionRecovery } from "../native-runtime/antigravity-release.js";
import { readNativeWorkspaceMigration, migratedNativeExecutionCwd } from "../native-runtime/native-workspace-migration.js";
import { resolveProviderApiPlacement } from "../native-runtime/provider-api-placement.js";
import { readClaimedNativeStopRecovery } from "../native-runtime/native-cancellation-request.js";
import { museRunnerBroker } from "../muse-runner-broker.js";
import { assertEphemeralNativeRuntime, readRemoteWorkspaceAuthority } from "../remote-workspaces.js";
import { measureRunTransaction } from "../execution-transaction-timing.js";
import { measureRunPhase } from "../execution-preparation-timing.js";
import {
  ConfigurationIncompleteFailure,
  type buildPaperclipWakePayload,
  type createHeartbeatRunPreparation,
} from "./run-preparation.js";
import { dotRunnerBroker } from "../dot-runner-broker.js";
import { isAgentDirectoryCopy } from "../agent-directory-working-copies.js";
import { isConversation } from "../agent-conversations.js";
import { legacyControllerBootId, renewLegacyControllerLease } from "../legacy-controller-lease.js";
import { retryTransientLockContention } from "../transient-lock-contention.js";
import type { prepareManagedAiRuntime } from "../ai-connection-runtime.js";
import { resolveHeartbeatNativeLifecyclePolicy, type NativeLifecyclePolicy } from "./native-lifecycle.js";
import { resolveWarmProviderSelection } from "../native-runtime/native-warm-capability.js";
import {
  getNativeReviewAssignment,
  readNativeReviewAssignmentContext,
} from "../native-runtime/native-review-participant.js";
import { buildNativeReviewRequest } from "../native-runtime/native-review-prompt.js";
import type { buildExecutionContinuation } from "../execution-continuation.js";
import type { agentInstructionWorkingCopyService } from "../agent-instruction-working-copies.js";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentHarnessType, CHAT_PROVIDERS } from "@paperclipai/shared";
import {
  type agents,
  type executionWorkspaces,
  completionContracts,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { getStartupTracer } from "../../instrumentation.js";
import { documentService } from "../documents.js";
import { buildHeartbeatRunStatusLiveEventPayload } from "../heartbeat-run-status-payload.js";
import { publishLiveEvent } from "../live-events.js";
import { readPortableTaskReseed } from "../plugin-task-ownership.js";
import type { PluginTaskDescription } from "../environment-task-runtime.js";
import { managedAgentProfileService } from "../managed-agent-profiles.js";
import { remoteAgentProfileService } from "../remote-agent-profiles.js";
import { authorizeCompanyMicrosoftFoundryConnection } from "../microsoft-foundry/index.js";
import {
  buildNativeExecutionInput,
  buildNativeExecutionWithCheckpoint,
  buildNativeRuntimeContext,
  CompletionContractPrefetchStaleError,
  ensureNativeCompletionContract,
  findNativeSessionResumeRun,
  isUnusedNativeSessionBootstrap,
  isUnusedLegacyNativeRetryReplacement,
  materializeNativeInteractionResponses,
  nativeCompletionContractLockKey,
  nativeCompletionRequestsWithSources,
  nativeCompletionSource,
  nativeImmediateObjectiveSource,
  nativeSessionProviderEvidence,
  nativeToolContractFingerprintForTarget,
  type PrefetchedNativeCompletionContractCandidate,
  prefetchLiveAppsForRun,
  prefetchNativeCompletionContractCandidate,
  prepareNativeSessionBootstrapPersistence,
  prepareNativeWorkspaceSync,
  type NativeRestartRecoveryClaim,
  rebindNativeSessionCheckpoint,
  rememberActiveEnvironmentLeaseForRun,
  type resolveHeartbeatNativeRuntimeMode,
  verifyPrefetchedNativeCompletionContractLockInTx,
} from "../native-runtime/index.js";
import {
  PaperclipRunnerProviderProfileError,
  assertAgentCoreProfileRecoveryBinding,
  assertManagedProfileRecoveryBinding,
  projectPaperclipRunnerTaskConfig,
  resolvePaperclipRunnerNativeProviderInput,
  supportsPaperclipRunnerPreconfiguredHome,
} from "../native-runtime/provider-profile.js";
import { readRemoteCodexModelCliVersion } from "../native-runtime/codex-model-fallback.js";
import {
  describeRunnerdNativeSessionBackend,
  parseNativeExecutionInput,
  type NativeExecutionInput,
} from "../../vendor/paperclip-runner/index.js";
import { PROVIDER_TRACE_MAX_BYTES } from "../provider-trace-store.js";
import type { AdapterRuntimeEvent } from "../../adapters/index.js";
import { parseObject } from "../../adapters/utils.js";
import { EXTERNAL_CHAT_QUESTION_RESPONSE_KEY } from "../native-runtime/external-chat-question-response.js";
import {
  materializeExternalChatQuestionResponseInput,
} from "../native-runtime/external-chat-question-response-input.js";
import { CHAT_CONTROL_RECOVERY_ADMISSION_KEY } from "../chat-control-recovery-stop.js";
import { NATIVE_PREPARATION_FENCING_VERSION } from "../native-runtime/native-active-runs.js";
import type { issueService } from "../issues.js";
import { buildPlanReviewContext } from "../plan-review-context.js";
import { normalizePaperclipWakePayload, selectPaperclipTaskMarkdown } from "@paperclipai/adapter-utils/server-utils";
import type { ProviderResourceDisposition } from "../environment-runtime.js";
import {
  bindStagedNativeRuntimeSkillAssets,
  evictVerifiedPreservedSkillsForReceipt,
  stageNativeRuntimeSkillAssets,
} from "../native-runtime/runtime-skill-preservation.js";
import { isPinnedPluginWorkspaceBranch } from "../native-runtime/native-plugin-workspace-finalization.js";
import { configuredSecretGuidance } from "../native-runtime/configured-secret-guidance.js";

type Run = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;
type IssueContext = Awaited<ReturnType<ReturnType<typeof createHeartbeatRunPreparation>["getIssueExecutionContext"]>> | null;
type IssueRef = Parameters<typeof ensureNativeCompletionContract>[0]["issue"] & Parameters<typeof buildNativeExecutionInput>[0]["issue"];

export interface NativeLifecycleTelemetry {
  provider: string;
  harness: string;
  lifecycleMode: "per_turn" | "warm";
  sandboxResource: "keep_running" | "stop_and_reuse" | "destroy_after_turn";
}

export interface HeartbeatRuntimeSelectionInput {
  run: Run;
  agent: Agent;
  nativeRuntimeResolution: ReturnType<typeof resolveHeartbeatNativeRuntimeMode>;
  task: {
    issueRef: IssueRef | null;
    issueContext: IssueContext;
    context: Record<string, unknown>;
    executionContinuation: Awaited<ReturnType<typeof buildExecutionContinuation>> | null;
    safeWakeComments: Parameters<typeof nativeCompletionRequestsWithSources>[0];
    safeWakeCommentContext: { id: string; body: string } | null;
    paperclipWakePayload: Awaited<ReturnType<typeof buildPaperclipWakePayload>>;
    acceptedPlanContinuationWake: boolean;
  };
  session: {
    persistedNativeExecutionInput: NativeExecutionInput | null;
    persistedRunnerProfile: Record<string, unknown>;
    taskResumeSessionId: string | null;
    isFailedChatRunRetry: boolean;
    getFreshSessionHandoff: (() => Promise<string | null>) | undefined;
  };
  workspace: {
    persistedExecutionWorkspace: Pick<typeof executionWorkspaces.$inferSelect,
      "id" | "companyId" | "mode" | "strategyType" | "providerType" | "metadata"> | null;
    executionWorkspace: Omit<Parameters<typeof buildNativeExecutionInput>[0]["workspace"], "id">;
    executionTarget: Parameters<typeof prepareNativeWorkspaceSync>[0]["target"];
    activeEnvironmentLease: (Pick<Parameters<typeof prepareNativeWorkspaceSync>[0], "lease"> & {
      pluginTaskDescription?: PluginTaskDescription;
    }) | null;
    isDotRun: boolean;
    projectRepositoryPaths: string[];
    onCheckpoint?: Parameters<typeof prepareNativeWorkspaceSync>[0]["onCheckpoint"];
    onPhase?: Parameters<typeof prepareNativeWorkspaceSync>[0]["onPhase"];
  };
  config: {
    nativeLifecyclePolicy?: NativeLifecyclePolicy | null;
    runtimeConfig: Record<string, unknown>;
    runtimeSkillEntries: Parameters<typeof buildNativeRuntimeContext>[0]["runtimeSkillEntries"];
    runScopedMentionedSkillKeys: string[];
    /** Configured entries resolved from secrets, by name only. */
    configuredSecretNames?: readonly string[];
    instructionCopy: Awaited<ReturnType<ReturnType<typeof agentInstructionWorkingCopyService>["prepare"]>>;
    agentIdentity: { keyId: string } | undefined;
    issueAssigneeOverrides: { adapterConfig: Record<string, unknown> | null } | null;
    resolvedConfig: Record<string, unknown>;
    managedAiRuntime: Awaited<ReturnType<typeof prepareManagedAiRuntime>> | undefined;
    codeModeEnabled?: boolean;
    interactiveDecisionViewsEnabled?: boolean;
    installableRoutinesEnabled?: boolean;
    preparedInstructionsPromise?: Promise<Pick<HeartbeatRuntimeSelectionInput["config"], "runtimeConfig" | "instructionCopy">>;
  };
  recovery: { nativeLeaseOwner?: string; nativeRestartRecovery?: NativeRestartRecoveryClaim; onNativeExecutionLeaseAcquired?: () => Promise<void> };
  trace: { providerTraceRequested: boolean; providerTraceCapture: { metadata: { id: string } } | null };
  issuesSvc: Pick<ReturnType<typeof issueService>, "addComment">;
  runtimeEnv: Record<string, string | undefined>;
  beforeNativeRuntimeSelection?: (runId: string) => Promise<void>;
  /** Optional barrier (e.g. overlapped run_output + workspace validation) awaited
   * before runtime_selection emits adapter events or writes to heartbeat_runs. */
  beforeRuntimeSelectionCommit?: () => Promise<void>;
  /** Optional post-commit barrier (e.g. overlapped `run started` event write) awaited
   * alongside `runtime_selection.transaction` before returning. */
  afterRuntimeSelectionCommit?: () => Promise<void>;
  /** Optional read-only queries pre-started in parallel with `execution_start`. */
  prestartedReads?: {
    previousNativeRunPromise?: Promise<Awaited<ReturnType<typeof findNativeSessionResumeRun>>>;
     previousNativeRunSessionId?: string | null;
    hasSwarmRequestPromise?: Promise<boolean>;
    completionContractCandidatePromise?: Promise<PrefetchedNativeCompletionContractCandidate>;
  };
  onAdapterEvent: (event: AdapterRuntimeEvent) => Promise<void>;
  // Teardown must observe these updates even when a later preparation step throws.
  onNativeLifecycleSelected: (telemetry: NativeLifecycleTelemetry) => void;
  onProviderResourceDisposition: (disposition: ProviderResourceDisposition | undefined) => void;
  onNativeOwnershipHeld: () => void;
  stopControllerLease: () => void;
}

export type HeartbeatRuntimeSelectionResult = { selected: false } | {
  selected: true;
  nativeExecution: NativeExecutionInput | null;
  nativeRunnerInstanceId: string | null;
  brandNewNativeSession?: boolean;
  pluginTaskDescription?: PluginTaskDescription;
  toolRefreshOnResume?: boolean;
  getNativeFreshSessionHandoff: (() => Promise<string | null>) | undefined;
  nativeWorkspaceSync: Awaited<ReturnType<typeof prepareNativeWorkspaceSync>>;
};

export interface NativeSandboxLifecycle {
  runnerProcess: "per_turn" | "warm";
  sandboxResource: "keep_running" | "stop_and_reuse" | "destroy_after_turn";
  failoverBackup: "verified";
}

/** The acquired sandbox lease is reusable: configured, and supported by the provider. */
function sandboxTargetHasReusableLease(target: {
  reusableLeaseConfigured?: boolean;
  effectiveCapabilities?: { reusableLeases: boolean } | null;
}): boolean {
  return target.reusableLeaseConfigured === true && target.effectiveCapabilities?.reusableLeases === true;
}

export function resolveReusableSandboxLifecycle(input: {
  lifecyclePolicy:
    | { mode: "per_turn"; idleTimeoutMs: null }
    | { mode: "warm"; idleTimeoutMs: number };
  target: {
    kind: "local" | "remote";
    transport?: string;
    reusableLeaseConfigured?: boolean;
    effectiveCapabilities?: { reusableLeases: boolean } | null;
  } | null;
}): NativeSandboxLifecycle | null {
  if (input.target?.kind !== "remote" || input.target.transport !== "sandbox") {
    return null;
  }
  const reusableLease = sandboxTargetHasReusableLease(input.target);
  if (input.lifecyclePolicy.mode === "warm" && !reusableLease) {
    throw new Error("runner_warm_lifecycle_requires_reusable_provider_lease");
  }
  return {
    runnerProcess: input.lifecyclePolicy.mode,
    sandboxResource:
      input.lifecyclePolicy.mode === "warm"
        ? "keep_running"
        : reusableLease
          ? "stop_and_reuse"
          : "destroy_after_turn",
    failoverBackup: "verified",
  };
}

export function resolveNativeSandboxLifecycle(input: {
  adapterType: string;
  lifecyclePolicy:
    | { mode: "per_turn"; idleTimeoutMs: null }
    | { mode: "warm"; idleTimeoutMs: number };
  target: {
    kind: "local" | "remote";
    transport?: string;
    reusableLeaseConfigured?: boolean;
    effectiveCapabilities?: { reusableLeases: boolean } | null;
  } | null;
}): NativeSandboxLifecycle | null {
  if (
    input.adapterType !== "paperclip_runner" ||
    input.target?.kind !== "remote" ||
    input.target.transport !== "sandbox"
  )
    return null;
  return resolveReusableSandboxLifecycle(input);
}

export async function postNativeModelFallbackWarning(input: {
  issuesSvc: Pick<ReturnType<typeof issueService>, "addComment">;
  onEvent: (event: AdapterRuntimeEvent) => Promise<void>;
  issueId: string;
  runId: string;
  requestedModel: string | null;
  effectiveModel: string | null;
  codexCliVersion: string;
}): Promise<void> {
  const message = `Using ${input.effectiveModel} because the sandbox's Codex ${input.codexCliVersion} does not support ${input.requestedModel}. Work will continue with the compatible model. Update the sandbox's Codex CLI to use the requested model.`;
  await input.onEvent({
    eventType: "runner.model_fallback",
    stream: "system",
    level: "warn",
    message,
    payload: {
      requestedModel: input.requestedModel,
      effectiveModel: input.effectiveModel,
      codexCliVersion: input.codexCliVersion,
    },
  });
  await input.issuesSvc.addComment(input.issueId, message, { runId: input.runId }, {
    authorType: "system",
    presentation: {
      kind: "system_notice",
      tone: "warning",
      title: `Using ${input.effectiveModel}`,
      density: "compact",
      detailsDefaultOpen: false,
    },
  });
}

function unwrapSettled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function worktreeGuidance(workspace: HeartbeatRuntimeSelectionInput["workspace"]["persistedExecutionWorkspace"]): string | null {
  if (workspace?.mode !== "isolated_workspace" || workspace.strategyType !== "git_worktree") return null;
  const canChangeBranch = workspace.providerType === "plugin" && !isPinnedPluginWorkspaceBranch(workspace.metadata);
  return [
    "## Task workspace",
    "Your working directory is already an isolated Git worktree for this task. Use it directly for dependency installs, edits, tests, and commits. Preserve existing changes.",
    canChangeBranch
      ? "You can switch or rename branches here. End each turn on a named branch."
      : "Keep the assigned branch checked out.",
    "Create another worktree or clone only if you need multiple revisions checked out at once.",
  ].join("\n");
}

function resolveRuntimeLifecyclePolicy(input: HeartbeatRuntimeSelectionInput): NativeLifecyclePolicy | null {
  if (input.nativeRuntimeResolution.kind !== "native") return null;
  const target = input.workspace.executionTarget;
  const sandboxTarget = target?.kind === "remote" && target.transport === "sandbox" ? target : null;
  const backend = input.nativeRuntimeResolution.profile.backend;
  const rawAcpxAgent = parseObject(input.agent.adapterConfig).acpxAgent;
  // The environment view resolves the harness through the runtime's resolver
  // (ACPX without an agent is Claude); use the same harness here so the lease
  // and the runner decisions agree.
  const resolved = backend === "acpx_runtime" && rawAcpxAgent === undefined
    ? resolveWarmProviderSelection(input.agent.adapterConfig, input.agent.companyId) : null;
  return resolveHeartbeatNativeLifecyclePolicy({
    adapterType: input.agent.adapterType, backend,
    acpxAgent: resolved?.backend === backend ? resolved.acpxAgent : rawAcpxAgent,
    agentMode: parseObject(input.agent.adapterConfig).lifecycleMode, agentIdleTimeoutMs: parseObject(input.agent.adapterConfig).idleTimeoutMs,
    environmentPolicy: sandboxTarget ? sandboxTarget.runnerLifecyclePolicy : null,
    persistedPolicy: input.session.persistedNativeExecutionInput?.session.lifecyclePolicy,
    managedAiSelected: Boolean(input.config.managedAiRuntime), managedAiAttribution: input.config.managedAiRuntime?.attribution,
    taskOwned: Boolean(sandboxTarget?.runnerTask),
    localTarget: target?.kind !== "remote",
    remoteSandboxTarget: sandboxTarget && !sandboxTarget.runnerTask
      ? { reusableLease: sandboxTargetHasReusableLease(sandboxTarget), idleTimeoutMs: sandboxTarget.runnerIdleTimeoutMs } : undefined,
  });
}

export function prestartHeartbeatCompletionContractCandidate(
  db: Db,
  input: {
    agent: Pick<Agent, "id" | "companyId">;
    issueRef: NonNullable<HeartbeatRuntimeSelectionInput["task"]["issueRef"]>;
    context: Record<string, unknown>;
    executionContinuation: HeartbeatRuntimeSelectionInput["task"]["executionContinuation"];
    safeWakeComments: HeartbeatRuntimeSelectionInput["task"]["safeWakeComments"];
    safeWakeCommentContext: HeartbeatRuntimeSelectionInput["task"]["safeWakeCommentContext"];
    paperclipWakePayload: HeartbeatRuntimeSelectionInput["task"]["paperclipWakePayload"];
  },
): Promise<PrefetchedNativeCompletionContractCandidate> | undefined {
  if (readNativeReviewAssignmentContext(input.context)) return undefined;
  const { agent, issueRef, executionContinuation, safeWakeComments, safeWakeCommentContext, paperclipWakePayload } = input;
  const currentHumanResponseId = executionContinuation?.humanResponses?.find(
    (response) => response.id === executionContinuation.trigger.interactionId,
  )?.id;
  const { requests, sources } = nativeCompletionRequestsWithSources(
    safeWakeComments.length > 0
      ? safeWakeComments
      : safeWakeCommentContext?.body
        ? [safeWakeCommentContext]
        : [],
    {
      requiredFullWakeCommentCount:
        paperclipWakePayload?.fallbackFetchNeeded === true &&
        CHAT_PROVIDERS.some((provider) => provider === paperclipWakePayload.externalChatProvider) &&
        Array.isArray(paperclipWakePayload.commentIds)
          ? paperclipWakePayload.commentIds.length
          : undefined,
    },
  );
  const latestComment = executionContinuation?.messages.findLast(
    (message) =>
      message.authorType === "user" &&
      !message.createdByRunId &&
      !message.deleted &&
      message.body.trim().length > 0,
  );
  const latestRequest = latestComment?.body;
  if (latestRequest && !requests.some((request) => request === latestRequest.trim())) {
    requests.push(latestRequest.trim());
    sources.push(nativeCompletionSource("comment", latestComment!.id, latestRequest));
  }
  const promise = measureRunPhase("runtime_selection.contract_ensure", () =>
    prefetchNativeCompletionContractCandidate({
      db,
      companyId: agent.companyId,
      issue: issueRef,
      actorId: agent.id,
      immediateRequest: currentHumanResponseId
        ? null
        : executionContinuation?.objective ?? safeWakeCommentContext?.body ?? null,
      immediateRequestSource: nativeImmediateObjectiveSource({
        issueId: issueRef.id,
        objectiveSource: executionContinuation?.objectiveSource,
        excluded: Boolean(currentHumanResponseId),
      }),
      humanResponseId: currentHumanResponseId,
      immediateRequests: requests.length > 0 ? requests : undefined,
      immediateRequestSources: sources,
    }),
  );
  promise.catch(() => {});
  return promise;
}

export async function prepareAndSelectHeartbeatRuntime(
  db: Db,
  input: HeartbeatRuntimeSelectionInput,
  preparation: {
    prepareInstructions: (policy: NativeLifecyclePolicy | null) => Promise<Pick<HeartbeatRuntimeSelectionInput["config"], "runtimeConfig" | "instructionCopy">>;
    measure: <T>(phase: "instructions" | "runtime_selection", work: () => Promise<T>) => Promise<T>;
  },
): Promise<HeartbeatRuntimeSelectionResult> {
  const nativeLifecyclePolicy = resolveRuntimeLifecyclePolicy(input);
  if (input.nativeRuntimeResolution.kind === "native") {
    const preparedInstructionsPromise = preparation.measure("instructions", () =>
      preparation.prepareInstructions(nativeLifecyclePolicy),
    );
    preparedInstructionsPromise.catch(() => {});
    try {
      return await preparation.measure("runtime_selection", () => selectHeartbeatRuntime(db, {
        ...input,
        config: { ...input.config, nativeLifecyclePolicy, preparedInstructionsPromise },
      }));
    } finally {
      await preparedInstructionsPromise.catch(() => {});
    }
  }
  const prepared = await preparation.measure("instructions", () => preparation.prepareInstructions(nativeLifecyclePolicy));
  return preparation.measure("runtime_selection", () => selectHeartbeatRuntime(db, {
    ...input,
    config: { ...input.config, ...prepared, nativeLifecyclePolicy },
  }));
}

export async function selectHeartbeatRuntime(db: Db, input: HeartbeatRuntimeSelectionInput): Promise<HeartbeatRuntimeSelectionResult> {
  const { run, agent, nativeRuntimeResolution, issuesSvc, runtimeEnv, beforeNativeRuntimeSelection, beforeRuntimeSelectionCommit, onAdapterEvent,
    onNativeLifecycleSelected, onProviderResourceDisposition, onNativeOwnershipHeld, stopControllerLease } = input;
  let runtimeSelectionCommitBarrier: Promise<void> | null = null;
  const awaitRuntimeSelectionCommitBarrier = () =>
    (runtimeSelectionCommitBarrier ??= beforeRuntimeSelectionCommit
      ? beforeRuntimeSelectionCommit()
      : Promise.resolve());
  const { issueRef, issueContext, context, executionContinuation, safeWakeComments, safeWakeCommentContext,
    paperclipWakePayload, acceptedPlanContinuationWake } = input.task;
  const { persistedNativeExecutionInput, persistedRunnerProfile, taskResumeSessionId, isFailedChatRunRetry, getFreshSessionHandoff } = input.session;
  const { persistedExecutionWorkspace, executionWorkspace, executionTarget, activeEnvironmentLease, isDotRun, projectRepositoryPaths } = input.workspace;
  const { runtimeConfig, runtimeSkillEntries, runScopedMentionedSkillKeys, instructionCopy, agentIdentity, issueAssigneeOverrides, resolvedConfig, managedAiRuntime } = input.config;
  const runOptions = input.recovery;
  const { providerTraceRequested, providerTraceCapture } = input.trace;
  const sshAuthority = readRemoteWorkspaceAuthority(persistedExecutionWorkspace?.metadata);
  if (!isDotRun) assertEphemeralNativeRuntime(nativeRuntimeResolution.kind === "native", {
    adapterType: agent.adapterType,
    environmentDriver: executionTarget?.kind === "remote" ? executionTarget.transport : null,
    remoteAuthority: Boolean(sshAuthority?.location && executionTarget?.kind === "remote" && executionTarget.transport === "ssh"
      && persistedExecutionWorkspace?.companyId === agent.companyId && sshAuthority.writerRunId === run.id
      && executionTarget.spec.remoteCwd === executionTarget.remoteCwd
      && sshAuthority.location.environmentId === executionTarget.environmentId
      && sshAuthority.location.leaseId === executionTarget.leaseId),
    remoteCwd: executionTarget?.kind === "remote" ? executionTarget.remoteCwd : null,
    authorityCwd: sshAuthority?.location?.remoteCwd ?? null,
  });
  let nativeExecution: NativeExecutionInput | null = null;
  // Delivered continuation messages per built task prompt, reported by the builder.
  const deliveredContinuationByPrompt = new Map<string, { delivered: Record<string, string>; bootstrap: Record<string, string> }>();
  const grokChatNoteStartByPrompt = new Map<string, number>();
  let toolRefreshOnResume: boolean | undefined;
  let getNativeFreshSessionHandoff: (() => Promise<string | null>) | undefined;
  let nativeRunnerInstanceId: string | null = null;
  let brandNewNativeSession = false;
  let pluginTaskDescription = activeEnvironmentLease?.pluginTaskDescription;
  let nativeWorkspaceSync: Awaited<ReturnType<typeof prepareNativeWorkspaceSync>> = null;
  let providerResourceDispositionForRun: ProviderResourceDisposition | undefined;
  if (nativeRuntimeResolution.kind === "native") {
    if (!issueRef) {
      throw new Error("native_runtime_ineligible: issue is required");
    }
    if (run.runtimeMode !== "native" && agent.adapterType === "paperclip_runner"
      && executionTarget?.kind !== "remote"
      && nativeRuntimeResolution.profile.backend !== "cursor_cloud_api"
      && nativeRuntimeResolution.profile.backend !== "claude_managed_agents_api"
      && nativeRuntimeResolution.profile.backend !== "aws_agentcore_harness_api"
      && nativeRuntimeResolution.profile.backend !== "azure_foundry_agent_api") {
      assertPaperclipRunnerBinaryConfiguration();
    }
    const nativeExecutionWorkspaceId =
      persistedNativeExecutionInput?.provider.kind === "cursor_cloud" ||
      persistedNativeExecutionInput?.provider.kind === "azure_foundry"
        // Older API-placed runs keep their admitted binding identity. Their task
        // files and Computer are not part of the recovered API controller.
        ? persistedNativeExecutionInput.binding.executionWorkspaceId
        : persistedExecutionWorkspace?.id ?? run.id;
    const nativeReviewContext = readNativeReviewAssignmentContext(context);
    const nativeReview = nativeReviewContext
      ? await measureRunPhase("runtime_selection.review", () => getNativeReviewAssignment(db, {
          companyId: agent.companyId, issueId: issueRef.id, agentId: agent.id,
          contextSnapshot: nativeReviewContext,
        }))
      : null;
    if (nativeReviewContext && !nativeReview) throw new Error("native_review_assignment_no_longer_available");
    const nativeReviewRequest = nativeReview
      ? buildNativeReviewRequest({
          title: nativeReview.interaction.title,
          summary: nativeReview.interaction.summary,
          payload: nativeReview.interaction.payload,
        })
      : null;
    // Only a server-verified human resolution may supply a current answer
    // reference. Tool/agent results and generated summaries stay evidence.
    const currentHumanResponseId = !nativeReviewRequest
      ? executionContinuation?.humanResponses?.find(
          (response) => response.id === executionContinuation.trigger.interactionId,
        )?.id
      : undefined;
    const immediateCompletion = (() => {
      if (nativeReviewRequest) return { requests: [nativeReviewRequest], sources: [null] };
      const { requests, sources } = nativeCompletionRequestsWithSources(
        safeWakeComments.length > 0
          ? safeWakeComments
          : safeWakeCommentContext?.body
            ? [safeWakeCommentContext]
            : [],
        {
          requiredFullWakeCommentCount:
            paperclipWakePayload?.fallbackFetchNeeded === true &&
            CHAT_PROVIDERS.some(
              (provider) =>
                provider ===
                paperclipWakePayload.externalChatProvider,
            ) &&
            Array.isArray(paperclipWakePayload.commentIds)
              ? paperclipWakePayload.commentIds.length
              : undefined,
        },
      );
      // Preserve every admitted pending chat request while also
      // retaining newer user direction materialized by recovery.
      // A file-only wake must not inherit an old task objective.
      const latestComment =
        executionContinuation?.messages.findLast(
          (message) =>
            message.authorType === "user" &&
            !message.createdByRunId &&
            !message.deleted &&
            message.body.trim().length > 0,
        );
      const latestRequest = latestComment?.body;
      if (
        latestRequest &&
        !requests.some(
          (request) => request === latestRequest.trim(),
        )
      ) {
        requests.push(latestRequest.trim());
        sources.push(nativeCompletionSource("comment", latestComment!.id, latestRequest));
      }
      return { requests: requests.length > 0 ? requests : undefined, sources };
    })();
    const effectiveLifecyclePolicy = input.config.nativeLifecyclePolicy ?? resolveRuntimeLifecyclePolicy(input)!;
    if (
      effectiveLifecyclePolicy.mode === "warm" &&
      executionTarget?.kind === "remote" &&
      executionTarget.transport === "sandbox" &&
      (executionTarget.reusableLeaseConfigured !== true ||
        executionTarget.effectiveCapabilities?.reusableLeases !== true)
    ) {
      throw new Error("runner_warm_environment_requires_reusable_lease");
    }
    // Rebuilding a default contract is not a change in user direction.
    // In particular, an upgraded checkpoint may have an intentionally
    // authored contract and no continuation envelope yet.
    const completionContractInput = {
      db,
      companyId: agent.companyId,
      issue: issueRef,
      actorId: agent.id,
      immediateRequest:
        nativeReviewRequest ?? (currentHumanResponseId
          ? null
          : executionContinuation?.objective ?? safeWakeCommentContext?.body ?? null),
      immediateRequestSource: nativeImmediateObjectiveSource({
        issueId: issueRef.id,
        objectiveSource: executionContinuation?.objectiveSource,
        excluded: Boolean(nativeReviewRequest || currentHumanResponseId),
      }),
      humanResponseId: currentHumanResponseId,
      immediateRequests: immediateCompletion.requests,
      immediateRequestSources: immediateCompletion.sources,
    };
    const loadCompletionContract = async (): Promise<{
      contract: Awaited<ReturnType<typeof ensureNativeCompletionContract>> | {
        row: typeof completionContracts.$inferSelect;
        contract: Awaited<ReturnType<typeof ensureNativeCompletionContract>>["contract"];
      };
      prefetchedCandidate: PrefetchedNativeCompletionContractCandidate | null;
    }> => {
      if (run.completionContractId && persistedNativeExecutionInput) {
        const persistedContract = await measureRunPhase("runtime_selection.contract_read", () => db
          .select()
          .from(completionContracts)
          .where(
            and(
              eq(completionContracts.id, run.completionContractId!),
              eq(completionContracts.companyId, agent.companyId),
              eq(completionContracts.issueId, issueRef.id),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null));
        if (persistedContract) {
          return {
            contract: {
              row: persistedContract,
              contract: persistedContract.contractJson as never,
            },
            prefetchedCandidate: null,
          };
        }
      }
      if (!persistedNativeExecutionInput) {
        const candidate = await (input.prestartedReads?.completionContractCandidatePromise ??
          measureRunPhase("runtime_selection.contract_ensure", () =>
            prefetchNativeCompletionContractCandidate(completionContractInput),
          ));
        return {
          contract: candidate,
          prefetchedCandidate: candidate,
        };
      }
      await awaitRuntimeSelectionCommitBarrier();
      return {
        contract: await measureRunPhase("runtime_selection.contract_ensure", () =>
          ensureNativeCompletionContract(completionContractInput),
        ),
        prefetchedCandidate: null,
      };
    };
    const loadResumeState = async () => {
      const portableLease = activeEnvironmentLease?.lease;
      const runnerTask = executionTarget?.kind === "remote" && executionTarget.transport === "sandbox" &&
        executionTarget.leaseId === portableLease?.id ? executionTarget.runnerTask : undefined;
      const needProviderEvidenceKnown = Boolean(run.nativeSessionId || persistedNativeExecutionInput);
      const speculativeSessionId = isDotRun ? null : (run.nativeSessionId ?? taskResumeSessionId ?? null);
      const canSpeculateResumeRun = Boolean(speculativeSessionId && isUnusedNativeSessionBootstrap(run, false));
      const readProviderEvidence = () => measureRunPhase("runtime_selection.resume", () => db
        .select({ id: heartbeatRunEvents.id })
        .from(heartbeatRunEvents)
        .where(
          and(
            eq(heartbeatRunEvents.runId, run.id),
            inArray(heartbeatRunEvents.eventType, [
              "harness.ready",
              "session.started",
              "session.resumed",
              "session.updated",
              "turn.started",
              "provider.event",
              "provider.rpc_result",
            ]),
          ),
        )
        .limit(1)
        .then((rows) => rows.length > 0));
      const [portable, legacyRetrySource, knownProviderEvidence, speculativePreviousNativeRun] = await Promise.all([
        portableLease && runnerTask ? readPortableTaskReseed(db, {
          companyId: agent.companyId, runId: run.id, lease: portableLease, description: pluginTaskDescription,
          runnerTask,
        }) : Promise.resolve(null),
        run.retryOfRunId && !isFailedChatRunRetry
          ? measureRunPhase("runtime_selection.resume", () => db
              .select({
                id: heartbeatRuns.id,
                companyId: heartbeatRuns.companyId,
                agentId: heartbeatRuns.agentId,
                runnerInstanceId: heartbeatRuns.runnerInstanceId,
                nativeSessionId: heartbeatRuns.nativeSessionId,
                runnerProfileJson: heartbeatRuns.runnerProfileJson,
                runtimeMode: heartbeatRuns.runtimeMode,
                status: heartbeatRuns.status,
              })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.id, run.retryOfRunId!),
                  eq(heartbeatRuns.companyId, agent.companyId),
                  eq(heartbeatRuns.agentId, agent.id),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null))
          : Promise.resolve(null),
        needProviderEvidenceKnown ? readProviderEvidence() : Promise.resolve(false),
        canSpeculateResumeRun
          ? input.prestartedReads?.previousNativeRunPromise &&
            input.prestartedReads.previousNativeRunSessionId === speculativeSessionId
            ? input.prestartedReads.previousNativeRunPromise
            : measureRunPhase("runtime_selection.resume", () => findNativeSessionResumeRun(db, {
                companyId: agent.companyId,
                agentId: agent.id,
                issueId: issueRef.id,
                normalizedSessionId: speculativeSessionId!,
                currentRunId: run.id,
                beforeCreatedAt: run.createdAt,
              }))
          : Promise.resolve(null),
      ]);
      const reseed = portable?.reseed;
      if (reseed && run.nativeSessionId && (!reseed.previousSessionId || run.nativeSessionId === reseed.previousSessionId ||
          persistedNativeExecutionInput?.session.normalizedSessionId !== run.nativeSessionId)) {
        throw new Error("native_portable_reseed_session_already_attached");
      }
      const reseedPortableSession = Boolean(reseed);
      const nativeBootstrapHasProviderEvidence = needProviderEvidenceKnown
        ? knownProviderEvidence
        : legacyRetrySource
          ? await readProviderEvidence()
          : false;
      const compatibleLegacyRetrySource =
        !managedAiRuntime && !isConversation(issueContext) && context.forceFreshSession !== true && isUnusedLegacyNativeRetryReplacement({
          replacement: run,
          source: legacyRetrySource,
          hasProviderEvents: nativeBootstrapHasProviderEvidence,
        })
          ? legacyRetrySource
          : null;
      const legacyRetrySessionId =
        compatibleLegacyRetrySource?.nativeSessionId;
      const resumableTaskSessionId = reseedPortableSession || isDotRun ? null : taskResumeSessionId ?? legacyRetrySessionId ?? null;
      const requestedNativeSessionId =
        run.nativeSessionId ?? resumableTaskSessionId;
      const needsPreviousNativeRun = Boolean(
        requestedNativeSessionId &&
        isUnusedNativeSessionBootstrap(
          run,
          nativeBootstrapHasProviderEvidence,
        ),
      );
      const previousNativeRun = !needsPreviousNativeRun
        ? null
        : canSpeculateResumeRun && requestedNativeSessionId === speculativeSessionId
          ? speculativePreviousNativeRun
          : await measureRunPhase("runtime_selection.resume", () => findNativeSessionResumeRun(db, {
              companyId: agent.companyId,
              agentId: agent.id,
              issueId: issueRef.id,
              normalizedSessionId: requestedNativeSessionId!,
              currentRunId: run.id,
              beforeCreatedAt: run.createdAt,
            }));
      return { portable, nativeBootstrapHasProviderEvidence, resumableTaskSessionId, previousNativeRun };
    };
    const executionMode =
      issueRef.workMode === "planning" && !isConversation(issueContext) && !acceptedPlanContinuationWake
        ? ("plan" as const)
        : ("default" as const);
    const runnerAdapterConfig = parseObject(agent.adapterConfig);
    const interactionId = readNonEmptyString(context.interactionId);
    const precomputedCodexModel = (() => {
      if (persistedNativeExecutionInput || agent.adapterType !== "paperclip_runner" || nativeRuntimeResolution.profile.backend !== "codex_app_server") {
        return null;
      }
      const projected = projectPaperclipRunnerTaskConfig(
        nativeRuntimeResolution.profile.backend,
        agent.adapterConfig,
        issueAssigneeOverrides?.adapterConfig,
        managedAiRuntime ? readNonEmptyString(resolvedConfig.model) ?? undefined : undefined,
      );
      const homeMode = runtimeConfig.homeMode === "preconfigured" && executionTarget?.kind === "remote" && executionTarget.transport === "ssh"
        && !supportsPaperclipRunnerPreconfiguredHome(projected, { companyId: agent.companyId })
        ? "isolated" : runtimeConfig.homeMode;
      const cfg = homeMode !== undefined ? { ...parseObject(projected), homeMode } : projected;
      const requested = resolvePaperclipRunnerNativeProviderInput({
        companyId: agent.companyId,
        backend: nativeRuntimeResolution.profile.backend,
        adapterConfig: cfg,
      });
      return requested.provider === "codex" ? { model: requested.model } : null;
    })();
    const loadFreshReadOnlyInputs = () => Promise.allSettled([
      nativeRuntimeResolution.profile.backend === "claude_managed_agents_api"
        ? measureRunPhase("runtime_selection.profile", () => managedAgentProfileService(db).requireQualified(
            agent.companyId,
            readNonEmptyString(runnerAdapterConfig.managedProfileId) ?? "",
          ))
        : Promise.resolve(null),
      nativeRuntimeResolution.profile.backend === "aws_agentcore_harness_api"
        ? measureRunPhase("runtime_selection.profile", () => remoteAgentProfileService(db).requireQualified(
            agent.companyId,
            readNonEmptyString(runnerAdapterConfig.agentCoreProfileId) ?? "",
            "aws_bedrock_agentcore_harness",
          ))
        : Promise.resolve(null),
      executionMode === "plan"
        ? documentService(db).getIssueDocumentByKey(issueRef.id, "plan")
        : Promise.resolve(null),
      executionMode === "plan"
        ? buildPlanReviewContext({
            db,
            companyId: agent.companyId,
            issueId: issueRef.id,
            issueWorkMode: issueRef.workMode,
            interactionId,
          })
        : Promise.resolve(null),
      persistedExecutionWorkspace?.metadata?.nativeWorkspaceMigration
        ? measureRunPhase("runtime_selection.workspace_migration", () =>
            readNativeWorkspaceMigration(db, { companyId: agent.companyId, id: nativeExecutionWorkspaceId }),
          )
        : Promise.resolve(null),
      precomputedCodexModel
        ? measureRunPhase("runtime_selection.codex_cli_version", () => readRemoteCodexModelCliVersion({
            model: precomputedCodexModel.model,
            target: executionTarget,
            remoteCodexPath: runtimeEnv.PAPERCLIP_RUNNER_REMOTE_CODEX_PATH,
            remoteCodexNpmSpec: runtimeEnv.PAPERCLIP_RUNNER_REMOTE_CODEX_NPM_SPEC,
          }))
        : Promise.resolve(null),
      nativeRuntimeResolution.profile.backend === "muse_external"
        ? museRunnerBroker(db).snapshot(agent.companyId, agent.id, String(runnerAdapterConfig.museBindingId ?? ""))
        : Promise.resolve(undefined),
      ["openai_dot_mcp", "grok_bot_mcp", "claude_duet_mcp"].includes(nativeRuntimeResolution.profile.backend)
        ? dotRunnerBroker(db).snapshot(
            agent.companyId,
            agent.id,
            String(runnerAdapterConfig[nativeRuntimeResolution.profile.backend === "openai_dot_mcp" ? "dotBindingId" : "externalBindingId"] ?? ""),
            nativeRuntimeResolution.profile.backend === "claude_duet_mcp" ? "claude_duet"
              : nativeRuntimeResolution.profile.backend === "grok_bot_mcp" ? "grok_bot" : "openai_dot",
          )
        : Promise.resolve(undefined),
      nativeRuntimeResolution.profile.backend === "azure_foundry_agent_api"
        ? measureRunPhase("runtime_selection.profile", () =>
            authorizeCompanyMicrosoftFoundryConnection(db, {
              companyId: agent.companyId,
              connectionId: readNonEmptyString(runnerAdapterConfig.connectionId) ?? "",
              userId: run.responsibleUserId ?? null,
              agentId: agent.id,
              allowSystemSharedWithoutUser: !run.responsibleUserId,
            }).then((authorized) => ({
              id: authorized.connectionId,
              projectEndpoint: authorized.parsedEndpoint.projectEndpoint,
            })),
          )
        : Promise.resolve(null),
      agent.adapterType === "paperclip_runner"
        ? input.prestartedReads?.hasSwarmRequestPromise ??
          measureRunPhase("runtime_selection.antigravity_swarm", () =>
            hasRecordedAntigravitySwarmRequest(db, {
              companyId: agent.companyId,
              issueId: issueRef.id,
              runId: run.id,
              retryOfRunId: run.retryOfRunId,
              agent,
              context,
            }),
          )
        : Promise.resolve(false),
    ]);
    const resumeStatePromise = loadResumeState();
    const readOnlyInputsPromise = persistedNativeExecutionInput ? Promise.resolve(null) : loadFreshReadOnlyInputs();
    const completionContractPromise = !persistedNativeExecutionInput ? loadCompletionContract() : null;
    resumeStatePromise.catch(() => {});
    readOnlyInputsPromise.catch(() => {});
    completionContractPromise?.catch(() => {});
    let preparedInstructions: Pick<HeartbeatRuntimeSelectionInput["config"], "runtimeConfig" | "instructionCopy">;
    try {
      preparedInstructions = input.config.preparedInstructionsPromise
        ? await input.config.preparedInstructionsPromise
        : { runtimeConfig, instructionCopy };
    } catch (error) {
      await Promise.allSettled([
        resumeStatePromise,
        readOnlyInputsPromise,
        ...(completionContractPromise ? [completionContractPromise] : []),
      ]);
      throw error;
    }
    const preparedRuntimeConfig = preparedInstructions.runtimeConfig;
    const preparedInstructionCopy = preparedInstructions.instructionCopy;
    const loadFreshPostInstructionReadInputs = () => Promise.allSettled([
      context[EXTERNAL_CHAT_QUESTION_RESPONSE_KEY]
        ? measureRunPhase("runtime_selection.interactions", () => materializeExternalChatQuestionResponseInput({
            db,
            binding: {
              companyId: agent.companyId,
              issueId: issueRef.id,
              runId: run.id,
              agentId: agent.id,
            },
            contextSnapshot: context,
          }))
        : measureRunPhase("runtime_selection.interactions", () => materializeNativeInteractionResponses({
            db,
            companyId: agent.companyId,
            issueId: issueRef.id,
            runId: run.id,
            agentId: agent.id,
            interactionIds: Array.isArray(context.interactionIds)
              ? [
                  ...new Set([
                    ...(interactionId ? [interactionId] : []),
                    ...context.interactionIds.filter(
                      (id): id is string => typeof id === "string",
                    ),
                  ]),
                ]
              : interactionId
                ? [interactionId]
                : [],
          })),
      measureRunPhase("runtime_selection.runtime_context", () => buildNativeRuntimeContext({
        appTools: nativeReview || issueRef.workMode === "skill_test" ||
          ["grok_bot_mcp", "claude_duet_mcp", "muse_external"].includes(nativeRuntimeResolution.profile.backend) ? "disabled" : "live",
        db,
        agent,
        runId: run.id,
        runtimeConfig: preparedRuntimeConfig,
        runtimeSkillEntries,
        instructionWorkingCopy: preparedInstructionCopy ? { rootPath: preparedInstructionCopy.executionRoot, entryPath: preparedInstructionCopy.entryFile, ...(isAgentDirectoryCopy(preparedInstructionCopy) ? { kind: "agent_files" as const } : {}) } : undefined,
      })),
    ]);
    const postInstructionReadInputsPromise = persistedNativeExecutionInput
      ? Promise.resolve(null)
      : loadFreshPostInstructionReadInputs();
    postInstructionReadInputsPromise.catch(() => {});
    try {
      // Await the run-start barrier (run_output, run started event, workspace
      // validation) before any runtime-selection DB write (completion contract,
      // Antigravity swarm state, skill staging, or heartbeat_runs update).
      await awaitRuntimeSelectionCommitBarrier();
    } catch (error) {
      await Promise.allSettled([
        resumeStatePromise,
        readOnlyInputsPromise,
        postInstructionReadInputsPromise,
        ...(completionContractPromise ? [completionContractPromise] : []),
      ]);
      throw error;
    }
    const [resumeStateResult, readOnlyInputsResult, completionContractResult, postInstructionReadInputsResult] = await Promise.allSettled([
      resumeStatePromise,
      readOnlyInputsPromise,
      completionContractPromise ?? loadCompletionContract(),
      postInstructionReadInputsPromise,
    ]);
    if (resumeStateResult.status === "rejected") throw resumeStateResult.reason;
    if (readOnlyInputsResult.status === "rejected") throw readOnlyInputsResult.reason;
    if (completionContractResult.status === "rejected") throw completionContractResult.reason;
    if (postInstructionReadInputsResult.status === "rejected") throw postInstructionReadInputsResult.reason;
    let completionContract = completionContractResult.value.contract;
    let prefetchedContractCandidate = completionContractResult.value.prefetchedCandidate;
    const { portable, nativeBootstrapHasProviderEvidence, resumableTaskSessionId, previousNativeRun } = resumeStateResult.value;
    if (portable) pluginTaskDescription = portable.description;
    nativeRunnerInstanceId =
      previousNativeRun?.runnerInstanceId &&
      previousNativeRun.nativeSessionId ===
        (run.nativeSessionId ?? resumableTaskSessionId)
        ? previousNativeRun.runnerInstanceId
        : (run.runnerInstanceId ?? randomUUID());
    let nativeSessionId =
      run.nativeSessionId ?? resumableTaskSessionId ?? randomUUID();
    let nativeResumeCheckpoint: ReturnType<
      typeof rebindNativeSessionCheckpoint
    > = null;
    const persistedProfile = persistedRunnerProfile;
    if (persistedNativeExecutionInput) {
      nativeExecution = persistedNativeExecutionInput;
      toolRefreshOnResume = persistedProfile.nativeToolRefreshOnResume === true;
      if (
        nativeExecution.binding.companyId !== agent.companyId ||
        nativeExecution.binding.runId !== run.id ||
        nativeExecution.binding.issueId !== issueRef.id ||
        nativeExecution.binding.agentId !== agent.id ||
        nativeExecution.binding.executionWorkspaceId !==
          nativeExecutionWorkspaceId ||
        nativeExecution.completionContract.id !==
          completionContract.row.id ||
        nativeExecution.completionContract.sha256 !==
          completionContract.row.canonicalSha256
      )
        throw new Error(
          "native_execution_input_persisted_binding_mismatch",
        );
      if ("runtimeContext" in nativeExecution) {
        const savedVersions = parseObject(run.contextSnapshot?.skillVersions);
        const currentEntries = new Map(runtimeSkillEntries.map(entry => [entry.key, entry]));
        const savedSkills = nativeExecution.runtimeContext.skills.filter(skill =>
          Object.prototype.hasOwnProperty.call(savedVersions, skill.key));
        if (savedSkills.some(skill => !currentEntries.has(skill.key))) {
          throw new ConfigurationIncompleteFailure("Project skill access changed while this execution was suspended. Restore access or start a new execution.", {
            configurationIncomplete: { reason: "skill_access_changed", actionUrl: "/skills" },
          });
        }
        const unprepared = savedSkills.find(skill => currentEntries.get(skill.key)?.sourceStatus === "missing");
        if (unprepared) {
          const detail = currentEntries.get(unprepared.key)?.missingDetail?.trim() || "its saved files are unavailable";
          throw new Error(`Saved skill "${unprepared.key}" could not be prepared for this resumed execution: ${detail}`);
        }
      }
      // Recover only the originally admitted request. A stored idle
      // checkpoint can precede an already-started provider turn, so even
      // apparent idleness is not authority to rewrite its contract.
      // Newer user direction retains its separate durable wakeup cause.
      // A failed pre-bootstrap attempt may have persisted its immutable
      // input before discovering that lastRunId no longer names this
      // session. Restore only an exactly compatible prior checkpoint;
      // never rewrite the admitted input or skip current provider work.
      if (
        previousNativeRun &&
        isUnusedNativeSessionBootstrap(
          run,
          nativeBootstrapHasProviderEvidence,
        )
      ) {
        nativeResumeCheckpoint = rebindNativeSessionCheckpoint({
          previousRun: previousNativeRun,
          currentExecution: nativeExecution,
          executionTargetKind: executionTarget?.kind ?? "local",
          codeModeEnabled: input.config.codeModeEnabled === true,
          interactiveDecisionViewsEnabled: input.config.interactiveDecisionViewsEnabled === true,
          installableRoutinesEnabled: input.config.installableRoutinesEnabled === true,
          lockedCurrentToolContractFingerprint: persistedProfile.nativeToolContractFingerprint,
        });
      }
      if (nativeExecution.provider.kind === "claude_managed") {
        const recoveryProfileId = nativeExecution.provider.managedProfile.profileId;
        const recoveryProfile = await measureRunPhase("runtime_selection.profile", () => managedAgentProfileService(
          db,
        ).requireQualified(
          agent.companyId,
          recoveryProfileId,
        ));
        assertManagedProfileRecoveryBinding({
          adapterConfig: agent.adapterConfig,
          snapshot: nativeExecution.provider.managedProfile,
          stored: recoveryProfile,
        });
      }
      if (nativeExecution.provider.kind === "aws_agentcore") {
        const recoveryProfileId = nativeExecution.provider.agentCoreProfile.profileId;
        const recoveryProfile = await measureRunPhase("runtime_selection.profile", () => remoteAgentProfileService(
          db,
        ).requireQualified(
          agent.companyId,
          recoveryProfileId,
          "aws_bedrock_agentcore_harness",
        ));
        assertAgentCoreProfileRecoveryBinding({
          snapshot: nativeExecution.provider.agentCoreProfile,
          stored: recoveryProfile,
        });
      }
      if (nativeExecution.provider.kind === "azure_foundry") {
        const recoveryConnectionId = nativeExecution.provider.azureFoundryProfile.connectionId;
        const recoveryEndpoint = nativeExecution.provider.azureFoundryProfile.projectEndpoint;
        const recoveryConnection = await measureRunPhase("runtime_selection.profile", () =>
          authorizeCompanyMicrosoftFoundryConnection(db, {
            companyId: agent.companyId,
            connectionId: recoveryConnectionId,
            userId: run.responsibleUserId ?? null,
            agentId: agent.id,
            allowSystemSharedWithoutUser: !run.responsibleUserId,
          }),
        );
        if (recoveryConnection.parsedEndpoint.projectEndpoint !== recoveryEndpoint) {
          throw new PaperclipRunnerProviderProfileError(
            "paperclip_runner_azure_foundry_recovery_endpoint_mismatch",
            "The persisted Microsoft Foundry project endpoint no longer matches the company connection.",
          );
        }
      }
    } else {
      const [
        managedProfileResult,
        agentCoreProfileResult,
        pinnedPlanResult,
        pinnedReviewContextResult,
        workspaceMigrationResult,
        codexCliVersionResult,
        museBindingResult,
        dotBindingResult,
        azureFoundryConnectionResult,
        hasSwarmRequestResult,
      ] = readOnlyInputsResult.value!;
      const [
        interactionResponsesResult,
        nativeRuntimeContextResult,
      ] = postInstructionReadInputsResult.value!;
      const interactionResponses = unwrapSettled(interactionResponsesResult);
      const managedProfile = unwrapSettled(managedProfileResult);
      const agentCoreProfile = unwrapSettled(agentCoreProfileResult);
      const pinnedPlan = unwrapSettled(pinnedPlanResult);
      const pinnedReviewContext = unwrapSettled(pinnedReviewContextResult);
      const museBinding = unwrapSettled(museBindingResult);
      const dotBinding = unwrapSettled(dotBindingResult);
      const azureFoundryConnection = unwrapSettled(azureFoundryConnectionResult);
      const nativeRuntimeContext = unwrapSettled(nativeRuntimeContextResult);
      const workspaceMigration = unwrapSettled(workspaceMigrationResult);
      const hasSwarmRequest = unwrapSettled(hasSwarmRequestResult);
      const antigravitySwarm =
        agent.adapterType === "paperclip_runner" && hasSwarmRequest
          ? await measureRunPhase("runtime_selection.antigravity_swarm", () =>
              resolveAntigravitySwarmRun(db, {
                companyId: agent.companyId,
                issueId: issueRef.id,
                runId: run.id,
                retryOfRunId: run.retryOfRunId,
                agent,
                context,
                remote: executionTarget?.kind === "remote",
                planning: executionMode === "plan",
                workMode: issueRef.workMode ?? null,
              }),
            )
          : (false as const);
      const preloadedCodexCliVersion = unwrapSettled(codexCliVersionResult);
      if (managedProfile) {
        const rawApiKeyBinding = parseObject(
          runnerAdapterConfig.env,
        ).ANTHROPIC_API_KEY;
        const boundSecretId =
          typeof rawApiKeyBinding === "object" &&
          rawApiKeyBinding !== null
            ? readNonEmptyString(
                (rawApiKeyBinding as Record<string, unknown>).secretId,
              )
            : null;
        if (boundSecretId !== managedProfile.apiKeySecretId) {
          throw new ConfigurationIncompleteFailure(
            "configuration incomplete: Claude Managed profile API key is not bound at env.ANTHROPIC_API_KEY",
            {
              configurationIncomplete: {
                reason: "managed_agent_profile_secret_binding_mismatch",
                companyId: agent.companyId,
                agentId: agent.id,
                profileId: managedProfile.id,
                requiredEnvKeys: ["ANTHROPIC_API_KEY"],
              },
            },
          );
        }
      }
      const pinnedPlanMarkdown = pinnedPlan?.body ?? "";
      getNativeFreshSessionHandoff = nativeReviewRequest ? undefined : getFreshSessionHandoff;
      const projectedNativeProviderConfig = nativeRuntimeResolution.profile.backend === "cursor_cloud_api"
        || nativeRuntimeResolution.profile.backend === "codex_app_server"
        || nativeRuntimeResolution.profile.backend === "acpx_runtime"
        || nativeRuntimeResolution.profile.backend === "opencode_server"
        ? projectPaperclipRunnerTaskConfig(
            nativeRuntimeResolution.profile.backend,
            agent.adapterConfig,
            issueAssigneeOverrides?.adapterConfig,
            managedAiRuntime ? readNonEmptyString(resolvedConfig.model) ?? undefined : undefined,
          )
        : agent.adapterConfig;
      const runnerHomeMode = preparedRuntimeConfig.homeMode === "preconfigured" && executionTarget?.kind === "remote" && executionTarget.transport === "ssh"
        && !supportsPaperclipRunnerPreconfiguredHome(projectedNativeProviderConfig, { companyId: agent.companyId })
        ? "isolated" : preparedRuntimeConfig.homeMode;
      const nativeProviderConfig = agent.adapterType === "paperclip_runner" && runnerHomeMode !== undefined
        ? { ...parseObject(projectedNativeProviderConfig), homeMode: runnerHomeMode }
        : projectedNativeProviderConfig;
      const requestedNativeProvider = resolvePaperclipRunnerNativeProviderInput({
        companyId: agent.companyId,
        backend: nativeRuntimeResolution.profile.backend,
        adapterConfig: nativeProviderConfig, managedProfile, agentCoreProfile, dotBinding, museBinding, azureFoundryConnection,
      });
      const codexCliVersion = agent.adapterType === "paperclip_runner" && requestedNativeProvider.provider === "codex"
        ? precomputedCodexModel && requestedNativeProvider.model === precomputedCodexModel.model
          ? preloadedCodexCliVersion
          : await measureRunPhase("runtime_selection.codex_cli_version", () => readRemoteCodexModelCliVersion({
              model: requestedNativeProvider.model,
              target: executionTarget,
              remoteCodexPath: runtimeEnv.PAPERCLIP_RUNNER_REMOTE_CODEX_PATH,
              remoteCodexNpmSpec: runtimeEnv.PAPERCLIP_RUNNER_REMOTE_CODEX_NPM_SPEC,
            }))
        : null;
      const nativeProvider = codexCliVersion
        ? resolvePaperclipRunnerNativeProviderInput({
            companyId: agent.companyId,
            backend: nativeRuntimeResolution.profile.backend,
            adapterConfig: nativeProviderConfig, codexCliVersion, managedProfile, agentCoreProfile, dotBinding, museBinding, azureFoundryConnection,
          }) : requestedNativeProvider;
      if (nativeProvider.model !== requestedNativeProvider.model) {
        await awaitRuntimeSelectionCommitBarrier();
        await postNativeModelFallbackWarning({
          issuesSvc, onEvent: onAdapterEvent, issueId: issueRef.id, runId: run.id,
          requestedModel: requestedNativeProvider.model, effectiveModel: nativeProvider.model,
          codexCliVersion: codexCliVersion!,
        });
      }
      const buildExecution = ({ normalizedSessionId, resumedSession }: { normalizedSessionId: string; resumedSession: boolean }) =>
            buildNativeExecutionInput({
              onDeliveredContinuationMessages: (prompt, delivered, bootstrap) => deliveredContinuationByPrompt.set(prompt, { delivered, bootstrap }),
              ...(nativeProvider.provider === "grok_bot" && !nativeReviewRequest && hasGrokChatOfferMarkdown(context)
                ? { onTaskContextStart: (prompt: string, offset: number) => { grokChatNoteStartByPrompt.set(prompt, offset); } }
                : {}),
              agentKeyId: agentIdentity?.keyId,
              companyId: agent.companyId,
              runId: run.id,
              issue: nativeReviewRequest ? { ...issueRef, title: `Review: ${issueRef.title}`, description: nativeReviewRequest } : issueRef,
              taskPrompt: [
                nativeReviewRequest ?? readNonEmptyString(
                  selectPaperclipTaskMarkdown(context, {
                    resumedSession: false,
                    includeCommunicationGuidance: false,
                  }),
                ) ??
                `# ${issueRef.identifier ?? issueRef.id}: ${issueRef.title}`,
                !nativeReviewRequest && executionMode !== "plan" && issueRef.workMode !== "ask" &&
                ["codex", "opencode", "acpx"].includes(nativeProvider.provider)
                  ? worktreeGuidance(persistedExecutionWorkspace)
                  : null,
                !["openai_dot_mcp", "grok_bot_mcp", "claude_duet_mcp", "muse_external", "cursor_cloud_api", "azure_foundry_agent_api"].includes(nativeRuntimeResolution.profile.backend) && projectRepositoryPaths.length > 0
                  ? `## Project repositories\nThe task workspace also contains these editable Git repositories:\n${projectRepositoryPaths.map((repo) => `- ${repo}`).join("\n")}`
                  : null,
                nativeProvider.provider === "claude_duet" ? null : configuredSecretGuidance(input.config.configuredSecretNames ?? []),
              ].filter(Boolean).join("\n\n"),
              initialCommunicationGuidance: nativeReviewRequest ? null : readNonEmptyString(context.paperclipTaskCommunicationGuidance),
              wakePayload: context.paperclipWake,
              turnContext: context.paperclipTurnContext,
              githubInstructionSkillKeys: runScopedMentionedSkillKeys,
              resumedSession,
              previousTurn: (() => {
                if (!previousNativeRun || nativeReviewRequest) return null;
                try {
                  const previousInput = parseNativeExecutionInput(parseObject(previousNativeRun.runnerProfileJson).nativeExecutionInput);
                  const previousTask = previousInput.task;
                  const previousWake = normalizePaperclipWakePayload(parseObject(previousNativeRun.contextSnapshot).paperclipWake);
                  const githubReviewConfigurationKeys = previousWake?.githubReviewConfigurations.map((config) => config.key);
                  if (paperclipWakePayload?.externalChatProvider || previousWake?.externalChatProvider) {
                    // External native inputs use a neutral task title. Compare
                    // the saved canonical brief so old provider text is not
                    // repeated as a change, while genuine edits still arrive.
                    const savedIssue = parseObject(parseObject(previousNativeRun.contextSnapshot).paperclipIssue);
                    if (savedIssue.id !== issueRef.id || typeof savedIssue.title !== "string" ||
                      (savedIssue.description !== null && typeof savedIssue.description !== "string")) return null;
                    return { runId: previousNativeRun.id, task: { title: savedIssue.title, description: savedIssue.description },
                      githubReviewConfigurationKeys, nativeExecutionInput: previousInput,
                    };
                  }
                  return { runId: previousNativeRun.id, task: previousTask, githubReviewConfigurationKeys, nativeExecutionInput: previousInput };
                } catch {
                  // An invalid prior snapshot must use the fresh bootstrap.
                  return null;
                }
              })(),
              conversationMode: context.conversationMode === true,
              agentId: agent.id,
              workspace: {
                // Projectless paperclip_runner tasks still have a resolved local cwd. Bind that
                // transient workspace to the run id so the native input remains durable and replayable
                // without fabricating a project-scoped execution_workspaces row.
                id: nativeExecutionWorkspaceId,
                cwd: migratedNativeExecutionCwd(workspaceMigration, { agentId: agent.id, issueId: issueRef.id, sessionId: normalizedSessionId }) ?? executionWorkspace.cwd,
                repoUrl: executionWorkspace.repoUrl,
                repoRef: executionWorkspace.repoRef,
                branchName: executionWorkspace.branchName,
              },
              normalizedSessionId,
              executionMode,
              planningContext:
                executionMode === "plan"
                  ? {
                      documentId: pinnedPlan?.id ?? null,
                      baseRevisionId:
                        pinnedPlan?.latestRevisionId ?? null,
                      baseRevisionNumber:
                        pinnedPlan?.latestRevisionNumber ?? 0,
                      markdown: pinnedPlanMarkdown,
                      sha256: createHash("sha256")
                        .update(pinnedPlanMarkdown)
                        .digest("hex"),
                      reviewContext: pinnedReviewContext
                        ? (structuredClone(
                            pinnedReviewContext,
                          ) as unknown as Record<string, unknown>)
                        : {},
                    }
                  : null,
              ...nativeProvider,
              // The swarm's only instruction: the verified request, in its own field (never task.prompt).
              ...(antigravitySwarm ? { antigravitySwarmRequest: antigravitySwarm.request } : {}),
              lifecyclePolicy: effectiveLifecyclePolicy,
              interactionResponses,
              completionContract: {
                id: completionContract.row.id,
                sha256: completionContract.row.canonicalSha256,
                schemaVersion: completionContract.row.schemaVersion,
                contract: completionContract.contract,
                sources: "sources" in completionContract ? completionContract.sources : undefined,
              },
              runtimeContext: nativeRuntimeContext,
            });
      const backendDescriptor = await measureRunPhase("runtime_selection.provider_discovery", () => describeRunnerdNativeSessionBackend(buildExecution({
        normalizedSessionId: nativeSessionId, resumedSession: previousNativeRun !== null,
      })));
      toolRefreshOnResume = backendDescriptor.capabilities.toolRefreshOnResume === true;
      const nativeExecutionWithCheckpoint = buildNativeExecutionWithCheckpoint({
        previousRun: previousNativeRun,
        normalizedSessionId: nativeSessionId,
        executionTargetKind: executionTarget?.kind ?? "local",
        toolRefreshOnResume,
        refreshTools: context.refreshTools === true,
        codeModeEnabled: input.config.codeModeEnabled === true,
        interactiveDecisionViewsEnabled: input.config.interactiveDecisionViewsEnabled === true,
        installableRoutinesEnabled: input.config.installableRoutinesEnabled === true,
        buildExecution,
      });
      nativeExecution = nativeExecutionWithCheckpoint.execution;
      nativeResumeCheckpoint = nativeExecutionWithCheckpoint.checkpoint;
      brandNewNativeSession =
        !persistedNativeExecutionInput &&
        !runOptions.nativeRestartRecovery &&
        !nativeReviewRequest &&
        run.nativeSessionId == null &&
        resumableTaskSessionId == null &&
        previousNativeRun == null;
      if (
        nativeSessionId !==
        nativeExecutionWithCheckpoint.normalizedSessionId
      ) {
        nativeRunnerInstanceId = randomUUID();
      }
      nativeSessionId = nativeExecutionWithCheckpoint.normalizedSessionId;
    }
    if (nativeResumeCheckpoint && antigravityForcesSameSessionRecovery(nativeExecution.provider)) {
      nativeResumeCheckpoint = { ...nativeResumeCheckpoint, providerRecoveryPolicy: "same_session_only" };
    }
    const nativeSandboxLifecycle = resolveNativeSandboxLifecycle({
      adapterType: agent.adapterType,
      lifecyclePolicy: nativeExecution.session.lifecyclePolicy,
      target: executionTarget,
    });
    if (nativeSandboxLifecycle) {
      onNativeLifecycleSelected({
        provider: nativeExecution.provider.kind,
        harness: nativeExecution.session.driverKind,
        lifecycleMode: nativeExecution.session.lifecyclePolicy.mode,
        sandboxResource: nativeSandboxLifecycle.sandboxResource,
      });
      const selectedLifecycleSpan = getStartupTracer(
        "paperclip.environment-lifecycle",
      ).startSpan("sandbox.lifecycle.selected", {
        attributes: {
          "paperclip.native.span.provider": nativeExecution.provider.kind,
          "paperclip.native.span.harness":
            nativeExecution.session.driverKind,
          "paperclip.native.span.lifecycle_mode":
            nativeExecution.session.lifecyclePolicy.mode,
          "paperclip.native.span.sandbox_resource":
            nativeSandboxLifecycle.sandboxResource,
          "paperclip.native.span.outcome": "selected",
          "paperclip.native.span.bytes_transferred": 0,
        },
      });
      selectedLifecycleSpan.end();
    }
    providerResourceDispositionForRun =
      nativeSandboxLifecycle?.sandboxResource === "keep_running"
        ? "keep_running"
        : nativeSandboxLifecycle?.sandboxResource === "stop_and_reuse"
          ? "stop_and_retain"
          : nativeSandboxLifecycle?.sandboxResource ===
              "destroy_after_turn"
            ? "destroy"
            : undefined;
    onProviderResourceDisposition(providerResourceDispositionForRun);
    let rebuildFreshNativeExecution: (() => void) | null = null;
    if (!persistedNativeExecutionInput) {
      const requestedSessionId = run.nativeSessionId ?? resumableTaskSessionId ?? nativeSessionId;
      rebuildFreshNativeExecution = () => {
        // Only invoked if a concurrent writer raced completion_contracts between Wave 1 and runtime_selection.transaction.
        if (!nativeExecution || !("runtimeContext" in nativeExecution)) return;
        const nextContract = {
          id: completionContract.row.id,
          sha256: completionContract.row.canonicalSha256,
          schemaVersion: completionContract.row.schemaVersion,
          contract: completionContract.contract,
          sources: "sources" in completionContract ? completionContract.sources : undefined,
        };
        const rebuilt = buildNativeExecutionWithCheckpoint({
          previousRun: previousNativeRun,
          normalizedSessionId: requestedSessionId,
          executionTargetKind: executionTarget?.kind ?? "local",
          toolRefreshOnResume,
          refreshTools: context.refreshTools === true,
          codeModeEnabled: input.config.codeModeEnabled === true,
          interactiveDecisionViewsEnabled: input.config.interactiveDecisionViewsEnabled === true,
          installableRoutinesEnabled: input.config.installableRoutinesEnabled === true,
          buildExecution: ({ normalizedSessionId: nextSessionId }) =>
            parseNativeExecutionInput({
              ...nativeExecution!,
              session: { ...nativeExecution!.session, normalizedSessionId: nextSessionId },
              completionContract: nextContract,
            }),
        });
        nativeExecution = rebuilt.execution;
        nativeResumeCheckpoint = rebuilt.checkpoint;
        if (nativeResumeCheckpoint && antigravityForcesSameSessionRecovery(nativeExecution.provider)) {
          nativeResumeCheckpoint = { ...nativeResumeCheckpoint, providerRecoveryPolicy: "same_session_only" };
        }
        if (nativeSessionId !== rebuilt.normalizedSessionId) {
          nativeRunnerInstanceId = randomUUID();
        }
        nativeSessionId = rebuilt.normalizedSessionId;
      };
    }
    await awaitRuntimeSelectionCommitBarrier();
    let stagedRuntimeSkills = await measureRunPhase("runtime_selection.skill_assets", () => stageNativeRuntimeSkillAssets(db, {
      companyId: agent.companyId,
      agentId: agent.id,
      runId: run.id,
      issueId: issueRef.id,
      execution: nativeExecution!,
      skipPreBindDbCheckOnFullCacheHit:
        !persistedNativeExecutionInput && persistedRunnerProfile.nativeRuntimeSkillPreservation == null,
    }));
    await beforeNativeRuntimeSelection?.(run.id);
    let ownershipHeld = false;
    const runSelectionTx = () =>
      retryTransientLockContention(async () => {
        const canTryFastSingleStatementSelection =
          !persistedNativeExecutionInput &&
          !runOptions.nativeRestartRecovery &&
          !runOptions.nativeLeaseOwner &&
          prefetchedContractCandidate !== null &&
          stagedRuntimeSkills === null &&
          typeof (db as { execute?: unknown }).execute === "function" &&
          typeof (db as { transaction?: unknown }).transaction === "function";
        if (canTryFastSingleStatementSelection && prefetchedContractCandidate) {
          ownershipHeld = false;
          const now = new Date();
          const nowIso = now.toISOString();
          const candidate = prefetchedContractCandidate;
          const contractLockKey = nativeCompletionContractLockKey(
            candidate.companyId,
            candidate.issueId,
          );
          const promptKey = String(parseObject(parseObject(nativeExecution).task).prompt ?? "");
          const deliveredEntry = deliveredContinuationByPrompt.get(promptKey);
          const fastToolFingerprint = nativeToolContractFingerprintForTarget(
            executionTarget?.kind ?? "local",
            nativeExecution!.provider.kind,
            {
              codeModeEnabled: input.config.codeModeEnabled === true,
              interactiveDecisionViewsEnabled:
                input.config.interactiveDecisionViewsEnabled === true,
              installableRoutinesEnabled:
                input.config.installableRoutinesEnabled === true,
              liveApps: usesLiveApps(nativeExecution!),
            },
          );
          const baseFastProfile: Record<string, unknown> = {
            ...nativeRuntimeResolution.profile,
            ...(nativeExecution?.provider.kind === "cursor_cloud" ||
            nativeExecution?.provider.kind === "azure_foundry"
              ? { executionPlacement: resolveProviderApiPlacement({ agent, run }) }
              : {}),
            nativePreparationFencingVersion: NATIVE_PREPARATION_FENCING_VERSION,
            recoveryEventInventoryVersion: 1,
            ...(providerTraceRequested
              ? {
                  providerTrace: {
                    mode: "raw",
                    traceId: providerTraceCapture?.metadata.id ?? null,
                    maxBytes: PROVIDER_TRACE_MAX_BYTES,
                  },
                }
              : {}),
            nativeExecutionInput: nativeExecution,
            ...(grokChatNoteStartByPrompt.size > 0
              ? { nativeGrokChatNoteStart: grokChatNoteStartByPrompt.get(nativeExecution!.task.prompt) }
              : {}),
            nativeDeliveredContinuationMessages: deliveredEntry?.delivered ?? {},
            nativeBootstrapDeliveredContinuationMessages: deliveredEntry?.bootstrap ?? {},
            nativeToolRefreshOnResume: toolRefreshOnResume === true,
            ...(previousNativeRun?.nativeSessionId === nativeSessionId &&
            (previousNativeRun.processPid != null || previousNativeRun.processGroupId != null)
              ? { inheritedProcessIdentityRunId: previousNativeRun.id }
              : {}),
            nativeResourceDisposition: providerResourceDispositionForRun,
            nativeToolContractFingerprint: fastToolFingerprint,
            ...(nativeResumeCheckpoint
              ? {
                  sessionCheckpoint: nativeResumeCheckpoint as unknown as Record<string, unknown>,
                }
              : {}),
          };
          const effectiveFastRunnerInstanceId =
            previousNativeRun?.runnerInstanceId &&
            nativeSessionId === previousNativeRun.nativeSessionId
              ? previousNativeRun.runnerInstanceId
              : nativeRunnerInstanceId!;
          const inheritedPid =
            previousNativeRun?.nativeSessionId === nativeSessionId
              ? (previousNativeRun.processPid ?? null)
              : null;
          const inheritedPgid =
            previousNativeRun?.nativeSessionId === nativeSessionId
              ? (previousNativeRun.processGroupId ?? null)
              : null;
          const inheritedStartedAtIso =
            previousNativeRun?.nativeSessionId === nativeSessionId &&
            previousNativeRun.processStartedAt
              ? previousNativeRun.processStartedAt.toISOString()
              : null;
          const inheritedHostHash =
            previousNativeRun?.nativeSessionId === nativeSessionId
              ? (previousNativeRun.processHostHash ?? null)
              : null;
          const fastDriverKind =
            nativeExecution?.session.driverKind ?? "codex_app_server";

          const fastRows = await measureRunPhase("runtime_selection.run_write", () =>
            db.execute<{
              committed: boolean;
              contract_stale: boolean;
            }>(sql`
              WITH issue_lock AS (
                SELECT i.id
                FROM ${issues} i
                WHERE i.id = ${issueRef.id}::uuid
                  AND i.company_id = ${agent.companyId}::uuid
                FOR KEY SHARE
              ),
              run_lock AS (
                SELECT hr.*
                FROM ${heartbeatRuns} hr
                WHERE hr.id = ${run.id}::uuid
                  AND EXISTS (SELECT 1 FROM issue_lock)
                FOR UPDATE
              ),
              contract_lock AS MATERIALIZED (
                SELECT pg_advisory_xact_lock(hashtextextended(${contractLockKey}, 0)) AS locked
                FROM run_lock
              ),
              latest_contract AS (
                SELECT cc.id AS id, cc.revision AS revision
                FROM ${completionContracts} cc
                WHERE EXISTS (SELECT 1 FROM contract_lock)
                  AND cc.company_id = ${candidate.companyId}::uuid
                  AND cc.issue_id = ${candidate.issueId}::uuid
                ORDER BY cc.revision DESC
                LIMIT 1
              ),
              provider_evidence AS (
                SELECT EXISTS (
                  SELECT 1
                  FROM ${heartbeatRunEvents} hre
                  WHERE hre.run_id = ${run.id}::uuid
                    AND hre.event_type IN (
                      'harness.ready',
                      'session.started',
                      'session.resumed',
                      'session.updated',
                      'turn.started',
                      'provider.event',
                      'provider.rpc_result'
                    )
                ) AS has_events
              ),
              verdict AS (
                SELECT
                  rl.id AS run_id,
                  (
                    (SELECT id FROM latest_contract) IS DISTINCT FROM ${candidate.expectedLatestId}::uuid
                    OR (SELECT revision FROM latest_contract) IS DISTINCT FROM ${candidate.expectedLatestRevision}::int
                  ) AS contract_stale,
                  (
                    rl.status = 'running'
                    AND (rl.result_json -> 'startupCancellation') IS NULL
                    AND (
                      rl.runtime_mode <> 'legacy'
                      OR rl.controller_boot_id IS NULL
                      OR (
                        rl.controller_boot_id = ${legacyControllerBootId}
                        AND rl.controller_lease_expires_at > clock_timestamp()
                      )
                    )
                    AND (rl.runtime_mode_resolved_at IS NULL OR rl.runtime_mode = 'native')
                    AND (rl.runner_profile_json -> 'nativeExecutionInput') IS NULL
                    AND (rl.runner_profile_json -> 'sessionCheckpoint') IS NULL
                    AND (rl.runner_profile_json -> 'inheritedProcessIdentityRunId') IS NULL
                    AND rl.runner_instance_id IS NULL
                    AND rl.native_session_id IS NULL
                    AND rl.process_pid IS NULL
                    AND rl.process_group_id IS NULL
                    AND rl.process_started_at IS NULL
                    AND NOT (SELECT has_events FROM provider_evidence)
                    AND (SELECT id FROM latest_contract) IS NOT DISTINCT FROM ${candidate.expectedLatestId}::uuid
                    AND (SELECT revision FROM latest_contract) IS NOT DISTINCT FROM ${candidate.expectedLatestRevision}::int
                  ) AS can_commit
                FROM run_lock rl
              ),
              inserted_contract AS (
                INSERT INTO ${completionContracts} (
                  id,
                  company_id,
                  issue_id,
                  revision,
                  schema_version,
                  policy_version,
                  risk,
                  completion_authority,
                  incomplete_criteria_policy,
                  contract_json,
                  canonical_sha256,
                  created_by_actor_type,
                  created_by_actor_id,
                  supersedes_contract_id,
                  created_at
                )
                SELECT
                  ${candidate.row.id}::uuid,
                  ${candidate.row.companyId}::uuid,
                  ${candidate.row.issueId}::uuid,
                  ${candidate.row.revision}::int,
                  ${candidate.row.schemaVersion},
                  ${candidate.row.policyVersion},
                  ${candidate.row.risk},
                  ${candidate.row.completionAuthority},
                  ${candidate.row.incompleteCriteriaPolicy},
                  ${JSON.stringify(candidate.row.contractJson)}::jsonb,
                  ${candidate.row.canonicalSha256},
                  ${candidate.row.createdByActorType},
                  ${candidate.row.createdByActorId},
                  ${candidate.row.supersedesContractId}::uuid,
                  ${candidate.row.createdAt instanceof Date ? candidate.row.createdAt.toISOString() : String(candidate.row.createdAt)}::timestamptz
                FROM verdict v
                WHERE v.can_commit AND ${candidate.needsInsert}
                RETURNING id
              ),
              updated_run AS (
                UPDATE ${heartbeatRuns} hr
                SET
                  runtime_mode = 'native',
                  legacy_process_settlement = NULL,
                  controller_boot_id = NULL,
                  controller_lease_expires_at = NULL,
                  execution_stage = NULL,
                  runtime_mode_resolver_version = coalesce(hr.runtime_mode_resolver_version, ${nativeRuntimeResolution.resolverVersion}),
                  runtime_mode_reason = coalesce(hr.runtime_mode_reason, ${nativeRuntimeResolution.reason}),
                  runtime_mode_resolved_at = coalesce(hr.runtime_mode_resolved_at, ${nowIso}::timestamptz),
                  runner_profile_json = ${JSON.stringify(baseFastProfile)}::jsonb || coalesce(hr.runner_profile_json, '{}'::jsonb) || ${JSON.stringify({
                    nativePreparationFencingVersion: NATIVE_PREPARATION_FENCING_VERSION,
                    recoveryEventInventoryVersion: 1,
                    nativeExecutionInput: nativeExecution,
                    nativeDeliveredContinuationMessages: deliveredEntry?.delivered ?? {},
                    nativeBootstrapDeliveredContinuationMessages: deliveredEntry?.bootstrap ?? {},
                    nativeToolRefreshOnResume: toolRefreshOnResume === true,
                    nativeResourceDisposition: providerResourceDispositionForRun,
                    nativeToolContractFingerprint: fastToolFingerprint,
                    ...(nativeResumeCheckpoint
                      ? {
                          sessionCheckpoint:
                            nativeResumeCheckpoint as unknown as Record<string, unknown>,
                        }
                      : {}),
                  })}::jsonb,
                  runner_instance_id = ${effectiveFastRunnerInstanceId},
                  native_session_id = ${nativeSessionId},
                  process_pid = ${inheritedPid}::int,
                  process_group_id = ${inheritedPgid}::int,
                  process_started_at = ${inheritedStartedAtIso}::timestamptz,
                  process_host_hash = coalesce(hr.process_host_hash, ${inheritedHostHash}),
                  native_issue_id = coalesce(hr.native_issue_id, ${issueRef.id}::uuid),
                  driver_kind = coalesce(hr.driver_kind, ${fastDriverKind}),
                  driver_version = coalesce(hr.driver_version, 'phase6-v1'),
                  completion_contract_id = coalesce(hr.completion_contract_id, ${completionContract.row.id}::uuid),
                  completion_contract_sha256 = coalesce(hr.completion_contract_sha256, ${completionContract.row.canonicalSha256}),
                  native_phase = coalesce(hr.native_phase, 'observed'),
                  native_phase_updated_at = coalesce(hr.native_phase_updated_at, ${nowIso}::timestamptz),
                  updated_at = ${nowIso}::timestamptz
                FROM verdict v
                WHERE hr.id = v.run_id
                  AND v.can_commit
                  AND (NOT ${candidate.needsInsert} OR EXISTS (SELECT 1 FROM inserted_contract))
                RETURNING hr.id
              ),
              inserted_finalization AS (
                INSERT INTO ${nativeRunFinalizations} (run_id, company_id, issue_id, phase)
                SELECT
                  ${run.id}::uuid,
                  ${agent.companyId}::uuid,
                  ${issueRef.id}::uuid,
                  'observed'
                FROM updated_run
                ON CONFLICT DO NOTHING
                RETURNING run_id
              )
              SELECT
                EXISTS (SELECT 1 FROM updated_run) AS committed,
                coalesce((SELECT contract_stale FROM verdict LIMIT 1), false) AS contract_stale,
                (SELECT count(*)::int FROM inserted_finalization) AS finalization_rows
            `),
          );
          const fastRow = Array.isArray(fastRows)
            ? fastRows[0]
            : ((fastRows as { rows?: Array<{ committed: boolean; contract_stale: boolean }> }).rows?.[0]);
          if (fastRow?.committed) {
            return true;
          }
          if (fastRow?.contract_stale) {
            throw new CompletionContractPrefetchStaleError();
          }
        }

        return measureRunTransaction(db, "runtime_selection", async (tx) => {
          ownershipHeld = false;
          const canPipelinePostLockVerify =
            !persistedNativeExecutionInput && !runOptions.nativeRestartRecovery;
          const [
            issueLockResult,
            runLockResult,
            pipelinedContractResult,
            pipelinedSkillBindResult,
            pipelinedProviderEvidenceResult,
          ] = await measureRunPhase("runtime_selection.row_lock", () =>
            Promise.allSettled([
              // Pipeline row locks + post-lock contract/skill/provider-evidence
              // verification on the same transaction connection while preserving
              // strict lock order: issues -> heartbeat_runs -> contract advisory
              // lock -> company_skill_repository_snapshots.
              tx
                .select({ id: issues.id })
                .from(issues)
                .where(and(eq(issues.id, issueRef.id), eq(issues.companyId, agent.companyId)))
                .for("key share"),
              tx
                .select()
                .from(heartbeatRuns)
                .where(eq(heartbeatRuns.id, run.id))
                .for("update")
                .limit(1),
              canPipelinePostLockVerify && prefetchedContractCandidate
                ? verifyPrefetchedNativeCompletionContractLockInTx(tx as unknown as Db, prefetchedContractCandidate)
                : Promise.resolve(),
              canPipelinePostLockVerify
                ? bindStagedNativeRuntimeSkillAssets(tx as unknown as Db, {
                    companyId: agent.companyId,
                    agentId: agent.id,
                    runId: run.id,
                    issueId: issueRef.id,
                    execution: nativeExecution!,
                    staged: stagedRuntimeSkills,
                  })
                : Promise.resolve(null),
              canPipelinePostLockVerify
                ? nativeSessionProviderEvidence(tx as unknown as Db, [run.id])
                : Promise.resolve(null),
            ]),
          );
          if (issueLockResult.status === "rejected") throw issueLockResult.reason;
          if (runLockResult.status === "rejected") throw runLockResult.reason;
          const lockedRun = runLockResult.value[0] ?? null;
          if (!lockedRun) throw new Error("native_runtime_run_missing");
          // Cancellation and runtime selection serialize on this row. A
          // stopped preparation must never create a new native coordinator.
          const stopRecovery = runOptions.nativeRestartRecovery?.kind === "reattach_remote_runner"
            && runOptions.nativeRestartRecovery.runId === lockedRun.id
            && runOptions.nativeRestartRecovery.leaseOwner === runOptions.nativeLeaseOwner
            && await readClaimedNativeStopRecovery(tx as unknown as Db, lockedRun, runOptions.nativeLeaseOwner);
          if (lockedRun.status !== "running" || (lockedRun.resultJson?.startupCancellation && !stopRecovery)) return false;
          if (lockedRun.runtimeMode === "legacy" && lockedRun.controllerBootId &&
              !(await renewLegacyControllerLease(tx as unknown as Db, lockedRun))) {
            ownershipHeld = true;
            return false;
          }
          if (
            lockedRun.runtimeModeResolvedAt &&
            lockedRun.runtimeMode !== "native"
          ) {
            throw new Error("native_runtime_mode_conflict");
          }
          const lockedProfile = parseObject(lockedRun.runnerProfileJson);
          let runtimeSkillPreservation: Awaited<ReturnType<typeof bindStagedNativeRuntimeSkillAssets>>;
          let persistedNativeSessionId: string;
          if (canPipelinePostLockVerify && lockedProfile.nativeExecutionInput === undefined) {
            if (pipelinedContractResult.status === "rejected") throw pipelinedContractResult.reason;
            if (pipelinedSkillBindResult.status === "rejected") throw pipelinedSkillBindResult.reason;
            if (pipelinedProviderEvidenceResult.status === "rejected") throw pipelinedProviderEvidenceResult.reason;
            runtimeSkillPreservation = pipelinedSkillBindResult.value;
            persistedNativeSessionId = await measureRunPhase("runtime_selection.bootstrap", () =>
              prepareNativeSessionBootstrapPersistence(tx, {
                run: lockedRun,
                selectedSessionId: nativeSessionId,
                execution: nativeExecution!,
                restoringCheckpoint: nativeResumeCheckpoint !== null,
                preloadedHasProviderEvents: pipelinedProviderEvidenceResult.value?.has(lockedRun.id) ?? false,
              }),
            );
          } else {
            [, runtimeSkillPreservation, persistedNativeSessionId] = await Promise.all([
              prefetchedContractCandidate
                ? verifyPrefetchedNativeCompletionContractLockInTx(tx as unknown as Db, prefetchedContractCandidate)
                : Promise.resolve(),
              bindStagedNativeRuntimeSkillAssets(tx as unknown as Db, {
                companyId: lockedRun.companyId, agentId: lockedRun.agentId, runId: lockedRun.id, issueId: issueRef.id,
                execution: (lockedProfile.nativeExecutionInput ?? nativeExecution) as NativeExecutionInput, staged: stagedRuntimeSkills,
              }),
              measureRunPhase("runtime_selection.bootstrap", () => prepareNativeSessionBootstrapPersistence(tx, {
                run: lockedRun,
                selectedSessionId: nativeSessionId,
                execution: nativeExecution!,
                restoringCheckpoint: nativeResumeCheckpoint !== null,
              })),
            ]);
          }
          await Promise.all([
            prefetchedContractCandidate?.needsInsert
              ? tx.insert(completionContracts).values(prefetchedContractCandidate.row)
              : Promise.resolve(),
            measureRunPhase("runtime_selection.run_write", () => tx
              .update(heartbeatRuns)
              .set({
                runtimeMode: "native",
                legacyProcessSettlement: null,
                controllerBootId: null,
                controllerLeaseExpiresAt: null,
                executionStage: null,
                runtimeModeResolverVersion:
                  lockedRun.runtimeModeResolverVersion ??
                  nativeRuntimeResolution.resolverVersion,
                runtimeModeReason:
                  lockedRun.runtimeModeReason ?? nativeRuntimeResolution.reason,
                runtimeModeResolvedAt:
                  lockedRun.runtimeModeResolvedAt ?? new Date(),
                runnerProfileJson: {
                  ...nativeRuntimeResolution.profile,
                  ...lockedProfile,
                  ...(runtimeSkillPreservation ? { nativeRuntimeSkillPreservation: runtimeSkillPreservation } : {}),
                  ...(nativeExecution?.provider.kind === "cursor_cloud" || nativeExecution?.provider.kind === "azure_foundry" ? { executionPlacement: resolveProviderApiPlacement({ agent, run }) } : {}),
                  nativePreparationFencingVersion: !lockedRun.runnerInstanceId && !lockedRun.nativeSessionId
                    ? NATIVE_PREPARATION_FENCING_VERSION
                    : lockedProfile.nativePreparationFencingVersion,
                  ...(lockedProfile.nativeExecutionInput
                    ? {}
                    : { recoveryEventInventoryVersion: 1 }),
                  ...(providerTraceRequested
                    ? {
                        providerTrace: {
                          mode: "raw",
                          traceId: providerTraceCapture?.metadata.id ?? null,
                          maxBytes: PROVIDER_TRACE_MAX_BYTES,
                        },
                      }
                    : {}),
                  nativeExecutionInput:
                    lockedProfile.nativeExecutionInput ?? nativeExecution,
                  ...(!lockedProfile.nativeExecutionInput && grokChatNoteStartByPrompt.size > 0 ? {
                    nativeGrokChatNoteStart: grokChatNoteStartByPrompt.get(nativeExecution!.task.prompt),
                  } : {}),
                  nativeDeliveredContinuationMessages: lockedProfile.nativeExecutionInput
                    ? lockedProfile.nativeDeliveredContinuationMessages ?? null
                    : deliveredContinuationByPrompt.get(String(parseObject(parseObject(nativeExecution).task).prompt ?? ""))?.delivered ?? {},
                  nativeBootstrapDeliveredContinuationMessages: lockedProfile.nativeExecutionInput
                    ? lockedProfile.nativeBootstrapDeliveredContinuationMessages ?? null
                    : deliveredContinuationByPrompt.get(String(parseObject(parseObject(nativeExecution).task).prompt ?? ""))?.bootstrap ?? {},
                  nativeToolRefreshOnResume: lockedProfile.nativeExecutionInput
                    ? lockedProfile.nativeToolRefreshOnResume === true : toolRefreshOnResume === true,
                  ...(typeof lockedProfile.inheritedProcessIdentityRunId === "string"
                    ? { inheritedProcessIdentityRunId: lockedProfile.inheritedProcessIdentityRunId }
                    : lockedRun.processPid == null && lockedRun.processGroupId == null && lockedRun.processStartedAt == null
                      && previousNativeRun?.nativeSessionId === nativeSessionId
                      && (previousNativeRun.processPid != null || previousNativeRun.processGroupId != null)
                      ? { inheritedProcessIdentityRunId: previousNativeRun.id }
                      : {}),
                  nativeResourceDisposition: providerResourceDispositionForRun,
                  nativeToolContractFingerprint:
                    lockedProfile.nativeExecutionInput &&
                    typeof lockedProfile.nativeToolContractFingerprint === "string"
                      ? lockedProfile.nativeToolContractFingerprint
                      : nativeToolContractFingerprintForTarget(
                          executionTarget?.kind ?? "local",
                          nativeExecution!.provider.kind,
                          {
                            codeModeEnabled: input.config.codeModeEnabled === true,
                            interactiveDecisionViewsEnabled: input.config.interactiveDecisionViewsEnabled === true,
                            installableRoutinesEnabled: input.config.installableRoutinesEnabled === true,
                            liveApps: usesLiveApps(nativeExecution!),
                          },
                        ),
                  ...(lockedProfile.sessionCheckpoint != null
                    ? { sessionCheckpoint: lockedProfile.sessionCheckpoint }
                    : nativeResumeCheckpoint
                      ? {
                          sessionCheckpoint:
                            nativeResumeCheckpoint as unknown as Record<
                              string,
                              unknown
                            >,
                        }
                      : {}),
                },
                runnerInstanceId:
                  previousNativeRun?.runnerInstanceId &&
                  persistedNativeSessionId === previousNativeRun.nativeSessionId
                    ? previousNativeRun.runnerInstanceId
                    : lockedRun.nativeSessionId !== persistedNativeSessionId
                      ? nativeRunnerInstanceId
                      : (lockedRun.runnerInstanceId ?? nativeRunnerInstanceId),
                nativeSessionId: persistedNativeSessionId,
                processPid:
                  lockedRun.processPid ??
                  (previousNativeRun?.nativeSessionId === nativeSessionId
                    ? previousNativeRun.processPid
                    : null),
                processGroupId:
                  lockedRun.processGroupId ??
                  (previousNativeRun?.nativeSessionId === nativeSessionId
                    ? previousNativeRun.processGroupId
                    : null),
                processStartedAt:
                  lockedRun.processStartedAt ??
                  (previousNativeRun?.nativeSessionId === nativeSessionId
                    ? previousNativeRun.processStartedAt
                    : null),
                processHostHash:
                  lockedRun.processHostHash ??
                  (lockedRun.processPid == null && previousNativeRun?.nativeSessionId === nativeSessionId
                    ? previousNativeRun.processHostHash
                    : null),
                nativeIssueId: lockedRun.nativeIssueId ?? issueRef.id,
                driverKind:
                  lockedRun.driverKind ??
                  nativeExecution?.session.driverKind ??
                  "codex_app_server",
                driverVersion: lockedRun.driverVersion ?? "phase6-v1",
                completionContractId:
                  lockedRun.completionContractId ?? completionContract.row.id,
                completionContractSha256:
                  lockedRun.completionContractSha256 ??
                  completionContract.row.canonicalSha256,
                nativePhase: lockedRun.nativePhase ?? "observed",
                nativePhaseUpdatedAt:
                  lockedRun.nativePhaseUpdatedAt ?? new Date(),
                updatedAt: new Date(),
              })
              .where(eq(heartbeatRuns.id, run.id))),
            measureRunPhase("runtime_selection.finalization_write", () => tx
              .insert(nativeRunFinalizations)
              .values({
                runId: run.id,
                companyId: agent.companyId,
                issueId: issueRef.id,
                phase: "observed",
              })
              .onConflictDoNothing()),
          ]);
          return true;
        });
      });
    let nativeSelected: boolean;
    for (let fallbackAttempt = 0; ; fallbackAttempt += 1) {
      try {
        nativeSelected = await runSelectionTx();
        break;
      } catch (err) {
        const isContractConflict =
          err instanceof CompletionContractPrefetchStaleError ||
          (typeof err === "object" &&
            err !== null &&
            (err as { code?: unknown }).code === "23505" &&
            String((err as { constraint?: unknown }).constraint ?? "").includes("completion_contracts"));
        if (fallbackAttempt < 2 && isContractConflict) {
          completionContract = await measureRunPhase("runtime_selection.contract_ensure", () =>
            ensureNativeCompletionContract(completionContractInput),
          );
          prefetchedContractCandidate = null;
          rebuildFreshNativeExecution?.();
          stagedRuntimeSkills = await measureRunPhase("runtime_selection.skill_assets", () =>
            stageNativeRuntimeSkillAssets(db, {
              companyId: agent.companyId,
              agentId: agent.id,
              runId: run.id,
              issueId: issueRef.id,
              execution: nativeExecution!,
            }),
          );
          continue;
        }
        if (
          fallbackAttempt < 2 &&
          stagedRuntimeSkills?.fromVerifiedCacheOnly &&
          err instanceof Error &&
          err.message === "runtime_skill_package_not_durable"
        ) {
          await evictVerifiedPreservedSkillsForReceipt(agent.companyId, stagedRuntimeSkills.receipt);
          stagedRuntimeSkills = await measureRunPhase("runtime_selection.skill_assets", () =>
            stageNativeRuntimeSkillAssets(db, {
              companyId: agent.companyId,
              agentId: agent.id,
              runId: run.id,
              issueId: issueRef.id,
              execution: nativeExecution!,
            }),
          );
          continue;
        }
        throw err;
      }
    }
    if (ownershipHeld) onNativeOwnershipHeld();
    if (input.afterRuntimeSelectionCommit) {
      await input.afterRuntimeSelectionCommit();
    }
    if (!nativeSelected) return { selected: false };
    if (run.runtimeMode !== "native") {
      publishLiveEvent({
        companyId: run.companyId,
        type: "heartbeat.run.status",
        payload: { ...buildHeartbeatRunStatusLiveEventPayload(run), status: "running", runtimeMode: "native" },
      });
    }
    stopControllerLease();
    if (nativeExecution?.provider.kind !== "cursor_cloud" && nativeExecution?.provider.kind !== "azure_foundry" && !activeEnvironmentLease) throw new Error("native_environment_lease_unavailable");
    nativeWorkspaceSync = nativeExecution?.provider.kind === "cursor_cloud" || nativeExecution?.provider.kind === "azure_foundry" || readRemoteWorkspaceAuthority(persistedExecutionWorkspace?.metadata) ? null
      : await measureRunPhase("runtime_selection.workspace_sync", () => prepareNativeWorkspaceSync({
      db,
      runId: run.id,
      companyId: agent.companyId,
      workspaceId: nativeExecutionWorkspaceId,
      workspaceLocalDir: executionWorkspace.cwd,
      target: executionTarget,
      lease: activeEnvironmentLease!.lease,
      restartRecovery: runOptions.nativeRestartRecovery,
      sameRunRecovery: Boolean(runOptions.nativeLeaseOwner),
      resourceDisposition: providerResourceDispositionForRun,
      workspaceGitIndexRefresh: nativeExecution?.provider.kind === "opencode",
      // Grok's task attachment grants use Paperclip storage independently of the Runner sandbox.
      controllerOnly: nativeExecution?.provider.kind === "claude_duet" || (!persistedExecutionWorkspace && (
        nativeExecution?.provider.kind === "grok_bot"
        || nativeExecution?.provider.kind === "muse"
        || (nativeExecution?.provider.kind === "openai_dot" && context.conversationMode === true
          && resolvedConfig.dotWorkspaceAccess !== true && resolvedConfig.dotAttachmentAccess !== true)
      )),
      onCheckpoint: input.workspace.onCheckpoint,
      onPhase: input.workspace.onPhase,
      onEvent: onAdapterEvent,
    }));
  } else {
    const legacyWarmLifecycle =
      executionTarget?.kind === "remote" &&
      executionTarget.transport === "sandbox" &&
      executionTarget.runnerLifecyclePolicy?.mode === "warm"
        ? resolveReusableSandboxLifecycle({
            lifecyclePolicy: executionTarget.runnerLifecyclePolicy,
            target: executionTarget,
          })
        : null;
    if (legacyWarmLifecycle?.sandboxResource === "keep_running") {
      providerResourceDispositionForRun = "keep_running";
      onProviderResourceDisposition(providerResourceDispositionForRun);
    }
    await awaitRuntimeSelectionCommitBarrier();
    await measureRunPhase("runtime_selection.run_write", () => db
      .update(heartbeatRuns)
      .set({
        runtimeMode: "legacy",
        runtimeModeResolverVersion:
          nativeRuntimeResolution.resolverVersion,
        runtimeModeReason: nativeRuntimeResolution.reason,
        runtimeModeResolvedAt: run.runtimeModeResolvedAt ?? new Date(),
        // Preserve server-owned admission and dispatch evidence on this
        // row; never copy another run's execution profile.
        runnerProfileJson: sql`(case when ${heartbeatRuns.runnerProfileJson} ? ${CHAT_CONTROL_RECOVERY_ADMISSION_KEY}
                then jsonb_build_object(${CHAT_CONTROL_RECOVERY_ADMISSION_KEY}::text, ${heartbeatRuns.runnerProfileJson}->${CHAT_CONTROL_RECOVERY_ADMISSION_KEY})
                else '{}'::jsonb end)
              || (case when ${heartbeatRuns.runnerProfileJson} ? 'adapterDispatch'
                then jsonb_build_object('adapterDispatch', ${heartbeatRuns.runnerProfileJson}->'adapterDispatch')
                else '{}'::jsonb end)
              || (case when ${heartbeatRuns.runnerProfileJson}#>>'{remoteWorkspace,schema}' = 'paperclip.remote-workspace-run.v1'
                then jsonb_build_object('remoteWorkspace', ${heartbeatRuns.runnerProfileJson}->'remoteWorkspace')
                else '{}'::jsonb end) || ${JSON.stringify(providerTraceRequested ? { providerTrace: { mode: "raw", traceId: providerTraceCapture?.metadata.id ?? null, maxBytes: PROVIDER_TRACE_MAX_BYTES } } : {})}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, run.id)));
  }
  if (nativeRuntimeResolution.kind === "native" && activeEnvironmentLease?.lease) {
    rememberActiveEnvironmentLeaseForRun(run.id, activeEnvironmentLease.lease);
  }
  if (nativeRuntimeResolution.kind === "native" && nativeExecution && !runOptions.nativeRestartRecovery) {
    prefetchLiveAppsForRun(run.id, db, nativeExecution);
  }
  return { selected: true, nativeExecution, nativeRunnerInstanceId, brandNewNativeSession, pluginTaskDescription, toolRefreshOnResume, getNativeFreshSessionHandoff, nativeWorkspaceSync };
}
