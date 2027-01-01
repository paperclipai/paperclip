import { isNativeSessionId } from "../native-runtime/index.js";
import { and, desc, eq } from "drizzle-orm";
import { agentConfigRevisions, type Db, type agents, type agentTaskSessions, type heartbeatRuns, type issues, type projects } from "@paperclipai/db";
import type { AiConnectionBinding, AiRuntimeConnectionBinding } from "@paperclipai/shared";
import { getServerAdapter } from "../../adapters/index.js";
import { paperclipWakeCommentsArePromptOwned } from "@paperclipai/adapter-utils/server-utils";
import { hasGrokChatOfferMarkdown } from "../../lib/task-markdown-context.js";
import { parseObject } from "../../adapters/utils.js";
import type { prepareManagedAiRuntime } from "../ai-connection-runtime.js";
import { aiConnectionSessionCompatibilityInputs, managedAiSessionIdentityCompatible } from "../ai-connection-session.js";
import { createNativeSessionHandoffLoader } from "../native-runtime/native-session-handoff.js";
import { agentInstructionsService } from "../agent-instructions.js";
import {
  describeSessionResetReason, shouldResetTaskSessionForWake, isCanonicalSessionIdForAdapter,
  normalizeResumeParamsForAdapter, normalizeSessionParams, requiresCanonicalSessionIds,
  truncateDisplayId, type createHeartbeatRunState, type getAdapterSessionCodec,
} from "./run-state.js";
import {
  buildEffectiveRunSessionConfigMetadata, readConfigFingerprintFromSessionParams,
  readConfiguredModelFromAdapterConfig, resolveTaskSessionConfigFreshness,
  stripPaperclipSessionMetadataFromSessionParams, type EffectiveRunSessionConfigMetadata,
} from "./workspaces.js";
import type { HeartbeatWorkspacePreparationInput, prepareHeartbeatWorkspace } from "./workspace-preparation.js";
import type { prepareHeartbeatTaskContext } from "./task-context.js";
import { taskSessionContainsUndoneTurn } from "../message-undo.js";
import { runContentDeleted } from "../tool-access/connections/run-session-reset.js";

type RunState = ReturnType<typeof createHeartbeatRunState>;
type WorkspaceInput = HeartbeatWorkspacePreparationInput;
type PreparedWorkspace = Awaited<ReturnType<typeof prepareHeartbeatWorkspace>>;
type TaskContext = Awaited<ReturnType<typeof prepareHeartbeatTaskContext>>;
type SessionMetadataInput = Parameters<typeof buildEffectiveRunSessionConfigMetadata>[0];
type ManagedAiRuntime = Awaited<ReturnType<typeof prepareManagedAiRuntime>>;
type TaskSession = typeof agentTaskSessions.$inferSelect | null;
type SessionCodec = ReturnType<typeof getAdapterSessionCodec>;

export interface HeartbeatSessionPreparationInput {
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "createdAt">;
  agent: typeof agents.$inferSelect;
  task: {
    context: Record<string, unknown>;
    issueRef: Pick<typeof issues.$inferSelect, "id"> | null;
    issueContext: Pick<typeof issues.$inferSelect, "updatedAt"> | null;
    taskProjectContext: Pick<typeof projects.$inferSelect, "env"> | null;
    workspaceProjectContext: Pick<typeof projects.$inferSelect, "updatedAt"> | null;
    wakeCommentId: string | null;
    acceptedPlanContinuationWake: boolean;
    acceptedPlanWakeRoutingDecision: unknown;
  };
  session: {
    taskSession: TaskSession;
    taskSessionDecodedParams: Record<string, unknown> | null;
    explicitResumeSessionParams: Record<string, unknown> | null;
    explicitResumeSessionDisplayId: string | null;
    sessionCodec: SessionCodec;
  };
  config: {
    runtimeConfig: Record<string, unknown>;
    /** Agent adapter settings before a routed pool member was applied. */
    configuredAdapterConfig?: Record<string, unknown>;
    agentIdentity: { keyId: string } | undefined;
    issueAssigneeOverrides: unknown;
    originalAiIssueOverrides: unknown;
    managedAiRuntime: ManagedAiRuntime | undefined;
    aiBinding: AiConnectionBinding | undefined;
    requestedAiBinding: AiRuntimeConnectionBinding | undefined;
    secretManifest: SessionMetadataInput["secretManifest"];
    runtimeSkillEntries: SessionMetadataInput["runtimeSkills"];
    routineEnvContext: { env: unknown };
  };
  workspace: Pick<WorkspaceInput["policy"], "requestedExecutionWorkspaceMode" | "effectiveExecutionWorkspaceMode" | "projectExecutionWorkspacePolicy" | "issueExecutionWorkspaceSettings" | "executionPolicy"> & {
    requestedReusableExecutionWorkspaceConfig: NonNullable<WorkspaceInput["reuse"]["reusableExistingExecutionWorkspace"]>["config"] | null;
    reusableExistingExecutionWorkspace: WorkspaceInput["reuse"]["reusableExistingExecutionWorkspace"];
  };
  environment: Pick<WorkspaceInput["environment"], "environmentResolution" | "selectedEnvironmentId" | "selectedEnvironmentForConfig">;
  getLatestAgentConfigRevision: RunState["getLatestAgentConfigRevision"];
  preloaded?: {
    latestAgentConfigRevisionPromise?: Promise<Awaited<ReturnType<RunState["getLatestAgentConfigRevision"]>> | null>;
    managedInstructionsPromise?: Promise<{ entryFile: string; contentHash: string | null } | null>;
    runContentDeletedPromise?: Promise<boolean>;
    sessionContainsUndoneTurnPromise?: Promise<boolean>;
  };
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function completePromptWake(context: Record<string, unknown>, wakeCommentId: string | null) {
  if (!wakeCommentId || context.interactionKind || context.conversationReplayThroughCommentId ||
    !hasGrokChatOfferMarkdown(context) || !paperclipWakeCommentsArePromptOwned(context)) return;
  const wake = parseObject(context.paperclipWake);
  const events = parseObject(parseObject(context.paperclipTurnContext).events);
  if (wake.fallbackFetchNeeded !== false || wake.truncated !== false || wake.latestCommentId !== wakeCommentId ||
    !Array.isArray(wake.comments) || wake.comments.length !== 1 ||
    !Array.isArray(events.comments) || events.comments.length !== 1 || parseObject(events.comments[0]).id !== wakeCommentId) return;
  const comment = parseObject(wake.comments[0]);
  if (comment.id === wakeCommentId && comment.authorType === "user" && comment.deletedAt === null &&
    comment.bodyTruncated === false && typeof comment.body === "string" && comment.body.trim()) {
    return { id: wakeCommentId, body: comment.body };
  }
}

/** Selects a resumable session before workspace preparation; acquires no runtime resources. */
export async function prepareHeartbeatSession(db: Db, input: HeartbeatSessionPreparationInput) {
  const { run, agent, getLatestAgentConfigRevision } = input;
  const { context, issueRef, issueContext, taskProjectContext, workspaceProjectContext, wakeCommentId, acceptedPlanContinuationWake, acceptedPlanWakeRoutingDecision } = input.task;
  const { taskSession, taskSessionDecodedParams, explicitResumeSessionParams, explicitResumeSessionDisplayId, sessionCodec } = input.session;
  const { runtimeConfig, configuredAdapterConfig, agentIdentity, issueAssigneeOverrides, originalAiIssueOverrides, managedAiRuntime, aiBinding, requestedAiBinding, secretManifest, runtimeSkillEntries, routineEnvContext } = input.config;
  const { requestedExecutionWorkspaceMode, effectiveExecutionWorkspaceMode, projectExecutionWorkspacePolicy, issueExecutionWorkspaceSettings, executionPolicy, requestedReusableExecutionWorkspaceConfig, reusableExistingExecutionWorkspace } = input.workspace;
  const { environmentResolution, selectedEnvironmentId, selectedEnvironmentForConfig } = input.environment;
  const willForceFreshForToolRefresh = (() => {
    if (context.refreshTools !== true || agent.adapterType === "paperclip_runner") return false;
    const capability = getServerAdapter(agent.adapterType).supportsToolRefreshOnResume;
    const canRefresh = typeof capability === "function" ? capability(runtimeConfig) : capability === true;
    return !canRefresh;
  })();
  const earlyResetTaskSession =
    context.workspaceSelectionChanged === true ||
    willForceFreshForToolRefresh ||
    shouldResetTaskSessionForWake(context);
  const runContentDeletedPromise =
    !earlyResetTaskSession && taskSession?.lastRunId
      ? (input.preloaded?.runContentDeletedPromise ?? runContentDeleted(db, agent.companyId, taskSession.lastRunId))
      : Promise.resolve(false);
  runContentDeletedPromise.catch(() => {});
  const sessionContainsUndoneTurnPromise =
    !earlyResetTaskSession && taskSession && issueRef
      ? (input.preloaded?.sessionContainsUndoneTurnPromise ?? taskSessionContainsUndoneTurn(db, {
          companyId: agent.companyId, issueId: issueRef.id, agentId: agent.id, session: taskSession,
        }))
      : Promise.resolve(false);
  sessionContainsUndoneTurnPromise.catch(() => {});

  const baseAdapterConfig = parseObject(agent.adapterConfig);
  const canReusePreloadedManagedInstructions =
    input.preloaded?.managedInstructionsPromise !== undefined &&
    runtimeConfig.instructionsBundleMode === baseAdapterConfig.instructionsBundleMode &&
    runtimeConfig.instructionsRootPath === baseAdapterConfig.instructionsRootPath &&
    runtimeConfig.instructionsEntryFile === baseAdapterConfig.instructionsEntryFile &&
    runtimeConfig.instructionsFilePath === baseAdapterConfig.instructionsFilePath &&
    runtimeConfig.cwd === baseAdapterConfig.cwd;
  const [latestAgentConfigRevision, managedInstructions] = await Promise.all([
    input.preloaded?.latestAgentConfigRevisionPromise ?? getLatestAgentConfigRevision(agent.companyId, agent.id),
    canReusePreloadedManagedInstructions
      ? input.preloaded!.managedInstructionsPromise!
      : agentInstructionsService(db).getManagedEntryFingerprint({ ...agent, adapterConfig: runtimeConfig }),
  ]);
  const sessionConfigMetadataInput = {
      agentIdentityKeyId: agentIdentity?.keyId,
      adapterType: agent.adapterType,
      effectiveAdapterConfig: runtimeConfig,
      managedInstructions,
      managedAiHome: managedAiRuntime?.home,
      agentRuntimeConfig: agent.runtimeConfig,
      issueOverrides: issueAssigneeOverrides,
      workspaceConfig: {
        requestedMode: requestedExecutionWorkspaceMode,
        effectiveMode: effectiveExecutionWorkspaceMode,
        issueConfigRevisionAt:
          issueContext?.updatedAt instanceof Date
            ? issueContext.updatedAt.toISOString()
            : (issueContext?.updatedAt ?? null),
        projectConfigRevisionAt:
          workspaceProjectContext?.updatedAt instanceof Date
            ? workspaceProjectContext.updatedAt.toISOString()
            : (workspaceProjectContext?.updatedAt ?? null),
        projectPolicy: projectExecutionWorkspacePolicy,
        issueSettings: issueExecutionWorkspaceSettings,
        reusableExecutionWorkspaceConfig:
          requestedReusableExecutionWorkspaceConfig,
        existingExecutionWorkspace: reusableExistingExecutionWorkspace
          ? {
              id: reusableExistingExecutionWorkspace.id,
              mode: reusableExistingExecutionWorkspace.mode,
              strategyType: reusableExistingExecutionWorkspace.strategyType,
              projectWorkspaceId:
                reusableExistingExecutionWorkspace.projectWorkspaceId,
              repoUrl: reusableExistingExecutionWorkspace.repoUrl,
              baseRef: reusableExistingExecutionWorkspace.baseRef,
              branchName: reusableExistingExecutionWorkspace.branchName,
              config: reusableExistingExecutionWorkspace.config,
            }
          : null,
      },
      environment: {
        selectionSource: environmentResolution.source,
        selectedEnvironmentId,
        selectedEnvironment: selectedEnvironmentForConfig
          ? {
              id: selectedEnvironmentForConfig.id,
              driver: selectedEnvironmentForConfig.driver,
              config: selectedEnvironmentForConfig.config,
              configRevisionAt:
                selectedEnvironmentForConfig.updatedAt instanceof Date
                  ? selectedEnvironmentForConfig.updatedAt.toISOString()
                  : (selectedEnvironmentForConfig.updatedAt ?? null),
            }
          : null,
        executionPolicy,
      },
      environmentEnv: selectedEnvironmentForConfig?.envVars ?? null,
      projectEnv: taskProjectContext?.env ?? null,
      routineEnv: routineEnvContext.env,
      secretManifest,
      runtimeSkills: runtimeSkillEntries,
      agentConfigRevision: latestAgentConfigRevision
        ? {
            id: latestAgentConfigRevision.id,
            changedKeys: latestAgentConfigRevision.changedKeys,
            configRevisionAt:
              latestAgentConfigRevision.createdAt.toISOString(),
          }
        : null,
    };
  const sessionConfigMetadata = await buildEffectiveRunSessionConfigMetadata(sessionConfigMetadataInput);
  const storedFingerprint = taskSession ? readConfigFingerprintFromSessionParams(taskSession.sessionParamsJson)?.fingerprint : undefined;
  const storedFingerprintDiffers = Boolean(taskSession) && storedFingerprint !== sessionConfigMetadata.fingerprint;
  const compatibleInputs: SessionMetadataInput[] = [];
  const importedManagedInstructions = Boolean(storedFingerprintDiffers && sessionConfigMetadataInput.managedInstructions?.contentHash);
  if (importedManagedInstructions) {
    compatibleInputs.push({ ...sessionConfigMetadataInput, retainManagedInstructionPaths: true });
  }
  if (managedAiRuntime && aiBinding && taskSession && storedFingerprintDiffers) {
    const revisions = requestedAiBinding?.mode === "router"
      ? await db.select().from(agentConfigRevisions).where(and(eq(agentConfigRevisions.companyId, agent.companyId), eq(agentConfigRevisions.agentId, agent.id))).orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id)).limit(21)
      : [];
    const candidates = aiConnectionSessionCompatibilityInputs({
      adapterType: agent.adapterType, effectiveAdapterConfig: runtimeConfig, configuredAdapterConfig, agentRuntimeConfig: agent.runtimeConfig,
      agentConfigRevision: sessionConfigMetadataInput.agentConfigRevision,
      issueOverrides: issueAssigneeOverrides, originalIssueOverrides: originalAiIssueOverrides,
      binding: aiBinding, router: requestedAiBinding?.mode === "router",
      storedIdentity: taskSession.sessionParamsJson?.paperclipAiCredentialIdentity,
      sessionIdentity: managedAiRuntime.sessionIdentity, credentialIdentity: managedAiRuntime.identity, revisions,
    });
    compatibleInputs.push(...candidates.flatMap(candidate => [
      { ...sessionConfigMetadataInput, ...candidate },
      ...(importedManagedInstructions ? [{ ...sessionConfigMetadataInput, ...candidate, retainManagedInstructionPaths: true }] : []),
    ]));
  }
  const legacyInputs = storedFingerprintDiffers
    ? [sessionConfigMetadataInput, ...compatibleInputs].map(candidate => ({ ...candidate, legacyComposition: true }))
    : [];
  const compatibleConfigMetadata: EffectiveRunSessionConfigMetadata[] = await Promise.all(
    [...compatibleInputs, ...legacyInputs].map(candidate => buildEffectiveRunSessionConfigMetadata(candidate)),
  );
  const configuredModel =
    readConfiguredModelFromAdapterConfig(runtimeConfig);
  if (willForceFreshForToolRefresh) {
    context.forceFreshSession = true;
  }
  const wakeSessionResetReason = describeSessionResetReason(context);
  const sessionConfigFreshness = resolveTaskSessionConfigFreshness({
    hasTaskSession: taskSession != null,
    configuredModel,
    taskSessionParams:
      taskSession?.sessionParamsJson ?? taskSessionDecodedParams,
    configMetadata: sessionConfigMetadata,
    compatibleConfigMetadata,
    wakeResetReason: wakeSessionResetReason,
    preserveLegacySessionWithoutConfigMetadata:
      acceptedPlanContinuationWake && !acceptedPlanWakeRoutingDecision && !agentIdentity,
  });
  const resetTaskSession =
    earlyResetTaskSession ||
    sessionConfigFreshness.reset ||
    (await runContentDeletedPromise) ||
    (await sessionContainsUndoneTurnPromise);
  const sessionResetReason =
    sessionConfigFreshness.reasons.join("; ") || null;
  const taskSessionForRun = resetTaskSession ? null : taskSession;
  const taskSessionCredentialCompatible = !managedAiRuntime || managedAiSessionIdentityCompatible(
    taskSession?.sessionParamsJson?.paperclipAiCredentialIdentity,
    managedAiRuntime.sessionIdentity,
    managedAiRuntime.identity,
  );
  const taskSessionId = readNonEmptyString(taskSessionDecodedParams?.sessionId);
  const taskResumeSessionId = taskSessionCredentialCompatible && taskSessionForRun?.lastRunId &&
    taskSessionForRun.lastRunId !== run.id && isNativeSessionId(taskSessionId) ? taskSessionId : null;
  const getFreshSessionHandoff = issueRef ? createNativeSessionHandoffLoader({
    db, companyId: agent.companyId, issueId: issueRef.id, agentId: agent.id, before: { runId: run.id },
    currentWake: agent.adapterType === "paperclip_runner" ? completePromptWake(context, wakeCommentId) : undefined,
    throughCommentId: readNonEmptyString(context.conversationReplayThroughCommentId) ?? (context.interactionKind ? null : wakeCommentId),
  }) : undefined;
  const previousSessionParams =
    explicitResumeSessionParams ??
    (isCanonicalSessionIdForAdapter(
      agent.adapterType,
      explicitResumeSessionDisplayId,
    )
      ? { sessionId: explicitResumeSessionDisplayId }
      : null) ??
    normalizeResumeParamsForAdapter(
      agent.adapterType,
      stripPaperclipSessionMetadataFromSessionParams(
        sessionCodec.deserialize(
          taskSessionForRun?.sessionParamsJson ?? null,
        ),
      ),
    );
  // Legacy plugins can consume the existing context field on a known-fresh
  // dispatch. Built-ins also load lazily if their resume attempt fails.
  if (agent.adapterType !== "paperclip_runner" && !previousSessionParams && getFreshSessionHandoff) {
    const handoff = await getFreshSessionHandoff();
    if (handoff) context.paperclipFreshSessionHandoffMarkdown = handoff;
  }
  return { sessionConfigMetadata, configuredModel, sessionConfigFreshness, resetTaskSession, sessionResetReason, taskSessionForRun,
    taskSessionCredentialCompatible, taskResumeSessionId, getFreshSessionHandoff, previousSessionParams };
}

export interface HeartbeatAdapterSessionInput {
  agent: typeof agents.$inferSelect;
  task: {
    context: Record<string, unknown>;
    taskKey: string | null;
    issueId: string | null;
    continuationSummary: TaskContext["continuationSummary"];
    executionContinuation: TaskContext["executionContinuation"];
  };
  session: {
    runtime: { sessionId: string | null };
    taskSession: TaskSession;
    sessionCodec: SessionCodec;
    explicitResumeSessionDisplayId: string | null;
    runtimeSessionParams: Record<string, unknown> | null;
    managedAiRuntime: ManagedAiRuntime | undefined;
    prepared: Awaited<ReturnType<typeof prepareHeartbeatSession>>;
  };
  workspace: Pick<PreparedWorkspace, "latestWorkspaceConfigMetadata" | "workspaceConfigFreshness" | "reusedExecutionWorkspace" | "resolvedWorkspaceReusePolicy" | "persistedExecutionWorkspace"> & {
    runtimeWorkspaceWarnings: string[];
    requestedShouldReuseExisting: boolean;
    workspaceReuseRequest: WorkspaceInput["reuse"]["workspaceReuseRequest"];
  };
  evaluateSessionCompaction: RunState["evaluateSessionCompaction"];
}

export function resolveEarlyHeartbeatCompactionSessionId(input: {
  adapterType: string;
  taskKey: string | null;
  resetTaskSession: boolean;
  runtimeSessionId: string | null;
  explicitResumeSessionDisplayId: string | null;
  taskSessionDisplayId: string | null | undefined;
  sessionCodec: Pick<SessionCodec, "getDisplayId">;
  previousSessionParams: Record<string, unknown> | null;
}): string | null {
  const runtimeFallback =
    input.taskKey || input.resetTaskSession
      ? null
      : isCanonicalSessionIdForAdapter(input.adapterType, input.runtimeSessionId)
        ? input.runtimeSessionId
        : null;
  const displayId = truncateDisplayId(
    input.explicitResumeSessionDisplayId ??
      input.taskSessionDisplayId ??
      (input.sessionCodec.getDisplayId
        ? input.sessionCodec.getDisplayId(input.previousSessionParams)
        : null) ??
      readNonEmptyString(input.previousSessionParams?.sessionId) ??
      runtimeFallback,
  );
  const previousDisplayId = requiresCanonicalSessionIds(input.adapterType)
    ? truncateDisplayId(
        readNonEmptyString(input.previousSessionParams?.sessionId) ??
          (isCanonicalSessionIdForAdapter(input.adapterType, displayId) ? displayId : null) ??
          runtimeFallback,
      )
    : displayId;
  return (
    previousDisplayId ??
    readNonEmptyString(input.previousSessionParams?.sessionId) ??
    runtimeFallback
  );
}

/** Resolves adapter identity after workspace preparation, retaining in-place context and delta updates. */
export async function resolveHeartbeatAdapterSession(input: HeartbeatAdapterSessionInput) {
  const { agent, evaluateSessionCompaction } = input;
  const { context, taskKey, issueId, continuationSummary, executionContinuation } = input.task;
  const { runtime, taskSession, sessionCodec, explicitResumeSessionDisplayId, runtimeSessionParams, managedAiRuntime, prepared } = input.session;
  const { sessionConfigMetadata, sessionConfigFreshness, resetTaskSession, taskSessionForRun, taskSessionCredentialCompatible, previousSessionParams } = prepared;
  const { latestWorkspaceConfigMetadata, workspaceConfigFreshness, reusedExecutionWorkspace, resolvedWorkspaceReusePolicy, persistedExecutionWorkspace, runtimeWorkspaceWarnings, requestedShouldReuseExisting, workspaceReuseRequest } = input.workspace;
  const runtimeSessionFallback =
    taskKey || resetTaskSession
      ? null
      : isCanonicalSessionIdForAdapter(agent.adapterType, runtime.sessionId)
        ? runtime.sessionId
        : null;
  const runtimeSessionDisplayId = truncateDisplayId(
    explicitResumeSessionDisplayId ??
      taskSessionForRun?.sessionDisplayId ??
      (sessionCodec.getDisplayId
        ? sessionCodec.getDisplayId(runtimeSessionParams)
        : null) ??
      readNonEmptyString(runtimeSessionParams?.sessionId) ??
      runtimeSessionFallback,
  );
  let previousSessionDisplayId = requiresCanonicalSessionIds(
    agent.adapterType,
  )
    ? truncateDisplayId(
        readNonEmptyString(previousSessionParams?.sessionId) ??
          (isCanonicalSessionIdForAdapter(
            agent.adapterType,
            runtimeSessionDisplayId,
          )
            ? runtimeSessionDisplayId
            : null) ??
          runtimeSessionFallback,
      )
    : runtimeSessionDisplayId;
  let runtimeSessionIdForAdapter =
    readNonEmptyString(runtimeSessionParams?.sessionId) ??
    runtimeSessionFallback;
  let runtimeSessionParamsForAdapter = normalizeSessionParams(
    stripPaperclipSessionMetadataFromSessionParams(runtimeSessionParams),
  );

  const sessionCompaction = await evaluateSessionCompaction({
    agent,
    sessionId: previousSessionDisplayId ?? runtimeSessionIdForAdapter,
    issueId,
    continuationSummaryBody: continuationSummary?.body ?? null,
  });
  if (sessionCompaction.rotate) {
    context.paperclipSessionHandoffMarkdown =
      sessionCompaction.handoffMarkdown;
    context.paperclipSessionRotationReason = sessionCompaction.reason;
    context.paperclipPreviousSessionId =
      previousSessionDisplayId ?? runtimeSessionIdForAdapter;
    runtimeSessionIdForAdapter = null;
    runtimeSessionParamsForAdapter = null;
    previousSessionDisplayId = null;
    if (sessionCompaction.reason) {
      runtimeWorkspaceWarnings.push(
        `Starting a fresh session because ${sessionCompaction.reason}.`,
      );
    }
  } else {
    delete context.paperclipSessionHandoffMarkdown;
    delete context.paperclipSessionRotationReason;
    delete context.paperclipPreviousSessionId;
  }

  if (managedAiRuntime) {
    sessionConfigMetadata.aiCredentialIdentity = managedAiRuntime.sessionIdentity;
    if (!taskSessionCredentialCompatible) {
      runtimeSessionIdForAdapter = null;
      runtimeSessionParamsForAdapter = null;
      previousSessionDisplayId = null;
      delete executionContinuation?.resumeDelta;
    }
  }
  const runtimeForAdapter = {
    sessionId: runtimeSessionIdForAdapter,
    sessionParams: runtimeSessionParamsForAdapter,
    sessionDisplayId: previousSessionDisplayId,
    taskKey,
  };
  // A delta is safe only when the selected provider session is exactly the
  // task session whose last dispatch supplied the baseline history.
  if (
    executionContinuation?.resumeDelta &&
    (!taskSessionForRun ||
      !taskSession?.sessionDisplayId ||
      runtimeForAdapter.sessionDisplayId !== taskSession.sessionDisplayId ||
      resetTaskSession ||
      context.forceFreshSession === true)
  ) {
    delete executionContinuation.resumeDelta;
  }
  const configFreshnessResultMetadata = {
    version: sessionConfigMetadata.version,
    session: {
      fingerprintVersion: sessionConfigMetadata.version,
      categories: sessionConfigMetadata.categories,
      reset: resetTaskSession,
      resetReasons: sessionConfigFreshness.reasons,
      changedCategories: sessionConfigFreshness.changedCategories,
      taskSessionAvailable: taskSession != null,
      taskSessionReused: taskSessionForRun != null,
      storedFingerprintPresent: Boolean(
        sessionConfigFreshness.storedFingerprint,
      ),
      nextFingerprint: sessionConfigFreshness.nextFingerprint,
    },
    workspace: {
      fingerprintVersion: latestWorkspaceConfigMetadata.version,
      categories: latestWorkspaceConfigMetadata.categories,
      action: workspaceConfigFreshness.action,
      changedCategories: workspaceConfigFreshness.changedCategories,
      reasons: workspaceConfigFreshness.reasons,
      reuseRequested: requestedShouldReuseExisting,
      workspaceReused: Boolean(reusedExecutionWorkspace),
      configSnapshotRefreshed:
        resolvedWorkspaceReusePolicy.shouldRefreshWorkspaceConfigSnapshot,
      storedFingerprintPresent:
        workspaceConfigFreshness.storedFingerprintPresent,
      storedFingerprint: workspaceConfigFreshness.storedFingerprint,
      inferredFingerprint: workspaceConfigFreshness.inferredFingerprint,
      nextFingerprint: workspaceConfigFreshness.nextFingerprint,
      previousWorkspaceId:
        workspaceReuseRequest.requestedExecutionWorkspaceId,
      activeWorkspaceId: persistedExecutionWorkspace?.id ?? null,
    },
  };

  return { previousSessionDisplayId, runtimeSessionParamsForAdapter, runtimeForAdapter, configFreshnessResultMetadata, sessionCompaction };
}
