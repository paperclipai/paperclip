import { types as utilTypes } from "node:util";
import { and, eq, exists, inArray, or, sql } from "drizzle-orm";
import {
  agents,
  environmentLeases,
  heartbeatRuns,
  pluginCompanySettings,
  plugins,
  projects,
  projectWorkspaces,
  type Db,
} from "@paperclipai/db";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "../cache-invalidation-bus.js";
import { parseObject } from "../../adapters/utils.js";
import { retryIdempotentDatabaseOperation } from "../../database-retry.js";
import {
  isConversation,
  prepareConversationTurn,
} from "../agent-conversations.js";
import { agentInstructionsService } from "../agent-instructions.js";
import {
  authorizationService,
  authorizationServiceWithRetainedRows,
  issueReadPrivacySelection,
  type AuthorizationActor,
} from "../authorization.js";
import {
  clearSeededActorAuthorizationContext,
  seedActorAuthorizationContext,
} from "../authorization-read-scope.js";
import { getConversationConfirmationContext } from "../conversation-confirmation-context.js";
import { buildExecutionContinuation } from "../execution-continuation.js";
import type { executionWorkspaceService } from "../execution-workspaces.js";
import { getIssueContinuationSummaryDocument } from "../issue-continuation-summary.js";
import { queuedCommentIdsFromRunContext } from "../issue-queued-comment-queue.js";
import type { instanceSettingsService } from "../instance-settings.js";
import { resolveProviderApiPlacement } from "../native-runtime/provider-api-placement.js";
import { listProjectWorkspaceProviders } from "../project-workspace-provider.js";
import { initializeRunIdentity } from "../run-identity.js";
import { createRunSecretRedactionRegistry } from "../run-secret-redaction.js";
import { getTaskPlanContext } from "../task-plan-context.js";
import { workspacePreferenceService } from "../workspace-preferences.js";
import {
  acquirePrewarmedIndependentWorkspaceSourceLock,
  type PrewarmedWorkspaceSourceLock,
} from "../workspace-source-lock.js";
import {
  deriveCommentId,
  isResolvedInteractionContinuationWakeContext,
} from "../../modules/run-dispatch/index.js";
import {
  adoptInProgressIssueCheckoutFast,
  type ConversationIdentityRow,
  type InitialRunAttemptPrefetchedWave1,
} from "./claimed-run-prefetch.js";
import { heartbeatExternalProvider } from "./external-provider.js";
import type { createHeartbeatPreparationTiming } from "./preparation-timing.js";
import type {
  createHeartbeatRunPreparation,
  readHeartbeatWakeComments,
} from "./run-preparation.js";

export {
  buildWarmEnvironmentSelectionPreload,
  buildWarmSessionPreload,
  buildWarmTaskContextPreload,
  createDeferredPreWorkspaceWriteBuffer,
  resolveEarlySshAuthWithWave1,
  resolvePreloadedEffectiveProjectWorkspacePolicy,
} from "./warm-attempt-preload-builders.js";

type RunPreparation = ReturnType<typeof createHeartbeatRunPreparation>;
type IssueContextRow = NonNullable<
  Awaited<ReturnType<RunPreparation["getIssueExecutionContext"]>>
>;
type WakeComments = Awaited<ReturnType<typeof readHeartbeatWakeComments>>;
type ExecutionWorkspacesSvc = ReturnType<typeof executionWorkspaceService>;
type InstanceSettingsSvc = ReturnType<typeof instanceSettingsService>;

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

type ProjectWorkspaceProvidersList = Awaited<ReturnType<typeof listProjectWorkspaceProviders>>;

interface DbWorkspaceProvidersCacheState {
  generation: number;
  byCompanyId: Map<string, ProjectWorkspaceProvidersList>;
}

const cachedWorkspaceProvidersByDb = new WeakMap<object, DbWorkspaceProvidersCacheState>();
const workspaceProvidersHookedDbs = new WeakSet<object>();
const WORKSPACE_PROVIDERS_WATCHED_TABLES: ReadonlySet<unknown> = new Set([
  plugins,
  pluginCompanySettings,
]);
let workspaceProvidersCacheGeneration = 0;

cacheInvalidationBus.subscribe(
  "plugins",
  () => {
    workspaceProvidersCacheGeneration += 1;
  },
  { includeLocal: true },
);

function getOrInstallWorkspaceProvidersCacheState(
  db: Db,
): DbWorkspaceProvidersCacheState | null {
  const canCache =
    Boolean(db) &&
    typeof db === "object" &&
    !utilTypes.isProxy(db) &&
    typeof (db as { select?: unknown }).select === "function" &&
    typeof (db as { transaction?: unknown }).transaction === "function";
  if (!canCache) return null;
  let state = cachedWorkspaceProvidersByDb.get(db);
  if (!state) {
    state = { generation: workspaceProvidersCacheGeneration, byCompanyId: new Map() };
    cachedWorkspaceProvidersByDb.set(db, state);
    const stateRef = state;
    installDrizzleTableSettlementHooks(db, {
      hookedDbs: workspaceProvidersHookedDbs,
      watchedTables: WORKSPACE_PROVIDERS_WATCHED_TABLES,
      shouldIgnoreMutation: () => false,
      onSettled: ({ companyId: settledCompanyId, reason }) => {
        workspaceProvidersCacheGeneration += 1;
        stateRef.byCompanyId.clear();
        stateRef.generation = workspaceProvidersCacheGeneration;
        publishCacheInvalidation({
          scope: "plugins",
          ...(settledCompanyId ? { companyId: settledCompanyId } : {}),
          ...(reason ? { reason } : {}),
        });
      },
    });
  } else if (state.generation !== workspaceProvidersCacheGeneration) {
    state.byCompanyId.clear();
    state.generation = workspaceProvidersCacheGeneration;
  }
  return state;
}

export function ensureWorkspaceProvidersCacheHooks(db: Db): void {
  getOrInstallWorkspaceProvidersCacheState(db);
}

export async function loadCachedProjectWorkspaceProviders(
  db: Db,
  companyId: string,
): Promise<ProjectWorkspaceProvidersList> {
  const state = getOrInstallWorkspaceProvidersCacheState(db);
  if (!state) {
    return listProjectWorkspaceProviders(db, companyId);
  }
  const hit = state.byCompanyId.get(companyId);
  if (hit) return hit;
  const loadedGeneration = workspaceProvidersCacheGeneration;
  const loaded = await listProjectWorkspaceProviders(db, companyId);
  if (workspaceProvidersCacheGeneration === loadedGeneration) {
    state.byCompanyId.set(companyId, loaded);
  }
  return loaded;
}

export type WarmAttemptProjectContextRow = {
  id: string;
  executionWorkspacePolicy: typeof projects.$inferSelect["executionWorkspacePolicy"];
  hasWorkspace: boolean;
  hasGitSource: boolean;
  env: typeof projects.$inferSelect["env"];
  updatedAt: Date;
};

export interface WarmAttemptWave2Result<THolderResult = unknown> {
  preparedConversation: Awaited<ReturnType<typeof prepareConversationTurn>>;
  prewarmedWorkspaceSourceLock: PrewarmedWorkspaceSourceLock | null;
  adoptedCheckout: boolean;
  adoptedIssue: Awaited<ReturnType<typeof adoptInProgressIssueCheckoutFast>>;
  identityResult: Awaited<ReturnType<typeof initializeRunIdentity>> | null;
  identityMessageIds: string[];
  boundWorkspace: Awaited<ReturnType<ExecutionWorkspacesSvc["getStoredById"]>>;
  hasBoundWorkspace: boolean;
  projectContextLoaded: boolean;
  projectContextValue: WarmAttemptProjectContextRow | null;
  workspaceProjectContextValue?: WarmAttemptProjectContextRow | null;
  projectWorkspaceProviders?: Awaited<ReturnType<typeof listProjectWorkspaceProviders>>;
  resolvedInstanceSettings: Awaited<ReturnType<InstanceSettingsSvc["get"]>>;
  taskSessionContentDeleted: boolean;
  sessionContainsUndoneTurn: boolean;
  managedInstructionsPromise: ReturnType<
    ReturnType<typeof agentInstructionsService>["getManagedEntryFingerprint"]
  >;
  redactionValuesPromise: Promise<string[]>;
  conversationConfirmationsPromise?: ReturnType<typeof getConversationConfirmationContext>;
  conversationOwnerPreferencePromise?: ReturnType<
    ReturnType<typeof workspacePreferenceService>["get"]
  >;
  continuationSummaryPromise?: ReturnType<typeof getIssueContinuationSummaryDocument>;
  taskPlanPromise?: ReturnType<typeof getTaskPlanContext>;
  executionContinuationPromise?: ReturnType<typeof buildExecutionContinuation>;
  readDecisions?: {
    issueId: string;
    projectIds: readonly string[];
    onBehalfOfUserId: string | null | undefined;
    promise: Promise<Awaited<ReturnType<ReturnType<typeof authorizationService>["decideReads"]>>>;
  };
  executionWorkspaceHolder?: {
    workspaceId: string;
    promise: Promise<THolderResult>;
  };
  preloadedPluginLeaseRows?: import("../environment-runtime.js").PreloadedPluginTaskLeaseCandidates;
}

/**
 * Executes Wave 2 of warm run preparation in a single concurrent DB wave:
 * conversation turn activation / atomic checkout adoption, single-CTE run
 * identity initialization, prewarmed independent workspace advisory lock,
 * bound workspace + project context reads, task-context side promises, and
 * retained-row authorization pre-decisions.
 */
export async function executeWarmAttemptWave2<
  TRuntimeState extends { sessionId: string | null },
  TTaskSession extends { lastRunId: string | null } | null,
  TCandidateEnvironment extends { driver?: string | null } | null,
  THolderResult = unknown,
>(params: {
  db: Db;
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
  initialRunContext: Record<string, unknown>;
  wave1: InitialRunAttemptPrefetchedWave1<
    IssueContextRow,
    TRuntimeState,
    NonNullable<TTaskSession>,
    NonNullable<TCandidateEnvironment>,
    WakeComments
  >;
  skipNonConversationPrepare: boolean;
  nativeRestartRecovery: boolean;
  nativeLeaseOwner: boolean;
  wave1InstanceSettingsPromise: ReturnType<InstanceSettingsSvc["get"]> | null;
  instanceSettings: InstanceSettingsSvc;
  executionWorkspacesSvc: ExecutionWorkspacesSvc;
  resolveResponsibleUserIdForRun: RunPreparation["resolveResponsibleUserIdForRun"];
  shouldAutoCheckoutIssueForWake: (input: {
    contextSnapshot: Record<string, unknown>;
    issueStatus: string;
    issueAssigneeAgentId: string | null;
    issueExecutionState?: unknown;
    isDependencyReady: boolean;
    agentId: string;
  }) => boolean;
  findExecutionWorkspaceHolder: (input: {
    companyId: string;
    executionWorkspaceId: string;
    excludeRunId: string;
  }) => Promise<THolderResult>;
  timePreparation: ReturnType<typeof createHeartbeatPreparationTiming>;
}): Promise<WarmAttemptWave2Result<THolderResult>> {
  const {
    db,
    run,
    agent,
    initialRunContext,
    wave1,
    skipNonConversationPrepare,
    nativeRestartRecovery,
    nativeLeaseOwner,
    wave1InstanceSettingsPromise,
    instanceSettings,
    executionWorkspacesSvc,
    resolveResponsibleUserIdForRun,
    shouldAutoCheckoutIssueForWake,
    findExecutionWorkspaceHolder,
    timePreparation,
  } = params;

  const w1Issue = wave1.issueContext;
  const w1IssueId = wave1.hintedIssueId;
  const canAutoCheckout = Boolean(
    w1IssueId &&
      w1Issue &&
      shouldAutoCheckoutIssueForWake({
        contextSnapshot: initialRunContext,
        issueStatus: w1Issue.status,
        issueAssigneeAgentId: w1Issue.assigneeAgentId,
        issueExecutionState: w1Issue.executionState,
        isDependencyReady: !wave1.sidecar.hasDependencyCandidates,
        agentId: agent.id,
      }),
  );
  const canFastAdoptCheckout = Boolean(
    canAutoCheckout &&
      wave1.sidecar.agentOrgAssignable &&
      !wave1.sidecar.hasCompanyPauseHolds &&
      !wave1.sidecar.hasDependencyCandidates &&
      typeof initialRunContext.workspaceReconstructionActionId !== "string",
  );
  const earlyAcceptedPlanWake =
    w1Issue && !isConversation(w1Issue)
      ? readNonEmptyString(initialRunContext.workspaceRefreshReason) ===
          "accepted_plan_confirmation" ||
        (w1Issue.workMode === "planning" &&
          readNonEmptyString(initialRunContext.interactionKind) === "request_confirmation" &&
          readNonEmptyString(initialRunContext.interactionStatus) === "accepted")
      : false;
  const earlyCanFastIdentity = Boolean(
    !earlyAcceptedPlanWake && w1Issue?.originKind !== "routine_execution",
  );
  const earlyResponsibleUserId = earlyCanFastIdentity
    ? await timePreparation("responsible_user", () =>
        resolveResponsibleUserIdForRun({
          run,
          contextSnapshot: initialRunContext,
          issueContext: w1Issue,
          routineEnvContext: null,
          preloadedWakeupRequest: wave1.sidecar.wakeupRequest,
          preloadedWakeComments: wave1.wakeComments,
        }),
      )
    : null;
  const earlyWakeCommentId = deriveCommentId(initialRunContext, null);
  const identityMessageIds = computeRunIdentityMessageIds(
    run,
    initialRunContext,
    earlyWakeCommentId,
    false,
  );

  const earlyProviderApiPlacement = resolveProviderApiPlacement({ run, agent });
  const earlyExternalProvider =
    heartbeatExternalProvider({ run, agent }) ?? earlyProviderApiPlacement?.provider;
  const earlyIsDotRun =
    agent.adapterType === "paperclip_runner" &&
    ["dot", "muse", "grok_bot"].includes(String(parseObject(agent.adapterConfig).provider ?? ""));
  const earlyWorkspaceId = w1Issue?.executionWorkspaceId ?? null;
  const earlyProjectId = w1Issue
    ? w1Issue.projectId
    : readNonEmptyString(initialRunContext.projectId);
  const earlyEffectiveWorkspaceProjectId =
    !earlyExternalProvider ? wave1.sidecar.effectiveWorkspaceProjectId : null;

  if (wave1.sidecar.runtimeContentDeleted && wave1.runtimeState.sessionId) {
    wave1.runtimeState.sessionId = null;
  }
  const taskSessionContentDeleted = wave1.sidecar.taskSessionContentDeleted;
  const sessionContainsUndoneTurn = wave1.sidecar.taskSessionContainsUndoneTurn;

  const redactionValuesPromise = w1IssueId
    ? createRunSecretRedactionRegistry(db).redactionValuesForIssue(agent.companyId, w1IssueId)
    : Promise.resolve<string[]>([]);
  redactionValuesPromise.catch(() => {});

  let conversationConfirmationsPromise:
    | ReturnType<typeof getConversationConfirmationContext>
    | undefined;
  let conversationOwnerPreferencePromise:
    | ReturnType<ReturnType<typeof workspacePreferenceService>["get"]>
    | undefined;
  let continuationSummaryPromise:
    | ReturnType<typeof getIssueContinuationSummaryDocument>
    | undefined;
  let taskPlanPromise: ReturnType<typeof getTaskPlanContext> | undefined;
  let executionContinuationPromise: ReturnType<typeof buildExecutionContinuation> | undefined;

  if (w1IssueId && w1Issue && isConversation(w1Issue)) {
    conversationConfirmationsPromise = getConversationConfirmationContext({
      db,
      companyId: agent.companyId,
      issueId: w1IssueId,
      agentId: agent.id,
    });
    conversationConfirmationsPromise.catch(() => {});
    if (w1Issue.conversationUserId && !nativeRestartRecovery && !nativeLeaseOwner) {
      conversationOwnerPreferencePromise = workspacePreferenceService(db).get(
        w1Issue.conversationUserId,
      );
      conversationOwnerPreferencePromise.catch(() => {});
    }
  } else if (w1IssueId && w1Issue) {
    continuationSummaryPromise = getIssueContinuationSummaryDocument(db, w1IssueId);
    continuationSummaryPromise.catch(() => {});
    const acceptedPlanRev = readNonEmptyString(
      parseObject(parseObject(initialRunContext.planReviewInteraction).acceptedTargetRevision)
        .revisionId,
    );
    if (!acceptedPlanRev) {
      taskPlanPromise = getTaskPlanContext({
        db,
        companyId: agent.companyId,
        issueId: w1IssueId,
        exposeLowTrustRaw: false,
      });
      taskPlanPromise.catch(() => {});
    }
    if (w1Issue.assigneeAgentId === agent.id && w1Issue.workMode !== "skill_test") {
      executionContinuationPromise = buildExecutionContinuation({
        db,
        companyId: agent.companyId,
        issueId: w1IssueId,
        agentId: agent.id,
        runId: run.id,
        currentRunRetryTarget: run.retryOfRunId,
        hasChildIssues: w1Issue.hasChildIssues,
        context: { ...initialRunContext },
        previousContextRunId: wave1.taskSession?.lastRunId,
        summary: null,
        exposeLowTrustRaw: false,
      });
      executionContinuationPromise.catch(() => {});
    }
  }

  const managedInstructionsPromise =
    agentInstructionsService(db).getManagedEntryFingerprint(agent);
  managedInstructionsPromise.catch(() => {});

  let readDecisions: WarmAttemptWave2Result<THolderResult>["readDecisions"];
  let executionWorkspaceHolder: WarmAttemptWave2Result<THolderResult>["executionWorkspaceHolder"];

  if (w1IssueId && w1Issue && !earlyIsDotRun && !earlyProviderApiPlacement) {
    const earlyOnBehalfOfUserId =
      earlyResponsibleUserId === "local-board" ? null : earlyResponsibleUserId;
    const verifiedRespMembership =
      earlyOnBehalfOfUserId &&
      wave1.sidecar.verifiedResponsibleUserMembership?.userId === earlyOnBehalfOfUserId
        ? [
            {
              companyId: agent.companyId,
              membershipRole: wave1.sidecar.verifiedResponsibleUserMembership.membershipRole,
              status: "active",
            },
          ]
        : undefined;
    const earlyActor: AuthorizationActor = {
      type: "agent",
      source: "agent_jwt",
      companyId: agent.companyId,
      agentId: agent.id,
      runId: run.id,
      onBehalfOfUserId: earlyOnBehalfOfUserId,
      ...(verifiedRespMembership ? { onBehalfOfMemberships: verifiedRespMembership } : {}),
    };
    const earlyProjectIds = [
      ...new Set(
        [earlyProjectId, earlyEffectiveWorkspaceProjectId].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    ];
    let decidePromise: Promise<
      Awaited<ReturnType<ReturnType<typeof authorizationService>["decideReads"]>>
    >;
    if (earlyProjectIds.length === 0) {
      const privacySelection = issueReadPrivacySelection(earlyActor);
      const directImplicitAgentOwner = w1Issue.assigneeAgentId === agent.id;
      const directImplicitUserOwner =
        !earlyOnBehalfOfUserId ||
        (Boolean(verifiedRespMembership) &&
          (w1Issue.responsibleUserId === earlyOnBehalfOfUserId ||
            w1Issue.createdByUserId === earlyOnBehalfOfUserId ||
            w1Issue.assigneeUserId === earlyOnBehalfOfUserId));
      const directImplicitReadable =
        w1Issue.channelId === null &&
        !earlyActor.authorizingUserId &&
        directImplicitAgentOwner &&
        directImplicitUserOwner;
      decidePromise = (async () => {
        const retainedSvc = authorizationServiceWithRetainedRows(db, {
          agent: {
            id: agent.id,
            companyId: agent.companyId,
            role: agent.role,
            status: agent.status,
            reportsTo: agent.reportsTo ?? null,
            permissions: agent.permissions ?? null,
          },
          run: {
            id: run.id,
            companyId: run.companyId,
            agentId: run.agentId,
            contextSnapshot: initialRunContext,
          },
          issue: {
            id: w1Issue.id,
            companyId: agent.companyId,
            projectId: w1Issue.projectId,
            parentId: w1Issue.parentId,
            assigneeAgentId: w1Issue.assigneeAgentId,
            assigneeUserId: w1Issue.assigneeUserId ?? null,
            createdByAgentId: w1Issue.createdByAgentId ?? null,
            conversationAgentId: w1Issue.conversationAgentId,
            conversationUserId: w1Issue.conversationUserId,
            checkoutRunId: w1Issue.checkoutRunId,
            executionRunId: w1Issue.executionRunId,
            status: w1Issue.status,
            executionPolicy: w1Issue.executionPolicy,
            sourceTrust: w1Issue.sourceTrust,
            originKind: w1Issue.originKind,
            originId: w1Issue.originId,
            visibility: w1Issue.visibility,
            privacyRootIssueId: w1Issue.privacyRootIssueId ?? null,
            responsibleUserId: w1Issue.responsibleUserId,
            createdByUserId: w1Issue.createdByUserId,
          },
          ...(privacySelection && directImplicitReadable
            ? {
                issuePrivacy: {
                  selection: privacySelection,
                  readable: true,
                },
              }
            : {}),
          ...(earlyOnBehalfOfUserId && verifiedRespMembership
            ? {
                user: { id: earlyOnBehalfOfUserId, exists: true },
                responsibleUserMembership: {
                  companyId: agent.companyId,
                  userId: earlyOnBehalfOfUserId,
                  membership: verifiedRespMembership[0]!,
                },
              }
            : {}),
        });
        const decision = await retainedSvc.decide({
          actor: earlyActor,
          action: "issue:read",
          resource: { type: "issue", companyId: agent.companyId, issueId: w1IssueId },
        });
        return [decision];
      })();
    } else {
      seedActorAuthorizationContext(earlyActor, {
        db,
        agent: {
          id: agent.id,
          companyId: agent.companyId,
          role: agent.role,
          status: agent.status,
          reportsTo: agent.reportsTo ?? null,
          permissions: agent.permissions ?? null,
        },
        runPolicy: {
          runId: run.id,
          companyId: run.companyId,
          agentId: agent.id,
          executionPolicy: initialRunContext.executionPolicy,
        },
      });
      decidePromise = authorizationService(db)
        .decideReads(earlyActor, [
          { type: "issue", companyId: agent.companyId, issueId: w1IssueId },
          ...earlyProjectIds.map((projectId) => ({
            type: "project" as const,
            companyId: agent.companyId,
            projectId,
          })),
        ])
        .finally(() => {
          clearSeededActorAuthorizationContext(earlyActor);
        });
    }
    decidePromise.catch(() => {});
    readDecisions = {
      issueId: w1IssueId,
      projectIds: earlyProjectIds,
      onBehalfOfUserId: earlyOnBehalfOfUserId,
      promise: decidePromise,
    };
    if (
      earlyWorkspaceId &&
      wave1.candidateEnvironment?.driver !== "local" &&
      wave1.candidateEnvironment?.driver !== "ssh"
    ) {
      const holderPromise = findExecutionWorkspaceHolder({
        companyId: agent.companyId,
        executionWorkspaceId: earlyWorkspaceId,
        excludeRunId: run.id,
      });
      holderPromise.catch(() => {});
      executionWorkspaceHolder = {
        workspaceId: earlyWorkspaceId,
        promise: holderPromise,
      };
    }
  }

  const prewarmedLockPromise =
    wave1.sidecar.hasCleanActiveIssueWorkspace &&
    !earlyIsDotRun &&
    !earlyProviderApiPlacement &&
    Boolean(w1IssueId)
      ? acquirePrewarmedIndependentWorkspaceSourceLock(db, {
          companyId: agent.companyId,
          issueId: w1IssueId!,
          workspaceMetadataId: earlyWorkspaceId,
        })
      : Promise.resolve(null);
  prewarmedLockPromise.catch(() => {});

  const queryWave2ProjectContext = (projectId: string) =>
    timePreparation("project_context", () =>
      retryIdempotentDatabaseOperation(() =>
        db
          .select({
            id: projects.id,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
            hasWorkspace: exists(
              db
                .select({ id: projectWorkspaces.id })
                .from(projectWorkspaces)
                .where(
                  and(
                    eq(projectWorkspaces.projectId, projects.id),
                    eq(projectWorkspaces.companyId, agent.companyId),
                    sql`(nullif(btrim(${projectWorkspaces.cwd}), '') is not null
                      or nullif(btrim(${projectWorkspaces.repoUrl}), '') is not null)`,
                  ),
                ),
            ).mapWith(Boolean),
            hasGitSource: exists(
              db
                .select({ id: projectWorkspaces.id })
                .from(projectWorkspaces)
                .where(
                  and(
                    eq(projectWorkspaces.projectId, projects.id),
                    eq(projectWorkspaces.companyId, agent.companyId),
                    sql`nullif(btrim(${projectWorkspaces.repoUrl}), '') is not null`,
                  ),
                ),
            ).mapWith(Boolean),
            env: projects.env,
            updatedAt: projects.updatedAt,
          })
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.companyId, agent.companyId)))
          .then((rows) => rows[0] ?? null),
      ),
    );

  const [
    convRes,
    taskCheckoutRes,
    identityRes,
    lockRes,
    boundWorkspaceRes,
    projectContextRes,
    workspaceProjectContextRes,
    providersRes,
    settingsRes,
    pluginLeasesRes,
  ] = await Promise.allSettled([
    skipNonConversationPrepare
      ? Promise.resolve({
          context: { ...(run.contextSnapshot ?? {}) },
          reset: false,
          conversation: false,
          adoptedCheckout: false,
        })
      : timePreparation("conversation", () =>
          prepareConversationTurn(
            db,
            run,
            canFastAdoptCheckout ? { adoptCheckoutForAgentId: agent.id } : undefined,
          ),
        ),
    skipNonConversationPrepare &&
    canFastAdoptCheckout &&
    w1IssueId &&
    w1Issue?.status === "in_progress"
      ? timePreparation("issue_checkout", () =>
          adoptInProgressIssueCheckoutFast(db, {
            companyId: agent.companyId,
            issueId: w1IssueId,
            agentId: agent.id,
            runId: run.id,
          }),
        )
      : Promise.resolve(null),
    earlyCanFastIdentity
      ? timePreparation("run_identity", () =>
          initializeRunIdentity(db, {
            companyId: agent.companyId,
            runId: run.id,
            responsibleUserId: earlyResponsibleUserId,
            interactionId: readNonEmptyString(initialRunContext.interactionId),
            issueId: w1IssueId,
            messageIds: identityMessageIds,
            parentContextId:
              run.retryOfRunId || initialRunContext.retryOfRunId
                ? null
                : (readNonEmptyString(initialRunContext.originIdentityContextId) ??
                  (run.triggerDetail === "manual" || initialRunContext.parentRunId
                    ? null
                    : (w1Issue?.continuationIdentityContextId ??
                      w1Issue?.originIdentityContextId))),
            parentRunId:
              run.retryOfRunId ??
              readNonEmptyString(initialRunContext.retryOfRunId) ??
              readNonEmptyString(initialRunContext.parentRunId),
            cause:
              readNonEmptyString(initialRunContext.executionIdentityCause) ??
              readNonEmptyString(initialRunContext.wakeReason) ??
              "dispatch",
          }),
        )
      : Promise.resolve(null),
    prewarmedLockPromise,
    !earlyExternalProvider && earlyWorkspaceId
      ? timePreparation("workspace_context", () =>
          retryIdempotentDatabaseOperation(() =>
            executionWorkspacesSvc.getStoredById(agent.companyId, earlyWorkspaceId),
          ),
        )
      : Promise.resolve(null),
    earlyProjectId ? queryWave2ProjectContext(earlyProjectId) : Promise.resolve(null),
    earlyEffectiveWorkspaceProjectId && earlyEffectiveWorkspaceProjectId !== earlyProjectId
      ? queryWave2ProjectContext(earlyEffectiveWorkspaceProjectId)
      : Promise.resolve(null),
    !earlyExternalProvider &&
    (earlyProjectId || earlyEffectiveWorkspaceProjectId || earlyWorkspaceId || w1Issue?.projectWorkspaceId)
      ? retryIdempotentDatabaseOperation(() =>
          loadCachedProjectWorkspaceProviders(db, agent.companyId),
        )
      : Promise.resolve(undefined),
    wave1InstanceSettingsPromise ?? instanceSettings.get(),
    (() => {
      const candidatePluginEnv =
        !earlyExternalProvider &&
        !earlyIsDotRun &&
        !nativeRestartRecovery &&
        !nativeLeaseOwner &&
        agent.adapterType === "paperclip_runner" &&
        Boolean(w1IssueId) &&
        wave1.candidateEnvironment &&
        (wave1.candidateEnvironment as { driver?: unknown }).driver === "plugin" &&
        (wave1.candidateEnvironment as { status?: unknown }).status === "active" &&
        typeof (wave1.candidateEnvironment as { id?: unknown }).id === "string"
          ? (wave1.candidateEnvironment as { id: string; config?: unknown })
          : null;
      const candidateDriverKey = candidatePluginEnv
        ? readNonEmptyString(parseObject(candidatePluginEnv.config).driverKey)
        : null;
      if (!candidatePluginEnv || !candidateDriverKey || !w1IssueId) {
        return Promise.resolve(null);
      }
      return retryIdempotentDatabaseOperation(() =>
        db
          .select()
          .from(environmentLeases)
          .where(
            and(
              eq(environmentLeases.companyId, agent.companyId),
              eq(environmentLeases.environmentId, candidatePluginEnv.id),
              or(
                and(
                  eq(environmentLeases.heartbeatRunId, run.id),
                  eq(environmentLeases.status, "active"),
                ),
                and(
                  inArray(environmentLeases.status, ["retained", "pending_cleanup"]),
                  eq(environmentLeases.issueId, w1IssueId),
                  sql`${environmentLeases.metadata}->>'agentId' = ${agent.id}`,
                  sql`${environmentLeases.metadata}->>'driverKey' = ${candidateDriverKey}`,
                  sql`${environmentLeases.metadata}->'portableTaskSuccessor' is null`,
                ),
              ),
            ),
          )
          .then((rows) => ({
            environmentId: candidatePluginEnv.id,
            issueId: w1IssueId,
            agentId: agent.id,
            driverKey: candidateDriverKey,
            heartbeatRunId: run.id,
            rows,
          })),
      );
    })(),
  ]);

  const prewarmedWorkspaceSourceLock =
    lockRes.status === "fulfilled" && lockRes.value ? lockRes.value : null;

  const rejected = [
    convRes,
    taskCheckoutRes,
    identityRes,
    lockRes,
    boundWorkspaceRes,
    projectContextRes,
    workspaceProjectContextRes,
    providersRes,
    settingsRes,
  ].find((res) => res.status === "rejected");
  if (rejected && rejected.status === "rejected") {
    await prewarmedWorkspaceSourceLock?.release().catch(() => {});
    throw rejected.reason;
  }

  if (
    convRes.status !== "fulfilled" ||
    taskCheckoutRes.status !== "fulfilled" ||
    identityRes.status !== "fulfilled" ||
    boundWorkspaceRes.status !== "fulfilled" ||
    projectContextRes.status !== "fulfilled" ||
    workspaceProjectContextRes.status !== "fulfilled" ||
    providersRes.status !== "fulfilled" ||
    settingsRes.status !== "fulfilled"
  ) {
    await prewarmedWorkspaceSourceLock?.release().catch(() => {});
    throw new Error("Unexpected unsettled Wave 2 preload result");
  }

  const activeReusableBoundWorkspace =
    !earlyExternalProvider &&
    Boolean(earlyWorkspaceId) &&
    (boundWorkspaceRes.value === null ||
      (boundWorkspaceRes.value.status === "active" &&
        !boundWorkspaceRes.value.metadata?.taskDirectoryRetention &&
        !boundWorkspaceRes.value.metadata?.reopenPending));
  const keepPrewarmedWorkspaceLock =
    !earlyExternalProvider &&
    (earlyWorkspaceId ? activeReusableBoundWorkspace : wave1.sidecar.hasCleanActiveIssueWorkspace);
  if (!keepPrewarmedWorkspaceLock && prewarmedWorkspaceSourceLock) {
    await prewarmedWorkspaceSourceLock.release().catch(() => {});
  }

  return {
    preparedConversation: convRes.value,
    prewarmedWorkspaceSourceLock: keepPrewarmedWorkspaceLock
      ? prewarmedWorkspaceSourceLock
      : null,
    adoptedCheckout: Boolean(convRes.value.adoptedCheckout),
    adoptedIssue: taskCheckoutRes.value,
    identityResult: identityRes.value,
    identityMessageIds,
    boundWorkspace: activeReusableBoundWorkspace ? boundWorkspaceRes.value : null,
    hasBoundWorkspace: activeReusableBoundWorkspace,
    projectContextLoaded: true,
    projectContextValue: projectContextRes.value,
    workspaceProjectContextValue: workspaceProjectContextRes.value,
    projectWorkspaceProviders: providersRes.value,
    resolvedInstanceSettings: settingsRes.value,
    taskSessionContentDeleted,
    sessionContainsUndoneTurn,
    managedInstructionsPromise,
    redactionValuesPromise,
    conversationConfirmationsPromise,
    conversationOwnerPreferencePromise,
    continuationSummaryPromise,
    taskPlanPromise,
    executionContinuationPromise,
    readDecisions,
    executionWorkspaceHolder,
    ...(pluginLeasesRes.status === "fulfilled" && pluginLeasesRes.value
      ? { preloadedPluginLeaseRows: pluginLeasesRes.value }
      : {}),
  };
}

export function computeRunIdentityMessageIds(
  run: Pick<typeof heartbeatRuns.$inferSelect, "retryOfRunId">,
  context: Record<string, unknown>,
  wakeCommentId: string | null,
  isFailedChatRunRetry: boolean,
): string[] {
  if ((run.retryOfRunId || context.retryOfRunId) && !isFailedChatRunRetry) return [];
  const queued = queuedCommentIdsFromRunContext(context);
  if (queued.length) return queued;
  if (Array.isArray(context.wakeCommentIds)) {
    return context.wakeCommentIds.filter((id): id is string => typeof id === "string");
  }
  return wakeCommentId ? [wakeCommentId] : [];
}

export async function maybeExecuteWarmAttemptWave2<
  TRuntimeState extends { sessionId: string | null },
  TTaskSession extends { lastRunId: string | null } | null,
  TCandidateEnvironment extends { driver?: string | null } | null,
  THolderResult = unknown,
>(params: {
  db: Db;
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
  conversationIdentity: ConversationIdentityRow | null;
  wave1:
    | InitialRunAttemptPrefetchedWave1<
        IssueContextRow,
        TRuntimeState,
        NonNullable<TTaskSession>,
        NonNullable<TCandidateEnvironment>,
        WakeComments
      >
    | undefined;
  nativeRestartRecovery: boolean;
  nativeLeaseOwner: boolean;
  wave1InstanceSettingsPromise: ReturnType<InstanceSettingsSvc["get"]> | null;
  instanceSettings: InstanceSettingsSvc;
  executionWorkspacesSvc: ExecutionWorkspacesSvc;
  resolveResponsibleUserIdForRun: RunPreparation["resolveResponsibleUserIdForRun"];
  shouldAutoCheckoutIssueForWake: Parameters<
    typeof executeWarmAttemptWave2
  >[0]["shouldAutoCheckoutIssueForWake"];
  findExecutionWorkspaceHolder: (input: {
    companyId: string;
    executionWorkspaceId: string;
    excludeRunId: string;
  }) => Promise<THolderResult>;
  timePreparation: ReturnType<typeof createHeartbeatPreparationTiming>;
}): Promise<{
  wave2: WarmAttemptWave2Result<THolderResult> | null;
  preparedConversation: Awaited<ReturnType<typeof prepareConversationTurn>>;
}> {
  const { db, run, conversationIdentity, wave1, timePreparation } = params;
  const initialRunContext = parseObject(run.contextSnapshot);
  const initialIsResetComment = Boolean(
    wave1 &&
      isConversation(wave1.issueContext) &&
      wave1.wakeComments.some(
        (comment) => !comment.deletedAt && comment.authorUserId && comment.body.trim() === "/new",
      ),
  );
  const generationMatches =
    typeof initialRunContext.conversationSessionGeneration !== "number" ||
    !wave1?.issueContext ||
    !isConversation(wave1.issueContext) ||
    initialRunContext.conversationSessionGeneration ===
      wave1.issueContext.conversationSessionGeneration;
  const canUseWave2Fastpath = Boolean(
    !utilTypes.isProxy(db) &&
      wave1 &&
      !Object.hasOwn(initialRunContext, "chatFailedRunRetry") &&
      wave1.sidecar.wakeupActionIsFailedRunRetry === false &&
      parseObject(initialRunContext.debug).providerTrace !== "raw" &&
      !initialIsResetComment &&
      generationMatches &&
      !isResolvedInteractionContinuationWakeContext(initialRunContext),
  );
  const skipNonConversationPrepare =
    conversationIdentity !== null && !isConversation(conversationIdentity);

  if (canUseWave2Fastpath && wave1) {
    const wave2 = await executeWarmAttemptWave2({
      db,
      run,
      agent: params.agent,
      initialRunContext,
      wave1,
      skipNonConversationPrepare,
      nativeRestartRecovery: params.nativeRestartRecovery,
      nativeLeaseOwner: params.nativeLeaseOwner,
      wave1InstanceSettingsPromise: params.wave1InstanceSettingsPromise,
      instanceSettings: params.instanceSettings,
      executionWorkspacesSvc: params.executionWorkspacesSvc,
      resolveResponsibleUserIdForRun: params.resolveResponsibleUserIdForRun,
      shouldAutoCheckoutIssueForWake: params.shouldAutoCheckoutIssueForWake,
      findExecutionWorkspaceHolder: params.findExecutionWorkspaceHolder,
      timePreparation,
    });
    return { wave2, preparedConversation: wave2.preparedConversation };
  }

  const preparedConversation = skipNonConversationPrepare
    ? { context: { ...(run.contextSnapshot ?? {}) }, reset: false, conversation: false }
    : await timePreparation("conversation", () => prepareConversationTurn(db, run));
  return { wave2: null, preparedConversation };
}
