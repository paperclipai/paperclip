import { authorizationReadScope } from "./services/authorization-read-scope.js";
import { registerDbPluginWorkerManager } from "./services/plugin-worker-registry.js";
import type { IdleDeadlineOwners } from "./services/idle-deadline-types.js";
import { startMcpClientMirrorSync } from "./services/public-mcp/client-mirror-sync.js";
import { registerIdleMcpOwners } from "./services/public-mcp/idle-sleep-proof.js";
import { startMcpRevocationIndexSync } from "./services/public-mcp/revocation-index-sync.js";
import { startMcpIngressHandoffExpiry } from "./services/public-mcp/ingress-handoff-expiry.js";
import { runnerAttachmentDownloadRoutes } from "./services/native-runtime/runner-attachment-download.js";
import { nativeRunMcpRoutes } from "./routes/native-run-mcp.js";
import { connectionEventWakeRoutes } from "./routes/connection-event-wake.js";
import { registerGitHubReviewProjectionWork } from "./services/chat-channels/github/review-projection-work.js";
import { finishServiceShutdown } from "./shutdown.js";
import { promptInjectionPreventionRoutes } from "./routes/prompt-injection-prevention.js";
import { voiceSessionRoutes, voiceWebhookRoutes } from "./routes/voice-sessions.js";
import { eq } from "drizzle-orm";
import { chatEndpoints, dedicatedDbConnectionStats } from "@paperclipai/db";
import { fastResponseRoutes } from "./routes/fast-responses.js";
import { fastResponseService } from "./services/fast-responses.js";
import { createDeliveryWorkCoordinator, DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS } from "./services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./services/delivery-work-notifications.js";
import { createLifecycleDriver } from "./services/agent-lifecycle-driver.js";
import { startAgentLifecycle } from "./services/agent-lifecycle.js";
import { idleAdmissionMiddleware, trackIdleRequestHandlers } from "./middleware/idle-admission.js";
import { databaseOperationMiddleware } from "./middleware/database-operation.js";
import { staticUiFiles } from "./middleware/static-ui.js";
import { publishRetainedUiAssetsAtStartup, retainedUiAssets } from "./retained-ui-assets.js";
import { createStorageProviderFromConfig } from "./storage/provider-registry.js";
import { loadStorageConfig } from "./storage/config.js";
import { isIdleTaskDrainActive, trackIdleWork } from "./services/task-admission.js";
import { customerSuccessRoutes } from "./routes/customer-success.js";
import { cloudWarmStandbyMiddleware } from "./middleware/cloud-warm-standby.js";
import { isCloudBootstrapBackgroundHeld, type CloudWarmStandby } from "./services/cloud-warm-standby.js";
import { browserUseRoutes } from "./routes/browser-use.js";
import { mcpAppsRoutes } from "./routes/mcp-apps.js";
import { mcpSkillsRoutes } from "./routes/mcp-skills.js";
import { registerChatActionWork } from "./services/chat-action-work.js";
import { registerChatDeliveryWork } from "./services/chat-delivery-work.js";
import { registerBrowserUseCleanup } from "./services/browser-use-work.js";
import { browserUseService } from "./services/browser-use.js";
import { slackToolRoutes } from "./routes/slack-tools.js";
import { microsoftTeamsToolRoutes } from "./routes/microsoft-teams-tools.js";
import { discordToolRoutes } from "./routes/discord-tools.js";
import { telegramToolRoutes } from "./routes/telegram-tools.js";
import { createPublicMcpOAuth, livePublicMcpConfig, publicMcpConfig } from "./services/public-mcp/oauth.js";
import { createDotPrincipalHttp } from "./modules/external-agents/index.js";
import { createDotRunnerMcpTools, dotRunnerBroker } from "./services/dot-runner-broker.js";
import { agentProfileAvatarRoutes } from "./routes/agent-profile-avatar.js";
import { createMuseFreshSetup, type MuseFreshSetupConfig } from "./services/muse-fresh-setup.js";
import { museTransportRoutes, museBoardRoutes } from "./routes/muse.js";
import { museQualificationRoutes } from "./routes/muse-qualification.js";
import { startMuseMaintenance } from "./services/muse-maintenance.js";
import { grokBotRoutes } from "./routes/grok-bot.js";
import { claudeDuetRoutes } from "./routes/claude-duet.js";
import { createGrokRoutineDispatcher } from "./services/grok-bot/dispatcher.js";
import { dotRunnerRoutes } from "./routes/dot-runner.js";
import { createPublicMcpTransfers } from "./services/public-mcp/file-transfers.js";
import { createMcpApiDispatch, createPublicMcpExecutor } from "./services/public-mcp/capabilities.js";
import { createPublicMcpEvents, type PublicMcpEvents } from "./services/public-mcp/events.js";
import { publicMcpIngressRoutes, publicMcpManagementRoutes } from "./routes/public-mcp.js";
import { agentAvatarRoutes } from "./routes/agent-avatars.js";
import { decisionModelRoutes } from "./routes/decision-models.js";
import { agentObservabilityRoutes } from "./routes/agent-observability.js";
import { toolTimingRoutes } from "./routes/tool-timings.js";
import { aiConnectionRoutes } from "./routes/ai-connections.js";
import { awsAgentCoreRoutes } from "./routes/aws-agentcore.js";
import { microsoftFoundryRoutes } from "./routes/microsoft-foundry.js";
import { taskWorkspaceRoutes } from "./routes/task-workspaces.js";
import { projectToolRoutes } from "./routes/project-tools.js";
import { emailChannelService } from "./services/email-channels.js";
import { emailRoutes, emailWebhookRoutes } from "./routes/email.js";
import { toolActionDeliveryService } from "./services/tool-action-delivery.js";
import { registerAssignedMcpGateway } from "./services/native-runtime/assigned-mcp-tools.js";
import express, { Router, type Request as ExpressRequest } from "express";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from "node:http";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "@paperclipai/db";
import {
  DOT_RUNNER_MCP_PATH,
  PUBLIC_MCP_PATH,
  derivePaperclipViteHmrPort,
  type DeploymentExposure,
  type DeploymentMode,
} from "@paperclipai/shared";
import type { InspectDatabaseBackupHealthOptions } from "./services/database-backup-health.js";
import type { StorageService } from "./storage/types.js";
import { httpLogger, errorHandler } from "./middleware/index.js";
import { skillAccessRequestContext } from "./services/skill-access.js";
import { actorMiddleware } from "./middleware/auth.js";
import { supportSessionAnswers } from "./middleware/support-session-answers.js";
import { localOperatorCredential } from "./middleware/local-operator-credential.js";
import { boardMutationGuard } from "./middleware/board-mutation-guard.js";
import {
  privateHostnameGuard,
  resolvePrivateHostnameAllowSet,
} from "./middleware/private-hostname-guard.js";
import {
  applyTrustProxy,
  parseTrustProxyEnv,
} from "./middleware/trust-proxy.js";
import {
  apiDefaultSecurityHeadersMiddleware,
  applyBaselineSecurityHeaders,
} from "./middleware/security-headers.js";
import {
  resolveDefaultImportTransferSpoolRoot,
} from "./services/company-import-transfers.js";
import { registerImportSpoolCleanupWork } from "./services/import-spool-cleanup-work.js";
import { companyTransferRunService } from "./services/company-transfer-runs.js";
import { healthRoutes } from "./routes/health.js";
import { readinessRoutes } from "./routes/ready.js";
import { livenessRoutes } from "./routes/liveness.js";
import { cloudRuntimeIdentityMiddleware } from "./middleware/cloud-runtime-identity.js";
import { runtimeCanonicalOrigin } from "./services/cloud-runtime-identity.js";
import { cloudControlMiddleware } from "./middleware/cloud-control.js";
import { runnerCallOutcomeMiddleware } from "./middleware/runner-call-outcome.js";
import { cloudInferenceInternalProxyRoutes, cloudInferenceRoutes } from "./routes/cloud-inference.js";
import { onboardingTelemetryRoutes } from "./routes/onboarding-telemetry.js";
import {
  createCloudTrialInferenceController,
  setDefaultCloudTrialInferenceController,
} from "./services/cloud-trial-inference.js";
import { createPeerIpcRouter } from "./services/peer-ipc.js";
import { companyRoutes } from "./routes/companies.js";
import { companySkillRoutes } from "./routes/company-skills.js";
import { companySkillPolicyRoutes } from "./routes/company-skill-policy.js";
import { inboxAgentPolicyRoutes } from "./routes/inbox-agent-policy.js";
import { builtInAgentRoutes } from "./routes/built-in-agents.js";
import { folderRoutes } from "./routes/folders.js";
import { recordRoutes } from "./routes/records.js";
import { coordinationRoutes } from "./routes/coordination.js";
import { teamsCatalogRoutes } from "./routes/teams-catalog.js";
import { teamRoutes } from "./routes/teams.js";
import { agentRoutes } from "./routes/agents.js";
import {
  computerFileUploadRoutes,
  computerTransferDownloadRoutes,
} from "./routes/computer-file-uploads.js";
import { createComputerFileUploadService } from "./services/computer-file-upload.js";
import { agentInteractionPermissionRoutes } from "./routes/agent-interaction-permissions.js";
import { agentPermissionGrantRoutes } from "./routes/agent-permission-grants.js";
import { resolveAgentRunnerTargetForCompany } from "./services/agent-runner-selection.js";
import type { SetupTokenSessionService } from "./services/setup-token-session.js";
import {
  buildSetupTokenLoginTransport,
  createProductionSetupTokenSandboxProvider,
  createProductionSetupTokenCleanupStore,
  createSetupTokenSecretWriter,
  createWorkerBoundLoginPtyOpener,
} from "./services/setup-token-transport-binding.js";
import { environmentService } from "./services/environments.js";
import { environmentRuntimeService } from "./services/environment-runtime.js";
import { projectChatConversationGuard } from "./middleware/project-chat-conversation-guard.js";
import { projectRoutes } from "./routes/projects.js";
import { issueDetailEtagMiddleware, issueRoutes } from "./routes/issues.js";
import { headlessIdentityRoutes } from "./routes/headless-identity.js";
import { headlessChannelsSchemasRoutes } from "./routes/headless-channels-schemas.js";
import { headlessQueuesEventsRoutes } from "./routes/headless-queues-events.js";
import { createClaimLeaseExpiryWorker } from "./services/headless-task-queue.js";
import { createManagedChannelPoolWorker } from "./services/headless-channel-admin.js";
import { createScheduledBoardPostsWorker } from "./services/headless-events-schedules-interactions.js";
import { linkPreviewRoutes } from "./routes/link-previews.js";
import { issueTreeControlRoutes } from "./routes/issue-tree-control.js";
import { fileResourceRoutes } from "./routes/file-resources.js";
import { createRemoteWorkspaceFiles } from "./services/remote-workspace-files.js";
import { createSavedWorkspaceLoader } from "./services/remote-workspaces.js";
import { createSavedWorkspaceArchiveOpener } from "./services/saved-workspace-archive.js";
import { routineRoutes } from "./routes/routines.js";
import { routineSuggestionRoutes } from "./routes/routine-suggestions.js";
import { routineTemplateRoutes } from "./routes/routine-templates.js";
import { routineTemplateOfferRoutes } from "./routes/routine-template-offers.js";
import { environmentRoutes } from "./routes/environments.js";
import { storageBackendRoutes } from "./routes/storage-backends.js";
import {
  bindCompanyStorageRouterDb,
  wrapWithCompanyStorageRouter,
} from "./services/company-storage-runtime.js";
import { tailscaleConnectionRoutes } from "./routes/tailscale-connections.js";
import { workloadIdentityPublicRoutes, workloadIdentityRoutes } from "./routes/workload-identity.js";
import { agentSetupProgressAgentRoutes, agentSetupProgressBoardRoutes } from "./routes/agent-setup-progress.js";
import { setWorkloadIdentityConfiguredPublicOrigin } from "./services/workload-identity.js";
import { executionWorkspaceRoutes } from "./routes/execution-workspaces.js";
import { goalRoutes } from "./routes/goals.js";
import { responsibilityRoutes } from "./routes/responsibilities.js";
import { responsibilityAreaRoutes } from "./routes/responsibility-areas.js";
import { responsibilityBarRoutes } from "./routes/responsibility-bars.js";
import { responsibilityDashboardRoutes } from "./routes/responsibility-dashboard.js";
import { responsibilitySummaryRoutes } from "./routes/responsibility-summaries.js";
import { responsibilityAutomationRoutes } from "./routes/responsibility-automation.js";
import { responsibilityStatusReportRoutes } from "./routes/responsibility-status-reports.js";
import { responsibilityMetricRoutes } from "./routes/responsibility-metrics.js";
import { responsibilityRunRoutes } from "./routes/responsibility-runs.js";
import { onboardingSeedRoutes } from "./routes/onboarding-seed.js";
import { onboardingChatRoutes } from "./routes/onboarding-chat.js";
import { approvalRoutes } from "./routes/approvals.js";
import { secretRoutes } from "./routes/secrets.js";
import { toolAccessRoutes } from "./routes/tool-access.js";
import {
  chatChannelRoutes,
  chatWebhookRoutes,
} from "./routes/chat-channels.js";
import { costRoutes } from "./routes/costs.js";
import { agentCommentaryRoutes } from "./routes/agent-commentary.js";
import { agentChatMessageRoutes } from "./routes/agent-chat-messages.js";
import { activityRoutes } from "./routes/activity.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { attentionRoutes } from "./routes/attention.js";
import { decisionTrainingRoutes } from "./routes/decision-training.js";
import { decisionRoutes } from "./routes/decisions.js";
import { decisionQueueRoutes } from "./routes/decision-queues.js";
import type { DecisionServiceOptions } from "./services/decisions.js";
import { userProfileRoutes } from "./routes/user-profiles.js";
import { sidebarBadgeRoutes } from "./routes/sidebar-badges.js";
import { sidebarPreferenceRoutes } from "./routes/sidebar-preferences.js";
import { recentTaskRoutes } from "./routes/recent-tasks.js";
import { announcementRoutes } from "./routes/announcements.js";
import { serverVersion } from "./version.js";
import { workspacePreferenceRoutes } from "./routes/workspace-preferences.js";
import { primaryAgentRoutes } from "./routes/primary-agent.js";
import { resourceMembershipRoutes } from "./routes/resource-memberships.js";
import { inboxDismissalRoutes } from "./routes/inbox-dismissals.js";
import { instanceSettingsRoutes } from "./routes/instance-settings.js";
import { ephemeralEnrollmentRoutes } from "./routes/ephemeral-enrollment.js";
import { instanceSettingsService } from "./services/instance-settings.js";
import { openApiRoutes } from "./routes/openapi.js";
import {
  instanceDatabaseBackupRoutes,
  type InstanceDatabaseBackupService,
} from "./routes/instance-database-backups.js";
import { llmRoutes } from "./routes/llms.js";
import { authRoutes } from "./routes/auth.js";
import { isPasswordAuthDisabled, passwordAuthGuard } from "./auth/password-auth-policy.js";
import { assetRoutes } from "./routes/assets.js";
import { accessRoutes } from "./routes/access.js";
import { pluginRoutes } from "./routes/plugins.js";
import {
  mcpGatewayProtocolRoutes,
  toolGatewayRoutes,
} from "./routes/tool-gateway.js";
import { foundryMcpRoutes } from "./routes/foundry-mcp.js";
import {
  connectionIntentBoardRoutes,
  runtimeConnectionIntentRoutes,
} from "./routes/connection-intents.js";
import { adapterRoutes } from "./routes/adapters.js";
import { managedAgentProfileRoutes } from "./routes/managed-agent-profiles.js";
import { remoteAgentProfileRoutes } from "./routes/remote-agent-profiles.js";
import { pluginUiStaticRoutes } from "./routes/plugin-ui-static.js";
import { readBrandedStaticIndexHtml } from "./static-index-html.js";
import { applyUiContentSecurityPolicy } from "./ui-content-security-policy.js";
import { sandboxedFrameRoutes } from "./routes/sandboxed-frame.js";
import { photonLinkPreviewRoutes } from "./routes/photon-link-previews.js";
import { staticUiCacheControl } from "./static-ui-cache.js";
import { staticUiCompression } from "./middleware/static-ui-compression.js";
import { compressedUiAssets } from "./middleware/compressed-ui-assets.js";
import { applyUiBranding } from "./ui-branding.js";
import { logger } from "./middleware/logger.js";
import {
  DEFAULT_LOCAL_PLUGIN_DIR,
  pluginLoader,
  type PluginLoader,
} from "./services/plugin-loader.js";
import {
  SELF_HOSTED_AUTO_INSTALL_KEYS,
  BUNDLED_PLUGIN_CATALOG,
  ensureBundledPlugins,
  handoverSupersededSandboxProviderState,
  resolveBundledCatalogRoot,
  resolveBundledPluginInstalls,
  resolveManagedBundledPluginKeys,
} from "./services/bundled-plugins.js";
import { resolveManagedPluginUninstallKeys, uninstallManagedPlugins } from "./services/managed-plugin-uninstall.js";
import { createBundledPluginPackageResolver } from "./services/bundled-plugin-package.js";
import { distributionSpanCatalog, readDistributionPluginCatalog, distributionPluginActivationGuard } from "./services/distribution-plugin-catalog.js";
import { getHiddenSettings } from "./services/settings-visibility.js";
import {
  createPluginWorkerManager,
  type PluginWorkerManager,
} from "./services/plugin-worker-manager.js";
import { createPluginJobScheduler } from "./services/plugin-job-scheduler.js";
import { pluginJobStore } from "./services/plugin-job-store.js";
import { createPluginToolDispatcher } from "./services/plugin-tool-dispatcher.js";
import { createToolGatewayService } from "./services/tool-gateway.js";
import { toolAccessService } from "./services/tool-access.js";
import { chatChannelService } from "./services/chat-channels.js";
import type { BudgetResumeDelivery } from "./services/budget-resume-continuation.js";
import { deliverNativeQuestionResponse } from "./services/native-runtime/native-question-bridge.js";
import { nativeChatProgressWork } from "./services/chat-native-progress-work.js";
import { chatInboundWakeNoticeWork } from "./services/chat-inbound-wake-notice-work.js";
import { chatFailedRetryNoticeWork } from "./services/chat-failed-retry-notice-work.js";
import { chatRunMilestoneWork } from "./services/chat-run-milestone-work.js";
import { heartbeatService } from "./services/heartbeat.js";
import { createStaleRunWatchdog } from "./services/heartbeat/stale-run-watchdog.js";
import { registerInterruptedTurnChatRetry } from "./services/heartbeat/restart-interrupted-turn.js";
import { pluginLifecycleManager } from "./services/plugin-lifecycle.js";
import { loadPluginAppCatalog, retirePluginAppConnections } from "./services/plugin-app-catalog.js";
import { setPluginConnectorWorkers } from "./services/plugin-connector-runtime.js";
import { completeLegacyPluginToolAccess } from "./services/plugin-connector-legacy-access.js";
import { registerPluginLifecycleDelivery } from "./services/plugin-lifecycle-delivery.js";
import { createPluginJobCoordinator } from "./services/plugin-job-coordinator.js";
import {
  buildHostServices,
  flushPluginLogBuffer,
} from "./services/plugin-host-services.js";
import { createPluginEventBus } from "./services/plugin-event-bus.js";
import { setPluginEventBus } from "./services/activity-log.js";
import { createPluginDevWatcher } from "./services/plugin-dev-watcher.js";
import { createAgentPrewarmCoordinator } from "./services/heartbeat/agent-prewarm.js";
import { createPluginHostServiceCleanup } from "./services/plugin-host-service-cleanup.js";
import { pluginRegistryService } from "./services/plugin-registry.js";
import { createHostClientHandlers } from "@paperclipai/plugin-sdk";
import type { BetterAuthSessionResult } from "./auth/better-auth.js";
import { createCachedViteHtmlRenderer } from "./vite-html-renderer.js";
import {
  DEFAULT_JSON_BODY_LIMIT,
  PORTABLE_JSON_BODY_LIMIT,
} from "./http/body-limits.js";
import { createPrefixDispatchRouter } from "./http/prefix-dispatch-router.js";
import { COMPANY_IMPORT_API_PATH } from "./routes/company-import-paths.js";
import { apiCompression } from "./middleware/api-compression.js";
import { apiServerTiming } from "./middleware/api-server-timing.js";
import { instanceServerMetricsRoutes } from "./routes/instance-server-metrics.js";
import { runtimePerfDiagnosticsRoutes } from "./routes/runtime-perf-diagnostics.js";
import {
  runtimePerfActivityMiddleware,
  runtimePerfExcludedStatementMiddleware,
  startRuntimePerfTelemetry,
  stopRuntimePerfTelemetry,
} from "./services/runtime-perf-telemetry.js";
import {
  serverMetricsAgentPreHandler,
  serverMetricsArrival,
  serverMetricsEnabledFromEnv,
  startServerMetrics,
  stopServerMetrics,
} from "./services/server-metrics.js";
import { chatWebhookBodyParser } from "./middleware/chat-webhook-body.js";
import * as serverTelemetry from "./telemetry.js";
import { createChatWebhookDiagnostics } from "./services/chat-webhook-diagnostics.js";

type UiMode = "none" | "static" | "vite-dev";
const FEEDBACK_EXPORT_FLUSH_INTERVAL_MS = 5_000;
const VITE_DEV_ASSET_PREFIXES = [
  "/@fs/",
  "/@id/",
  "/@react-refresh",
  "/@vite/",
  "/assets/",
  "/node_modules/",
  "/src/",
];
const VITE_DEV_STATIC_PATHS = new Set([
  "/apple-touch-icon.png",
  "/favicon-16x16.png",
  "/favicon-32x32.png",
  "/favicon.ico",
  "/favicon.svg",
  "/site.webmanifest",
  "/sw.js",
]);

export function isDatabaseConnectionUnavailableError(err: unknown): boolean {
  const error = err as { code?: unknown; message?: unknown; cause?: unknown };
  if (error?.code === "ECONNREFUSED") return true;
  return Boolean(
    error?.cause && isDatabaseConnectionUnavailableError(error.cause),
  );
}

export function resolveViteHmrPort(serverPort: number): number {
  return derivePaperclipViteHmrPort(serverPort);
}

export function resolveViteHmrHost(bindHost: string): string | undefined {
  const normalized = bindHost.trim().toLowerCase();
  if (
    normalized === "0.0.0.0" ||
    normalized === "::" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "localhost"
  )
    return undefined;
  return bindHost;
}

export function resolveViteHmrProtocol(
  value: string | undefined,
): "ws" | "wss" | undefined {
  if (!value) return undefined;
  if (value === "ws" || value === "wss") return value;
  throw new Error("PAPERCLIP_VITE_HMR_PROTOCOL must be ws or wss");
}

export function listenViteHmrServer(
  server: HttpServer,
  port: number,
  bindHost: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, bindHost);
  });
}

export function shouldServeViteDevHtml(req: ExpressRequest): boolean {
  const pathname = req.path;
  if (VITE_DEV_STATIC_PATHS.has(pathname)) return false;
  if (VITE_DEV_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix)))
    return false;
  return req.accepts(["html"]) === "html";
}

export function shouldEnablePrivateHostnameGuard(opts: {
  deploymentMode: DeploymentMode;
  deploymentExposure: DeploymentExposure;
}): boolean {
  return (
    opts.deploymentExposure === "private" &&
    (opts.deploymentMode === "local_trusted" ||
      opts.deploymentMode === "authenticated")
  );
}

export function createManagedBundledPluginWorkerRecovery(input: {
  managedBundledPluginKeys: readonly string[];
  workerManager: Pick<
    PluginWorkerManager,
    "getWorker" | "isRunning" | "stopWorker"
  >;
  getLoader: () => Pick<PluginLoader, "loadSingle"> | null;
}): (plugin: { id: string; pluginKey: string }) => Promise<boolean> {
  const recoverablePluginKeys = new Set(input.managedBundledPluginKeys);
  const inFlightStarts = new Map<string, Promise<boolean>>();

  // A failed attempt can leave behind the dead handle it registered (e.g. the
  // worker process died during initialize, which kills the process without
  // scheduling a restart). No pre-existing handle survives to a recovery
  // attempt — recovery only starts when getWorker() was empty — so discarding
  // the dead handle lets a later capability request retry instead of being
  // blocked by the handle-presence gate until the process restarts. Handles
  // in starting/running/backoff states belong to the worker manager's own
  // lifecycle and are left alone.
  const discardDeadRecoveryHandle = async (plugin: {
    id: string;
    pluginKey: string;
  }) => {
    const handle = input.workerManager.getWorker(plugin.id);
    if (!handle || (handle.status !== "crashed" && handle.status !== "stopped"))
      return;
    try {
      await input.workerManager.stopWorker(plugin.id);
    } catch (err) {
      logger.warn(
        {
          pluginId: plugin.id,
          pluginKey: plugin.pluginKey,
          err: err instanceof Error ? err.message : String(err),
        },
        "failed to discard dead plugin worker handle after recovery failure",
      );
    }
  };

  return async (plugin) => {
    if (!recoverablePluginKeys.has(plugin.pluginKey)) return false;

    const inFlight = inFlightStarts.get(plugin.id);
    if (inFlight) return inFlight;

    const startPromise = (async () => {
      if (input.workerManager.getWorker(plugin.id)) {
        return input.workerManager.isRunning(plugin.id);
      }

      const loader = input.getLoader();
      if (!loader) return false;

      try {
        const result = await loader.loadSingle(plugin.id, {
          markErrorOnFailure: false,
        });
        if (
          result.success === true ||
          input.workerManager.isRunning(plugin.id)
        ) {
          return true;
        }
        await discardDeadRecoveryHandle(plugin);
        return false;
      } catch (err) {
        logger.warn(
          {
            pluginId: plugin.id,
            pluginKey: plugin.pluginKey,
            err: err instanceof Error ? err.message : String(err),
          },
          "managed bundled plugin lazy worker recovery failed",
        );
        await discardDeadRecoveryHandle(plugin);
        throw err;
      }
    })();

    inFlightStarts.set(plugin.id, startPromise);
    try {
      return await startPromise;
    } finally {
      if (inFlightStarts.get(plugin.id) === startPromise) {
        inFlightStarts.delete(plugin.id);
      }
    }
  };
}

export async function createApp(
  db: Db,
  opts: {
    museFreshSetup?: MuseFreshSetupConfig;
    cloudWarmStandby?: CloudWarmStandby;
    uiMode: UiMode;
    serverPort: number;
    storageService: StorageService;
    feedbackExportService?: {
      hasPendingFeedbackTraces(): Promise<boolean>;
      flushPendingFeedbackTraces(input?: {
        companyId?: string;
        traceId?: string;
        limit?: number;
        now?: Date;
        signal?: AbortSignal;
      }): Promise<unknown>;
    };
    databaseBackupService?: InstanceDatabaseBackupService;
    prepareIdleDatabaseBackup?: () => Promise<boolean>;
    idleDeadlineOwners?: IdleDeadlineOwners;
    /** Filled with the chat service's Retry callback for background budget-resume delivery. */
    budgetResumeDelivery?: BudgetResumeDelivery;
    databaseBackupHealth?: InspectDatabaseBackupHealthOptions;
    deploymentMode: DeploymentMode;
    deploymentExposure: DeploymentExposure;
    allowedHostnames: string[];
    bindHost: string;
    authPublicBaseUrl?: string;
    chatWebhookPublicBaseUrl?: string;
    authReady: boolean;
    companyDeletionEnabled: boolean;
    companyDeletionDisabled?: boolean;
    announcements?: { enabled: boolean; feedUrl: string };
    instanceId?: string;
    hostVersion?: string;
    localPluginDir?: string;
    pluginMigrationDb?: Db;
    pluginWorkerManager?: PluginWorkerManager;
    decisionServiceOptions: DecisionServiceOptions;
    betterAuthHandler?: express.RequestHandler;
    passwordAuthDisabled?: boolean;
    resolveSession?: (
      req: ExpressRequest,
    ) => Promise<BetterAuthSessionResult | null>;
    /**
     * `plugins.autoInstall` from the managed config (PAPERCLIP_MANAGED_CONFIG).
     * `null`/absent ⇒ self-hosted: only the built-in kubernetes bundle is
     * ensured, exactly as before. A managed list is resolved against the
     * bundled catalog fail-to-start (see services/bundled-plugins.ts).
     */
    managedPluginAutoInstall?: readonly string[] | null;
    managedPluginUninstall?: readonly string[];
    /** Test override for the bundled plugin catalog root. */
    bundledPluginCatalogRoot?: string;
    serverMetricsEnabled?: boolean;
  },
) {
  const app = express();
  bindCompanyStorageRouterDb(db);
  opts = { ...opts, storageService: wrapWithCompanyStorageRouter(db, opts.storageService) };
  applyTrustProxy(app, parseTrustProxyEnv(process.env.TRUST_PROXY));
  applyBaselineSecurityHeaders(app);
  app.use("/api", apiDefaultSecurityHeadersMiddleware());
  const serverMetrics = (opts.serverMetricsEnabled ?? serverMetricsEnabledFromEnv(process.env)) ? startServerMetrics(() => dedicatedDbConnectionStats(db)) : null;
  if (serverMetrics) app.use("/api", serverMetricsArrival());
  const runtimePerfTelemetry = startRuntimePerfTelemetry(db);
  app.use("/api", runtimePerfExcludedStatementMiddleware(runtimePerfTelemetry));
  // First, so the reported server time includes admission and database waits.
  app.use("/api", apiServerTiming());
  app.use(databaseOperationMiddleware);
  app.use(idleAdmissionMiddleware);
  // Authenticated internal peer-to-peer mesh endpoint. Mounted after
  // idleAdmissionMiddleware (which allows POST /internal/peer/v1/messages
  // through idle drain as a control request while tracking it for
  // drainHttpRequestWork shutdown) and before express.json() so HMAC
  // signatures are verified before reading raw body bytes.
  app.use(createPeerIpcRouter());
  const staticUi = express.Router();
  app.locals.paperclipDb = db;
  const isHttpWarmStandby = opts.cloudWarmStandby ?? (() => false);
  // HTTP admission and /api/health flip as soon as identity commits, while
  // background work stays held until the signed bootstrap response finishes.
  const isWarmStandby = () => isHttpWarmStandby() || isCloudBootstrapBackgroundHeld();
  const health = healthRoutes(db, {
    deploymentMode: opts.deploymentMode,
    deploymentExposure: opts.deploymentExposure,
    authReady: opts.authReady,
    companyDeletionEnabled: opts.companyDeletionEnabled,
    databaseBackupHealth: opts.databaseBackupHealth,
    isWarmStandby: isHttpWarmStandby,
  });
  const captureRawBody = (
    req: express.Request,
    _res: express.Response,
    buf: Buffer,
  ) => {
    (req as unknown as { rawBody: Buffer }).rawBody = buf;
  };

  app.use(
    COMPANY_IMPORT_API_PATH,
    express.json({
      limit: PORTABLE_JSON_BODY_LIMIT,
      verify: captureRawBody,
    }),
  );
  // Chat providers sign the exact request bytes. Capture every webhook media
  // type before the global JSON parser so JSON events and form-encoded action
  // callbacks are verified against the provider's original body.
  app.use(
    "/api/chat-webhooks",
    createChatWebhookDiagnostics(),
    chatWebhookBodyParser,
  );
  let dotPrincipalOAuth: ReturnType<typeof createPublicMcpOAuth> | null = null;
  const dotPrincipalHttp = createDotPrincipalHttp(() => dotPrincipalOAuth, { db });
  app.use(dotPrincipalHttp.bodyParser);
  const jsonBodyParser = express.json({ limit: DEFAULT_JSON_BODY_LIMIT, verify: captureRawBody });
  // File tickets authenticate before parsing bytes; JSON attachments and computer file upload streams must remain raw bytes too.
  const isRawComputerTransferPut = (req: ExpressRequest) =>
    req.method === "PUT" && /^\/api\/computer-transfers\/[^/]+\/content$/.test(req.path);
  app.use((req, res, next) =>
    (dotPrincipalHttp.matchesPost(req) ||
      ["/mcp/files/upload", "/mcp/runner/files/upload"].includes(req.path) ||
      isRawComputerTransferPut(req))
      ? next()
      : jsonBodyParser(req, res, next),
  );
  app.use("/api", apiCompression());
  app.use(httpLogger);
  // Link server telemetry events to the acting user, company, and browser
  // session while a server telemetry plugin subscriber is active. Installs
  // without an active telemetry plugin skip context capture so browser tracing
  // headers are ignored there.
  const telemetryRequestContext =
    typeof serverTelemetry.resolveTelemetryRequestContextMiddleware === "function"
      ? serverTelemetry.resolveTelemetryRequestContextMiddleware()
      : null;
  if (telemetryRequestContext) app.use(telemetryRequestContext);
  const privateHostnameGateEnabled = shouldEnablePrivateHostnameGuard({
    deploymentMode: opts.deploymentMode,
    deploymentExposure: opts.deploymentExposure,
  });
  const privateHostnameAllowSet = resolvePrivateHostnameAllowSet({
    allowedHostnames: opts.allowedHostnames,
    bindHost: opts.bindHost,
  });
  app.use(
    privateHostnameGuard({
      enabled: privateHostnameGateEnabled,
      allowedHostnames: opts.allowedHostnames,
      bindHost: opts.bindHost,
    }),
  );
  let mcpConfig: ReturnType<typeof publicMcpConfig> = null;
  try {
    const startupMcpConfig = publicMcpConfig(process.env, opts.authPublicBaseUrl);
    mcpConfig = startupMcpConfig && livePublicMcpConfig(
      () => runtimeCanonicalOrigin() ?? startupMcpConfig.origin,
      PUBLIC_MCP_PATH,
      startupMcpConfig.authorizationOrigin,
    );
  }
  catch { logger.warn("Assistant connections require an HTTPS public URL (HTTP loopback is allowed for development)."); }
  const publicMcpOAuth = mcpConfig ? createPublicMcpOAuth(db, mcpConfig) : null;
  const publicMcpIngress = Router();
  publicMcpIngress.use(dotPrincipalHttp.router);

  app.use(cloudRuntimeIdentityMiddleware(db));
  // Routine probes stop before session/actor resolution, even after claim.
  // Keep hostname validation and the signed-bootstrap endpoint guard above.
  app.use("/api/liveness", livenessRoutes());
  app.use("/api/ready", readinessRoutes());
  // A signed claim above commits identity before any normal request can seed
  // company data. Unclaimed probes bypass session resolution as well as SQL.
  app.use(cloudWarmStandbyMiddleware(isHttpWarmStandby, health, staticUi));
  // Deterministic preset artwork carries no tenant or agent state; serve before
  // actorMiddleware so browser image loads never trigger session SQL lookups.
  const agentAvatars = agentAvatarRoutes();
  app.use("/api", agentAvatars.router);
  const workerManager = opts.pluginWorkerManager ?? createPluginWorkerManager();
  registerDbPluginWorkerManager(db, workerManager);
  app.use("/api/customer-success/v1", customerSuccessRoutes(db, opts.storageService, {
    pluginWorkerManager: workerManager,
  }));
  const liveAuthPublicBaseUrl = () => runtimeCanonicalOrigin() ?? opts.authPublicBaseUrl;
  const freshSetup = opts.museFreshSetup && createMuseFreshSetup(opts.museFreshSetup);
  app.use(museTransportRoutes(db, liveAuthPublicBaseUrl, { freshSetup }));
  app.use(publicMcpIngress);
  // Outside clouds fetch these anonymously to verify connection identity tokens.
  setWorkloadIdentityConfiguredPublicOrigin(opts.authPublicBaseUrl);
  app.use(workloadIdentityPublicRoutes(db));
  // A person's own agent reports setup progress with the bearer token from its setup prompt.
  app.use(agentSetupProgressAgentRoutes(db));
  // Connection-intent tools carry their own short-lived, run-bound bearer and
  // must be reachable by remote adapters that intentionally do not receive an
  // agent API key. Every request revalidates the active heartbeat row.
  app.use(runtimeConnectionIntentRoutes(db));
  app.use(nativeRunMcpRoutes());
  app.use(foundryMcpRoutes(db));
  const computerFileUploadService = createComputerFileUploadService({
    db,
    storageService: opts.storageService,
    environmentRuntime: environmentRuntimeService(db, { pluginWorkerManager: workerManager }),
    pluginWorkerManager: workerManager,
  });
  app.use("/api", computerTransferDownloadRoutes(computerFileUploadService, opts.storageService));
  app.use(runnerAttachmentDownloadRoutes(db, opts.storageService));
  const hostServicesDisposers = new Map<string, () => void>();
  let lifecyclePluginsReady = false;
  const agentLifecycle = startAgentLifecycle(db, createLifecycleDriver(db, workerManager), () => lifecyclePluginsReady && !isWarmStandby() && !isIdleTaskDrainActive());
  const connectionIntentHeartbeat = heartbeatService(db, {
    pluginWorkerManager: workerManager,
  });
  const chatChannels = chatChannelService(db, {
    allowLocalVoiceBoard: opts.deploymentMode === "local_trusted",
    deferWebhookProcessing: true,
    heartbeat: connectionIntentHeartbeat,
    publicBaseUrl: opts.authPublicBaseUrl,
    githubWizardOrigin: opts.deploymentMode === "local_trusted"
      && ["127.0.0.1", "localhost", "::1"].includes(opts.bindHost ?? "")
      && Number.isInteger(opts.serverPort) && opts.serverPort! > 0
      ? `http://${opts.bindHost === "::1" ? "[::1]" : opts.bindHost}:${opts.serverPort}` : null,
    webhookPublicBaseUrl: opts.chatWebhookPublicBaseUrl,
    resolveNativeQuestion: (interaction) =>
      deliverNativeQuestionResponse(db, interaction),
    storage: opts.storageService,
  });
  if (opts.budgetResumeDelivery) opts.budgetResumeDelivery.prepareChatRetry = chatChannels.prepareFailedChatRunRetry;
  // A restart's automatic Retry of a connected conversation needs the same callback.
  registerInterruptedTurnChatRetry(chatChannels.prepareFailedChatRunRetry);
  // Voice capabilities are verified by the signed callback route, not by
  // board/agent bearer authentication. Mount before actorMiddleware so its
  // per-session Bearer cannot be mistaken for an agent API key.
  app.use(voiceWebhookRoutes(db, chatChannels.voice));
  if (opts.deploymentMode === "local_trusted") app.use("/api", localOperatorCredential().signInRoutes());
  // Internal OpenRouter trial inference proxy (authenticated strictly by
  // ephemeral per-run `pctrial_` bearer token, not board cookies or agent API
  // keys). Mount before actorMiddleware so its per-run Bearer token is not
  // rejected as an invalid agent token.
  const cloudTrialInferenceController = createCloudTrialInferenceController();
  setDefaultCloudTrialInferenceController(cloudTrialInferenceController);
  // Warm resolved experimental settings at startup so staging overrides sync
  // into PostHog cohort properties before the first request or event.
  void instanceSettingsService(db)
    .getExperimental()
    .catch(() => {});
  app.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(cloudTrialInferenceController, db));
  app.use(
    actorMiddleware(db, {
      deploymentMode: opts.deploymentMode,
      resolveSession: opts.resolveSession,
    }),
  );
  // After the actor middleware on purpose: a valid Cloud control assertion
  // REPLACES whatever actor the request otherwise resolved to, and only on
  // the one endpoint it authorizes (see the middleware for the contract).
  app.use(cloudControlMiddleware());
  app.use("/api", runtimePerfActivityMiddleware(runtimePerfTelemetry));
  app.use(authorizationReadScope);
  app.use(supportSessionAnswers(db));
  app.use(runnerCallOutcomeMiddleware(db));
  app.use(connectionEventWakeRoutes(db));
  app.use(skillAccessRequestContext);
  app.use("/api/auth", passwordAuthGuard({ disabled: opts.passwordAuthDisabled ?? isPasswordAuthDisabled() }));
  app.use("/api/auth", authRoutes(db));
  if (opts.betterAuthHandler) {
    app.all("/api/auth/{*authPath}", opts.betterAuthHandler);
  }
  app.use(llmRoutes(db));

  // Provider-authenticated ingress is intentionally outside the board
  // mutation guard. The Chat SDK adapter verifies the provider signature
  // before Paperclip persists or acts on any event.
  const emailChannels = emailChannelService(db, {
    isReconciliationEnabled: () => !isWarmStandby(),
    isBackgroundWorkEnabled: () => !isWarmStandby() && !isIdleTaskDrainActive(),
    heartbeat: connectionIntentHeartbeat,
    storage: opts.storageService,
    publicBaseUrl: opts.chatWebhookPublicBaseUrl ?? opts.authPublicBaseUrl,
  });
  app.use(emailWebhookRoutes(emailChannels));
  app.locals.fastResponses = fastResponseService(db, {
    authorizeExternal: async (tx, request) => {
      const [endpoint] = await tx.select({ provider: chatEndpoints.provider }).from(chatEndpoints).where(eq(chatEndpoints.id, request.endpointId!));
      return endpoint?.provider === "agentmail" ? emailChannels.authorizeFastResponse(tx, request) : chatChannels.authorizeFastResponse(tx, request);
    },
    publishExternal: async (tx, request, commentId, text) => {
      const [endpoint] = await tx.select({ provider: chatEndpoints.provider }).from(chatEndpoints).where(eq(chatEndpoints.id, request.endpointId!));
      if (endpoint?.provider !== "agentmail") return false;
      await emailChannels.publishFastResponse(tx, request, commentId, text);
      return true;
    },
    budgetHooks: { cancelWorkForScope: connectionIntentHeartbeat.cancelBudgetScopeWork },
    pluginWorkerManager: workerManager,
  });
  app.use(chatWebhookRoutes(chatChannels));
  // The instance validates single-use registration state and its trusted
  // current origin. These exact callback routes are the public setup returns.
  app.get("/api/chat-github/manifest/callback", async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    const redirect = await chatChannels.githubWizard.directCallback(String(req.query.state ?? ""), String(req.query.code ?? ""), req.actor);
    res.redirect(303, redirect);
  });
  app.get("/api/chat-github/cloud/callback", async (req, res) => {
    res.set("Cache-Control", "no-store"); res.set("Referrer-Policy", "no-referrer");
    res.redirect(303, await chatChannels.githubWizard.cloudCallback(String(req.query.state ?? ""), String(req.query.registration ?? ""), typeof req.query.claim === "string" ? req.query.claim : undefined, req.actor));
  });
  app.get("/api/chat-github/identity/callback", async (req, res) => {
    res.set("Cache-Control", "no-store"); res.set("Referrer-Policy", "no-referrer");
    res.redirect(303, await chatChannels.githubWizard.identityCallback(String(req.query.state ?? ""), String(req.query.code ?? ""), req.actor));
  });
  const managedAutoInstallKeys = resolveManagedBundledPluginKeys(opts.managedPluginAutoInstall);
  const bundledCatalogRoot =
    opts.bundledPluginCatalogRoot ?? resolveBundledCatalogRoot(process.env);
  const distributionPlugins = readDistributionPluginCatalog(bundledCatalogRoot, BUNDLED_PLUGIN_CATALOG);
  const bundledPluginInstalls = resolveBundledPluginInstalls(
    managedAutoInstallKeys ?? SELF_HOSTED_AUTO_INSTALL_KEYS,
    {
      catalogRoot: bundledCatalogRoot,
      env: process.env,
      enforceCatalogRoot: managedAutoInstallKeys !== null,
      distributionPlugins,
    },
  );
  const bundledPackageResolver = managedAutoInstallKeys === null ? undefined : createBundledPluginPackageResolver(bundledPluginInstalls);
  const managedBundledPluginKeys =
    managedAutoInstallKeys !== null
      ? bundledPluginInstalls.map((install) => install.pluginKey)
      : [];
  let runtimePluginLoader: Pick<PluginLoader, "loadSingle"> | null = null;
  // A sibling process can install a managed bundled plugin while this process
  // skips the mid-install row, then finish the row after this process's
  // loadAll() pass. The capabilities route may recover only those managed
  // bundles by starting their ready-but-unstarted worker lazily.
  const recoverManagedBundledPluginWorker =
    managedAutoInstallKeys !== null
      ? createManagedBundledPluginWorkerRecovery({
          managedBundledPluginKeys,
          workerManager,
          getLoader: () => runtimePluginLoader,
        })
      : undefined;

  // Mount API routes
  const api = Router();
  api.use(apiDefaultSecurityHeadersMiddleware());
  api.use(boardMutationGuard());
  api.use(projectChatConversationGuard(db));
  const apiDispatch = createPrefixDispatchRouter({ deepSplitPrefixes: ["companies", "issues"] });
  app.locals.apiDispatch = apiDispatch;
  apiDispatch.use("/health", health);
  apiDispatch.use(openApiRoutes({ deploymentMode: opts.deploymentMode }));
  apiDispatch.use(cloudInferenceRoutes(db, cloudTrialInferenceController));
  apiDispatch.use(onboardingTelemetryRoutes());
  const headlessHeartbeat = heartbeatService(db, { pluginWorkerManager: workerManager });
  apiDispatch.use(headlessIdentityRoutes(db, { deploymentMode: opts.deploymentMode }));
  apiDispatch.use(headlessChannelsSchemasRoutes(db, {
    deploymentMode: opts.deploymentMode,
    heartbeat: headlessHeartbeat,
  }));
  apiDispatch.use(headlessQueuesEventsRoutes(db, {
    deploymentMode: opts.deploymentMode,
    heartbeat: headlessHeartbeat,
  }));
  apiDispatch.use("/companies", companyRoutes(db, opts.storageService, { companyDeletionDisabled: opts.companyDeletionDisabled }));
  apiDispatch.use(storageBackendRoutes(db, opts.storageService));
  apiDispatch.use(llmRoutes(db));
  apiDispatch.use(folderRoutes(db));
  apiDispatch.use(companySkillRoutes(db, { pluginWorkerManager: workerManager }), { scopeMiddlewareToRoutes: true });
  apiDispatch.use(companySkillPolicyRoutes(db));
  apiDispatch.use(inboxAgentPolicyRoutes(db));
  apiDispatch.use(agentCommentaryRoutes(db));
  apiDispatch.use(agentChatMessageRoutes(db));
  apiDispatch.use(builtInAgentRoutes(db));
  apiDispatch.use(recordRoutes(db, opts.storageService));
  apiDispatch.use(coordinationRoutes(db, { heartbeat: headlessHeartbeat }));
  apiDispatch.use(teamsCatalogRoutes(db));
  apiDispatch.use(teamRoutes(db));
  // The setup-token login session service. The router builds it and hands it
  // back through the callback below, so the shutdown hook can cancel every live
  // session (SR-4).
  let setupTokenLoginService: SetupTokenSessionService | null = null;
  // The dedicated proxy IP or CIDR allowlist for the confidential setup-token
  // login responses (SR-7). The global `TRUST_PROXY` setting does not satisfy
  // the guard; an operator sets this allowlist to the real TLS-terminating
  // proxy addresses. An empty value keeps the confidential responses on direct
  // TLS (or a `local_trusted` loopback peer) only.
  const setupTokenLoginProxyAllowlist = (
    process.env.CLAUDE_LOGIN_TRUSTED_PROXIES ?? ""
  )
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  // The explicit operator declaration that a platform edge terminates TLS for
  // every client request (SR-7). This complements the allowlist for managed
  // platforms (Railway, Render, Fly, and the like) where the app socket is
  // always plain HTTP and the edge-proxy peer addresses are not stable or
  // documented, so `CLAUDE_LOGIN_TRUSTED_PROXIES` cannot express them. It is a
  // dedicated, single-purpose setting; the guard still never reads the global
  // `TRUST_PROXY` value.
  const setupTokenLoginEdgeTlsTerminated = /^(1|true|yes|on)$/i.test(
    (process.env.CLAUDE_LOGIN_EDGE_TLS_TERMINATED ?? "").trim(),
  );
  // Bind the production setup-token login transport. It carries the live lease
  // manager, the login-process factory over the sandbox pseudo-terminal, and the
  // durable cleanup store. The factory passes only the fixed command
  // `CLAUDE_SETUP_TOKEN_COMMAND`; it never reads a command from a
  // route, a request body, or an adapter configuration. The durable store and the
  // startup reaper are live now, so a restart reaps a leftover lease.
  //
  // The live sandbox pseudo-terminal opener binds inside the sandbox provider
  // worker, so the server process does not hold the raw sandbox process. The
  // opener drives the worker through the plugin worker manager route gate.
  // The manager mints a host-owned route identifier, permits one
  // active credential pseudo-terminal per worker, binds the worker session
  // identifier one time for output only, and terminalizes the route on every open
  // failure path. With the opener supplied, the provider acquires a lease and the
  // start route drives a live login instead of the fixed 503.
  const setupTokenLoginTransport = buildSetupTokenLoginTransport({
    sandbox: createProductionSetupTokenSandboxProvider({
      db,
      environments: environmentService(db),
      environmentRuntime: environmentRuntimeService(db, {
        pluginWorkerManager: workerManager,
      }),
      openLivePtySession: createWorkerBoundLoginPtyOpener({
        workerManager,
        environments: environmentService(db),
        log: (line) => logger.info(line),
      }),
      log: (line) => logger.info(line),
    }),
    store: createProductionSetupTokenCleanupStore(db),
    // Bind the atomic credential-claim writer, so a completed login transitions
    // the durable row to `stored` and stores the minted token in one control-plane
    // transaction. The writer reads the company and the owner only from the
    // immutable session scope. The confirm-replacement flow owns rotation. Without
    // this writer the router falls back to the deferred, fail-closed 503 and never
    // stores the token.
    completeCredential: createSetupTokenSecretWriter({ db }),
    // Forward the login runner diagnostic lines to the server logger. The
    // runner is the sole producer, and every line is a fixed, non-secret
    // literal. Without this sink the diagnostics fall back to a no-op in
    // production, so a failed login leaves no log trail.
    log: (line) => logger.info(line),
  });
  const agentPrewarmCoordinator = createAgentPrewarmCoordinator(db, {
    pluginWorkerManager: workerManager,
  });
  apiDispatch.use(
    agentRoutes(db, {
      chatRunRetries: chatChannels,
      pluginWorkerManager: workerManager,
      agentPrewarmCoordinator,
      deploymentMode: opts.deploymentMode,
      confidentialProxyAllowlist: setupTokenLoginProxyAllowlist,
      confidentialEdgeTlsTerminated: setupTokenLoginEdgeTlsTerminated,
      setupTokenLogin: setupTokenLoginTransport,
      onSetupTokenLoginService: (service) => {
        // Capture the service, so the graceful-shutdown hook cancels every live
        // session and releases each lease. The standalone scheduled reaper owns
        // the startup and interval lease cleanup now (SR-4).
        setupTokenLoginService = service;
      },
    }),
  );
  apiDispatch.use(
    computerFileUploadRoutes(db, computerFileUploadService, {
      publicBaseUrl: liveAuthPublicBaseUrl,
    }),
  );
  apiDispatch.use(agentPermissionGrantRoutes(db));
  apiDispatch.use(agentInteractionPermissionRoutes(db));
  apiDispatch.use(assetRoutes(db, opts.storageService));
  apiDispatch.use(agentProfileAvatarRoutes(db, opts.storageService));
  apiDispatch.use(projectToolRoutes(db));
  apiDispatch.use(taskWorkspaceRoutes(db));
  apiDispatch.use(projectRoutes(db, opts.storageService), { scopeMiddlewareToRoutes: true });
  apiDispatch.use(issueTreeControlRoutes(db, { pluginWorkerManager: workerManager }));
  apiDispatch.use(fileResourceRoutes(db, { remoteFiles: createRemoteWorkspaceFiles(db, {
    environmentRuntime: environmentRuntimeService(db, { pluginWorkerManager: workerManager }),
    loadSavedWorkspace: createSavedWorkspaceLoader(db, opts.storageService),
    openSavedWorkspaceArchive: createSavedWorkspaceArchiveOpener(db, opts.storageService),
  }) }));
  apiDispatch.use(routineRoutes(db, { pluginWorkerManager: workerManager }));
  apiDispatch.use(tailscaleConnectionRoutes(db));
  apiDispatch.use(workloadIdentityRoutes(db));
  apiDispatch.use(agentSetupProgressBoardRoutes(db));
  apiDispatch.use(routineSuggestionRoutes(db, { pluginWorkerManager: workerManager }));
  apiDispatch.use(routineTemplateRoutes(db, { pluginWorkerManager: workerManager }));
  apiDispatch.use(routineTemplateOfferRoutes(db, { pluginWorkerManager: workerManager }));
  apiDispatch.use(
    environmentRoutes(db, {
      pluginWorkerManager: workerManager,
      retryPendingEnvironmentCleanup: input => connectionIntentHeartbeat.sweepPendingCleanupLeases({ environmentRetry: input }),
      recoverMissingPluginWorker: recoverManagedBundledPluginWorker
        ? {
            pluginKeys: managedBundledPluginKeys,
            startWorker: recoverManagedBundledPluginWorker,
          }
        : undefined,
    }),
  );
  apiDispatch.use(executionWorkspaceRoutes(db, { pluginWorkerManager: workerManager }));
  apiDispatch.use(emailRoutes(db, emailChannels));
  apiDispatch.use(goalRoutes(db));
  apiDispatch.use(responsibilityRoutes(db, { heartbeat: connectionIntentHeartbeat }));
  apiDispatch.use(responsibilityAreaRoutes(db));
  apiDispatch.use(responsibilityBarRoutes(db, { heartbeat: connectionIntentHeartbeat }));
  apiDispatch.use(responsibilityDashboardRoutes(db, { heartbeat: connectionIntentHeartbeat }));
  apiDispatch.use(responsibilitySummaryRoutes(db));
  apiDispatch.use(responsibilityAutomationRoutes(db, { heartbeat: connectionIntentHeartbeat, pluginWorkerManager: workerManager }));
  apiDispatch.use(responsibilityStatusReportRoutes(db, { heartbeat: connectionIntentHeartbeat }));
  apiDispatch.use(responsibilityMetricRoutes(db));
  apiDispatch.use(responsibilityRunRoutes(db));
  apiDispatch.use(onboardingSeedRoutes(db));
  apiDispatch.use(onboardingChatRoutes(db));
  apiDispatch.use(voiceSessionRoutes(db, chatChannels.voice));
  apiDispatch.use(approvalRoutes(db, { pluginWorkerManager: workerManager }));
  apiDispatch.use(secretRoutes(db));
  apiDispatch.use(managedAgentProfileRoutes(db));
  apiDispatch.use(remoteAgentProfileRoutes(db));
  apiDispatch.use(
    chatChannelRoutes(db, {
      heartbeat: connectionIntentHeartbeat,
      publicBaseUrl: opts.authPublicBaseUrl,
      storage: opts.storageService,
      service: chatChannels,
    }),
  );
  const trustedLocalStdioRuntimeHost =
    process.env.PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST ??
    process.env.PAPERCLIP_TOOL_RUNTIME_TRUSTED_HOST ??
    null;
  apiDispatch.use(costRoutes(db, { pluginWorkerManager: workerManager }));
  apiDispatch.use(activityRoutes(db));
  apiDispatch.use(dashboardRoutes(db));
  apiDispatch.use(attentionRoutes(db, {
    pluginWorkerManager: workerManager,
    decisionServiceOptions: opts.decisionServiceOptions,
  }));
  apiDispatch.use(decisionTrainingRoutes(db));
  apiDispatch.use(decisionRoutes(db, opts.decisionServiceOptions));
  apiDispatch.use(decisionQueueRoutes(db));
  apiDispatch.use(userProfileRoutes(db));
  apiDispatch.use(sidebarBadgeRoutes(db));
  apiDispatch.use(sidebarPreferenceRoutes(db));
  apiDispatch.use(recentTaskRoutes(db));
  apiDispatch.use(announcementRoutes(db, { ...opts.announcements, version: opts.hostVersion ?? serverVersion }));
  apiDispatch.use(resourceMembershipRoutes(db));
  apiDispatch.use(primaryAgentRoutes(db));
  apiDispatch.use(workspacePreferenceRoutes(db));
  apiDispatch.use(inboxDismissalRoutes(db));
  apiDispatch.use(instanceSettingsRoutes(db, workerManager, opts.prepareIdleDatabaseBackup, opts.idleDeadlineOwners,
    input => resourceLifecycleDelivery.prepareForIdleSleep(input)));
  apiDispatch.use(ephemeralEnrollmentRoutes(db));
  if (opts.databaseBackupService) {
    apiDispatch.use(instanceDatabaseBackupRoutes(opts.databaseBackupService));
  }
  if (serverMetrics) apiDispatch.use(instanceServerMetricsRoutes(serverMetrics));
  apiDispatch.use(runtimePerfDiagnosticsRoutes(runtimePerfTelemetry));
  const pluginRegistry = pluginRegistryService(db);
  const eventBus = createPluginEventBus();
  setPluginEventBus(eventBus);
  const jobStore = pluginJobStore(db);
  const lifecycle = pluginLifecycleManager(db, { workerManager });
  // Seed the plugin-provided connector lookups; readers refresh them again
  // from the plugins table whenever they need a current answer.
  setPluginConnectorWorkers(workerManager);
  void loadPluginAppCatalog(db)
    .catch((error) => logger.warn({ err: error }, "Could not load plugin connector catalog"));
  const scheduler = createPluginJobScheduler({
    isBackgroundWorkEnabled: () => !isWarmStandby() && !isIdleTaskDrainActive(),
    db,
    jobStore,
    workerManager,
  });
  const toolDispatcher = createPluginToolDispatcher({
    workerManager,
    lifecycleManager: lifecycle,
    db,
  });
  const gatewayOAuthAccess = toolAccessService(db, {
    deploymentMode: opts.deploymentMode,
    deploymentExposure: opts.deploymentExposure,
    trustedLocalStdioRuntimeHost,
  });
  const toolActionDeliveries = toolActionDeliveryService(db, heartbeatService(db, { pluginWorkerManager: workerManager }));
  const toolGateway = createToolGatewayService(db, {
    budgetHooks: { cancelWorkForScope: heartbeatService(db, { pluginWorkerManager: workerManager }).cancelBudgetScopeWork },
    onToolActionSettled: (id) => toolActionDeliveries.deliver(id),
    // Suppress synthetic recovery of the superseded review. The normal Stop
    // lifecycle still releases and reconsiders saved inputs.
    stopSupersededGitHubReviewRun: (runId) => heartbeatService(db, { pluginWorkerManager: workerManager }).cancelRun(
      runId, "A replacement GitHub review is queued for the current head",
      { errorCode: "github_review_superseded", expectedStatus: "running", suppressImmediateRecovery: true },
    ),
    pluginToolDispatcher: toolDispatcher,
    deploymentMode: opts.deploymentMode,
    deploymentExposure: opts.deploymentExposure,
    trustedLocalStdioRuntimeHost,
    oauthGrantRefresher: (input) =>
      gatewayOAuthAccess.refreshOAuthGrantCredentials(input),
  });
  // Issue routes are intentionally mounted after the gateway is constructed because
  // issue approval endpoints delegate to it. The intervening routers use distinct
  // route prefixes, so this dependency does not change issue-route precedence.
  apiDispatch.use("/issues", issueDetailEtagMiddleware);
  apiDispatch.use(issueRoutes(db, opts.storageService, {
    chatRunRetries: chatChannels,
    pluginWorkerManager: workerManager,
    approveToolActionRequest: (input) => toolGateway.approveActionRequest(input),
    declineToolActionRequest: (input) => toolGateway.declineActionRequest(input),
  }), { scopeMiddlewareToRoutes: true });
  apiDispatch.use(slackToolRoutes(db, opts.authPublicBaseUrl));
  apiDispatch.use(microsoftTeamsToolRoutes(db, opts.authPublicBaseUrl));
  apiDispatch.use(discordToolRoutes(db, opts.authPublicBaseUrl));
  apiDispatch.use(telegramToolRoutes(db));
  app.locals.toolGateway = toolGateway;
  registerAssignedMcpGateway(db, toolGateway);
  app.locals.toolActionDeliveries = toolActionDeliveries;
  app.use(mcpGatewayProtocolRoutes(toolGateway));
  apiDispatch.use(decisionModelRoutes(db));
  apiDispatch.use(agentObservabilityRoutes(db, { deploymentMode: opts.deploymentMode, deploymentExposure: opts.deploymentExposure }));
  apiDispatch.use(toolTimingRoutes(db));
  apiDispatch.use(fastResponseRoutes(db, { pluginWorkerManager: workerManager }));
  apiDispatch.use(linkPreviewRoutes(db));
  apiDispatch.use(promptInjectionPreventionRoutes(db));
  apiDispatch.use(aiConnectionRoutes(db, { deploymentMode: opts.deploymentMode, deploymentExposure: opts.deploymentExposure, trustedLocalStdioRuntimeHost, pluginWorkerManager: workerManager }));
  apiDispatch.use(microsoftFoundryRoutes(db));
  apiDispatch.use(awsAgentCoreRoutes(db));
  apiDispatch.use(
    toolAccessRoutes(db, {
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      authPublicBaseUrl: opts.authPublicBaseUrl,
      trustedLocalStdioRuntimeHost,
      toolGateway,
      connectionIntentHeartbeat,
      pluginWorkerManager: workerManager,
    }),
  );
  apiDispatch.use(connectionIntentBoardRoutes(db, connectionIntentHeartbeat));
  const jobCoordinator = createPluginJobCoordinator({
    db,
    lifecycle,
    scheduler,
    jobStore,
  });
  const hostServiceCleanup = createPluginHostServiceCleanup(
    lifecycle,
    hostServicesDisposers,
  );
  let viteHtmlRenderer: ReturnType<typeof createCachedViteHtmlRenderer> | null =
    null;
  let viteDevServer: { close(): Promise<void> } | null = null;
  let viteHmrServer: HttpServer | null = null;
  const loader = pluginLoader(
    db,
    {
      localPluginDir: opts.localPluginDir ?? DEFAULT_LOCAL_PLUGIN_DIR,
      migrationDb: opts.pluginMigrationDb,
      assertPackageActivation: bundledPackageResolver?.assertActivation ?? distributionPluginActivationGuard(bundledCatalogRoot, distributionPlugins, managedAutoInstallKeys),
      resolvePackageRoot: bundledPackageResolver?.resolve,
      prebuiltOnly: managedAutoInstallKeys !== null,
      enableLocalFilesystem: managedAutoInstallKeys === null,
      enableNpmDiscovery: managedAutoInstallKeys === null,
    },
    {
      workerManager,
      eventBus,
      jobScheduler: scheduler,
      jobStore,
      toolDispatcher,
      lifecycleManager: lifecycle,
      instanceInfo: {
        instanceId: opts.instanceId ?? "default",
        hostVersion: opts.hostVersion ?? serverVersion,
        deploymentMode: opts.deploymentMode,
        deploymentExposure: opts.deploymentExposure,
      },
      buildHostHandlers: (pluginId, manifest) => {
        const notifyWorker = (method: string, params: unknown) => {
          const handle = workerManager.getWorker(pluginId);
          if (handle) handle.notify(method, params);
        };
        const services = buildHostServices(
          db,
          pluginId,
          manifest.id,
          eventBus,
          notifyWorker,
          {
            pluginWorkerManager: workerManager,
            manifest,
            spanCatalog: distributionSpanCatalog(distributionPlugins, managedAutoInstallKeys, manifest),
          },
        );
        hostServicesDisposers.set(pluginId, () => services.dispose());
        return createHostClientHandlers({
          pluginId,
          capabilities: manifest.capabilities,
          services,
        });
      },
    },
  );
  runtimePluginLoader = loader;
  workerManager.setActivationTimeoutRecovery?.(plugin => loader.requestActivationTimeoutRecovery(plugin));
  const browserUse = browserUseService(db, undefined,
    { cancelWorkForScope: heartbeatService(db, { pluginWorkerManager: workerManager }).cancelBudgetScopeWork },
    (session, run) => toolGateway.browserUseSessionAuthorized({ ...session, runId: run.heartbeatRunId, invocationId: run.invocationId }));
  apiDispatch.use(browserUseRoutes(db, browserUse));
  apiDispatch.use(toolGatewayRoutes(db, toolGateway));
  apiDispatch.use(mcpAppsRoutes(db, toolGateway));
  apiDispatch.use(mcpSkillsRoutes(db, toolGateway));
  apiDispatch.use(
    pluginRoutes(
      db,
      loader,
      { scheduler, jobStore },
      { workerManager },
      { toolDispatcher },
      { workerManager },
      { toolGateway },
    ),
  );
  apiDispatch.use(
    adapterRoutes({
      db,
      resolveRunnerTarget: (companyId, environmentId) => resolveAgentRunnerTargetForCompany(db, companyId, environmentId, undefined, workerManager),
      getOpenAiDotEnabled: async () =>
        (await instanceSettingsService(db).getExperimental())
          .enableOpenAiDot === true,
    }),
  );
  apiDispatch.use(
    accessRoutes(db, {
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      bindHost: opts.bindHost,
      allowedHostnames: opts.allowedHostnames,
      authPublicBaseUrl: opts.authPublicBaseUrl,
    }),
  );
  let publicMcpEvents: PublicMcpEvents | null = null;
  const grokDispatcher = createGrokRoutineDispatcher(db, () => !isWarmStandby() && !isIdleTaskDrainActive());
  let dotMcpEvents: PublicMcpEvents | null = null;
  if (publicMcpOAuth) {
    const dispatch = createMcpApiDispatch(api, app.locals);
    publicMcpEvents = createPublicMcpEvents(db, publicMcpOAuth, dispatch, {
      isBackgroundWorkEnabled: () => !isWarmStandby() && !isIdleTaskDrainActive(),
    });
    const transfers = createPublicMcpTransfers(db, publicMcpOAuth, dispatch, opts.storageService);
    publicMcpIngress.use(transfers.router);
    publicMcpIngress.use(publicMcpIngressRoutes(publicMcpOAuth, createPublicMcpExecutor(db, publicMcpOAuth, dispatch, transfers), publicMcpEvents));
    const dotOAuth = createPublicMcpOAuth(db, livePublicMcpConfig(() => publicMcpOAuth.config.origin, DOT_RUNNER_MCP_PATH, publicMcpOAuth.config.authorizationOrigin));
    dotPrincipalOAuth = dotOAuth;
    dotMcpEvents = createPublicMcpEvents(db, dotOAuth, dispatch, { enableDotRunner: true, isBackgroundWorkEnabled: () => !isWarmStandby() && !isIdleTaskDrainActive() });
    const grokTransfers = createPublicMcpTransfers(db, dotOAuth, dispatch, opts.storageService, { pathPrefix: "/mcp/runner/files",
      agentSession: { authorize: (principal, sessionId, taskId, write, database) => dotRunnerBroker(database ?? db).authorizeFileSession(principal, sessionId, taskId, write) } });
    publicMcpIngress.use(grokTransfers.router);
    publicMcpIngress.use(publicMcpIngressRoutes(dotOAuth, createPublicMcpExecutor(db, dotOAuth, dispatch), dotMcpEvents, createDotRunnerMcpTools(db, connectionIntentHeartbeat, grokTransfers, dispatch, () => dotOAuth.config.origin)));
    apiDispatch.use(publicMcpManagementRoutes(publicMcpOAuth, dotOAuth));
    apiDispatch.use(dotRunnerRoutes(db, () => dotOAuth.config.resource));
    apiDispatch.use(grokBotRoutes(db, () => dotOAuth.config.resource));
    apiDispatch.use(claudeDuetRoutes(db, () => dotOAuth.config.resource));
  }

  apiDispatch.use(museBoardRoutes(db, liveAuthPublicBaseUrl, { freshSetup }));
  apiDispatch.use(museQualificationRoutes(db));
  api.use(apiDispatch);
  if (serverMetrics) app.use("/api", serverMetricsAgentPreHandler(serverMetrics));
  app.use("/api", api);
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API route not found" });
  });
  app.use(
    pluginUiStaticRoutes(db, {
      localPluginDir: opts.localPluginDir ?? DEFAULT_LOCAL_PLUGIN_DIR,
      resolvePackageRoot: bundledPackageResolver?.resolve,
      allowDevFeatures: opts.uiMode === "vite-dev",
    }),
  );

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  if (opts.uiMode === "static") {
    // Try published location first (server/ui-dist/), then monorepo dev location (../../ui/dist)
    const candidates = [
      path.resolve(__dirname, "../ui-dist"),
      path.resolve(__dirname, "../../ui/dist"),
    ];
    const uiDist = candidates.find((p) =>
      fs.existsSync(path.join(p, "index.html")),
    );
    if (uiDist) {
      staticUi.use("/assets", compressedUiAssets(path.join(uiDist, "assets")));
      staticUi.use(staticUiCompression());
      // Hashed asset files (Vite emits them under /assets/<name>.<hash>.<ext>)
      // never change once built, so they can be cached aggressively.
      staticUi.use(
        "/assets",
        staticUiFiles(path.join(uiDist, "assets"), {
          maxAge: "1y",
          immutable: true,
        }),
      );
      if (process.env.PAPERCLIP_SHARED_UI_ASSETS === "true") {
        const retained = retainedUiAssets(createStorageProviderFromConfig(loadStorageConfig()));
        // Publish while the routes below are built; the outcome is awaited
        // before the first background work starts. The promise settles to the
        // failure instead of rejecting, so it is never an unhandled rejection.
        app.locals.retainedUiAssetsPublication = trackIdleWork(publishRetainedUiAssetsAtStartup(retained, path.join(uiDist, "assets"), error =>
          logger.error({ err: error }, "Shared UI assets could not be published because storage is unavailable; serving this build from local files"))
          .then(() => null, (error: unknown) => ({ error })));
        staticUi.use("/assets", retained.serve);
      }
      // Serve root/index through the same runtime HTML transform as SPA routes.
      staticUi.get(["/", "/index.html"], (req, res) => {
        const html = applyUiContentSecurityPolicy(res, readBrandedStaticIndexHtml(uiDist, req.path, liveAuthPublicBaseUrl()));
        res
          .type("html")
          .set("Cache-Control", "no-cache")
          .send(html);
      });
      // Non-hashed static files (favicon.ico, manifest, robots.txt, etc.):
      // short cache so operators who swap them out see the new version
      // reasonably fast, with must-revalidate overrides for index.html and
      // sw.js (see staticUiCacheControl for why those two).
      staticUi.use(
        staticUiFiles(uiDist, {
          maxAge: "1h",
          setHeaders(res, filePath) {
            const override = staticUiCacheControl(filePath);
            if (override) {
              res.set("Cache-Control", override);
            }
          },
        }),
      );
      // SPA fallback. Only for non-asset routes — if the browser asks for
      // /assets/something.js that doesn't exist, we must NOT serve the HTML
      // shell: the browser would try to load it as a JavaScript module, fail
      // with a MIME-type error, and cache that broken response. Return 404
      // instead. The index.html response itself is no-cache so a subsequent
      // deploy's updated asset hashes are picked up on next load.
      staticUi.get(/.*/, (req, res) => {
        if (req.path.startsWith("/assets/")) {
          res.status(404).end();
          return;
        }
        const html = applyUiContentSecurityPolicy(res, readBrandedStaticIndexHtml(uiDist, req.path, liveAuthPublicBaseUrl()));
        res
          .status(200)
          .set("Content-Type", "text/html")
          .set("Cache-Control", "no-cache")
          .end(html);
      });
    } else {
      console.warn("[paperclip] UI dist not found; running in API-only mode");
    }
    if (process.env.PAPERCLIP_MANAGED_RUNTIME_EXPOSURE === "tailscale_https") {
      // The managed-runtime supervisor waits for the app port AND its derived
      // Vite HMR companion port to bind before publishing the service. Static
      // mode has no Vite, so bind the same placeholder listener dev mode uses
      // or the supervisor kills a healthy server at the readiness deadline
      // (PAP-18043).
      const hmrServer = createHttpServer((_req, res) => {
        res.writeHead(426, { "Content-Type": "text/plain" });
        res.end("Upgrade Required");
      });
      await listenViteHmrServer(
        hmrServer,
        resolveViteHmrPort(opts.serverPort),
        opts.bindHost,
      );
      viteHmrServer = hmrServer;
    }
  }

  if (opts.uiMode === "vite-dev") {
    const uiRoot = path.resolve(__dirname, "../../ui");
    const publicUiRoot = path.resolve(uiRoot, "public");
    const hmrPort = resolveViteHmrPort(opts.serverPort);
    const hmrHost = resolveViteHmrHost(opts.bindHost);
    const hmrProtocol = resolveViteHmrProtocol(
      process.env.PAPERCLIP_VITE_HMR_PROTOCOL,
    );
    const hmrServer = createHttpServer((_req, res) => {
      res.writeHead(426, { "Content-Type": "text/plain" });
      res.end("Upgrade Required");
    });
    const { createServer: createViteServer } = await import("vite");
    const configuredViteCacheDir = process.env.PAPERCLIP_VITE_CACHE_DIR?.trim();
    const vite = await createViteServer({
      root: uiRoot,
      ...(configuredViteCacheDir
        ? { cacheDir: path.resolve(configuredViteCacheDir) }
        : {}),
      appType: "custom",
      // Vite otherwise discovers every HTML entry below the UI root. Generated
      // Storybook output can reference dependencies that are intentionally not
      // part of the application install, poisoning a clean embedded dev-server
      // cache before the browser opens. The embedded UI has one real entry.
      optimizeDeps: { entries: [path.resolve(uiRoot, "index.html")] },
      server: {
        // Listener binding and browser HMR hostname are deliberately separate:
        // exposed branch runtimes stay loopback-only while the browser uses the
        // current MagicDNS hostname through the broker's HTTPS listener.
        host: opts.bindHost,
        middlewareMode: true,
        hmr: {
          server: hmrServer,
          ...(hmrHost ? { host: hmrHost } : {}),
          ...(hmrProtocol ? { protocol: hmrProtocol } : {}),
          port: hmrPort,
          clientPort: hmrPort,
        },
        allowedHosts: privateHostnameGateEnabled
          ? Array.from(privateHostnameAllowSet)
          : undefined,
      },
    });
    try {
      await listenViteHmrServer(hmrServer, hmrPort, opts.bindHost);
    } catch (error) {
      await vite.close();
      throw error;
    }
    viteDevServer = vite;
    viteHmrServer = hmrServer;
    viteHtmlRenderer = createCachedViteHtmlRenderer({
      vite,
      uiRoot,
      brandHtml: applyUiBranding,
      getPublicOrigin: liveAuthPublicBaseUrl,
    });
    const renderViteHtml = viteHtmlRenderer;

    if (fs.existsSync(publicUiRoot)) {
      staticUi.use(staticUiFiles(publicUiRoot, { index: false }));
    }
    staticUi.get(/.*/, async (req, res, next) => {
      if (!shouldServeViteDevHtml(req)) {
        next();
        return;
      }
      try {
        const html = applyUiContentSecurityPolicy(res, await renderViteHtml.render(req.originalUrl), {
          // The dev client's HMR socket listens on its own port.
          devConnectSources: [`ws://*:${hmrPort}`],
        });
        res.status(200).set({ "Content-Type": "text/html" }).end(html);
      } catch (err) {
        next(err);
      }
    });
    staticUi.use(vite.middlewares);
  }

  app.use(photonLinkPreviewRoutes(db, liveAuthPublicBaseUrl));
  if (opts.uiMode !== "none") app.use(sandboxedFrameRoutes());
  app.use(staticUi);
  app.use(errorHandler);

  // A build whose asset names collide with different published bytes refuses
  // to start, so the outcome is known before any job, queue, or run starts.
  const retainedUiAssetsPublication = await (app.locals.retainedUiAssetsPublication as Promise<{ error: unknown } | null> | undefined);
  if (retainedUiAssetsPublication) throw retainedUiAssetsPublication.error;

  jobCoordinator.start();
  const deliveryWork = createDeliveryWorkCoordinator({
    owner: db,
    canRun: () => !isWarmStandby() && !isIdleTaskDrainActive(),
    canReconcile: () => !isWarmStandby(),
    maxConcurrentRuns: DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS,
    onError: (err, queue) => logger.error({ err, queue }, "Delivery reconciliation failed"),
  });
  app.locals.deliveryWork = deliveryWork;
  await scheduler.start(deliveryWork);
  const agentLifecycleDelivery = deliveryWork.register(DELIVERY_QUEUES.agentLifecycle, {
    retryMs: 1_000,
    run: () => agentLifecycle.sweep(),
    hasPending: () => agentLifecycle.hasPending(),
    nextRunAt: () => agentLifecycle.nextRunAt(),
  });
  agentLifecycle.setWake(agentLifecycleDelivery.wake);
  const clientMirror = startMcpClientMirrorSync(db, deliveryWork, () => mcpConfig?.origin, { authorizationOrigin: mcpConfig?.authorizationOrigin });
  const unregisterMcpOwners = registerIdleMcpOwners(db, { config: mcpConfig, personal: publicMcpEvents, dot: dotMcpEvents, clientMirrorInstanceId: () => clientMirror.getInstanceId() });
  const revocationIndex = startMcpRevocationIndexSync(db, deliveryWork);
  startMcpIngressHandoffExpiry(db, deliveryWork);
  const computerUploadCleanupWorker = deliveryWork.register(
    DELIVERY_QUEUES.computerUploadCleanup,
    {
      retryMs: 5000,
      pausePassiveMaintenance: true,
      async run(signal) {
        await computerFileUploadService.runMaintenance(signal);
      },
      hasPending: async () => computerFileUploadService.hasPendingCleanup(),
      nextRunAt: () => computerFileUploadService.nextDeadlineAt(),
    },
  );
  const unsubscribeComputerUploadDeadlines = computerFileUploadService.onDeadlineChange(() => {
    computerUploadCleanupWorker.wake();
  });
  publicMcpEvents?.start(deliveryWork);
  dotMcpEvents?.start(deliveryWork);
  if (publicMcpOAuth) grokDispatcher.start(deliveryWork);
  const stopMuseMaintenance = startMuseMaintenance(db, deliveryWork, async () => {
    const state = await connectionIntentHeartbeat.resolveSchedulingSuppression(true);
    return !state.suppressed || state.reason === "task_drain";
  });
  const resourceLifecycleDelivery = registerPluginLifecycleDelivery(deliveryWork, db, workerManager, lifecycle);
  await resourceLifecycleDelivery.ready;
  if (opts.feedbackExportService) {
    deliveryWork.register(DELIVERY_QUEUES.feedback, {
      retryMs: FEEDBACK_EXPORT_FLUSH_INTERVAL_MS,
      run: (signal) => opts.feedbackExportService!.flushPendingFeedbackTraces({ signal }),
      hasPending: () => opts.feedbackExportService!.hasPendingFeedbackTraces(),
    });
  }
  registerChatDeliveryWork(deliveryWork, chatChannels, () => !isIdleTaskDrainActive());
  registerChatActionWork(deliveryWork, chatChannels, () => !isIdleTaskDrainActive());
  chatChannels.voice.registerReportWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.voice.registerRecoveryWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.voice.registerReplyWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.voice.inbound.registerCleanupWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.voice.inbound.registerRetentionWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.registerReceiverWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.registerTeamsConsentExpiryWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.registerTeamsAttemptRecoveryWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.registerInteractionContinuationWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  registerGitHubReviewProjectionWork(db, deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.registerGitHubReviewCheckWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.registerGitHubTerminalResponseWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.registerGitHubAcknowledgementWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.registerTerminalConfirmationWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatChannels.registerCommandWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  nativeChatProgressWork(db).register(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatInboundWakeNoticeWork(chatChannels).register(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatFailedRetryNoticeWork(chatChannels).register(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  chatRunMilestoneWork(db, opts.authPublicBaseUrl).register(
    deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive(),
  );
  emailChannels.start();
  chatChannels.registerGitHubWebhookRecoveryWork(deliveryWork, () => !isWarmStandby() && !isIdleTaskDrainActive());
  const importSpoolCleanup = registerImportSpoolCleanupWork(db, deliveryWork,
    resolveDefaultImportTransferSpoolRoot(), () => !isWarmStandby() && !isIdleTaskDrainActive());
  registerBrowserUseCleanup(deliveryWork, browserUse, () => !isIdleTaskDrainActive());
  deliveryWork.register(DELIVERY_QUEUES.claimLeaseExpiry, createClaimLeaseExpiryWorker(db).deliveryTask);
  deliveryWork.register(DELIVERY_QUEUES.scheduledBoardPosts, createScheduledBoardPostsWorker(db).deliveryTask);
  const hb = heartbeatService(db, { pluginWorkerManager: workerManager });
  deliveryWork.register(
    DELIVERY_QUEUES.managedChannelPools,
    createManagedChannelPoolWorker(db, hb).deliveryTask,
  );
  const staleRunWatchdog = createStaleRunWatchdog({
    db,
    cancelRun: (runId, reason, options) => hb.cancelRun(runId, reason, options),
    scheduleRetry: async (runId) => {
      const result = await hb.scheduleBoundedRetry(runId);
      return { outcome: result.outcome };
    },
    postDiscord: process.env.PAPERCLIP_STALE_RUN_WATCHDOG_WEBHOOK_URL
      ? async (embed) => {
          const url = process.env.PAPERCLIP_STALE_RUN_WATCHDOG_WEBHOOK_URL as string;
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ embeds: [{ ...embed, timestamp: new Date().toISOString() }] }),
          });
          if (!res.ok) throw new Error(`stale run watchdog: Discord webhook rejected with status ${res.status}`);
        }
      : undefined,
  });
  const staleRunWatchdogTimer = setInterval(() => {
    if (isWarmStandby() || isIdleTaskDrainActive()) return;
    void staleRunWatchdog.sweep().catch((err) => logger.warn({ err }, "stale run watchdog sweep failed"));
  }, 12 * 60 * 60 * 1000);
  staleRunWatchdogTimer.unref?.();
  setTimeout(() => {
    if (isWarmStandby() || isIdleTaskDrainActive()) return;
    void staleRunWatchdog.sweep().catch((err) => logger.warn({ err }, "stale run watchdog sweep failed"));
  }, 5 * 60 * 1000).unref?.();


  void companyTransferRunService
    .recoverStrandedApplyingRuns(db)
    .then((recovered) => {
      if (recovered.length > 0) {
        logger.warn(
          { count: recovered.length, runIds: recovered },
          "failed company transfer runs stranded in applying by a restart",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "stranded company transfer apply recovery failed");
    });
  void toolDispatcher.initialize().catch((err) => {
    logger.error({ err }, "Failed to initialize plugin tool dispatcher");
  });
  const devWatcher = managedAutoInstallKeys !== null ? null : createPluginDevWatcher(
    lifecycle,
    async (pluginId) =>
      (await pluginRegistry.getById(pluginId))?.packagePath ?? null,
    undefined,
    { unwatchedRoots: [bundledCatalogRoot] },
  );
  // Auto-provision bundled plugins so their providers are registered for
  // agent runs. Bundles are excluded from the pnpm
  // workspace and built standalone into the image (see Dockerfile), then
  // installed here from their local paths. This runs BEFORE loadAll() so
  // loadAll() can activate them in the same startup pass.
  //
  // Workers are started exactly once, by loadAll(): the `lifecycle` manager
  // above is constructed without a runtime-capable loader
  // (pluginLifecycleManager(db, { workerManager }) — no `loader` option), so
  // the lifecycle.load() that ensureBundledPlugins performs per newly
  // installed bundle only records the `ready` status and does not spawn a
  // worker (see activateReadyPlugin in services/plugin-lifecycle.ts).
  //
  // Managed instances (`plugins.autoInstall` from PAPERCLIP_MANAGED_CONFIG)
  // drive the key list from the control plane; self-hosted instances keep
  // the pre-existing behavior of ensuring only the kubernetes bundle.
  //
  // Resolution is deliberately synchronous and NOT fail-safe: an
  // unknown key or a path escaping the bundled catalog root throws out of
  // createApp so a managed instance refuses to start (positive allowlist,
  // fail closed).
  // SAFETY: installation is fully fail-safe. Any failure
  // (missing bundle, install error, load error) is caught, logged, and
  // swallowed per plugin so the server ALWAYS finishes booting. A degraded
  // boot (a provider unavailable, some agents cannot run) is strictly
  // preferable to a crash loop.
  //
  // The chain is not awaited here (createApp stays fast), but the settled
  // promise is exposed via `app.locals.bundledPluginsStartup` so boot steps
  // that must not outrun plugin availability — managed sandbox environments
  // (`applyManagedEnvironments`) run before the heartbeat resumes queued
  // runs — can sequence on it. It never rejects.
  const managedUninstall = resolveManagedPluginUninstallKeys(managedAutoInstallKeys === null ? [] : opts.managedPluginUninstall ?? [], distributionPlugins);
  if (managedUninstall.unknownKeys.length > 0) logger.warn({ keys: managedUninstall.unknownKeys }, "managed plugin uninstall keys are not in the bundled catalog");
  const operatorManagedPlugins =
    managedAutoInstallKeys !== null && getHiddenSettings().has("instance.plugins");
  const bundledPluginManifestsReady = uninstallManagedPlugins(managedUninstall.pluginKeys, {
    registry: pluginRegistry, lifecycle, logger, retireConnections: (pluginKey) => retirePluginAppConnections(db, pluginKey),
  }).then(() => ensureBundledPlugins(
    bundledPluginInstalls,
    {
      registry: pluginRegistry,
      loader,
      lifecycle,
      logger,
      handoverSandboxProviderState: (input) => handoverSupersededSandboxProviderState(db, input),
    },
    {
      reinstallUninstalled: managedAutoInstallKeys !== null,
      preservePackagePath: managedAutoInstallKeys !== null,
      autoApproveDistributionCapabilities: managedAutoInstallKeys !== null,
      recoverUpgradePendingDistributionPlugins: operatorManagedPlugins,
    },
  ));
  app.locals.bundledPluginManifestsReady = trackIdleWork(bundledPluginManifestsReady);
  const bundledPluginsStartup = bundledPluginManifestsReady
    .then(() => loader.loadAll())
    .then((result) => {
      if (!result) return;
      for (const loaded of result.results) {
        if (devWatcher && loaded.success && loaded.plugin.packagePath) {
          devWatcher.watch(loaded.plugin.id, loaded.plugin.packagePath);
        }
      }
    })
    .catch((err) => {
      logger.error({ err }, "Failed to load ready plugins on startup");
    });
  app.locals.bundledPluginsStartup = trackIdleWork(bundledPluginsStartup);
  // Manifest ids the managed auto-install list resolves to; the managed
  // environments bootstrap checks plugin entries against them.
  app.locals.managedBundledPluginKeys = managedBundledPluginKeys;
  app.locals.managedUninstalledPluginKeys = managedUninstall.pluginKeys;
  void bundledPluginsStartup.then(() => { lifecyclePluginsReady = true; resourceLifecycleDelivery.wake(); agentLifecycleDelivery.wake(); clientMirror.worker?.wake(); revocationIndex?.wake(); }).catch(() => logger.warn("Agent lifecycle recovery failed; retrying."));
  // Carry over legacy plugin tool access once plugin workers have started,
  // since a plugin connection is healthy only while its worker runs.
  void bundledPluginsStartup.then(() => completeLegacyPluginToolAccess(db))
    .catch((error) => logger.warn({ err: error }, "Could not keep legacy plugin tool access"));
  void bundledPluginsStartup
    .then(async () => {
      const { aiProviderPluginService } = await import("./services/ai-provider-plugin.js");
      await aiProviderPluginService(db, workerManager).ensureManagedConnectionsForAllCompanies();
    })
    .catch((error) => logger.warn({ err: error }, "Could not auto-enable managed AI provider connections"));
  // The shutdown hook runs at most once. It caches the in-flight promise, so a
  // second caller (for example the `exit` handler) awaits the same completion
  // instead of starting a second teardown.
  let appServicesShutdown: Promise<void> | null = null;
  const shutdownAppServices = (): Promise<void> => {
    if (appServicesShutdown) return appServicesShutdown;
    appServicesShutdown = finishServiceShutdown(() => scheduler.stop(), async () => {
      await loader.stopActivationTimeoutRecovery();
      await agentLifecycle.stop();
      unregisterMcpOwners();
      await publicMcpEvents?.stop();
      await dotMcpEvents?.stop();
      jobCoordinator.stop();
      await finishServiceShutdown(() => resourceLifecycleDelivery.dispose(), async () => {
        importSpoolCleanup.unsubscribe();
        unsubscribeComputerUploadDeadlines();
        await deliveryWork.stop();
        await computerFileUploadService.shutdown();
        devWatcher?.close();
        viteHtmlRenderer?.dispose();
        void viteDevServer?.close().catch(() => undefined);
        viteHmrServer?.close();
        hostServiceCleanup.disposeAll();
        hostServiceCleanup.teardown();
        await stopMuseMaintenance();
        await emailChannels.shutdown();
        await chatChannels.shutdown();
        // End the avatar worker pool, if a request ever started one, so no
        // render outlives the HTTP teardown.
        await agentAvatars.close();
        // Signal pre-warming to abort immediately without blocking login-session
        // lease cleanup if a plugin worker is slow to settle.
        const prewarmShutdown = agentPrewarmCoordinator.shutdown();
        // Cancel every live setup-token login session and AWAIT the cancellation,
        // so each direct child stops and the server releases each lease before the
        // caller stops the database and the provider. A lease release that
        // fails stays a durable record for the startup reaper.
        await setupTokenLoginService?.shutdown();
        if (serverMetrics) stopServerMetrics(serverMetrics);
        stopRuntimePerfTelemetry(runtimePerfTelemetry);
        await prewarmShutdown;
      });
    });
    return appServicesShutdown;
  };
  app.locals.paperclipShutdown = shutdownAppServices;

  // The `exit` event is synchronous. It cannot await the teardown, so it runs
  // the best-effort cleanup and drops the returned promise. The orderly signal
  // path awaits `shutdownAppServices` in full before the process exits.
  process.once("exit", () => {
    void shutdownAppServices();
  });
  process.once("beforeExit", () => {
    void flushPluginLogBuffer();
  });

  trackIdleRequestHandlers(app);
  return app;
}
