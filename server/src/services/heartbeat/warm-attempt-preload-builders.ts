import { and, eq, isNull, sql } from "drizzle-orm";
import {
  agents,
  heartbeatRuns,
  issues,
  type Db,
} from "@paperclipai/db";
import type { instanceSettingsService } from "../instance-settings.js";
import { retryIdempotentDatabaseOperation } from "../../database-retry.js";
import { conflict } from "../../errors.js";
import { isExecutionForcedToKubernetes } from "../execution-allowlist.js";
import { parseProjectExecutionWorkspacePolicy } from "../execution-workspace-policy.js";
import {
  effectiveProjectWorkspacePolicy,
  resolveProjectWorkspaceProvider,
  sourcelessProjectWorkspacePolicy,
} from "../project-workspace-provider.js";
import type { PreloadedTaskWorkspaceExecutionAccess } from "../task-workspace-access.js";
import { extractWakeCommentIds } from "../../modules/run-dispatch/index.js";
import {
  resolveSshAuthenticationBeforeRouting,
  type HeartbeatEnvironmentSelectionInput,
} from "./environment-selection.js";
import type {
  createHeartbeatRunPreparation,
  readHeartbeatWakeComments,
} from "./run-preparation.js";
import type { HeartbeatSessionPreparationInput } from "./session-preparation.js";
import type { HeartbeatTaskContextInput } from "./task-context.js";
import type {
  WarmAttemptProjectContextRow,
  WarmAttemptWave2Result,
} from "./warm-attempt-preload.js";

type RunPreparation = ReturnType<typeof createHeartbeatRunPreparation>;
type IssueContextRow = NonNullable<
  Awaited<ReturnType<RunPreparation["getIssueExecutionContext"]>>
>;
type WakeComments = Awaited<ReturnType<typeof readHeartbeatWakeComments>>;
type InstanceSettingsSvc = ReturnType<typeof instanceSettingsService>;

export async function resolveEarlySshAuthWithWave1<
  TCandidateEnv extends { driver?: string | null; config?: Record<string, unknown> } | null,
>(params: {
  agentDefaultEnvironmentId: string | null;
  lowTrustIssueEnvironmentId: string | null;
  wave1:
    | {
        hintedCandidateEnvironmentId: string | null;
        candidateEnvironment: TCandidateEnv;
      }
    | undefined;
  wave2: {
    resolvedInstanceSettings: {
      defaultEnvironmentId: string | null;
      general: { executionMode?: "any" | "kubernetes" };
    };
  } | null;
  environmentsSvc: Parameters<typeof resolveSshAuthenticationBeforeRouting>[0]["environmentsSvc"];
  instanceSettings: InstanceSettingsSvc;
}) {
  const settings =
    params.wave2?.resolvedInstanceSettings ?? (await params.instanceSettings.get());
  if (isExecutionForcedToKubernetes({ executionMode: settings.general.executionMode })) {
    return null;
  }
  const targetId =
    params.lowTrustIssueEnvironmentId ??
    params.agentDefaultEnvironmentId ??
    settings.defaultEnvironmentId;
  if (!targetId) return null;
  if (params.wave1 && targetId === params.wave1.hintedCandidateEnvironmentId) {
    const env = params.wave1.candidateEnvironment;
    return env?.driver === "ssh"
      ? env.config?.useHostAuth === false
        ? ("managed" as const)
        : ("host" as const)
      : null;
  }
  return resolveSshAuthenticationBeforeRouting({
    agentDefaultEnvironmentId: params.agentDefaultEnvironmentId,
    lowTrustIssueEnvironmentId: params.lowTrustIssueEnvironmentId,
    environmentsSvc: params.environmentsSvc,
    instanceSettings: params.instanceSettings,
  });
}

export function createDeferredPreWorkspaceWriteBuffer(params: {
  db: Db;
  run: typeof heartbeatRuns.$inferSelect;
  companyId: string;
  context: Record<string, unknown>;
  storedLedgerScope: Record<string, unknown>;
  resolveLedgerScopeFromDb: () => Promise<Record<string, unknown>>;
}) {
  let pendingLedgerScope: Record<string, unknown> | null = null;
  let pendingIssueResponsibleUserId: string | null = null;
  let pendingContextSnapshotPersist = false;

  return {
    markExecutionConfigPrepared() {
      pendingContextSnapshotPersist = true;
    },
    getPendingForWorkspace() {
      return { pendingLedgerScope, pendingIssueResponsibleUserId };
    },
    clearAfterWorkspaceSuccess() {
      pendingContextSnapshotPersist = false;
      pendingLedgerScope = null;
      pendingIssueResponsibleUserId = null;
    },
    async persistLedgerScope(input: {
      issueContext: { id: string; projectId: string | null; billingCode: string | null } | null;
      issueId: string | null;
      contextProjectId: string | null;
      shouldPersistIssueResponsibleUser: boolean;
      responsibleUserId: string | null;
    }): Promise<Record<string, unknown>> {
      if (Object.keys(params.storedLedgerScope).length > 0) {
        if (
          input.shouldPersistIssueResponsibleUser &&
          input.issueContext &&
          input.responsibleUserId
        ) {
          pendingIssueResponsibleUserId = input.responsibleUserId;
        }
        return params.storedLedgerScope;
      }
      if (input.issueContext || !input.issueId) {
        const computedScope = {
          issueId: input.issueContext?.id ?? null,
          projectId: input.issueContext?.projectId ?? input.contextProjectId ?? null,
          billingCode: input.issueContext?.billingCode ?? null,
        };
        pendingLedgerScope = computedScope;
        if (
          input.shouldPersistIssueResponsibleUser &&
          input.issueContext &&
          input.responsibleUserId
        ) {
          pendingIssueResponsibleUserId = input.responsibleUserId;
        }
        return computedScope;
      }
      const scope = await params.resolveLedgerScopeFromDb();
      await params.db
        .update(heartbeatRuns)
        .set({
          usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || ${JSON.stringify({ ledgerScope: scope })}::jsonb`,
        })
        .where(eq(heartbeatRuns.id, params.run.id));
      return scope;
    },
    async flush(issueId: string | null, hasIssueContext: boolean) {
      const writeContext = pendingContextSnapshotPersist;
      const pendingScope = pendingLedgerScope;
      const pendingRespUser = pendingIssueResponsibleUserId;
      pendingContextSnapshotPersist = false;
      pendingLedgerScope = null;
      pendingIssueResponsibleUserId = null;
      const shouldWriteRun = writeContext || pendingScope !== null;
      const shouldWriteIssueResp =
        pendingRespUser !== null && hasIssueContext && Boolean(issueId);
      await Promise.all([
        shouldWriteRun
          ? params.db
              .update(heartbeatRuns)
              .set({
                ...(writeContext ? { contextSnapshot: params.context } : {}),
                ...(pendingScope
                  ? {
                      usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || ${JSON.stringify({ ledgerScope: pendingScope })}::jsonb`,
                    }
                  : {}),
                updatedAt: new Date(),
              })
              .where(eq(heartbeatRuns.id, params.run.id))
          : Promise.resolve(undefined),
        shouldWriteIssueResp && issueId && pendingRespUser
          ? params.db
              .update(issues)
              .set({ responsibleUserId: pendingRespUser, updatedAt: new Date() })
              .where(
                and(
                  eq(issues.companyId, params.companyId),
                  eq(issues.id, issueId),
                  isNull(issues.responsibleUserId),
                ),
              )
          : Promise.resolve(undefined),
      ]);
    },
  };
}

export function buildWarmEnvironmentSelectionPreload<
  TEnvironment,
  THolderResult,
>(params: {
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
  issueId: string | null;
  context: Record<string, unknown>;
  issueContext: IssueContextRow | null;
  responsibleUserId: string | null;
  taskProjectContext: WarmAttemptProjectContextRow | null;
  workspaceProjectContext: WarmAttemptProjectContextRow | null;
  boundSourceWorkspace:
    | {
        id: string;
        companyId: string;
        sourceIssueId: string | null;
        projectId: string | null;
        projectWorkspaceId: string | null;
      }
    | null
    | undefined;
  localEnvironment: TEnvironment;
  wave1:
    | {
        hintedCandidateEnvironmentId: string | null;
        candidateEnvironment: TEnvironment | null;
        sidecar: {
          verifiedResponsibleUserMembership: { userId: string; membershipRole: string } | null;
          selectedSourceWorkspace?: {
            id: string;
            companyId: string;
            projectId: string;
          } | null;
        };
      }
    | undefined;
  wave2: WarmAttemptWave2Result<THolderResult> | null;
}): NonNullable<HeartbeatEnvironmentSelectionInput["preloaded"]> {
  const {
    run,
    agent,
    issueId,
    context,
    issueContext,
    responsibleUserId,
    taskProjectContext,
    workspaceProjectContext,
    boundSourceWorkspace,
    wave1,
    wave2,
  } = params;
  const selectedProjects = [
    ...(taskProjectContext
      ? [
          {
            id: taskProjectContext.id,
            companyId: agent.companyId,
            executionWorkspacePolicy: taskProjectContext.executionWorkspacePolicy,
          },
        ]
      : []),
    ...(workspaceProjectContext && workspaceProjectContext.id !== taskProjectContext?.id
      ? [
          {
            id: workspaceProjectContext.id,
            companyId: agent.companyId,
            executionWorkspacePolicy: workspaceProjectContext.executionWorkspacePolicy,
          },
        ]
      : []),
  ];
  const workspaceAccess: PreloadedTaskWorkspaceExecutionAccess = {
    ...(issueContext
      ? {
          task: {
            id: issueContext.id,
            companyId: agent.companyId,
            projectId: issueContext.projectId,
            executionPolicy: issueContext.executionPolicy,
            executionWorkspaceId: issueContext.executionWorkspaceId,
            projectWorkspaceId: issueContext.projectWorkspaceId,
            workspaceSelection: issueContext.workspaceSelection,
            workspacePendingSelection: issueContext.workspacePendingSelection,
            workspaceBindingRevision: issueContext.workspaceBindingRevision,
          },
        }
      : {}),
    agent: {
      id: agent.id,
      companyId: agent.companyId,
      role: agent.role,
      status: agent.status,
      reportsTo: agent.reportsTo ?? null,
      permissions: agent.permissions,
    },
    run: {
      id: run.id,
      companyId: run.companyId,
      agentId: run.agentId,
      responsibleUserId: run.responsibleUserId,
      nativeIssueId: run.nativeIssueId,
      issueId: run.issueId ?? issueId,
      contextSnapshot: context,
    },
    ...(boundSourceWorkspace !== undefined
      ? {
          workspace: boundSourceWorkspace
            ? {
                id: boundSourceWorkspace.id,
                companyId: boundSourceWorkspace.companyId,
                sourceIssueId: boundSourceWorkspace.sourceIssueId,
                projectId: boundSourceWorkspace.projectId,
                projectWorkspaceId: boundSourceWorkspace.projectWorkspaceId,
              }
            : null,
        }
      : {}),
    selectedProjects,
    ...(wave1?.sidecar.selectedSourceWorkspace
      ? { selectedSources: [wave1.sidecar.selectedSourceWorkspace] }
      : {}),
    ...(wave2?.readDecisions ? { readDecisions: wave2.readDecisions } : {}),
    ...(wave1 &&
    responsibleUserId &&
    responsibleUserId !== "local-board" &&
    wave1.sidecar.verifiedResponsibleUserMembership?.userId === responsibleUserId
      ? {
          onBehalfOfMemberships: [
            {
              companyId: agent.companyId,
              membershipRole: wave1.sidecar.verifiedResponsibleUserMembership.membershipRole,
              status: "active",
            },
          ],
        }
      : {}),
  };
  return {
    localEnvironment:
      params.localEnvironment as NonNullable<
        HeartbeatEnvironmentSelectionInput["preloaded"]
      >["localEnvironment"],
    ...(wave2?.resolvedInstanceSettings
      ? { resolvedInstanceSettings: wave2.resolvedInstanceSettings }
      : {}),
    ...(wave1 && wave1.hintedCandidateEnvironmentId
      ? {
          candidateEnvironment: {
            id: wave1.hintedCandidateEnvironmentId,
            environment: wave1.candidateEnvironment as NonNullable<
              NonNullable<
                HeartbeatEnvironmentSelectionInput["preloaded"]
              >["candidateEnvironment"]
            >["environment"],
          },
        }
      : {}),
    workspaceAccess,
    ...(wave2?.projectWorkspaceProviders !== undefined
      ? { projectWorkspaceProviders: wave2.projectWorkspaceProviders }
      : {}),
    ...(wave2?.executionWorkspaceHolder
      ? {
          executionWorkspaceHolder: wave2.executionWorkspaceHolder as NonNullable<
            HeartbeatEnvironmentSelectionInput["preloaded"]
          >["executionWorkspaceHolder"],
        }
      : {}),
    ...(issueContext &&
    issueContext.originKind !== "chat_channel" &&
    issueContext.chatProvider == null
      ? { knownNotExternalChatChannel: true }
      : {}),
  };
}

export function buildWarmTaskContextPreload(params: {
  issueId: string | null;
  context: Record<string, unknown>;
  wakeCommentId: string | null;
  trustPresetKind: string;
  wave1:
    | {
        hintedIssueId: string | null;
        hintedWakeCommentIds: string[];
        wakeComments: WakeComments;
        readByEarlierTurnCommentIds: Set<string> | undefined;
        sidecar: {
          wakeAttachments: Array<{
            id: string;
            issueCommentId: string | null;
            filename: string | null;
            contentType: string | null;
            byteSize: number | null;
          }>;
          companyIssuePrefix: string | null;
        };
      }
    | undefined;
  wave2: WarmAttemptWave2Result<unknown> | null;
}): NonNullable<HeartbeatTaskContextInput["preloaded"]> {
  const { issueId, context, wakeCommentId, trustPresetKind, wave1, wave2 } = params;
  const currentWakeIds = [
    ...new Set([
      ...extractWakeCommentIds(context),
      ...(wakeCommentId ? [wakeCommentId] : []),
    ]),
  ];
  const canReuseWave1WakeComments = Boolean(
    wave1 &&
      issueId === wave1.hintedIssueId &&
      currentWakeIds.length === wave1.hintedWakeCommentIds.length &&
      currentWakeIds.every((id) => wave1.hintedWakeCommentIds.includes(id)),
  );
  return {
    ...(canReuseWave1WakeComments && wave1
      ? {
          wakeCommentsPromise: Promise.resolve(wave1.wakeComments),
          ...(wave1.readByEarlierTurnCommentIds !== undefined
            ? { readByEarlierTurnPromise: Promise.resolve(wave1.readByEarlierTurnCommentIds) }
            : {}),
          ...(currentWakeIds.length > 0 && currentWakeIds.length <= 8
            ? { wakeAttachmentsPromise: Promise.resolve(wave1.sidecar.wakeAttachments) }
            : {}),
        }
      : {}),
    ...(wave1?.sidecar.companyIssuePrefix != null
      ? {
          companyIssuePrefixPromise: Promise.resolve({
            issuePrefix: wave1.sidecar.companyIssuePrefix,
          }),
        }
      : {}),
    ...(wave2?.redactionValuesPromise
      ? { redactionValuesPromise: wave2.redactionValuesPromise }
      : {}),
    ...(wave2?.conversationConfirmationsPromise
      ? { conversationConfirmationsPromise: wave2.conversationConfirmationsPromise }
      : {}),
    ...(wave2?.conversationOwnerPreferencePromise
      ? { conversationOwnerPreferencePromise: wave2.conversationOwnerPreferencePromise }
      : {}),
    ...(trustPresetKind !== "low_trust_review" && wave2?.continuationSummaryPromise
      ? { continuationSummaryPromise: wave2.continuationSummaryPromise }
      : wave2?.continuationSummaryPromise
        ? { continuationSummaryPromise: wave2.continuationSummaryPromise }
        : {}),
    ...(trustPresetKind !== "low_trust_review" && wave2?.taskPlanPromise
      ? { taskPlanPromise: wave2.taskPlanPromise }
      : {}),
    ...(trustPresetKind !== "low_trust_review" && wave2?.executionContinuationPromise
      ? { executionContinuationPromise: wave2.executionContinuationPromise }
      : {}),
  };
}

export function buildWarmSessionPreload(params: {
  wave1:
    | {
        sidecar: {
          latestAgentConfigRevision: {
            id: string;
            changedKeys: string[];
            createdAt: Date;
          } | null;
        };
      }
    | undefined;
  wave2: WarmAttemptWave2Result<unknown> | null;
}): HeartbeatSessionPreparationInput["preloaded"] {
  const { wave1, wave2 } = params;
  if (!wave2 || !wave1) return undefined;
  return {
    latestAgentConfigRevisionPromise: Promise.resolve(wave1.sidecar.latestAgentConfigRevision),
    ...(wave2.managedInstructionsPromise
      ? { managedInstructionsPromise: wave2.managedInstructionsPromise }
      : {}),
    runContentDeletedPromise: Promise.resolve(wave2.taskSessionContentDeleted),
    sessionContainsUndoneTurnPromise: Promise.resolve(wave2.sessionContainsUndoneTurn),
  };
}

export async function resolvePreloadedEffectiveProjectWorkspacePolicy(params: {
  db: Db;
  companyId: string;
  workspacePolicyContext: WarmAttemptProjectContextRow | null;
  preloadedProviders: WarmAttemptWave2Result<unknown>["projectWorkspaceProviders"];
}) {
  const { db, companyId, workspacePolicyContext, preloadedProviders } = params;
  if (!workspacePolicyContext?.hasWorkspace) {
    return sourcelessProjectWorkspacePolicy(workspacePolicyContext?.executionWorkspacePolicy);
  }
  const parsedRawPolicy = parseProjectExecutionWorkspacePolicy(
    workspacePolicyContext.executionWorkspacePolicy,
  );
  if (parsedRawPolicy?.storageProviderPluginId === undefined) {
    return parsedRawPolicy;
  }
  if (preloadedProviders !== undefined) {
    const cfg = resolveProjectWorkspaceProvider(
      workspacePolicyContext.executionWorkspacePolicy,
      preloadedProviders,
      workspacePolicyContext.hasGitSource,
    );
    if (cfg.error) throw conflict(cfg.error);
    return cfg.effectivePolicy;
  }
  return retryIdempotentDatabaseOperation(() =>
    effectiveProjectWorkspacePolicy(
      db,
      companyId,
      workspacePolicyContext.executionWorkspacePolicy,
      workspacePolicyContext.hasGitSource,
    ),
  );
}
