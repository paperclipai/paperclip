import { markServerEnvironment, setRemoteCommandEnvironmentReporter } from "@paperclipai/adapter-utils/remote-command-environment";
import { installManagedSandboxFloor } from "./services/managed-sandbox-host-floor.js";
import { registerDbPluginWorkerManager } from "./services/plugin-worker-registry.js";
import { finishServerReplacements } from "@paperclipai/adapter-utils/server-git-replace";
import { tailscaleNetworks } from "./services/connectors/tailscale/network.js";
import { agentSetupProgressService } from "./services/agent-setup-progress.js";
import type { IdleDeadlineOwners } from "./services/idle-deadline-types.js";
import { closeProcessRunAdmission, isProcessRunAdmissionClosed } from "./services/heartbeat/run-admission.js";
import { registerReattachPhaseWork } from "./services/heartbeat/reattach-phase.js";
import { createRunStartHandover, registerRunStartHandover } from "./services/run-start-handover.js";
import { registerOwnershipReconciliationWork } from "./services/native-runtime/native-finalization-reconciler.js";
import { registerPersonCommentWaitWork } from "./services/native-runtime/native-provider-turn-wait.js";
import { bindIdleDeadlineOwner } from "./services/idle-deadline-owner.js";
import { readIdleRetrySchedule } from "./services/heartbeat/idle-retry-schedule.js";
import { readMuseFreshSetupConfig } from "./services/muse-fresh-setup.js";
import { readIdleQuotaSchedule } from "./services/heartbeat/idle-quota-schedule.js";
import { readIdleCoordinationSchedule } from "./services/coordination/event-triggers.js";
import { readIdleSkillSourceSchedule } from "./services/skill-source-idle-schedule.js";
import { registerNativeCancellationDelivery } from "./services/native-runtime/native-cancellation-delivery.js";
import { registerNativeRuntimeResponseDelivery } from "./services/native-runtime/native-runtime-response-delivery.js";
import { attentionRetentionService, registerAttentionRetentionWork } from "./services/attention-retention.js";
import { registerDecisionPrioritizationWork } from "./services/decision-prioritization.js";
import { registerRoutineExecutionStatusWork } from "./services/routine-execution-status-work.js";
import { routineExecutionStatusService } from "./services/routine-run-status.js";
import { registerMergeConfirmationWork } from "./services/merged-pr-confirmation-work.js";
import { registerNativeHarnessBackupExpirationWork } from "./services/native-runtime/native-harness-backup-expiration-work.js";
import { registerGitHubConnectionEventWork, registerGitHubConnectionContinuityWork } from "./services/github-connection-work.js";
import { registerProviderTraceRetentionWork } from "./services/provider-trace-retention-work.js";
import { registerToolConnectionContentDeletionWork } from "./services/tool-connection-content-deletion-work.js";
import { registerGooglePendingRevocationWork } from "./services/google-pending-revocation-work.js";
import { registerGoogleTechnicalInformationWork } from "./services/google-technical-information-work.js";
import { registerRunEvidenceMigrationWork } from "./services/run-evidence-migration-work.js";
import { registerDatabaseBackupWork } from "./services/database-backup-work.js";
import { registerToolConnectionHealthWork } from "./services/tool-connection-health-work.js";
import { approvalQueueSeedingService, registerApprovalQueueSeedingWork } from "./services/approval-queue-seeding-work.js";
import { joinRequestRetentionService, registerJoinRequestRetentionWork } from "./services/join-request-retention.js";
import { approvalRetentionService, registerApprovalRetentionWork } from "./services/approval-retention.js";
import { registerDecisionTargetWork } from "./services/decision-target-work.js";
import { registerDecisionEffectRecoveryWork } from "./services/decision-effect-recovery-work.js";
import { registerDecisionExpiryWork } from "./services/decision-expiry-work.js";
import { registerDecisionContinuationWork } from "./services/decision-continuation-work.js";

import { registerDecisionArchiveDeliveryWork } from "./services/decision-archive-delivery-work.js";

import { registerToolReviewProjectionWork } from "./services/tool-review-projection-work.js";
import { registerToolReviewInterruptionWork } from "./services/tool-review-interruption-work.js";
import { registerToolReviewRecoveryWork } from "./services/tool-review-recovery-work.js";
import { registerToolReviewExpiryWork } from "./services/tool-review-expiry-work.js";
import { registerGatewayCredentialExpiryWork } from "./services/gateway-credential-expiry-work.js";
import { registerMcpTaskWork } from "./services/mcp-task-work.js";
import { registerSecretProposalExpiryWork } from "./services/secret-proposal-expiry-work.js";
import { registerPluginAvailabilityDelivery } from "./services/plugin-availability-delivery.js";
import { registerCustomImageCleanupWork } from "./services/custom-image-cleanup-work.js";
import { registerWorkspaceRecoveryWork } from "./services/workspace-recovery-work.js";
import { registerEnvironmentCleanupWork } from "./services/environment-cleanup-work.js";
import { issueTimerService } from "./services/issue-timers.js";
import { loginCleanupSchedule } from "./services/login-cleanup-state.js";
import { registerLoginCleanupWork } from "./services/login-cleanup-work.js";
import { timeStartupRecovery } from "./startup-recovery-timing.js";
import { runtimeAssetRetention } from "./services/native-runtime/runtime-asset-retention.js";
import { closeNativeRunAttachmentsForShutdown, NATIVE_ATTACHMENT_SHUTDOWN_WAIT_MS } from "./services/native-runtime/native-run-attachments.js";
import { skillPackageWork } from "./services/skill-package-work.js";
import { skillSourceSyncService } from "./services/skill-source-sync.js";
import { registerLocalSkillWork } from "./services/local-skill-work.js";
import {
  nativeHarnessBackupExpirationService,
} from "./services/native-runtime/native-harness-backup-expiration.js";
import { registerNativeRunnerEvidenceRetentionWork } from "./services/native-runtime/native-runner-evidence-retention-work.js";
import { gitRestorePointRetentionService, registerGitRestorePointWork } from "./services/git-restore-point-ledger.js";
import { remoteWorkspaceSnapshotRetentionService, registerRemoteWorkspaceSnapshotRetentionWork } from "./services/remote-workspace-snapshot-retention.js";
import {
  nativeWorkspaceSyncRetentionService,
  registerNativeWorkspaceSyncRetentionWork,
} from "./services/native-runtime/native-workspace-sync-retention.js";
import { markGitRestorePointExpired } from "./services/git-restore-point-storage.js";
import { subscribeAllCompanyLiveEvents } from "./services/live-events.js";
import { registerFastResponseWork } from "./services/fast-responses.js";
import { DELIVERY_QUEUES } from "./services/delivery-work-notifications.js";
import { registerBudgetEnforcementWork, registerCostAccountingWork } from "./services/budget-enforcement-worker.js";
import { registerScheduledWork } from "./services/scheduled-work.js";
import {
  coordinationDeadlinesService,
  RoutineBatchRunFailedError,
} from "./services/coordination/event-triggers.js";
import type { createDeliveryWorkCoordinator } from "./services/delivery-work-coordinator.js";
import { assertEphemeralServerConfig, assertEphemeralServerData, resolveValidatedDirectDatabaseUrl } from "./services/ephemeral-server-contract.js";
import { claimVolumeFreeControllerState } from "./services/native-runtime/volume-free-controller-state.js";
import { deploymentNotifications } from "./services/deployment-notifications.js";
import { registerTerminalWorkspaceWork, TERMINAL_WORKSPACE_RETRY_MS } from "./services/terminal-workspace-work.js";
import { isIdleTaskDrainActive, readTaskDrain, beginIdleTrackedWork, trackIdleWork, registerTaskDrainExpiryWork } from "./services/task-admission.js";
import { markIdleStartupComplete, registerIdleLocalWorkProbe } from "./services/idle-local-work.js";
import { idleBackupWakeMarker } from "./services/idle-database-backup.js";
import { createDatabaseBackupOwner } from "./services/database-backup-owner.js";
import { cloudWarmStandbyServerOptions } from "./middleware/cloud-warm-standby.js";
import { createCloudWarmStandby, isCloudBootstrapBackgroundHeld, isHeldCloudStandbyCompany, seedCloudStandbyCompanyInBackground } from "./services/cloud-warm-standby.js";
import { recoverCloudStandbyCompanyEligibility } from "./services/cloud-standby-company.js";
import { initializeCloudBootstrapDiagnostics } from "./services/cloud-bootstrap-diagnostics.js";
import { chatCompletionDeliveryService } from "./services/chat-completion-delivery.js";
/// <reference path="./types/express.d.ts" />
// Kicks off the OTel bootstrap as early as possible (no-op unless
// OTEL_EXPORTER_OTLP_ENDPOINT is set). startServer() awaits
// instrumentationReady before opening DB connections or constructing the
// HTTP server, so trace coverage does not depend on incidental timing.
import { instrumentationReady, shutdownInstrumentation } from "./instrumentation.js";
import { controllerInstanceLeaseEnabled, registerControllerInstanceDb, registerControllerInstanceLeaseWork,
  stopControllerInstanceLease } from "./services/controller-instance-lease.js";
import { registerPeerEndpoint, resolveControllerInternalUrl } from "./services/peer-ipc.js";
import { registerPeerRunControlHandler } from "./services/heartbeat/run-control.js";
import {
  serverErrorReporterReady,
  waitForServerErrorReporterReady,
  shutdownServerErrorReporter,
  reportServerError,
  setServerErrorRunLinkResolver,
} from "./error-reporter.js";
import { createServerErrorRunLinkResolver } from "./services/error-run-links.js";
import { waitForPendingRunFailureReports } from "./services/run-failure-report.js";
import { verifyStoppedNativeSessionForAutomaticReplacement } from "./services/native-runtime/native-session-executor.js";
import { registerNativeCleanupReleaseWake } from "./services/native-runtime/native-cleanup-release-wake.js";
import { logNativeCleanupQuarantines } from "./services/native-runtime/native-cleanup-quarantine-log.js";
import { embeddedPostgresOwnerPort } from "./embedded-postgres-owner.js";
import { deliverExecutionStatuses } from "./services/execution-status-delivery.js";
import { registerNativeRestartRecheck } from "./services/recovery/ownership-registry.js";
import { deliverReconciledExecutions, settleUnrecoverableExecutions } from "./services/execution-recovery-resolution.js";
import { deliverPendingPauseResumes } from "./services/issue-tree-resume.js";
import { deliverBudgetResumeContinuations, type BudgetResumeDelivery } from "./services/budget-resume-continuation.js";
import { invalidateNativeReplacementDiscovery, reconcileSafeNativeReplacements } from "./services/native-runtime/native-safe-replacement.js";
import { reconcileAbandonedExecutionControl } from "./services/execution-control-reconciliation.js";
import { acknowledgeNativeStartupCleanup } from "./services/native-runtime/native-startup-cleanup.js";
import { NATIVE_STARTUP_TIMEOUT_CANCELLATION_REASON } from "./services/native-runtime/native-startup-requeue.js";
import { executionControlSchedule, registerExecutionControlWork } from "./services/execution-control-work.js";
import { connectionIntentDeliveryService } from "./services/connection-intent-delivery.js";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { Server, RequestListener } from "node:http";
import { createPaperclipHttpServer } from "./http/server.js";
import { httpListenerCount, listenWithParallelAccept } from "./http/parallel-listeners.js";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import type { Request as ExpressRequest, RequestHandler } from "express";
import { warnIfUnsupportedNodeVersion } from "@paperclipai/shared/node-version";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  ensurePostgresDatabase,
  formatEmbeddedPostgresError,
  getPostgresDataDirectory,
  inspectMigrations,
  applyPendingMigrations,
  createEmbeddedPostgresLogBuffer,
  prepareEmbeddedPostgresNativeRuntime,
  reconcilePendingMigrationHistory,
  authUsers,
  companies,
  companyMemberships,
  instanceUserRoles,
  closeLivenessDb,
  closeCheckpointDb,
  closeFileStorageDb,
  closeRunEventsDb,
  closeAccountingDb,
  closeDedicatedDbConnections,
} from "@paperclipai/db";
import detectPort from "detect-port";
import { createApp } from "./app.js";
import { serverDatabaseClientOptions } from "./services/controller-process-identity.js";
import { installRunIntakeStallWatch, stopRunIntakeStallWatch } from "./services/run-intake-stall-watch.js";
import { drainHttpRequestWork } from "./middleware/idle-admission.js";
import { initializeCloudRuntimeConfig } from "./services/cloud-runtime-config.js";
import { loadCloudBootstrapConfig, loadConfig, type Config } from "./config.js";
import { logger } from "./middleware/logger.js";
import { startEventLoopStallMonitor } from "./event-loop-stall-monitor.js";
import { setStartupOrphanRecoveryState, setStartupQueuedRunPassPending, setStartupRecoveryPhase } from "./startup-recovery-state.js";
import { startupTimeline } from "./startup-timeline.js";
import {
  StartupRefusalError,
  migrationRefusalError,
  shouldReportStartupFailure,
} from "./startup-refusals.js";
import {
  getManagedInstanceConfig,
  type ManagedInstanceConfig,
} from "./services/managed-config.js";
import { getOperatorSettingDefaults } from "./services/setting-defaults.js";
import { setupEnvironmentCustomImageTerminalWebSocketServer } from "./realtime/environment-custom-image-terminal-ws.js";
import { setupDocumentLiveWebSocketServer } from "./realtime/document-live-ws.js";
import { setupLiveEventsWebSocketServer } from "./realtime/live-events-ws.js";
import { localOperatorCredential } from "./middleware/local-operator-credential.js";
import { cloudActorHeaderSourceFromHeaders, resolveCloudTenantActor } from "./middleware/auth.js";
import {
  feedbackService,
  applyManagedEnvironments,
  createManagedEnvironmentRecovery,
  backfillPrincipalAccessCompatibility,
  backfillLegacyToolOAuthTokens,
  recordExistingCredentialDestinations,
  tagConnectionOAuthTokenSecrets,
  bootstrapExecutionPolicyFromEnv,
  companySkillService,
  environmentCustomImageService,
  decisionService,
  decisionRetentionService,
  externalObjectService,
  executionWorkspaceService,
  heartbeatService,
  issueThreadInteractionService,
  githubConnectionEventService,
  issueService,
  instanceSettingsService,
  reconcileBuiltInAgentsOnStartup,
  reconcileCodexLocalManagedHomesOnStartup,
  reconcilePersistedRuntimeServicesOnStartup,
  expirePendingInteractionsOnClosedIssues,
  routineService,
  toolAccessService,
  workspaceOperationService,
} from "./services/index.js";
import { questionResponseDeliveryService, registerQuestionResponseDeliveryWork } from "./services/question-response-delivery.js";
import { moveAgentsOffRetiredEnvironments, retireUninstalledPluginEnvironments } from "./services/managed-plugin-uninstall.js";
import { createAgentLifecycle } from "./services/agent-lifecycle.js";
import { deliverNativeQuestionResponse } from "./services/native-runtime/native-question-bridge.js";
import { createSecretProposalsService } from "./services/secret-proposals.js";
import { environmentRuntimeService } from "./services/environment-runtime.js";
import { historicalCleanupVerificationService } from "./services/historical-cleanup-verification.js";
import { isCloudManagedInstance } from "./services/cloud-instance.js";
import { createDbAdapterAuthSessionStore } from "./services/device-login-service.js";
import {
  createDeviceLoginReaper,
  createProductionLoginSessionReaperRuntime,
} from "./services/device-login-reaper.js";
import { createProductionSetupTokenReaper } from "./services/setup-token-reaper.js";
import { localAiLoginService } from "./services/local-ai-login.js";
import { registerGitHubBotCloudSetupPoller } from "./services/chat-github-cloud-ingress.js";
import {
  registerManagedConfigRefreshWork,
  resolveWorktreeRunExecutionActivationState,
} from "./services/instance-settings.js";
import {
  parseAdapterRegistryEnv,
  reconcileAdapterAvailability,
} from "./services/adapter-registry-bootstrap.js";
import { createFeedbackTraceShareClientFromConfig } from "./services/feedback-share-client.js";
import { buildRuntimeApiCandidateUrls, choosePrimaryRuntimeApiUrl, resolveLocalRuntimeApiUrl } from "./runtime-api.js";
import { isLoopbackHost, rewriteLoopbackUrlPort } from "./url-utils.js";
import { createPluginWorkerManager } from "./services/plugin-worker-manager.js";
import { createStorageServiceFromConfig } from "./storage/index.js";
import { abortInFlightMultipartUploads } from "./storage/s3-multipart.js";
import { printStartupBanner } from "./startup-banner.js";
import { getBoardClaimWarningUrl, initializeBoardClaimChallenge } from "./board-claim.js";
import { maybePersistWorktreeRuntimePorts } from "./worktree-config.js";
import { shutdownSkillPackageCacheTrims } from "./services/skill-package-store.js";
import { shutdownGitHubCatalogRevalidations } from "./services/tool-access.js";
import {
  createPluginWorkerTelemetrySink,
  getTelemetryClient,
  initTelemetry,
  setServerTelemetryPluginSink,
  shutdownTelemetry,
} from "./telemetry.js";
import { conflict } from "./errors.js";
import { ensureDecisionSigningSecret } from "./services/decision-signing.js";
import { createDecisionRetentionNotifyOriginAgent, createDecisionWakeOriginAgent } from "./services/decision-wakeup.js";
import {
  afterStalledShutdownStep,
  closeHttpListenerForShutdown,
  coordinateHeartbeatSchedulerShutdown,
  createPostDrainShutdownBudget,
  createPreDrainShutdownBudget,
  drainRunExecutionFinalizersForShutdown,
  finalizeServerShutdown,
  loadWithoutCoordinatedShutdownSignalHooks,
  runBoundedShutdownStep,
} from "./shutdown.js";
import {
  releaseOwnedSettledNativeRunProcessesAtShutdown,
  type ShutdownSettledProcessRelease,
} from "./services/native-local-process-stop.js";
import { initializeCloudRuntimeIdentity } from "./services/cloud-runtime-identity.js";
import { initializeAdapterSettings } from "./services/adapter-settings.js";
import { migrateCloudConfiguration } from "./services/cloud-configuration-migration.js";
import { qualifyCloudConfigurationForCurrentImage } from "./services/cloud-configuration-qualification.js";
import { systemdNotify } from "./services/systemd-notify.js";
import { flushInFlightRunLogMirrors } from "./services/run-log-store.js";
import {
  createEmbeddedPostgresSupervisor,
  type EmbeddedPostgresSupervisor,
  type SupervisedEmbeddedPostgres,
} from "./embedded-postgres-supervisor.js";

type BetterAuthSessionUser = {
  id: string;
  email?: string | null;
  name?: string | null;
};

type BetterAuthSessionResult = {
  session: { id: string; userId: string } | null;
  user: BetterAuthSessionUser | null;
};

type EmbeddedPostgresInstance = SupervisedEmbeddedPostgres & {
  initialise(): Promise<void>;
};

type EmbeddedPostgresCtor = new (opts: {
  databaseDir: string;
  user: string;
  password: string;
  port: number;
  persistent: boolean;
  initdbFlags?: string[];
  onLog?: (message: unknown) => void;
  onError?: (message: unknown) => void;
}) => EmbeddedPostgresInstance;

export interface StartedServer {
  server: Server;
  host: string;
  listenPort: number;
  apiUrl: string;
  databaseUrl: string;
  shutdown: (signal?: "SIGINT" | "SIGTERM") => Promise<void>;
}

// Set by the boot sequence once the primary pool exists. A boot that fails
// after that point (a bootstrap query that throws, for example) must end the
// pool before the caller exits: the driver keeps idle connections open until
// the process dies, and in a restart loop the leftover backends of every
// failed generation can exhaust `max_connections` before the next boot even
// gets a connection.
type StartupDatabaseTeardown = { close: (() => Promise<void>) | null };

// Ends the pool behind a drizzle client. Tolerates a client without `$client`
// (test doubles) and never throws, so it is safe on every exit path.
async function endDatabaseClient(client: unknown, timeoutSeconds: number): Promise<void> {
  const sql = (client as { $client?: { end?: (options?: { timeout?: number }) => Promise<void> } } | null)
    ?.$client;
  if (typeof sql?.end !== "function") return;
  await sql.end({ timeout: timeoutSeconds });
}

function initializeRuntimeConfigConsumers(config: ReturnType<typeof loadConfig>): void {
  initTelemetry({ enabled: config.telemetryEnabled });
  if (process.env.PAPERCLIP_SECRETS_PROVIDER === undefined) {
    process.env.PAPERCLIP_SECRETS_PROVIDER = config.secretsProvider;
  }
  if (process.env.PAPERCLIP_SECRETS_STRICT_MODE === undefined) {
    process.env.PAPERCLIP_SECRETS_STRICT_MODE = config.secretsStrictMode ? "true" : "false";
  }
  if (process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE === undefined) {
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = config.secretsMasterKeyFilePath;
  }
}

const LOCAL_BOARD_USER_ID = "local-board";
const LOCAL_BOARD_USER_EMAIL = "local@paperclip.local";
const LOCAL_BOARD_USER_NAME = "Local user";

export async function ensureLocalTrustedBoardPrincipal(db: any): Promise<void> {
  const now = new Date();
  const existingUser = await db
    .select({ id: authUsers.id })
    .from(authUsers)
    .where(eq(authUsers.id, LOCAL_BOARD_USER_ID))
    .then((rows: Array<{ id: string }>) => rows[0] ?? null);

  if (!existingUser) {
    await db.insert(authUsers).values({
      id: LOCAL_BOARD_USER_ID,
      name: LOCAL_BOARD_USER_NAME,
      email: LOCAL_BOARD_USER_EMAIL,
      emailVerified: true,
      image: null,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing();
  }

  const role = await db
    .select({ id: instanceUserRoles.id })
    .from(instanceUserRoles)
    .where(and(eq(instanceUserRoles.userId, LOCAL_BOARD_USER_ID), eq(instanceUserRoles.role, "instance_admin")))
    .then((rows: Array<{ id: string }>) => rows[0] ?? null);
  if (!role) {
    await db.insert(instanceUserRoles).values({
      userId: LOCAL_BOARD_USER_ID,
      role: "instance_admin",
    }).onConflictDoNothing();
  }

  const companyRows = await db.select({ id: companies.id }).from(companies);
  for (const company of companyRows) {
    const membership = await db
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, company.id),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, LOCAL_BOARD_USER_ID),
        ),
      )
      .then((rows: Array<{ id: string }>) => rows[0] ?? null);
    if (membership) continue;
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: LOCAL_BOARD_USER_ID,
      status: "active",
      membershipRole: "owner",
    }).onConflictDoNothing();
  }
}

export async function startServer(): Promise<StartedServer> {
  const startupDatabase: StartupDatabaseTeardown = { close: null };
  try {
    return await startServerWithDatabaseTeardown(startupDatabase);
  } catch (error) {
    if (startupDatabase.close) {
      await startupDatabase.close().catch((closeError) => {
        logger.error({ err: closeError }, "failed to close database clients after startup failure");
      });
    }
    throw error;
  }
}

async function startServerWithDatabaseTeardown(
  startupDatabase: StartupDatabaseTeardown,
): Promise<StartedServer> {
  setStartupRecoveryPhase("starting");
  markServerEnvironment();
  setRemoteCommandEnvironmentReporter((entry) => logger.warn(entry, "Removed inherited settings from a remote command"));
  warnIfUnsupportedNodeVersion(process.versions.node, (message) => logger.warn(message));

  // Tracing must be active (or have failed and logged) before the first DB
  // connection or the HTTP server exists — see instrumentation.ts.
  // `serverErrorReporterReady` already attached a rejection handler at module
  // load time so an early preload failure cannot crash startup while tracing
  // is still initializing.
  await instrumentationReady;
  // External error monitoring (when registered via preload) must be ready
  // before the first request can fail — see error-reporter.ts.
  await serverErrorReporterReady;
  await waitForServerErrorReporterReady();
  const startupConfig = isCloudManagedInstance() ? loadCloudBootstrapConfig() : loadConfig();
  initializeCloudBootstrapDiagnostics();
  if ("deploymentMode" in startupConfig) {
    assertEphemeralServerConfig(startupConfig);
    ensureDecisionSigningSecret();
    initializeRuntimeConfigConsumers(startupConfig);
  }
  
  type MigrationSummary =
    | "skipped"
    | "already applied"
    | "applied (empty database)"
    | "applied (pending migrations)";
  
  function formatPendingMigrationSummary(migrations: string[]): string {
    if (migrations.length === 0) return "none";
    return migrations.length > 3
      ? `${migrations.slice(0, 3).join(", ")} (+${migrations.length - 3} more)`
      : migrations.join(", ");
  }
  
  async function promptApplyMigrations(migrations: string[]): Promise<boolean> {
    if (process.env.PAPERCLIP_MIGRATION_AUTO_APPLY === "true") return true;
    if (process.env.PAPERCLIP_MIGRATION_PROMPT === "never") return false;
    if (!stdin.isTTY || !stdout.isTTY) return true;
  
    const prompt = createInterface({ input: stdin, output: stdout });
    try {
      const answer = (await prompt.question(
        `Apply pending migrations (${formatPendingMigrationSummary(migrations)}) now? (y/N): `,
      )).trim().toLowerCase();
      return answer === "y" || answer === "yes";
    } finally {
      prompt.close();
    }
  }
  
  type EnsureMigrationsOptions = {
    autoApply?: boolean;
  };
  
  async function ensureMigrations(
    connectionString: string,
    label: string,
    opts?: EnsureMigrationsOptions,
  ): Promise<MigrationSummary> {
    const autoApply = opts?.autoApply === true;
    let state = await inspectMigrations(connectionString);
    if (state.status === "needsMigrations" && state.reason === "pending-migrations") {
      const repair = await reconcilePendingMigrationHistory(connectionString);
      if (repair.repairedMigrations.length > 0) {
        logger.warn(
          { repairedMigrations: repair.repairedMigrations },
          `${label} had drifted migration history; repaired migration journal entries from existing schema state.`,
        );
        state = await inspectMigrations(connectionString);
        if (state.status === "upToDate") return "already applied";
      }
    }
    if (state.status === "upToDate") return "already applied";
    if (state.status === "needsMigrations" && state.reason === "no-migration-journal-non-empty-db") {
      logger.warn(
        { tableCount: state.tableCount },
        `${label} has existing tables but no migration journal. Run migrations manually to sync schema.`,
      );
      const apply = autoApply ? true : await promptApplyMigrations(state.pendingMigrations);
      if (!apply) {
        throw new Error(
          `${label} has pending migrations (${formatPendingMigrationSummary(state.pendingMigrations)}). ` +
            "Refusing to start against a stale schema. Run pnpm db:migrate or set PAPERCLIP_MIGRATION_AUTO_APPLY=true.",
        );
      }
  
      logger.info({ pendingMigrations: state.pendingMigrations }, `Applying ${state.pendingMigrations.length} pending migrations for ${label}`);
      await applyPendingMigrations(connectionString);
      return "applied (pending migrations)";
    }
  
    const apply = autoApply ? true : await promptApplyMigrations(state.pendingMigrations);
    if (!apply) {
      // A database with zero applied migrations and zero tables has
      // never been migrated: under a managed-cloud supervisor that is
      // the expected first-boot race (the harness migrates and
      // restarts), so the refusal carries the supervised-transient
      // class. Applied history — or pre-existing tables beside an empty
      // journal — means drift and keeps the plain, always-reported
      // Error.
      throw migrationRefusalError(
        state,
        `${label} has pending migrations (${formatPendingMigrationSummary(state.pendingMigrations)}). ` +
          "Refusing to start against a stale schema. Run pnpm db:migrate or set PAPERCLIP_MIGRATION_AUTO_APPLY=true.",
      );
    }

    logger.info({ pendingMigrations: state.pendingMigrations }, `Applying ${state.pendingMigrations.length} pending migrations for ${label}`);
    await applyPendingMigrations(connectionString);
    return "applied (pending migrations)";
  }
  
  function isPostgresConnectionString(connectionString: string): boolean {
    try {
      const parsed = new URL(connectionString);
      return parsed.protocol === "postgres:" || parsed.protocol === "postgresql:";
    } catch {
      return false;
    }
  }

  function assertCloudDatabaseContract(config: Config): void {
    if (config.deploymentMode !== "authenticated" || config.deploymentExposure !== "public") {
      return;
    }
    if (!config.databaseUrl) {
      // Under a managed-cloud supervisor a missing DATABASE_URL on boot
      // is the config-application race (the container can start before
      // the staged variables land), not operator error — the supervisor
      // restarts once the config holds. A malformed value below is a
      // real misconfiguration and stays an always-reported Error.
      throw new StartupRefusalError(
        "database-contract-unmet",
        "authenticated public deployments require DATABASE_URL or config.database.connectionString; refusing embedded PostgreSQL fallback",
      );
    }
    if (!isPostgresConnectionString(config.databaseUrl)) {
      throw new Error(
        "authenticated public deployments require DATABASE_URL to be a postgres/postgresql connection string",
      );
    }
  }

  let db;
  let pluginMigrationDb;
  let embeddedPostgres: EmbeddedPostgresInstance | null = null;
  let embeddedPostgresSupervisor: EmbeddedPostgresSupervisor | null = null;
  let embeddedPostgresStartedByThisProcess = false;
  let migrationSummary: MigrationSummary = "skipped";
  let activeDatabaseConnectionString: string;
  let resolvedEmbeddedPostgresPort: number | null = null;
  let startupDbInfo:
    | { mode: "external-postgres"; connectionString: string }
    | { mode: "embedded-postgres"; dataDir: string; port: number };
  if ("deploymentMode" in startupConfig) assertCloudDatabaseContract(startupConfig);
  if (startupConfig.databaseUrl) {
    const migrationUrl = startupConfig.databaseMigrationUrl ?? startupConfig.databaseUrl;
    migrationSummary = await ensureMigrations(migrationUrl, "PostgreSQL");

    const directConnectionUrl = resolveValidatedDirectDatabaseUrl(
      startupConfig.databaseUrl,
      process.env.PAPERCLIP_DATABASE_LISTEN_URL,
    );
    db = createDb(startupConfig.databaseUrl, {
      ...serverDatabaseClientOptions(),
      ...(directConnectionUrl ? { directConnectionUrl } : {}),
    });
    pluginMigrationDb = startupConfig.databaseMigrationUrl ? createDb(startupConfig.databaseMigrationUrl) : db;
    logger.info("Using external PostgreSQL via DATABASE_URL/config");
    activeDatabaseConnectionString = startupConfig.databaseUrl;
    startupDbInfo = { mode: "external-postgres", connectionString: startupConfig.databaseUrl };
  } else {
    if (!("deploymentMode" in startupConfig)) throw new Error("Cloud bootstrap requires an external PostgreSQL connection");
    const config = startupConfig;
    const moduleName = "embedded-postgres";
    let EmbeddedPostgres: EmbeddedPostgresCtor;
    try {
      // embedded-postgres registers async-exit-hook handlers as an import side
      // effect. Those handlers stop PostgreSQL immediately on SIGINT/SIGTERM,
      // racing Paperclip's later heartbeat snapshot query. Paperclip explicitly
      // stops the managed cluster in its own ordered shutdown path instead.
      const mod = await loadWithoutCoordinatedShutdownSignalHooks(
        () => import(moduleName),
      );
      EmbeddedPostgres = mod.default as EmbeddedPostgresCtor;
    } catch {
      throw new Error(
        "Embedded PostgreSQL mode requires dependency `embedded-postgres`. Reinstall dependencies (without omitting required packages), or set DATABASE_URL for external Postgres.",
      );
    }
    await prepareEmbeddedPostgresNativeRuntime();
  
    const dataDir = resolve(config.embeddedPostgresDataDir);
    const configuredPort = config.embeddedPostgresPort;
    let port = configuredPort;
    const logBuffer = createEmbeddedPostgresLogBuffer(120);
    const verboseEmbeddedPostgresLogs = process.env.PAPERCLIP_EMBEDDED_POSTGRES_VERBOSE === "true";
    const appendEmbeddedPostgresLog = (message: unknown) => {
      logBuffer.append(message);
      if (!verboseEmbeddedPostgresLogs) {
        return;
      }
      const lines = typeof message === "string"
        ? message.split(/\r?\n/)
        : message instanceof Error
          ? [message.message]
          : [String(message ?? "")];
      for (const lineRaw of lines) {
        const line = lineRaw.trim();
        if (!line) continue;
        logger.info({ embeddedPostgresLog: line }, "embedded-postgres");
      }
    };
    const logEmbeddedPostgresFailure = (phase: "initialise" | "start", err: unknown) => {
      const recentLogs = logBuffer.getRecentLogs();
      if (recentLogs.length > 0) {
        logger.error(
          {
            phase,
            recentLogs,
            err,
          },
          "Embedded PostgreSQL failed; showing buffered startup logs",
        );
      }
    };
  
    if (config.databaseMode === "postgres") {
      logger.warn("Database mode is postgres but no connection string was set; falling back to embedded PostgreSQL");
    }
  
    const clusterVersionFile = resolve(dataDir, "PG_VERSION");
    const clusterAlreadyInitialized = existsSync(clusterVersionFile);
    const postmasterPidFile = resolve(dataDir, "postmaster.pid");
    const isPidRunning = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
  
    const getRunningPid = (): number | null => {
      if (!existsSync(postmasterPidFile)) return null;
      try {
        const pidLine = readFileSync(postmasterPidFile, "utf8").split("\n")[0]?.trim();
        const pid = Number(pidLine);
        if (!Number.isInteger(pid) || pid <= 0) return null;
        if (!isPidRunning(pid)) return null;
        return pid;
      } catch {
        return null;
      }
    };
  
    const runningPid = getRunningPid();
    if (runningPid) {
      port = embeddedPostgresOwnerPort(readFileSync(postmasterPidFile, "utf8"), dataDir, runningPid);
      const actualDataDir = await getPostgresDataDirectory(`postgres://paperclip:paperclip@127.0.0.1:${port}/postgres`);
      if (typeof actualDataDir !== "string" || resolve(actualDataDir) !== resolve(dataDir)) {
        throw new Error("Refusing to reuse PostgreSQL: its data directory belongs to another instance.");
      }
      logger.warn(`Embedded PostgreSQL already running; reusing existing process (pid=${runningPid}, port=${port})`);
    } else {
      const configuredAdminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${configuredPort}/postgres`;
      try {
        const actualDataDir = await getPostgresDataDirectory(configuredAdminConnectionString);
        if (
          typeof actualDataDir !== "string" ||
          resolve(actualDataDir) !== resolve(dataDir)
        ) {
          throw new Error("reachable postgres does not use the expected embedded data directory");
        }
        await ensurePostgresDatabase(configuredAdminConnectionString, "paperclip");
        logger.warn(
          `Embedded PostgreSQL appears to already be reachable without a pid file; reusing existing server on configured port ${configuredPort}`,
        );
      } catch {
        const detectedPort = await detectPort(configuredPort);
        if (detectedPort !== configuredPort) {
          logger.warn(`Embedded PostgreSQL port is in use; using next free port (requestedPort=${configuredPort}, selectedPort=${detectedPort})`);
        }
        port = detectedPort;
        logger.info(`Using embedded PostgreSQL because no DATABASE_URL set (dataDir=${dataDir}, port=${port})`);
        const createEmbeddedPostgres = () => new EmbeddedPostgres({
          databaseDir: dataDir,
          user: "paperclip",
          password: "paperclip",
          port,
          persistent: true,
          initdbFlags: ["--encoding=UTF8", "--locale=C", "--lc-messages=C"],
          onLog: appendEmbeddedPostgresLog,
          onError: appendEmbeddedPostgresLog,
        });
        embeddedPostgres = createEmbeddedPostgres();

        if (!clusterAlreadyInitialized) {
          try {
            await embeddedPostgres.initialise();
          } catch (err) {
            logEmbeddedPostgresFailure("initialise", err);
            throw formatEmbeddedPostgresError(err, {
              fallbackMessage: `Failed to initialize embedded PostgreSQL cluster in ${dataDir} on port ${port}`,
              recentLogs: logBuffer.getRecentLogs(),
            });
          }
        } else {
          logger.info(`Embedded PostgreSQL cluster already exists (${clusterVersionFile}); skipping init`);
        }

        if (existsSync(postmasterPidFile)) {
          logger.warn("Removing stale embedded PostgreSQL lock file");
          rmSync(postmasterPidFile, { force: true });
        }
        try {
          await embeddedPostgres.start();
        } catch (err) {
          logEmbeddedPostgresFailure("start", err);
          throw formatEmbeddedPostgresError(err, {
            fallbackMessage: `Failed to start embedded PostgreSQL on port ${port}`,
            recentLogs: logBuffer.getRecentLogs(),
          });
        }
        embeddedPostgresStartedByThisProcess = true;
        embeddedPostgresSupervisor = createEmbeddedPostgresSupervisor({
          initialInstance: embeddedPostgres,
          createInstance: createEmbeddedPostgres,
          beforeRestart: () => {
            const runningPostgresPid = getRunningPid();
            if (runningPostgresPid) {
              throw new Error(`Refusing embedded PostgreSQL recovery because the data directory reports a live process (pid=${runningPostgresPid})`);
            }
            if (existsSync(postmasterPidFile)) rmSync(postmasterPidFile, { force: true });
          },
          onUnexpectedExit: (code, signal) => logger.error(
            { code, signal, recentLogs: logBuffer.getRecentLogs() },
            "Embedded PostgreSQL exited unexpectedly; attempting recovery",
          ),
          onRestartAttemptFailed: (err, attempt) => logger.error(
            { err, attempt, recentLogs: logBuffer.getRecentLogs() },
            "Embedded PostgreSQL recovery attempt failed",
          ),
          onRestarted: (attempt) => logger.info(
            { attempt, port },
            "Embedded PostgreSQL recovered after unexpected exit",
          ),
          onRecoveryExhausted: (err) => {
            logger.fatal(
              { err, recentLogs: logBuffer.getRecentLogs() },
              "Embedded PostgreSQL recovery exhausted; stopping the unhealthy server",
            );
            process.kill(process.pid, "SIGTERM");
          },
        });
      }
    }
  
    const embeddedAdminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/postgres`;
    const dbStatus = await ensurePostgresDatabase(embeddedAdminConnectionString, "paperclip");
    if (dbStatus === "created") {
      logger.info("Created embedded PostgreSQL database: paperclip");
    }
  
    const embeddedConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`;
    const shouldAutoApplyFirstRunMigrations = !clusterAlreadyInitialized || dbStatus === "created";
    if (shouldAutoApplyFirstRunMigrations) {
      logger.info("Detected first-run embedded PostgreSQL setup; applying pending migrations automatically");
    }
    migrationSummary = await ensureMigrations(embeddedConnectionString, "Embedded PostgreSQL", {
      autoApply: shouldAutoApplyFirstRunMigrations,
    });
  
    db = createDb(embeddedConnectionString, serverDatabaseClientOptions());
    pluginMigrationDb = db;
    logger.info("Embedded PostgreSQL ready");
    activeDatabaseConnectionString = embeddedConnectionString;
    resolvedEmbeddedPostgresPort = port;
    startupDbInfo = { mode: "embedded-postgres", dataDir, port };
  }

  // Ends every pool this process opened. Used by the orderly shutdown path
  // (after the application services, before the embedded provider stops) and
  // by the fail-loud startup path, so no exit leaves pooled backends behind.
  const closeDatabaseClients = async () => {
    setServerErrorRunLinkResolver(null);
    stopRunIntakeStallWatch();
    const clients = pluginMigrationDb === db ? [db] : [db, pluginMigrationDb];
    await Promise.all([...clients.map((client) => endDatabaseClient(client, 5)), closeLivenessDb(db, 5), closeCheckpointDb(db, 5), closeFileStorageDb(db, 5), closeRunEventsDb(db, 5), closeAccountingDb(db, 5), closeDedicatedDbConnections(db, 5)]);
  };
  startupDatabase.close = closeDatabaseClients;
  installRunIntakeStallWatch(db);
  startupTimeline.mark("database");
  setServerErrorRunLinkResolver(createServerErrorRunLinkResolver(db));
  await migrateCloudConfiguration(db as any);
  await initializeAdapterSettings(db as any);
  
  await initializeCloudRuntimeConfig(db as any);
  let config = "deploymentMode" in startupConfig ? startupConfig : loadConfig();
  const deploymentListenUrl = assertEphemeralServerConfig(config);
  const runnerStateClaim = await claimVolumeFreeControllerState(deploymentListenUrl !== null);
  if (runnerStateClaim === "unclaimed") {
    logger.warn("Volume-free server found runner controller state it did not write; the data eligibility gate decides whether it blocks startup");
  }
  // Cloud storage depends on the canonical DB snapshot. Validate it before
  // signing keys or other configuration consumers can mutate local state.
  if (isCloudManagedInstance()) ensureDecisionSigningSecret();

  // A claimed warm-pool stack may restart while its provider environment still
  // names the pool host. Restore the signed, durable identity before Better
  // Auth, routes, or child-runtime configuration capture any public URL.
  const restoredCloudRuntimeIdentity = await initializeCloudRuntimeIdentity(db as any);
  if (restoredCloudRuntimeIdentity) config = loadConfig();
  if (isCloudManagedInstance()) initializeRuntimeConfigConsumers(config);

  // The volume-free data gate can refuse to start. Its inputs are the migrated
  // database and the owner marker claimed above, so it runs here: before the
  // app, its delivery queues and plugins start, before the listener binds, and
  // before any queued run is dispatched or any old run adopted. A refused start
  // then abandons no work. It used to run minutes later, after startup had
  // already dispatched queued runs. No startup step it skipped could make an
  // ineligible database eligible: the migrations that clear its blockers are
  // maintenance commands (the gate itself copies only retained runtime skill
  // bundles still on this disk), and the background passes startup starts
  // were never awaited before it.
  if (deploymentListenUrl !== null) await assertEphemeralServerData(db as any);
  startupTimeline.mark("volume_free_data_gate");

  const isHttpWarmStandby = await createCloudWarmStandby(db as any);
  // A restart between the claim and the owner's first request must still name
  // the standby company. The legacy repairs remain the fallback.
  await recoverCloudStandbyCompanyEligibility(db as any).catch((error) =>
    logger.warn({ err: error }, "Could not check for an unclaimed warm-standby company; the legacy repairs will name it"));
  // A claim must not wait for company skill publication; do it while idle.
  void trackIdleWork(seedCloudStandbyCompanyInBackground(db as any, isHttpWarmStandby, (error) =>
    logger.warn({ err: error }, "Could not create the warm-standby company before its claim; the claim will create it")));
  // HTTP/WebSocket admission opens as soon as identity commits, while
  // background pollers stay held until the signed bootstrap response finishes.
  const isWarmStandby = () => isHttpWarmStandby() || isCloudBootstrapBackgroundHeld();

  if (config.deploymentMode === "local_trusted" && !isLoopbackHost(config.host)) {
    throw new Error(
      `local_trusted mode requires loopback host binding (received: ${config.host}). ` +
        "Use authenticated mode for non-loopback deployments.",
    );
  }
  
  if (config.deploymentMode === "local_trusted" && config.deploymentExposure !== "private") {
    throw new Error("local_trusted mode only supports private exposure");
  }
  
  if (config.deploymentMode === "authenticated") {
    if (config.authBaseUrlMode === "explicit" && !config.authPublicBaseUrl) {
      throw new Error("auth.baseUrlMode=explicit requires auth.publicBaseUrl");
    }
    if (config.deploymentExposure === "public") {
      if (config.authBaseUrlMode !== "explicit") {
        throw new Error("authenticated public exposure requires auth.baseUrlMode=explicit");
      }
      if (!config.authPublicBaseUrl) {
        throw new Error("authenticated public exposure requires auth.publicBaseUrl");
      }
    }
  }

  const requestedListenPort = config.port;
  const listenPort = await detectPort({
    port: requestedListenPort,
    hostname: config.host,
  });
  if (config.authBaseUrlMode === "explicit" && config.authPublicBaseUrl) {
    config.authPublicBaseUrl = rewriteLoopbackUrlPort(config.authPublicBaseUrl, listenPort);
  }
  
  let authReady = config.deploymentMode === "local_trusted";
  let betterAuthHandler: RequestHandler | undefined;
  let resolveSession:
    | ((req: ExpressRequest) => Promise<BetterAuthSessionResult | null>)
    | undefined;
  let resolveSessionFromHeaders:
    | ((headers: Headers) => Promise<BetterAuthSessionResult | null>)
    | undefined;
  if (config.deploymentMode === "local_trusted") {
    await ensureLocalTrustedBoardPrincipal(db as any);
  }
  const accessBackfill = await backfillPrincipalAccessCompatibility(db as any);
  if (accessBackfill.agentMembershipsInserted > 0 || accessBackfill.humanGrantsInserted > 0) {
    logger.info(accessBackfill, "Backfilled principal access compatibility records");
  }
  const toolOAuthBackfill = await backfillLegacyToolOAuthTokens(db as any);
  if (toolOAuthBackfill.sanitizedConnections > 0 || toolOAuthBackfill.migratedConnections > 0) {
    logger.info(toolOAuthBackfill, "Backfilled legacy tool OAuth credentials into company secrets");
  }
  const recordedDestinations = await recordExistingCredentialDestinations(db as any);
  logger.info(recordedDestinations, "Recorded the addresses saved connection credentials belong to");
  const taggedConnectionTokens = await tagConnectionOAuthTokenSecrets(db as any);
  if (taggedConnectionTokens > 0) {
    logger.info({ taggedConnectionTokens }, "Labelled connection OAuth tokens as server-only secrets");
  }
  const confirmationSweep = await issueThreadInteractionService(db as any)
    .sweepSupersededPendingRequestConfirmations();
  if (confirmationSweep.expired > 0) {
    logger.info(confirmationSweep, "Expired pending confirmations superseded by newer agent requests");
  }
  startupTimeline.mark("startup_backfills");
  if (config.deploymentMode === "authenticated") {
    const {
      createBetterAuthHandler,
      createBetterAuthInstance,
      deriveAuthTrustedOrigins,
      resolveBetterAuthSession,
      resolveBetterAuthSessionFromHeaders,
    } = await import("./auth/better-auth.js");
    const derivedTrustedOrigins = deriveAuthTrustedOrigins(config, { listenPort });
    const envTrustedOrigins = (process.env.BETTER_AUTH_TRUSTED_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const effectiveTrustedOrigins = Array.from(new Set([...derivedTrustedOrigins, ...envTrustedOrigins]));
    logger.info(
      {
        authBaseUrlMode: config.authBaseUrlMode,
        authPublicBaseUrl: config.authPublicBaseUrl ?? null,
        trustedOrigins: effectiveTrustedOrigins,
        trustedOriginsSource: {
          derived: derivedTrustedOrigins.length,
          env: envTrustedOrigins.length,
        },
      },
      "Authenticated mode auth origin configuration",
    );
    const auth = createBetterAuthInstance(db as any, config, effectiveTrustedOrigins);
    betterAuthHandler = createBetterAuthHandler(auth);
    resolveSession = (req) => resolveBetterAuthSession(auth, req);
    resolveSessionFromHeaders = (headers) => resolveBetterAuthSessionFromHeaders(auth, headers);
    await initializeBoardClaimChallenge(db as any, { deploymentMode: config.deploymentMode });
    authReady = true;
  }

  if (resolvedEmbeddedPostgresPort !== null && resolvedEmbeddedPostgresPort !== config.embeddedPostgresPort) {
    config.embeddedPostgresPort = resolvedEmbeddedPostgresPort;
  }
  maybePersistWorktreeRuntimePorts({
    serverPort: listenPort,
    databasePort: resolvedEmbeddedPostgresPort,
  });
  // Cloud managed-config contract (harness → app). Parse PAPERCLIP_MANAGED_CONFIG
  // once so a malformed document (blank value, bad JSON, unknown feature key,
  // unsupported v, missing section) refuses startup with a precise error instead
  // of silently running without the feature overlay. Absent env = self-hosted:
  // nothing changes. The parsed document is never persisted; instanceSettingsService
  // overlays it per read. This MUST run before any instanceSettingsService(db)
  // construction — that constructor parses the same env, and it would otherwise
  // throw first, bypassing this fail-closed log path.
  let managedConfig: ManagedInstanceConfig | null;
  try {
    managedConfig = getManagedInstanceConfig();
    if (managedConfig) {
      logger.warn(
        {
          catalogVersion: managedConfig.catalogVersion,
          managedFeatureKeys: Object.keys(managedConfig.features).sort(),
          autoInstallPlugins: [...managedConfig.plugins.autoInstall],
        },
        "cloud managed configuration active",
      );
    }
  } catch (err) {
    logger.error({ err }, "invalid PAPERCLIP_MANAGED_CONFIG; refusing to start (fail closed)");
    throw err;
  }

  // Operator setting defaults (PAPERCLIP_SETTING_DEFAULTS). Same fail-closed
  // posture as the managed-config parse above: malformed JSON or an invalid
  // value for a known field refuses startup; unknown field names only warn.
  try {
    const operatorDefaults = getOperatorSettingDefaults();
    if (operatorDefaults && Object.keys(operatorDefaults).length > 0) {
      logger.warn(
        { defaultedSettings: Object.keys(operatorDefaults).sort() },
        "operator setting defaults active",
      );
    }
  } catch (err) {
    logger.error({ err }, "invalid PAPERCLIP_SETTING_DEFAULTS; refusing to start (fail closed)");
    throw err;
  }

  const uiMode = config.uiDevMiddleware ? "vite-dev" : config.serveUi ? "static" : "none";
  const { bindCompanyStorageRouterDb } = await import("./services/company-storage-runtime.js");
  bindCompanyStorageRouterDb(db);
  const storageService = createStorageServiceFromConfig(config);
  const feedback = feedbackService(db as any, {
    shareClient: createFeedbackTraceShareClientFromConfig(config),
  });
  const backupSettingsSvc = instanceSettingsService(db);
  const databaseBackupMaxAgeHours = Math.max(
    1,
    Number(process.env.PAPERCLIP_DB_BACKUP_MAX_AGE_HOURS) ||
      Math.max(26, Math.ceil((config.databaseBackupIntervalMinutes / 60) * 2)),
  );
  const databaseBackupAlertFile =
    process.env.PAPERCLIP_DB_BACKUP_ALERT_FILE ||
    resolve(config.databaseBackupDir, "..", "health", "db-backup-to-s3.failure");
  const databaseBackupAlertFiles = [
    databaseBackupAlertFile,
    resolve(config.databaseBackupDir, "db-backup-to-s3.failure"),
    resolve(config.databaseBackupDir, "..", "db-backup-to-s3.failure"),
  ];
  const idleDatabaseBackupEnabled = config.databaseBackupEnabled
    && process.env.PAPERCLIP_DB_BACKUP_IDLE_CHECKPOINT_ENABLED === "1";
  const runServerDatabaseBackup = createDatabaseBackupOwner({
    connectionString: activeDatabaseConnectionString,
    backupDir: config.databaseBackupDir,
    getRetention: async () => (await backupSettingsSvc.getGeneral()).backupRetention,
    logger,
  });
  const pluginWorkerManager = createPluginWorkerManager();
  registerDbPluginWorkerManager(db as any, pluginWorkerManager);
  const heartbeat = config.heartbeatSchedulerEnabled
    ? heartbeatService(db as any, { pluginWorkerManager })
    : null;
  const accountingHeartbeat = heartbeat ?? heartbeatService(db as any, { pluginWorkerManager });
  // A native run whose controller the ownership reconciler proves gone is re-checked here,
  // so a crashed old server's runs end or resume without another server boot.
  if (heartbeat) registerNativeRestartRecheck(runIds => heartbeat.recoverNativeRunsAfterRestart(new Date(), runIds));
  const decisionServiceOptions = {
    wakeOriginAgent: createDecisionWakeOriginAgent(heartbeat?.wakeup ?? null),
  };
  // Managed instances drive bundled plugin auto-install from the managed-config
  // document parsed fail-closed above (`plugins.autoInstall`). Absent env means
  // self-hosted: createApp falls back to its built-in kubernetes-only default.
  const managedPluginAutoInstall = managedConfig?.plugins.autoInstall ?? null;
  const cloudQualification = await qualifyCloudConfigurationForCurrentImage(db as any);
  if (cloudQualification && !cloudQualification.configurationPackagesEligible) {
    logger.warn({ scope: cloudQualification.scope, blockerCodes: cloudQualification.blockers.map((blocker) => blocker.code) }, "Cloud configuration and package qualification has blockers");
  }
  const idleDeadlineOwners: IdleDeadlineOwners = {};
  // createApp fills the chat Retry callback; the continuation and
  // provider-limit Retry workers read it.
  const budgetResumeDelivery: BudgetResumeDelivery = {};
  await installManagedSandboxFloor(db as any);
  await finishServerReplacements().catch((err) => { logger.warn({ err }, "could not complete the replacement of a Git repository"); });
  const app = await createApp(db as any, {
    museFreshSetup: readMuseFreshSetupConfig(),
    idleDeadlineOwners,
    budgetResumeDelivery,
    prepareIdleDatabaseBackup: idleDatabaseBackupEnabled
      ? async () => (await runServerDatabaseBackup("idle")) !== null
      : undefined,
    cloudWarmStandby: isHttpWarmStandby,
    uiMode,
    serverPort: listenPort,
    storageService,
    feedbackExportService: feedback,
    databaseBackupService: {
      runManualBackup: async () => {
        const result = await runServerDatabaseBackup("manual");
        if (!result) {
          throw conflict("Database backup already in progress");
        }
        return result;
      },
    },
    databaseBackupHealth: config.databaseBackupEnabled
      ? {
          enabled: config.databaseBackupEnabled,
          backupDir: config.databaseBackupDir,
          maxAgeHours: databaseBackupMaxAgeHours,
          alertFile: databaseBackupAlertFile,
          alertFiles: databaseBackupAlertFiles,
        }
      : undefined,
    deploymentMode: config.deploymentMode,
    deploymentExposure: config.deploymentExposure,
    allowedHostnames: config.allowedHostnames,
    bindHost: config.host,
    authPublicBaseUrl: config.authPublicBaseUrl,
    chatWebhookPublicBaseUrl: config.chatWebhookPublicBaseUrl,
    authReady,
    companyDeletionEnabled: config.companyDeletionEnabled,
    companyDeletionDisabled: config.companyDeletionDisabled,
    announcements: { enabled: config.announcementsEnabled, feedUrl: config.announcementsFeedUrl },
    pluginMigrationDb: pluginMigrationDb as any,
    betterAuthHandler,
    resolveSession,
    pluginWorkerManager,
    decisionServiceOptions,
    managedPluginAutoInstall,
    managedPluginUninstall: managedConfig?.plugins.uninstall ?? [],
  });

  const telemetryAppLocals = (app as {
    locals?: { managedBundledPluginKeys?: readonly string[] };
  }).locals;
  setServerTelemetryPluginSink(
    createPluginWorkerTelemetrySink(pluginWorkerManager, {
      db: db as any,
      managedPluginKeys: () => telemetryAppLocals?.managedBundledPluginKeys ?? [],
    }),
  );

  startupTimeline.mark("app_created");
  if (listenPort !== requestedListenPort) {
    logger.warn(`Requested port is busy; using next free port (requestedPort=${requestedListenPort}, selectedPort=${listenPort})`);
  }
  
  const runtimeListenHost = config.host;
  const runtimeApiUrl = choosePrimaryRuntimeApiUrl({
    authPublicBaseUrl: config.authPublicBaseUrl ?? null,
    allowedHostnames: config.allowedHostnames,
    bindHost: runtimeListenHost,
    port: listenPort,
  });
  const configuredApiUrl = process.env.PAPERCLIP_API_URL?.trim() || runtimeApiUrl;
  // Upgrade admission runs before every WebSocket listener, outside Express.
  const server = createPaperclipHttpServer(app as unknown as RequestListener, {
    apiUrl: configuredApiUrl,
    httpOptions: cloudWarmStandbyServerOptions(() => isHttpWarmStandby() || isIdleTaskDrainActive()),
  });
  // Outlive reverse-proxy idle timeouts to avoid intermittent resets.
  server.keepAliveTimeout = 185000;
  server.headersTimeout = 186000;
  const runtimeApiCandidates = buildRuntimeApiCandidateUrls({
    preferredApiUrl: configuredApiUrl,
    authPublicBaseUrl: config.authPublicBaseUrl ?? null,
    allowedHostnames: config.allowedHostnames,
    bindHost: runtimeListenHost,
    port: listenPort,
  });
  process.env.PAPERCLIP_LISTEN_HOST = runtimeListenHost;
  process.env.PAPERCLIP_LISTEN_PORT = String(listenPort);
  process.env.PAPERCLIP_RUNTIME_API_URL = runtimeApiUrl;
  process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON = JSON.stringify(runtimeApiCandidates);
  process.env.PAPERCLIP_API_URL = configuredApiUrl;

  const deliveryWork = app.locals.deliveryWork as ReturnType<typeof createDeliveryWorkCoordinator>;
  const deploymentHints = deploymentListenUrl !== null
    ? deploymentNotifications(db as any, deliveryWork, {
      directDatabaseUrl: deploymentListenUrl, isWarmStandby,
    }) : null;
  const cancellationDelivery = deploymentListenUrl !== null ? registerNativeCancellationDelivery(db as any, deliveryWork) : null;
  const runtimeResponseDelivery = deploymentListenUrl !== null ? registerNativeRuntimeResponseDelivery(db as any, deliveryWork) : null;
  await deploymentHints?.ready();
  await cancellationDelivery?.ready;
  await runtimeResponseDelivery?.ready;

  let startupListenerBound = false;
  try {
  setupEnvironmentCustomImageTerminalWebSocketServer(server, db as any, {
    pluginWorkerManager,
  });
  const webSocketAuthentication: Parameters<typeof setupDocumentLiveWebSocketServer>[2] = {
    deploymentMode: config.deploymentMode,
    resolveSessionFromHeaders,
    // Cloud-proxied browsers carry trusted x-paperclip-cloud-* headers instead
    // of a local Better Auth session; without this lane every live-events
    // upgrade behind the Cloud front door 403s forever. The resolver is
    // self-gating: it returns null unless a Cloud server credential
    // (PAPERCLIP_CLOUD_TENANT_STACK_TOKEN or PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN)
    // is configured and the request presents it for this workspace's id, so
    // self-hosted deployments never take this path.
    resolveCloudActor: async (req) => {
      const actor = await resolveCloudTenantActor(
        db as any,
        cloudActorHeaderSourceFromHeaders(req.headers),
      );
      if (!actor?.userId || !actor.companyIds) return null;
      return { userId: actor.userId, companyIds: actor.companyIds, ...(actor.supportSession ? { supportSession: true } : {}) };
    },
  };
  const documentLiveWebSocketServer = setupDocumentLiveWebSocketServer(server, db as any, webSocketAuthentication);
  const liveEventsWebSocketServer = setupLiveEventsWebSocketServer(server, db as any, {
    ...webSocketAuthentication,
    subscribeInvalidation: deploymentHints?.subscribeCompany,
  });

  setStartupRecoveryPhase("recovering");
  // Bind the shared HTTP/PRP listener before native startup recovery. A
  // runnerd process that survived a controller crash is already reconnecting
  // to this address; delaying listen until after orphan reconciliation makes
  // authenticated adoption impossible and turns a healthy process into a
  // duplicate-provider risk.
  await startupTimeline.precondition("listen", () => listenWithParallelAccept(server, {
    port: listenPort,
    host: config.host,
    listeners: httpListenerCount(),
    onFallback: (err) => logger.warn({ err }, "HTTP server uses fewer listeners than configured"),
  }));
  logger.info(
    `Server listener bound on ${config.host}:${listenPort}; startup recovery in progress`,
  );
  startupListenerBound = true;
  startupTimeline.mark("listening");
  // A blocked event loop lapses every controller lease and freezes every
  // request, so record each long block with the deltas that name its class.
  const eventLoopStallMonitor = startEventLoopStallMonitor({
    log: (stall) => logger.warn({ eventLoopStall: stall }, `event loop blocked for ${stall.stallMs} ms (likely ${stall.likelyCause})`),
  });
  // A failed startup closes the listener without the ordered shutdown path.
  server.once("close", () => eventLoopStallMonitor.stop());
  // The factory publishes the verified numeric endpoint on listening. Native
  // recovery must never fall back to a configured/public URL if it is absent.
  resolveLocalRuntimeApiUrl();

  try {
    const result = await startupTimeline.precondition("runtime_control_operations", () => workspaceOperationService(db as any)
      .reconcileStaleRuntimeControlOperations());
    if (result.reconciled > 0) {
      logger.warn(
        { reconciled: result.reconciled, operationIds: result.operationIds },
        "reconciled stale managed runtime control operations from a previous server process",
      );
    }
  } catch (err) {
    logger.error({ err }, "startup reconciliation of managed runtime control operations failed");
  }

  // Records this boot owns are stamped with its boot id; the lease lets a server on
  // another host or container prove this boot gone after it is replaced.
  registerControllerInstanceDb(db as any);
  const controllerInstanceLeaseWork = controllerInstanceLeaseEnabled()
    ? registerControllerInstanceLeaseWork(db as any, deliveryWork) : null;
  if (controllerInstanceLeaseWork) server.on("close", () => { void controllerInstanceLeaseWork.stop(); });
  const unregisterPeerRunControl = registerPeerRunControlHandler(db as any);
  server.on("close", unregisterPeerRunControl);
  if (resolveControllerInternalUrl()) {
    void trackIdleWork(
      registerPeerEndpoint(db as any).catch((err) => {
        logger.warn({ err }, "failed to register peer IPC endpoint in controller_instances");
      }),
    );
  }

  // These jobs need not delay readiness, but their writes must finish before
  // an idle report can authorize sleep. Count the whole detached promise.
  void trackIdleWork(reconcilePersistedRuntimeServicesOnStartup(db as any)
    .then((result) => {
      if (
        result.reconciled > 0
        || result.restarted > 0
        || result.restartFailed > 0
        || result.backfilled > 0
      ) {
        logger.warn(
          {
            reconciled: result.reconciled,
            adopted: result.adopted,
            stopped: result.stopped,
            // Managed HTTP-only services taken down so they come back on a
            // verified HTTPS origin (PAP-17158).
            httpsBackfilled: result.backfilled,
            restarted: result.restarted,
            restartFailed: result.restartFailed,
          },
          "reconciled persisted runtime services from a previous server process",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of persisted runtime services failed");
    }));

  // Backfill auth.json into any already-isolated codex_local managed home that
  // was created by the #8272 isolation guard before the Phase 1 seeding fix.
  // Idempotent; the Phase 1 execute-time seeding covers new strandings.
  void trackIdleWork(reconcileCodexLocalManagedHomesOnStartup(db)
    .then((result) => {
      if (result.seeded > 0 || result.failed > 0) {
        logger.warn(
          { seeded: result.seeded, failed: result.failed, scanned: result.scanned },
          "reconciled codex_local managed homes (backfilled missing auth)",
        );
      }
      if (result.sourceAuthMissing > 0) {
        logger.warn(
          { sourceAuthMissing: result.sourceAuthMissing, scanned: result.scanned },
          "could not backfill codex_local managed homes because shared Codex auth is missing",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of codex_local managed homes failed");
    }));

  void trackIdleWork(reconcileBuiltInAgentsOnStartup(db as any, { skipCompany: isHeldCloudStandbyCompany(isHttpWarmStandby) })
    .then((result) => {
      if (
        result.reconciled > 0
        || result.unknown > 0
        || result.duplicates > 0
        || result.autoEnsured > 0
        || result.companyFailures > 0
      ) {
        logger.warn(
          result,
          "startup reconciliation of built-in agents complete",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of built-in agents failed");
    }));

  // Expire pending cards that older code paths left on done or cancelled
  // issues (PAP-749). Idempotent, once per start, never on a timer.
  void trackIdleWork(expirePendingInteractionsOnClosedIssues(db as any)
    .then((result) => {
      if (result.expired > 0 || result.failed > 0) {
        logger.warn(result, "expired pending interactions on closed issues");
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup sweep of pending interactions on closed issues failed");
    }));

  // Force the instance onto the Kubernetes sandbox provider when configured via
  // env (PAPERCLIP_EXECUTION_MODE=kubernetes). Runs BEFORE the heartbeat resumes
  // queued runs so the policy + managed k8s environments are in place. A bad
  // PAPERCLIP_EXECUTION_MODE / PAPERCLIP_K8S_* value throws and fails startup
  // (fail-loud) rather than silently allowing local execution.
  try {
    const policyResult = await startupTimeline.precondition("execution_policy", () => bootstrapExecutionPolicyFromEnv(db as any));
    if (policyResult) {
      logger.warn(
        {
          executionMode: policyResult.executionMode,
          companiesConfigured: policyResult.companiesConfigured,
        },
        "forced execution policy applied at startup",
      );
    }
  } catch (err) {
    logger.error({ err }, "failed to apply forced execution policy from environment");
    throw err;
  }

  // Post-boot recovery of managed environments (re-ensuring a row when its
  // plugin worker becomes ready). Shutdown stops it before the database closes,
  // and so does the startup-failure teardown: a later startup step that throws
  // must not leave an attempt writing through a closed database.
  const managedEnvironmentRecovery = createManagedEnvironmentRecovery();
  const closeDatabaseAfterStartupFailure = startupDatabase.close;
  startupDatabase.close = async () => {
    await managedEnvironmentRecovery.stop();
    await closeDatabaseAfterStartupFailure?.();
  };

  // Ensure the sandbox and plugin environments declared in the managed-config
  // document (`environments` section) before the heartbeat resumes queued runs. The
  // document already parsed fail-closed above; the ensure step itself is
  // fail-safe per entry (a degraded boot beats a fleet-wide crash loop), but
  // a contradictory deployment that also forces PAPERCLIP_EXECUTION_MODE
  // throws here and fails startup. `pluginsReady` sequences the ensure after
  // the bundled-plugin install/load pass so a declared environment never
  // activates before its provider driver is registered; the worker manager
  // additionally gates each entry on a live plugin worker (and archives the
  // row of a provider that did not come up).
  try {
    const appLocals = (app as {
      locals?: { bundledPluginsStartup?: Promise<unknown>; managedBundledPluginKeys?: readonly string[]; managedUninstalledPluginKeys?: readonly string[] };
    }).locals;
    const managedEnvironmentsResult = await startupTimeline.precondition("managed_environments", async () => {
      await appLocals?.bundledPluginsStartup;
      const retiredEnvironmentIds = await retireUninstalledPluginEnvironments(db as any, appLocals?.managedUninstalledPluginKeys ?? [], { logger })
        .catch((err) => { logger.error({ err }, "could not retire environments of uninstalled managed plugins"); return [] as string[]; });
      const result = await applyManagedEnvironments(db as any, managedConfig, {
        recovery: managedEnvironmentRecovery,
        pluginsReady: appLocals?.bundledPluginsStartup,
        autoInstalledPluginKeys: appLocals?.managedBundledPluginKeys,
        workerManager: pluginWorkerManager,
      });
      if (managedConfig) {
        await moveAgentsOffRetiredEnvironments(db as any, retiredEnvironmentIds, managedConfig, { lifecycle: createAgentLifecycle(db as any), logger })
          .catch((err) => logger.error({ err }, "could not move agents off retired environments"));
      }
      return result;
    });
    if (managedEnvironmentsResult) {
      logger.warn(managedEnvironmentsResult, "managed environments ensured from managed config");
    }
  } catch (err) {
    logger.error({ err }, "failed to apply managed environments from managed config");
    throw err;
  }

  let drainHeartbeatRunsForShutdown: ((
    signal: "SIGINT" | "SIGTERM",
    runIds?: readonly string[] | null,
  ) => Promise<unknown>) | null = null;
  let drainHeartbeatExecutionFinalizers: (() => Promise<void>) | null = null;
  let handOffNativeRunsForShutdown: ((signal: "SIGINT" | "SIGTERM") => Promise<string[]>) | null = null;
  let releaseSettledNativeProcessesForShutdown: (() => Promise<ShutdownSettledProcessRelease>) | null = null;
  let prepareHotRestartShutdown: ((signal: "SIGINT" | "SIGTERM", now?: Date, abort?: AbortSignal) => Promise<{
    skipDrain: boolean;
    drainRunIds?: string[];
  }>) | null = null;
  let heartbeatSchedulerStopped = false;
  const heartbeatSchedulerInFlight = new Set<Promise<void>>();
  const trackHeartbeatSchedulerWork = (work: Promise<unknown>) => {
    const finishIdleWork = beginIdleTrackedWork();
    let tracked: Promise<void>;
    tracked = Promise.resolve(work)
      .then(() => undefined, () => undefined)
      .finally(() => {
        heartbeatSchedulerInFlight.delete(tracked);
        finishIdleWork();
      });
    heartbeatSchedulerInFlight.add(tracked);
  };
  // Deploy overlap: once this server starts runs, an older server still serving
  // leaves new run starts to it (and starts them again if this server stops).
  // Only where servers overlap and hear each other's notifications.
  const runStartHandover = deploymentListenUrl !== null && controllerInstanceLeaseWork && config.heartbeatSchedulerEnabled
    ? createRunStartHandover({
      db: db as any,
      coordinator: deliveryWork,
      canDispatch: () => !heartbeatSchedulerStopped && !isProcessRunAdmissionClosed() && !isWarmStandby()
        && readTaskDrain(new Date()) === null,
      onResume: () => {
        if (heartbeatSchedulerStopped) return;
        trackHeartbeatSchedulerWork(accountingHeartbeat.resumeQueuedRunsAfterDrain().catch(err => {
          logger.error({ err }, "failed to resume queued runs after the newer server stopped starting them");
        }));
      },
    }) : null;
  registerRunStartHandover(runStartHandover);
  const waitForHeartbeatSchedulerIdle = async () => {
    while (heartbeatSchedulerInFlight.size > 0) {
      await Promise.allSettled([...heartbeatSchedulerInFlight]);
    }
  };
  // Queued turns that never executed do not depend on restart recovery of
  // other runs. Start them as soon as providers and adapters are loaded,
  // instead of behind every unrelated startup recovery pass. Agents with a run
  // left `running`, or a queued retry/continuation, keep waiting for the full
  // queued-run pass registered after native restart recovery below.
  if (heartbeat && config.heartbeatSchedulerEnabled && !isWarmStandby()) {
    const reattachHeartbeat = heartbeat;
    registerReattachPhaseWork(deliveryWork, db as any, {
      claim: runIds => reattachHeartbeat.recoverNativeRunsAfterRestart(new Date(), runIds),
      onEnd: summary => {
        if (!summary.gatedStarts || heartbeatSchedulerStopped) return;
        trackHeartbeatSchedulerWork(accountingHeartbeat.resumeQueuedRunsAfterDrain().catch(err => {
          logger.error({ err }, "failed to start queued runs held during the reattach phase");
        }));
      },
    });
  }
  if (heartbeat) {
    const startupHeartbeat = heartbeat;
    trackHeartbeatSchedulerWork(timeStartupRecovery("fresh_queued_runs", async () => {
      await app.locals.bundledPluginsStartup;
      const { waitForExternalAdapters } = await import("./adapters/registry.js");
      await waitForExternalAdapters();
      if (heartbeatSchedulerStopped || isIdleTaskDrainActive() || isWarmStandby() || readTaskDrain(new Date()) !== null) return;
      const result = await startupHeartbeat.resumeFreshQueuedRunsAtStartup();
      logger.info({ ...result, processUptimeMs: Math.round(process.uptime() * 1000) }, "startup dispatch of queued runs without prior execution complete");
    }).catch((err: unknown) => {
      logger.error({ err }, "startup dispatch of queued runs without prior execution failed; they remain queued for the full pass");
    }));
  }
  const skillSourceSync = skillSourceSyncService(db as any);
  const nativeHarnessBackupExpiration = nativeHarnessBackupExpirationService(db as any, {
    duty: "backups",
    dryRun: config.nativeHarnessBackupExpirationDryRun,
    closedForDays: config.nativeHarnessBackupExpirationDays,
    evidenceRetentionDays: config.nativeRunnerEvidenceRetentionDays,
    shouldContinue: () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby(),
  });
  const externalObjects = externalObjectService(db as any, {
    pluginWorkerManager,
  });

  // The retry backstop for orphan sandboxes. An acquire that rejects a
  // foreign-company insert tears the provisioned sandbox down. If that teardown
  // also fails, the acquire records a lease-less `pending_cleanup` lease row. No
  // other path releases that sandbox, so the master pending-cleanup sweep retries
  // the provider teardown and releases the orphan. The sweep runs on startup,
  // committed writes, and deadlines derived from unresolved cleanup.
  //
  // This backstop is independent of the heartbeat scheduler toggle. A leaked
  // provider sandbox costs money whether or not the instance schedules
  // heartbeats, so both the enabled and the disabled path run the sweep. A
  // disabled heartbeat scheduler must not strand a paid sandbox forever.
  //
  // The master pending-cleanup sweep is the single owner of these rows. Its
  // atomic per-attempt claim makes two overlapping sweeps safe, so the enabled
  // path can also run the sweep from the orphaned-run reaper without a second
  // teardown. The delivery coordinator owns pending-work scheduling whether
  // or not the heartbeat scheduler is enabled.
  const environmentLeaseCleanupHeartbeat = accountingHeartbeat;
  const chatCompletionDeliveries = chatCompletionDeliveryService(db as any, environmentLeaseCleanupHeartbeat);
  const connectionDeliveries = connectionIntentDeliveryService(db as any, environmentLeaseCleanupHeartbeat);
  const questionResponseDeliveries = questionResponseDeliveryService(db as any, {
    heartbeat: environmentLeaseCleanupHeartbeat,
    resolveNativeQuestion: (interaction) => deliverNativeQuestionResponse(db as any, interaction),
  });
  const externalObjectWork = externalObjects.registerRefreshWork(deliveryWork,
    () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby());
  idleDeadlineOwners.externalObjects = bindIdleDeadlineOwner(externalObjectWork.reconciliationSnapshot,
    (tx, now, owner) => externalObjects.readIdleSchedule(tx, now, owner),
    () => ({ coverage: { kind: "external_objects" } }));
  if (config.nativeHarnessBackupExpirationEnabled) {
    nativeHarnessBackupExpiration.registerCheckpointExpiration(deliveryWork);
    const backupExpirationWork = registerNativeHarnessBackupExpirationWork(deliveryWork, db as any, {
      dryRun: config.nativeHarnessBackupExpirationDryRun,
      closedForDays: config.nativeHarnessBackupExpirationDays,
    }, () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby());
    trackHeartbeatSchedulerWork(backupExpirationWork.ready);
    server.on("close", backupExpirationWork.stop);
  }
  const taskDrainExpiryWork = registerTaskDrainExpiryWork(deliveryWork, () => {
    if (heartbeatSchedulerStopped || isWarmStandby()) return;
    trackHeartbeatSchedulerWork(accountingHeartbeat.resumeQueuedRunsAfterDrain().catch(err => {
      logger.error({ err }, "failed to resume queued work after task drain expiry");
    }));
  });
  server.on("close", () => { void taskDrainExpiryWork.stop(); });
  const managedConfigRefreshWork = registerManagedConfigRefreshWork(deliveryWork, db);
  server.on("close", () => { void managedConfigRefreshWork.stop(); });
  const runEvidenceMigrationWork = registerRunEvidenceMigrationWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby(), { storageProvider: config.storageProvider });
  if (runEvidenceMigrationWork) trackHeartbeatSchedulerWork(runEvidenceMigrationWork.ready);
  const providerTraceRetentionWork = registerProviderTraceRetentionWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby());
  trackHeartbeatSchedulerWork(providerTraceRetentionWork.ready);
  server.on("close", providerTraceRetentionWork.stop);
  const toolConnectionContentDeletionWork = registerToolConnectionContentDeletionWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isWarmStandby());
  trackHeartbeatSchedulerWork(toolConnectionContentDeletionWork.ready);
  server.on("close", toolConnectionContentDeletionWork.stop);
  const googlePendingRevocationWork = registerGooglePendingRevocationWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isWarmStandby());
  trackHeartbeatSchedulerWork(googlePendingRevocationWork.ready);
  server.on("close", googlePendingRevocationWork.stop);
  const googleTechnicalInformationWork = registerGoogleTechnicalInformationWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isWarmStandby());
  trackHeartbeatSchedulerWork(googleTechnicalInformationWork.ready);
  server.on("close", googleTechnicalInformationWork.stop);
  const executionSchedule = executionControlSchedule(db);
  const workspaceRecoveryRuntime = environmentRuntimeService(db, { pluginWorkerManager });
  const nativeRunnerEvidenceRetentionWorker = config.nativeHarnessBackupExpirationEnabled
    ? registerNativeRunnerEvidenceRetentionWork(deliveryWork, db as any, {
      dryRun: config.nativeHarnessBackupExpirationDryRun,
      evidenceRetentionDays: config.nativeRunnerEvidenceRetentionDays,
    }, () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby())
    : null;
  if (nativeRunnerEvidenceRetentionWorker) trackHeartbeatSchedulerWork(nativeRunnerEvidenceRetentionWorker.ready);
  const workspaceRecoveryWork = registerWorkspaceRecoveryWork(db, deliveryWork, workspaceRecoveryRuntime,
    accountingHeartbeat.resumeRemoteStopComments, () => !heartbeatSchedulerStopped);
  // Each native cleanup quarantine is logged with its cause when created. The
  // subscription lives with the process: closes that fail during shutdown,
  // after HTTP closes, still need their cause logged.
  logNativeCleanupQuarantines(logger);
  const localLoginCleanup = localAiLoginService(db);
  const localLoginCleanupWork = registerExecutionControlWork(deliveryWork, [
    { queue: DELIVERY_QUEUES.localLoginCleanup, run: localLoginCleanup.reapExpired, next: localLoginCleanup.nextCleanupAt },
  ], () => !heartbeatSchedulerStopped);
  const unsubscribeLocalLoginCleanup = localLoginCleanup.subscribeCleanupReady(localLoginCleanupWork.wake);
  server.on("close", unsubscribeLocalLoginCleanup);
  // A retained native session close holds task input in process memory. When
  // it is released, wake deferred execution so held Retries re-evaluate.
  const unsubscribeNativeCleanupSettled = registerNativeCleanupReleaseWake(db, (error, companyId) => {
    logger.warn({ err: error, companyId }, "native cleanup release could not wake deferred execution");
  });
  server.on("close", unsubscribeNativeCleanupSettled);
  registerExecutionControlWork(deliveryWork, [
    { queue: DELIVERY_QUEUES.executionFinalization, run: () => reconcileAbandonedExecutionControl(db, new Date(), {
      startupCleanup: async scope => {
        await accountingHeartbeat.cancelRun(scope.runId, NATIVE_STARTUP_TIMEOUT_CANCELLATION_REASON);
        await acknowledgeNativeStartupCleanup(db, scope);
      },
    }), next: executionSchedule.finalization },
    { queue: DELIVERY_QUEUES.executionStatus, run: () => deliverExecutionStatuses(db), next: executionSchedule.status },
    { queue: DELIVERY_QUEUES.executionDisposition, run: () => settleUnrecoverableExecutions(db), next: executionSchedule.disposition },
    ...(heartbeat ? [
      { queue: DELIVERY_QUEUES.executionReplacement, run: () => reconcileSafeNativeReplacements(db, new Date(), { verifyStoppedSession: run => verifyStoppedNativeSessionForAutomaticReplacement(db, run) }), next: executionSchedule.replacement, onSettled: () => invalidateNativeReplacementDiscovery(db), settleEmptyWhilePaused: true },
      { queue: DELIVERY_QUEUES.executionContinuation, run: async () => {
        await deliverReconciledExecutions(db, heartbeat.wakeup);
        await deliverPendingPauseResumes(db, heartbeat.wakeup);
        await deliverBudgetResumeContinuations(db, { ...budgetResumeDelivery,
          resumeTaskRetry: (companyId, requestId) => heartbeat.resumeTaskRetry(companyId, requestId) });
      }, next: executionSchedule.continuation },
    ] : []),
  ], () => !heartbeatSchedulerStopped);

  const budgetEnforcementWorker = registerBudgetEnforcementWork(db, deliveryWork, {
    cancelWorkForScope: accountingHeartbeat.cancelBudgetScopeWork,
    deliverResumeContinuations: () => deliverBudgetResumeContinuations(db, { ...budgetResumeDelivery,
      resumeTaskRetry: (companyId, requestId) => accountingHeartbeat.resumeTaskRetry(companyId, requestId) }),
  });
  // Its stop also removes the run-status listener that wakes resume delivery.
  server.on("close", () => { void budgetEnforcementWorker.stop(); });
  const accountingWorker = registerCostAccountingWork(db, deliveryWork, accountingHeartbeat.reconcileCostAccounting);
  server.on("close", accountingWorker.stop);
  const personCommentWaitWorker = registerPersonCommentWaitWork(db, deliveryWork);
  server.on("close", personCommentWaitWorker.stop);
  skillSourceSync.start(deliveryWork);
  trackHeartbeatSchedulerWork(registerLocalSkillWork(deliveryWork, companySkillService(db)).ready);
  idleDeadlineOwners.skills = bindIdleDeadlineOwner(skillSourceSync.reconciliationSnapshot, readIdleSkillSourceSchedule,
    () => ({ coverage: { kind: "skill_sources" } }));
  skillPackageWork(db).start(deliveryWork);
  const runtimeAssetCleanup = runtimeAssetRetention(db).start(deliveryWork);
  server.on("close", () => { void runtimeAssetCleanup.stop(); });
  let unregisterTerminalWorkspaceProbe: (() => void) | undefined;
  let unsubscribeNativeResponsePresentation: (() => void) | undefined;
  let unsubscribeNativeWorkspaceFinalization: (() => void) | undefined;
  let unsubscribeRetainedNativeSessionCleanup: (() => void) | undefined;
  let unsubscribeNativeWorkspaceSyncRetention: (() => void) | undefined;
  const fastResponses = app.locals.fastResponses as ReturnType<typeof import("./services/fast-responses.js").fastResponseService>;
  const fastResponseWorker = registerFastResponseWork(deliveryWork, fastResponses);
  const deliveryWorkers = ([
    [DELIVERY_QUEUES.chatCompletion, chatCompletionDeliveries],
    [DELIVERY_QUEUES.connection, connectionDeliveries],
    [DELIVERY_QUEUES.toolAction, app.locals.toolActionDeliveries as ReturnType<typeof import("./services/tool-action-delivery.js").toolActionDeliveryService>],
  ] as const).map(([queue, service]) => deliveryWork.register(queue, {
    retryMs: config.heartbeatSchedulerIntervalMs,
    run: () => service.sweepPending(),
    hasPending: () => service.hasPending(),
    ...(queue === DELIVERY_QUEUES.chatCompletion ? { nextRunAt: chatCompletionDeliveries.nextRunAt } : {}),
    ...(queue === DELIVERY_QUEUES.connection ? { nextRunAt: connectionDeliveries.nextRunAt, pausePassiveMaintenance: true } : {}),
  }));
  deliveryWorkers.push(registerQuestionResponseDeliveryWork(deliveryWork, questionResponseDeliveries,
    deploymentListenUrl ? undefined : config.heartbeatSchedulerIntervalMs));
  // Preserve the existing task-scoped activity fast path. Claims in the
  // delivery service arbitrate with the coordinator's startup/recovery sweep.
  const unsubscribeChatCompletions = subscribeAllCompanyLiveEvents(event => {
    if (isWarmStandby() || heartbeatSchedulerStopped) return;
    const runStarted = event.type === "heartbeat.run.queued" || (event.type === "heartbeat.run.status" && event.payload.status === "running");
    if (runStarted && typeof event.payload.runId === "string") {
      trackHeartbeatSchedulerWork(chatCompletionDeliveries.noteRunStarted(event.payload.runId)
        .catch(err => logger.error({ err }, "chat check-in scheduling failed")));
      return;
    }
    if (event.type !== "activity.logged" || typeof event.payload.entityId !== "string") return;
    trackHeartbeatSchedulerWork((event.payload.action === "issue.updated" && !isIdleTaskDrainActive()
      ? chatCompletionDeliveries.sweepPending({ companyId: event.companyId, taskId: event.payload.entityId })
      : event.payload.action === "issue.comment_added" && event.payload.actorType === "user"
        ? chatCompletionDeliveries.notePersonWrote({ companyId: event.companyId, taskId: event.payload.entityId })
        : chatCompletionDeliveries.noteProgress(event.payload.entityId))
      .catch(err => logger.error({ err }, "post-commit chat completion delivery failed")));
  });
  server.on("close", unsubscribeChatCompletions);
  const cleanupInspectionRuntime = environmentRuntimeService(db as any, { pluginWorkerManager });
  const environmentCustomImages = environmentCustomImageService(db as any, { pluginWorkerManager });
  const historicalCleanup = historicalCleanupVerificationService(db as any, {
    inspectLease: lease => cleanupInspectionRuntime.inspectLeaseResource(lease.id),
    inspectSetup: setup => environmentCustomImages.inspectSetupResource(setup),
  });
  const runEnvironmentLeaseCleanupSweep = async (backoffMs: number) => {
    const result = await environmentLeaseCleanupHeartbeat.sweepPendingCleanupLeases({ backoffMs });
    if (result.destroyed > 0 || result.capped > 0) {
      logger.info(result, "environment lease cleanup retried sandbox teardowns");
    }
  };
  const startEnvironmentCleanup = async () => {
    const worker = registerEnvironmentCleanupWork(db, deliveryWork, {
      sweepPending: runEnvironmentLeaseCleanupSweep,
      historical: isCloudManagedInstance() ? historicalCleanup : undefined,
      canRun: () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
      minimumSpacingMs: config.heartbeatSchedulerIntervalMs,
    });
    server.on("close", worker.stop);
    await worker.ready;
  };
  const githubConnectionEvents = githubConnectionEventService(db as any, {
    wakeup: environmentLeaseCleanupHeartbeat.wakeup,
  });
  const tools = toolAccessService(db as any, {
    deploymentMode: config.deploymentMode,
    deploymentExposure: config.deploymentExposure,
    trustedLocalStdioRuntimeHost: process.env.PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST
      ?? process.env.PAPERCLIP_TOOL_RUNTIME_TRUSTED_HOST
      ?? null,
  });
  const githubCanRun = () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped;
  const githubEventWorker = registerGitHubConnectionEventWork(db, deliveryWork, githubConnectionEvents, githubCanRun);
  const githubContinuityWorker = registerGitHubConnectionContinuityWork(db, deliveryWork, tools, githubCanRun);
  server.on("close", () => { void githubEventWorker.stop(); void githubContinuityWorker.stop(); });
  server.on("close", registerGitHubBotCloudSetupPoller(db, async () => {
    if (githubCanRun()) await githubConnectionEvents.pollOnce({ forSetup: true });
  }));

  // A queue's first pass scales with saved backlog and can wait on outside
  // services, so none of them holds readiness: on a busy instance these passes
  // took longer than a deploy's whole health-check window and the replacement
  // server was killed before it reported ready. Each queue owns its work, is
  // woken by commits and retries on its own schedule; a first pass that ends
  // after ready is the same as any later pass. Requests are already served
  // while they run, and shutdown and idle sleep wait for them as tracked work.
  trackHeartbeatSchedulerWork(startupTimeline.background("tool_reviews", () => timeStartupRecovery("tool_reviews", async () => {
    if (config.heartbeatSchedulerEnabled) {
      await registerToolReviewExpiryWork(deliveryWork, app.locals.toolGateway,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready;
    } else {
      await app.locals.toolGateway.sweepExpiredActionReviews();
    }
    if (config.heartbeatSchedulerEnabled) {
      await registerToolReviewRecoveryWork(deliveryWork, app.locals.toolGateway,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready;
    } else {
      await app.locals.toolGateway.recoverApprovedActionReviews();
    }
    if (config.heartbeatSchedulerEnabled) {
      await registerToolReviewInterruptionWork(deliveryWork, app.locals.toolGateway,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready;
    } else {
      await app.locals.toolGateway.settleInterruptedActionReviews();
    }
    return config.heartbeatSchedulerEnabled
      ? registerToolReviewProjectionWork(deliveryWork, { sweep: app.locals.toolGateway.repairActionReviewProjections, companies: app.locals.toolGateway.actionReviewProjectionCompanies },
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready
      : app.locals.toolGateway.repairActionReviewProjections();
  }).catch((err: unknown) => logger.error({ err }, "startup tool review recovery failed"))));
  trackHeartbeatSchedulerWork(startupTimeline.background("gateway_sessions", () => timeStartupRecovery("gateway_sessions", () => config.heartbeatSchedulerEnabled
    ? registerGatewayCredentialExpiryWork(deliveryWork, app.locals.toolGateway,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready
    : app.locals.toolGateway.cleanupExpiredSessions()).catch((err: unknown) => logger.error({ err }, "startup gateway token cleanup failed"))));
  // Provider tasks outlive calls, restarts, and deploys; polling resumes from
  // the rows. Tool calls create tasks whether or not heartbeats are scheduled,
  // so recovery always runs; only waking an agent needs the scheduler.
  trackHeartbeatSchedulerWork(startupTimeline.background("mcp_tasks", () => timeStartupRecovery("mcp_tasks", () =>
    registerMcpTaskWork(deliveryWork, app.locals.toolGateway, heartbeat,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready)
    .catch((err: unknown) => logger.error({ err }, "startup provider task recovery failed"))));
  trackHeartbeatSchedulerWork(startupTimeline.background("delivery_workers", () => timeStartupRecovery("delivery_workers",
    () => Promise.all([budgetEnforcementWorker, accountingWorker, personCommentWaitWorker, fastResponseWorker, ...deliveryWorkers].map(worker => worker.ready)))));
  trackHeartbeatSchedulerWork(startupTimeline.background("github_connections",
    () => Promise.all([githubEventWorker.ready, githubContinuityWorker.ready])));

  const reapStartupOrphanedRuns = async (recoveryHeartbeat: typeof accountingHeartbeat) => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const result = await timeStartupRecovery("orphan_reaping", () => recoveryHeartbeat.reapOrphanedRuns({
          startupFencingOnly: true,
        }));
        logger.info(
          { reaped: result.reaped, runIds: result.runIds },
          "startup reap of orphaned heartbeat runs complete",
        );
        setStartupOrphanRecoveryState({ status: "complete" });
        return;
      } catch (err) {
        lastError = err;
        if (attempt < 2) logger.warn({ err, attempt }, "startup reap failed, retrying");
      }
    }
    logger.error({ err: lastError }, "startup reap of orphaned heartbeat runs failed after retry");
    throw lastError;
  };

  if (!heartbeat) {
    const heartbeatSchedulingSuppression = await startupTimeline.precondition("scheduling_suppression", () => accountingHeartbeat.resolveSchedulingSuppression());
    if (heartbeatSchedulingSuppression.suppressed) {
      const reason = heartbeatSchedulingSuppression.reason ?? "unknown";
      setStartupOrphanRecoveryState({ status: "suppressed", reason });
      logger.warn({ reason }, "startup orphan recovery suppressed for this runtime instance");
    } else {
      await startupTimeline.precondition("plugin_workers", () => timeStartupRecovery("plugin_workers", () => app.locals.bundledPluginsStartup));
      await startupTimeline.precondition("orphan_reaping", () => reapStartupOrphanedRuns(accountingHeartbeat));
    }
    // Residual recovery can resume a native execution even when periodic
    // scheduling is disabled. Shutdown must drain and hand off that work
    // before closing the database, just as it does for the scheduler service.
    drainHeartbeatRunsForShutdown = (signal, runIds) => (
      accountingHeartbeat.drainLocallyOwnedRunsForShutdown(signal, new Date(), runIds)
    );
    drainHeartbeatExecutionFinalizers = () =>
      accountingHeartbeat.drainActiveRunExecutions();
    handOffNativeRunsForShutdown = signal => accountingHeartbeat.handOffNativeRunsForShutdown(signal);
    releaseSettledNativeProcessesForShutdown = () => releaseOwnedSettledNativeRunProcessesAtShutdown(db as any);
    prepareHotRestartShutdown = accountingHeartbeat.prepareHotRestartShutdown;
  }

  if (heartbeat) {
    const secretProposals = createSecretProposalsService(db as any);
    const decisionExecutor = decisionService(db as any, decisionServiceOptions);
    const retentionExecutor = decisionRetentionService(db as any, {
      notifyOriginAgent: createDecisionRetentionNotifyOriginAgent(heartbeat.wakeup),
    });
    drainHeartbeatRunsForShutdown = (signal, runIds) => (
      heartbeat.drainRunningRunsForShutdown(signal, new Date(), runIds)
    );
    drainHeartbeatExecutionFinalizers = () =>
      heartbeat.drainActiveRunExecutions();
    handOffNativeRunsForShutdown = signal => heartbeat.handOffNativeRunsForShutdown(signal);
    releaseSettledNativeProcessesForShutdown = () => releaseOwnedSettledNativeRunProcessesAtShutdown(db as any);
    prepareHotRestartShutdown = heartbeat.prepareHotRestartShutdown;
    const routines = routineService(db as any, { pluginWorkerManager });
    const issues = issueService(db as any);
    const mergedPullRequestConfirmations = issueThreadInteractionService(db as any, {
      wakeup: heartbeat.wakeup,
    });
    const terminalWorkspaces = executionWorkspaceService(db as any, {
      destroyRemoteWorkspaceLease: input => cleanupInspectionRuntime.destroyRemoteWorkspaceLease(input),
      pluginWorkerManager,
      gitCacheExpirationEnabled: config.gitCacheExpirationEnabled,
      gitBaseExpirationEnabled: config.gitBaseExpirationEnabled,
      gitCacheExpirationDryRun: config.gitCacheExpirationDryRun,
      isolatedSourceRehomeEnabled: config.isolatedSourceRehomeEnabled,
      isolatedSourceRehomeDryRun: config.isolatedSourceRehomeDryRun,
      nestedCloneMigrationEnabled: config.nestedCloneMigrationEnabled,
      nestedCloneMigrationDryRun: config.nestedCloneMigrationDryRun,
      gitRestorePoints: config.gitRestorePointsEnabled ? {
        storage: storageService,
        terminalDelayMs: config.gitRestorePointTerminalDelayDays * 24 * 60 * 60 * 1000,
        idleMs: config.gitRestorePointIdleDays > 0 ? config.gitRestorePointIdleDays * 24 * 60 * 60 * 1000 : null,
        keyDurable: config.storageProvider !== "s3" || Boolean(process.env.PAPERCLIP_SECRETS_MASTER_KEY?.trim()),
      } : undefined,
      taskDirectoryRetention: config.taskDirectoryRetentionEnabled ? {
        dryRun: config.taskDirectoryRetentionDryRun,
        terminalDelayMs: config.gitRestorePointTerminalDelayDays * 24 * 60 * 60 * 1000,
        orphanGraceMs: config.taskDirectoryOrphanGraceDays * 24 * 60 * 60 * 1000,
      } : undefined,
      workspaceReaperCooldownDays: config.workspaceReaperCooldownDays,
      workspaceCompactionDelayMs: config.workspaceCompactionDelayHours === null
        ? null
        : config.workspaceCompactionDelayHours * 60 * 60 * 1000,
      pluginWorkspaceIdleExpirationMs: config.pluginWorkspaceIdleExpirationDays > 0
        ? config.pluginWorkspaceIdleExpirationDays * 24 * 60 * 60 * 1000
        : null,
      pluginWorkspaceIdlePrunePerSweep: config.pluginWorkspaceIdlePrunePerSweep,
      terminalWorkspaceInspectionBackoffMs: TERMINAL_WORKSPACE_RETRY_MS,
    });
    registerMergeConfirmationWork(deliveryWork, mergedPullRequestConfirmations,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
    const gitRestorePointWorker = registerGitRestorePointWork(deliveryWork, gitRestorePointRetentionService(db as any, {
      storage: storageService,
      retentionDays: config.gitRestorePointRetentionDays,
      beforeExpire: (restorePoint) => markGitRestorePointExpired(db as any, restorePoint),
    }), (result) => {
      if (result.abandoned > 0 || result.expired > 0 || result.orphaned > 0 || result.deleted > 0 || result.failed > 0) {
        logger.info(result, "git restore point retention");
      }
    });
    registerRemoteWorkspaceSnapshotRetentionWork(deliveryWork,
      remoteWorkspaceSnapshotRetentionService(db as any, { storage: storageService }), result => {
        if (result.deleted || result.failed) logger.info(result, "remote workspace snapshot retention");
      });
    if (config.nativeWorkspaceSyncRetentionEnabled) {
      unsubscribeNativeWorkspaceSyncRetention = registerNativeWorkspaceSyncRetentionWork(deliveryWork, nativeWorkspaceSyncRetentionService(db as any, {
        retentionDays: config.nativeWorkspaceSyncRetentionDays,
        dryRun: config.nativeWorkspaceSyncRetentionDryRun,
      }), {
        shouldContinue: () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby(),
        onResult: (result) => {
          if (result.candidates > 0 || result.leftoversRemoved > 0 || result.failed > 0) {
            logger.info({ ...result, dryRun: config.nativeWorkspaceSyncRetentionDryRun }, "native workspace sync retention");
          }
        },
      }).unsubscribe;
    }
    let lastTerminalWorkspaceSkipLogAt = 0;
    const terminalWorkspaceWorker = registerTerminalWorkspaceWork(deliveryWork, {
      ...terminalWorkspaces,
      terminalWorkspaceWorkSettled: (hints, options) => {
        terminalWorkspaces.terminalWorkspaceWorkSettled?.(hints, options);
        gitRestorePointWorker.issuesChanged();
      },
      sweepTerminalWorkspaces: async (limit, signal, options) => {
        const result = await terminalWorkspaces.sweepTerminalWorkspaces(limit, signal, options);
        if (result.archived > 0 || result.cleanupFailed > 0 || result.compacted > 0 || result.compactionFailed > 0) {
          logger.info(result, "terminal issue workspace reaper changed workspace state");
        } else if (result.checked > 0 && Date.now() - lastTerminalWorkspaceSkipLogAt >= 10 * 60 * 1000) {
          lastTerminalWorkspaceSkipLogAt = Date.now();
          logger.info(result, "terminal issue workspace reaper skipped all candidates");
        }
        return result;
      },
    }, () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
    unregisterTerminalWorkspaceProbe = registerIdleLocalWorkProbe(() => terminalWorkspaceWorker.hasUnrecoveredWork() ? "present" : "none");
    trackHeartbeatSchedulerWork(startupTimeline.background("terminal_workspaces", () => terminalWorkspaceWorker.ready));

    const adapterLoginReaper = createDeviceLoginReaper({
      store: createDbAdapterAuthSessionStore(db as any),
      runtime: createProductionLoginSessionReaperRuntime({
        db: db as any,
        environmentRuntime: environmentRuntimeService(db as any, { pluginWorkerManager }),
      }),
    });
    const logAdapterLoginReaperResult = (
      result: Awaited<ReturnType<typeof adapterLoginReaper.sweep>>,
    ) => {
      if (
        result.expiredTimedOut > 0 ||
        result.cleanupCleared > 0 ||
        result.orphanLeasesDeleted > 0 ||
        result.cleanupPendingRemaining > 0
      ) {
        logger.info(result, "adapter login reaper swept login sessions");
      }
    };

    const setupTokenReaper = createProductionSetupTokenReaper({
      db: db as any,
      environmentRuntime: environmentRuntimeService(db as any, { pluginWorkerManager }),
      log: (line) => logger.info(line),
    });
    const logSetupTokenReaperResult = (
      result: Awaited<ReturnType<typeof setupTokenReaper.sweep>>,
    ) => {
      if (result.released > 0 || result.failed > 0) {
        logger.info(result, "setup-token login reaper cleared records");
      }
    };

    const worktreeRunExecutionActivation = await startupTimeline.precondition("worktree_run_execution", () => resolveWorktreeRunExecutionActivationState({
      getExperimental: () => instanceSettingsService(db).getExperimental(),
    }));
    logger.info(
      {
        state: worktreeRunExecutionActivation.armed ? "armed" : "disarmed",
        cutoff: worktreeRunExecutionActivation.cutoff,
      },
      "worktree run-execution cutoff state",
    );
    const heartbeatSchedulingSuppression = await startupTimeline.precondition("scheduling_suppression", () => heartbeat.resolveSchedulingSuppression());

    // Reap orphaned runs before timer ticks start so wakeups cannot coalesce
    // into a dead "running" row during startup recovery.
    if (heartbeatSchedulingSuppression.suppressed) {
      setStartupOrphanRecoveryState({ status: "suppressed", reason: heartbeatSchedulingSuppression.reason ?? "unknown" });
      logger.warn(
        { reason: heartbeatSchedulingSuppression.reason },
        "heartbeat scheduling suppressed for this runtime instance",
      );
    } else {
      const startupHeartbeatRecovery = (async () => {
        // Legacy remote recovery releases sandbox leases. Wait for provider
        // workers before cleanup or retry admission, including unmanaged installs.
        await timeStartupRecovery("plugin_workers", () => app.locals.bundledPluginsStartup);
        try {
          const nativeRecovery = await timeStartupRecovery("native_recovery", () => heartbeat.recoverNativeRunsAfterRestart(new Date(), undefined, { skipDelegatedWork: true }));
          if (nativeRecovery.dispositions.length > 0) {
            logger.info(
              {
                restartKind: nativeRecovery.restartKind,
                claims: nativeRecovery.claims.map((claim) => ({
                  runId: claim.runId,
                  disposition: claim.kind,
                  controllerGeneration: claim.controllerGeneration,
                })),
                awaitingEvidenceRunIds:
                  nativeRecovery.awaitingEvidenceRunIds,
                blockedRunIds: nativeRecovery.blockedRunIds,
              },
              "startup native runner restart recovery classified",
            );
          }
        } catch (err) {
          logger.error(
            { err },
            "startup native runner restart recovery failed closed",
          );
          throw err;
        }
        try {
          const hotRestart = await timeStartupRecovery("hot_restart", () => heartbeat.reconcileHotRestartAdoption());
          if (hotRestart.mode === "reported") {
            logger.info(
              hotRestart,
              "startup hot-restart adoption reconciliation complete",
            );
          }
        } catch (err) {
          logger.error(
            { err },
            "startup hot-restart adoption reconciliation failed - startup orphan recovery remains authoritative",
          );
        }

        await reapStartupOrphanedRuns(heartbeat);

        const recoveredGoalActions = await timeStartupRecovery("goal_actions", () => heartbeat.recoverPendingSessionGoalActions()).catch(err => {
          logger.error({ err }, "startup session-goal action recovery failed");
          return { enqueued: 0, invalid: 0 };
        });
        if (
          recoveredGoalActions.enqueued > 0 ||
          recoveredGoalActions.invalid > 0
        ) {
          logger.warn(
            recoveredGoalActions,
            "startup session-goal action outbox recovery reconciled pending controls",
          );
        }
        const recoveredGoals = await timeStartupRecovery("active_goals", () => heartbeat.recoverActiveSessionGoals()).catch(err => {
          logger.error({ err }, "startup active session-goal recovery failed");
          return { enqueued: 0 };
        });
        if (recoveredGoals.enqueued > 0) {
          logger.warn(
            recoveredGoals,
            "startup session-goal recovery resumed durable agent goals",
          );
        }
      })().catch((err) => {
        logger.error({ err }, "startup heartbeat recovery failed");
        throw err;
      });
      trackHeartbeatSchedulerWork(startupHeartbeatRecovery);
      // Adoption of old runs and the gates that can refuse a start finish
      // before this server takes over (see the comment below).
      await startupTimeline.precondition("native_recovery", () => startupHeartbeatRecovery);
    }
    startupTimeline.mark("native_recovery");

    // The first passes of the periodic recovery queues below (residual
    // recovery, the full queued-run dispatch, watchdogs, native settlement)
    // scale with saved work: minutes on a busy workspace. They need not finish
    // before the server serves requests correctly, so they run as tracked
    // scheduler work without delaying readiness:
    // - Every gate that can refuse a start (the volume-free data gate, native
    //   recovery failing closed) and the adoption of old runs (native recovery,
    //   hot-restart adoption) still complete before ready.
    // - Each queue is the owner of its work and is already retried, woken by
    //   commits, and re-run on its deadline; a first pass that finishes after
    //   ready is the same as any later pass.
    // - Until the queued-run pass finishes, a queued turn still says it waits
    //   for the server to finish recovery (see startup-recovery-state.ts).
    // - Idle sleep stays blocked while the passes run (tracked work), and
    //   shutdown waits for them like any scheduler work.
    const runStartupRecoveryPasses = async () => {
      if (!config.heartbeatSchedulerEnabled) return;
      // Each pass is isolated: one that throws is logged and the passes after
      // it still run. A pass's queue stays registered and retries on its own
      // schedule (retry interval, deadlines, commit wakes).
      const pass = async <T>(name: string, work: () => Promise<T>) => {
        if (heartbeatSchedulerStopped) return;
        try { return await work(); }
        catch (err) { logger.error({ err, startupRecoveryPass: name }, "startup recovery pass failed; its queue retries on its own schedule"); }
      };
      const queuedRunPass = pass("RunDispatch", async () => {
        try {
          const work = heartbeat.registerQueuedRunDispatchWork(deliveryWork,
            () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
          await work.ready;
          startupTimeline.mark("queued_run_pass");
          logger.info({ processUptimeMs: Math.round(process.uptime() * 1000) }, "startup queued-run dispatch pass complete");
          return work;
        } finally {
          setStartupQueuedRunPassPending(false);
        }
      });
      await pass("ResidualRecovery", () => heartbeat.registerResidualRecoveryWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
    // Report-only ownership reconciliation (durable ownership plan, Phase 1).
    // Its first pass runs in the background so it never delays readiness.
      void registerOwnershipReconciliationWork(db as any, deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
      { enabled: async () => !(await heartbeat.resolveSchedulingSuppression()).suppressed }).ready
      .catch(err => logger.warn({ err }, "ownership reconciliation report pass failed"));
      await pass("ActiveRunSilence", () => heartbeat.registerActiveRunSilenceWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await pass("IssueStateRecovery", async () => {
        const work = heartbeat.registerIssueStateRecoveryWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
        idleDeadlineOwners.watchdogs = bindIdleDeadlineOwner(work.watchdogs.reconciliationSnapshot,
          heartbeat.readIdleWatchdogSchedule, () => ({ coverage: { kind: "watchdogs" } }));
        await work.ready;
      });
      await pass("DeferredReceipt", () => heartbeat.registerDeferredReceiptWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
    // A connected conversation's Retry needs the chat callback createApp registered.
      await pass("ProviderLimitResume", () => heartbeat.registerProviderLimitResumeWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
      () => budgetResumeDelivery.prepareChatRetry).ready);
      const retryDispatch = await pass("ScheduledRetryDispatch", async () => {
        const retries = heartbeat.registerScheduledRetryDispatchWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
        idleDeadlineOwners.retries = bindIdleDeadlineOwner(retries.reconciliationSnapshot, readIdleRetrySchedule,
          snapshot => ({ coverage: { kind: "scheduled_retries", runIds: snapshot.runIds, wakeIds: snapshot.wakeIds }, issueWaits: snapshot.issueWaits }));
        await retries.ready;
        return retries;
      });
      const runDispatchWork = await queuedRunPass;
      if (runDispatchWork && retryDispatch && runStartHandover) await pass("RunStartHandover", async () => {
        await runStartHandover.begin()
          .catch(err => logger.warn({ err }, "could not record that this server starts runs; an older server keeps starting them"));
        if (runStartHandover.isHandingOver()) {
          retryDispatch.wake();
          runDispatchWork.wake();
        }
      });
      await pass("ScheduledRetryCancellation", () => heartbeat.registerScheduledRetryCancellationWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);

      await pass("CapturedInstructionCommit", () => heartbeat.registerCapturedInstructionCommitWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("InstructionDirectoryCleanup", () => heartbeat.registerInstructionDirectoryCleanupWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("NativeWorkspaceFinalization", async () => {
        const worker = heartbeat.registerNativeWorkspaceFinalizationWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        unsubscribeNativeWorkspaceFinalization = worker.stop;
        server.on("close", worker.stop);
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("RetainedNativeSessionCleanup", async () => {
        const worker = heartbeat.registerRetainedNativeSessionCleanupWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        unsubscribeRetainedNativeSessionCleanup = worker.stop;
        server.on("close", worker.stop);
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("ExternalConversationSettlement", async () => {
        const worker = heartbeat.registerExternalConversationSettlementWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeRecoveryNotice", async () => {
        const worker = heartbeat.registerNativeRecoveryNoticeWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeEnvironmentSettlement", async () => {
        const worker = heartbeat.registerNativeEnvironmentSettlementWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeRunProjection", async () => {
        const worker = heartbeat.registerNativeRunProjectionWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeResultCommit", async () => {
        const worker = heartbeat.registerNativeResultCommitWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeStatusReassessment", () => heartbeat.registerNativeStatusReassessmentWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("NativeReviewResponse", () => heartbeat.registerNativeReviewResponseWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("NativeResponsePresentation", async () => {
        const worker = heartbeat.registerNativeResponsePresentationWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        unsubscribeNativeResponsePresentation = worker.stop;
        server.on("close", worker.stop);
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativePendingEffect", () => heartbeat.registerNativePendingEffectWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("UnsafeWorkspaceExport", () => heartbeat.registerUnsafeWorkspaceExportWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("AutomaticCompletionReview", () => heartbeat.registerAutomaticCompletionReviewWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("ObsoletePolicyReview", () => heartbeat.registerObsoletePolicyReviewWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("CancelledWorkspacePreservation", () => heartbeat.registerCancelledWorkspacePreservationWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("StoppedInstructionCollection", () => heartbeat.registerStoppedInstructionCollectionWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
    startupTimeline.mark("recovery_passes");
    };

    const runStartupHousekeeping = async () => {
      const step = (name: string, work: () => Promise<unknown>) =>
        work().catch((err: unknown) => {
          logger.error({ err, startupStep: name }, "startup housekeeping step failed");
        });
      await step("plugin_availability_notifications", async () => registerPluginAvailabilityDelivery(
        db,
        deliveryWork,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby(),
        {
          pluginWorkerManager,
        },
      )?.ready);
      await step("secret_proposal_expiry", () => registerSecretProposalExpiryWork(deliveryWork, secretProposals,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await step("custom_image_setup_cleanup", () => registerCustomImageCleanupWork(deliveryWork, environmentCustomImages,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
        config.heartbeatSchedulerIntervalMs).ready);
      await step("tool_connection_health", () => registerToolConnectionHealthWork(deliveryWork, tools.scheduledHealth,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("decision_continuation_worker", () => registerDecisionContinuationWork(deliveryWork, decisionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("decision_expiry_worker", () => registerDecisionExpiryWork(deliveryWork, decisionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("decision_effect_recovery_worker", () => registerDecisionEffectRecoveryWork(deliveryWork, decisionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("decision_target_worker", () => registerDecisionTargetWork(deliveryWork, decisionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      const loginSchedule = loginCleanupSchedule(db, config.heartbeatSchedulerIntervalMs);
      await step("login_cleanup_workers", () => registerLoginCleanupWork(deliveryWork, [
        { queue: DELIVERY_QUEUES.adapterLoginCleanup, run: () => adapterLoginReaper.sweep().then(logAdapterLoginReaperResult), next: loginSchedule.adapter },
        { queue: DELIVERY_QUEUES.setupTokenCleanup, run: () => setupTokenReaper.sweep().then(logSetupTokenReaperResult), next: loginSchedule.setupToken, retryDelayMs: setupTokenReaper.retryDelayMs },
      ], () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped, config.heartbeatSchedulerIntervalMs).ready);
      // Retry any orphan sandbox teardown left by a failed acquire before a
      // server restart, so a leaked sandbox does not stay allocated.
      await step("environment_lease_cleanup", startEnvironmentCleanup);
      await step("archive_notification_worker", () => registerDecisionArchiveDeliveryWork(deliveryWork, retentionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("approval_queue_seeding", () => registerApprovalQueueSeedingWork(deliveryWork, approvalQueueSeedingService(db as any),
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      // Once per start, not a recurring scan: clear agent setup checklists a day past expiry.
      await step("agent_setup_progress_cleanup", () => agentSetupProgressService(db).sweepExpired());
      await step("approval_retention", () => registerApprovalRetentionWork(deliveryWork, approvalRetentionService(db as any),
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("join_request_retention", () => registerJoinRequestRetentionWork(deliveryWork, joinRequestRetentionService(db as any),
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("attention_retention", () => registerAttentionRetentionWork(deliveryWork, attentionRetentionService(db as any),
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("decision_prioritization", () => {
        const work = registerDecisionPrioritizationWork(deliveryWork, db as any);
        return Promise.all([work.scoringWorker.ready, work.distillationWorker.ready]);
      });
    };

    const startHeartbeatScheduler = () => {
      if (isCloudManagedInstance()) {
        const status = registerRoutineExecutionStatusWork(deliveryWork, routineExecutionStatusService(db as any),
          () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
        trackHeartbeatSchedulerWork(status.ready);
      }
      const coordIssues = issueService(db as any);
      const coordDeadlines = coordinationDeadlinesService(db as any, {
        heartbeat,
        checkIssueReady: async (issueId) =>
          (await coordIssues.getDependencyReadiness(issueId)).isDependencyReady,
        dispatchRoutineBatch: async ({ routineId, payload, idempotencyKey }) => {
          const run = await routines.runRoutine(routineId, {
            source: "api",
            payload,
            idempotencyKey,
          });
          if (run.status === "failed") {
            throw new RoutineBatchRunFailedError(
              run.failureReason ?? "Routine event-trigger batch run failed",
            );
          }
        },
      });
      const issueTimersSvc = issueTimerService(db);
      const scheduled = registerScheduledWork(deliveryWork, {
        retryMs: config.heartbeatSchedulerIntervalMs,
        tickAgentTimers: async signal => {
          const result = await heartbeat.tickAgentTimers(new Date(),
            () => !signal.aborted && readTaskDrain(new Date()) === null && !isWarmStandby() && !heartbeatSchedulerStopped);
          if (result.enqueued > 0) logger.info({ ...result }, "heartbeat timer tick enqueued runs");
        },
        canRun: () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
        nextAgentTimerAt: () => heartbeat.nextAgentTimerAt(),
        nextIssueMonitorAt: () => heartbeat.nextIssueMonitorAt(),
        tickIssueMonitors: signal => heartbeat.tickIssueMonitors(new Date(),
          () => !signal.aborted && !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped),
        nextIssueTimerAt: () => issueTimersSvc.nextDueTimerAt(),
        tickIssueTimers: signal => issueTimersSvc.tickDueTimers(
          (agentId, opts) => heartbeat.wakeup(agentId, opts),
          new Date(),
          () => !signal.aborted && !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
        ).then(result => {
          if (result.triggered > 0) logger.info({ ...result }, "issue timer tick enqueued runs");
        }),
        nextRoutineRunAt: () => routines.nextScheduledTriggerAt(),
        tickRoutines: signal => routines.tickScheduledTriggers(new Date(),
          () => !signal.aborted && !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).then(result => {
          if (result.triggered > 0) logger.info({ ...result }, "routine scheduler tick enqueued runs");
        }),
        nextCoordinationDeadlineAt: () => coordDeadlines.nextDeadlineAt(),
        tickCoordinationDeadlines: signal => coordDeadlines.tickDeadlines(new Date(),
          () => !signal.aborted && !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).then(result => {
          if (result.evaluatedRequirements > 0 || result.flushedTriggers > 0) {
            logger.info({ ...result }, "coordination deadlines tick completed");
          }
        }),
      });
      idleDeadlineOwners.quota = bindIdleDeadlineOwner(scheduled.monitors.reconciliationSnapshot, readIdleQuotaSchedule,
        snapshot => ({ issueWaits: snapshot.issueWaits }));
      if (scheduled.coordination) {
        idleDeadlineOwners.coordination = bindIdleDeadlineOwner(
          scheduled.coordination.reconciliationSnapshot,
          readIdleCoordinationSchedule,
          () => ({ coverage: { kind: "coordination_deadlines" } }),
        );
      }
      trackHeartbeatSchedulerWork(Promise.all([
        scheduled.timers.ready,
        scheduled.monitors.ready,
        ...(scheduled.issueTimers ? [scheduled.issueTimers.ready] : []),
        scheduled.routines.ready,
        ...(scheduled.coordination ? [scheduled.coordination.ready] : []),
      ]));
    };
    // Wait for recovery passes before housekeeping and the scheduler.
    // A pass that fails is logged and the passes after it, the
    // housekeeping and the scheduler still run, as after a failed housekeeping
    // step. A queue whose first pass failed stays registered and retries.
    setStartupQueuedRunPassPending(true);
    trackHeartbeatSchedulerWork(runStartupRecoveryPasses()
      .catch((err: unknown) => { logger.error({ err }, "startup recovery passes failed; their queues retry on their own schedule"); })
      .finally(() => setStartupQueuedRunPassPending(false))
      .then(() => {
        startupTimeline.log("startup recovery passes complete");
        return runStartupHousekeeping();
      })
      .then(() => {
        if (!heartbeatSchedulerStopped) startHeartbeatScheduler();
      }));
  } else {
    // Disabling periodic heartbeat scheduling does not disable crash recovery.
    // Startup fencing persists active environment leases as release deferrals;
    // residual recovery is their durable, notification-driven consumer.
    trackHeartbeatSchedulerWork(startupTimeline.background("residual_recovery", () =>
      accountingHeartbeat.registerResidualRecoveryWork(deliveryWork,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready));
    // Residual recovery can resume native sessions in this mode. Their
    // result-bearing copy-back retries need the same durable owner without
    // re-enabling periodic scheduling or queued-run dispatch.
    const nativeWorkspaceFinalization = accountingHeartbeat.registerNativeWorkspaceFinalizationWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
    unsubscribeNativeWorkspaceFinalization = nativeWorkspaceFinalization.stop;
    server.on("close", nativeWorkspaceFinalization.stop);
    trackHeartbeatSchedulerWork(startupTimeline.background("native_workspace_finalization", () =>
      nativeWorkspaceFinalization.ready));
    // Workspace finalization notifies the result-commit lane after a successful
    // copy-back. Keep that consumer alive as well, without re-enabling periodic
    // scheduling or queued-run dispatch.
    const nativeResultCommit = accountingHeartbeat.registerNativeResultCommitWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
    trackHeartbeatSchedulerWork(startupTimeline.background("native_result_commit", () =>
      nativeResultCommit.ready));
    // A failed acquire can also leak a paid provider sandbox, so keep the
    // pending_cleanup worker and its deadlines independent of the scheduler.
    trackHeartbeatSchedulerWork(startupTimeline.background("environment_lease_cleanup", startEnvironmentCleanup));
  }
  
  let idleWakeBackup: Promise<void> | null = null;
  if (config.databaseBackupEnabled) {
    const backupIntervalMs = config.databaseBackupIntervalMinutes * 60 * 1000;

    logger.info(
      {
        intervalMinutes: config.databaseBackupIntervalMinutes,
        retentionSource: "instance-settings-db",
        backupDir: config.databaseBackupDir,
      },
      "Automatic database backups enabled",
    );
    // The final pre-sleep dump remains on the volume throughout sleep. Take
    // a fresh backup on restart before idle eligibility is enabled, including
    // after rollback of the opt-in flag. Failure retains the marker for retry.
    // A dump grows with the database, so it holds idle eligibility, not
    // readiness.
    if (!isWarmStandby() && existsSync(idleBackupWakeMarker(config.databaseBackupDir))) {
      idleWakeBackup = startupTimeline.background("idle_wake_backup", () => runServerDatabaseBackup("scheduled").catch(() => {}));
      trackHeartbeatSchedulerWork(idleWakeBackup);
    }
    trackHeartbeatSchedulerWork(startupTimeline.background("database_backups", () => registerDatabaseBackupWork(deliveryWork, {
      intervalMs: backupIntervalMs,
      run: () => runServerDatabaseBackup("scheduled"),
    }).ready));
  }
  
  // Wait for external adapters to finish loading before accepting requests.
  // Without this, adapter type validation (assertKnownAdapterType) would
  // reject valid external adapter types during the startup loading window.
  await startupTimeline.precondition("external_adapters", async () => {
    const { waitForExternalAdapters } = await import("./adapters/registry.js");
    await waitForExternalAdapters();
  });

  // Reconcile the agent-creation picker to the declaratively-configured adapter
  // set (PAPERCLIP_ADAPTERS). Must run after external adapters are loaded so the
  // known-adapter list is complete. Fail loud on misconfig (a declared adapter
  // with no implementation), consistent with the execution-policy bootstrap:
  // log the structured error, then rethrow to fail startup.
  try {
    reconcileAdapterAvailability(parseAdapterRegistryEnv());
  } catch (err) {
    logger.error({ err }, "failed to reconcile adapter availability from PAPERCLIP_ADAPTERS");
    throw err;
  }

  if (deploymentListenUrl !== null) {
    const qualification = await startupTimeline.precondition("cloud_configuration", () => qualifyCloudConfigurationForCurrentImage(db as any, {
      bundledManifestsReady: app.locals.bundledPluginManifestsReady,
    }));
    if (qualification && !qualification.configurationPackagesEligible) {
      throw new Error(`Volume-free server packages are not eligible: ${qualification.blockers.map(blocker => blocker.code).join(", ")}`);
    }
  }
  const markIdleStartup = () => markIdleStartupComplete({ scheduledBackups: config.databaseBackupEnabled });
  if (idleWakeBackup) void idleWakeBackup.then(markIdleStartup);
  else markIdleStartup();
  setStartupRecoveryPhase("ready");
  startupTimeline.mark("ready");
  startupTimeline.log("startup timeline at readiness");
  deploymentHints?.markReady();
  logger.info(`Server startup recovery complete on ${config.host}:${listenPort}`);
  void systemdNotify(["--ready", `--status=Listening on ${config.host}:${listenPort}`]).then((notified) => {
    if (notified) logger.info("Notified systemd that Paperclip is ready");
  });
  if (process.env.PAPERCLIP_OPEN_ON_LISTEN === "true") {
    const openHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
    const boardUrl = `http://${openHost.includes(":") ? `[${openHost}]` : openHost}:${listenPort}`;
    const operator = config.deploymentMode === "local_trusted" ? localOperatorCredential() : null;
    let url = boardUrl;
    try {
      if (operator?.required) url = operator.signInUrl(boardUrl);
    } catch (err) {
      logger.warn({ err }, "Could not make a board sign-in link; run `paperclipai open` to sign in");
    }
    void import("open")
      .then((mod) => mod.default(url))
      .then(() => {
        logger.info(`Opened browser at ${boardUrl}`);
      })
      .catch((err) => {
        logger.warn({ err, url: boardUrl }, "Failed to open browser on startup");
      });
  }
  printStartupBanner({
    bind: config.bind,
    host: config.host,
    deploymentMode: config.deploymentMode,
        deploymentExposure: config.deploymentExposure,
        authReady,
        requestedPort: requestedListenPort,
        listenPort,
        uiMode,
        db: startupDbInfo,
        migrationSummary,
        heartbeatSchedulerEnabled: config.heartbeatSchedulerEnabled,
        heartbeatSchedulerIntervalMs: config.heartbeatSchedulerIntervalMs,
        databaseBackupEnabled: config.databaseBackupEnabled,
        databaseBackupIntervalMinutes: config.databaseBackupIntervalMinutes,
        databaseBackupRetentionDays: config.databaseBackupRetentionDays,
        databaseBackupDir: config.databaseBackupDir,
  });
  if (config.deploymentMode === "local_trusted" && localOperatorCredential().required
    && process.env.PAPERCLIP_OPEN_ON_LISTEN !== "true") {
    console.log("  Open the board from this computer with `paperclipai open`.");
  }
  const boardClaimUrl = getBoardClaimWarningUrl(config.host, listenPort);
  if (boardClaimUrl) {
    const red = "\x1b[41m\x1b[30m";
    const yellow = "\x1b[33m";
    const reset = "\x1b[0m";
    console.log(
      [
        `${red}  BOARD CLAIM REQUIRED  ${reset}`,
        `${yellow}This instance was previously local_trusted and still has local-board as the only admin.${reset}`,
        `${yellow}Sign in with a real user and open this one-time URL to claim ownership:${reset}`,
        `${yellow}${boardClaimUrl}${reset}`,
        `${yellow}If you are connecting over Tailscale, replace the host in this URL with your Tailscale IP/MagicDNS name.${reset}`,
      ].join("\n"),
    );
  }
  
  const abortStuckMultipartUploads = async (signal: "SIGINT" | "SIGTERM", graceMs = 0) => {
    const abortedUploads = await abortInFlightMultipartUploads(new Error("server_shutdown"), { graceMs });
    if (abortedUploads) logger.info({ signal, abortedUploads }, "aborted in-flight multipart uploads before exit");
  };

  const performShutdown = async (
    signal: "SIGINT" | "SIGTERM",
    exitProcess: boolean,
  ) => {
    const shutdownStartedAt = Date.now();
    logger.info({ signal }, "shutdown signal received; starting ordered shutdown");
    eventLoopStallMonitor.stop();
    const nativeHandOffStartedAt = Date.now();
    const nativeHandOff = runStartHandover && handOffNativeRunsForShutdown
      ? handOffNativeRunsForShutdown(signal).then(runIds => {
        logger.info({ signal, runs: runIds.length, durationMs: Date.now() - nativeHandOffStartedAt },
          "handed live native runs to the next server at shutdown start");
      }, err => { logger.warn({ err, signal }, "early native run hand-off failed; the graceful drain hands them off"); })
      : null;
    setStartupRecoveryPhase("draining");
    for (const client of liveEventsWebSocketServer.clients) client.close(1012, "Server restarting");
    liveEventsWebSocketServer.close();
    documentLiveWebSocketServer.close();
    // Finish admitted HTTP requests while their services, workers and database
    // are still available. Railway must switch routing before signaling A.
    // An older server still serving (rollback, failed deploy) starts runs again at once:
    // the release starts when run admission closes, and shutdown waits for it below.
    let runStartRelease: Promise<void> | undefined;
    await closeHttpListenerForShutdown({ server, signal, timeoutMs: 30_000, log: logger, closeRunAdmission: () => {
      closeProcessRunAdmission();
      runStartRelease = runStartHandover?.release();
    },
      beforeListenerClose: async () => {
        if (!await closeNativeRunAttachmentsForShutdown(NATIVE_ATTACHMENT_SHUTDOWN_WAIT_MS))
          logger.warn({ signal }, "a warm native run did not finish its attachment before shutdown");
      },
      drainRequests: abort => drainHttpRequestWork(app, abort) });
    const preDrain = createPreDrainShutdownBudget({ signal, log: logger });
    await preDrain.run("run_start_handover_release", async () => {
      await runStartRelease;
      // A failed clear is retried once more before the workers stop.
      await runStartHandover?.release();
    });
    await preDrain.run("systemd_notify", () =>
      systemdNotify(["--stopping", `--status=Stopping after ${signal}`]));
    heartbeatSchedulerStopped = true;
    await preDrain.run("task_drain_expiry_stop", () => taskDrainExpiryWork.stop());
    await preDrain.run("managed_config_refresh_stop", () => managedConfigRefreshWork.stop());
    nativeRunnerEvidenceRetentionWorker?.unsubscribe();
    await preDrain.run("skill_source_sync_stop", () => skillSourceSync.stop());
    unsubscribeChatCompletions();
    unsubscribeNativeResponsePresentation?.();
    unsubscribeNativeWorkspaceFinalization?.();
    unsubscribeRetainedNativeSessionCleanup?.();
    // B can accept Stop/answers while A still owns an execution. Preserve the
    // owner command workers and their transport until the handoff below ends.
    const deliveryWorkStop = await preDrain.run("delivery_work_stop", () => deliveryWork.stop(deploymentHints ? new Set([
      DELIVERY_QUEUES.nativeCancellation, DELIVERY_QUEUES.nativeRuntimeResponses, DELIVERY_QUEUES.question,
      DELIVERY_QUEUES.deploymentNotifications, DELIVERY_QUEUES.liveInvalidations,
    ]) : undefined));
    await afterStalledShutdownStep(deliveryWorkStop, () => abortStuckMultipartUploads(signal));
    await preDrain.run("run_evidence_migration_stop", async () => {
      await runEvidenceMigrationWork?.stop();
    });
    await preDrain.run("provider_trace_retention_stop", () => providerTraceRetentionWork.stop());
    await preDrain.run("tool_connection_content_deletion_stop", () => toolConnectionContentDeletionWork.stop());
    await preDrain.run("google_pending_revocation_stop", () => googlePendingRevocationWork.stop());
    await preDrain.run("google_technical_information_stop", () => googleTechnicalInformationWork.stop());
    await preDrain.run("skill_version_retention_dispose", async () => {
    });
    const workspaceRecoveryStop = workspaceRecoveryWork.stop();
    await afterStalledShutdownStep(await preDrain.run("workspace_recovery_stop", () => workspaceRecoveryStop),
      () => abortStuckMultipartUploads(signal));
    unregisterTerminalWorkspaceProbe?.();
    unsubscribeNativeWorkspaceSyncRetention?.();

    if (nativeHandOff) await preDrain.run("native_run_hand_off", () => nativeHandOff);
    const prepareHotRestart = prepareHotRestartShutdown;
    const heartbeatShutdown = await coordinateHeartbeatSchedulerShutdown({
      signal,
      prepareHotRestartShutdown: prepareHotRestart
        ? async (preparationSignal) => {
          const preparation = await preDrain.run("hot_restart_prepare", abort =>
            prepareHotRestart(preparationSignal, undefined, abort));
          if (preparation.outcome === "completed") return preparation.value;
          if (preparation.outcome === "failed") throw preparation.error;
          throw new Error("hot-restart shutdown preparation timed out");
        }
        : null,
      waitForHeartbeatSchedulerIdle: async () => {
        await preDrain.run("scheduler_idle", waitForHeartbeatSchedulerIdle);
      },
    });
    const skipHeartbeatDrain = heartbeatShutdown.hotRestart?.skipDrain === true;
    const selectiveDrainRunIds = heartbeatShutdown.hotRestart?.drainRunIds ?? null;
    if (skipHeartbeatDrain) {
      logger.info(
        { signal, hotRestart: heartbeatShutdown.hotRestart },
        "hot-restart shutdown prepared after scheduler quiescence; skipping graceful run drain",
      );
    } else if (heartbeatShutdown.preparationError) {
      logger.error(
        { err: heartbeatShutdown.preparationError, signal },
        "hot-restart shutdown preparation failed; falling back to graceful heartbeat run drain",
      );
    }

    if (!skipHeartbeatDrain && drainHeartbeatRunsForShutdown) {
      const drainStartedAt = Date.now();
      logger.info(
        { signal, sinceSignalMs: drainStartedAt - shutdownStartedAt },
        "starting graceful heartbeat run drain",
      );
      try {
        const drain = await drainHeartbeatRunsForShutdown(signal, selectiveDrainRunIds);
        logger.info(
          { signal, drain, durationMs: Date.now() - drainStartedAt },
          "graceful heartbeat run drain complete",
        );
      } catch (err) {
        logger.error({ err, signal }, "graceful heartbeat run drain failed");
      }
    }

    await abortStuckMultipartUploads(signal, 5_000);

    if (!skipHeartbeatDrain) {
      await drainRunExecutionFinalizersForShutdown({
        signal,
        drain: drainHeartbeatExecutionFinalizers,
        timeoutMs: 30_000,
        log: logger,
      });
    }

    await workspaceRecoveryStop;

    const releaseSettledNativeProcesses = releaseSettledNativeProcessesForShutdown;
    if (releaseSettledNativeProcesses) {
      await runBoundedShutdownStep({
        step: "settled_native_process_release",
        signal,
        timeoutMs: 3_000,
        run: async () => {
          const release = await releaseSettledNativeProcesses();
          logger.info({ signal, ...release }, "released the process identity of settled native runs this server ran");
          return release;
        },
        log: logger,
      });
    }

    if (getTelemetryClient()) {
      await runBoundedShutdownStep({
        step: "telemetry_flush",
        signal,
        timeoutMs: 5_000,
        // Flushes queued collector events and drains in-flight plugin dispatches.
        run: () => shutdownTelemetry(),
        log: logger,
      });
    }
    setServerTelemetryPluginSink(null);

    // One deadline covers every stop from here through the application
    // teardown, and each step is logged by name. A stalled stop must not keep
    // a finished server alive until the platform's SIGKILL.
    const postDrain = createPostDrainShutdownBudget({ signal, log: logger });
    await postDrain.run("cancellation_delivery_stop", async () => { await cancellationDelivery?.stop(); });
    await postDrain.run("runtime_response_delivery_stop", async () => { await runtimeResponseDelivery?.stop(); });
    await postDrain.run("deployment_hints_stop", async () => { await deploymentHints?.stop(); });
    await postDrain.run("delivery_work_final_stop", () => deliveryWork.stop());
    await postDrain.run("managed_environment_recovery_stop", () => managedEnvironmentRecovery.stop());

    // Whatever the drain did not finalize (timed-out runs, the hot-restart
    // skip path) still has a local-only tail when the in-flight run-log
    // mirror is enabled; upload those tails now so an orderly restart
    // never loses run output. No-op when the mirror is off.
    await postDrain.run("run_log_mirror_flush", () => flushInFlightRunLogMirrors());

    const appShutdown = (app as { locals?: { paperclipShutdown?: () => Promise<void> } }).locals
      ?.paperclipShutdown;
    const stopEmbeddedPostgres = embeddedPostgres && embeddedPostgresStartedByThisProcess
      ? () => embeddedPostgresSupervisor?.shutdown() ?? embeddedPostgres!.stop()
      : null;

    // Await the ordered application teardown before the process exits. A live
    // setup-token login session must stop and release its sandbox lease before
    // the database and the provider stop, so an orderly shutdown never leaves a
    // sandbox lease or confidential login state alive past the process exit.
    // HTTP admission and request work were drained above before stopping workers.
    // Keep the finalizer's defensive listener close for partial teardown paths.
    await finalizeServerShutdown({
      signal,
      shutdownAppServices: async () => {
        try { await appShutdown?.(); } finally {
          await shutdownSkillPackageCacheTrims(db).catch(() => {});
          await shutdownGitHubCatalogRevalidations(db).catch(() => {});
          await runStartHandover?.stop().catch(() => {});
          registerRunStartHandover(null);
          try { await tailscaleNetworks.close(); } finally { await stopControllerInstanceLease(); }
        }
      },
      closeHttpListener: () =>
        closeHttpListenerForShutdown({ server, signal, log: logger }),
      drainPendingRunFailureReports: waitForPendingRunFailureReports,
      // Mark the pool as ending before `sql.end()` rejects the first query,
      // so the error handler recognizes a request that outlived the drain.
      closeDatabase: () => {
        (app.locals as { paperclipDatabaseClosing?: boolean }).paperclipDatabaseClosing = true;
        bindCompanyStorageRouterDb(null);
        return closeDatabaseClients();
      },
      stopEmbeddedPostgres,
      shutdownInstrumentation,
      shutdownErrorReporter: shutdownServerErrorReporter,
      log: logger,
      postDrain,
    });

    if (!exitProcess && server.listening) {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    }

    if (exitProcess) process.exit(0);
  };

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal: "SIGINT" | "SIGTERM", exitProcess: boolean) =>
    shutdownPromise ??= performShutdown(signal, exitProcess);

  process.once("SIGINT", () => {
    void shutdown("SIGINT", true);
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM", true);
  });

  return {
    server,
    host: config.host,
    listenPort,
    apiUrl: configuredApiUrl,
    databaseUrl: activeDatabaseConnectionString,
    shutdown: (signal = "SIGTERM") => shutdown(signal, false),
  };
  } catch (error) {
    if (startupListenerBound) {
      await new Promise<void>((resolveClose) => {
        try {
          server.close((closeError?: Error) => {
            if (
              closeError &&
              (closeError as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
            ) {
              logger.error(
                { err: closeError },
                "failed to close HTTP listener after startup failure",
              );
            }
            resolveClose();
          });
        } catch (closeError) {
          logger.error(
            { err: closeError },
            "failed to close HTTP listener after startup failure",
          );
          resolveClose();
        }
      });
    }
    throw error;
  }
}

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(resolve(entry)).href === metaUrl;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  void startServer().catch(async (err) => {
    logger.error({ err }, "Paperclip server failed to start");
    // Supervised-transient refusals in managed-cloud deployments are an
    // expected provisioning phase (see startup-refusals.ts) — they log
    // and exit nonzero but do not page the external error reporter.
    if (shouldReportStartupFailure(err)) {
      reportServerError(err);
    }
    await shutdownServerErrorReporter();
    process.exit(1);
  });
}
