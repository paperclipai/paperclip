import { hostProcessesRestricted } from "@paperclipai/adapter-utils/host-process-policy";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { textAsUuid } from "../database-id-filter.js";
import { getActorTeamIds } from "./authorization-read-scope.js";
import { runInstallFilter, searchRunPage, type RunSearchInput } from "./run-tool-search.js";
import { discoveryCodec, operationDigest, readRunToolReference, runToolReference, schemaChunk } from "./run-tool-reference.js";
import { assertCredentialDestination } from "./connection-credential-destination.js";
import { assertAgentToolAssignmentInteractions } from "./connection-management.js";
import { assertSupportSessionMayMintCredentials, googleConnectionIdsAmong, SUPPORT_SESSION_GOOGLE_DATA_CODE, supportSessionGoogleDataRestricted } from "./cloud-support-session.js";
import {
  AwsMcpCredentialError,
  isAwsMcpConnection,
  resolveAwsMcpAuthorization,
  sharedAwsMcpCredentialMinter,
  type AwsMcpClients,
} from "./connectors/aws/mcp-credentials.js";
import {
  GitHubAppCredentialError,
  isGitHubAppConnection,
  resolveGitHubAppAuthorization,
  sharedGitHubAppCredentialMinter,
} from "./connectors/github/app-credentials.js";
import { workloadIdentityService } from "./workload-identity.js";
import { retryTransientLockContention } from "./transient-lock-contention.js";
import { isNewHumanIntentAfterToolRejection } from "./tool-action-replay-intent.js";
import { approvalSnapshotsMatch, approvalTargetChangeMessage, oauthApprovalConfig,
  approvalGrantTenantIdentity, externalCredentialApprovalIdentity } from "./tool-approval-target.js";
import { isToolApprovalConnectionError, toolApprovalConnectionRevision, toolApprovalConnectionCanResume,
  TOOL_APPROVAL_CONNECTION_MESSAGE, TOOL_APPROVAL_CONNECTION_REQUIRED } from "./tool-approval-connection.js";
import { notifyChatRunMilestones } from "./chat-run-milestone-notifications.js";
import { McpSkillVerificationError, mcpSkillContentBytes, mcpSkillManifestFile, mcpSkillsService, verifyMcpSkillFileBytes, verifyMcpSkillFrontmatter, type McpSkillRow } from "./mcp-skills.js";
import { writeToolConnectionHealthChange } from "./tool-connection-health-notifications.js";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "./assigned-mcp-invalidation-guard.js";
import { notifyApprovalWork, writeApprovalChange } from "./approval-work-notifications.js";
import { resolvableApprovalStatuses } from "../lib/approval-records.js";
import { toolReviewProjectionService } from "./tool-review-projection.js";
import { toolReviewInterruptionService } from "./tool-review-interruption.js";
import { bindVerifiedToolApprovalArguments, claimToolTestApproval, releaseToolApproval, persistToolTestOutcome, startToolInvocation, type ToolApprovalClaim } from "./tool-approval-execution.js";
import { approvedToolReviewCompanies, prepareApprovedToolReview, recoverApprovedToolReviews } from "./tool-review-recovery.js";
import { toolReviewExpiryService } from "./tool-review-expiry.js";
import { notifyToolReviewChange, writeToolReviewChange } from "./tool-review-work-notifications.js";
import { restConnectorFor } from "./connectors/rest-registry.js";
import type { runPromptInjectionProvider } from "./prompt-injection-provider.js";
import { promptInjectionPreventionService } from "./prompt-injection-prevention.js";
import { adapterExecutionControls } from "./adapter-execution-control.js";
import type { BudgetServiceHooks } from "./budgets.js";
import type { PromptInjectionDetectorMetadata } from "@paperclipai/shared";
import { connectionManagementService, type ConnectionManagementContext } from "./connection-management.js";
import { notifyDeliveryWork, DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { measureToolDiscovery, measureRunPhase, recordConnectionCatalogCounts } from "./execution-preparation-timing.js";
import { nativeProviderCatalogFor } from "./native-provider-catalogs.js";
import {
  callGoogleWorkspaceRest, googleWorkspaceCatalogToolTitle, googleWorkspaceMcpErrorDetails, googleWorkspaceMcpPreflightRefusal, googleWorkspaceRestAuditEndpoint,
} from "./google-workspace-rest-dispatch.js";
import { createConnectionToolDefinitionResolver } from "./connectors/paperclip-defined-tools.js";
import { composeConnectionInstructions, connectionInstructionBlock, deliveredConnectionInstructions } from "./connection-instructions.js";
import { googleWorkspaceToolTarget, googleWorkspaceGrantedScopes, isGoogleWorkspaceToolGranted, isGoogleWorkspaceUnifiedSlug } from "@paperclipai/shared";
import { isInsufficientConnectionScope, INSUFFICIENT_CONNECTION_SCOPE_MESSAGE } from "./connection-permission-errors.js";
import {
  extractGitHubTarget,
  findUnreachableManagedGitHubTarget,
  githubAccessError,
  githubAccessErrorInstructions,
  isGitHubAccessErrorCode,
  suspendedManagedGitHubOwner,
  type GitHubAccessSnapshot,
} from "./tool-access/github-access-errors.js";
import { githubDefaultOwnerApplies, githubDefaultOwnerArguments } from "./tool-access/github-default-owner.js";
import { toolSourceTemplateKeySql } from "./tool-access/source-template-key.js";
import { usesClientCredentials } from "./tool-access/oauth/client-credentials.js";
import { boundedMcpToolName, mayBeBoundedMcpToolName } from "./mcp-tool-names.js";
import { browserUseService } from "./browser-use.js";
import { isBrowserUseConnection } from "./browser-use-client.js";
import { COGNEE_STDIO_TEMPLATE, cogneeCloudUrl, callCogneeCloud } from "./cognee-connection.js";
import { HttpError } from "../errors.js";
import { authorizationService, canActorReadIssuePrivacy, type AuthorizationActor } from "./authorization.js";
import { claimSlackRateLimitRetry } from "./connectors/slack-retry.js";
import {
  claimMicrosoftTeamsPendingUploadRetry,
  claimMicrosoftTeamsRateLimitRetry,
  findPendingMicrosoftTeamsUploadInvocation,
  hasPendingMicrosoftTeamsUploadStage,
} from "./connectors/microsoft-teams-retry.js";
import { resolveSlackTaskAuthority } from "./connectors/slack-authority.js";
import { resolveMicrosoftTeamsTaskAuthority } from "./connectors/microsoft-teams-authority.js";
import { MICROSOFT_TEAMS_TOOLS, SLACK_TOOLS } from "@paperclipai/shared";
import { MCP_APPS_CLIENT_CAPABILITY, MCP_APP_MAX_HTML_BYTES, mcpAppToolCallableFromApp, mcpAppToolVisibleToModel, readMcpAppResource, type McpAppCallToolResult, type McpAppResource, type McpAppToolUi } from "@paperclipai/shared";
import { mcpAppCallToolResult, recordMcpAppView } from "./mcp-app-views.js";
import { slackToolsForSession } from "./connectors/slack-catalog.js";
import { microsoftTeamsToolsForSession } from "./connectors/microsoft-teams-catalog.js";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { executeSlackTool } from "./connectors/slack.js";
import { executeMicrosoftTeamsTool } from "./connectors/microsoft-teams.js";
import {
  GITHUB_DURABLE_PUBLICATION_TOOLS,
  githubGuestBotConnectionForSession,
  githubBotToolsForSession,
} from "./chat-github-tools.js";
import { githubChatReviewService, type StopSupersededGitHubReviewRun } from "./chat-github-reviews.js";
import { runIdentityContexts } from "@paperclipai/db";
import { executeSpekoVoiceTool, spekoToolsForSession } from "./voice/speko-agent-tools.js";
import { captureRunIdentityWithRetry } from "./run-identity.js";
import { emitAggregatorAppRequestsFromToolCall, emitConnectionInvoked } from "./connector-telemetry.js";
import { filterResolvedGitHubConnectionsForRun, resolveManagedGitHubIdentitySelection } from "./git-credentials.js";
import { extractRemoteMcpPending } from "./remote-mcp-pending.js";
import {
  backgroundPollDelayMs,
  cancelMcpTask,
  getMcpTask,
  inlinePollDelayMs,
  isMcpTaskTerminal,
  mcpCreatedTask,
  mcpTaskEndpointHash,
  mcpTaskExpiresAt,
  mcpTaskIdIndex,
  mcpTaskRequestHash,
  McpTaskRequestError,
  openMcpTaskId,
  sealMcpTaskId,
  sendMcpTaskRequest,
  waitForPoll,
  type McpTaskRecordStatus,
  type McpTaskState,
  type McpTaskTransport,
} from "./mcp-tasks.js";
import { logger } from "../middleware/logger.js";
import { getAppDefinitionForApplicationKey, isConnectorFeatureEnabled } from "@paperclipai/shared";
import { connectionSourceSlug, pluginAppSlug } from "@paperclipai/shared";
import { pluginAppCatalogFor } from "./plugin-app-catalog.js";
import { findPluginWorkerUnavailableError } from "./plugin-worker-unavailable-error.js";
import { inferToolRisk } from "./tool-risk-inference.js";
import { executePluginConnectionTool as executePluginConnectionWorkerTool, pluginCatalogEntryCurrent, pluginConnectionIdentity, pluginConnectionToolTimeoutMs, PLUGIN_CONNECTOR_UNAVAILABLE_CODE } from "./plugin-connector-runtime.js";
import { requestConfirmationPayloadSchema } from "@paperclipai/shared";
import { instanceSettingsService } from "./instance-settings.js";
import { redactSensitiveText } from "../redaction.js";
import { collectSensitiveStringValues } from "../middleware/redact-sensitive.js";
import { mcpErrorMessage, mcpErrorRequestSecrets } from "./mcp-error-message.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentWakeupRequests,
  approvals,
  companies,
  companyMemberships,
  companySecrets,
  connectionGrantMembers,
  connectionGrantDelegations,
  connectionGrants,
  documents,
  heartbeatRuns,
  instanceUserRoles,
  issueApprovals,
  issueComments,
  issueDocuments,
  issueThreadInteractions,
  issues,
  projects,
  toolActionRequests,
  toolActionDeliveries,
  toolAccessAuditEvents,
  toolApplications,
  toolCallEvents,
  toolCatalogEntries,
  toolConnections,
  toolConnectionInstalls,
  toolGatewayRateLimitCounters,
  toolGatewaySessions,
  toolInvocations,
  toolMcpGateways,
  toolMcpGatewayTokens,
  toolMcpSkills,
  toolMcpTasks,
  toolMcpElicitations,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  toolStdioCommandTemplates,
} from "@paperclipai/db";
import type { ToolRunContext } from "@paperclipai/plugin-sdk";
import type {
  CreateToolMcpGateway,
  CreateToolMcpGatewayToken,
  DeploymentExposure,
  DeploymentMode,
  McpConnectionCredentialRef,
  SecretVersionSelector,
  ToolAccessDecision,
  ToolAccessDecisionInput,
  ToolConnectionTestCallStatus,
  ToolUpstreamPending,
  ToolConnectionTestCallStatusPhase,
  ToolCredentialSecretRef,
  ToolMcpGateway,
  ToolMcpGatewayClientSnippet,
  ToolMcpGatewayToken,
  ToolMcpGatewayTokenAction,
  ToolMcpGatewayTokenCreated,
  ToolMcpGatewayWithTokens,
  UpdateToolMcpGateway,
} from "@paperclipai/shared";
import {
  checkOAuthEndpointUrl,
  getConnectableAppDefinition,
  isGitHubConnectorProfileId,
  isGoogleWorkspaceConnectorProfileId,
  type GitHubConnectorProfileId,
  type GoogleWorkspaceConnectorProfileId,
} from "@paperclipai/shared";
import type {
  AgentToolDescriptor,
  PluginToolDispatcher,
} from "./plugin-tool-dispatcher.js";
import { logActivity, publishActivity, type ActivityPublication, type LogActivityInput } from "./activity-log.js";
import { createGatewaySessionAttribution, type VerifiedGatewaySessionRows } from "./tool-gateway-session-attribution.js";
import { readCachedToolApplicationById, readCachedToolProfileEntriesByProfileIds } from "./tool-access-read-cache.js";
import { secretService } from "./secrets.js";
import { connectionGrantCredentialRef, resolveConnectionGrantSecret } from "./connection-credentials.js";
import { railwayCommandBudgetMs, createRailwayClient, isRailwayConnection, isRailwayEndpoint, isRailwayToolBlocked, normalizeRailwayToolName, RAILWAY_API_URL, RAILWAY_TOOL_PREFIX, RailwayError } from "./railway.js";
import { RAILWAY_SSH_SECRET_PATH, runRailwaySshCommand } from "./railway-ssh.js";
import { saveMcpNegotiation } from "./tool-access/mcp-protocol-config.js";
import {
  initializeMcpHttpSession,
  getMcpHttpSession,
  forgetMcpHttpSession,
  forgetMcpProtocolVersion,
  isModernMcpProtocolVersion,
  knownMcpProtocolVersion,
  MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION,
  mcpEraKey,
  mcpHttpRequestInit,
  mcpInputRequired,
  mcpProtocolVersionOf,
  McpResultCache,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  mcpClientCapabilities,
  mcpModernErrorOf,
  mcpCacheHint,
  mcpCredentialFingerprint,
  negotiateMcpProtocolVersion,
  readMcpHttpResponse,
  readMcpModernError,
  rememberMcpProtocolVersion,
  selectMcpProtocolVersion,
  McpHttpResponseError,
  McpHttpInitializationError,
  type McpHttpResponseProgress,
  type McpInputRequired,
  mcpHttpRequestHeaders,
  parseMcpHttpResponseBody,
  mcpProgressNotificationOf,
} from "./mcp-http.js";
import { createToolCallProgressReporter, saveToolCallProgress, type ToolCallProgressReporter } from "./tool-call-progress.js";
import {
  buildElicitationQuestionSet,
  elicitationQuestionHash,
  elicitationResponseForCard,
  formElicitationOf,
  MCP_ELICITATION_MAX_FORMS_PER_ROUND,
  openElicitationState,
  sealElicitationState,
  type McpElicitationResponse,
  type McpFormElicitation,
} from "./mcp-elicitation.js";
import {
  projectedConnectionHeaders,
  projectedConnectionToolArguments,
  projectedConnectionToolInputSchema,
} from "./tool-access.js";
import { agentLowTrustPermissionsSql } from "./tool-access/connection-access-boundary.js";
import { assertGoogleChatToolArgumentsSupported, googleChatToolDescription } from "./google-chat-tool-policy.js";
import { assertGmailArchiveToolArgumentsSupported, gmailArchiveToolDescription } from "./gmail-archive-tool-policy.js";
import { parseRemoteHttpEndpoint } from "./remote-http-endpoint-guard.js";
import {
  guardedRemoteHttpFetch,
  DEFAULT_REMOTE_HTTP_RESPONSE_TIMEOUT_MS,
  type GuardedRemoteHttpFetchOptions,
} from "./remote-http-fetch.js";
import {
  REMOTE_URL_SECRET_CONFIG_PATH,
  remoteUrlCredentialMatchesPublicUrl,
} from "./remote-url-credentials.js";
import {
  createToolAccessDecisionCache,
  runContextSnapshotString,
  seedToolAccessDecisionCache,
  toolAccessPolicyService,
  type DecidedToolAccessContext,
  type ToolAccessDecisionCache,
} from "./tool-access-policy.js";
import { toolDiscoveryScheduler, ToolDiscoveryBusyError } from "./tool-discovery-scheduler.js";
import { commitToolActionReview } from "./tool-action-review.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { evaluateHumanToolReviewResolution } from "./issue-thread-interaction-resolution.js";
import {
  createToolRuntimeSupervisor,
  ToolRuntimeSupervisorError,
  type ToolRuntimeSupervisorOptions,
  type ToolRuntimeSlotView,
} from "./tool-runtime-supervisor.js";
import { recordToolRuntimeAuditWriteFailure } from "./tool-runtime-metrics.js";
import { unresolvedRecoveryToolInvocation } from "./recovery-effect-receipts.js";
import { isRetiredComposioConnection, RETIRED_COMPOSIO_MESSAGE } from "@paperclipai/shared";
import {
  isPaperclipCloudConnectorStrategy,
  PaperclipCloudConnectorError,
  type PaperclipCloudConnector,
} from "./oauth-broker-types.js";
import { LEGACY_OAUTH_BROKER_ID, resolveOAuthBrokerConnector } from "./oauth-broker-plugin.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  createVercelConnectClient,
  vercelGrantReference,
  vercelTokenRequest,
  VercelConnectClientError,
  type VercelConnectClient,
} from "./vercel-connect.js";
import {
  canonicalToolArguments,
  hashToolValue,
  readSignedToolArgumentsPayload,
  resolveToolActionSigningSecret,
  signToolArguments,
  summarizeToolValue,
  toolRequestIdentityHash,
  TOOL_ACTION_REQUEST_SIGNING_GRACE_MS,
  ToolActionSigningSecretMissingError,
  ToolContentValidationError,
  validateToolContent,
  verifyToolArgumentsSignature,
} from "./tool-content-guards.js";
import { extendApprovedExecutionWaitDeadline } from "./approved-execution-wait.js";
import { agentGrantPreference, agentGrantScope } from "./tool-access/connections/agent-grant.js";
import { buildHumanizedActionPreview } from "./tool-action-preview.js";

export { buildHumanizedActionPreview };

import {
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_TOOL_TIMEOUT_MS,
  resolveCredentialGrantKind,
  isConnectionGrantAudienceAllowed,
  APPROVED_EXECUTION_TIMEOUT_MS,
  ACTION_REQUEST_EXECUTION_POLL_MS,
  ACTION_REQUEST_PREPARATION_WAIT_MS,
  ACTION_REQUEST_EXECUTION_WAIT_MS,
  MAX_REMOTE_MCP_RESPONSE_BYTES,
  GOOGLE_WORKSPACE_REST_MAX_RESULT_BYTES,
  ACTIVE_GATEWAY_RUN_STATUSES,
  LISTING_DECISION_CONCURRENCY,
  uuidPattern,
  TOOL_APPROVAL_DESCRIPTION_SUFFIX,
  isModelVisibleTool,
  toolResultErrorMessage,
  failedCallEventError,
  connectedToolErrorDetails,
  ToolGatewayHttpError,
  RunToolUnavailable,
  deduplicateToolDescriptors,
  REMOTE_TOOL_CALL_WORKFLOW_REASON_CODES,
  remoteToolCallFailureKind,
  remoteHttpErrorEvidence,
  BUILTIN_LOCAL_STDIO_RUNTIME_TEMPLATES,
  asRecord,
  connectionRequiresMcpSession,
  MCP_CONTINUATION_TTL_MS,
  MCP_MAX_INPUT_LINKS,
  callNeverRan,
  STDIO_DISCOVER_PROBE_TIMEOUT_MS,
  MCP_CACHEABLE_CONTEXT_METHODS,
  mcpInputRequiredPending,
  mapWithConcurrency,
  isSensitivePassthroughHeader,
  stringValue,
  auditSafeEndpoint,
  executionAuditFromError,
  generateGatewayToken,
  generateNamedGatewayToken,
  hashGatewayToken,
  sessionIdFromGatewayToken,
  namedGatewayTokenId,
  mcpGatewayProtocolLimits,
  tokenPrefixFromNamedBearer,
  safeClientMetadata,
  rateLimitWindowStart,
  gatewaySessionFromRow,
  sessionOpenerFromInvocation,
  timeoutMs,
  sessionTtlMs,
  isNotionFileUploadTool,
  summarizeResult,
  riskFromCatalogEntry,
  SLUG_SEGMENT_SEPARATOR,
  SLUG_SEGMENT_LIMIT,
  CONNECTED_TOOL_SLUG_FALLBACK,
  slugSegment,
  shortStableId,
  GATEWAY_TOKEN_LAST_USED_REFRESH_INTERVAL_MS,
  isUnchangedRecentHealthyState,
  connectionToolNamespace,
  toolRequiresFormalApproval,
  toolAuditMetadata,
  stableSerialize,
  stableHash,
  BUILTIN_TOOLS,
  VIRTUAL_TOOLS,
  CONNECTED_MCP_TRANSPORTS,
  toolDiscoveryScopes,
  matchingToolDiscoveryScope,
  cachedInToolDiscoveryScope,
  withScopedDecisionCache,
  sortedIdsCacheKey,
  sessionDiscoveryKey,
  type McpGatewayProtocolMethod,
  type McpGatewayRateLimitConfig,
  type McpGatewayRateLimitState,
  type ConnectedMcpGatewayMetadata,
  type ToolGatewayDescriptor,
  type ToolGatewaySession,
  type RunToolBinding,
  type RunCatalogCandidate,
  type ExecuteGatewayToolInput,
  type ExecuteTestCallInput,
  type ExecutePluginToolInput,
  type HeaderPolicyConfig,
  type HeaderPolicySummary,
  type RemoteHttpExecutionResult,
  type RemoteHttpExecutionAudit,
  type LocalStdioRuntimeTemplate,
  type NamedGatewayTokenInput,
  type ConnectedCredentialVersionSnapshot,
  type ToolDiscoveryScope,
} from "./tool-gateway-helpers.js";
import { createToolGatewayRuntimeMethods } from "./tool-gateway-runtime-methods.js";
import { createToolGatewayPluginMethods } from "./tool-gateway-plugin-methods.js";
import { createToolGatewayExecuteMethods } from "./tool-gateway-execute-method.js";
import { createToolGatewayActionReviewMethods } from "./tool-gateway-action-review-methods.js";
import { createToolGatewayTestReviewMethods } from "./tool-gateway-test-review-methods.js";
import { createToolGatewayConnectionAccessMethods } from "./tool-gateway-connection-access-methods.js";
import { createToolGatewayRunToolMethods } from "./tool-gateway-run-tool-methods.js";
import { createToolGatewaySessionCreateMethods } from "./tool-gateway-session-create-methods.js";
import { createToolGatewayNamedMethods } from "./tool-gateway-named-methods.js";
import { createToolGatewayRemoteHttpExecutor } from "./tool-gateway-remote-http-executor.js";
import { createToolGatewayGrantResolver } from "./tool-gateway-grant-resolver.js";
import { createToolGatewayApprovedInvocation } from "./tool-gateway-approved-invocation.js";
import { createToolGatewayNamedSessionAuth } from "./tool-gateway-named-session-auth.js";
import { createToolGatewayLocalStdio } from "./tool-gateway-local-stdio.js";
import { createToolGatewayBuiltinExecutor } from "./tool-gateway-builtin-executor.js";
import { createToolGatewayConnectionTools } from "./tool-gateway-connection-tools.js";
import { createToolGatewayApprovalRequest } from "./tool-gateway-approval-request.js";
export {
  resolveCredentialGrantKind,
  isConnectionGrantAudienceAllowed,
  GOOGLE_WORKSPACE_REST_MAX_RESULT_BYTES,
  isModelVisibleTool,
  toolResultErrorMessage,
  toolResultErrorDetails,
  ToolGatewayHttpError,
  deduplicateToolDescriptors,
  mcpInputRequiredPending,
  slugSegment,
  shortStableId,
  HEALTHY_CONNECTION_REFRESH_INTERVAL_MS,
  GATEWAY_TOKEN_LAST_USED_REFRESH_INTERVAL_MS,
  isUnchangedRecentHealthyState,
  connectionToolNamespace,
  withToolDiscoveryScope,
  invalidateToolDiscoveryScope,
  type ToolGatewayProviderType,
  type ConnectedMcpGatewayMetadata,
  type ToolGatewayDescriptor,
  type ToolGatewaySession,
  type ToolGatewayRuntimeSlot,
  type RunToolBinding,
} from "./tool-gateway-helpers.js";

export function createToolGatewayService(
  db: Db,
  options: {
    pluginToolDispatcher?: PluginToolDispatcher;
    budgetHooks?: BudgetServiceHooks;
    /** Internal test seam for classification; never accepted from tool inputs. */
    promptInjectionProvider?: typeof runPromptInjectionProvider;
    deploymentMode?: DeploymentMode;
    deploymentExposure?: DeploymentExposure;
    trustedLocalStdioRuntimeHost?: string | null;
    runtimeSupervisor?: ToolRuntimeSupervisorOptions;
    toolActionSigningSecret?: string;
    onToolActionSettled?: (actionRequestId: string) => Promise<unknown>;
    stopSupersededGitHubReviewRun?: StopSupersededGitHubReviewRun;
    /** Test seam for deterministic remote MCP protocol fixtures. */
    remoteHttpRequest?: (url: string, init: RequestInit) => Promise<Response>;
    /** Test seam for refreshing personal Gmail grants. */
    paperclipCloudConnector?: PaperclipCloudConnector | null;
    /** Plugin worker manager used to resolve authorized `oauth.broker.provide` plugins. */
    pluginWorkerManager?: PluginWorkerManager;
    /** Refreshes customer-owned/DCR OAuth grants before remote MCP execution. */
    oauthGrantRefresher?: (input: {
      companyId: string;
      connectionId: string;
      grantId: string;
      forceRefresh?: boolean;
      actor?: {
        actorType?: "agent" | "user" | "system" | "plugin";
        actorId?: string | null;
      };
      issueId?: string | null;
      heartbeatRunId?: string | null;
    }) => Promise<typeof connectionGrants.$inferSelect>;
    /** Test seam for resolving Vercel Connect credentials. */
    vercelConnectClient?: VercelConnectClient | null;
    /** Test seam for the AWS calls behind minted AWS MCP credentials. */
    awsMcpClients?: AwsMcpClients;
    /** Test seam for reproducing the managed-argument drift expiry race. */
    beforeManagedArgumentDriftExpiry?: () => Promise<void>;
    /** Test seam for pausing a legacy approved request before its execution claim. */
    beforeLegacyApprovedActionClaim?: () => Promise<void>;
    mcpGatewayProtocolLimits?: Partial<{
      authFailures: Partial<McpGatewayRateLimitConfig>;
      gatewayRequests: Partial<McpGatewayRateLimitConfig>;
      tokenRequests: Partial<McpGatewayRateLimitConfig>;
      sessionSetup: Partial<McpGatewayRateLimitConfig>;
    }>;
    now?: () => number;
  } = {},
) {
  const injectionPrevention = promptInjectionPreventionService(db, { budgetHooks: options.budgetHooks, provider: options.promptInjectionProvider });
  function resultClassifier(session: ToolGatewaySession, tool: Pick<ToolGatewayDescriptor, "name" | "providerType">, toolInvocationId: string | null,
    { approvedAction = false, signal: callerSignal }: { approvedAction?: boolean; signal?: AbortSignal } = {}) {
    // Approved actions retain historical run attribution, not that run's lifetime.
    const runSignal = session.runId && !approvedAction
      ? adapterExecutionControls.get(session.runId)?.controller.signal : undefined;
    const signal = callerSignal && runSignal ? AbortSignal.any([callerSignal, runSignal]) : callerSignal ?? runSignal;
    return async (content: string) => {
      signal?.throwIfAborted();
      // Legacy/plugin sessions may not carry identity fields. Resolve them from
      // the admitted run, never from parameters. Signed approvals keep their origin.
      const base = session.originatingAgentId ? { ...session, agentId: session.originatingAgentId } : session;
      const contextFor = (identity: ToolGatewaySession) => ({ companyId: identity.companyId, source: "gateway" as const,
        actorType: identity.actorType === "user" ? "user" as const : identity.agentId ? "agent" as const : "system" as const,
        actorId: identity.actorId ?? identity.agentId ?? identity.gatewayTokenId ?? identity.companyId,
        responsibleUserId: identity.responsibleUserId ?? null, agentId: identity.agentId,
        issueId: identity.issueId, projectId: identity.projectId, runId: identity.runId, identityContextId: identity.identityContextId,
        toolInvocationId, toolName: tool.name, toolType: tool.providerType, approvedAction,
      });
      if (!(session.runId && !approvedAction && !session.identityContextId)) {
        return injectionPrevention.classify(contextFor(base), content, signal);
      }
      // Read the run's current identity only when the company's prevention
      // setting applies; a disabled or unconfigured setting never uses it.
      return injectionPrevention.classify(contextFor(base), content, signal, { completeContext: async () => {
        const [run] = await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId }).from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, session.runId!), eq(heartbeatRuns.companyId, session.companyId)));
        return contextFor(await captureSessionIdentity({ ...base, responsibleUserId: run?.responsibleUserId ?? session.responsibleUserId }));
      } });
    };
  }
  // Authorization links can contain one-time codes. Keep them briefly in memory;
  // persist only the redacted request and execution identifiers for recovery.
  const upstreamHandoffs = new Map<string, { pending: ToolUpstreamPending; expires: number }>();
  // A server's "try again" state, returned on the next identical call. It is
  // in memory: after a restart the server simply asks again.
  // MCP Apps view documents can reach MCP_APP_MAX_HTML_BYTES; larger results are not cached.
  const mcpContextCache = new McpResultCache<unknown>(500, Date.now, 32 * 1024 * 1024, MCP_APP_MAX_HTML_BYTES + 64 * 1024);
  const mcpContinuations = new McpResultCache<{ requestState: string }>(512);
  async function persistMcpProtocolVersion(connection: typeof toolConnections.$inferSelect, protocolVersion: string) {
    if (asRecord(connection.config)?.mcpProtocolVersion === protocolVersion) return;
    const saved = await saveMcpNegotiation(db, connection, { mcpProtocolVersion: protocolVersion });
    if (saved) {
      connection.config = saved.config;
      connection.transportConfig = saved.transportConfig;
    }
  }
  async function retainUpstreamHandoff(invocationId: string, pending: ToolUpstreamPending) {
    for (const [id, value] of upstreamHandoffs) if (value.expires <= Date.now()) upstreamHandoffs.delete(id);
    while (upstreamHandoffs.size >= 256) upstreamHandoffs.delete(upstreamHandoffs.keys().next().value!);
    upstreamHandoffs.set(invocationId, { pending, expires: Date.now() + 15 * 60_000 });
    const summary = (await validateToolContent({
      value: { upstreamPending: { ...pending, links: [] } }, direction: "result", sensitiveMode: "redact", promptInjectionMode: "ignore",
    })).summary;
    await db.update(toolInvocations).set({ resultSummary: summary }).where(eq(toolInvocations.id, invocationId));
  }
  function recoverUpstreamHandoff(invocation: typeof toolInvocations.$inferSelect): ToolUpstreamPending | undefined {
    if (invocation.errorCode !== "provider_interaction_required") return undefined;
    const cached = upstreamHandoffs.get(invocation.id);
    if (cached && cached.expires > Date.now()) return cached.pending;
    upstreamHandoffs.delete(invocation.id);
    const stored = asRecord(storedInvocationResult(invocation));
    const pending = asRecord(stored?.upstreamPending);
    if (!pending || !["approval", "authorization"].includes(String(pending.kind))) return undefined;
    return { ...pending, links: [] } as unknown as ToolUpstreamPending;
  }
  const runtimeSupervisor = createToolRuntimeSupervisor(db, {
    deploymentMode: options.deploymentMode,
    deploymentExposure: options.deploymentExposure,
    trustedLocalStdioRuntimeHost: options.trustedLocalStdioRuntimeHost,
    ...options.runtimeSupervisor,
  });
  const pluginToolDispatcher = options.pluginToolDispatcher;
  const interactions = issueThreadInteractionService(db);
  const basePolicyService = toolAccessPolicyService(db, { toolActionSigningSecret: options.toolActionSigningSecret });
  const issuerDecisionCaches = new WeakMap<ToolAccessDecisionCache, ToolAccessDecisionCache>();
  async function decideGatewayPolicy(
    input: ToolAccessDecisionInput,
    decisionOptions: NonNullable<Parameters<typeof basePolicyService.decide>[1]> & { requiredGatewayAction?: ToolMcpGatewayTokenAction } = {},
    policy: Pick<typeof basePolicyService, "decide" | "writeAudit"> = basePolicyService,
    database: Db = db,
  ): Promise<ToolAccessDecision> {
    const issuerId = input.runContext?.originatingAgentId;
    if (!issuerId || !input.runContext?.gatewayId || input.actor.actorType !== "agent") return policy.decide(input, decisionOptions);
    if (!input.runContext.gatewayTokenId) throw new ToolGatewayHttpError(403, "Delegated gateway token is no longer available", "gateway_token_run_context_invalid");
    let issuerCache: ToolAccessDecisionCache | undefined;
    if (decisionOptions.cache) {
      issuerCache = issuerDecisionCaches.get(decisionOptions.cache);
      if (!issuerCache) { issuerCache = createToolAccessDecisionCache(); issuerDecisionCaches.set(decisionOptions.cache, issuerCache); }
    }
    const requiredAction = decisionOptions.requiredGatewayAction ?? (input.consumeRateLimit ? "tools/call" : undefined);
    const authorityKey = `gateway-issuer:${input.companyId}:${input.runContext.gatewayTokenId}:${issuerId}:${requiredAction ?? "inspect"}`;
    let authority = issuerCache?.get(authorityKey);
    if (!authority) {
      authority = assertGatewayIssuerAuthority(input, requiredAction, database);
      issuerCache?.set(authorityKey, authority);
    }
    await authority;
    if (issuerId === input.actor.agentId) {
      const decision = await policy.decide(input, decisionOptions);
      return { ...decision, policyExplanation: { ...decision.policyExplanation, delegatedGatewayIssuer: issuerId } };
    }
    const issuerInput = { ...input, actor: { ...input.actor, agentId: issuerId } };
    const priorIssuerAdmissions = decisionOptions.sharedRateDecision?.policyExplanation?.delegatedCallerConsumedRateAdmissions;
    const issuer = await policy.decide(issuerInput, {
      ...decisionOptions,
      cache: issuerCache,
      ...(Array.isArray(priorIssuerAdmissions)
        ? { sharedRateDecision: { policyExplanation: { consumedRateAdmissions: priorIssuerAdmissions } } }
        : {}),
    });
    const combinedTargetAdmissions = [
      ...(Array.isArray(decisionOptions.sharedRateDecision?.policyExplanation?.consumedRateAdmissions)
        ? decisionOptions.sharedRateDecision.policyExplanation.consumedRateAdmissions
        : []),
      ...(Array.isArray(issuer.policyExplanation?.consumedRateAdmissions)
        ? issuer.policyExplanation.consumedRateAdmissions
        : []),
    ];
    const target = await policy.decide(input, {
      ...decisionOptions,
      sharedRateDecision: combinedTargetAdmissions.length > 0
        ? { policyExplanation: { consumedRateAdmissions: combinedTargetAdmissions } }
        : issuer,
    });
    const chosen = !issuer.allowed && issuer.decision !== "require_approval" ? issuer
      : !target.allowed ? target : issuer.decision === "require_approval" ? issuer : target;
    if (input.consumeRateLimit) await policy.writeAudit(issuerInput, issuer);
    return { ...chosen, matchedPolicyIds: [...new Set([...issuer.matchedPolicyIds, ...target.matchedPolicyIds])], policyExplanation: {
      ...chosen.policyExplanation,
      consumedRateAdmissions: target.policyExplanation?.consumedRateAdmissions,
      delegatedCallerConsumedRateAdmissions: issuer.policyExplanation?.consumedRateAdmissions,
      delegatedGatewayIssuer: issuerId,
    } };
  }
  /**
   * The implicit connector of a legacy plugin tool, when it is installed for
   * this agent: its connection and the catalog entry for this tool.
   */
  async function legacyPluginToolBinding(companyId: string, agentId: string, toolName: string) {
    const separator = toolName.indexOf(":");
    if (separator <= 0) return null;
    const [row] = await db
      .select({ connectionId: toolConnections.id, applicationId: toolConnections.applicationId, catalogEntryId: toolCatalogEntries.id })
      .from(toolConnections)
      .innerJoin(toolConnectionInstalls, and(
        eq(toolConnectionInstalls.companyId, toolConnections.companyId),
        eq(toolConnectionInstalls.connectionId, toolConnections.id),
      ))
      .innerJoin(toolCatalogEntries, and(
        eq(toolCatalogEntries.connectionId, toolConnections.id),
        eq(toolCatalogEntries.toolName, toolName.slice(separator + 1)),
      ))
      .where(and(
        eq(toolConnections.companyId, companyId),
        eq(toolConnections.transport, "plugin"),
        eq(toolConnections.status, "active"),
        eq(toolConnections.enabled, true),
        sql`${toolConnections.config}->>'legacyPluginTools' = 'true'`,
        sql`${toolConnections.config}->>'sourceTemplateKey' = ${pluginAppSlug(toolName.slice(0, separator), "default")}`,
        or(
          and(
            eq(toolConnectionInstalls.targetType, "company"),
            eq(toolConnectionInstalls.targetId, companyId),
            sql`not exists (
              select 1 from ${agents}
              where ${agents.id} = ${agentId}
                and ${agents.companyId} = ${companyId}
                and ${agentLowTrustPermissionsSql(agents.permissions)}
            )`,
          ),
          and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, agentId)),
        ),
      ))
      .limit(1);
    return row ?? null;
  }

  /**
   * A legacy plugin tool keeps today's access decision (its name, grants and
   * policies), and the action rules saved on its implicit connector can only
   * restrict it further: Off hides it and Ask first requires approval. The
   * connector check uses a name no existing rule can match, so it never
   * grants anything a legacy rule did not.
   */
  async function decideWithLegacyPluginRules(
    input: ToolAccessDecisionInput,
    decisionOptions: Parameters<typeof decideGatewayPolicy>[1] = {},
  ): Promise<ToolAccessDecision> {
    const decision = await decideGatewayPolicy(input, decisionOptions);
    const agentId = input.actor.agentId;
    if (decision.decision !== "allow" || input.request.providerType !== "paperclip_plugin" || !agentId) return decision;
    const binding = await legacyPluginToolBinding(input.companyId, agentId, input.request.toolName);
    if (!binding) return decision;
    const restricted = await decideGatewayPolicy({
      ...input,
      consumeRateLimit: false,
      request: {
        ...input.request,
        toolName: `legacy-plugin-tool:${binding.catalogEntryId}`,
        applicationId: binding.applicationId,
        connectionId: binding.connectionId,
        catalogEntryId: binding.catalogEntryId,
      },
    }, { ...decisionOptions, cache: undefined });
    return restricted.decision === "allow" ? decision : restricted;
  }

  const policyService = {
    ...basePolicyService,
    decide: decideWithLegacyPluginRules,
    admitInvocation(input: ToolAccessDecisionInput, invocationId: string, claim?: ToolApprovalClaim) {
      return basePolicyService.admitInvocation(input, invocationId, claim, (policy, admissionInput, transaction) =>
        decideGatewayPolicy(admissionInput, { admittedInvocationId: invocationId, requiredGatewayAction: "tools/call" }, policy, transaction));
    },
  };

  async function assertGatewayIssuerAuthority(input: ToolAccessDecisionInput, requiredAction?: ToolMcpGatewayTokenAction, database: Db = db) {
    const [row] = await database.select({ token: toolMcpGatewayTokens, gateway: toolMcpGateways }).from(toolMcpGatewayTokens)
      .innerJoin(toolMcpGateways, eq(toolMcpGateways.id, toolMcpGatewayTokens.gatewayId))
      .where(and(eq(toolMcpGatewayTokens.id, input.runContext!.gatewayTokenId!), eq(toolMcpGatewayTokens.companyId, input.companyId)));
    const issuerId = input.runContext!.originatingAgentId!;
    if (!row || row.token.subjectType !== "gateway_client" || row.token.createdByAgentId !== issuerId || !row.token.responsibleUserId
      || input.actor.actorId !== issuerId || row.gateway.id !== input.runContext?.gatewayId || row.gateway.status !== "active"
      || row.token.revokedAt || (row.token.expiresAt && row.token.expiresAt <= new Date())
      || (row.gateway.agentId && row.gateway.agentId !== input.actor.agentId)) {
      throw new ToolGatewayHttpError(403, "Delegated gateway authority is no longer current", "gateway_token_run_context_invalid");
    }
    if (requiredAction && !normalizeGatewayTokenActions(row.token.allowedActions).includes(requiredAction)) throw new ToolGatewayHttpError(403, "The gateway token no longer allows this action", "gateway_token_action_not_allowed");
    const actor = { type: "agent" as const, companyId: input.companyId, agentId: issuerId, onBehalfOfUserId: row.token.responsibleUserId };
    const resource = { type: "connection_management" as const, companyId: input.companyId, gatewayId: row.gateway.id,
      profileId: row.gateway.profileId, purpose: "tool" as const, operation: "gateway_token.use", targetAgentId: row.gateway.agentId,
      projectId: row.gateway.projectId, issueId: row.gateway.issueId };
    await connectionManagementService(database).authorize(actor, "connections:gateway", resource, { mutation: false });
    await connectionManagementService(database).authorize(actor, "connections:test", resource, { mutation: false });
  }
  const INVALID_CONTEXT_DENIAL_CODES = new Set([
    "deny_missing_agent",
    "deny_run_context_mismatch",
    "deny_company_boundary",
    "deny_missing_tool",
  ]);

  /**
   * Collects the context a decision loaded for exactly `input`, so the call's
   * invocation record and audit reuse it instead of reading it again.
   */
  function decidedContextFor(input: ToolAccessDecisionInput) {
    let decided: DecidedToolAccessContext | undefined;
    return {
      captureContext: (context: DecidedToolAccessContext) => {
        if (context.input === input) decided = context;
      },
      get context() { return decided; },
    };
  }

  async function recordToolInvocation(
    input: ToolAccessDecisionInput,
    decision: ToolAccessDecision,
    recordOptions?: { claimIdempotencyKey?: boolean; decidedContext?: DecidedToolAccessContext },
  ) {
    if (!decision.allowed && INVALID_CONTEXT_DENIAL_CODES.has(decision.reasonCode)) {
      await policyService.writeAudit(input, decision, undefined, recordOptions?.decidedContext);
      throw new ToolGatewayHttpError(
        policyErrorStatus(decision),
        decision.explanation,
        decision.reasonCode,
        {
          tool: input.request.toolName,
          decision: decision.decision,
          matchedPolicyIds: decision.matchedPolicyIds,
        },
      );
    }
    try {
      return await policyService.recordInvocation(input, decision, recordOptions);
    } catch (error) {
      const details = error instanceof HttpError ? asRecord(error.details) : null;
      if (error instanceof HttpError && error.status === 409 && details?.reasonCode === "legacy_tool_idempotency_unverifiable") {
        throw new ToolGatewayHttpError(error.status, error.message, details.reasonCode, details);
      }
      throw error;
    }
  }
  const secrets = secretService(db);
  // Authentication produces a new session object for every operation. Keep
  // credential acquisition scoped to that object and out of persisted inputs.
  const githubOperationCredentials = new WeakMap<
    ToolGatewaySession,
    {
      grant: typeof connectionGrants.$inferSelect;
      headers: Record<string, string>;
    }
  >();
  const connectorWasProvided = options.paperclipCloudConnector !== undefined;
  const providedCloudConnector = options.paperclipCloudConnector ?? null;
  const currentCloudConnector = (
    companyId?: string,
    pinnedBrokerId?: string,
  ): PaperclipCloudConnector | null | Promise<PaperclipCloudConnector | null> => {
    if (connectorWasProvided) {
      if (pinnedBrokerId && providedCloudConnector?.brokerId && providedCloudConnector.brokerId !== pinnedBrokerId) {
        throw new PaperclipCloudConnectorError("Pinned OAuth broker is unavailable", "CONNECTOR_UNAVAILABLE");
      }
      return providedCloudConnector;
    }
    return resolveOAuthBrokerConnector(db, {
      companyId,
      pinnedBrokerId,
      pluginWorkerManager: options.pluginWorkerManager,
      now: options.now,
    });
  };
  const gmailRefreshFlights = new Map<
    string,
    Promise<typeof connectionGrants.$inferSelect>
  >();
  const vercelConnect =
    options.vercelConnectClient === undefined
      ? createVercelConnectClient()
      : options.vercelConnectClient;
  const signAwsConnectionToken = (input: { companyId: string; connectionId: string; audience: string }) =>
    workloadIdentityService(db).signConnectionToken(input);
  const awsMcpMinter = sharedAwsMcpCredentialMinter(db, signAwsConnectionToken, options.awsMcpClients);
  const protocolLimits = mcpGatewayProtocolLimits(
    options.mcpGatewayProtocolLimits,
  );
  let nextProtocolRateLimitPruneAt = 0;

  async function pruneExpiredProtocolRateLimitCounters(current: number) {
    if (current < nextProtocolRateLimitPruneAt) return;
    nextProtocolRateLimitPruneAt = current + 60_000;
    await db
      .delete(toolGatewayRateLimitCounters)
      .where(lte(toolGatewayRateLimitCounters.resetAt, new Date(current)));
  }

  async function consumeProtocolRateLimit(input: {
    companyId: string;
    counterKey: string;
    config: McpGatewayRateLimitConfig;
  }): Promise<McpGatewayRateLimitState> {
    const current = options.now?.() ?? Date.now();
    const windowStartAt = rateLimitWindowStart(current, input.config.windowMs);
    const resetAt = new Date(windowStartAt.getTime() + input.config.windowMs);
    const nowDate = new Date(current);
    const windowStartIso = windowStartAt.toISOString();
    const resetIso = resetAt.toISOString();
    const nowIso = nowDate.toISOString();
    await pruneExpiredProtocolRateLimitCounters(current);
    const rows = Array.from(
      await db.execute(sql<{ count: number | string }>`
      INSERT INTO "tool_gateway_rate_limit_counters" (
        "company_id",
        "counter_key",
        "window_start_at",
        "window_ms",
        "limit",
        "count",
        "reset_at",
        "created_at",
        "updated_at"
      )
      VALUES (
        ${input.companyId},
        ${input.counterKey},
        ${windowStartIso}::timestamptz,
        ${input.config.windowMs},
        ${input.config.max},
        1,
        ${resetIso}::timestamptz,
        ${nowIso}::timestamptz,
        ${nowIso}::timestamptz
      )
      ON CONFLICT ("company_id", "counter_key", "window_start_at")
      DO UPDATE SET
        "count" = "tool_gateway_rate_limit_counters"."count" + 1,
        "window_ms" = ${input.config.windowMs},
        "limit" = ${input.config.max},
        "reset_at" = ${resetIso}::timestamptz,
        "updated_at" = ${nowIso}::timestamptz
      RETURNING "count"
    `),
    );
    const count = Number(rows[0]?.count ?? 1);
    return {
      limited: count > input.config.max,
      count,
      retryAfterMs: Math.max(0, resetAt.getTime() - current),
    };
  }

  function pluginTools(): ToolGatewayDescriptor[] {
    return (pluginToolDispatcher?.listToolsForAgent() ?? []).map((tool) => ({
      ...tool,
      providerType: "paperclip_plugin" as const,
      risk: inferToolRisk(tool.name),
    }));
  }

  function allTools(): ToolGatewayDescriptor[] {
    return [...BUILTIN_TOOLS, ...pluginTools()];
  }

  /**
   * Plugins whose legacy top-level tools this agent may use: a connection of
   * the plugin's implicit connector is active and installed for this agent or
   * for the whole company. Existing installations got such a connection once
   * (see `plugin-connector-legacy-access.ts`); new installs start with none.
   */
  async function legacyPluginToolKeys(companyId: string, agentId: string | null | undefined): Promise<Set<string>> {
    if (!agentId) return new Set();
    const rows = await db
      .select({ config: toolConnections.config })
      .from(toolConnections)
      .innerJoin(toolConnectionInstalls, and(
        eq(toolConnectionInstalls.companyId, toolConnections.companyId),
        eq(toolConnectionInstalls.connectionId, toolConnections.id),
      ))
      .where(and(
        eq(toolConnections.companyId, companyId),
        eq(toolConnections.transport, "plugin"),
        eq(toolConnections.status, "active"),
        eq(toolConnections.enabled, true),
        sql`${toolConnections.config}->>'legacyPluginTools' = 'true'`,
        or(
          and(
            eq(toolConnectionInstalls.targetType, "company"),
            eq(toolConnectionInstalls.targetId, companyId),
            sql`not exists (
              select 1 from ${agents}
              where ${agents.id} = ${agentId}
                and ${agents.companyId} = ${companyId}
                and ${agentLowTrustPermissionsSql(agents.permissions)}
            )`,
          ),
          and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, agentId)),
        ),
      ));
    const keys = new Set<string>();
    for (const row of rows) {
      const identity = pluginConnectionIdentity({ transport: "plugin", config: row.config });
      if (identity?.legacyTools) keys.add(identity.pluginKey);
    }
    return keys;
  }

  /**
   * The plugin key of a legacy plugin tool, from its namespaced name
   * (`<pluginKey>:<tool>`). Descriptors carry the plugin's database id in
   * `pluginId`, so the name is the stable key shared with connections.
   */
  function legacyToolPluginKey(tool: { name: string }): string | null {
    const separator = tool.name.indexOf(":");
    return separator > 0 ? tool.name.slice(0, separator) : null;
  }

  /** Built-in tools plus the legacy plugin tools this agent may use. */
  async function toolsForAgent(
    companyId: string,
    agentId: string | null | undefined,
    runId?: string | null,
  ): Promise<ToolGatewayDescriptor[]> {
    const scope = matchingToolDiscoveryScope(db, { companyId, agentId, runId });
    return cachedInToolDiscoveryScope(scope, scope?.toolsForAgent ?? null, `${companyId}\0${agentId ?? ""}`, async () => {
      const plugin = pluginTools();
      if (plugin.length === 0) return [...BUILTIN_TOOLS];
      const allowed = await legacyPluginToolKeys(companyId, agentId);
      return [...BUILTIN_TOOLS, ...plugin.filter((tool) => allowed.has(legacyToolPluginKey(tool) ?? ""))];
    });
  }

  function connectedMcpConnectionFilter(companyId: string) {
    return and(
      eq(toolConnections.companyId, companyId),
      inArray(toolConnections.transport, ["mcp_remote", "local_stdio", "rest_api", "plugin"]),
      eq(toolConnections.status, "active"),
      eq(toolConnections.enabled, true),
      // A personal connection has no company-level credential to probe. A
      // credential-less health sweep can therefore mark it as errored even
      // while the responsible user's grant is valid. Keep its cached active
      // catalog discoverable; execution resolves and validates that user's
      // grant, and a successful call restores the shared health indicator.
      // A plugin connection's health mostly reflects its worker, which the
      // host restarts on its own; each call checks the worker and fails
      // retryably while it is down, so a stale error must not hide the tools.
      or(
        inArray(toolConnections.healthStatus, ["ok", "healthy"]),
        eq(toolConnections.credentialPolicy, "per_user"),
        eq(toolConnections.transport, "plugin"),
        sql`(exists (select 1 from ${connectionGrants} where ${connectionGrants.companyId} = ${companyId}
            and ${connectionGrants.connectionId} = ${toolConnections.id} and ${connectionGrants.status} = 'needs_reauthorization')
          and not exists (select 1 from ${connectionGrants} where ${connectionGrants.companyId} = ${companyId}
            and ${connectionGrants.connectionId} = ${toolConnections.id} and ${connectionGrants.status} = 'active'))`,
      ),
      eq(toolApplications.companyId, companyId),
      inArray(toolApplications.type, ["mcp_http", "mcp_stdio", "rest_api", "paperclip_plugin"]),
      eq(toolApplications.status, "active"),
    );
  }

  function exactConnectedToolScope(name: string) {
    // Hashed aliases may have lost the UUID prefix when their namespace was truncated.
    if (mayBeBoundedMcpToolName(name)) return undefined;
    const match = /^(?:app|mcp)\.[a-z0-9-]+-([a-f0-9]{8}):([a-z0-9-]+)$/.exec(name);
    if (!match) return undefined;
    const [, prefix, slug] = match;
    if (!prefix || !slug) return undefined;
    // A suffix can be part of the original slug or the ID of a colliding entry.
    const base = slug.replace(/-[a-f0-9]{8}$/, "");
    return { prefix, slugs: base === slug ? [slug] : [slug, base] };
  }

  const normalizedSlug = sql<string>`coalesce(nullif(left(btrim(regexp_replace(
    lower(replace(replace(${toolCatalogEntries.toolName}, ${"\u212a"}, ${"k"}), ${"\u0130"}, ${"i-"}) collate "C"),
    ${SLUG_SEGMENT_SEPARATOR.source}, '-', 'g'
  ), '-'), ${SLUG_SEGMENT_LIMIT}), ''), ${CONNECTED_TOOL_SLUG_FALLBACK})`;

  const uuidPrefixPattern = /^[0-9a-f]{8}$/i;
  function uuidPrefixFilter(
    column: typeof toolCatalogEntries.connectionId | typeof toolConnections.id,
    prefix: string,
  ): SQL {
    if (uuidPrefixPattern.test(prefix)) {
      const normalized = prefix.toLowerCase();
      return and(
        gte(column, `${normalized}-0000-0000-0000-000000000000`),
        lte(column, `${normalized}-ffff-ffff-ffff-ffffffffffff`),
      )!;
    }
    return sql`split_part(${column}::text, '-', 1) = ${prefix}`;
  }

  function connectedAliasFilter(prefix: string, slugs: readonly string[]) {
    return and(
      uuidPrefixFilter(toolCatalogEntries.connectionId, prefix),
      inArray(normalizedSlug, [...slugs]),
    );
  }

  function exactRunToolFilter(name: string) {
    const exact = exactConnectedToolScope(name);
    if (exact) return connectedAliasFilter(exact.prefix, exact.slugs);
    if (/^(?:github-bot|slack-bot|teams-bot|speko-voice)\.[0-9a-f-]+:/.test(name)) {
      return eq(toolCatalogEntries.toolName, name.slice(name.indexOf(":") + 1));
    }
    if (/^(?:app|mcp)\.[a-z0-9-]+:/.test(name) && mayBeBoundedMcpToolName(name)) {
      const visibleSlug = name.slice(name.indexOf(":") + 1).replace(/-[a-f0-9]{16}$/, "");
      return or(sql`starts_with(${normalizedSlug}, ${visibleSlug})`, sql`starts_with(${visibleSlug}, ${normalizedSlug})`);
    }
    return undefined;
  }

  async function connectedMcpCatalogForCompany(
    companyId: string,
    scope?: { connectionIds: ReadonlySet<string>; preserveToolNames?: true },
    exact?: ReturnType<typeof exactConnectedToolScope>,
    runScope?: ToolDiscoveryScope | null,
    runCandidates?: readonly RunCatalogCandidate[],
    policyOnly = false,
  ): Promise<{
    tools: ToolGatewayDescriptor[];
    connectionsById: ReadonlyMap<string, typeof toolConnections.$inferSelect>;
    applicationsById: ReadonlyMap<string, typeof toolApplications.$inferSelect>;
    pluginApps?: Awaited<ReturnType<typeof pluginAppCatalogFor>>;
    catalogEntries?: Array<{
      id: string;
      companyId: string;
      connectionId: string | null;
      applicationId: string | null;
      riskLevel: typeof toolCatalogEntries.$inferSelect["riskLevel"];
      toolName: string | null;
      status: string;
      versionHash: string | null;
      schemaHash: string | null;
    }>;
  }> {
    if (scope?.connectionIds.size === 0) {
      return { tools: [], connectionsById: new Map(), applicationsById: new Map() };
    }
    const activeScope = !exact && !runCandidates && !policyOnly
      ? (runScope ?? matchingToolDiscoveryScope(db, { companyId }, { requireRunId: false }))
      : null;
    if (activeScope && scope?.preserveToolNames) {
      const cachedFull = activeScope.connectedMcpTools.get("*");
      if (cachedFull) {
        const { tools: allTools, connectionsById, applicationsById, pluginApps } = await cachedFull;
        return {
          tools: allTools.filter((tool) => Boolean(tool.connectionId && scope.connectionIds.has(tool.connectionId))),
          connectionsById,
          applicationsById,
          pluginApps,
        };
      }
    }
    const cacheKey = !exact && activeScope
      ? (scope ? `${scope.preserveToolNames ? "preserve" : "exact"}:${sortedIdsCacheKey(scope.connectionIds)}` : "*")
      : "";
    return cachedInToolDiscoveryScope(activeScope, activeScope?.connectedMcpTools ?? null, cacheKey, async () => {
      // Equal gateway base names require the same short connection UUID. Include
      // these peers in the catalog snapshot so their eligible tools still affect naming.
      let connectionScope: SQL | undefined;
      if (runCandidates || exact) {
        const peers = new Map<string, Set<string>>();
        if (exact) peers.set(exact.prefix, new Set(exact.slugs));
        for (const candidate of runCandidates ?? []) {
          const prefix = shortStableId(candidate.connectionId);
          const slugs = peers.get(prefix) ?? new Set<string>();
          slugs.add(slugSegment(candidate.toolName, CONNECTED_TOOL_SLUG_FALLBACK));
          peers.set(prefix, slugs);
        }
        connectionScope = or(...[...peers].map(([prefix, slugs]) => connectedAliasFilter(prefix, [...slugs])));
      } else if (scope?.preserveToolNames) {
        const prefixes = [...new Set(Array.from(scope.connectionIds, shortStableId))];
        connectionScope = or(...prefixes.map((prefix) => uuidPrefixFilter(toolConnections.id, prefix)));
      } else if (scope) {
        connectionScope = inArray(toolConnections.id, [...scope.connectionIds]);
      }
      // Read each connection and application row once. Selecting them in the
      // catalog join repeats the full connection row (config included) for
      // every tool, and one connection can expose hundreds of tools. Both reads
      // share one read-only snapshot, so they agree like a single join, and the
      // second read gets only the connections that have listed tools.
      const readCatalog = () => db.transaction(
        async (tx) => {
          const aliasLimit = runCandidates ? Math.max(100, runCandidates.length * 5) : undefined;
          const seedConnectionIds = runCandidates
            ? [...new Set(runCandidates.map((candidate) => candidate.connectionId))]
            : null;
          const buildCatalogQuery = () => {
            const query = tx
              .select({ catalogEntry: policyOnly ? {
                ...getTableColumns(toolCatalogEntries),
                inputSchema: sql<Record<string, unknown>>`'{}'::jsonb`,
                outputSchema: sql<Record<string, unknown> | null>`null::jsonb`,
              } : getTableColumns(toolCatalogEntries) })
              .from(toolCatalogEntries)
              .innerJoin(
                toolConnections,
                eq(toolCatalogEntries.connectionId, toolConnections.id),
              )
              .innerJoin(
                toolApplications,
                eq(toolConnections.applicationId, toolApplications.id),
              )
              .where(
                and(
                  eq(toolCatalogEntries.companyId, companyId),
                  eq(toolCatalogEntries.entryKind, "tool"),
                  eq(toolCatalogEntries.status, "active"),
                  isNull(toolCatalogEntries.quarantinedAt),
                  connectedMcpConnectionFilter(companyId),
                  connectionScope,
                ),
              )
              .orderBy(toolConnections.name, toolCatalogEntries.name);
            return aliasLimit !== undefined ? query.limit(aliasLimit + 1) : query;
          };
          const loadConnectionsByIds = (ids: string[]) => tx
            .select({
              connection: toolConnections,
              application: toolApplications,
            })
            .from(toolConnections)
            .innerJoin(
              toolApplications,
              eq(toolConnections.applicationId, toolApplications.id),
            )
            .where(
              and(
                inArray(toolConnections.id, ids),
                connectedMcpConnectionFilter(companyId),
              ),
            );
          let catalogRows: Awaited<ReturnType<typeof buildCatalogQuery>>;
          let seedConnectionRows: Awaited<ReturnType<typeof loadConnectionsByIds>> | null = null;
          if (seedConnectionIds && seedConnectionIds.length > 0) {
            const [fetchedCatalog, fetchedSeedConnections] = await Promise.all([
              buildCatalogQuery(),
              loadConnectionsByIds(seedConnectionIds),
            ]);
            catalogRows = fetchedCatalog;
            seedConnectionRows = fetchedSeedConnections;
          } else {
            catalogRows = await measureRunPhase("connectors.discovery.connections.transaction.catalog_entries", () => buildCatalogQuery());
          }
          if (aliasLimit !== undefined && catalogRows.length > aliasLimit) {
            throw new ToolGatewayHttpError(409, "Too many matching aliases", "tool_name_collision");
          }
          const connectionIds = [
            ...new Set(
              catalogRows.map(({ catalogEntry }) => catalogEntry.connectionId),
            ),
          ];
          if (connectionIds.length === 0)
            return { connectionRows: [], catalogRows };
          if (seedConnectionRows !== null && seedConnectionIds !== null) {
            const seedSet = new Set(seedConnectionIds);
            const missingConnectionIds = connectionIds.filter((id) => !seedSet.has(id));
            const connectionIdSet = new Set(connectionIds);
            const filteredSeed = seedConnectionRows.filter((row) => connectionIdSet.has(row.connection.id));
            if (missingConnectionIds.length === 0) {
              return { connectionRows: filteredSeed, catalogRows };
            }
            const extraConnectionRows = await measureRunPhase("connectors.discovery.connections.transaction.matched_connections", () =>
              loadConnectionsByIds(missingConnectionIds));
            return { connectionRows: [...filteredSeed, ...extraConnectionRows], catalogRows };
          }
          const connectionRows = await measureRunPhase("connectors.discovery.connections.transaction.matched_connections", () =>
            loadConnectionsByIds(connectionIds));
          return { connectionRows, catalogRows };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
      const { connectionRows, catalogRows } = await measureRunPhase("connectors.discovery.connections.transaction", async () => {
        const rows = await readCatalog();
        recordConnectionCatalogCounts(rows.catalogRows.length, rows.connectionRows.length);
        return rows;
      });
      let resolvedPluginApps: Awaited<ReturnType<typeof pluginAppCatalogFor>> | undefined;
      const eligibleRows = await measureRunPhase("connectors.discovery.connections.availability", async () => {
        const connectionRowsById = new Map(
          connectionRows.map((row) => [row.connection.id, row]),
        );
        const rows = catalogRows.flatMap(({ catalogEntry }) => {
          const connectionRow = connectionRowsById.get(catalogEntry.connectionId);
          return connectionRow ? [{ catalogEntry, ...connectionRow }] : [];
        });

        // A plugin connector's tools reach agents only while its plugin is ready
        // and still declares the app. Disabled plugins keep their saved setup.
        const [pluginApps, featureSettings] = await Promise.all([
          pluginAppCatalogFor(db, connectionRows.map(({ connection }) => connection)),
          connectionRows.some(({ application }) => getAppDefinitionForApplicationKey(application.applicationKey)?.experimentalFeatureKey)
            ? instanceSettingsService(db).getExperimental()
            : Promise.resolve(undefined),
        ]);
        resolvedPluginApps = pluginApps;
        return rows.filter(
          ({ catalogEntry, connection, application }) =>
            pluginApps.isAvailable(connectionSourceSlug(connection)) &&
            (!featureSettings || isConnectorFeatureEnabled(getAppDefinitionForApplicationKey(application.applicationKey), featureSettings)) &&
            !isRetiredComposioConnection(connection) &&
            !(nativeProviderCatalogFor(connection) && !nativeProviderCatalogFor(connection)!.isCurrentEntry(catalogEntry)) &&
            !(restConnectorFor(connection) && !restConnectorFor(connection)!.isCurrent(catalogEntry)) &&
            !(isRailwayEndpoint(connection.config.url) && (isRailwayToolBlocked(catalogEntry.toolName) || (normalizeRailwayToolName(catalogEntry.toolName).startsWith(RAILWAY_TOOL_PREFIX) && connection.config.railwayApiStatus !== "available"))) &&
            (((isBrowserUseConnection(connection) || nativeProviderCatalogFor(connection) || restConnectorFor(connection)) && application.type === "rest_api") ||
            (connection.transport === "mcp_remote" &&
              application.type === "mcp_http") ||
            (connection.transport === "local_stdio" &&
              application.type === "mcp_stdio") ||
            // Legacy top-level plugin tools keep their original names and are
            // listed by the plugin tool path, gated by this connection's installs.
            (connection.transport === "plugin" &&
              application.type === "paperclip_plugin" &&
              !pluginConnectionIdentity(connection)?.legacyTools &&
              pluginCatalogEntryCurrent(connection, catalogEntry))),
        );
      });
      const tools = await measureRunPhase("connectors.discovery.connections.descriptors", () => {
        const built = buildConnectedCatalogDescriptors(eligibleRows, Boolean(runCandidates), policyOnly);
        return scope?.preserveToolNames
          ? built.filter((tool) => tool.connectionId && scope.connectionIds.has(tool.connectionId))
          : built;
      });
      const connectionsById = new Map<string, typeof toolConnections.$inferSelect>(
        connectionRows.map((row) => [row.connection.id, row.connection]),
      );
      const applicationsById = new Map<string, typeof toolApplications.$inferSelect>(
        connectionRows.map((row) => [row.application.id, row.application]),
      );
      const catalogEntries = runCandidates
        ? eligibleRows.map(({ catalogEntry }) => ({
            id: catalogEntry.id,
            companyId: catalogEntry.companyId,
            connectionId: catalogEntry.connectionId,
            applicationId: catalogEntry.applicationId,
            riskLevel: catalogEntry.riskLevel,
            toolName: catalogEntry.toolName,
            status: catalogEntry.status,
            versionHash: catalogEntry.versionHash,
            schemaHash: catalogEntry.schemaHash,
          }))
        : undefined;
      return { tools, connectionsById, applicationsById, pluginApps: resolvedPluginApps, catalogEntries };
    });
  }

  async function connectedMcpToolsForCompany(
    companyId: string,
    scope?: { connectionIds: ReadonlySet<string>; preserveToolNames?: true },
    exact?: ReturnType<typeof exactConnectedToolScope>,
    runScope?: ToolDiscoveryScope | null,
  ): Promise<ToolGatewayDescriptor[]> {
    return (await connectedMcpCatalogForCompany(companyId, scope, exact, runScope)).tools;
  }

  function buildConnectedCatalogDescriptors(eligibleRows: Array<{
    catalogEntry: typeof toolCatalogEntries.$inferSelect;
    connection: typeof toolConnections.$inferSelect;
    application: typeof toolApplications.$inferSelect;
  }>, includeHashes = false, policyOnly = false): ToolGatewayDescriptor[] {
    const connectionMetaById = new Map<string, {
      namespace: string;
      exposable: boolean;
      onDemandTools: boolean;
      resolveDefinition: ReturnType<typeof createConnectionToolDefinitionResolver>;
    }>();
    const getConnectionMeta = (
      connection: typeof toolConnections.$inferSelect,
      application: typeof toolApplications.$inferSelect,
    ) => {
      let meta = connectionMetaById.get(connection.id);
      if (!meta) {
        meta = {
          namespace: connectionToolNamespace({
            connectionId: connection.id, transport: connection.transport, connectionName: connection.name,
            config: connection.config, applicationKey: application.applicationKey, applicationName: application.name,
          }),
          exposable:
            connection.transport === "mcp_remote"
            || connection.transport === "local_stdio"
            || connection.transport === "plugin"
            || isBrowserUseConnection(connection)
            || Boolean(nativeProviderCatalogFor(connection))
            || Boolean(restConnectorFor(connection)),
          onDemandTools: readOnDemandToolsEnabled(connection),
          resolveDefinition: createConnectionToolDefinitionResolver(connection),
        };
        connectionMetaById.set(connection.id, meta);
      }
      return meta;
    };

    const baseNames = new Array<string>(eligibleRows.length);
    const baseNameCounts = new Map<string, number>();
    for (let index = 0; index < eligibleRows.length; index += 1) {
      const { catalogEntry, connection, application } = eligibleRows[index]!;
      const toolSlug = slugSegment(catalogEntry.toolName, CONNECTED_TOOL_SLUG_FALLBACK);
      const baseName = `${getConnectionMeta(connection, application).namespace}:${toolSlug}`;
      baseNames[index] = baseName;
      baseNameCounts.set(baseName, (baseNameCounts.get(baseName) ?? 0) + 1);
    }

    return eligibleRows.map(
      ({ catalogEntry, connection, application }, index) => {
        const meta = getConnectionMeta(connection, application);
        if (!meta.exposable) {
          throw new Error(
            `Non-MCP connection ${connection.id} cannot be exposed through the MCP gateway`,
          );
        }
        const baseName = baseNames[index]!;
        const hasDuplicateBaseName = baseNameCounts.get(baseName)! > 1;
        const unboundedGatewayToolName = hasDuplicateBaseName
          ? `${baseName}-${shortStableId(catalogEntry.id)}`
          : baseName;
        const gatewayToolName = boundedMcpToolName(unboundedGatewayToolName, [
          connection.id, application.id, catalogEntry.toolName,
          ...(hasDuplicateBaseName ? [catalogEntry.id] : []),
        ]);
        const applicationKey = application.applicationKey ?? null;
        const currentDefinition = policyOnly ? undefined : meta.resolveDefinition(catalogEntry.toolName);
        const inputSchema = policyOnly ? {} : projectedConnectionToolInputSchema(
          connection,
          currentDefinition?.inputSchema ?? catalogEntry.inputSchema ?? {},
          catalogEntry.toolName,
        );
        const outputSchema = currentDefinition?.outputSchema ?? catalogEntry.outputSchema ?? null;
        const annotations = currentDefinition?.annotations ?? catalogEntry.annotations ?? {};
        const description = currentDefinition?.description ?? catalogEntry.description;
        const risk = riskFromCatalogEntry(catalogEntry);
        const onDemandTools = meta.onDemandTools;
        const providerMetadata: ConnectedMcpGatewayMetadata = {
          applicationId: application.id,
          applicationKey,
          applicationDisplayName: application.name,
          connectionId: connection.id,
          catalogEntryId: catalogEntry.id,
          transport: connection.transport as ConnectedMcpGatewayMetadata["transport"],
          gatewayToolName,
          upstreamToolName: catalogEntry.toolName,
          catalogName: catalogEntry.name,
          inputSchema,
          outputSchema,
          annotations,
          ui: catalogEntry.uiMeta ?? null,
          risk: {
            level: catalogEntry.riskLevel,
            isReadOnly: catalogEntry.isReadOnly,
            isWrite: catalogEntry.isWrite,
            isDestructive: catalogEntry.isDestructive,
          },
          onDemandTools,
        };
        return {
          name: gatewayToolName,
          ...(includeHashes && { versionHash: catalogEntry.versionHash, schemaHash: catalogEntry.schemaHash }),
          displayName: currentDefinition?.title ?? googleWorkspaceCatalogToolTitle(connection.config.sourceTemplateKey, catalogEntry.toolName, catalogEntry.title) ?? catalogEntry.toolName,
          description:
            gmailArchiveToolDescription(
              connection,
              catalogEntry.toolName,
              googleChatToolDescription(connection, catalogEntry.toolName, description),
            ) ??
            `Connected MCP tool ${catalogEntry.toolName} from ${connection.name}.`,
          parametersSchema: inputSchema,
          pluginId: `mcp:${applicationKey ?? application.id}`,
          providerType:
            connection.transport === "plugin" ? "paperclip_plugin_connection" : connection.transport === "rest_api" ? "provider_rest" : connection.transport === "local_stdio"
              ? "mcp_local_stdio"
              : "mcp_remote_http",
          risk,
          applicationId: application.id,
          applicationKey,
          applicationDisplayName: application.name,
          connectionId: connection.id,
          catalogEntryId: catalogEntry.id,
          upstreamToolName: catalogEntry.toolName,
          providerMetadata,
        };
      },
    );
  }

  async function connectedMcpToolsForConnection(
    companyId: string,
    connectionId: string,
    upstreamToolName?: string | null,
  ): Promise<ToolGatewayDescriptor[]> {
    const exact = typeof upstreamToolName === "string"
      ? { prefix: shortStableId(connectionId), slugs: [slugSegment(upstreamToolName, CONNECTED_TOOL_SLUG_FALLBACK)] }
      : undefined;
    return connectedMcpToolsForCompany(companyId, {
      connectionIds: new Set([connectionId]),
      preserveToolNames: true,
    }, exact);
  }

  async function assertAgentInCompany(
    companyId: string,
    agentId: string,
    runId?: string | null,
  ): Promise<{ companyId: string; permissions: unknown }> {
    const scope = matchingToolDiscoveryScope(db, { companyId, agentId, runId });
    return cachedInToolDiscoveryScope(scope, scope?.agentChecked ?? null, `${companyId}\0${agentId}`, async () => {
      const [agent] = await db
        .select({
          companyId: agents.companyId,
          permissions: agents.permissions,
        })
        .from(agents)
        .where(eq(agents.id, agentId))
        .limit(1);

      if (!agent || agent.companyId !== companyId) {
        throw new ToolGatewayHttpError(
          404,
          "Agent not found for company",
          "agent_not_found",
        );
      }
      return { companyId: agent.companyId, permissions: agent.permissions };
    });
  }

  /**
   * "Last changed by {Actor} · {relativeTime}" audit hint for the Test tab Off
   * side panel. Looks across the configuration that governs this agent's access
   * to the connection — the policies that matched, the profiles in effect, the
   * entries that scope them to this connection, and the bindings that assigned
   * those profiles to the agent — and reports the most recent edit. Only
   * policies and bindings carry an actor, so the attributed agent name is best
   * effort: when the latest edit was a profile/entry toggle (no actor column),
   * the timestamp is still returned but the actor is null.
   */
  async function summarizeAccessLastChange(input: {
    companyId: string;
    connectionId: string;
    agentId: string;
    policyIds: string[];
    profileIds: string[];
  }): Promise<{
    lastChangedAt: string | null;
    lastChangedByAgentId: string | null;
    lastChangedByName: string | null;
  }> {
    const empty = {
      lastChangedAt: null,
      lastChangedByAgentId: null,
      lastChangedByName: null,
    };
    const candidates: Array<{ updatedAt: Date; agentId: string | null }> = [];

    if (input.policyIds.length > 0) {
      const policies = await db
        .select({
          updatedAt: toolPolicies.updatedAt,
          agentId: toolPolicies.createdByAgentId,
        })
        .from(toolPolicies)
        .where(
          and(
            eq(toolPolicies.companyId, input.companyId),
            inArray(toolPolicies.id, input.policyIds),
          ),
        );
      candidates.push(
        ...policies.map((row) => ({
          updatedAt: row.updatedAt,
          agentId: row.agentId,
        })),
      );
    }

    if (input.profileIds.length > 0) {
      const [profiles, entries, bindings] = await Promise.all([
        db
          .select({ updatedAt: toolProfiles.updatedAt })
          .from(toolProfiles)
          .where(
            and(
              eq(toolProfiles.companyId, input.companyId),
              inArray(toolProfiles.id, input.profileIds),
            ),
          ),
        readCachedToolProfileEntriesByProfileIds(db, input.companyId, input.profileIds).then((rows) =>
          rows
            .filter((row) => row.connectionId === input.connectionId)
            .map((row) => ({ updatedAt: row.updatedAt })),
        ),
        db
          .select({
            updatedAt: toolProfileBindings.updatedAt,
            agentId: toolProfileBindings.createdByAgentId,
          })
          .from(toolProfileBindings)
          .where(
            and(
              eq(toolProfileBindings.companyId, input.companyId),
              inArray(toolProfileBindings.profileId, input.profileIds),
              eq(toolProfileBindings.targetType, "agent"),
              eq(toolProfileBindings.targetId, input.agentId),
            ),
          ),
      ]);
      candidates.push(
        ...profiles.map((row) => ({ updatedAt: row.updatedAt, agentId: null })),
      );
      candidates.push(
        ...entries.map((row) => ({ updatedAt: row.updatedAt, agentId: null })),
      );
      candidates.push(
        ...bindings.map((row) => ({
          updatedAt: row.updatedAt,
          agentId: row.agentId,
        })),
      );
    }

    if (candidates.length === 0) return empty;
    const latest = candidates.reduce((a, b) =>
      b.updatedAt.getTime() > a.updatedAt.getTime() ? b : a,
    );

    let lastChangedByName: string | null = null;
    if (latest.agentId) {
      const [actor] = await db
        .select({ name: agents.name })
        .from(agents)
        .where(eq(agents.id, latest.agentId))
        .limit(1);
      lastChangedByName = actor?.name ?? null;
    }
    return {
      lastChangedAt: latest.updatedAt.toISOString(),
      lastChangedByAgentId: latest.agentId,
      lastChangedByName,
    };
  }

  async function assertHumanMayActOnToolReview(
    actionRequest: typeof toolActionRequests.$inferSelect,
    userId: string | null | undefined,
  ) {
    if (!userId) {
      throw new ToolGatewayHttpError(403, "Only a human can resolve a tool review", "human_review_required");
    }
    if (!actionRequest.issueId || !actionRequest.interactionId) {
      if (actionRequest.status === "pending"
        || [actionRequest.requestedByUserId, actionRequest.decidedByUserId, actionRequest.resolvedByUserId].includes(userId)) return;
      throw new ToolGatewayHttpError(404, "Tool action request not found", "action_request_not_found");
    }
    const [interaction] = await db
      .select()
      .from(issueThreadInteractions)
      .where(and(
        eq(issueThreadInteractions.id, actionRequest.interactionId),
        eq(issueThreadInteractions.companyId, actionRequest.companyId),
        eq(issueThreadInteractions.issueId, actionRequest.issueId),
      ))
      .limit(1);
    const [issue] = await db
      .select()
      .from(issues)
      .where(and(eq(issues.id, actionRequest.issueId), eq(issues.companyId, actionRequest.companyId)))
      .limit(1);
    if (!interaction || !issue) {
      throw new ToolGatewayHttpError(404, "Tool action request not found", "action_request_not_found");
    }
    const decision = evaluateHumanToolReviewResolution({ userId, issue, interaction });
    if (!decision.allowed) {
      throw new ToolGatewayHttpError(decision.status, decision.message, decision.code);
    }
  }

  async function assertHumanMayResolveFormalApproval(input: {
    companyId: string;
    actor: {
      agentId?: string | null;
      userId?: string | null;
      canApproveFormalApproval?: boolean;
    };
  }) {
    if (input.actor.agentId || !input.actor.userId) {
      throw new ToolGatewayHttpError(
        403,
        "Only an authorized human can approve this destructive action",
        "human_review_required",
      );
    }
    if (input.actor.canApproveFormalApproval === true) return;
    if (input.actor.canApproveFormalApproval === false) {
      throw new ToolGatewayHttpError(
        403,
        "You do not have permission to approve this destructive action",
        "formal_approval_forbidden",
      );
    }
    const [membership] = await db
      .select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, input.companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, input.actor.userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .limit(1);
    if (membership) {
      if (membership.role === "viewer") {
        throw new ToolGatewayHttpError(
          403,
          "You do not have permission to approve this destructive action",
          "formal_approval_forbidden",
        );
      }
      return;
    }
    const [adminRole] = await db
      .select({ id: instanceUserRoles.id })
      .from(instanceUserRoles)
      .where(
        and(
          eq(instanceUserRoles.userId, input.actor.userId),
          eq(instanceUserRoles.role, "instance_admin"),
        ),
      )
      .limit(1);
    if (adminRole) return;
    throw new ToolGatewayHttpError(
      403,
      "You do not have permission to approve this destructive action",
      "formal_approval_forbidden",
    );
  }

  async function resolveRunContext(input: {
    companyId: string;
    agentId: string;
    runId: string;
    issueId?: string | null;
    projectId?: string | null;
    preloadedRun?: {
      companyId: string;
      agentId: string;
      status: string;
      issueId: string | null;
      projectId: string | null;
      responsibleUserId?: string | null;
      executionPolicy?: unknown;
      joinedIssueCompanyId?: string | null;
      joinedIssueProjectId?: string | null;
      joinedIssueExecutionPolicy?: unknown;
      joinedProjectCompanyId?: string | null;
      joinedProjectExecutionWorkspacePolicy?: unknown;
    };
  }): Promise<{
    issueId: string | null;
    projectId: string | null;
    responsibleUserId?: string | null;
    runExecutionPolicy?: unknown;
    issueExecutionPolicy?: unknown;
    projectExecutionWorkspacePolicy?: unknown;
  }> {
    const scope = matchingToolDiscoveryScope(db, {
      companyId: input.companyId,
      agentId: input.agentId,
      runId: input.runId,
    });
    const cacheKey = `${input.companyId}\0${input.agentId}\0${input.runId}\0${input.issueId ?? ""}\0${input.projectId ?? ""}`;
    return cachedInToolDiscoveryScope(scope, scope?.runContext ?? null, cacheKey, async () => {
      const run = input.preloadedRun ?? (await db
        .select({
          companyId: heartbeatRuns.companyId,
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          responsibleUserId: heartbeatRuns.responsibleUserId,
          issueId: boundRunIssueIdSql(),
          projectId: runContextSnapshotString("projectId"),
          executionPolicy: sql<unknown>`${heartbeatRuns.contextSnapshot} -> 'executionPolicy'`,
          joinedIssueCompanyId: issues.companyId,
          joinedIssueProjectId: issues.projectId,
          joinedIssueExecutionPolicy: issues.executionPolicy,
          joinedProjectCompanyId: projects.companyId,
          joinedProjectExecutionWorkspacePolicy: projects.executionWorkspacePolicy,
        })
        .from(heartbeatRuns)
        .leftJoin(issues, eq(issues.id, textAsUuid(boundRunIssueIdSql())))
        .leftJoin(
          projects,
          eq(
            projects.id,
            sql`coalesce(${textAsUuid(runContextSnapshotString("projectId"))}, ${issues.projectId})`,
          ),
        )
        .where(eq(heartbeatRuns.id, input.runId))
        .limit(1))[0];

      if (!run || run.companyId !== input.companyId) {
        throw new ToolGatewayHttpError(
          403,
          "Run does not belong to company",
          "run_company_mismatch",
        );
      }
      if (run.agentId !== input.agentId) {
        throw new ToolGatewayHttpError(
          403,
          "Run does not belong to agent",
          "run_agent_mismatch",
        );
      }
      if (!ACTIVE_GATEWAY_RUN_STATUSES.has(run.status)) {
        throw new ToolGatewayHttpError(403, "Run is not active", "run_inactive");
      }

      const snapshotIssueId = stringValue(run.issueId);
      const snapshotProjectId = stringValue(run.projectId);
      if (
        (input.issueId && snapshotIssueId && input.issueId !== snapshotIssueId) ||
        (input.projectId &&
          snapshotProjectId &&
          input.projectId !== snapshotProjectId)
      ) {
        throw new ToolGatewayHttpError(
          403,
          "Supplied run context does not match stored heartbeat context",
          "run_context_mismatch",
        );
      }
      const issueId = snapshotIssueId ?? input.issueId ?? null;
      let projectId = snapshotProjectId ?? input.projectId ?? null;
      let issueExecutionPolicy: unknown = null;
      let projectExecutionWorkspacePolicy: unknown = null;
      const joinedIssueMatches = Boolean(
        !input.preloadedRun && snapshotIssueId && issueId === snapshotIssueId,
      );
      if (issueId) {
        const issue = joinedIssueMatches
          ? (run.joinedIssueCompanyId
              ? { companyId: run.joinedIssueCompanyId, projectId: run.joinedIssueProjectId ?? null, executionPolicy: run.joinedIssueExecutionPolicy ?? null }
              : null)
          : (await db
              .select({ companyId: issues.companyId, projectId: issues.projectId, executionPolicy: issues.executionPolicy })
              .from(issues)
              .where(eq(issues.id, issueId))
              .limit(1))[0] ?? null;
        if (!issue || issue.companyId !== input.companyId) {
          throw new ToolGatewayHttpError(
            403,
            "Issue context is outside the run company",
            "run_context_mismatch",
          );
        }
        if (projectId && projectId !== issue.projectId) {
          throw new ToolGatewayHttpError(
            403,
            "Project context does not match issue context",
            "run_context_mismatch",
          );
        }
        projectId = projectId ?? issue.projectId;
        issueExecutionPolicy = issue.executionPolicy ?? null;
      }
      if (projectId) {
        const joinedProjectTargetId = snapshotProjectId ?? (joinedIssueMatches ? run.joinedIssueProjectId ?? null : null);
        const joinedProjectMatches = Boolean(
          !input.preloadedRun && joinedProjectTargetId && projectId === joinedProjectTargetId,
        );
        const project = joinedProjectMatches
          ? (run.joinedProjectCompanyId ? { companyId: run.joinedProjectCompanyId, executionWorkspacePolicy: run.joinedProjectExecutionWorkspacePolicy ?? null } : null)
          : (await db
              .select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
              .from(projects)
              .where(eq(projects.id, projectId))
              .limit(1))[0] ?? null;
        if (!project || project.companyId !== input.companyId) {
          throw new ToolGatewayHttpError(
            403,
            "Project context is outside the run company",
            "run_context_mismatch",
          );
        }
        projectExecutionWorkspacePolicy = project.executionWorkspacePolicy ?? null;
      }
      return {
        issueId,
        projectId,
        responsibleUserId: run.responsibleUserId ?? null,
        runExecutionPolicy: run.executionPolicy ?? null,
        issueExecutionPolicy,
        projectExecutionWorkspacePolicy,
      };
    });
  }

  // What each authenticated session already read: listing seeds and the
  // responsible person for its activity rows.
  const sessionAttribution = createGatewaySessionAttribution<ToolGatewaySession>(db);

  async function writeAudit(input: {
    session?: ToolGatewaySession | null;
    companyId: string;
    agentId: string | null;
    runId: string | null;
    issueId: string | null;
    actorType?: LogActivityInput["actorType"];
    actorId?: string;
    action: string;
    details: Record<string, unknown>;
    accessAuditOnly?: Record<string, unknown>;
  }) {
    const dedicatedAuditAction =
      input.action === "tool_gateway.discovery"
        ? "discovery"
        : input.action === "tool_gateway.session_revoked"
          ? "session_revoked"
          : input.action === "tool_gateway.call_allowed" ||
              input.action === "tool_gateway.session_created"
            ? "policy_decision"
            : input.action === "tool_gateway.call_completed"
              ? "call_completed"
              : input.action === "tool_gateway.call_denied" ||
                  input.action === "tool_gateway.session_rejected"
                ? "call_denied"
                : input.action === "tool_gateway.call_deferred"
                  ? "call_failed"
                  : "call_failed";
    const dedicatedOutcome =
      input.action === "tool_gateway.session_revoked"
        ? "success"
        : input.action === "tool_gateway.call_denied" ||
            input.action === "tool_gateway.session_rejected"
          ? "denied"
          : input.action === "tool_gateway.call_deferred"
            ? "timeout"
            : input.action === "tool_gateway.call_failed"
              ? "failure"
              : "success";
    try {
      const tokenId = input.session?.gatewayTokenId && uuidPattern.test(input.session.gatewayTokenId)
        ? input.session.gatewayTokenId
        : typeof input.details.gatewayTokenId === "string" && uuidPattern.test(input.details.gatewayTokenId)
          ? input.details.gatewayTokenId : null;
      await db.insert(toolAccessAuditEvents).values({
        companyId: input.companyId,
        gatewayId:
          input.session?.gatewayId ??
          (typeof input.details.gatewayId === "string" &&
          uuidPattern.test(input.details.gatewayId)
            ? input.details.gatewayId
            : null),
        // Cleanup can remove a token after request admission. Resolve the FK
        // inside this INSERT and lock a surviving row until the statement ends.
        // A plain existence read before insertion still races with deletion.
        gatewayTokenId: tokenId ? sql`(select ${toolMcpGatewayTokens.id} from ${toolMcpGatewayTokens}
          where ${toolMcpGatewayTokens.id} = ${tokenId} and ${toolMcpGatewayTokens.companyId} = ${input.companyId}
          for key share)` : null,
        gatewayPublicId:
          typeof input.details.gatewayPublicId === "string"
            ? input.details.gatewayPublicId
            : null,
        clientName:
          typeof input.details.clientName === "string"
            ? input.details.clientName
            : null,
        correlationId:
          typeof input.details.correlationId === "string"
            ? input.details.correlationId
            : null,
        connectionId:
          typeof input.details.connectionId === "string"
            ? input.details.connectionId
            : null,
        catalogEntryId:
          typeof input.details.catalogEntryId === "string"
            ? input.details.catalogEntryId
            : null,
        actorType:
          input.actorType ??
          input.session?.actorType ??
          (input.agentId ? "agent" : "system"),
        actorId:
          input.actorId ??
          input.session?.actorId ??
          input.agentId ??
          input.session?.gatewayTokenId ??
          input.companyId,
        action: dedicatedAuditAction,
        outcome: dedicatedOutcome,
        reasonCode:
          typeof input.details.reasonCode === "string"
            ? input.details.reasonCode
            : null,
        details: {
          source: input.action,
          agentId: input.agentId,
          issueId: input.issueId,
          projectId: input.session?.projectId ?? null,
          runId: input.runId,
          gatewaySessionId: input.session?.id ?? null,
          identityContextId: input.session?.identityContextId ?? null,
          gatewayId: input.session?.gatewayId ?? null,
          gatewayPublicId: input.session?.gatewayPublicId ?? null,
          gatewayName: input.session?.gatewayName ?? null,
          gatewayTokenId: input.session?.gatewayTokenId ?? null,
          ...input.details,
          ...input.accessAuditOnly,
        },
      });
    } catch (error) {
      await recordToolRuntimeAuditWriteFailure(db, input.companyId);
      throw error;
    }

    const entityType = input.issueId
      ? "issue"
      : input.session?.gatewayId
        ? "tool_mcp_gateway"
        : "agent";
    const entityId =
      input.issueId ??
      input.session?.gatewayId ??
      input.agentId ??
      input.companyId;
    const activity = {
      companyId: input.companyId,
      actorType:
        input.actorType ??
        input.session?.actorType ??
        (input.agentId ? "agent" : "system"),
      actorId:
        input.actorId ??
        input.session?.actorId ??
        input.agentId ??
        input.session?.gatewayTokenId ??
        input.companyId,
      action: input.action,
      entityType,
      entityId,
      agentId: input.agentId,
      runId: input.runId,
      issueId: input.issueId,
    } satisfies Omit<LogActivityInput, "details">;
    await logActivity(db, {
      ...activity,
      ...(input.session ? { responsibleUserIdOverride: await sessionAttribution.responsibleUserId(input.session, activity) } : {}),
      details: {
        gatewaySessionId: input.session?.id ?? null,
        gatewayId: input.session?.gatewayId ?? null,
        gatewayPublicId: input.session?.gatewayPublicId ?? null,
        issueId: input.issueId,
        projectId: input.session?.projectId ?? null,
        runId: input.runId,
        ...input.details,
      },
    });
  }

  async function writeSessionAuthFailure(
    row: typeof toolGatewaySessions.$inferSelect,
    reasonCode: string,
    details: Record<string, unknown> = {},
  ) {
    const session = gatewaySessionFromRow(row);
    await writeAudit({
      session,
      companyId: session.companyId,
      agentId: session.agentId,
      runId: session.runId,
      issueId: session.issueId,
      action: "tool_gateway.session_rejected",
      details: {
        decision: "deny",
        reasonCode,
        expiresAt: session.expiresAt.toISOString(),
        revokedAt: row.revokedAt?.toISOString() ?? null,
        ...details,
      },
    });
  }

  async function assertSessionRunIsActive(
    row: typeof toolGatewaySessions.$inferSelect,
  ): Promise<string | null> {
    const [run] = await db
      .select({
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        activeIdentityContextId: heartbeatRuns.activeIdentityContextId,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, row.runId))
      .limit(1);

    if (
      !run ||
      run.companyId !== row.companyId ||
      run.agentId !== row.agentId ||
      !ACTIVE_GATEWAY_RUN_STATUSES.has(run.status)
    ) {
      await writeSessionAuthFailure(row, "session_run_inactive", {
        runStatus: run?.status ?? null,
      });
      throw new ToolGatewayHttpError(
        401,
        "Tool gateway session is expired or invalid",
        "session_run_inactive",
      );
    }
    return run.activeIdentityContextId ?? null;
  }

  async function getActiveSession(
    sessionToken: string,
    namedGatewayProtocol?: {
      gatewayId?: string | null;
      gatewayPublicId?: string | null;
      protocolMethod: McpGatewayProtocolMethod;
      callerHeaders?: Record<string, string | string[] | undefined>;
    },
  ): Promise<ToolGatewaySession> {
    const token = sessionToken.trim();
    if (!token) {
      throw new ToolGatewayHttpError(
        401,
        "Tool gateway session is expired or invalid",
        "session_invalid",
      );
    }
    if (namedGatewayTokenId(token)) {
      return namedGatewaySessionFromBearer({
        gatewayId: namedGatewayProtocol?.gatewayId ?? null,
        gatewayPublicId: namedGatewayProtocol?.gatewayPublicId ?? null,
        bearerToken: token,
        protocolMethod: namedGatewayProtocol?.protocolMethod ?? "tools/call",
        callerHeaders: namedGatewayProtocol?.callerHeaders,
      });
    }

    const tokenHash = hashGatewayToken(token);
    const [row] = await db
      .select()
      .from(toolGatewaySessions)
      .where(eq(toolGatewaySessions.tokenHash, tokenHash))
      .limit(1);

    if (!row) {
      const sessionId = sessionIdFromGatewayToken(token);
      if (sessionId) {
        const [candidate] = await db
          .select()
          .from(toolGatewaySessions)
          .where(eq(toolGatewaySessions.id, sessionId))
          .limit(1);
        if (candidate) {
          await writeSessionAuthFailure(candidate, "session_invalid");
        }
      }
      throw new ToolGatewayHttpError(
        401,
        "Tool gateway session is expired or invalid",
        "session_invalid",
      );
    }

    if (row.revokedAt) {
      await writeSessionAuthFailure(row, "session_revoked");
      throw new ToolGatewayHttpError(
        401,
        "Tool gateway session is expired or invalid",
        "session_revoked",
      );
    }

    if (row.expiresAt.getTime() <= Date.now()) {
      await writeSessionAuthFailure(row, "session_expired");
      throw new ToolGatewayHttpError(
        401,
        "Tool gateway session is expired or invalid",
        "session_expired",
      );
    }

    const activeIdentityContextId = await assertSessionRunIsActive(row);

    const now = new Date();
    const session = gatewaySessionFromRow({
      ...row,
      lastUsedAt: now,
      updatedAt: now,
    });
    const [, capturedSession] = await Promise.all([
      db
        .update(toolGatewaySessions)
        .set({ lastUsedAt: now, updatedAt: now })
        .where(eq(toolGatewaySessions.id, row.id)),
      captureSessionIdentity(session, activeIdentityContextId),
    ]);
    return capturedSession;
  }

  async function captureSessionIdentity(
    session: ToolGatewaySession,
    preloadedActiveIdentityContextId?: string | null,
  ): Promise<ToolGatewaySession> {
    // Authentication creates a fresh operation snapshot on every invocation.
    // Never trust a previously attached context on a reusable transport session.
    // Approved operations restore their signed origin after authentication.
    if (!session.runId || !session.agentId) return session;
    const scope = matchingToolDiscoveryScope(db, {
      companyId: session.companyId,
      agentId: session.agentId,
      runId: session.runId,
    });
    const overlay = await cachedInToolDiscoveryScope(
      scope,
      scope?.capturedIdentity ?? null,
      `${session.companyId}\0${session.agentId}\0${session.runId}`,
      async () => {
        const activeIdentityContextId = preloadedActiveIdentityContextId !== undefined
          ? preloadedActiveIdentityContextId
          : (await db
              .select({
                activeIdentityContextId: heartbeatRuns.activeIdentityContextId,
              })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.id, session.runId!),
                  eq(heartbeatRuns.companyId, session.companyId),
                ),
              ))[0]?.activeIdentityContextId ?? null;
        if (!activeIdentityContextId) return null;
        const captured = await captureRunIdentityWithRetry(db, {
          companyId: session.companyId,
          agentId: session.agentId!,
          runId: session.runId!,
        }, { readScope: "identity" });
        return {
          identityContextId: captured.context?.id,
          responsibleUserId:
            captured.context?.cause === "company_default"
              ? null
              : captured.context?.responsibleUserId,
        };
      },
    );
    return overlay ? { ...session, ...overlay } : session;
  }

  function normalizeGatewayTokenActions(
    value: unknown,
  ): ToolMcpGatewayTokenAction[] {
    const known = new Set<ToolMcpGatewayTokenAction>([
      "tools/list",
      "tools/call",
      "resources/list",
      "resources/read",
      "prompts/list",
      "prompts/get",
    ]);
    const actions = Array.isArray(value)
      ? value.filter((action): action is ToolMcpGatewayTokenAction =>
          known.has(action as ToolMcpGatewayTokenAction),
        )
      : [];
    return actions.length > 0 ? actions : [...known];
  }

  async function assertGatewayTokenAction(
    session: ToolGatewaySession,
    action: ToolMcpGatewayTokenAction,
  ) {
    const allowedActions = session.gatewayTokenAllowedActions;
    if (!allowedActions || allowedActions.includes(action)) return;
    await writeAudit({
      session,
      companyId: session.companyId,
      agentId: session.agentId,
      runId: session.runId,
      issueId: session.issueId,
      action: action.endsWith("/list")
        ? "tool_gateway.discovery"
        : "tool_gateway.call_denied",
      details: {
        decision: "deny",
        reasonCode: "gateway_token_action_denied",
        requestedAction: action,
        allowedActions,
      },
    });
    throw new ToolGatewayHttpError(
      403,
      "Gateway bearer token is not allowed to perform this MCP action",
      "gateway_token_action_denied",
      {
        requestedAction: action,
      },
    );
  }

  async function writeToolCallEvent(input: {
    invocationId?: string | null;
    actionRequestId?: string | null;
    session: ToolGatewaySession;
    eventType:
      | "policy_decision"
      | "invocation_created"
      | "approval_requested"
      | "approval_resolved"
      | "call_started"
      | "call_completed"
      | "call_failed"
      | "call_denied";
    outcome:
      "pending" | "success" | "failure" | "denied" | "timeout" | "cancelled";
    toolName: string;
    policyDecision?:
      "allow" | "deny" | "require_approval" | "defer_runtime" | null;
    reasonCode?: string | null;
    argumentsSummary?: ReturnType<typeof summarizeToolValue> | null;
    resultSummary?: ReturnType<typeof summarizeToolValue> | null;
    detectorMetadata?: PromptInjectionDetectorMetadata;
    metadata?: Record<string, unknown> | null;
    tool?: ToolGatewayDescriptor | null;
    errorCode?: string | null;
    errorMessage?: string | null;
  }) {
    const metadata = input.tool ? toolAuditMetadata(input.tool) : {};
    await retryTransientLockContention(() => db.insert(toolCallEvents).values({
      companyId: input.session.companyId,
      invocationId: input.invocationId ?? null,
      actionRequestId: input.actionRequestId ?? null,
      eventType: input.eventType,
      outcome: input.outcome,
      actorType:
        input.session.actorType ?? (input.session.agentId ? "agent" : "system"),
      actorId:
        input.session.actorId ??
        input.session.agentId ??
        input.session.gatewayTokenId ??
        input.session.companyId,
      agentId: input.session.agentId,
      issueId: input.session.issueId,
      runId: input.session.runId,
      applicationId: input.tool?.applicationId ?? null,
      connectionId: input.tool?.connectionId ?? null,
      catalogEntryId: input.tool?.catalogEntryId ?? null,
      toolName: input.toolName,
      decision: input.policyDecision ?? null,
      reasonCode: input.reasonCode ?? null,
      matchedPolicyIds: [],
      requestHash: input.argumentsSummary?.sha256 ?? null,
      requestSummary: input.argumentsSummary ?? null,
      resultHash: input.resultSummary?.sha256 ?? null,
      resultSummary: input.resultSummary ?? null,
      resultSizeBytes: input.resultSummary?.sizeBytes ?? null,
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage ?? null,
      metadata:
        Object.keys(metadata).length > 0 ||
        input.metadata || input.detectorMetadata ||
        input.session.projectId ||
        input.session.identityContextId
          ? {
              ...metadata,
              identityContextId: input.session.identityContextId ?? null,
              gatewayId: input.session.gatewayId ?? null,
              gatewayName: input.session.gatewayName ?? null,
              projectId: input.session.projectId ?? null,
              ...(input.metadata ?? {}),
              ...(input.detectorMetadata ? { promptInjection: input.detectorMetadata } : {}),
            }
          : null,
    }));
  }

  async function reflectToolActionInteractionLifecycle(input: {
    actionRequestId: string;
    status:
      | "approved"
      | "executing"
      | "executed"
      | "failed"
      | "expired"
      | "cancelled";
    errorCode?: string | null;
    errorMessage?: string | null;
    resultSummary?: string | null;
  }): Promise<void> {
    const [linked] = await db
      .select({
        companyId: toolActionRequests.companyId,
        interactionId: toolActionRequests.interactionId,
        issueId: toolActionRequests.issueId,
      })
      .from(toolActionRequests)
      .where(eq(toolActionRequests.id, input.actionRequestId))
      .limit(1);
    if (!linked?.interactionId) return;

    const interactionId = linked.interactionId;
    const changed = await db.transaction(async (tx) => {
      const [interaction] = await tx
        .select({
          status: issueThreadInteractions.status,
          result: issueThreadInteractions.result,
        })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.companyId, linked.companyId),
          ),
        )
        .for("update")
        .limit(1);
      const [currentRequest] = await tx
        .select({ status: toolActionRequests.status })
        .from(toolActionRequests)
        .where(eq(toolActionRequests.id, input.actionRequestId))
        .for("update");
      if (currentRequest?.status !== input.status) return false;
      if (!interaction) return;

      const currentResult =
        interaction.result && typeof interaction.result === "object"
          ? (interaction.result as unknown as Record<string, unknown>)
          : null;
      const outcome =
        typeof currentResult?.outcome === "string"
          ? currentResult.outcome
          : interaction.status === "accepted"
            ? "accepted"
            : interaction.status === "rejected"
              ? "rejected"
              : interaction.status === "expired" ||
                  input.status === "expired" ||
                  input.status === "cancelled"
                ? "stale_target"
                : null;
      if (!outcome) return;
      const projection = asRecord(currentResult?.toolAction);
      if (projection?.status === (input.status === "cancelled" ? "expired" : input.status)
        && projection.errorCode === (input.errorCode ?? null)
        && projection.errorMessage === (input.errorMessage ?? null)
        && projection.resultSummary === (input.resultSummary ?? null)) return false;

      const now = new Date();
      if (linked.issueId && interaction.status === "pending" && ["expired", "cancelled"].includes(input.status)) {
        await notifyChatRunMilestones(tx, { companyId: linked.companyId, issueId: linked.issueId });
      }
      await tx
        .update(issueThreadInteractions)
        .set({
          ...(["expired", "cancelled"].includes(input.status) &&
          interaction.status === "pending"
            ? { status: input.status, resolvedAt: now }
            : {}),
          result: {
            ...(currentResult ?? { version: 1, outcome }),
            toolAction: {
              ...asRecord(currentResult?.toolAction),
              version: 1,
              status: input.status === "cancelled" ? "expired" : input.status,
              errorCode: input.errorCode ?? null,
              errorMessage: input.errorMessage ?? null,
              resultSummary: input.resultSummary ?? null,
              updatedAt: now.toISOString(),
            },
          } as unknown as NonNullable<
            typeof issueThreadInteractions.$inferInsert.result
          >,
          updatedAt: now,
        })
        .where(eq(issueThreadInteractions.id, interactionId));
      return true;
    });
    if (!changed) return;
    await logActivity(db, {
      companyId: linked.companyId,
      actorType: "system",
      actorId: "tool-gateway",
      action: "issue.thread_interaction_updated",
      entityType: "issue",
      entityId: linked.issueId!,
      details: {
        interactionId: linked.interactionId,
        actionRequestId: input.actionRequestId,
        executionStatus: input.status,
      },
    });
    if (["executed", "failed", "expired", "cancelled"].includes(input.status))
      await options
        .onToolActionSettled?.(input.actionRequestId)
        .catch((error) =>
          logger.warn(
            { err: error, actionRequestId: input.actionRequestId },
            "Tool review continuation will be retried",
          ),
        );
  }

  async function approvalRequiredInstructions(
    issueId: string,
  ): Promise<string> {
    const [issue] = await db
      .select({ identifier: issues.identifier })
      .from(issues)
      .where(eq(issues.id, issueId))
      .limit(1);
    const task = issue?.identifier ?? issueId;
    return `A human approval card was posted on task ${task}. Do not retry this call now. If you have additional independent actions ready to propose that also require approval, call them now in this same turn so all approval cards are queued together for the user to review in one batch (with zero agent turns in between). Once all independent actions are queued, wrap up other work and end your run once noting you are waiting on tool approval (status in_review). You will be woken once when all pending approvals are decided; approved actions run automatically and your wake includes all outcomes.`;
  }

  async function throwApprovalRequired(input: {
    invocationId: string;
    actionRequestId: string;
    interactionId?: string | null;
    issueId: string;
    toolName: string;
    argumentsHash: string;
  }): Promise<never> {
    throw new ToolGatewayHttpError(
      409,
      "Tool action requires approval",
      "approval_required",
      {
        invocationId: input.invocationId,
        actionRequestId: input.actionRequestId,
        interactionId: input.interactionId ?? null,
        issueId: input.issueId,
        tool: input.toolName,
        argumentsHash: input.argumentsHash,
        instructions: await approvalRequiredInstructions(input.issueId),
      },
    );
  }

  const { requestApprovalForRecordedToolCall } = createToolGatewayApprovalRequest({ connectedRemoteApprovalSnapshot, db, interactions, options, throwApprovalRequired, writeAudit, writeToolCallEvent });

  function policyInputForTool(input: {
    session: ToolGatewaySession;
    tool: ToolGatewayDescriptor;
    parameters?: unknown;
    idempotencyKey?: string | null;
    consumeRateLimit?: boolean;
  }): ToolAccessDecisionInput {
    return policyInputForAgentTool({
      companyId: input.session.companyId,
      agentId: input.session.agentId,
      actorType: input.session.actorType,
      actorId: input.session.actorId ?? input.session.gatewayTokenId ?? null,
      tool: input.tool,
      parameters: input.parameters,
      idempotencyKey: input.idempotencyKey,
      consumeRateLimit: input.consumeRateLimit,
      heartbeatRunId: input.session.runId,
      originatingAgentId: input.session.originatingAgentId,
      gatewayTokenId: input.session.gatewayTokenId,
      issueId: input.session.issueId,
      projectId: input.session.projectId,
      gatewayId: input.session.gatewayId ?? null,
      sessionOpenedByUserId: input.session.createdByUserId ?? null,
    });
  }

  function policyInputForAgentTool(input: {
    companyId: string;
    agentId: string | null;
    actorType?: "agent" | "user" | "system" | "plugin";
    actorId?: string | null;
    tool: ToolGatewayDescriptor;
    parameters?: unknown;
    idempotencyKey?: string | null;
    consumeRateLimit?: boolean;
    heartbeatRunId?: string | null;
    originatingAgentId?: string | null;
    gatewayTokenId?: string | null;
    issueId?: string | null;
    projectId?: string | null;
    gatewayId?: string | null;
    sessionOpenedByUserId?: string | null;
  }): ToolAccessDecisionInput {
    const actorType = input.actorType ?? (input.agentId ? "agent" : "system");
    const actorId =
      input.actorId ?? input.agentId ?? input.gatewayId ?? input.companyId;
    return {
      companyId: input.companyId,
      actor: {
        actorType,
        actorId,
        agentId: input.agentId,
      },
      runContext: {
        heartbeatRunId: input.heartbeatRunId ?? null,
        originatingAgentId: input.originatingAgentId ?? null,
        issueId: input.issueId ?? null,
        projectId: input.projectId ?? null,
        gatewayId: input.gatewayId ?? null,
        gatewayTokenId: input.gatewayTokenId ?? null,
        ...(input.sessionOpenedByUserId ? { sessionOpenedByUserId: input.sessionOpenedByUserId } : {}),
      },
      request: {
        toolName: input.tool.name,
        applicationId: input.tool.applicationId ?? null,
        applicationKey: input.tool.applicationKey ?? null,
        connectionId: input.tool.connectionId ?? null,
        catalogEntryId: input.tool.catalogEntryId ?? null,
        providerType: input.tool.providerType,
        upstreamToolName: input.tool.upstreamToolName ?? input.tool.name,
        riskLevel: input.tool.risk,
        arguments: input.parameters ?? {},
        idempotencyKey: input.idempotencyKey ?? null,
        sideEffecting: input.tool.risk !== "read",
      },
      consumeRateLimit: input.consumeRateLimit === true,
    };
  }

  /**
   * Decides access for each tool of one listing. All decisions of the listing
   * share one actor and run context, so they share one read cache: a listing
   * reads the agent, run, profiles and policies once, not once per tool.
   */
  async function decideToolsForListing<T extends ToolGatewayDescriptor>(
    tools: readonly T[],
    inputForTool: (tool: T) => ToolAccessDecisionInput,
    cache: ToolAccessDecisionCache = createToolAccessDecisionCache(),
    signal?: AbortSignal,
  ): Promise<Array<{ tool: T; decision: ToolAccessDecision }>> {
    if (tools.length > 0) {
      signal?.throwIfAborted();
      const firstInput = inputForTool(tools[0]!);
      const connectionIds: string[] = [];
      const applicationIds: string[] = [];
      for (const tool of tools) {
        if (tool.connectionId) connectionIds.push(tool.connectionId);
        if (tool.applicationId) applicationIds.push(tool.applicationId);
      }
      if (connectionIds.length > 0 || applicationIds.length > 0) {
        await basePolicyService.prefetchForListing(
          {
            companyId: firstInput.companyId,
            actorType: firstInput.actor.actorType,
            agentId: firstInput.actor.agentId ?? (firstInput.actor.actorType === "agent" ? firstInput.actor.actorId : null),
            connectionIds,
            applicationIds,
          },
          cache,
        );
      }
    }
    return mapWithConcurrency(tools, LISTING_DECISION_CONCURRENCY, async (tool) => ({
      tool,
      decision: await policyService.decide(inputForTool(tool), { cache }),
    }), signal);
  }

  function policyErrorStatus(decision: ToolAccessDecision) {
    if (decision.decision === "rate_limited") return 429;
    return 403;
  }

  function findStaticTool(toolName: string): ToolGatewayDescriptor {
    const tool = allTools().find((candidate) => candidate.name === toolName);
    if (!tool) {
      throw new ToolGatewayHttpError(
        404,
        `Tool "${toolName}" not found`,
        "tool_not_found",
        { tool: toolName },
      );
    }
    return tool;
  }

  async function findToolForSession(
    session: ToolGatewaySession,
    toolName: string,
    verifiedTool?: ToolGatewayDescriptor,
  ): Promise<ToolGatewayDescriptor> {
    const exact = exactConnectedToolScope(toolName);
    let connectedTools = verifiedTool ? [verifiedTool] : (await connectedMcpToolsForCompany(session.companyId, undefined, exact)).filter(isModelVisibleTool);
    if (exact && connectedTools.filter((candidate) => candidate.name === toolName).length > 1) {
      // Preserve the existing lookup order for duplicate canonical aliases.
      connectedTools = (await connectedMcpToolsForCompany(session.companyId)).filter(isModelVisibleTool);
    }
    const hasOnDemandTargets = !exact && connectedTools.some(isOnDemandRemoteTool);
    const virtualTools = hasOnDemandTargets ? VIRTUAL_TOOLS : [];
    const sessionVisible = (candidate: ToolGatewayDescriptor) =>
      session.agentId ||
      (candidate.providerType !== "paperclip_self" &&
        candidate.providerType !== "paperclip_plugin");
    // The first match wins, so chat-bot and Speko tools (each a read) are
    // listed only when no earlier tool already has this name.
    const tool = verifiedTool ?? [...await toolsForAgent(session.companyId, session.agentId), ...connectedTools, ...virtualTools]
      .filter(sessionVisible)
      .find((candidate) => candidate.name === toolName)
      ?? [...await githubBotToolsForSession(db, session), ...await slackToolsForSession(db, session), ...await microsoftTeamsToolsForSession(db, session), ...await spekoToolsForSession(db, session)]
        .filter(sessionVisible)
        .find((candidate) => candidate.name === toolName);
    if (!tool) {
      throw new ToolGatewayHttpError(
        404,
        `Tool "${toolName}" not found`,
        "tool_not_found",
        { tool: toolName },
      );
    }
    const guestBotConnection = await githubGuestBotConnectionForSession(db, session);
    if (guestBotConnection && tool.connectionId && (tool.connectionId !== guestBotConnection || tool.providerType !== "paperclip_github_chat"))
      throw new ToolGatewayHttpError(403, "Sponsored GitHub runs can only use their bot's governed connection; sponsorship does not grant personal credentials", "guest_connection_denied");
    if (session.identityContextId && session.agentId && tool.connectionId) {
      const [connection] = await db
        .select()
        .from(toolConnections)
        .where(
          and(
            eq(toolConnections.id, tool.connectionId),
            eq(toolConnections.companyId, session.companyId),
          ),
        );
      if (
        connection?.config.sourceTemplateKey === "github" ||
        connection?.transportConfig?.sourceTemplateKey === "github"
      ) {
        let selected = await resolveManagedGitHubIdentitySelection(
          db,
          session.companyId,
          {
            agentId: session.agentId,
            responsibleUserId: session.createdByUserId ?? session.responsibleUserId,
            allowStandingDelegation: false,
          },
        );
        if (!selected.grant)
          throw new ToolGatewayHttpError(
            409,
            selected.error ?? "No GitHub identity connected",
            "github_identity_unavailable",
          );
        const original = selected.grant;
        // Acquire before policy evaluation or dispatch. An alternate connection
        // gets its own catalog descriptor and policy checks; never replay a call.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const grant = selected.grant!;
          const matchesTarget = (candidate: ToolGatewayDescriptor) =>
            candidate.connectionId === grant.connectionId &&
            candidate.upstreamToolName === tool.upstreamToolName &&
            candidate.providerType === tool.providerType &&
            isModelVisibleTool(candidate);
          const target = connectedTools.find(matchesTarget) ?? (exact
            ? (await connectedMcpToolsForConnection(session.companyId, grant.connectionId, tool.upstreamToolName)).find(matchesTarget)
            : undefined);
          if (!target)
            throw new ToolGatewayHttpError(
              404,
              "This GitHub tool is unavailable for the responsible person",
              "github_tool_unavailable",
            );
          const [selectedConnection] = await db
            .select()
            .from(toolConnections)
            .where(
              and(
                eq(toolConnections.id, grant.connectionId),
                eq(toolConnections.companyId, session.companyId),
              ),
            );
          if (!selectedConnection)
            throw new ToolGatewayHttpError(
              409,
              "GitHub connection is unavailable",
              "github_identity_unavailable",
            );
          if (attempt === 0)
            await resolveConnectionGrant(session, selectedConnection);
          try {
            const headers = await resolveCredentialHeaders(
              session,
              selectedConnection,
              grant,
            );
            githubOperationCredentials.set(session, { grant, headers });
            return target;
          } catch (error) {
            if (attempt !== 0) throw error;
            const alternate = await resolveManagedGitHubIdentitySelection(
              db,
              session.companyId,
              {
                agentId: session.agentId,
                responsibleUserId: session.createdByUserId ?? session.responsibleUserId,
                allowStandingDelegation: false,
                excludeGrantId: original.id,
              },
            );
            const accountId = original.providerTenant?.github?.userId;
            if (
              !accountId ||
              !alternate.grant ||
              alternate.grant.providerTenant?.github?.userId !== accountId ||
              alternate.grant.subjectUserId !== original.subjectUserId ||
              alternate.grant.subjectAgentId !== original.subjectAgentId
            )
              throw error;
            selected = alternate;
          }
        }
        throw new ToolGatewayHttpError(
          409,
          "GitHub credentials are unavailable",
          "github_identity_unavailable",
        );
      }
    }
    return tool;
  }

  function virtualRunToolInput(parameters: unknown): {
    targetToolName: string;
    targetParameters: unknown;
  } {
    const params = asRecord(parameters) ?? {};
    const targetToolName =
      typeof params.tool === "string" ? params.tool.trim() : "";
    if (!targetToolName) {
      throw new ToolGatewayHttpError(
        400,
        "run_tool requires a target tool name",
        "invalid_parameters",
      );
    }
    return {
      targetToolName,
      targetParameters: params.arguments ?? {},
    };
  }

  async function searchableOnDemandTools(
    session: ToolGatewaySession,
  ): Promise<ToolGatewayDescriptor[]> {
    const tools = (await connectionToolsForContext(session)).filter(
      isOnDemandRemoteTool,
    );
    const decisions = await withScopedDecisionCache(matchingToolDiscoveryScope(db, session), (decisionCache) =>
      decideToolsForListing(
        tools,
        (tool) => policyInputForTool({ session, tool }),
        decisionCache,
      ),
    );
    return decisions
      .filter(
        ({ decision }) =>
          decision.allowed || decision.decision === "require_approval",
      )
      .map(({ tool }) => tool);
  }

  async function executeVirtualSearchTools(
    session: ToolGatewaySession,
    parameters: unknown,
  ) {
    const params = asRecord(parameters) ?? {};
    const query =
      typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
    const limit = Math.max(1, Math.min(50, Number(params.limit ?? 10) || 10));
    const tools = (await searchableOnDemandTools(session))
      .filter((tool) => {
        if (!query) return true;
        return [
          tool.name,
          tool.displayName,
          tool.description,
          tool.applicationKey,
          tool.upstreamToolName,
        ]
          .filter((value): value is string => typeof value === "string")
          .some((value) => value.toLowerCase().includes(query));
      })
      .slice(0, limit)
      .map((tool) => ({
        name: tool.name,
        displayName: tool.displayName ?? tool.name,
        description: tool.description ?? null,
        parametersSchema: tool.parametersSchema,
        applicationId: tool.applicationId ?? null,
        connectionId: tool.connectionId ?? null,
        catalogEntryId: tool.catalogEntryId ?? null,
        upstreamToolName: tool.upstreamToolName ?? tool.name,
        risk: tool.risk,
      }));

    return {
      content: JSON.stringify({ tools }),
      data: { tools },
    };
  }

  async function listToolsForContext(
    session: ToolGatewaySession,
    signal?: AbortSignal,
    candidateToolNames?: ReadonlySet<string>,
    candidateConnectionIds?: ReadonlySet<string>,
  ): Promise<ToolGatewayDescriptor[]> {
    if (candidateToolNames && candidateToolNames.size > 0 && candidateConnectionIds && candidateConnectionIds.size > 0) {
      const narrowed = await measureRunPhase("connectors.discovery.candidates", () =>
        candidateConnectionToolsForContext(session, candidateToolNames, candidateConnectionIds));
      if (narrowed) {
        // Only the candidates' own connections are read, so this is not a whole
        // listing and does not wait behind them in the discovery scheduler.
        return buildToolsForContext(session, signal, candidateToolNames, narrowed);
      }
    }
    try {
      return await measureToolDiscovery(work => toolDiscoveryScheduler.run(work, signal), () => buildToolsForContext(session, signal, candidateToolNames));
    } catch (error) {
      if (error instanceof ToolDiscoveryBusyError) {
        throw new ToolGatewayHttpError(503, error.message, "tool_discovery_busy");
      }
      throw error;
    }
  }

  /**
   * Connection descriptors for an exact-name candidate listing (a pinned
   * assigned-tool search), read only from the connections the caller names as
   * the candidates' own. The connection ids are an untrusted narrowing hint:
   * reads stay company scoped and every tool is still policy checked, and this
   * returns null, so the caller performs the whole listing, unless the narrowed
   * read contains every candidate. Narrowing therefore never hides a tool.
   */
  async function candidateConnectionToolsForContext(
    session: ToolGatewaySession,
    candidateToolNames: ReadonlySet<string>,
    candidateConnectionIds: ReadonlySet<string>,
  ): Promise<ToolGatewayDescriptor[] | null> {
    const connectionIds = new Set([...candidateConnectionIds].filter((id) => uuidPattern.test(id)));
    if (connectionIds.size === 0) return null;
    const tools = await connectionToolsForContext(session, connectionIds);
    const names = new Set(tools.map((tool) => tool.name));
    for (const name of candidateToolNames) {
      if (!names.has(name)) return null;
    }
    return tools;
  }

  /** Shared connection descriptors and task restrictions; no provider calls. */
  type BatchGrantResolutionContext = {
    pluginCatalog: Awaited<ReturnType<typeof pluginAppCatalogFor>>;
    run: { responsibleUserId: string | null; invocationSource: string | null } | null;
    actingUserId: string | null;
    activeMembership: boolean | null;
    grantsByConnectionId: Map<string, Array<typeof connectionGrants.$inferSelect>>;
    orgGrantMembersByGrantId: Map<string, Array<{ subjectType: string; subjectId: string }>>;
    delegatedGrantsByConnectionId?: Map<string, Array<typeof connectionGrants.$inferSelect>>;
    managedGitHubSelection?: Promise<Awaited<ReturnType<typeof resolveManagedGitHubIdentitySelection>>>;
    activeMemberRolesByUserId: Map<string, string | null>;
    agentTeamIds?: string[];
    userTeamIds?: string[];
  };

  type VerifiedRunToolBinding = {
    mode: string;
    run: { responsibleUserId: string | null; invocationSource: string | null };
    verifiedRows: {
      agent: { companyId: string; agentId: string; permissions?: unknown };
      run: {
        id: string;
        companyId: string;
        agentId: string;
        issueId: string | null;
        projectId: string | null;
        routineId: string | null;
        executionPolicy?: unknown;
      };
      issue?: { id: string; companyId: string; projectId: string | null; executionPolicy?: unknown };
      project?: { id: string; companyId: string; executionWorkspacePolicy?: unknown };
    };
  };

  type PreloadedPolicyCatalog = {
    connections: Array<{
      id: string;
      companyId: string;
      applicationId: string | null;
      enabled: boolean;
      status: string;
      transport: string;
      agentAccessConfigured: boolean;
    }>;
    applications: Array<{
      id: string;
      companyId: string;
      applicationKey: string | null;
      status: string;
      type: string;
    }>;
    catalogEntries: Array<{
      id: string;
      companyId: string;
      connectionId: string | null;
      applicationId: string | null;
      riskLevel: typeof toolCatalogEntries.$inferSelect["riskLevel"];
      toolName: string | null;
      status: string;
      versionHash: string | null;
      schemaHash: string | null;
    }>;
  };

  const { connectionToolsForContext } = createToolGatewayConnectionTools({ allTools, connectedMcpCatalogForCompany, db, resolveConnectionGrant });

  async function verifyRunToolBinding(session: ToolGatewaySession, binding: RunToolBinding): Promise<VerifiedRunToolBinding> {
    if (session.gatewayId || session.createdByUserId || session.companyId !== binding.companyId ||
        session.agentId !== binding.agentId || session.runId !== binding.runId || session.issueId !== binding.issueId) {
      throw new ToolGatewayHttpError(403, "Invalid tool session for this run", "run_tool_scope_mismatch");
    }
    const [runResult, agentResult] = await Promise.allSettled([
      db.select({
        issueId: boundRunIssueIdSql(),
        responsibleUserId: heartbeatRuns.responsibleUserId,
        invocationSource: heartbeatRuns.invocationSource,
        snapshotProjectId: runContextSnapshotString("projectId"),
        routineId: runContextSnapshotString("routineId"),
        runExecutionPolicy: sql<unknown>`${heartbeatRuns.contextSnapshot} -> 'executionPolicy'`,
        workMode: issues.workMode,
        projectId: issues.projectId,
        issueExecutionPolicy: issues.executionPolicy,
      }).from(heartbeatRuns).leftJoin(issues, and(
        eq(issues.companyId, heartbeatRuns.companyId), eq(issues.id, textAsUuid(boundRunIssueIdSql())),
      )).where(and(
        eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.agentId, binding.agentId),
      )),
      assertAgentInCompany(binding.companyId, binding.agentId, binding.runId),
    ]);
    if (runResult.status === "rejected") throw runResult.reason;
    const [run] = runResult.value;
    if (!run || run.issueId !== session.issueId || (run.issueId && (!run.workMode || run.projectId !== session.projectId))) {
      throw new ToolGatewayHttpError(403, "Run task changed", "run_tool_scope_mismatch");
    }
    if (!session.identityContextId) session.responsibleUserId = run.responsibleUserId;
    if (agentResult.status === "rejected") throw agentResult.reason;
    const verifiedRows: VerifiedRunToolBinding["verifiedRows"] = {
      agent: { companyId: binding.companyId, agentId: binding.agentId, permissions: agentResult.value.permissions },
      run: {
        id: binding.runId,
        companyId: binding.companyId,
        agentId: binding.agentId,
        issueId: run.issueId,
        projectId: stringValue(run.snapshotProjectId),
        routineId: stringValue(run.routineId),
        executionPolicy: run.runExecutionPolicy ?? null,
      },
      ...(binding.issueId ? {
        issue: { id: binding.issueId, companyId: binding.companyId, projectId: run.projectId ?? null, executionPolicy: run.issueExecutionPolicy ?? null },
      } : {}),
    };
    return {
      mode: run.workMode ?? "standard",
      run: {
        responsibleUserId: run.responsibleUserId ?? null,
        invocationSource: run.invocationSource ?? null,
      },
      verifiedRows,
    };
  }

  function readRunCandidateRows(binding: RunToolBinding, catalogEntryIds: readonly string[]) {
    return db.select({
      id: toolCatalogEntries.id, connectionId: toolCatalogEntries.connectionId, toolName: toolCatalogEntries.toolName,
      versionHash: toolCatalogEntries.versionHash, schemaHash: toolCatalogEntries.schemaHash, transport: toolConnections.transport,
    }).from(toolCatalogEntries)
      .innerJoin(toolConnections, and(
        eq(toolConnections.companyId, toolCatalogEntries.companyId),
        eq(toolConnections.id, toolCatalogEntries.connectionId),
      )).where(and(
        eq(toolCatalogEntries.companyId, binding.companyId), inArray(toolCatalogEntries.id, [...catalogEntryIds]),
        eq(toolCatalogEntries.entryKind, "tool"), eq(toolCatalogEntries.status, "active"), isNull(toolCatalogEntries.quarantinedAt),
        eq(toolConnections.status, "active"), eq(toolConnections.enabled, true), runInstallFilter(binding),
      ));
  }

  async function resolveRunCandidates(
    session: ToolGatewaySession, binding: RunToolBinding, catalogEntryIds: readonly string[],
    purpose: "discovery" | "invocation", signal?: AbortSignal, verifiedBinding?: VerifiedRunToolBinding,
    preloadedCandidateRows?: Awaited<ReturnType<typeof readRunCandidateRows>>,
  ) {
    signal?.throwIfAborted();
    const candidatesValid = catalogEntryIds.length <= 256 && !catalogEntryIds.some(id => !uuidPattern.test(id));
    const sessionMatchesBinding =
      !session.gatewayId && !session.createdByUserId &&
      session.companyId === binding.companyId && session.agentId === binding.agentId &&
      session.runId === binding.runId && session.issueId === binding.issueId;
    const readCandidateRows = () => readRunCandidateRows(binding, catalogEntryIds);
    let verified: VerifiedRunToolBinding;
    let rows: Awaited<ReturnType<typeof readCandidateRows>>;
    if (!verifiedBinding && sessionMatchesBinding && candidatesValid && catalogEntryIds.length > 0) {
      const [verifiedResult, rowsResult] = await Promise.allSettled([
        verifyRunToolBinding(session, binding),
        readCandidateRows(),
      ]);
      if (verifiedResult.status === "rejected") throw verifiedResult.reason;
      verified = verifiedResult.value;
      if (verified.mode === "skill_test") return [];
      if (rowsResult.status === "rejected") throw rowsResult.reason;
      rows = rowsResult.value;
    } else {
      verified = verifiedBinding ?? await verifyRunToolBinding(session, binding);
      if (!candidatesValid) {
        throw new ToolGatewayHttpError(400, "Invalid tool candidate batch", "run_tool_candidates_invalid");
      }
      if (verified.mode === "skill_test" || !catalogEntryIds.length) return [];
      rows = preloadedCandidateRows ?? await readCandidateRows();
    }
    const mode = verified.mode;
    if (!rows.length) return [];
    const channels = rows.filter(row => row.transport === "chat_sdk" || row.transport === "voice");
    const channelIds = new Set(channels.map(row => row.connectionId));
    const chatChannelIds = new Set(
      channels.filter(row => row.transport === "chat_sdk").map(row => row.connectionId),
    );
    const voiceChannelIds = new Set(
      channels.filter(row => row.transport === "voice").map(row => row.connectionId),
    );
    const ordinary = rows.filter(row => !channelIds.has(row.connectionId));
    const policyCatalog: PreloadedPolicyCatalog = { connections: [], applications: [], catalogEntries: [] };
    const prewarmedDecisionCache = purpose === "discovery" ? createToolAccessDecisionCache() : undefined;
    const allRowConnectionIds = prewarmedDecisionCache ? [...new Set(rows.map(row => row.connectionId))] : [];
    const candidates = await measureToolDiscovery(work => toolDiscoveryScheduler.run(work, signal), async () => {
      const guestBotPromise = (ordinary.length || channelIds.size)
        ? measureRunPhase("connectors.discovery.github", () => githubGuestBotConnectionForSession(db, session))
        : Promise.resolve(null);
      const [tools, github, slack, microsoftTeams, voice, guestBot] = await Promise.all([
        ordinary.length
          ? connectionToolsForContext(session, undefined, undefined, ordinary, guestBotPromise, verified.run, policyCatalog)
          : Array<ToolGatewayDescriptor>(),
        chatChannelIds.size ? githubBotToolsForSession(db, session, chatChannelIds, catalogEntryIds) : Array<ToolGatewayDescriptor>(),
        chatChannelIds.size ? slackToolsForSession(db, session, chatChannelIds, catalogEntryIds) : Array<ToolGatewayDescriptor>(),
        chatChannelIds.size ? microsoftTeamsToolsForSession(db, session, chatChannelIds, catalogEntryIds) : Array<ToolGatewayDescriptor>(),
        voiceChannelIds.size ? spekoToolsForSession(db, session, voiceChannelIds, catalogEntryIds) : Array<ToolGatewayDescriptor>(),
        guestBotPromise,
        ...(prewarmedDecisionCache ? [
          basePolicyService.prefetchEvaluationContext(
            {
              companyId: binding.companyId,
              agentId: binding.agentId,
              projectId: session.projectId ?? null,
              routineId: verified.verifiedRows.run.routineId ?? null,
              issueId: binding.issueId ?? null,
              gatewayId: session.gatewayId ?? null,
              boundaryConnectionIds: allRowConnectionIds,
              channelConnectionIds: [...channelIds],
            },
            prewarmedDecisionCache,
          ),
        ] : []),
      ]);
      const channelEntries = new Map(channels.map(row => [row.id, row]));
      for (const tool of [...github, ...slack, ...microsoftTeams, ...voice]) {
        const entry = tool.catalogEntryId && channelEntries.get(tool.catalogEntryId);
        if (!entry || entry.connectionId !== tool.connectionId || !isModelVisibleTool(tool)) continue;
        if (guestBot && (guestBot !== tool.connectionId || tool.providerType !== "paperclip_github_chat")) continue;
        tools.push({ ...tool, versionHash: entry.versionHash, schemaHash: entry.schemaHash });
      }
      return tools;
    });
    const visible = candidates.filter(tool => mode === "standard" || tool.risk === "read");
    if (purpose === "invocation") return visible;
    return buildToolsForContext(
      session,
      signal,
      new Set(visible.map(t => t.name)),
      visible,
      true,
      true,
      {
        ...verified.verifiedRows,
        ...(policyCatalog.connections.length ? { connections: policyCatalog.connections } : {}),
        ...(policyCatalog.applications.length ? { applications: policyCatalog.applications } : {}),
        ...(policyCatalog.catalogEntries.length ? {
          catalogEntries: { companyId: binding.companyId, entries: policyCatalog.catalogEntries },
        } : {}),
      },
      prewarmedDecisionCache,
    );
  }

  function referenceCodec(session: ToolGatewaySession) {
    return discoveryCodec(options.toolActionSigningSecret?.trim() || resolveToolActionSigningSecret(), session, "operation");
  }

  async function verifyRunTool(
    session: ToolGatewaySession, target: RunToolBinding & { ref: string }, signal?: AbortSignal, call?: { parameters?: unknown },
  ) {
    const verified = await verifyRunToolBinding(session, target);
    const reference = readRunToolReference(referenceCodec(session), target.ref);
    if (!reference) throw new ToolGatewayHttpError(400, "Search again for this action", "run_tool_reference_invalid");
    const [tool] = await resolveRunCandidates(session, target, [reference.catalogEntryId], call ? "invocation" : "discovery", signal, verified);
    if (!tool) throw new RunToolUnavailable(reference.catalogEntryId, "candidate_unavailable");
    if (operationDigest(tool) !== reference.digest) {
      if (call) {
        const parameters = await governedToolArguments(session, tool, call.parameters ?? {});
        const decision = await policyService.decide(policyInputForTool({ session, tool, parameters, consumeRateLimit: false }));
        if (!decision.allowed && decision.decision !== "require_approval") {
          throw new RunToolUnavailable(reference.catalogEntryId, "policy_denied_after_change");
        }
      }
      throw new ToolGatewayHttpError(409, "Action changed. Search again before calling it.", "tool_definition_changed");
    }
    return { tool, digest: reference.digest, referencedCatalogEntryId: reference.catalogEntryId };
  }

  async function buildToolsForContext(
    session: ToolGatewaySession,
    signal?: AbortSignal,
    candidateToolNames?: ReadonlySet<string>,
    preloadedConnectionTools?: ToolGatewayDescriptor[],
    connectionsOnly = false,
    agentVerified = false,
    seedRows?: Parameters<typeof seedToolAccessDecisionCache>[1],
    prewarmedDecisionCache?: ToolAccessDecisionCache,
  ): Promise<ToolGatewayDescriptor[]> {
    signal?.throwIfAborted();
    const [verifiedAgent, connectionTools, agentTools] = await Promise.all([
      session.agentId && !agentVerified
        ? measureRunPhase("connectors.discovery.agent", () => assertAgentInCompany(session.companyId, session.agentId!, session.runId))
        : Promise.resolve(null),
      preloadedConnectionTools ?? connectionToolsForContext(session),
      connectionsOnly ? [] : toolsForAgent(session.companyId, session.agentId, session.runId),
    ]);
    const virtualTools = VIRTUAL_TOOLS.filter((tool) => !candidateToolNames || candidateToolNames.has(tool.name));
    // Target policy can only add virtual tools, so skip it when none can appear in the listing.
    const onDemandTargets = virtualTools.length > 0 ? connectionTools.filter(isOnDemandRemoteTool) : [];
    const tools = [
      ...agentTools,
      ...connectionTools.filter((tool) => connectionsOnly || !isOnDemandRemoteTool(tool)),
    ].filter((tool) =>
      (!candidateToolNames || candidateToolNames.has(tool.name)) &&
      (session.agentId || (tool.providerType !== "paperclip_self" && tool.providerType !== "paperclip_plugin")),
    );
    const evaluateTools = async (decisionCache: ToolAccessDecisionCache) => {
      // Live candidates must use the current run context, even if authentication is still cached.
      const verified = connectionsOnly ? undefined : sessionAttribution.verifiedRows(session);
      if (verified || seedRows || verifiedAgent) {
        seedToolAccessDecisionCache(decisionCache, {
          ...verified,
          ...seedRows,
          // assertAgentInCompany above verified this agent and read its permissions.
          ...(session.agentId && verifiedAgent
            ? { agent: { companyId: session.companyId, agentId: session.agentId, permissions: verifiedAgent.permissions } }
            : {}),
        });
      }
      const decisions = await measureRunPhase("connectors.discovery.policy", () => decideToolsForListing(
        tools,
        (tool) => policyInputForTool({ session, tool }),
        decisionCache,
        signal,
      ));
      const visibleTools = decisions
        .filter(
          ({ decision }) =>
            decision.allowed || decision.decision === "require_approval",
        )
        .map(({ tool, decision }) =>
          decision.decision === "require_approval"
            ? {
                ...tool,
                ...(connectionsOnly && { operationDescription: tool.description }),
                description: [
                  tool.description?.trim(),
                  TOOL_APPROVAL_DESCRIPTION_SUFFIX,
                ]
                  .filter(Boolean)
                  .join(" "),
              }
            : tool,
        );
      if (onDemandTargets.length > 0) {
        const targetDecisions = await measureRunPhase("connectors.discovery.on_demand_policy", () => decideToolsForListing(
          onDemandTargets,
          (tool) => policyInputForTool({ session, tool }),
          decisionCache,
          signal,
        ));
        if (
          targetDecisions.some(
            ({ decision }) =>
              decision.allowed || decision.decision === "require_approval",
          )
        ) {
          visibleTools.push(...virtualTools);
        }
      }
      return deduplicateToolDescriptors(visibleTools);
    };
    if (prewarmedDecisionCache) {
      return evaluateTools(prewarmedDecisionCache);
    }
    return withScopedDecisionCache(connectionsOnly ? null : matchingToolDiscoveryScope(db, session), evaluateTools);
  }

  const { executeBuiltinTool } = createToolGatewayBuiltinExecutor({ db, options, runtimeSupervisor });

  function remoteEndpoint(config: Record<string, unknown>): string {
    const value = config.url ?? config.endpoint ?? config.remoteUrl;
    const parsed = parseRemoteHttpEndpoint(
      value,
      (message, code) => new ToolGatewayHttpError(422, message, code),
    );
    return parsed.toString();
  }

  async function resolvedRemoteEndpoint(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    grant: typeof connectionGrants.$inferSelect,
  ): Promise<string> {
    const publicEndpoint = remoteEndpoint(connection.config ?? {});
    const ref = (connection.credentialRefs ?? []).find(
      (candidate) => candidate.placement === "url",
    );
    if (!ref) return publicEndpoint;
    const grantRef = grantRefForCredential(grant, ref);
    if (!grantRef) {
      throw new ToolGatewayHttpError(
        422,
        "A configured credential secret could not be resolved.",
        "mcp_remote_missing_secret",
        {
          connectionId: connection.id,
          credential: REMOTE_URL_SECRET_CONFIG_PATH,
        },
      );
    }
    const value = await resolveGrantSecretValue(
      session,
      connection,
      grant,
      grantRef,
    );
    if (!remoteUrlCredentialMatchesPublicUrl(publicEndpoint, value)) {
      throw new ToolGatewayHttpError(
        422,
        "The stored MCP URL credential no longer matches this connection.",
        "mcp_remote_url_credential_mismatch",
        { connectionId: connection.id },
      );
    }
    return parseRemoteHttpEndpoint(
      value,
      (message, code) => new ToolGatewayHttpError(422, message, code),
    ).toString();
  }

  function allowPrivateRemoteEndpoints() {
    return (
      options.deploymentMode !== "authenticated" ||
      options.deploymentExposure !== "public"
    );
  }

  /**
   * Guard options for every outbound call to an operator-supplied MCP endpoint.
   *
   * The private-network check no longer runs as a standalone pre-flight: it is
   * part of `guardedRemoteHttpFetch`, which keeps the approved address and dials
   * it directly. Splitting validation from dispatch is what created the
   * DNS-rebinding TOCTOU in PAP-17098.
   */
  function remoteHttpFetchOptions(): GuardedRemoteHttpFetchOptions {
    return {
      allowPrivateNetwork: allowPrivateRemoteEndpoints(),
      error: (message, code) => new ToolGatewayHttpError(422, message, code),
    };
  }

  function headerName(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(trimmed)) return null;
    return trimmed.toLowerCase();
  }

  function headerValue(value: unknown): string | null {
    if (typeof value !== "string") return null;
    if (/[\r\n]/.test(value)) return null;
    return value;
  }

  function stringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is string => typeof entry === "string");
  }

  function readHeaderPolicy(
    connection: typeof toolConnections.$inferSelect,
  ): HeaderPolicyConfig {
    const config = asRecord(connection.config) ?? {};
    const transportConfig = asRecord(connection.transportConfig) ?? {};
    const rawPolicy =
      asRecord(config.headerPolicy) ??
      asRecord(transportConfig.headerPolicy) ??
      {};
    const passthrough = asRecord(rawPolicy.passthrough) ?? {};
    const staticHeaders = rawPolicy.staticHeaders;
    const parsedStaticHeaders: Array<{ name: string; value: string }> = [];

    if (Array.isArray(staticHeaders)) {
      for (const entry of staticHeaders) {
        const record = asRecord(entry);
        const name = headerName(record?.name);
        const value = headerValue(record?.value);
        if (name && value !== null) parsedStaticHeaders.push({ name, value });
      }
    } else {
      const record = asRecord(staticHeaders);
      if (record) {
        for (const [rawName, rawValue] of Object.entries(record)) {
          const name = headerName(rawName);
          const value = headerValue(rawValue);
          if (name && value !== null) parsedStaticHeaders.push({ name, value });
        }
      }
    }

    const passthroughAllowlist = [
      ...stringArray(passthrough.allow),
      ...stringArray(passthrough.allowedHeaders),
      ...stringArray(rawPolicy.allowedPassthroughHeaders),
    ]
      .map(headerName)
      .filter((name): name is string => Boolean(name))
      .filter((name) => !isSensitivePassthroughHeader(name));

    const metadata = asRecord(rawPolicy.metadata) ?? {};
    const metadataHeaders = [
      ...stringArray(metadata.forward),
      ...stringArray(metadata.headers),
      ...stringArray(rawPolicy.forwardContextHeaders),
    ].filter(
      (value): value is HeaderPolicyConfig["metadataHeaders"][number] =>
        value === "company_id" ||
        value === "agent_id" ||
        value === "issue_id" ||
        value === "project_id" ||
        value === "run_id" ||
        value === "gateway_session_id" ||
        value === "correlation_id",
    );

    return {
      staticHeaders: parsedStaticHeaders,
      passthroughAllowlist: [...new Set(passthroughAllowlist)],
      metadataHeaders: [...new Set(metadataHeaders)],
    };
  }

  function readOnDemandToolsEnabled(
    connectionOrConfig:
      typeof toolConnections.$inferSelect | Record<string, unknown>,
  ): boolean {
    const config =
      "config" in connectionOrConfig
        ? (asRecord(connectionOrConfig.config) ?? {})
        : connectionOrConfig;
    const raw =
      asRecord(config.onDemandTools) ?? asRecord(config.loadToolsOnDemand);
    return (
      config.onDemandTools === true ||
      config.loadToolsOnDemand === true ||
      raw?.enabled === true
    );
  }

  function isOnDemandRemoteTool(tool: ToolGatewayDescriptor): boolean {
    const metadata = asRecord(tool.providerMetadata);
    return (
      tool.providerType === "mcp_remote_http" &&
      metadata?.onDemandTools === true
    );
  }

  function normalizeCallerHeaders(
    input: ExecuteGatewayToolInput["callerHeaders"],
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [rawName, rawValue] of Object.entries(input ?? {})) {
      const name = headerName(rawName);
      if (!name) continue;
      const value = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
      const normalizedValue = headerValue(value);
      if (normalizedValue !== null) headers[name] = normalizedValue;
    }
    return headers;
  }

  function metadataHeadersForSession(
    session: ToolGatewaySession,
    policy: HeaderPolicyConfig,
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    const values: Record<
      HeaderPolicyConfig["metadataHeaders"][number],
      string | null
    > = {
      company_id: session.companyId,
      agent_id: session.agentId,
      issue_id: session.issueId,
      project_id: session.projectId,
      run_id: session.runId,
      gateway_session_id: session.id,
      correlation_id: randomUUID(),
    };
    for (const key of policy.metadataHeaders) {
      const value = values[key];
      if (value) headers[`x-paperclip-${key.replace(/_/g, "-")}`] = value;
    }
    return headers;
  }

  function buildRemoteHeaders(input: {
    session: ToolGatewaySession;
    connection: typeof toolConnections.$inferSelect;
    credentialHeaders: Record<string, string>;
    callerHeaders?: ExecuteGatewayToolInput["callerHeaders"];
  }): { headers: Record<string, string>; summary: HeaderPolicySummary } {
    const policy = readHeaderPolicy(input.connection);
    const caller = normalizeCallerHeaders(input.callerHeaders);
    const credentialHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(input.credentialHeaders)) {
      const normalized = headerName(name);
      if (normalized) credentialHeaders[normalized] = value;
    }
    const reservedHeaders = new Set([
      "accept",
      "content-type",
      "content-length",
      "host",
      "connection",
    ]);
    const managedCredentialHeaders = new Set(Object.keys(credentialHeaders));
    const headers: Record<string, string> = {};
    const summary: HeaderPolicySummary = {
      staticHeaderNames: [],
      credentialHeaderNames: Object.keys(credentialHeaders).sort(),
      passthroughHeaderNames: [],
      droppedPassthroughHeaderNames: [],
      metadataHeaderNames: [],
      collisionRules: [],
    };

    for (const [name, value] of Object.entries(caller)) {
      if (reservedHeaders.has(name)) {
        summary.droppedPassthroughHeaderNames.push(name);
        summary.collisionRules.push({
          header: name,
          source: "caller",
          action: "dropped_reserved_header",
        });
        continue;
      }
      if (managedCredentialHeaders.has(name)) {
        summary.droppedPassthroughHeaderNames.push(name);
        summary.collisionRules.push({
          header: name,
          source: "caller",
          action: "kept_managed_credential",
        });
        continue;
      }
      if (isSensitivePassthroughHeader(name)) {
        summary.droppedPassthroughHeaderNames.push(name);
        summary.collisionRules.push({
          header: name,
          source: "caller",
          action: "dropped_sensitive_header",
        });
        continue;
      }
      if (!policy.passthroughAllowlist.includes(name)) {
        summary.droppedPassthroughHeaderNames.push(name);
        continue;
      }
      headers[name] = value;
      summary.passthroughHeaderNames.push(name);
    }

    for (const { name, value } of policy.staticHeaders) {
      if (reservedHeaders.has(name)) {
        summary.collisionRules.push({
          header: name,
          source: "static",
          action: "dropped_reserved_header",
        });
        continue;
      }
      if (managedCredentialHeaders.has(name)) {
        summary.collisionRules.push({
          header: name,
          source: "static",
          action: "kept_managed_credential",
        });
        continue;
      }
      if (headers[name] !== undefined) {
        summary.collisionRules.push({
          header: name,
          source: "static",
          action: "overrode_passthrough",
        });
      }
      headers[name] = value;
      summary.staticHeaderNames.push(name);
    }

    const metadataHeaders = metadataHeadersForSession(input.session, policy);
    for (const [name, value] of Object.entries(metadataHeaders)) {
      if (reservedHeaders.has(name)) continue;
      if (managedCredentialHeaders.has(name)) {
        summary.collisionRules.push({
          header: name,
          source: "metadata",
          action: "kept_managed_credential",
        });
        continue;
      }
      if (headers[name] !== undefined) {
        summary.collisionRules.push({
          header: name,
          source: "metadata",
          action: "overrode_previous_header",
        });
      }
      headers[name] = value;
      summary.metadataHeaderNames.push(name);
    }

    for (const [name, value] of Object.entries(credentialHeaders)) {
      if (headers[name] !== undefined) {
        summary.collisionRules.push({
          header: name,
          source: "credential",
          action: "overrode_previous_header",
        });
      }
      headers[name] = value;
    }

    summary.staticHeaderNames.sort();
    summary.passthroughHeaderNames.sort();
    summary.droppedPassthroughHeaderNames = [
      ...new Set(summary.droppedPassthroughHeaderNames),
    ].sort();
    summary.metadataHeaderNames.sort();
    return { headers, summary };
  }

  async function markRemoteConnectionHealth(
    connection: typeof toolConnections.$inferSelect,
    status: "ok" | "error" | "missing_secret" | "degraded",
    message: string | null,
  ) {
    const now = new Date();
    // Every successful call reports the same healthy state. Rewriting it each
    // time locks the shared connection row (serializing concurrent calls) and
    // wakes the health/recovery delivery queues for a non-change. Skip only
    // when both the caller's snapshot and a fresh unlocked read show the same
    // recent healthy state, so a sibling call's failure recorded while this
    // call ran is still overwritten by this later success.
    if (isUnchangedRecentHealthyState(connection, status, message, now)) {
      const [current] = await db
        .select({
          healthStatus: toolConnections.healthStatus,
          healthMessage: toolConnections.healthMessage,
          lastError: toolConnections.lastError,
          healthCheckedAt: toolConnections.healthCheckedAt,
        })
        .from(toolConnections)
        .where(eq(toolConnections.id, connection.id))
        .limit(1);
      if (current && isUnchangedRecentHealthyState(current, status, message, now)) return;
    }
    await writeToolConnectionHealthChange(db, connection, async tx => {
      const [current] = await tx
        .select({ healthStatus: toolConnections.healthStatus })
        .from(toolConnections)
        .where(eq(toolConnections.id, connection.id))
        .for("update")
        .limit(1);
      const healthStatusChanged = !current || current.healthStatus !== status;
      return tx
        .update(toolConnections)
        .set({
          ...(healthStatusChanged ? { healthStatus: status } : {}),
          healthMessage: message,
          healthCheckedAt: now,
          lastHealthAt: now,
          lastError: status === "ok" ? null : message,
          updatedAt: now,
        })
        .where(eq(toolConnections.id, connection.id));
    });
  }

  function grantRefForCredential(
    grant: typeof connectionGrants.$inferSelect,
    ref: McpConnectionCredentialRef,
  ): ToolCredentialSecretRef | undefined {
    return connectionGrantCredentialRef(grant, ref);
  }

  async function assertGatewayCredentialDestination(connection: typeof toolConnections.$inferSelect) {
    try {
      await assertCredentialDestination(db, connection);
    } catch (error) {
      if (error instanceof HttpError) throw new ToolGatewayHttpError(error.status, error.message,
        String(asRecord(error.details)?.code ?? "credential_destination_changed"), asRecord(error.details) ?? {});
      throw error;
    }
  }

  async function resolveGrantSecretValue(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    grant: typeof connectionGrants.$inferSelect,
    ref: ToolCredentialSecretRef,
    dbClient: Parameters<typeof secretService>[0] = db,
  ): Promise<string> {
    try {
      return (await resolveConnectionGrantSecret(dbClient, connection, grant, ref, {
        consumerType: "tool_connection", consumerId: connection.id,
        actorType: "system", actorId: session.originatingAgentId ?? session.agentId,
        responsibleUserId: grant.subjectUserId, issueId: session.issueId, heartbeatRunId: session.runId,
      })).value;
    } catch (error) {
      if (error instanceof HttpError) throw new ToolGatewayHttpError(error.status, error.message,
        String(asRecord(error.details)?.code ?? "mcp_remote_missing_secret"), asRecord(error.details) ?? {});
      throw error;
    }
  }

  async function maybeRefreshPaperclipCloudGrant(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    grant: typeof connectionGrants.$inferSelect,
    forceRefresh = false,
  ): Promise<typeof connectionGrants.$inferSelect> {
    const oauth = asRecord(asRecord(connection.config)?.oauth);
    if (!oauth || !isPaperclipCloudConnectorStrategy(oauth.strategy))
      return grant;
    const configuredProfile = oauth.connectorProfile;
    const connectorProfile:
      GoogleWorkspaceConnectorProfileId | GitHubConnectorProfileId =
      configuredProfile === undefined
        ? "gmail.draft"
        : typeof configuredProfile === "string" &&
            (isGoogleWorkspaceConnectorProfileId(configuredProfile) ||
              isGitHubConnectorProfileId(configuredProfile))
          ? configuredProfile
          : (() => {
              throw new ToolGatewayHttpError(
                422,
                "Managed authorization has an invalid connector profile",
                "connector_profile_invalid",
                {
                  connectionId: connection.id,
                  grantId: grant.id,
                },
              );
            })();
    const connectorSubject =
      typeof oauth.connectorSubjectAgentId === "string"
        ? `agent:${oauth.connectorSubjectAgentId}`
        : typeof oauth.connectorSubjectUserId === "string"
          ? oauth.connectorSubjectUserId
          : grant.kind === "agent" && grant.subjectAgentId
            ? `agent:${grant.subjectAgentId}`
            : grant.subjectUserId;
    const grantOauth = asRecord(asRecord(grant.providerTenant)?.oauth);
    const expiresAt =
      typeof grantOauth?.accessTokenExpiresAt === "string"
        ? Date.parse(grantOauth.accessTokenExpiresAt)
        : Number.NaN;
    const currentTime = options.now?.() ?? Date.now();
    // The preferred GitHub App policy yields a non-expiring ghu_ token and no
    // refresh token. Absence of an expiry is deliberate, not an invitation to
    // enter the rotation path.
    if (
      grantOauth?.accessTokenExpiresAt === null ||
      grantOauth?.accessTokenExpiresAt === undefined
    )
      return grant;
    const refreshedAt =
      typeof grantOauth.refreshedAt === "string"
        ? Date.parse(grantOauth.refreshedAt)
        : Number.NaN;
    const rotationDue =
      !Number.isFinite(refreshedAt) ||
      refreshedAt <= currentTime - 30 * 24 * 60 * 60_000;
    if (
      !forceRefresh &&
      Number.isFinite(expiresAt) &&
      expiresAt > currentTime + 60 * 60_000 &&
      !rotationDue
    )
      return grant;
    if (oauth.strategy === "paperclip_id_connector") {
      // Paperclip ID used different endpoints, signing metadata, envelope
      // purposes, and a different Google client. Its refresh token cannot be
      // exchanged through Paperclip Cloud. Let an unexpired access token finish
      // its useful life, then require an explicit managed-connector enrollment
      // and provider reconnect instead of sending it to the wrong client.
      await db
        .update(connectionGrants)
        .set({
          status: "needs_reauthorization",
          updatedAt: new Date(currentTime),
        })
        .where(eq(connectionGrants.id, grant.id));
      throw new ToolGatewayHttpError(
        409,
        "Legacy authorization must be reconnected through Paperclip Cloud",
        "connector_reauthorization_required",
        {
          connectionId: connection.id,
          grantId: grant.id,
        },
      );
    }
    const existingFlight = gmailRefreshFlights.get(grant.id);
    if (existingFlight) return existingFlight;
    const refresh = (async () => {
      const pinnedBrokerForGrant = (row: Pick<typeof connectionGrants.$inferSelect, "providerTenant">) => {
        const raw = row.providerTenant?.oauth?.brokerId;
        return typeof raw === "string" && raw.length > 0 ? raw : LEGACY_OAUTH_BROKER_ID;
      };
      const pinnedBrokerId = pinnedBrokerForGrant(grant);
      const cloudConnector = await currentCloudConnector(connection.companyId, pinnedBrokerId);
      if (!cloudConnector || !connectorSubject) {
        await db
          .update(connectionGrants)
          .set({
            status: "needs_reauthorization",
            updatedAt: new Date(currentTime),
          })
          .where(eq(connectionGrants.id, grant.id));
        throw new ToolGatewayHttpError(
          409,
          "Managed authorization must be reconnected",
          "connector_reauthorization_required",
          {
            connectionId: connection.id,
            grantId: grant.id,
          },
        );
      }
      if (cloudConnector.brokerId && cloudConnector.brokerId !== pinnedBrokerId) {
        throw new ToolGatewayHttpError(
          409,
          "OAuth credentials changed while refresh was in progress",
          "oauth_refresh_superseded",
          {
            connectionId: connection.id,
            grantId: grant.id,
            retryable: true,
          },
        );
      }
      const accessRef = grant.credentialSecretRefs.find(
        (ref) => ref.configPath === "oauth.access_token",
      );
      const refreshRef = grant.credentialSecretRefs.find(
        (ref) => ref.configPath === "oauth.refresh_token",
      );
      if (!accessRef || !refreshRef) {
        await db
          .update(connectionGrants)
          .set({
            status: "needs_reauthorization",
            updatedAt: new Date(currentTime),
          })
          .where(eq(connectionGrants.id, grant.id));
        throw new ToolGatewayHttpError(
          409,
          "Managed authorization must be reconnected",
          "connector_reauthorization_required",
          {
            connectionId: connection.id,
            grantId: grant.id,
          },
        );
      }
      const refreshToken = await db.transaction(async (tx) => {
        const [currentGrant] = await tx
          .select()
          .from(connectionGrants)
          .where(
            and(
              eq(connectionGrants.id, grant.id),
              eq(connectionGrants.companyId, grant.companyId),
              eq(connectionGrants.connectionId, grant.connectionId),
            ),
          )
          .limit(1)
          .for("share");
        const currentAccessRef = currentGrant?.credentialSecretRefs.find(
          (ref) => ref.configPath === "oauth.access_token",
        );
        const currentRefreshRef = currentGrant?.credentialSecretRefs.find(
          (ref) => ref.configPath === "oauth.refresh_token",
        );
        if (
          !currentGrant ||
          currentGrant.status !== "active" ||
          pinnedBrokerForGrant(currentGrant) !== pinnedBrokerId ||
          !currentAccessRef ||
          currentAccessRef.secretId !== accessRef.secretId ||
          !currentRefreshRef ||
          currentRefreshRef.secretId !== refreshRef.secretId
        ) {
          throw new ToolGatewayHttpError(
            409,
            "OAuth credentials changed while refresh was in progress",
            "oauth_refresh_superseded",
            {
              connectionId: connection.id,
              grantId: grant.id,
              retryable: true,
            },
          );
        }
        return resolveGrantSecretValue(
          session,
          connection,
          currentGrant,
          currentRefreshRef,
          tx,
        );
      });
      try {
        const credentials = await cloudConnector.refresh({
          subject: connectorSubject,
          companyId: connection.companyId,
          profile: connectorProfile,
          refreshToken,
        });
        const updated = await withAccountHomeSecretMutationLock(undefined, connection.companyId, () =>
          db.transaction(async (tx) => {
          const [currentGrant] = await tx
            .select()
            .from(connectionGrants)
            .where(
              and(
                eq(connectionGrants.id, grant.id),
                eq(connectionGrants.companyId, grant.companyId),
                eq(connectionGrants.connectionId, grant.connectionId),
                eq(connectionGrants.status, "active"),
              ),
            )
            .limit(1)
            .for("update");
          const currentAccessRef = currentGrant?.credentialSecretRefs.find(
            (ref) => ref.configPath === "oauth.access_token",
          );
          const currentRefreshRef = currentGrant?.credentialSecretRefs.find(
            (ref) => ref.configPath === "oauth.refresh_token",
          );
          if (
            !currentGrant ||
            pinnedBrokerForGrant(currentGrant) !== pinnedBrokerId ||
            !currentAccessRef ||
            currentAccessRef.secretId !== accessRef.secretId ||
            !currentRefreshRef ||
            currentRefreshRef.secretId !== refreshRef.secretId
          ) {
            throw new ToolGatewayHttpError(
              409,
              "OAuth credentials changed while refresh was in progress",
              "oauth_refresh_superseded",
              {
                connectionId: connection.id,
                grantId: grant.id,
                retryable: true,
              },
            );
          }
          const txSecrets = secretService(tx);
          await txSecrets.rotate(accessRef.secretId, {
            value: credentials.accessToken,
          });
          if (credentials.refreshToken) {
            await txSecrets.rotate(refreshRef.secretId, {
              value: credentials.refreshToken,
            });
          }
          const providerTenant = {
            ...(currentGrant.providerTenant ?? {}),
            oauth: {
              ...(currentGrant.providerTenant?.oauth ?? {}),
              strategy: "paperclip_cloud_connector",
              accessTokenExpiresAt: credentials.accessTokenExpiresAt,
              scopes: credentials.scopes,
              tokenType: credentials.tokenType,
              refreshedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
              ...(credentials.refreshTokenExpiresAt
                ? { refreshTokenExpiresAt: credentials.refreshTokenExpiresAt }
                : {}),
            },
          };
          const [committed] = await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
            tx
              .update(connectionGrants)
              .set({
                providerTenant,
                updatedAt: new Date(options.now?.() ?? Date.now()),
              })
              .where(
                and(
                  eq(connectionGrants.id, grant.id),
                  eq(connectionGrants.status, "active"),
                ),
              )
              .returning(),
          );
          return committed;
        }),
        );
        if (!updated) {
          throw new ToolGatewayHttpError(
            409,
            "Managed authorization is no longer active",
            "connector_reauthorization_required",
            {
              connectionId: connection.id,
              grantId: grant.id,
            },
          );
        }
        return updated;
      } catch (error) {
        if (error instanceof ToolGatewayHttpError) throw error;
        if (
          error instanceof PaperclipCloudConnectorError &&
          error.code === "REAUTHORIZATION_REQUIRED"
        ) {
          await db.transaction(async (tx) => {
            const [currentGrant] = await tx
              .select({
                id: connectionGrants.id,
                providerTenant: connectionGrants.providerTenant,
              })
              .from(connectionGrants)
              .where(
                and(
                  eq(connectionGrants.id, grant.id),
                  eq(connectionGrants.companyId, grant.companyId),
                  eq(connectionGrants.status, "active"),
                ),
              )
              .limit(1)
              .for("update");
            if (!currentGrant || pinnedBrokerForGrant(currentGrant) !== pinnedBrokerId) return;
            await tx
              .update(connectionGrants)
              .set({
                status: "needs_reauthorization",
                updatedAt: new Date(options.now?.() ?? Date.now()),
              })
              .where(eq(connectionGrants.id, grant.id));
          });
          throw new ToolGatewayHttpError(
            409,
            "Managed authorization must be reconnected",
            "connector_reauthorization_required",
            {
              connectionId: connection.id,
              grantId: grant.id,
            },
          );
        }
        throw new ToolGatewayHttpError(
          502,
          "Managed authorization could not be refreshed",
          "connector_refresh_failed",
          {
            connectionId: connection.id,
            grantId: grant.id,
          },
        );
      }
    })();
    gmailRefreshFlights.set(grant.id, refresh);
    try {
      return await refresh;
    } finally {
      if (gmailRefreshFlights.get(grant.id) === refresh)
        gmailRefreshFlights.delete(grant.id);
    }
  }

  async function resolveCredentialHeaders(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    grant: typeof connectionGrants.$inferSelect,
    resolveOptions: { forceRefresh?: boolean } = {},
  ): Promise<Record<string, string>> {
    const tracked =
      session.identityContextId &&
      (connection.config.sourceTemplateKey === "github" ||
        connection.transportConfig?.sourceTemplateKey === "github");
    try {
      await assertGatewayCredentialDestination(connection);
      const captured = githubOperationCredentials.get(session);
      const headers =
        !resolveOptions.forceRefresh && captured?.grant.id === grant.id
          ? captured.headers
          : await resolveCredentialHeadersUnrecorded(
              session,
              connection,
              grant,
              resolveOptions,
            );
      if (tracked)
        await db
          .update(runIdentityContexts)
          .set({
            github: {
              status: "available",
              login: grant.providerTenant?.github?.login,
              source: grant.kind === "agent" ? "dedicated" : "personal",
              connectionId: connection.id,
              grantId: grant.id,
              authenticationMode: "managed",
            },
          })
          .where(
            and(
              eq(runIdentityContexts.id, session.identityContextId!),
              eq(runIdentityContexts.companyId, session.companyId),
            ),
          );
      return headers;
    } catch (error) {
      if (tracked)
        await db
          .update(runIdentityContexts)
          .set({
            github: {
              status: "unavailable",
              reason: "GitHub authorization is unavailable",
              source: grant.kind === "agent" ? "dedicated" : "personal",
            },
          })
          .where(
            and(
              eq(runIdentityContexts.id, session.identityContextId!),
              eq(runIdentityContexts.companyId, session.companyId),
            ),
          );
      throw error;
    }
  }

  async function resolveCredentialHeadersUnrecorded(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    grant: typeof connectionGrants.$inferSelect,
    resolveOptions: { forceRefresh?: boolean } = {},
  ): Promise<Record<string, string>> {
    if (connection.credentialSource === "vercel_connect") {
      if (!connection.externalCredential || !vercelConnect) {
        throw new ToolGatewayHttpError(
          503,
          "Vercel Connect is not configured",
          "vercel_connect_unavailable",
          {
            connectionId: connection.id,
            grantId: grant.id,
          },
        );
      }
      const request = vercelTokenRequest({
        credential: connection.externalCredential,
        grant,
        connectionId: connection.id,
        companyId: connection.companyId,
      });
      try {
        const token = await vercelConnect.getToken(request, resolveOptions);
        if (
          token.connector.id !== connection.externalCredential.connectorId &&
          token.connector.uid !== connection.externalCredential.connectorUid
        ) {
          throw new VercelConnectClientError(
            "vercel_connect_request_failed",
            502,
          );
        }
        const externalCredential = connection.externalCredential;
        const updateGrant = () =>
          db
            .update(connectionGrants)
            .set({
              externalCredential: vercelGrantReference({
                credential: externalCredential,
                token,
                subjectId: grant.externalCredential?.subjectId,
                verifiedAt: new Date(options.now?.() ?? Date.now()),
              }),
              status: "active",
              revokedAt: null,
              updatedAt: new Date(options.now?.() ?? Date.now()),
            })
            .where(
              and(
                eq(connectionGrants.id, grant.id),
                eq(connectionGrants.companyId, connection.companyId),
                eq(connectionGrants.connectionId, connection.id),
              ),
            );
        if (grant.status === "active" && grant.revokedAt === null) {
          await withIgnoredAssignedMcpBackgroundRefreshInvalidation(updateGrant);
        } else {
          await updateGrant();
        }
        return {
          [connection.externalCredential.headerName]:
            `${connection.externalCredential.headerPrefix ?? ""}${token.token}`,
        };
      } catch (error) {
        if (
          error instanceof VercelConnectClientError &&
          error.code === "vercel_connect_authorization_required"
        ) {
          await db
            .update(connectionGrants)
            .set({
              status: "needs_reauthorization",
              updatedAt: new Date(options.now?.() ?? Date.now()),
            })
            .where(
              and(
                eq(connectionGrants.id, grant.id),
                eq(connectionGrants.companyId, connection.companyId),
              ),
            );
          const responsibleUserId =
            grant.kind === "user"
              ? grant.subjectUserId
              : session.responsibleUserId;
          if (responsibleUserId) {
            await createUserAuthorizationInteraction(
              session,
              connection,
              responsibleUserId,
              grant.kind === "user" ? "user" : "organization",
            );
          }
        }
        const code =
          error instanceof VercelConnectClientError
            ? error.code
            : "vercel_connect_request_failed";
        const status =
          error instanceof VercelConnectClientError ? error.status : 502;
        const message =
          error instanceof VercelConnectClientError
            ? error.message
            : "Vercel Connect could not resolve this credential.";
        await markRemoteConnectionHealth(
          connection,
          code === "vercel_connect_unavailable" ||
            code === "vercel_connect_auth_failed" ||
            code === "vercel_connect_installation_required"
            ? "degraded"
            : "error",
          message,
        );
        throw new ToolGatewayHttpError(status, message, code, {
          connectionId: connection.id,
          grantId: grant.id,
        });
      }
    }
    if (isAwsMcpConnection(connection)) {
      return resolveAwsMcpHeaders(session, connection, grant, resolveOptions);
    }
    if (isGitHubAppConnection(connection)) {
      return resolveGitHubAppHeaders(session, connection, grant, resolveOptions);
    }
    const oauth = asRecord(asRecord(connection.config)?.oauth);
    if (
      isPaperclipCloudConnectorStrategy(oauth?.strategy) &&
      !options.oauthGrantRefresher
    ) {
      // Compatibility fallback for isolated service consumers. The production
      // app supplies tool-access's lease/CAS refresher below.
      grant = await maybeRefreshPaperclipCloudGrant(
        session,
        connection,
        grant,
        resolveOptions.forceRefresh === true,
      );
    }
    if (
      connection.authKind === "oauth" &&
      connection.credentialSource === "paperclip_vault" &&
      options.oauthGrantRefresher
    ) {
      try {
        grant = await options.oauthGrantRefresher({
          companyId: connection.companyId,
          connectionId: connection.id,
          grantId: grant.id,
          forceRefresh: resolveOptions.forceRefresh,
          actor: {
            actorType:
              session.actorType ?? (session.agentId ? "agent" : "system"),
            actorId: session.actorId ?? session.agentId,
          },
          issueId: session.issueId,
          heartbeatRunId: session.runId,
        });
      } catch (error) {
        if (error instanceof ToolGatewayHttpError) throw error;
        const record = asRecord(error);
        const details = asRecord(record?.details) ?? {};
        const status = typeof record?.status === "number" ? record.status : 502;
        const reasonCode =
          typeof details.code === "string"
            ? details.code
            : "oauth_refresh_failed";
        const message =
          error instanceof Error
            ? error.message
            : "OAuth authorization could not be refreshed";
        throw new ToolGatewayHttpError(status, message, reasonCode, {
          ...details,
          connectionId: connection.id,
          grantId: grant.id,
        });
      }
    }
    const headers: Record<string, string> = {};
    for (const ref of connection.credentialRefs ?? []) {
      if (ref.placement !== "header") continue;
      const grantRef = grantRefForCredential(grant, ref);
      if (!grantRef) continue;
      try {
        const value = await resolveGrantSecretValue(
          session,
          connection,
          grant,
          grantRef,
        );
        headers[ref.key] = `${ref.prefix ?? ""}${value}`;
      } catch (error) {
        await markRemoteConnectionHealth(
          connection,
          "missing_secret",
          "A configured credential secret could not be resolved.",
        );
        if (error instanceof ToolGatewayHttpError && error.reasonCode === "grant_credential_invalid") throw error;
        throw new ToolGatewayHttpError(
          422,
          "A configured credential secret could not be resolved.",
          "mcp_remote_missing_secret",
          { connectionId: connection.id, credential: ref.name },
        );
      }
    }
    const oauthAccessRef = grant.credentialSecretRefs.find(
      (ref) => ref.configPath === "oauth.access_token",
    );
    if (oauthAccessRef && headers.Authorization === undefined) {
      try {
        const value = await resolveGrantSecretValue(
          session,
          connection,
          grant,
          oauthAccessRef,
        );
        headers.Authorization = `Bearer ${value}`;
      } catch (error) {
        await markRemoteConnectionHealth(
          connection,
          "missing_secret",
          "A configured credential secret could not be resolved.",
        );
        if (error instanceof ToolGatewayHttpError && error.reasonCode === "grant_credential_invalid") throw error;
        throw new ToolGatewayHttpError(
          422,
          "A configured credential secret could not be resolved.",
          "mcp_remote_missing_secret",
          {
            connectionId: connection.id,
            credential: oauthAccessRef.configPath,
          },
        );
      }
    }
    return headers;
  }

  /** AWS's Authorization header is minted per connection at call time and never stored. */
  async function resolveGitHubAppHeaders(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    grant: typeof connectionGrants.$inferSelect,
    resolveOptions: { forceRefresh?: boolean },
  ): Promise<Record<string, string>> {
    try {
      const authorized = await resolveGitHubAppAuthorization({
        minter: sharedGitHubAppCredentialMinter,
        connection: {
          id: connection.id,
          companyId: connection.companyId,
          transport: connection.transport,
          config: (connection.config ?? {}) as Record<string, unknown>,
          credentialSecretRefs: connection.credentialSecretRefs,
        },
        grant: {
          id: grant.id,
          credentialSecretRefs: grant.credentialSecretRefs,
        },
        forceRefresh: resolveOptions.forceRefresh,
        readRef: (ref) => resolveGrantSecretValue(session, connection, grant, ref),
      });
      return authorized.headers;
    } catch (error) {
      if (error instanceof ToolGatewayHttpError) {
        await markRemoteConnectionHealth(connection, "missing_secret", "A configured credential secret could not be resolved.");
        throw error;
      }
      const known = error instanceof GitHubAppCredentialError
        ? error
        : new GitHubAppCredentialError("github_app_unavailable", 503, "GitHub App credentials could not be prepared. Try again.");
      await markRemoteConnectionHealth(
        connection,
        known.code === "github_app_unavailable" ? "degraded" : "error",
        known.message,
      );
      throw new ToolGatewayHttpError(known.status, known.message, known.code, {
        connectionId: connection.id,
        grantId: grant.id,
      });
    }
  }

  async function resolveAwsMcpHeaders(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    grant: typeof connectionGrants.$inferSelect,
    resolveOptions: { forceRefresh?: boolean },
  ): Promise<Record<string, string>> {
    try {
      return await resolveAwsMcpAuthorization({
        minter: awsMcpMinter, connection, grant, forceRefresh: resolveOptions.forceRefresh,
        readRef: (ref) => resolveGrantSecretValue(session, connection, grant, ref),
      });
    } catch (error) {
      if (error instanceof ToolGatewayHttpError) {
        await markRemoteConnectionHealth(connection, "missing_secret", "A configured credential secret could not be resolved.");
        throw error;
      }
      const known = error instanceof AwsMcpCredentialError
        ? error
        : new AwsMcpCredentialError("aws_unavailable", 503, "AWS credentials could not be prepared. Try again.", "degraded");
      await markRemoteConnectionHealth(connection, known.health, known.message);
      throw new ToolGatewayHttpError(known.status, known.message, known.code, {
        connectionId: connection.id,
        grantId: grant.id,
        ...(known.awsErrorName ? { awsError: known.awsErrorName } : {}),
      });
    }
  }

  function credentialVersionRefHash(value: Record<string, unknown>): string {
    return stableHash(value);
  }

  async function buildConnectedCredentialVersionSnapshot(
    connection: typeof toolConnections.$inferSelect,
    input: {
      secretId: string;
      versionSelector: SecretVersionSelector | undefined;
      configPath: string;
      refHash: string;
      requireResolved: boolean;
    },
    resolved: { ok: true; version: number; identityEpoch: number } | { ok: false; error: unknown },
  ): Promise<ConnectedCredentialVersionSnapshot> {
    const versionSelector = input.versionSelector ?? "latest";
    if (resolved.ok) {
      return {
        refHash: input.refHash,
        versionSelector: String(versionSelector),
        resolvedVersion: resolved.version,
        ...(connection.authKind === "oauth" && versionSelector === "latest" &&
          ["oauth.access_token", "oauth.refresh_token"].includes(input.configPath)
          ? { identityEpoch: resolved.identityEpoch } : {}),
      };
    }
    await markRemoteConnectionHealth(
      connection,
      "missing_secret",
      "A configured credential secret could not be resolved.",
    );
    if (input.requireResolved) {
      throw new ToolGatewayHttpError(
        422,
        "A configured credential secret could not be resolved.",
        "mcp_remote_missing_secret",
        { connectionId: connection.id, credential: input.configPath },
      );
    }
    return {
      refHash: input.refHash,
      versionSelector: String(versionSelector),
      resolvedVersion: -1,
    };
  }

  async function connectedCredentialVersionSnapshots(
    connection: typeof toolConnections.$inferSelect,
    grant: typeof connectionGrants.$inferSelect,
    options: { requireResolved: boolean },
  ): Promise<{
    headerCredentialVersions: ConnectedCredentialVersionSnapshot[];
    credentialSecretVersions: ConnectedCredentialVersionSnapshot[];
  }> {
    const headerInputs: Array<{
      secretId: string;
      versionSelector: SecretVersionSelector | undefined;
      configPath: string;
      refHash: string;
      requireResolved: boolean;
    }> = [];
    for (const ref of connection.credentialRefs ?? []) {
      if (ref.placement !== "header" && ref.placement !== "url") continue;
      const typedRef = ref as McpConnectionCredentialRef;
      const grantRef = grantRefForCredential(grant, typedRef);
      if (!grantRef) continue;
      const configPath =
        typedRef.placement === "url"
          ? REMOTE_URL_SECRET_CONFIG_PATH
          : grantRef.configPath;
      headerInputs.push({
        secretId: grantRef.secretId,
        versionSelector: grantRef.versionSelector,
        configPath,
        refHash: credentialVersionRefHash({
          kind: typedRef.placement === "url" ? "url" : "header",
          name: typedRef.name,
          secretId: grantRef.secretId,
          placement: typedRef.placement,
          key: typedRef.key,
          prefix: typedRef.prefix ?? null,
          configPath,
        }),
        requireResolved: options.requireResolved,
      });
    }

    const secretInputs: Array<{
      secretId: string;
      versionSelector: SecretVersionSelector | undefined;
      configPath: string;
      refHash: string;
      requireResolved: boolean;
    }> = [];
    for (const ref of grant.credentialSecretRefs ?? []) {
      const typedRef = ref as ToolCredentialSecretRef;
      secretInputs.push({
        secretId: typedRef.secretId,
        versionSelector: typedRef.versionSelector,
        configPath: typedRef.configPath,
        refHash: credentialVersionRefHash({
          kind: "secret_ref",
          secretId: typedRef.secretId,
          configPath: typedRef.configPath,
          required: typedRef.required ?? true,
          label: typedRef.label ?? null,
        }),
        requireResolved: options.requireResolved,
      });
    }

    const allInputs = [...headerInputs, ...secretInputs];
    const resolvedAll = await secrets.resolveSecretVersionIdentities(
      connection.companyId,
      allInputs.map((item) => ({
        secretId: item.secretId,
        version: item.versionSelector ?? "latest",
      })),
    );

    const headerCredentialVersions: ConnectedCredentialVersionSnapshot[] = [];
    for (let i = 0; i < headerInputs.length; i += 1) {
      headerCredentialVersions.push(
        await buildConnectedCredentialVersionSnapshot(connection, headerInputs[i]!, resolvedAll[i]!),
      );
    }

    const credentialSecretVersions: ConnectedCredentialVersionSnapshot[] = [];
    for (let i = 0; i < secretInputs.length; i += 1) {
      credentialSecretVersions.push(
        await buildConnectedCredentialVersionSnapshot(
          connection,
          secretInputs[i]!,
          resolvedAll[headerInputs.length + i]!,
        ),
      );
    }

    return { headerCredentialVersions, credentialSecretVersions };
  }

  async function createUserAuthorizationInteraction(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    userId: string,
    grantKind: "organization" | "user" = "user",
  ) {
    if (!session.issueId || !session.agentId || !session.runId) return;
    const [company] = await db
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, session.companyId))
      .limit(1);
    const href = `/${company?.issuePrefix ?? ""}/apps/${connection.id}/permissions`;
    const idempotencyKey = `connection-authorization:${connection.id}:${userId}`;
    const payload = requestConfirmationPayloadSchema.parse({
      version: 1 as const,
      prompt:
        grantKind === "organization"
          ? `Reconnect the ${connection.name} organization identity to continue`
          : `Connect your ${connection.name} account to continue`,
      acceptLabel:
        grantKind === "organization"
          ? "Reconnect organization"
          : "Connect account",
      rejectLabel: "Not now",
      detailsMarkdown:
        grantKind === "organization"
          ? "Vercel Connect reports that the shared organization identity needs authorization."
          : "This run needs your personal authorization. Paperclip will not use another user's identity.",
      target: {
        type: "custom" as const,
        key: `connection-authorization:${createHash("sha256").update(idempotencyKey).digest("hex")}`,
        revisionId: connection.updatedAt.toISOString(),
        label: `Connect ${connection.name}`.slice(0, 120),
        href,
      },
    });
    const [existing] = await db
      .select({ id: issueThreadInteractions.id })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, session.companyId),
          eq(issueThreadInteractions.issueId, session.issueId),
          eq(issueThreadInteractions.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    if (existing) {
      await db
        .update(issueThreadInteractions)
        .set({
          status: "pending",
          continuationPolicy: "wake_assignee",
          requestedResolverPolicy: "human_only",
          effectiveResolverPolicy: "human_only",
          resolverPolicyProvenance: "explicit",
          effectiveResolverPolicySource: "requested",
          addresseeUserId: userId,
          payload,
          result: null,
          resolvedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(issueThreadInteractions.id, existing.id));
      return;
    }
    await db.insert(issueThreadInteractions).values({
      companyId: session.companyId,
      issueId: session.issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      resolverPolicyProvenance: "explicit",
      effectiveResolverPolicySource: "requested",
      idempotencyKey,
      sourceRunId: session.runId,
      title:
        grantKind === "organization"
          ? `Reconnect ${connection.name}`
          : `Connect your ${connection.name}`,
      summary:
        grantKind === "organization"
          ? "Organization authorization is required before this run can continue."
          : "Personal authorization is required before this run can continue.",
      createdByAgentId: session.agentId,
      addresseeUserId: userId,
      payload,
    });
  }

  /**
   * Run a plugin connector tool in its plugin's worker. The gateway already
   * decided policy and recorded the invocation; here it resolves the grant
   * and credential for this one call. The run context comes only from the
   * session, never from tool arguments.
   */
  async function executePluginConnectionTool(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
    parameters: unknown,
    requestedTimeoutMs: number | undefined,
  ) {
    const [connection] = await db.select().from(toolConnections).where(and(
      eq(toolConnections.companyId, session.companyId),
      eq(toolConnections.id, tool.connectionId ?? ""),
    ));
    const identity = connection ? pluginConnectionIdentity(connection) : null;
    if (!connection || !identity || !tool.upstreamToolName) {
      throw new ToolGatewayHttpError(404, `Tool "${tool.name}" not found`, "tool_not_found", { tool: tool.name });
    }
    const executionTimeoutMs = timeoutMs(
      Number.isFinite(requestedTimeoutMs) ? requestedTimeoutMs : pluginConnectionToolTimeoutMs(connection, tool.upstreamToolName),
      tool,
    );
    return runWithTimeout(
      runPluginConnectionTool(session, tool.upstreamToolName, connection, identity, parameters, executionTimeoutMs),
      executionTimeoutMs,
    );
  }

  async function runPluginConnectionTool(
    session: ToolGatewaySession,
    toolName: string,
    connection: typeof toolConnections.$inferSelect,
    identity: NonNullable<ReturnType<typeof pluginConnectionIdentity>>,
    parameters: unknown,
    executionTimeoutMs: number,
  ) {
    const grant = await resolveConnectionGrant(session, connection);
    let credential: { kind: "api_key"; value: string } | undefined;
    if (connection.authKind === "api_key") {
      const ref = grant.credentialSecretRefs.find((candidate) => candidate.configPath.startsWith("credentials."));
      if (!ref) throw new ToolGatewayHttpError(409, "Reconnect this connection to add its credential.", "grant_credential_missing");
      credential = { kind: "api_key", value: await resolveGrantSecretValue(session, connection, grant, ref) };
    }
    let result: Awaited<ReturnType<typeof executePluginConnectionWorkerTool>>;
    try {
      result = await executePluginConnectionWorkerTool(db, {
        pluginKey: identity.pluginKey,
        appSlug: identity.appSlug,
        toolName,
        parameters,
        runContext: {
          agentId: session.agentId ?? "",
          runId: session.runId ?? "",
          companyId: session.companyId,
          projectId: session.projectId ?? "",
          connection: {
            id: connection.id,
            appSlug: identity.appSlug,
            methodKey: identity.methodKey,
            grantId: grant.id,
            settings: identity.settings,
            ...(credential ? { credential } : {}),
          },
        },
        timeoutMs: executionTimeoutMs,
      });
    } catch (error) {
      const unavailable = findPluginWorkerUnavailableError(error);
      if (unavailable) {
        throw new ToolGatewayHttpError(503, unavailable.message, PLUGIN_CONNECTOR_UNAVAILABLE_CODE, { retryable: true });
      }
      throw error;
    }
    // A worker error is returned, not thrown: callers screen and redact the
    // result (error text included) before reporting it.
    return result;
  }

  async function resolveConnectionGrant(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    allowInteraction = true,
    batchContext?: BatchGrantResolutionContext,
  ): Promise<typeof connectionGrants.$inferSelect> {
    const grant = await resolveConnectionGrantForSession(session, connection, allowInteraction, batchContext);
    if (session.createdByUserId && grant.subjectUserId && grant.subjectUserId !== session.createdByUserId) {
      throw new ToolGatewayHttpError(
        403,
        "Only the person who owns this personal connection can use it from a session they open.",
        "personal_grant_owner_required",
      );
    }
    return grant;
  }

  const { resolveConnectionGrantForSession } = createToolGatewayGrantResolver({ createUserAuthorizationInteraction, db, githubOperationCredentials });

  async function resolveConnectedRemoteTool(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
  ) {
    if (
      (tool.providerType !== "mcp_remote_http" && tool.providerType !== "provider_rest") ||
      !tool.connectionId ||
      !tool.catalogEntryId
    ) {
      throw new ToolGatewayHttpError(
        404,
        `Tool "${tool.name}" not found`,
        "tool_not_found",
      );
    }
    const [entry] = await db
      .select()
      .from(toolCatalogEntries)
      .where(
        and(
          eq(toolCatalogEntries.id, tool.catalogEntryId),
          eq(toolCatalogEntries.companyId, session.companyId),
        ),
      )
      .limit(1);
    if (!entry || entry.status !== "active" || entry.entryKind !== "tool") {
      throw new ToolGatewayHttpError(
        404,
        `Tool "${tool.name}" not found`,
        "tool_not_found",
      );
    }
    const [connected] = await db
      .select({ connection: toolConnections, sourceTemplateKey: toolSourceTemplateKeySql })
      .from(toolConnections)
      .innerJoin(toolApplications, and(
        eq(toolApplications.id, toolConnections.applicationId),
        eq(toolApplications.companyId, toolConnections.companyId),
      ))
      .where(
        and(
          eq(toolConnections.id, entry.connectionId),
          eq(toolConnections.companyId, session.companyId),
        ),
      )
      .limit(1);
    const connection = connected?.connection;
    if (!connection || (connection.transport !== "mcp_remote" && !isBrowserUseConnection(connection) && !nativeProviderCatalogFor(connection) && !restConnectorFor(connection))) {
      throw new ToolGatewayHttpError(
        404,
        `Tool "${tool.name}" not found`,
        "tool_not_found",
      );
    }
    if (isRetiredComposioConnection(connection)) {
      throw new ToolGatewayHttpError(422, RETIRED_COMPOSIO_MESSAGE, "composio_broker_retired");
    }
    if (!connection.enabled || connection.status !== "active") {
      throw new ToolGatewayHttpError(
        403,
        "Connection is disabled.",
        "mcp_remote_connection_disabled",
        {
          connectionId: connection.id,
        },
      );
    }
    if (isRailwayEndpoint(connection.config.url) && isRailwayToolBlocked(entry.toolName)) {
      throw new ToolGatewayHttpError(403, "This Railway action cannot bind its effects to an approved target. Use redeploy, restart, or rollback for an existing deployment.", "railway_action_blocked");
    }
    const nativeProvider = nativeProviderCatalogFor(connection);
    if (nativeProvider && !nativeProvider.isCurrentEntry(entry)) {
      throw new ToolGatewayHttpError(409, `${nativeProvider.name}'s action catalog changed. Review the updated actions in Permissions.`, `${nativeProvider.slug}_catalog_changed`);
    }
    const restConnector = restConnectorFor(connection);
    if (restConnector && !restConnector.isCurrent(entry)) {
      throw new ToolGatewayHttpError(409, `${restConnector.name}'s action catalog changed. Review the updated actions in Permissions.`, "provider_catalog_changed");
    }
    return { entry, connection, sourceTemplateKey: connected?.sourceTemplateKey ?? null };
  }

  type GovernedRemoteToolContext = {
    connection: Awaited<ReturnType<typeof resolveConnectedRemoteTool>>["connection"];
    entry: Awaited<ReturnType<typeof resolveConnectedRemoteTool>>["entry"];
    sourceTemplateKey: string | null;
    grant?: Awaited<ReturnType<typeof resolveConnectionGrant>> | null;
  };

  async function resolveGovernedToolCall(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
    parameters: unknown,
  ): Promise<{ parameters: unknown; remote: GovernedRemoteToolContext | null }> {
    if (tool.providerType !== "mcp_remote_http" && tool.providerType !== "provider_rest") {
      return { parameters, remote: null };
    }
    const { connection, entry, sourceTemplateKey } = await resolveConnectedRemoteTool(session, tool);
    const projected = projectedConnectionToolArguments(connection, parameters, entry.toolName, entry.inputSchema ?? {});
    if (!githubDefaultOwnerApplies(connection, entry.toolName, entry.inputSchema, projected)) {
      return { parameters: projected, remote: { connection, entry, sourceTemplateKey } };
    }
    // An unavailable credential keeps the call unchanged and fails with its own
    // error at dispatch.
    const grant = await resolveConnectionGrant(session, connection, false).catch(() => null);
    return {
      parameters: githubDefaultOwnerArguments(entry.toolName, projected, grant?.providerTenant?.github),
      remote: { connection, entry, sourceTemplateKey, grant },
    };
  }

  async function governedToolArguments(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
    parameters: unknown,
  ): Promise<unknown> {
    return (await resolveGovernedToolCall(session, tool, parameters)).parameters;
  }

  async function checkManagedGitHubWriteReachability(
    session: ToolGatewaySession,
    remote: GovernedRemoteToolContext | null,
    parameters: unknown,
  ) {
    if (!remote || remote.sourceTemplateKey !== "github") return null;
    const connectionMethodKey = remote.connection.config.connectionMethodKey ?? remote.connection.transportConfig.connectionMethodKey;
    if (connectionMethodKey !== "managed") return null;
    const grant = remote.grant !== undefined
      ? remote.grant
      : await resolveConnectionGrant(session, remote.connection, false).catch(() => null);
    return findUnreachableManagedGitHubTarget({
      sourceTemplateKey: remote.sourceTemplateKey,
      connectionMethodKey,
      githubGrant: grant?.providerTenant?.github,
      toolName: remote.entry.toolName,
      parameters,
    });
  }

  async function approvedManagedArgumentsRemainCurrent(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
    reviewedParameters: unknown,
  ): Promise<boolean> {
    const currentParameters = await governedToolArguments(
      session,
      tool,
      reviewedParameters,
    );
    return (
      stableSerialize(currentParameters) === stableSerialize(reviewedParameters)
    );
  }

  async function resolveConnectedLocalStdioTool(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
  ) {
    if (
      tool.providerType !== "mcp_local_stdio" ||
      !tool.connectionId ||
      !tool.catalogEntryId
    ) {
      throw new ToolGatewayHttpError(
        404,
        `Tool "${tool.name}" not found`,
        "tool_not_found",
      );
    }
    const [entry] = await db
      .select()
      .from(toolCatalogEntries)
      .where(
        and(
          eq(toolCatalogEntries.id, tool.catalogEntryId),
          eq(toolCatalogEntries.companyId, session.companyId),
        ),
      )
      .limit(1);
    if (!entry || entry.status !== "active" || entry.entryKind !== "tool") {
      throw new ToolGatewayHttpError(
        404,
        `Tool "${tool.name}" not found`,
        "tool_not_found",
      );
    }
    const [connection] = await db
      .select()
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.id, entry.connectionId),
          eq(toolConnections.companyId, session.companyId),
        ),
      )
      .limit(1);
    if (!connection || connection.transport !== "local_stdio") {
      throw new ToolGatewayHttpError(
        404,
        `Tool "${tool.name}" not found`,
        "tool_not_found",
      );
    }
    if (isRetiredComposioConnection(connection)) {
      throw new ToolGatewayHttpError(422, RETIRED_COMPOSIO_MESSAGE, "composio_broker_retired");
    }
    if (!connection.enabled || connection.status !== "active") {
      throw new ToolGatewayHttpError(
        403,
        "Connection is disabled.",
        "local_stdio_connection_disabled",
        {
          connectionId: connection.id,
        },
      );
    }
    return { entry, connection };
  }

  function localStdioTemplateId(
    connection: typeof toolConnections.$inferSelect,
  ): string {
    const config = asRecord(connection.config) ?? {};
    const templateId = config.templateId;
    if (typeof templateId !== "string" || templateId.trim().length === 0) {
      throw new ToolGatewayHttpError(
        422,
        "Local stdio MCP connection requires an approved templateId",
        "local_stdio_template_missing",
        {
          connectionId: connection.id,
        },
      );
    }
    return templateId.trim();
  }

  async function resolveLocalStdioRuntimeTemplate(
    connection: typeof toolConnections.$inferSelect,
  ): Promise<LocalStdioRuntimeTemplate> {
    const templateId = localStdioTemplateId(connection);
    const builtIn = BUILTIN_LOCAL_STDIO_RUNTIME_TEMPLATES[templateId];
    if (builtIn) return { templateId, ...builtIn };
    const [template] = await db
      .select()
      .from(toolStdioCommandTemplates)
      .where(
        and(
          eq(toolStdioCommandTemplates.companyId, connection.companyId),
          eq(toolStdioCommandTemplates.templateKey, templateId),
        ),
      )
      .limit(1);
    if (!template || template.status !== "active") {
      throw new ToolGatewayHttpError(
        422,
        "Local stdio MCP connection requires an active approved template",
        "local_stdio_template_invalid",
        {
          connectionId: connection.id,
          templateId,
        },
      );
    }
    return {
      templateId,
      command: template.command,
      args: template.args ?? [],
      envKeys: template.envKeys ?? [],
    };
  }

  async function localStdioEnvironment(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    template: LocalStdioRuntimeTemplate,
    grant: typeof connectionGrants.$inferSelect,
  ): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = {};
    for (const key of [
      "PATH",
      "Path",
      "SystemRoot",
      "WINDIR",
      "COMSPEC",
      "PATHEXT",
    ]) {
      const value = process.env[key];
      if (typeof value === "string" && value.length > 0) {
        env[key] = value;
      }
    }
    for (const key of template.envKeys) {
      const grantRef = grant.credentialSecretRefs.find(
        (ref) => ref.configPath === `env.${key}`,
      );
      if (!grantRef) continue;
      try {
        env[key] = await resolveGrantSecretValue(
          session,
          connection,
          grant,
          grantRef,
        );
      } catch {
        await markRemoteConnectionHealth(
          connection,
          "missing_secret",
          "A configured local stdio credential could not be resolved.",
        );
        throw new ToolGatewayHttpError(
          422,
          "A configured local stdio credential could not be resolved.",
          "local_stdio_missing_secret",
          { connectionId: connection.id, credential: grantRef.configPath },
        );
      }
    }
    if (template.templateId === "paperclip.cognee-cloud") {
      try { cogneeCloudUrl(env.COGNEE_BASE_URL ?? ""); }
      catch {
        throw new ToolGatewayHttpError(422, "Reconnect Cognee with the tenant API Base URL from its API Keys page.", "cognee_cloud_url_invalid");
      }
    }
    return env;
  }

  function stdioProtocolError(
    message: string,
    details: Record<string, unknown> = {},
  ) {
    return new ToolGatewayHttpError(
      502,
      message,
      "local_stdio_protocol_error",
      details,
    );
  }

  const { callLocalStdioMcp } = createToolGatewayLocalStdio({ options, readBoundedRemoteResponse, remoteHttpFetchOptions, stdioProtocolError });

  async function assertApplicationFeatureAvailable(applicationKey: unknown) {
    const app = getAppDefinitionForApplicationKey(applicationKey);
    if (app?.experimentalFeatureKey && !isConnectorFeatureEnabled(app, await instanceSettingsService(db).getExperimental())) {
      throw new ToolGatewayHttpError(403, "This connector is unavailable on this instance.", "connector_unavailable");
    }
  }

  async function fullyAssignedMcpConnections(session: ToolGatewaySession) {
    if (!session.gatewayProfileId) return [];
    const rows = await db
      .select({ connection: toolConnections, applicationKey: toolApplications.applicationKey })
      .from(toolProfileEntries)
      .innerJoin(
        toolConnections,
        eq(toolProfileEntries.connectionId, toolConnections.id),
      )
      .innerJoin(toolApplications, eq(toolConnections.applicationId, toolApplications.id))
      .where(
        and(
          eq(toolProfileEntries.companyId, session.companyId),
          eq(toolProfileEntries.profileId, session.gatewayProfileId),
          eq(toolProfileEntries.selectorType, "connection"),
          eq(toolProfileEntries.effect, "include"),
          eq(toolConnections.companyId, session.companyId),
          eq(toolApplications.companyId, session.companyId),
          eq(toolConnections.enabled, true),
          eq(toolConnections.status, "active"),
          inArray(toolConnections.transport, ["mcp_remote", "local_stdio"]),
        ),
      );
    const settings = rows.some(row => getAppDefinitionForApplicationKey(row.applicationKey)?.experimentalFeatureKey)
      ? await instanceSettingsService(db).getExperimental() : undefined;
    return rows.filter(row => !settings || isConnectorFeatureEnabled(getAppDefinitionForApplicationKey(row.applicationKey), settings))
      .map(row => row.connection);
  }

  async function callRemoteConnectionProtocol(input: {
    session: ToolGatewaySession;
    connection: typeof toolConnections.$inferSelect;
    method: string;
    params: Record<string, unknown>;
    callerHeaders?: Record<string, string | string[] | undefined>;
    /** Larger limit for MCP Apps view documents, which go to the browser, never to an agent. */
    maxResponseBytes?: number;
    /** False for reads whose failure says nothing about the connection (an MCP Apps view document). */
    markHealth?: boolean;
  }): Promise<unknown> {
    const grant = await resolveConnectionGrant(input.session, input.connection);
    const endpoint = await resolvedRemoteEndpoint(
      input.session,
      input.connection,
      grant,
    );
    const resolvedCredentials = await resolveCredentialHeaders(input.session, input.connection, grant);
    const credentialHeaders = {
      ...projectedConnectionHeaders(input.connection), ...resolvedCredentials,
    };
    const { headers } = buildRemoteHeaders({
      session: input.session,
      connection: input.connection,
      credentialHeaders,
      callerHeaders: input.callerHeaders,
    });
    const requestId = `paperclip-context-${randomUUID()}`;
    const dispatch = (init: RequestInit) => options.remoteHttpRequest
      ? options.remoteHttpRequest(endpoint, init)
      : guardedRemoteHttpFetch(endpoint, init, remoteHttpFetchOptions());
    const eraKey = mcpEraKey(input.connection.id, endpoint);
    const savedProtocolVersion = asRecord(input.connection.config)?.mcpProtocolVersion;
    if (!knownMcpProtocolVersion(eraKey)) {
      if (typeof savedProtocolVersion === "string") rememberMcpProtocolVersion(eraKey, savedProtocolVersion);
      else if (connectionRequiresMcpSession(input.connection)) rememberMcpProtocolVersion(eraKey, MCP_PROTOCOL_VERSION);
    }
    let protocolVersion = knownMcpProtocolVersion(eraKey);
    // Fresh cacheable results (ttlMs/cacheScope) are reused. Private results
    // stay with the credential that read them; retries carrying multi
    // round-trip answers are never cached.
    const cacheable = MCP_CACHEABLE_CONTEXT_METHODS.has(input.method)
      && input.params.inputResponses === undefined && input.params.requestState === undefined;
    const cacheKey = (scope: string) => `${eraKey}:${input.method}:${JSON.stringify(input.params)}:${scope}`;
    const privateScope = mcpCredentialFingerprint(headers);
    if (cacheable && isModernMcpProtocolVersion(protocolVersion)) {
      const cached = mcpContextCache.get(cacheKey(privateScope)) ?? mcpContextCache.get(cacheKey("public"));
      if (cached !== undefined) return structuredClone(cached);
    }
    const sendForNegotiation = (init: RequestInit) => dispatch({ ...init, redirect: "manual" });
    // Stateful (handshake) servers need the same MCP session setup as tool calls.
    let sessionScope = connectionRequiresMcpSession(input.connection)
      ? `${input.connection.id}:grant:${grant.id}:actor:${input.session.agentId}:${endpoint}`
      : null;
    // The session this read used. On a 400/404 only that session is dropped:
    // other identities' sessions and in-flight initializations are untouched.
    let usedSession: { scope: string; headers: Record<string, string>; sessionId: string } | null = null;
    let lastRequestHeaders = headers;
    const send = async (fresh: boolean) => {
      let requestHeaders: Record<string, string> = isModernMcpProtocolVersion(protocolVersion)
        ? { ...headers, "MCP-Protocol-Version": protocolVersion }
        : headers;
      if (sessionScope && !isModernMcpProtocolVersion(protocolVersion)) {
        if (fresh && usedSession) forgetMcpHttpSession(usedSession);
        requestHeaders = await getMcpHttpSession({ scope: sessionScope, send: sendForNegotiation, headers, requestId, eraKey });
        const sessionId = new Headers(requestHeaders).get("mcp-session-id");
        usedSession = sessionId ? { scope: sessionScope, headers, sessionId } : null;
        // A handshake server that moved to stateless MCP comes back without a session.
        const negotiated = mcpProtocolVersionOf(requestHeaders);
        if (isModernMcpProtocolVersion(negotiated)) {
          protocolVersion = negotiated;
          await persistMcpProtocolVersion(input.connection, negotiated);
        }
      }
      lastRequestHeaders = requestHeaders;
      return dispatch({
        ...mcpHttpRequestInit(requestHeaders, { id: requestId, method: input.method, params: input.params }),
        redirect: "manual",
      });
    };
    let response = await send(false);
    // Context reads are read-only, so a request a stateless server rejected for
    // its version or shape is retried once with a negotiated version.
    const modernRejection = await readMcpModernError(response);
    const rolledBack = !modernRejection && response.status === 400 && isModernMcpProtocolVersion(protocolVersion);
    if (modernRejection || rolledBack) {
      const retryVersion = modernRejection?.code === MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION && modernRejection.supported
        ? selectMcpProtocolVersion(modernRejection.supported)
        : rolledBack || !isModernMcpProtocolVersion(protocolVersion)
          ? (forgetMcpProtocolVersion(eraKey), await negotiateMcpProtocolVersion({ send: sendForNegotiation, headers, requestId: `${requestId}-version`, eraKey }))
          : null;
      const usable = retryVersion !== null && retryVersion !== protocolVersion
        && (isModernMcpProtocolVersion(retryVersion) || isModernMcpProtocolVersion(protocolVersion));
      if (usable) {
        rememberMcpProtocolVersion(eraKey, retryVersion!);
        await persistMcpProtocolVersion(input.connection, retryVersion!);
        // Back on the handshake, the read needs a session like a tool call.
        if (!isModernMcpProtocolVersion(retryVersion)) {
          sessionScope ??= `${input.connection.id}:grant:${grant.id}:actor:${input.session.agentId}:${endpoint}`;
        }
        protocolVersion = retryVersion;
        if (usedSession) forgetMcpHttpSession(usedSession);
        await response.body?.cancel().catch(() => undefined);
        response = await send(false);
      }
    } else if (sessionScope && !isModernMcpProtocolVersion(protocolVersion) && (response.status === 404 || response.status === 400)) {
      // An expired or unknown session: start a new one once.
      await response.body?.cancel().catch(() => undefined);
      response = await send(true);
    }
    const body = await readBoundedRemoteResponse(response, undefined, input.maxResponseBytes);
    if (!response.ok) {
      if (input.markHealth !== false) await markRemoteConnectionHealth(
        input.connection,
        "error",
        `Remote MCP server failed ${input.method}.`,
      );
      throw new ToolGatewayHttpError(
        502,
        "Remote MCP context request failed",
        "mcp_remote_status",
        {
          status: response.status,
          connectionId: input.connection.id,
          method: input.method,
        },
      );
    }
    let payload: unknown;
    try {
      payload = parseMcpHttpResponseBody(
        body,
        response.headers.get("content-type"),
      );
    } catch {
      throw new ToolGatewayHttpError(
        502,
        "Remote MCP context response was invalid",
        "mcp_remote_invalid_json",
        {
          connectionId: input.connection.id,
          method: input.method,
        },
      );
    }
    const record = asRecord(payload);
    if (
      !record ||
      record.error !== undefined ||
      !Object.prototype.hasOwnProperty.call(record, "result")
    ) {
      throw new ToolGatewayHttpError(
        502,
        await mcpErrorMessage("Remote MCP context request returned an error", record?.error, lastRequestHeaders, [
          ...collectSensitiveStringValues(input.params), ...Object.values(resolvedCredentials),
          ...mcpErrorRequestSecrets(new URL(endpoint).searchParams),
        ], resultClassifier(input.session, { name: input.method, providerType: "mcp_remote_http" }, null), async (finding) => {
          const session = input.session;
          await writeAudit({ session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
            action: "tool_gateway.call_failed", details: { tool: input.method, method: input.method, connectionId: input.connection.id,
              reasonCode: finding.reasonCode, findings: finding.findings, promptInjection: finding.detectorMetadata } });
        }),
        "remote_mcp_error",
        {
          connectionId: input.connection.id,
          method: input.method,
          // Resource not found is -32602 from stateless servers, -32002 before.
          code: typeof asRecord(record?.error)?.code === "number" ? asRecord(record?.error)!.code : null,
        },
      );
    }
    if (mcpInputRequired(record.result)) {
      throw new ToolGatewayHttpError(
        409,
        "This app needs information Paperclip can't collect yet. Complete the step in the app, then try again.",
        "provider_input_required",
        { connectionId: input.connection.id, method: input.method },
      );
    }
    if (input.markHealth !== false) await markRemoteConnectionHealth(
      input.connection,
      "ok",
      `Remote MCP server responded to ${input.method}.`,
    );
    const hint = cacheable && isModernMcpProtocolVersion(protocolVersion) ? mcpCacheHint(record.result) : null;
    if (hint) mcpContextCache.set(cacheKey(hint.scope === "public" ? "public" : privateScope), structuredClone(record.result), hint.ttlMs);
    return record.result;
  }

  async function callAssignedConnectionProtocol(input: {
    session: ToolGatewaySession;
    connection: typeof toolConnections.$inferSelect;
    method: string;
    params?: Record<string, unknown>;
    callerHeaders?: Record<string, string | string[] | undefined>;
    maxResponseBytes?: number;
    markHealth?: boolean;
  }): Promise<unknown> {
    const cachedApp = await readCachedToolApplicationById(db, input.connection.applicationId);
    const application = cachedApp && cachedApp.companyId === input.session.companyId ? cachedApp : null;
    if (!application) throw new ToolGatewayHttpError(404, "MCP connection not found", "connection_not_found");
    await assertApplicationFeatureAvailable(application.applicationKey);
    if (input.connection.transport === "mcp_remote") {
      return callRemoteConnectionProtocol({
        ...input,
        params: input.params ?? {},
      });
    }
    if (input.connection.transport !== "local_stdio") {
      throw new ToolGatewayHttpError(
        501,
        "Assigned MCP connection transport is unsupported",
        "mcp_transport_unsupported",
      );
    }
    const template = await resolveLocalStdioRuntimeTemplate(input.connection);
    const grant = await resolveConnectionGrant(input.session, input.connection);
    const env = await localStdioEnvironment(
      input.session,
      input.connection,
      template,
      grant,
    );
    if (template.templateId === "paperclip.cognee-cloud") {
      return callLocalStdioMcp({ connection: input.connection, template, env,
        protocolMethod: input.method, protocolParams: input.params ?? {}, timeoutMs: DEFAULT_TOOL_TIMEOUT_MS });
    }
    return runtimeSupervisor.useConnectionSlot(
      {
        companyId: input.session.companyId,
        applicationId: input.connection.applicationId,
        connectionId: input.connection.id,
        connectionKey: `mcp:${input.session.companyId}:${input.connection.id}`,
        runId: input.session.runId,
        issueId: input.session.issueId,
        agentId: input.session.agentId,
        commandTemplateKey: template.templateId,
        metadata: {
          source: "native-runtime-context",
          protocolMethod: input.method,
        },
      },
      async () =>
        callLocalStdioMcp({
          connection: input.connection,
          template,
          env,
          protocolMethod: input.method,
          protocolParams: input.params ?? {},
          timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
        }),
    );
  }

  const mcpSkills = mcpSkillsService(db);
  /** How long a run waits for connected-app skills before starting without the late ones. */
  const MCP_SKILL_LOAD_BUDGET_MS = 3_000;

  /**
   * One verified file of an approved MCP skill, read with this session's own
   * access to the skill's connection. Only files in the approved manifest are
   * read; cached bytes are re-hashed. Content that fails verification is never
   * returned: the entry is refreshed with `skills/get` and leaves use until the
   * board approves it again.
   */
  async function readVerifiedMcpSkillFile(session: ToolGatewaySession, connection: typeof toolConnections.$inferSelect,
    skill: McpSkillRow, relativePath: string): Promise<Buffer> {
    const resource = mcpSkillManifestFile(skill, relativePath);
    if (!resource) {
      throw new ToolGatewayHttpError(404, "That file is not part of this skill.", "mcp_skill_file_not_listed");
    }
    try {
      const cached = await mcpSkills.cachedFile(skill, resource);
      if (cached) {
        // Cached bytes match the digest, but the listed frontmatter may have
        // changed since; check it on every load, not only on fetch.
        if (resource.uri === skill.skillUri) verifyMcpSkillFrontmatter(cached.toString("utf8"), skill.frontmatter, skill.skillUri);
        return cached;
      }
      const result = await callAssignedConnectionProtocol({
        session, connection, method: "resources/read", params: { uri: resource.uri },
        // JSON or SSE framing escapes the bytes; leave headroom over the listed size.
        maxResponseBytes: Math.max(256 * 1024, resource.size * 2 + 64 * 1024),
        markHealth: false,
      });
      const bytes = mcpSkillContentBytes(result, resource.uri);
      if (!bytes) throw new McpSkillVerificationError("The app returned no content for a listed file.", resource.uri);
      verifyMcpSkillFileBytes(bytes, resource);
      if (resource.uri === skill.skillUri) verifyMcpSkillFrontmatter(bytes.toString("utf8"), skill.frontmatter, skill.skillUri);
      await mcpSkills.cacheFile(skill, resource, bytes);
      return bytes;
    } catch (error) {
      if (!(error instanceof McpSkillVerificationError)) throw error;
      await refreshMcpSkillAfterFailure(session, connection, skill, error.message);
      throw new ToolGatewayHttpError(409, "This skill changed in its app and needs to be reviewed again.", "mcp_skill_verification_failed");
    }
  }

  /**
   * After a verification failure the skill leaves use unless a refresh shows
   * a different manifest (which already needs review). Anything else, including
   * an answer for another URI or no usable entry, takes this skill out of use.
   */
  async function refreshMcpSkillAfterFailure(session: ToolGatewaySession, connection: typeof toolConnections.$inferSelect,
    skill: McpSkillRow, detail: string) {
    const actor = { actorType: "system" as const, actorId: "mcp-skills", agentId: session.agentId, runId: session.runId };
    let refreshed: McpSkillRow | null = null;
    try {
      const result = asRecord(await callAssignedConnectionProtocol({
        session, connection, method: "skills/get", params: { uri: skill.skillUri }, markHealth: false,
      }));
      const entry = asRecord(result?.skill);
      if (entry?.uri === skill.skillUri) refreshed = await mcpSkills.applyEntry(connection, entry, actor);
    } catch (error) {
      if (error instanceof ToolGatewayHttpError && asRecord(error.details)?.code === -32602) {
        await mcpSkills.markRemoved(skill, actor);
        return;
      }
    }
    if (refreshed && refreshed.id === skill.id && refreshed.status !== "approved") return;
    await mcpSkills.markVerificationFailed(refreshed?.id === skill.id ? refreshed : skill, actor, detail);
  }

  /** A run-bound session for an agent, as connection instructions use. */
  async function agentRunSession(binding: {
    companyId: string;
    agentId: string;
    runId: string;
    prewarmContext?: { responsibleUserId: string | null };
  }) {
    if (binding.prewarmContext) {
      await assertAgentInCompany(binding.companyId, binding.agentId, binding.runId);
      return captureSessionIdentity({
        companyId: binding.companyId,
        agentId: binding.agentId,
        runId: binding.runId,
        issueId: null,
        projectId: null,
        responsibleUserId: binding.prewarmContext.responsibleUserId,
        id: randomUUID(),
        token: "",
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });
    }
    const [runContextResult, agentCheckResult] = await Promise.allSettled([
      resolveRunContext(binding),
      assertAgentInCompany(binding.companyId, binding.agentId, binding.runId),
    ]);
    if (runContextResult.status === "rejected") throw runContextResult.reason;
    if (agentCheckResult.status === "rejected") throw agentCheckResult.reason;
    return captureSessionIdentity({
      ...binding, ...runContextResult.value, id: randomUUID(), token: "", createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
    });
  }

  /** Connections whose tools this agent may use now (allowed or ask first) and whose grant resolves. */
  async function usableConnectionsForAgent(session: ToolGatewaySession, candidates: Array<typeof toolConnections.$inferSelect>) {
    const candidateIds = new Set(candidates.map((connection) => connection.id));
    const tools = (await connectionToolsForContext(session, candidateIds, candidates))
      .filter((tool) => tool.connectionId && candidateIds.has(tool.connectionId));
    const decisions = await withScopedDecisionCache(matchingToolDiscoveryScope(db, session), (decisionCache) =>
      decideToolsForListing(
        tools,
        (tool) => policyInputForTool({ session, tool }),
        decisionCache,
      ),
    );
    const visible = new Set(decisions.flatMap(({ tool, decision }) =>
      (decision.allowed || decision.decision === "require_approval") && tool.connectionId ? [tool.connectionId] : [],
    ));
    const resolved = await Promise.all(
      candidates
        .filter((connection) => visible.has(connection.id))
        .map(async (connection) => {
          try {
            const grant = await resolveConnectionGrant(session, connection, false);
            return { connection, grantId: grant.id };
          } catch (error) {
            if (!(error instanceof ToolGatewayHttpError) && !(error instanceof HttpError)) throw error;
            if (error.status >= 500) throw error;
            return null;
          }
        }),
    );
    return resolved.filter((connection): connection is NonNullable<typeof connection> => connection !== null);
  }

  async function approvedMcpSkillConnections(companyId: string, connectionId?: string) {
    return db.select().from(toolConnections).where(and(
      eq(toolConnections.companyId, companyId), eq(toolConnections.enabled, true), eq(toolConnections.status, "active"),
      ...(connectionId ? [eq(toolConnections.id, connectionId)] : []),
      inArray(toolConnections.id, db.select({ id: toolMcpSkills.connectionId }).from(toolMcpSkills)
        .where(and(eq(toolMcpSkills.companyId, companyId), eq(toolMcpSkills.status, "approved")))),
    ));
  }

  function contextHandle(
    kind: "resource" | "prompt",
    connectionId: string,
    value: string,
  ) {
    return `paperclip-${kind}://${connectionId}/${Buffer.from(value, "utf8").toString("base64url")}`;
  }

  function parseContextHandle(kind: "resource" | "prompt", value: unknown) {
    if (typeof value !== "string") return null;
    const match = value.match(
      new RegExp(`^paperclip-${kind}://([0-9a-f-]{36})/([A-Za-z0-9_-]+)$`, "i"),
    );
    if (!match) return null;
    try {
      return {
        connectionId: match[1]!,
        value: Buffer.from(match[2]!, "base64url").toString("utf8"),
      };
    } catch {
      return null;
    }
  }

  async function namedGatewayContextProtocol(input: {
    gatewayId?: string | null;
    gatewayPublicId?: string | null;
    bearerToken: string;
    method:
      "resources/list" | "resources/read" | "prompts/list" | "prompts/get";
    params?: Record<string, unknown>;
    callerHeaders?: Record<string, string | string[] | undefined>;
    signal?: AbortSignal;
  }) {
    const session = await namedGatewaySessionFromBearer({
      gatewayId: input.gatewayId ?? null,
      gatewayPublicId: input.gatewayPublicId ?? null,
      bearerToken: input.bearerToken,
      protocolMethod: input.method,
      callerHeaders: input.callerHeaders,
    });
    await assertGatewayTokenAction(session, input.method);
    const connections = await fullyAssignedMcpConnections(session);
    if (input.method === "resources/list") {
      const resources = [] as Array<Record<string, unknown>>;
      for (const connection of connections) {
        const result = asRecord(
          await callAssignedConnectionProtocol({
            ...input,
            session,
            connection,
            method: input.method,
          }),
        );
        for (const resource of Array.isArray(result?.resources)
          ? result.resources
          : []) {
          const record = asRecord(resource);
          if (!record || typeof record.uri !== "string") continue;
          resources.push({
            ...record,
            uri: contextHandle("resource", connection.id, record.uri),
            name: `${connection.name}: ${typeof record.name === "string" ? record.name : record.uri}`,
          });
        }
      }
      return { resources };
    }
    if (input.method === "prompts/list") {
      const prompts = [] as Array<Record<string, unknown>>;
      for (const connection of connections) {
        const result = asRecord(
          await callAssignedConnectionProtocol({
            ...input,
            session,
            connection,
            method: input.method,
          }),
        );
        for (const prompt of Array.isArray(result?.prompts)
          ? result.prompts
          : []) {
          const record = asRecord(prompt);
          if (!record || typeof record.name !== "string") continue;
          prompts.push({
            ...record,
            name: contextHandle("prompt", connection.id, record.name),
            title: `${connection.name}: ${typeof record.title === "string" ? record.title : record.name}`,
          });
        }
      }
      return { prompts };
    }
    const kind = input.method === "resources/read" ? "resource" : "prompt";
    const handle = parseContextHandle(
      kind,
      input.params?.[kind === "resource" ? "uri" : "name"],
    );
    const connection = handle
      ? connections.find((candidate) => candidate.id === handle.connectionId)
      : null;
    if (!handle || !connection) {
      throw new ToolGatewayHttpError(
        404,
        `Assigned MCP ${kind} was not found`,
        `mcp_${kind}_not_found`,
      );
    }
    const params =
      kind === "resource"
        ? { uri: handle.value }
        : { name: handle.value, arguments: input.params?.arguments ?? {} };
    let result = asRecord(
      await callAssignedConnectionProtocol({
        ...input,
        session,
        connection,
        method: input.method,
        params,
      }),
    );
    if (kind === "resource") {
      const screened = { name: "paperclip_read_resource",
        providerType: connection.transport === "local_stdio" ? "mcp_local_stdio" : "mcp_remote_http" } as const;
      const validation = await validateToolContent({ value: result, direction: "result", sensitiveMode: "redact", promptInjectionMode: "block",
        classifier: resultClassifier(session, screened, null, { signal: input.signal }) }).catch(async (error: unknown) => {
        if (!(error instanceof ToolContentValidationError)) throw error;
        await writeAudit({ session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
          action: "tool_gateway.call_failed", details: { tool: screened.name, connectionId: connection.id, reasonCode: error.reasonCode,
            findings: error.findings, promptInjection: error.detectorMetadata } });
        throw new ToolGatewayHttpError(422, error.message, error.reasonCode, { findings: error.findings });
      });
      result = asRecord(validation.value);
    }
    if (kind === "resource" && Array.isArray(result?.contents)) {
      return {
        ...result,
        contents: result.contents.map((content) => {
          const record = asRecord(content);
          return record && typeof record.uri === "string"
            ? {
                ...record,
                uri: contextHandle("resource", connection.id, record.uri),
              }
            : content;
        }),
      };
    }
    return result ?? {};
  }

  async function connectedRemoteApprovalSnapshot(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
    options: { requireResolvedCredentials?: boolean } = {},
  ): Promise<Record<string, unknown> | null> {
    if (tool.providerType === "paperclip_slack_chat") {
      if (!session.agentId || !session.runId || !session.issueId) throw new ToolGatewayHttpError(403, "Slack task binding required", "slack_task_required");
      const authority = await resolveSlackTaskAuthority(db, { companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId, endpointId: String(asRecord(tool.providerMetadata)?.endpointId ?? ""), identityContextId: session.identityContextId, approvedInvocationId: session.approvedSlackInvocationId });
      return { endpointId: authority.endpoint.id, userId: authority.userId, revision: authority.revision, identityContextId: authority.identityContextId };
    }
    if (tool.providerType === "paperclip_microsoft_teams_chat") {
      if (!session.agentId || !session.runId || !session.issueId) throw new ToolGatewayHttpError(403, "Microsoft Teams task binding required", "teams_task_required");
      const authority = await resolveMicrosoftTeamsTaskAuthority(db, { companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId, endpointId: String(asRecord(tool.providerMetadata)?.endpointId ?? ""), identityContextId: session.identityContextId, approvedInvocationId: session.approvedSlackInvocationId });
      return { endpointId: authority.endpoint.id, userId: authority.userId, revision: authority.revision, identityContextId: authority.identityContextId };
    }
    if (
      (tool.providerType !== "mcp_remote_http" && tool.providerType !== "provider_rest"
        // A plugin connector's settings and credential are part of what was
        // reviewed: a change requires a new review, like a remote connection.
        && tool.providerType !== "paperclip_plugin_connection") ||
      !tool.connectionId ||
      !tool.catalogEntryId
    ) {
      return null;
    }
    const [row] = await db
      .select({
        entry: toolCatalogEntries,
        connection: toolConnections,
        application: toolApplications,
      })
      .from(toolCatalogEntries)
      .innerJoin(
        toolConnections,
        eq(toolCatalogEntries.connectionId, toolConnections.id),
      )
      .innerJoin(
        toolApplications,
        eq(toolConnections.applicationId, toolApplications.id),
      )
      .where(
        and(
          eq(toolCatalogEntries.id, tool.catalogEntryId),
          eq(toolCatalogEntries.companyId, session.companyId),
          eq(toolConnections.id, tool.connectionId),
          eq(toolConnections.companyId, session.companyId),
          eq(toolApplications.companyId, session.companyId),
        ),
      )
      .limit(1);
    if (!row) return null;
    const grant = await resolveConnectionGrant(session, row.connection);
    const credentialVersions = await connectedCredentialVersionSnapshots(
      row.connection,
      grant,
      {
        requireResolved: options.requireResolvedCredentials === true,
      },
    );
    return {
      approvalSnapshotVersion: 2,
      connectionIdentityHash: stableHash({ authKind: row.connection.authKind,
        credentialSource: row.connection.credentialSource, credentialPolicy: row.connection.credentialPolicy,
        externalCredential: row.connection.externalCredential }),
      connectionAuthorizationConfigHash: stableHash(row.connection.authKind === "oauth"
        ? oauthApprovalConfig(row.connection.config ?? {}) : row.connection.config ?? {}),
      connectionAuthorizationTransportConfigHash: stableHash(row.connection.authKind === "oauth"
        ? oauthApprovalConfig(row.connection.transportConfig ?? {}) : row.connection.transportConfig ?? {}),
      credentialGrantIdentityHash: stableHash({ kind: grant.kind, subjectUserId: grant.subjectUserId,
        subjectAgentId: grant.subjectAgentId, externalCredential: externalCredentialApprovalIdentity(grant.externalCredential),
        providerTenant: row.connection.authKind === "oauth"
          ? approvalGrantTenantIdentity(grant.providerTenant, row.connection.config.oauth) : grant.providerTenant }),
      applicationId: row.application.id,
      applicationKey: row.application.applicationKey ?? null,
      applicationStatus: row.application.status,
      applicationType: row.application.type,
      connectionId: row.connection.id,
      connectionStatus: row.connection.status,
      connectionEnabled: row.connection.enabled,
      connectionTransport: row.connection.transport,
      connectionConfigHash: stableHash(row.connection.config ?? {}),
      connectionTransportConfigHash: stableHash(
        row.connection.transportConfig ?? {},
      ),
      credentialRefsHash: stableHash(row.connection.credentialRefs ?? []),
      credentialSecretRefsHash: stableHash(
        row.connection.credentialSecretRefs ?? [],
      ),
      ...(isBrowserUseConnection(row.connection) ? { browserSettingsHash: stableHash(await browserUseService(db).getSettings(session.companyId, grant.id)) } : {}),
      credentialGrantId: grant.id,
      credentialGrantRefsHash: stableHash(grant.credentialSecretRefs ?? []),
      headerCredentialVersions: credentialVersions.headerCredentialVersions,
      credentialSecretVersions: credentialVersions.credentialSecretVersions,
      catalogEntryId: row.entry.id,
      catalogStatus: row.entry.status,
      catalogEntryKind: row.entry.entryKind,
      catalogVersionHash: row.entry.versionHash,
      catalogSchemaHash: row.entry.schemaHash ?? null,
      projectedSchemaHash: hashToolValue(tool.parametersSchema),
      upstreamToolName: row.entry.toolName,
      providerType: tool.providerType,
      gatewayToolName: tool.name,
      riskLevel: tool.risk,
    };
  }

  async function prepareApprovedConnectionAuthorization(session: ToolGatewaySession, tool: ToolGatewayDescriptor, reviewedSnapshot: unknown) {
    if (tool.providerType !== "mcp_remote_http" && tool.providerType !== "provider_rest") return;
    const { connection } = await resolveConnectedRemoteTool(session, tool);
    if (connection.authKind !== "oauth") return;
    // Never send a refresh credential to a changed endpoint. Validate the saved
    // target before refresh, then let the caller revalidate its resulting grant.
    const beforeRefresh = await connectedRemoteApprovalSnapshot(session, tool);
    if (!approvalSnapshotsMatch(reviewedSnapshot, beforeRefresh))
      throw new ToolGatewayHttpError(409, approvalTargetChangeMessage(reviewedSnapshot, beforeRefresh), "approved_tool_target_changed");
    const grant = await resolveConnectionGrant(session, connection);
    // Discover refresh/sign-in failures before startToolInvocation records a
    // provider dispatch. No action is sent during this credential preparation.
    await resolveCredentialHeaders(session, connection, grant);
  }

  function responseTooLargeError() {
    return new ToolGatewayHttpError(
      502,
      "Remote MCP response exceeded the gateway size limit. Request a smaller result, for example a narrower query or a smaller page size.",
      "mcp_remote_response_too_large",
      { maxBytes: MAX_REMOTE_MCP_RESPONSE_BYTES },
    );
  }

  async function readBoundedRemoteResponse(
    response: Response,
    onBytes?: (bytes: number) => void,
    maxBytes = MAX_REMOTE_MCP_RESPONSE_BYTES,
  ): Promise<string> {
    const contentLength = response.headers.get("content-length");
    if (
      contentLength &&
      Number(contentLength) > maxBytes
    ) {
      throw responseTooLargeError();
    }
    const reader = response.body?.getReader();
    // Injected HTTP transports can expose a buffered text response rather than a
    // Web ReadableStream. Keep the same size check for that form.
    if (!reader) {
      const body = await response.text();
      onBytes?.(Buffer.byteLength(body, "utf8"));
      if (Buffer.byteLength(body, "utf8") > maxBytes) {
        throw responseTooLargeError();
      }
      return body;
    }
    // Count each chunk as it arrives, so a body that fails partway still
    // reports the bytes that were read.
    const decoder = new TextDecoder();
    let body = "";
    let bytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        onBytes?.(bytes);
        if (bytes > maxBytes) throw responseTooLargeError();
        body += decoder.decode(value, { stream: true });
      }
      return body + decoder.decode();
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  function malformedRemoteMcpResponse(): ToolGatewayHttpError {
    return new ToolGatewayHttpError(
      502,
      "Remote MCP server returned a malformed tools/call response",
      "remote_mcp_malformed_response",
    );
  }

  type McpElicitationRequest = {
    message: string;
    requestedSchema: Record<string, unknown> | null;
    raw: Record<string, unknown>;
  };

  function extractMcpElicitationRequest(
    value: unknown,
  ): McpElicitationRequest | null {
    const record = asRecord(value);
    if (!record) return null;
    const meta = asRecord(record._meta);
    const candidate =
      (record.method === "elicitation/create"
        ? asRecord(record.params)
        : null) ??
      asRecord(record.elicitation) ??
      asRecord(record.elicitationRequest) ??
      asRecord(meta?.elicitation) ??
      asRecord(meta?.elicitationRequest);
    if (!candidate) return null;
    const message =
      stringValue(candidate.message) ??
      stringValue(candidate.prompt) ??
      stringValue(candidate.title) ??
      "The MCP tool needs more information before it can continue.";
    const requestedSchema = asRecord(
      candidate.requestedSchema ?? candidate.schema ?? candidate.inputSchema,
    );
    return { message, requestedSchema, raw: candidate };
  }

  /** The connection's name, as the person knows the app. */
  async function elicitationAppName(companyId: string, connectionId: string | null | undefined, tool?: ToolGatewayDescriptor) {
    const named = tool?.applicationDisplayName?.trim();
    if (named) return named;
    if (connectionId) {
      const [connection] = await db.select({ name: toolConnections.name }).from(toolConnections)
        .where(and(eq(toolConnections.id, connectionId), eq(toolConnections.companyId, companyId))).limit(1);
      if (connection?.name.trim()) return connection.name.trim();
    }
    return "The app";
  }

  /** Why a provider's form was not shown; the agent reads this, the person sees no card. */
  function elicitationRefusedError(appName: string, built: { reason: "sensitive" | "unsupported" }, invocationId?: string) {
    return built.reason === "sensitive"
      ? new ToolGatewayHttpError(409,
        `${appName} asked for a password, key, or other secret in a form. Paperclip doesn't collect secrets that way, so nothing was shown. The app must ask for it through a secure link instead.`,
        "elicitation_sensitive_refused", invocationId ? { invocationId } : undefined)
      : new ToolGatewayHttpError(409,
        `${appName} asked a question Paperclip can't show in the task chat. Complete this step in ${appName}, then try again.`,
        "elicitation_unsupported", invocationId ? { invocationId } : undefined);
  }

  /**
   * The question card a provider's form becomes. Only people answer it: an
   * agent answering its own tool's question would consent on nobody's behalf.
   * Answering wakes the assignee through the question-response outbox.
   */
  async function createElicitationCard(input: {
    companyId: string; issueId: string; agentId: string | null; appName: string;
    request: McpFormElicitation; idempotencyKey: string;
  }) {
    const built = buildElicitationQuestionSet({ appName: input.appName, request: input.request });
    if (!built.ok) throw elicitationRefusedError(input.appName, built);
    return interactions.create(
      { id: input.issueId, companyId: input.companyId },
      {
        kind: "ask_user_questions",
        idempotencyKey: input.idempotencyKey,
        title: built.questionSet.title,
        summary: built.questionSet.description,
        continuationPolicy: "wake_assignee",
        resolverPolicy: "human_only",
        payload: { version: 1, supersedeOnUserComment: false, questionSet: built.questionSet },
      },
      { agentId: input.agentId },
      // Each provider question is independent: a new one must never expire
      // another that is still waiting, which would read as a decline.
      { supersedePendingSiblingInteractions: false, allowAgentHumanOnlyQuestion: true },
    );
  }

  /** What the agent reads while a person has the app's question. */
  function elicitationWaitError(appName: string, details: Record<string, unknown>) {
    return new ToolGatewayHttpError(
      409,
      `${appName} asked a question, and it is waiting for a person in the task chat. Paperclip wakes you when it is answered; then call this tool again with the same arguments to continue. Don't ask the question yourself.`,
      "elicitation_required",
      details,
    );
  }

  async function markInvocationAwaitingElicitation(invocationId: string) {
    await db.update(toolInvocations).set({
      status: "awaiting_approval",
      errorCode: "elicitation_required",
      errorMessage: "The app asked a question; Paperclip put it in the task chat for a person to answer.",
      updatedAt: new Date(),
    }).where(eq(toolInvocations.id, invocationId));
  }

  /** Record that the call stopped for a person's answer, then end it. */
  async function stopForElicitation(input: {
    session: ToolGatewaySession; tool: ToolGatewayDescriptor; invocationId: string;
    appName: string; interactionIds: string[]; requests: McpFormElicitation[];
  }): Promise<never> {
    await markInvocationAwaitingElicitation(input.invocationId);
    await writeToolCallEvent({
      invocationId: input.invocationId,
      session: input.session,
      eventType: "call_failed",
      outcome: "pending",
      toolName: input.tool.name,
      policyDecision: "defer_runtime",
      reasonCode: "elicitation_required",
      metadata: {
        interactionId: input.interactionIds[0] ?? null,
        interactionIds: input.interactionIds,
        // The question's words and shape, never an answer.
        elicitation: input.requests.map((request) => ({ message: request.message, requestedSchema: request.requestedSchema })),
      },
      tool: input.tool,
    });
    await writeAudit({
      session: input.session,
      companyId: input.session.companyId,
      agentId: input.session.agentId,
      runId: input.session.runId,
      issueId: input.session.issueId,
      action: "tool_gateway.elicitation_requested",
      details: {
        invocationId: input.invocationId,
        interactionId: input.interactionIds[0] ?? null,
        interactionIds: input.interactionIds,
        decision: "defer_runtime",
        reasonCode: "elicitation_required",
        tool: input.tool.name,
        ...toolAuditMetadata(input.tool),
      },
    });
    throw elicitationWaitError(input.appName, {
      invocationId: input.invocationId,
      interactionId: input.interactionIds[0] ?? null,
      interactionIds: input.interactionIds,
      tool: input.tool.name,
    });
  }

  /**
   * A provider question with no way to send an answer back (a vendor result
   * shape, or an MCP Task's question shown inline). The card is shown and the
   * call ends; answering wakes the agent.
   */
  async function requestElicitationForRecordedToolCall(input: {
    session: ToolGatewaySession;
    tool: ToolGatewayDescriptor;
    invocationId: string;
    request: McpElicitationRequest;
    /** One card per provider input request; defaults to one per call. */
    idempotencyKey?: string;
    connectionId?: string | null;
  }): Promise<never> {
    if (!input.session.issueId) {
      throw new ToolGatewayHttpError(
        409,
        "MCP elicitation is not supported for non-interactive gateway clients",
        "elicitation_not_supported",
        { invocationId: input.invocationId, tool: input.tool.name },
      );
    }
    const appName = await elicitationAppName(input.session.companyId, input.connectionId ?? input.tool.connectionId, input.tool);
    const interaction = await createElicitationCard({
      companyId: input.session.companyId, issueId: input.session.issueId, agentId: input.session.agentId,
      appName, request: input.request,
      idempotencyKey: input.idempotencyKey ?? `mcp-elicitation:${input.invocationId}`,
    });
    return stopForElicitation({
      session: input.session, tool: input.tool, invocationId: input.invocationId,
      appName, interactionIds: [interaction.id], requests: [input.request],
    });
  }

  /** How long a question round can wait for its answers before the call starts over. */
  const MCP_ELICITATION_TTL_MS = 24 * 60 * 60_000;
  /** Open question rounds per task; more is a clear stop, never a wall of cards. */
  const MCP_ELICITATION_MAX_OPEN_ROUNDS = 10;
  type McpElicitationRow = typeof toolMcpElicitations.$inferSelect;
  type McpElicitationCall = {
    session: ToolGatewaySession & { issueId: string };
    tool: ToolGatewayDescriptor;
    connectionId: string;
    grantId: string;
    /** Keyed identity of the call, including forwarded routing headers; only the same call collects its round. */
    callIdentity: string;
    /** Keyed identity of the full arguments, checked before a keyed retry runs again. */
    argumentsIdentity: string;
    appName: string;
  };
  const mcpElicitationScope = (row: Pick<McpElicitationRow, "companyId" | "connectionId">) => ({ companyId: row.companyId, connectionId: row.connectionId });
  const mcpElicitationCallIdentity = (continuationKey: string, routingIdentity: string) =>
    createHmac("sha256", mcpTaskSecret()).update("paperclip:mcp-elicitation-call:v1\0").update(continuationKey).update("\0").update(routingIdentity).digest("hex");
  const mcpElicitationCardKey = (roundId: string, key: string) =>
    `mcp-elicit:${roundId}:${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;

  /**
   * Save a round of form questions, then put each on a card, then end the
   * call. The round is saved first: a crash before a card exists is repaired
   * on the next call, which makes the missing card under the same key.
   * Forms are checked before anything is saved or shown.
   */
  async function askElicitationRound(call: McpElicitationCall, input: {
    invocationId: string;
    era: "modern" | "legacy";
    requestState: string | null;
    forms: Array<{ key: string; request: McpFormElicitation }>;
    /** An answered round this call just sent: spent in the same transaction that saves the next one. */
    spend?: { row: McpElicitationRow; responses: Record<string, McpElicitationResponse> };
  }): Promise<never> {
    const { session } = call;
    // The app already has the answered round's answers, even if this next one is refused.
    const spendFirst = async () => { if (input.spend) await settleElicitationRound(input.spend.row, call, input.spend.responses, input.invocationId); };
    for (const form of input.forms) {
      const built = buildElicitationQuestionSet({ appName: call.appName, request: form.request });
      if (!built.ok) {
        await spendFirst();
        await writeAudit({
          session, companyId: session.companyId, agentId: session.agentId, runId: session.runId, issueId: session.issueId,
          action: "tool_gateway.elicitation_refused",
          details: {
            invocationId: input.invocationId, tool: call.tool.name, reason: built.reason,
            ...(built.reason === "sensitive" ? { fields: built.fields.slice(0, 10) } : {}),
          },
        });
        throw elicitationRefusedError(call.appName, built, input.invocationId);
      }
    }
    if (input.forms.length > MCP_ELICITATION_MAX_FORMS_PER_ROUND) {
      await spendFirst();
      throw elicitationRefusedError(call.appName, { reason: "unsupported" }, input.invocationId);
    }
    const [open] = await db.select({ count: sql<number>`count(*)::int` }).from(toolMcpElicitations).where(and(
      eq(toolMcpElicitations.companyId, session.companyId), eq(toolMcpElicitations.issueId, session.issueId),
      eq(toolMcpElicitations.status, "waiting"), gt(toolMcpElicitations.expiresAt, new Date()),
      // The answered round this one replaces is not counted: it is spent as this is saved.
      ...(input.spend ? [ne(toolMcpElicitations.id, input.spend.row.id)] : []),
    ));
    if ((open?.count ?? 0) >= MCP_ELICITATION_MAX_OPEN_ROUNDS) {
      await spendFirst();
      throw new ToolGatewayHttpError(409,
        `This task already has ${MCP_ELICITATION_MAX_OPEN_ROUNDS} app questions waiting for a person. Wait for those to be answered before trying again.`,
        "elicitation_limit_reached", { invocationId: input.invocationId });
    }
    // One waiting round per call (per question for older servers, which ask
    // one at a time): two matching calls at once share one set of cards.
    const dedupeKey = createHash("sha256").update(JSON.stringify([
      input.era, call.connectionId, call.grantId, call.callIdentity,
      ...(input.era === "legacy" ? input.forms.map((form) => elicitationQuestionHash(form.request)) : []),
    ])).digest("hex");
    let row: McpElicitationRow | undefined;
    for (let attempt = 0; attempt < 2 && !row; attempt += 1) {
      const id = randomUUID();
      const questions: McpElicitationRow["questions"] = input.forms.map((form) => ({
        key: form.key, questionHash: elicitationQuestionHash(form.request), cardKey: mcpElicitationCardKey(id, form.key),
        message: form.request.message, requestedSchema: form.request.requestedSchema,
      }));
      // The answered round is spent only together with saving the next one,
      // so a stop between the two never loses the way to continue.
      // If saving fails, the answered round is released, not left held, so the next call sends it again.
      [row] = await db.transaction(async (tx) => {
        if (input.spend && attempt === 0) {
          await tx.update(toolMcpElicitations).set({ status: "sent", sentAt: new Date(), claimedUntil: null, updatedAt: new Date() })
            .where(eq(toolMcpElicitations.id, input.spend.row.id));
        }
        return tx.insert(toolMcpElicitations).values({
        id, companyId: session.companyId, issueId: session.issueId, agentId: session.agentId, runId: session.runId,
        invocationId: input.invocationId, connectionId: call.connectionId, grantId: call.grantId,
        catalogToolName: call.tool.name, callIdentity: call.callIdentity, argumentsIdentity: call.argumentsIdentity,
        dedupeKey, era: input.era,
        sealedRequestState: input.requestState === null ? null
          : sealElicitationState(mcpTaskSecret(), { companyId: session.companyId, connectionId: call.connectionId }, input.requestState),
        questions, status: "waiting", expiresAt: new Date(Date.now() + MCP_ELICITATION_TTL_MS),
      }).onConflictDoNothing().returning();
      }).catch(async (error: unknown) => {
        if (input.spend) await releaseElicitationRound(input.spend.row).catch(() => undefined);
        throw error;
      });
      if (input.spend && attempt === 0) await writeElicitationSentAudit(input.spend.row, call, input.spend.responses, input.invocationId);
      if (row) break;
      // Another matching call saved the round first: show its cards. An
      // expired one is ended so this call can save a fresh round.
      const [existing] = await db.select().from(toolMcpElicitations).where(and(
        eq(toolMcpElicitations.companyId, session.companyId), eq(toolMcpElicitations.issueId, session.issueId),
        eq(toolMcpElicitations.dedupeKey, dedupeKey), eq(toolMcpElicitations.status, "waiting"),
      )).limit(1);
      if (existing && existing.expiresAt > new Date()) row = existing;
      else if (existing) await expireElicitationRound(existing, call);
    }
    if (!row) throw elicitationWaitError(call.appName, { invocationId: input.invocationId, tool: call.tool.name });
    const cards = await ensureElicitationCards(row, call);
    return stopForElicitation({
      session, tool: call.tool, invocationId: input.invocationId, appName: call.appName,
      interactionIds: cards.map((card) => card.id), requests: input.forms.map((form) => form.request),
    });
  }

  /**
   * The round's cards, found by their keys. A card that is missing (the
   * process stopped between saving the round and showing it) is made now
   * under the same key, so a question is never lost or shown twice.
   */
  async function ensureElicitationCards(row: McpElicitationRow, call: McpElicitationCall) {
    const keys = row.questions.map((question) => question.cardKey);
    const found = keys.length ? await db.select({
      id: issueThreadInteractions.id, idempotencyKey: issueThreadInteractions.idempotencyKey,
      status: issueThreadInteractions.status, result: issueThreadInteractions.result, payload: issueThreadInteractions.payload,
    }).from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.companyId, row.companyId), eq(issueThreadInteractions.issueId, row.issueId),
      inArray(issueThreadInteractions.idempotencyKey, keys),
    )) : [];
    const cards: Array<{ id: string; status: string; result: unknown; payload: unknown }> = [];
    let made = false;
    for (const question of row.questions) {
      let card: { id: string; status: string; result: unknown; payload: unknown } | undefined =
        found.find((candidate) => candidate.idempotencyKey === question.cardKey);
      if (!card) {
        const created = await createElicitationCard({
          companyId: row.companyId, issueId: row.issueId, agentId: row.agentId, appName: call.appName,
          request: { message: question.message, requestedSchema: question.requestedSchema }, idempotencyKey: question.cardKey,
        });
        card = { id: created.id, status: created.status, result: created.result ?? null, payload: created.payload };
        made = true;
      }
      cards.push(card);
    }
    if (made || row.questions.some((question, index) => question.interactionId !== cards[index]!.id)) {
      const questions = row.questions.map((question, index) => ({ ...question, interactionId: cards[index]!.id }));
      await db.update(toolMcpElicitations).set({ questions, updatedAt: new Date() }).where(eq(toolMcpElicitations.id, row.id));
      row.questions = questions;
    }
    return cards;
  }

  /** The card's answer for each question of a round; null while any waits. */
  async function elicitationRoundResponses(row: McpElicitationRow, call: McpElicitationCall) {
    const cards = await ensureElicitationCards(row, call);
    const responses: Record<string, McpElicitationResponse> = {};
    for (const [index, question] of row.questions.entries()) {
      const response = elicitationResponseForCard({ message: question.message, requestedSchema: question.requestedSchema }, cards[index]);
      if (!response) return null;
      responses[question.key] = response;
    }
    return responses;
  }


  /** End a round nobody answered in time; its cards are withdrawn so nobody answers a dead question. */
  async function expireElicitationRound(row: McpElicitationRow, call: McpElicitationCall) {
    const [expired] = await db.update(toolMcpElicitations).set({ status: "expired", claimedUntil: null, updatedAt: new Date() })
      .where(and(eq(toolMcpElicitations.id, row.id), eq(toolMcpElicitations.status, "waiting"))).returning({ id: toolMcpElicitations.id });
    if (!expired) return;
    for (const question of row.questions) {
      if (!question.interactionId) continue;
      await interactions.withdrawInteraction({ id: row.issueId, companyId: row.companyId }, question.interactionId,
        { reason: "The app's question expired before it was answered." }, { agentId: row.agentId, runId: call.session.runId })
        .catch(() => undefined);
    }
    await writeAudit({
      session: call.session, companyId: row.companyId, agentId: call.session.agentId, runId: call.session.runId, issueId: row.issueId,
      action: "tool_gateway.elicitation_expired",
      details: { roundId: row.id, invocationId: row.invocationId, tool: row.catalogToolName },
    });
  }

  /**
   * The waiting round for this exact call. Before every card is resolved the
   * call stops again without contacting the app. Once they are, the round is
   * claimed (so two repeated calls never both send) and its answers returned.
   */
  async function collectElicitationRound(call: McpElicitationCall, input: {
    invocationId: string; era: "modern" | "legacy"; questionHash?: string; claimMs: number;
  }): Promise<{ row: McpElicitationRow; requestState: string | null; responses: Record<string, McpElicitationResponse> } | null> {
    const { session } = call;
    const rows = await db.select().from(toolMcpElicitations).where(and(
      eq(toolMcpElicitations.companyId, session.companyId), eq(toolMcpElicitations.issueId, session.issueId),
      eq(toolMcpElicitations.connectionId, call.connectionId), eq(toolMcpElicitations.grantId, call.grantId),
      eq(toolMcpElicitations.callIdentity, call.callIdentity), eq(toolMcpElicitations.era, input.era),
      eq(toolMcpElicitations.status, "waiting"),
    )).orderBy(desc(toolMcpElicitations.createdAt)).limit(MCP_ELICITATION_MAX_OPEN_ROUNDS);
    const now = new Date();
    for (const row of rows) {
      if (input.questionHash && !row.questions.some((question) => question.questionHash === input.questionHash)) continue;
      if (row.expiresAt <= now) { await expireElicitationRound(row, call); continue; }
      const responses = await elicitationRoundResponses(row, call);
      if (!responses) {
        await markInvocationAwaitingElicitation(input.invocationId);
        throw elicitationWaitError(call.appName, {
          invocationId: input.invocationId, interactionId: row.questions[0]?.interactionId ?? null,
          interactionIds: row.questions.map((question) => question.interactionId).filter(Boolean), tool: call.tool.name,
        });
      }
      const [claimed] = await db.update(toolMcpElicitations)
        .set({ claimedUntil: new Date(Date.now() + input.claimMs), updatedAt: new Date() })
        .where(and(eq(toolMcpElicitations.id, row.id), eq(toolMcpElicitations.status, "waiting"),
          or(isNull(toolMcpElicitations.claimedUntil), lt(toolMcpElicitations.claimedUntil, new Date()))))
        .returning();
      if (!claimed) {
        // Another call is sending these answers right now.
        await markInvocationAwaitingElicitation(input.invocationId);
        throw elicitationWaitError(call.appName, { invocationId: input.invocationId, tool: call.tool.name });
      }
      const requestState = claimed.sealedRequestState === null ? null
        : openElicitationState(mcpTaskSecret(), mcpElicitationScope(claimed), claimed.sealedRequestState);
      if (claimed.sealedRequestState !== null && requestState === null) {
        // Not readable here (a rotated secret): start over rather than send a guess.
        await db.update(toolMcpElicitations).set({ status: "expired", claimedUntil: null, updatedAt: new Date() }).where(eq(toolMcpElicitations.id, claimed.id));
        return null;
      }
      return { row: claimed, requestState, responses };
    }
    return null;
  }

  /** The round's answers reached the app and the call finished: it is spent. */
  async function settleElicitationRound(row: McpElicitationRow, call: McpElicitationCall, responses: Record<string, McpElicitationResponse>, invocationId: string) {
    await db.update(toolMcpElicitations).set({ status: "sent", sentAt: new Date(), claimedUntil: null, updatedAt: new Date() })
      .where(eq(toolMcpElicitations.id, row.id));
    await writeElicitationSentAudit(row, call, responses, invocationId);
  }

  async function writeElicitationSentAudit(row: McpElicitationRow, call: McpElicitationCall, responses: Record<string, McpElicitationResponse>, invocationId: string) {
    await writeAudit({
      session: call.session, companyId: row.companyId, agentId: call.session.agentId, runId: call.session.runId, issueId: row.issueId,
      action: "tool_gateway.elicitation_sent",
      details: {
        roundId: row.id, invocationId, askedInvocationId: row.invocationId, tool: row.catalogToolName,
        // Which kind of answer went back, never what the person wrote.
        responses: Object.values(responses).map((response) => response.action),
      },
    });
  }

  /** The app did not finish with these answers: the next identical call uses them again. */
  async function releaseElicitationRound(row: McpElicitationRow) {
    await db.update(toolMcpElicitations).set({ claimedUntil: null, updatedAt: new Date() })
      .where(and(eq(toolMcpElicitations.id, row.id), eq(toolMcpElicitations.status, "waiting")));
  }

  /**
   * A keyed retry of a call that stopped for an app's question runs again only
   * when it is the same request: same tool and full arguments as the round.
   */
  async function elicitationRetryMatches(companyId: string, invocationId: string, toolName: string, parameters: unknown) {
    const [row] = await db.select({ id: toolMcpElicitations.id }).from(toolMcpElicitations).where(and(
      eq(toolMcpElicitations.companyId, companyId), eq(toolMcpElicitations.invocationId, invocationId),
      eq(toolMcpElicitations.catalogToolName, toolName), eq(toolMcpElicitations.argumentsIdentity, mcpTaskArgumentsIdentity(parameters)),
      eq(toolMcpElicitations.status, "waiting"),
    )).limit(1);
    return Boolean(row);
  }

  function normalizeMcpContent(content: unknown): string {
    if (!Array.isArray(content)) throw malformedRemoteMcpResponse();
    return content
      .map((item) => {
        const record = asRecord(item);
        if (!record || typeof record.type !== "string")
          throw malformedRemoteMcpResponse();
        if (record.type === "text") {
          if (typeof record.text !== "string")
            throw malformedRemoteMcpResponse();
          return record.text;
        }
        return JSON.stringify(record);
      })
      .join("\n");
  }

  const mcpResultMetaByResult = new WeakMap<object, Record<string, unknown>>();

  /** The provider `_meta` of a normalized MCP result, redacted, for MCP Apps views only. */
  async function redactedMcpResultMeta(result: unknown): Promise<Record<string, unknown> | undefined> {
    const meta = result && typeof result === "object" ? mcpResultMetaByResult.get(result) : undefined;
    if (!meta) return undefined;
    const validation = await validateToolContent({ value: meta, direction: "result", sensitiveMode: "redact", promptInjectionMode: "ignore" });
    return asRecord(validation.auditValue) ?? undefined;
  }

  function normalizeMcpToolResult(
    result: unknown,
    transport: "mcp_http" | "local_stdio" | "cognee_cloud" = "mcp_http",
    spawnedLocalProcess = false,
    sourceTemplateKey?: string | null,
    githubContext?: {
      connectionMethodKey?: unknown;
      githubGrant?: GitHubAccessSnapshot | null;
      toolName?: string;
      parameters?: unknown;
    },
  ) {
    const record = asRecord(result);
    if (!record) throw malformedRemoteMcpResponse();
    const providerContent = normalizeMcpContent(record.content);
    const githubFailure = record.isError === true
      ? githubAccessError(sourceTemplateKey, providerContent, githubContext) : null;
    const googleWorkspacePermissionDenied =
      record.isError === true &&
      (sourceTemplateKey === "gmail" ||
        sourceTemplateKey?.startsWith("google-") === true) &&
      /caller does not have permission/i.test(providerContent);
    const content = googleWorkspacePermissionDenied
      ? "Google rejected this call. Google's Workspace MCP servers accept only an OAuth client marked \"Use this client for an AI-powered agent\" in the Google Cloud console, from a project with the service's MCP API enabled. Ask the admin who set up the Google connection to check both, then reconnect and try again."
      : providerContent;
    const normalized = {
      content,
      data: {
        content: record.content,
        structuredContent: record.structuredContent ?? null,
        isError: record.isError === true,
        transport,
        spawnedLocalProcess,
      },
      ...(record.isError === true
        ? { error: "MCP tool returned an error result", ...githubFailure }
        : {}),
    };
    // `_meta` is for MCP Apps views only. It rides beside the result, never in
    // it, so no agent-facing path can return it.
    const meta = asRecord(record._meta);
    if (meta) mcpResultMetaByResult.set(normalized, meta);
    return normalized;
  }

  // ── MCP Tasks (io.modelcontextprotocol/tasks) ─────────────────────────────
  // A provider may answer tools/call with a durable task. The live call waits
  // on it up to the normal tool timeout; past that the row keeps it, background
  // work keeps polling, and the same call (same request, grant, and agent)
  // attaches to it instead of starting the work again. One owner at a time
  // holds a task (a lease): a live call or the background worker.
  type McpTaskRow = typeof toolMcpTasks.$inferSelect;
  type McpTaskWake = (task: {
    companyId: string; agentId: string; issueId: string; taskRecordId: string; toolName: string; status: string;
    /** Distinct per reason, so one wake is requested per settlement or new question. */
    wakeKey: string;
  }) => Promise<void>;
  /** A call that ended with one of these may attach to its task on a retry with the same key. */
  const MCP_TASK_RETRY_CODES = new Set(["provider_task_pending", "provider_interaction_required", "provider_input_required", "elicitation_required"]);
  /** How long a settled task waits for the agent's run to end before a wake is reconsidered. */
  const MCP_TASK_WAKE_RECHECK_MS = 2 * 60_000;
  /** How long a settled, undelivered task can still be collected by the same call. */
  const MCP_TASK_SETTLED_ATTACH_MS = 60 * 60_000;
  /** A completed result is held for the call recording it; if that call dies, the task is collectable again after this. */
  const MCP_TASK_DELIVERY_LEASE_MS = 2 * 60_000;
  /** The background worker's hold on a task, and its bound on one provider request. */
  const MCP_TASK_WORKER_LEASE_MS = 60_000;
  const MCP_TASK_WORKER_REQUEST_MS = 30_000;
  /** At most this many wakes per task for new input requests, this far apart. */
  const MCP_TASK_MAX_INPUT_WAKES = 3;
  const MCP_TASK_INPUT_WAKE_SPACING_MS = 30 * 60_000;
  /** At most this many question cards per task, whatever keys the provider sends. */
  const MCP_TASK_MAX_CARDS = 10;
  /** Provider-chosen keys kept per task; older ones drop off first. */
  const boundedMcpTaskKeys = (keys: Iterable<string>) => [...new Set(keys)].slice(-64);
  const mcpTaskSecret = () => options.toolActionSigningSecret?.trim() || resolveToolActionSigningSecret();
  /** The experimental setting (default off). Off: the extension is never declared and nothing about tasks runs. */
  const mcpTasksEnabled = async () => (await instanceSettingsService(db).getExperimental().catch(() => null))?.enableMcpTasks === true;
  const mcpTaskScope = (row: Pick<McpTaskRow, "companyId" | "connectionId">) => ({ companyId: row.companyId, connectionId: row.connectionId });
  const mcpTaskInputKey = (row: McpTaskRow, key: string) =>
    `mcp-task-input:${row.id}:${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
  const mcpTaskArgumentsIdentity = (parameters: unknown) => toolRequestIdentityHash(parameters ?? {}, options.toolActionSigningSecret);

  function mcpTaskPendingError() {
    return new ToolGatewayHttpError(504,
      "The app is still working on this. Paperclip keeps track of it: call this tool again with the same arguments to get the result. Changing the arguments starts the work over.",
      "provider_task_pending");
  }
  function mcpTaskExpiredError() {
    return new ToolGatewayHttpError(410,
      "The app no longer has this action's result: it expired or was removed. Run the action again to start it over.",
      "provider_task_expired");
  }
  function mcpTaskCancelledError(byRun = false) {
    return new ToolGatewayHttpError(409, byRun
      ? "The run was stopped, so Paperclip asked the app to cancel this action."
      : "This action was cancelled before it finished. Run it again if it is still needed.",
    "provider_task_cancelled");
  }
  function mcpTaskFailedError(error: McpTaskState["error"]) {
    const detail = error?.message ? redactSensitiveText(error.message).replace(/\s+/g, " ").trim().slice(0, 500) : "";
    return new ToolGatewayHttpError(502, detail ? `The app reported that this action failed: ${detail}` : "The app reported that this action failed.",
      "provider_task_failed", { code: error?.code ?? null });
  }
  function mcpTaskNeedsInputError() {
    return new ToolGatewayHttpError(409,
      "This app needs information Paperclip can't collect yet. Complete the step in the app, then call this tool again with the same arguments.",
      "provider_input_required");
  }

  function mcpTaskTransport(input: {
    protocolVersion: string;
    headers: (forceRefresh: boolean) => Promise<Record<string, string>>;
    refreshable: boolean;
    send: (init: RequestInit) => Promise<Response>;
  }): McpTaskTransport {
    const withVersion = async (forceRefresh: boolean) => ({ ...(await input.headers(forceRefresh)), "MCP-Protocol-Version": input.protocolVersion });
    return {
      headers: () => withVersion(false),
      ...(input.refreshable ? { refreshHeaders: () => withVersion(true) } : {}),
      send: input.send,
      maxBytes: MAX_REMOTE_MCP_RESPONSE_BYTES,
    };
  }

  /**
   * Update a task row. With `owner`, the write applies only while that owner
   * still holds the task; the result says whether it did.
   */
  async function updateMcpTask(row: McpTaskRow, patch: Partial<typeof toolMcpTasks.$inferInsert>, opts: { notify?: boolean; owner?: string } = {}) {
    const write = async (tx: Db) => {
      if (opts.notify) await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpTasks);
      const [updated] = await tx.update(toolMcpTasks).set({ ...patch, updatedAt: new Date() })
        .where(and(
          eq(toolMcpTasks.id, row.id), eq(toolMcpTasks.companyId, row.companyId),
          ...(opts.owner ? [eq(toolMcpTasks.leaseOwner, opts.owner)] : []),
        )).returning();
      if (updated) Object.assign(row, updated);
      return Boolean(updated);
    };
    return opts.notify ? db.transaction(async (tx) => write(tx as unknown as Db)) : write(db);
  }

  /** Take an undelivered task for `owner` unless someone else holds it. */
  async function claimMcpTask(row: McpTaskRow, owner: string, leaseMs: number, patch: Partial<typeof toolMcpTasks.$inferInsert> = {}) {
    const now = new Date();
    const [claimed] = await db.update(toolMcpTasks).set({ ...patch, leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + leaseMs), updatedAt: now })
      .where(and(
        eq(toolMcpTasks.id, row.id), eq(toolMcpTasks.companyId, row.companyId), isNull(toolMcpTasks.deliveredAt),
        or(isNull(toolMcpTasks.leaseExpiresAt), lte(toolMcpTasks.leaseExpiresAt, now), eq(toolMcpTasks.leaseOwner, owner)),
      )).returning();
    return claimed ?? null;
  }

  function mcpTaskStatePatch(row: McpTaskRow, state: McpTaskState): Partial<typeof toolMcpTasks.$inferInsert> {
    return {
      status: state.status,
      lastPolledAt: new Date(),
      pollFailures: 0,
      ...(state.pollIntervalMs !== null ? { pollIntervalMs: state.pollIntervalMs } : {}),
      // The TTL may change over a task's life; it counts from creation, and
      // the seven-day cap counts from when Paperclip first saw the task.
      ...(state.ttlMs !== null && state.ttlMs !== row.ttlMs
        ? { ttlMs: state.ttlMs, expiresAt: mcpTaskExpiresAt({ createdAt: state.createdAt ?? row.createdAt, ttlMs: state.ttlMs }, Date.now(), row.createdAt) }
        : {}),
    };
  }

  /** Mark a task finished and release it. `delivered` when this call reported the outcome. */
  function settleMcpTask(row: McpTaskRow, status: McpTaskRecordStatus, input: { errorCode?: string | null; delivered?: boolean; invocationId?: string; owner?: string } = {}) {
    return updateMcpTask(row, {
      status, nextPollAt: null, leaseExpiresAt: null, leaseOwner: null, errorCode: input.errorCode ?? null,
      ...(input.delivered ? { deliveredAt: new Date() } : {}),
      ...(input.invocationId ? { lastInvocationId: input.invocationId } : {}),
    }, { owner: input.owner });
  }

  /** Hand a task the live call stopped waiting on to background polling. */
  function releaseMcpTask(row: McpTaskRow, owner: string) {
    return updateMcpTask(row, {
      leaseExpiresAt: null, leaseOwner: null,
      nextPollAt: new Date(Date.now() + backgroundPollDelayMs({ pollIntervalMs: row.pollIntervalMs, status: row.status as McpTaskRecordStatus })),
    }, { notify: true, owner });
  }

  /**
   * Record that the call `invocationId` has recorded a task's result. Until
   * then a completed task stays collectable, so a crash between reading the
   * result and recording it loses nothing.
   */
  async function markMcpTaskDelivered(companyId: string, invocationId: string) {
    await db.update(toolMcpTasks).set({ deliveredAt: new Date(), nextPollAt: null, leaseExpiresAt: null, leaseOwner: null, updatedAt: new Date() })
      .where(and(eq(toolMcpTasks.companyId, companyId), eq(toolMcpTasks.lastInvocationId, invocationId), isNull(toolMcpTasks.deliveredAt)));
  }

  async function createMcpTaskRecord(input: {
    session: ToolGatewaySession;
    connection: typeof toolConnections.$inferSelect;
    grant: typeof connectionGrants.$inferSelect;
    catalogToolName: string;
    invocationId: string;
    requestHash: string;
    argumentsIdentity: string;
    endpointHash: string;
    callerHeaders: Record<string, string>;
    protocolVersion: string;
    state: McpTaskState;
    owner: string;
    leaseMs: number;
  }): Promise<McpTaskRow> {
    const secret = mcpTaskSecret();
    const scope = mcpTaskScope({ companyId: input.connection.companyId, connectionId: input.connection.id });
    const providerTaskIdHash = mcpTaskIdIndex(secret, scope, input.state.taskId);
    // The person whose grant applied: carried by the session, or by its run.
    const [run] = !input.session.responsibleUserId && input.session.runId
      ? await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, input.session.runId), eq(heartbeatRuns.companyId, input.session.companyId))).limit(1)
      : [];
    const responsibleUserId = input.session.createdByUserId ?? input.session.responsibleUserId ?? run?.responsibleUserId ?? null;
    const now = Date.now();
    const inserted = await db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpTasks);
      const [row] = await tx.insert(toolMcpTasks).values({
        companyId: input.connection.companyId,
        invocationId: input.invocationId,
        lastInvocationId: input.invocationId,
        connectionId: input.connection.id,
        grantId: input.grant.id,
        agentId: input.session.agentId,
        issueId: input.session.issueId,
        runId: input.session.runId,
        actorType: input.session.actorType ?? "agent",
        actorId: input.session.actorId ?? null,
        responsibleUserId,
        createdByUserId: input.session.createdByUserId ?? null,
        identityContextId: input.session.identityContextId ?? null,
        catalogToolName: input.catalogToolName,
        requestHash: input.requestHash,
        argumentsIdentity: input.argumentsIdentity,
        endpointHash: input.endpointHash,
        sealedCallerHeaders: Object.keys(input.callerHeaders).length ? sealMcpTaskId(secret, scope, JSON.stringify(input.callerHeaders)) : null,
        protocolVersion: input.protocolVersion,
        sealedProviderTaskId: sealMcpTaskId(secret, scope, input.state.taskId),
        providerTaskIdHash,
        status: input.state.status,
        pollIntervalMs: input.state.pollIntervalMs,
        ttlMs: input.state.ttlMs,
        expiresAt: mcpTaskExpiresAt(input.state, now),
        nextPollAt: new Date(now + backgroundPollDelayMs({ pollIntervalMs: input.state.pollIntervalMs, status: input.state.status })),
        leaseOwner: input.owner,
        leaseExpiresAt: new Date(now + input.leaseMs),
      }).onConflictDoNothing().returning();
      return row;
    });
    if (inserted) {
      await writeAudit({
        session: input.session, companyId: input.session.companyId, agentId: input.session.agentId,
        runId: input.session.runId, issueId: input.session.issueId, action: "tool_gateway.task_started",
        details: { invocationId: input.invocationId, taskRecordId: inserted.id, connectionId: input.connection.id, tool: input.catalogToolName },
      });
      return inserted;
    }
    // A server that hands out a task it already gave Paperclip must have given
    // it for the same request and credentials; anything else is refused.
    const [existing] = await db.select().from(toolMcpTasks).where(and(
      eq(toolMcpTasks.companyId, input.connection.companyId), eq(toolMcpTasks.connectionId, input.connection.id),
      eq(toolMcpTasks.providerTaskIdHash, providerTaskIdHash)));
    if (!existing || existing.grantId !== input.grant.id || existing.requestHash !== input.requestHash) throw malformedRemoteMcpResponse();
    const claimed = await claimMcpTask(existing, input.owner, input.leaseMs, { lastInvocationId: input.invocationId, runId: input.session.runId });
    if (!claimed) throw mcpTaskPendingError();
    return claimed;
  }

  /** The forwarded caller headers a connection allows, normalized: they route a call, so they are part of a task's identity. */
  function mcpTaskCallerHeaders(connection: typeof toolConnections.$inferSelect, callerHeaders: ExecuteGatewayToolInput["callerHeaders"]) {
    const allowed = new Set(readHeaderPolicy(connection).passthroughAllowlist.map((name) => name.toLowerCase()));
    return Object.fromEntries(Object.entries(normalizeCallerHeaders(callerHeaders))
      .filter(([name]) => allowed.has(name.toLowerCase()))
      .map(([name, value]) => [name.toLowerCase(), value] as const)
      .sort(([a], [b]) => a.localeCompare(b)));
  }

  /** Undelivered, and still worth collecting: active, or settled recently. */
  const mcpTaskCollectable = () => and(
    isNull(toolMcpTasks.deliveredAt),
    // A settled task is collected soon after it settles; an old one is not
    // silently handed to what may be a deliberate new run of the same call.
    or(inArray(toolMcpTasks.status, ["working", "input_required"]), gt(toolMcpTasks.updatedAt, new Date(Date.now() - MCP_TASK_SETTLED_ATTACH_MS))),
  );

  /** An undelivered task this exact call already started, for this grant, agent, and task. */
  async function findAttachableMcpTask(input: {
    session: ToolGatewaySession; connectionId: string; grant: typeof connectionGrants.$inferSelect; requestHash: string; rowId?: string;
  }): Promise<McpTaskRow | null> {
    const opener = input.session.createdByUserId ?? null;
    const personalOwner = input.grant.kind === "user" ? input.grant.subjectUserId : null;
    const sameOpener = opener ? eq(toolMcpTasks.createdByUserId, opener) : isNull(toolMcpTasks.createdByUserId);
    const legacyForOwner = opener && opener === personalOwner ? isNull(toolMcpTasks.createdByUserId) : undefined;
    const [row] = await db.select().from(toolMcpTasks).where(and(
      eq(toolMcpTasks.companyId, input.session.companyId),
      ...(input.rowId ? [eq(toolMcpTasks.id, input.rowId)] : []),
      eq(toolMcpTasks.connectionId, input.connectionId),
      eq(toolMcpTasks.requestHash, input.requestHash),
      eq(toolMcpTasks.grantId, input.grant.id),
      ...(personalOwner ? [legacyForOwner ? or(sameOpener, legacyForOwner)! : sameOpener] : []),
      input.session.agentId ? eq(toolMcpTasks.agentId, input.session.agentId) : isNull(toolMcpTasks.agentId),
      input.session.issueId ? eq(toolMcpTasks.issueId, input.session.issueId) : isNull(toolMcpTasks.issueId),
      eq(toolMcpTasks.actorType, input.session.actorType ?? "agent"),
      input.session.actorId ? eq(toolMcpTasks.actorId, input.session.actorId) : isNull(toolMcpTasks.actorId),
      mcpTaskCollectable(),
    )).orderBy(
      desc(opener ? sql`${toolMcpTasks.createdByUserId} = ${opener}` : sql`${toolMcpTasks.createdByUserId} is null`),
      desc(toolMcpTasks.createdAt),
    ).limit(1);
    return row ?? null;
  }

  async function continuedMcpTask(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    requestHash: string,
  ): Promise<McpTaskRow | null> {
    if (session.createdByUserId || !session.runId || !session.agentId || !session.issueId) return null;
    const [run] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, session.runId), eq(heartbeatRuns.companyId, session.companyId))).limit(1);
    const taskRecordId = asRecord(asRecord(run?.contextSnapshot)?.toolTask)?.taskRecordId;
    if (typeof taskRecordId !== "string" || !taskRecordId) return null;
    const [row] = await db.select().from(toolMcpTasks).where(and(
      eq(toolMcpTasks.id, taskRecordId),
      eq(toolMcpTasks.companyId, session.companyId),
      eq(toolMcpTasks.connectionId, connection.id),
      eq(toolMcpTasks.requestHash, requestHash),
      eq(toolMcpTasks.agentId, session.agentId),
      eq(toolMcpTasks.issueId, session.issueId),
      isNotNull(toolMcpTasks.createdByUserId),
    )).limit(1);
    if (!row) return null;
    const [collectable] = await db.select({ id: toolMcpTasks.id }).from(toolMcpTasks)
      .where(and(eq(toolMcpTasks.id, row.id), mcpTaskCollectable())).limit(1);
    if (!collectable) throw mcpTaskExpiredError();
    return row;
  }

  /**
   * The task a keyed retry should collect, checked before the call changes
   * anything. A call interrupted mid-wait (a crash) left its invocation
   * executing with no error; that counts too. A different request under the
   * same key is a conflict and leaves the original retry intact.
   */
  async function mcpTaskForKeyedRetry(companyId: string, invocation: typeof toolInvocations.$inferSelect, current: {
    connectionId: string | null; argumentsIdentity: string; callerHeaders: ExecuteGatewayToolInput["callerHeaders"];
  }) {
    const interrupted = invocation.status === "executing" && !invocation.errorCode;
    if (!interrupted && (!invocation.errorCode || !MCP_TASK_RETRY_CODES.has(invocation.errorCode))) return null;
    const [row] = await db.select({ id: toolMcpTasks.id, companyId: toolMcpTasks.companyId, connectionId: toolMcpTasks.connectionId,
      argumentsIdentity: toolMcpTasks.argumentsIdentity, sealedCallerHeaders: toolMcpTasks.sealedCallerHeaders })
      .from(toolMcpTasks).where(and(
        eq(toolMcpTasks.companyId, companyId),
        or(eq(toolMcpTasks.invocationId, invocation.id), eq(toolMcpTasks.lastInvocationId, invocation.id)),
        mcpTaskCollectable(),
      )).orderBy(desc(toolMcpTasks.createdAt)).limit(1);
    if (!row) return null;
    // The forwarded routing headers (such as a tenant) must match too, checked
    // before anything changes so a mismatch leaves the original retry intact.
    const [connection] = await db.select().from(toolConnections)
      .where(and(eq(toolConnections.id, row.connectionId), eq(toolConnections.companyId, companyId))).limit(1);
    const stored = row.sealedCallerHeaders ? openMcpTaskId(mcpTaskSecret(), mcpTaskScope(row), row.sealedCallerHeaders) : "{}";
    const sameRouting = Boolean(connection) && stored !== null
      && JSON.stringify(mcpTaskCallerHeaders(connection!, current.callerHeaders)) === JSON.stringify(JSON.parse(stored));
    if (row.connectionId !== current.connectionId || row.argumentsIdentity !== current.argumentsIdentity || !sameRouting) {
      throw new ToolGatewayHttpError(409, "This idempotency key belongs to an earlier call with different arguments. Use a new key to start new work.", "idempotency_key_conflict");
    }
    return row.id;
  }

  type McpTaskInputPlan = {
    /** Responses ready to send with tasks/update. */
    responses: Record<string, unknown>;
    links: ToolUpstreamPending["links"];
    linkKeys: string[];
    linkMessage?: string;
    /** The first form still waiting for a person. */
    waitingForm?: { key: string; request: McpElicitationRequest; hasCard: boolean };
    unsupported: boolean;
  };

  /**
   * Decide what Paperclip can do with a task's input requests. URL requests
   * become the provider link a person opens; Paperclip never answers them, as
   * for a direct request. Form requests become a question card, and only a
   * person's answer on that card is sent back. Anything else needs the app.
   */
  async function planMcpTaskInput(row: McpTaskRow, state: McpTaskState, answered: ReadonlySet<string>): Promise<McpTaskInputPlan> {
    const plan: McpTaskInputPlan = { responses: {}, links: [], linkKeys: [], unsupported: false };
    for (const [key, request] of Object.entries(state.inputRequests ?? {})) {
      if (answered.has(key)) continue;
      const mode = request.params.mode;
      if (request.method === "elicitation/create" && mode === "url") {
        const checked = checkOAuthEndpointUrl(request.params.url);
        if (!checked.ok) return { ...plan, unsupported: true };
        if (!plan.links.some((link) => link.url === checked.url)) plan.links.push({ url: checked.url, host: checked.host });
        plan.linkKeys.push(key);
        if (!plan.linkMessage && typeof request.params.message === "string") plan.linkMessage = redactSensitiveText(request.params.message).slice(0, 4000);
        continue;
      }
      if (request.method !== "elicitation/create" || (mode !== undefined && mode !== "form") || !row.issueId) return { ...plan, unsupported: true };
      const form = {
        key,
        request: {
          message: stringValue(request.params.message) ?? "The app needs more information before it can continue.",
          requestedSchema: asRecord(request.params.requestedSchema),
          raw: request.params,
        },
      };
      // A secret or a shape the card can't show is never put on a card.
      if (!buildElicitationQuestionSet({ appName: "app", request: form.request }).ok) return { ...plan, unsupported: true };
      const [card] = await db.select({ status: issueThreadInteractions.status, result: issueThreadInteractions.result, payload: issueThreadInteractions.payload })
        .from(issueThreadInteractions).where(and(
          eq(issueThreadInteractions.companyId, row.companyId),
          eq(issueThreadInteractions.issueId, row.issueId),
          eq(issueThreadInteractions.idempotencyKey, mcpTaskInputKey(row, key)),
        )).limit(1);
      const response = elicitationResponseForCard(form.request, card);
      if (!response) { plan.waitingForm ??= { ...form, hasCard: Boolean(card) }; continue; }
      plan.responses[key] = response;
    }
    if (plan.links.length > MCP_MAX_INPUT_LINKS) plan.unsupported = true;
    return plan;
  }

  async function sendMcpTaskResponses(row: McpTaskRow, owner: string, session: ToolGatewaySession, transport: McpTaskTransport, taskId: string, plan: McpTaskInputPlan, answered: Set<string>, signal?: AbortSignal) {
    const keys = Object.keys(plan.responses);
    if (!keys.length) return;
    await sendMcpTaskRequest(transport, "tasks/update", { taskId, inputResponses: plan.responses }, signal);
    for (const key of keys) answered.add(key);
    await updateMcpTask(row, { answeredInputKeys: boundedMcpTaskKeys(answered) }, { owner });
    await writeAudit({
      session, companyId: row.companyId, agentId: row.agentId, runId: row.runId, issueId: row.issueId,
      action: "tool_gateway.task_input_sent",
      details: {
        invocationId: row.invocationId, taskRecordId: row.id, connectionId: row.connectionId, tool: row.catalogToolName,
        // Which kind of answer went back, never what the person wrote.
        responses: keys.map((key) => asRecord(plan.responses[key])?.action ?? null),
      },
    });
  }

  async function cancelMcpTaskRecord(row: McpTaskRow, owner: string, transport: McpTaskTransport | null, taskId: string | null, reason: "run_cancelled" | "issue_closed", session: ToolGatewaySession, delivered: boolean) {
    const acknowledged = transport && taskId ? await cancelMcpTask(transport, taskId) : false;
    await settleMcpTask(row, "cancelled", { errorCode: reason, delivered, owner });
    await writeAudit({
      session, companyId: row.companyId, agentId: row.agentId, runId: row.runId, issueId: row.issueId,
      action: "tool_gateway.task_cancelled",
      details: { invocationId: row.invocationId, taskRecordId: row.id, connectionId: row.connectionId, tool: row.catalogToolName, reason, acknowledged },
    });
  }

  /**
   * Wait on a task inside a live call that holds it (`owner`). Returns the
   * provider's final tool result, exactly what a synchronous call would have
   * returned, or throws the error the caller should see. The task stays
   * durable when the wait ends; a completed one stays collectable until the
   * caller records its result (markMcpTaskDelivered).
   */
  async function waitForMcpTask(wait: {
    row: McpTaskRow;
    owner: string;
    taskId: string;
    initial?: McpTaskState;
    session: ToolGatewaySession;
    tool: ToolGatewayDescriptor;
    invocationId: string;
    transport: McpTaskTransport;
    deadline: AbortSignal;
    runSignal?: AbortSignal;
    callerSignal?: AbortSignal;
    execution: RemoteHttpExecutionAudit;
  }): Promise<Record<string, unknown>> {
    const { row, owner } = wait;
    const stop = AbortSignal.any([wait.deadline, ...(wait.callerSignal ? [wait.callerSignal] : []), ...(wait.runSignal ? [wait.runSignal] : [])]);
    const answered = new Set(row.answeredInputKeys ?? []);
    const audit = { recordId: row.id, attached: !wait.initial, polls: 0, status: row.status };
    wait.execution.task = audit;
    const own = (patch: Partial<typeof toolMcpTasks.$inferInsert>) => updateMcpTask(row, patch, { owner });
    const settle = (status: McpTaskRecordStatus, errorCode?: string | null) =>
      settleMcpTask(row, status, { errorCode, delivered: true, invocationId: wait.invocationId, owner });
    const cancelForRun = async (): Promise<never> => {
      await cancelMcpTaskRecord(row, owner, wait.transport, wait.taskId, "run_cancelled", wait.session, true);
      throw mcpTaskCancelledError(true);
    };
    try {
      // Paperclip's own outcomes are reported as they are: an expired task is
      // gone, and a task Paperclip cancelled is never revived by a later poll.
      if (row.status === "expired") { await settle("expired", row.errorCode ?? "ttl_expired"); throw mcpTaskExpiredError(); }
      if (row.status === "cancelled") { await settle("cancelled", row.errorCode); throw mcpTaskCancelledError(row.errorCode === "run_cancelled"); }
      let delay = wait.initial?.status === "working" ? inlinePollDelayMs(row.pollIntervalMs) : 0;
      let failures = 0;
      for (;;) {
        if (delay > 0 && !(await waitForPoll(delay, stop))) {
          if (wait.runSignal?.aborted) return await cancelForRun();
          throw mcpTaskPendingError();
        }
        if (wait.runSignal?.aborted) return await cancelForRun();
        if (row.expiresAt.getTime() <= Date.now()) { await settle("expired", "ttl_expired"); throw mcpTaskExpiredError(); }
        let state: McpTaskState;
        try {
          state = await getMcpTask(wait.transport, wait.taskId, stop);
          audit.polls += 1;
          failures = 0;
        } catch (error) {
          if (wait.runSignal?.aborted) return await cancelForRun();
          if (stop.aborted) throw mcpTaskPendingError();
          if (error instanceof McpTaskRequestError && error.taskNotFound) { await settle("expired", "provider_task_unknown"); throw mcpTaskExpiredError(); }
          if (error instanceof ToolGatewayHttpError) throw error;
          // A transient failure: the task is still durable, so back off and
          // leave it to background polling if the app stays unreachable.
          failures += 1;
          await own({ pollFailures: row.pollFailures + 1 });
          if (failures >= 3) throw mcpTaskPendingError();
          delay = inlinePollDelayMs(row.pollIntervalMs) * 2 ** failures;
          continue;
        }
        // Losing the task to another owner (a long stall past the lease) ends this wait.
        if (!(await own(mcpTaskStatePatch(row, state)))) throw mcpTaskPendingError();
        audit.status = state.status;
        if (state.status === "completed") {
          // Held for this call until its result is recorded; not yet delivered.
          // If this process dies first, background work finds it when the hold
          // ends and wakes the agent to collect it.
          const holdUntil = new Date(Date.now() + MCP_TASK_DELIVERY_LEASE_MS);
          await own({ nextPollAt: holdUntil, errorCode: null, lastInvocationId: wait.invocationId, leaseExpiresAt: holdUntil });
          return state.result!;
        }
        if (state.status === "failed") { await settle("failed"); throw mcpTaskFailedError(state.error); }
        if (state.status === "cancelled") { await settle("cancelled"); throw mcpTaskCancelledError(); }
        if (state.status === "input_required") {
          const plan = await planMcpTaskInput(row, state, answered);
          if (plan.unsupported) throw mcpTaskNeedsInputError();
          try {
            await sendMcpTaskResponses(row, owner, wait.session, wait.transport, wait.taskId, plan, answered, stop);
          } catch (error) {
            if (error instanceof McpTaskRequestError && error.taskNotFound) { await settle("expired", "provider_task_unknown"); throw mcpTaskExpiredError(); }
            // Unsent answers stay unanswered and are sent on the next poll.
            if (stop.aborted) throw mcpTaskPendingError();
          }
          // A form counts as shown only once its card exists.
          if (plan.waitingForm && !plan.waitingForm.hasCard && row.issueId) {
            await createElicitationCard({
              companyId: row.companyId, issueId: row.issueId, agentId: row.agentId,
              appName: await elicitationAppName(row.companyId, row.connectionId, wait.tool),
              request: plan.waitingForm.request, idempotencyKey: mcpTaskInputKey(row, plan.waitingForm.key),
            });
          }
          const shown = [...plan.linkKeys, ...(plan.waitingForm ? [plan.waitingForm.key] : [])];
          if (shown.length) await own({ surfacedInputKeys: boundedMcpTaskKeys([...(row.surfacedInputKeys ?? []), ...shown]) });
          if (plan.links.length) {
            const pending: ToolUpstreamPending = { kind: "authorization", links: plan.links, ...(plan.linkMessage ? { message: plan.linkMessage } : {}) };
            await retainUpstreamHandoff(wait.invocationId, pending);
            throw new ToolGatewayHttpError(409,
              "Complete the provider's authorization or approval, then call this tool again with the same arguments to continue.",
              "provider_interaction_required", { upstreamPending: pending, invocationId: wait.invocationId });
          }
          if (plan.waitingForm) {
            await requestElicitationForRecordedToolCall({
              session: wait.session, tool: wait.tool, invocationId: wait.invocationId,
              request: plan.waitingForm.request, idempotencyKey: mcpTaskInputKey(row, plan.waitingForm.key),
              connectionId: row.connectionId,
            });
          }
        }
        delay = inlinePollDelayMs(row.pollIntervalMs);
      }
    } finally {
      if (!isMcpTaskTerminal(row.status as McpTaskRecordStatus)) await releaseMcpTask(row, owner);
    }
  }

  /** The credentials, endpoint, and identity a stored task was created with, if they all still hold. */
  async function storedMcpTaskContext(row: McpTaskRow): Promise<
    { session: ToolGatewaySession; transport: McpTaskTransport; taskId: string } | { closed: string }
  > {
    const taskId = openMcpTaskId(mcpTaskSecret(), mcpTaskScope(row), row.sealedProviderTaskId);
    if (!taskId) return { closed: "task_unreadable" };
    const [connection] = await db.select().from(toolConnections)
      .where(and(eq(toolConnections.id, row.connectionId), eq(toolConnections.companyId, row.companyId))).limit(1);
    if (!connection || !connection.enabled || connection.status !== "active" || connection.transport !== "mcp_remote") return { closed: "connection_unavailable" };
    const session: ToolGatewaySession = {
      id: `mcp-task:${row.id}`, token: "", companyId: row.companyId, agentId: row.agentId, runId: row.runId,
      issueId: row.issueId, projectId: null, actorType: row.actorType as ToolGatewaySession["actorType"], actorId: row.actorId,
      responsibleUserId: row.responsibleUserId, identityContextId: row.identityContextId,
      createdByUserId: row.createdByUserId ?? null,
      createdAt: new Date(), expiresAt: new Date(Date.now() + 5 * 60_000),
    };
    // The same access check a live call makes, as the same caller: audience,
    // delegation, and the grant itself. Removing any of them stops the work;
    // any other failure (a database blip) is retried with backoff.
    let grant: typeof connectionGrants.$inferSelect;
    try {
      grant = await resolveConnectionGrant(session, connection, false);
    } catch (error) {
      if (error instanceof ToolGatewayHttpError) return { closed: "access_removed" };
      throw error;
    }
    if (grant.id !== row.grantId || grant.status !== "active") return { closed: "access_removed" };
    const workspaceTarget = isGoogleWorkspaceUnifiedSlug(connection.config.sourceTemplateKey) ? googleWorkspaceToolTarget(row.catalogToolName) : null;
    const endpoint = workspaceTarget?.serverUrl ?? await resolvedRemoteEndpoint(session, connection, grant);
    if (mcpTaskEndpointHash(String(endpoint)) !== row.endpointHash) return { closed: "endpoint_changed" };
    // The allowed forwarded headers the call was made with, so background polls route the same way.
    const openedCallerHeaders = row.sealedCallerHeaders ? openMcpTaskId(mcpTaskSecret(), mcpTaskScope(row), row.sealedCallerHeaders) : null;
    if (row.sealedCallerHeaders && !openedCallerHeaders) return { closed: "task_unreadable" };
    const callerHeaders = openedCallerHeaders ? JSON.parse(openedCallerHeaders) as Record<string, string> : undefined;
    const transport = mcpTaskTransport({
      protocolVersion: row.protocolVersion,
      refreshable: connection.authKind === "oauth",
      headers: async (forceRefresh) => buildRemoteHeaders({
        session, connection, callerHeaders,
        credentialHeaders: { ...projectedConnectionHeaders(connection), ...(await resolveCredentialHeaders(session, connection, grant, { forceRefresh })) },
      }).headers,
      send: (init) => options.remoteHttpRequest
        ? options.remoteHttpRequest(String(endpoint), init)
        : guardedRemoteHttpFetch(String(endpoint), init, remoteHttpFetchOptions()),
    });
    return { session, transport, taskId };
  }

  /** Why a task nobody waits on should be cancelled: its task closed or its run was stopped. */
  async function mcpTaskStopReason(row: McpTaskRow): Promise<"issue_closed" | "run_cancelled" | null> {
    if (row.issueId) {
      const [issue] = await db.select({ status: issues.status }).from(issues)
        .where(and(eq(issues.id, row.issueId), eq(issues.companyId, row.companyId))).limit(1);
      if (!issue || issue.status === "done" || issue.status === "cancelled") return "issue_closed";
    }
    if (row.runId) {
      const [run] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, row.runId), eq(heartbeatRuns.companyId, row.companyId))).limit(1);
      if (run?.status === "cancelled") return "run_cancelled";
    }
    return null;
  }

  /**
   * Wake the task's agent once its run has ended, so the agent's repeated call
   * collects the outcome or shows a new question. "deferred" while the run is
   * still going, "skipped" when nobody should be woken.
   */
  async function wakeAgentForMcpTask(row: McpTaskRow, wake: McpTaskWake | undefined, wakeKey: string): Promise<"woken" | "deferred" | "skipped"> {
    if (!wake || !row.issueId || !row.agentId || row.expiresAt.getTime() <= Date.now()) return "skipped";
    const [issue] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues)
      .where(and(eq(issues.id, row.issueId), eq(issues.companyId, row.companyId))).limit(1);
    if (!issue || issue.status === "done" || issue.status === "cancelled" || issue.assigneeAgentId !== row.agentId) return "skipped";
    if (row.runId) {
      const [run] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, row.runId), eq(heartbeatRuns.companyId, row.companyId))).limit(1);
      if (run && ["queued", "running", "scheduled_retry"].includes(run.status)) return "deferred";
    }
    // The wake request row is the durable receipt: a pass that crashed after
    // waking (before recording it here) finds it and never wakes twice.
    const [receipt] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, row.companyId), eq(agentWakeupRequests.agentId, row.agentId),
      eq(agentWakeupRequests.idempotencyKey, wakeKey))).limit(1);
    if (!receipt) await wake({ companyId: row.companyId, agentId: row.agentId, issueId: row.issueId, taskRecordId: row.id, toolName: row.catalogToolName, status: row.status, wakeKey });
    return "woken";
  }

  /** A task settled while nobody was waiting: wake its agent once. */
  async function wakeForSettledMcpTask(row: McpTaskRow, owner: string, wake?: McpTaskWake) {
    const done = () => updateMcpTask(row, { nextPollAt: null, leaseExpiresAt: null, leaseOwner: null }, { owner });
    if (row.deliveredAt || row.wakeRequestedAt || row.status === "expired" || row.status === "cancelled"
      || row.updatedAt.getTime() < Date.now() - MCP_TASK_SETTLED_ATTACH_MS) return done();
    const outcome = await wakeAgentForMcpTask(row, wake, `mcp-task:${row.id}:settled`);
    if (outcome === "deferred") {
      return updateMcpTask(row, { leaseExpiresAt: null, leaseOwner: null, nextPollAt: new Date(Date.now() + MCP_TASK_WAKE_RECHECK_MS) }, { owner });
    }
    return updateMcpTask(row, { ...(outcome === "woken" ? { wakeRequestedAt: new Date() } : {}), nextPollAt: null, leaseExpiresAt: null, leaseOwner: null }, { owner });
  }

  /** One background step for a task the worker holds (`owner`). */
  async function pollStoredMcpTask(row: McpTaskRow, owner: string, wake: McpTaskWake | undefined, signal?: AbortSignal) {
    const settle = (status: McpTaskRecordStatus, errorCode: string) => settleMcpTask(row, status, { errorCode, owner });
    if (row.deliveredAt) return updateMcpTask(row, { nextPollAt: null, leaseExpiresAt: null, leaseOwner: null }, { owner });
    if (isMcpTaskTerminal(row.status as McpTaskRecordStatus)) return wakeForSettledMcpTask(row, owner, wake);
    if (row.expiresAt.getTime() <= Date.now()) return settle("expired", "ttl_expired");
    const context = await storedMcpTaskContext(row);
    if ("closed" in context) return settle("expired", context.closed);
    const stopReason = await mcpTaskStopReason(row);
    if (stopReason) return cancelMcpTaskRecord(row, owner, context.transport, context.taskId, stopReason, context.session, false);
    // One slow or endless response must not hold the worker past its lease or the task past its TTL.
    const bound = Math.max(1_000, Math.min(MCP_TASK_WORKER_REQUEST_MS, row.expiresAt.getTime() - Date.now()));
    const requestSignal = AbortSignal.any([AbortSignal.timeout(bound), ...(signal ? [signal] : [])]);
    let state: McpTaskState;
    try {
      state = await getMcpTask(context.transport, context.taskId, requestSignal);
    } catch (error) {
      if (error instanceof McpTaskRequestError && error.taskNotFound) return settle("expired", "provider_task_unknown");
      return updateMcpTask(row, {
        leaseExpiresAt: null, leaseOwner: null, pollFailures: row.pollFailures + 1,
        nextPollAt: new Date(Date.now() + backgroundPollDelayMs({ pollIntervalMs: row.pollIntervalMs, status: row.status as McpTaskRecordStatus, failures: row.pollFailures + 1 })),
      }, { owner });
    }
    if (!(await updateMcpTask(row, { ...mcpTaskStatePatch(row, state), errorCode: null }, { owner }))) return;
    // The result stays with the provider; the agent's repeated call reads it.
    if (isMcpTaskTerminal(state.status)) return wakeForSettledMcpTask(row, owner, wake);
    if (state.status === "input_required") {
      const answered = new Set(row.answeredInputKeys ?? []);
      const plan = await planMcpTaskInput(row, state, answered);
      // A person may have answered the question card since the call ended.
      if (!plan.unsupported) {
        await sendMcpTaskResponses(row, owner, context.session, context.transport, context.taskId, plan, answered, requestSignal).catch(() => undefined);
      }
      // A new question or link nobody has seen: wake the agent, whose call
      // shows it. Keys come from the provider, so wakes per task are capped
      // and spaced; a provider rotating keys cannot keep waking the agent.
      const surfaced = new Set(row.surfacedInputKeys ?? []);
      // A form question is put on a card right away, so a person sees it even
      // when no wake is left for this task; answering the card wakes the agent.
      // A missing card is (re)created even if the question was marked shown: a
      // crash between marking and creating must not hide it.
      const cardCount = plan.waitingForm && row.issueId && !plan.waitingForm.hasCard
        ? (await db.select({ count: sql<number>`count(*)::int` }).from(issueThreadInteractions).where(and(
            eq(issueThreadInteractions.companyId, row.companyId), eq(issueThreadInteractions.issueId, row.issueId),
            sql`${issueThreadInteractions.idempotencyKey} like ${`mcp-task-input:${row.id}:%`}`)))[0]?.count ?? 0
        : Infinity;
      if (!plan.unsupported && plan.waitingForm && row.issueId && cardCount < MCP_TASK_MAX_CARDS) {
        const card = await createElicitationCard({
          companyId: row.companyId, issueId: row.issueId, agentId: row.agentId,
          appName: await elicitationAppName(row.companyId, row.connectionId),
          request: plan.waitingForm.request, idempotencyKey: mcpTaskInputKey(row, plan.waitingForm.key),
        });
        surfaced.add(plan.waitingForm.key);
        await updateMcpTask(row, { surfacedInputKeys: boundedMcpTaskKeys(surfaced) }, { owner });
        await writeAudit({
          session: context.session, companyId: row.companyId, agentId: row.agentId, runId: row.runId, issueId: row.issueId,
          action: "tool_gateway.elicitation_requested",
          details: { invocationId: row.invocationId, taskRecordId: row.id, interactionId: card.id, tool: row.catalogToolName, reasonCode: "elicitation_required" },
        });
      }
      const unseen = Object.keys(state.inputRequests ?? {}).filter((key) => !answered.has(key) && !surfaced.has(key)).sort();
      const wakeAllowed = row.inputWakeCount < MCP_TASK_MAX_INPUT_WAKES
        && (!row.inputWakeAt || row.inputWakeAt.getTime() <= Date.now() - MCP_TASK_INPUT_WAKE_SPACING_MS);
      if (unseen.length && wakeAllowed) {
        const outcome = await wakeAgentForMcpTask(row, wake, `mcp-task:${row.id}:input:${row.inputWakeCount + 1}`);
        if (outcome === "woken" || outcome === "skipped") {
          await updateMcpTask(row, {
            surfacedInputKeys: boundedMcpTaskKeys([...surfaced, ...unseen]),
            ...(outcome === "woken" ? { inputWakeCount: row.inputWakeCount + 1, inputWakeAt: new Date() } : {}),
          }, { owner });
        }
        if (outcome === "deferred") {
          return updateMcpTask(row, { leaseExpiresAt: null, leaseOwner: null, nextPollAt: new Date(Date.now() + MCP_TASK_WAKE_RECHECK_MS) }, { owner });
        }
      }
    }
    return updateMcpTask(row, {
      leaseExpiresAt: null, leaseOwner: null,
      nextPollAt: new Date(Date.now() + backgroundPollDelayMs({ pollIntervalMs: row.pollIntervalMs, status: row.status as McpTaskRecordStatus })),
    }, { owner });
  }

  async function callConnectionToolForCheck(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
    connectionId: string,
    toolName: string,
    parameters: Record<string, unknown>,
    ms: number,
    invocationId: string,
    callerHeaders: ExecuteGatewayToolInput["callerHeaders"],
    signals: { run?: AbortSignal; caller?: AbortSignal },
  ): Promise<unknown | null> {
    const [entry] = await db.select({ id: toolCatalogEntries.id }).from(toolCatalogEntries).where(and(
      eq(toolCatalogEntries.companyId, session.companyId), eq(toolCatalogEntries.connectionId, connectionId),
      eq(toolCatalogEntries.toolName, toolName), eq(toolCatalogEntries.status, "active"),
    )).limit(1);
    if (!entry) return null;
    return (await executeRemoteHttpTool(session, { ...tool, catalogEntryId: entry.id }, parameters, ms, invocationId, callerHeaders, false,
      { run: signals.run, caller: signals.caller })).result;
  }

  const { executeRemoteHttpTool } = createToolGatewayRemoteHttpExecutor({ askElicitationRound, assertApplicationFeatureAvailable, awsMcpMinter, buildRemoteHeaders, callConnectionToolForCheck, claimMcpTask, collectElicitationRound, continuedMcpTask, createMcpTaskRecord, db, extractMcpElicitationRequest, findAttachableMcpTask, malformedRemoteMcpResponse, markRemoteConnectionHealth, mcpContinuations, mcpElicitationCallIdentity, mcpTaskArgumentsIdentity, mcpTaskCallerHeaders, mcpTaskExpiredError, mcpTaskPendingError, mcpTaskScope, mcpTaskSecret, mcpTaskTransport, mcpTasksEnabled, normalizeMcpToolResult, options, persistMcpProtocolVersion, readBoundedRemoteResponse, releaseElicitationRound, remoteHttpFetchOptions, requestElicitationForRecordedToolCall, resolveConnectedRemoteTool, resolveConnectionGrant, resolveCredentialHeaders, resolveGrantSecretValue, resolvedRemoteEndpoint, responseTooLargeError, resultClassifier, retainUpstreamHandoff, settleElicitationRound, storedMcpTaskContext, toolCallProgressReporterFor, vercelConnect, waitForMcpTask, writeAudit });

  /** Progress is shown to the run's viewers, so only a call made by a run reports it. */
  function toolCallProgressReporterFor(session: ToolGatewaySession, tool: ToolGatewayDescriptor, invocationId: string | undefined) {
    if (!session.runId || !invocationId) return null;
    return createToolCallProgressReporter({
      companyId: session.companyId,
      runId: session.runId,
      issueId: session.issueId,
      agentId: session.agentId,
      invocationId,
      toolName: tool.name,
      save: saveToolCallProgress(db, session.companyId, invocationId),
    });
  }

  async function executeLocalStdioTool(
    session: ToolGatewaySession,
    tool: ToolGatewayDescriptor,
    parameters: unknown,
    ms: number,
    useProviderDefaultTimeout = false,
    invocationId?: string,
  ): Promise<RemoteHttpExecutionResult> {
    const { entry, connection } = await resolveConnectedLocalStdioTool(
      session,
      tool,
    );
    const grant = await resolveConnectionGrant(session, connection);
    const template = await resolveLocalStdioRuntimeTemplate(connection);
    const env = await localStdioEnvironment(
      session,
      connection,
      template,
      grant,
    );
    const progressReporter = template.templateId === "paperclip.cognee-cloud" ? null : toolCallProgressReporterFor(session, tool, invocationId);
    const invoke = () => callLocalStdioMcp({ connection, entry, template, env, parameters, progressReporter,
      timeoutMs: useProviderDefaultTimeout && template.templateId === "paperclip.cognee-cloud" ? 60_000 : ms })
      .finally(() => progressReporter?.finish());
    // Cognee is a bundled HTTP client. Provider failures are tool failures, not
    // crashed local processes, and must never consume slots or restart budgets.
    const result = template.templateId === "paperclip.cognee-cloud"
      ? await invoke()
      : await runtimeSupervisor.useConnectionSlot(
      {
        companyId: session.companyId,
        applicationId: tool.applicationId ?? null,
        connectionId: connection.id,
        connectionKey: `mcp:${session.companyId}:${connection.id}`,
        runId: session.runId,
        issueId: session.issueId,
        agentId: session.agentId,
        commandTemplateKey: template.templateId,
        metadata: {
          fixture: "connected-local-stdio",
          applicationId: tool.applicationId ?? null,
          connectionId: connection.id,
          catalogEntryId: entry.id,
        },
      },
      async (handle) => {
        handle.appendLog("stdout", `calling ${entry.toolName}`);
        return invoke();
      },
    );
    return {
      result: normalizeMcpToolResult(result, template.templateId === "paperclip.cognee-cloud" ? "cognee_cloud" : "local_stdio", template.templateId !== "paperclip.cognee-cloud"),
    };
  }

  async function runWithTimeout<T>(
    promise: Promise<T>,
    ms: number,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new ToolGatewayHttpError(
                504,
                "Tool execution timed out",
                "tool_timeout",
              ),
            );
          }, ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function gatewayEndpointPath(gatewayPublicId: string) {
    return `/mcp/gateways/${gatewayPublicId}`;
  }

  function gatewayClientSnippets(
    gateway: Pick<
      typeof toolMcpGateways.$inferSelect,
      "gatewayPublicId" | "name"
    >,
  ): ToolMcpGatewayClientSnippet[] {
    const endpoint = gatewayEndpointPath(gateway.gatewayPublicId);
    const bearerPlaceholder = "pcgw_...";
    return [
      {
        client: "cursor",
        label: "Cursor",
        config: {
          mcpServers: {
            [gateway.name]: {
              url: endpoint,
              headers: { Authorization: `Bearer ${bearerPlaceholder}` },
            },
          },
        },
        notes: ["Use the full Paperclip origin before the endpoint path."],
      },
      {
        client: "claude_desktop",
        label: "Claude Desktop",
        config: {
          mcpServers: {
            [gateway.name]: {
              url: endpoint,
              headers: { Authorization: `Bearer ${bearerPlaceholder}` },
            },
          },
        },
        notes: [
          "Recent Claude Desktop builds support remote HTTP MCP servers.",
        ],
      },
      {
        client: "vscode",
        label: "VS Code",
        config: {
          servers: {
            [gateway.name]: {
              type: "http",
              url: endpoint,
              headers: { Authorization: `Bearer ${bearerPlaceholder}` },
            },
          },
        },
        notes: ["Place this under your MCP extension or editor MCP settings."],
      },
      {
        client: "claude_code",
        label: "Claude Code",
        config: {
          command: "claude",
          args: [
            "mcp",
            "add",
            gateway.name,
            endpoint,
            "--header",
            `Authorization: Bearer ${bearerPlaceholder}`,
          ],
        },
        notes: [
          "Use the equivalent remote HTTP MCP add command for your installed version.",
        ],
      },
      {
        client: "opencode",
        label: "OpenCode",
        config: {
          mcp: {
            [gateway.name]: {
              url: endpoint,
              headers: { Authorization: `Bearer ${bearerPlaceholder}` },
            },
          },
        },
        notes: ["Use the full Paperclip origin before the endpoint path."],
      },
    ];
  }

  function toGateway(row: typeof toolMcpGateways.$inferSelect): ToolMcpGateway {
    return {
      id: row.id,
      companyId: row.companyId,
      gatewayPublicId: row.gatewayPublicId,
      name: row.name,
      displaySlug: row.displaySlug || row.slug,
      slug: row.slug,
      description: row.description,
      status: row.status,
      profileId: row.profileId,
      defaultProfileMode: row.defaultProfileMode,
      contextScopeType: row.contextScopeType,
      contextScopeId: row.contextScopeId,
      agentId: row.agentId,
      projectId: row.projectId,
      issueId: row.issueId,
      approvalIssueId: row.approvalIssueId,
      endpointPath: gatewayEndpointPath(row.gatewayPublicId),
      authConfig: row.authConfig,
      headerPolicy: row.headerPolicy,
      metadataPolicy: row.metadataPolicy,
      onDemandToolsConfig: row.onDemandToolsConfig,
      metadata: row.metadata ?? {},
      createdByAgentId: row.createdByAgentId,
      createdByUserId: row.createdByUserId,
      archivedAt: row.archivedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async function insertNamedGatewayToken(input: NamedGatewayTokenInput, pendingReveal: boolean) {
    assertSupportSessionMayMintCredentials(input.managementContext?.actor);
    await input.managementContext?.reauthorize();
    const [gateway] = await db
      .select()
      .from(toolMcpGateways)
      .where(
        and(
          eq(toolMcpGateways.companyId, input.companyId),
          eq(toolMcpGateways.id, input.gatewayId),
        ),
      )
      .limit(1);
    if (!gateway)
      throw new ToolGatewayHttpError(
        404,
        "MCP gateway not found",
        "gateway_not_found",
      );
    if (input.actor?.agentId && !input.managementContext && input.body.subjectType !== "heartbeat_run") {
      throw new ToolGatewayHttpError(403, "Agent client tokens require delegated authority", "gateway_token_run_context_invalid");
    }
    if (input.managementContext?.actor.type === "agent" && input.body.subjectType === "heartbeat_run" &&
        (!input.managementContext.actor.runId || input.body.subjectId !== input.managementContext.actor.runId)) {
      throw new ToolGatewayHttpError(403, "Heartbeat tokens must bind the authenticated run", "gateway_token_run_context_invalid");
    }
    const tokenId = randomUUID();
    const token = generateNamedGatewayToken(tokenId);
    const tokenPrefix = `pcgw_${tokenId.slice(0, 8)}`;
    const now = new Date();
    const [row] = await db.transaction(async tx => {
      if (input.body.expiresAt) await notifyDeliveryWork(tx, DELIVERY_QUEUES.gatewayCredentialExpiry);
      return tx
        .insert(toolMcpGatewayTokens)
        .values({
          id: tokenId,
          companyId: input.companyId,
          gatewayId: input.gatewayId,
          name: input.body.name,
          // A pending token's stored hash is of a value nobody receives.
          tokenHash: hashGatewayToken(token),
          tokenPrefix,
          pendingReveal,
          subjectType: input.body.subjectType ?? "gateway_client",
          subjectId: input.body.subjectId ?? null,
          clientLabel: input.body.clientLabel,
          ownerNote: input.body.ownerNote,
          allowedActions: input.body.allowedActions ?? [
            "tools/list",
            "tools/call",
            "resources/list",
            "resources/read",
            "prompts/list",
            "prompts/get",
          ],
          expiresAt: input.body.expiresAt ?? null,
          expiryOverrideReason: input.body.expiryOverrideReason ?? null,
          expiryOverrideByAgentId:
            input.actor?.agentId && input.body.expiryOverrideReason
              ? input.actor.agentId
              : null,
          expiryOverrideByUserId:
            input.actor?.userId && input.body.expiryOverrideReason
              ? input.actor.userId
              : null,
          expiryOverrideAt: input.body.expiryOverrideReason ? now : null,
          responsibleUserId: input.managementContext?.actor.type === "agent" ? input.managementContext.responsibleUserId : null,
          createdByAgentId: input.actor?.agentId ?? null,
          createdByUserId: input.actor?.userId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
    });
    if (input.managementContext) await logActivity(db, { companyId: input.companyId, ...input.managementContext.audit,
      action: "tool_gateway.token_created", entityType: "tool_mcp_gateway", entityId: input.gatewayId,
      details: { tokenId: row.id, subjectType: row.subjectType, allowedActions: row.allowedActions, ...(pendingReveal ? { pendingReveal } : {}) } });
  return { row, token };
}

  function toGatewayToken(
    row: typeof toolMcpGatewayTokens.$inferSelect,
  ): ToolMcpGatewayToken {
    return {
      id: row.id,
      companyId: row.companyId,
      gatewayId: row.gatewayId,
      name: row.name,
      tokenPrefix: row.tokenPrefix,
      subjectType: row.subjectType,
      subjectId: row.subjectId,
      clientLabel: row.clientLabel,
      ownerNote: row.ownerNote,
      allowedActions: row.allowedActions,
      expiresAt: row.expiresAt,
      expiryOverrideReason: row.expiryOverrideReason,
      expiryOverrideByUserId: row.expiryOverrideByUserId,
      expiryOverrideByAgentId: row.expiryOverrideByAgentId,
      expiryOverrideAt: row.expiryOverrideAt,
      lastUsedAt: row.lastUsedAt,
      revokedAt: row.revokedAt,
      createdByAgentId: row.createdByAgentId,
      createdByUserId: row.createdByUserId,
      responsibleUserId: row.responsibleUserId,
      pendingReveal: row.pendingReveal,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async function getGatewayWithTokens(
    companyId: string,
    gatewayId: string,
  ): Promise<ToolMcpGatewayWithTokens> {
    const [gateway] = await db
      .select()
      .from(toolMcpGateways)
      .where(
        and(
          eq(toolMcpGateways.companyId, companyId),
          eq(toolMcpGateways.id, gatewayId),
        ),
      )
      .limit(1);
    if (!gateway) {
      throw new ToolGatewayHttpError(
        404,
        "MCP gateway not found",
        "gateway_not_found",
      );
    }
    const tokens = await db
      .select()
      .from(toolMcpGatewayTokens)
      .where(
        and(
          eq(toolMcpGatewayTokens.companyId, companyId),
          eq(toolMcpGatewayTokens.gatewayId, gatewayId),
        ),
      )
      .orderBy(desc(toolMcpGatewayTokens.createdAt));
    return {
      ...toGateway(gateway),
      tokens: tokens.map(toGatewayToken),
      clientSnippets: gatewayClientSnippets(gateway),
    };
  }

  async function assertGatewayContext(input: {
    companyId: string;
    profileId?: string | null;
    agentId?: string | null;
    projectId?: string | null;
    issueId?: string | null;
  }) {
    if (input.profileId) {
      const [profile] = await db
        .select({ id: toolProfiles.id })
        .from(toolProfiles)
        .where(
          and(
            eq(toolProfiles.companyId, input.companyId),
            eq(toolProfiles.id, input.profileId),
          ),
        )
        .limit(1);
      if (!profile)
        throw new ToolGatewayHttpError(
          422,
          "Gateway profile must belong to the company",
          "gateway_profile_invalid",
        );
    }
    if (input.agentId)
      await assertAgentInCompany(input.companyId, input.agentId);
    if (input.projectId) {
      const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.companyId, input.companyId),
            eq(projects.id, input.projectId),
          ),
        )
        .limit(1);
      if (!project)
        throw new ToolGatewayHttpError(
          422,
          "Gateway project must belong to the company",
          "gateway_project_invalid",
        );
    }
    if (input.issueId) {
      const [issue] = await db
        .select({ id: issues.id, projectId: issues.projectId })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, input.companyId),
            eq(issues.id, input.issueId),
          ),
        )
        .limit(1);
      if (!issue)
        throw new ToolGatewayHttpError(
          422,
          "Gateway issue must belong to the company",
          "gateway_issue_invalid",
        );
      if (
        input.projectId &&
        issue.projectId &&
        issue.projectId !== input.projectId
      ) {
        throw new ToolGatewayHttpError(
          422,
          "Gateway issue must belong to the selected project",
          "gateway_issue_project_mismatch",
        );
      }
    }
  }

  async function findGatewayForProtocolLocator(input: {
    gatewayId?: string | null;
    gatewayPublicId?: string | null;
  }) {
    if (input.gatewayId) {
      const [gateway] = await db
        .select()
        .from(toolMcpGateways)
        .where(eq(toolMcpGateways.id, input.gatewayId))
        .limit(1);
      return gateway ?? null;
    }
    if (input.gatewayPublicId) {
      const [gateway] = await db
        .select()
        .from(toolMcpGateways)
        .where(eq(toolMcpGateways.gatewayPublicId, input.gatewayPublicId))
        .limit(1);
      return gateway ?? null;
    }
    return null;
  }

  function protocolLimiterKeyClass(method: McpGatewayProtocolMethod) {
    return method === "initialize" ? "session_setup" : method;
  }

  async function writeProtocolRateLimitAudit(input: {
    session: ToolGatewaySession;
    method: McpGatewayProtocolMethod;
    limiterKeyClass: "token" | "gateway";
    count: number;
    limit: McpGatewayRateLimitConfig;
    retryAfterMs: number;
    clientMetadata: ReturnType<typeof safeClientMetadata>;
  }) {
    await writeAudit({
      session: input.session,
      companyId: input.session.companyId,
      agentId: input.session.agentId,
      runId: input.session.runId,
      issueId: input.session.issueId,
      action: "tool_gateway.call_denied",
      details: {
        decision: "rate_limited",
        reasonCode: "gateway_rate_limited",
        reasonText:
          "The MCP gateway request was rate limited before the protocol action ran.",
        limiterKeyClass: input.limiterKeyClass,
        protocolMethod: input.method,
        protocolAction: protocolLimiterKeyClass(input.method),
        requestCount: input.count,
        limit: input.limit.max,
        windowMs: input.limit.windowMs,
        retryAfterMs: input.retryAfterMs,
        gatewayId: input.session.gatewayId ?? null,
        gatewayPublicId: input.session.gatewayPublicId ?? null,
        gatewayTokenId: input.session.gatewayTokenId ?? null,
        tokenPrefix:
          typeof input.session.gatewayTokenId === "string"
            ? `pcgw_${input.session.gatewayTokenId.slice(0, 8)}`
            : null,
        ...input.clientMetadata,
      },
    });
  }

  async function assertNamedGatewayProtocolLimit(
    session: ToolGatewaySession,
    method: McpGatewayProtocolMethod,
    clientMetadata: ReturnType<typeof safeClientMetadata>,
  ) {
    const action = protocolLimiterKeyClass(method);
    const tokenLimit =
      method === "initialize"
        ? protocolLimits.sessionSetup
        : protocolLimits.tokenRequests;
    const tokenKey = `mcp_gateway_protocol:token:${session.gatewayTokenId ?? session.actorId ?? "unknown"}:${action}`;
    const tokenState = await consumeProtocolRateLimit({
      companyId: session.companyId,
      counterKey: tokenKey,
      config: tokenLimit,
    });
    if (tokenState.limited) {
      await writeProtocolRateLimitAudit({
        session,
        method,
        limiterKeyClass: "token",
        count: tokenState.count,
        limit: tokenLimit,
        retryAfterMs: tokenState.retryAfterMs,
        clientMetadata,
      });
      throw new ToolGatewayHttpError(
        429,
        "MCP gateway request was rate limited",
        "gateway_rate_limited",
        {
          reasonText:
            "The MCP gateway request was rate limited before the protocol action ran.",
          limiterKeyClass: "token",
          protocolMethod: method,
          retryAfterMs: tokenState.retryAfterMs,
        },
      );
    }

    const gatewayLimit =
      method === "initialize"
        ? protocolLimits.sessionSetup
        : protocolLimits.gatewayRequests;
    const gatewayKey = `mcp_gateway_protocol:gateway:${session.gatewayId ?? session.gatewayPublicId ?? "unknown"}:${action}`;
    const gatewayState = await consumeProtocolRateLimit({
      companyId: session.companyId,
      counterKey: gatewayKey,
      config: gatewayLimit,
    });
    if (gatewayState.limited) {
      await writeProtocolRateLimitAudit({
        session,
        method,
        limiterKeyClass: "gateway",
        count: gatewayState.count,
        limit: gatewayLimit,
        retryAfterMs: gatewayState.retryAfterMs,
        clientMetadata,
      });
      throw new ToolGatewayHttpError(
        429,
        "MCP gateway request was rate limited",
        "gateway_rate_limited",
        {
          reasonText:
            "The MCP gateway request was rate limited before the protocol action ran.",
          limiterKeyClass: "gateway",
          protocolMethod: method,
          retryAfterMs: gatewayState.retryAfterMs,
        },
      );
    }
  }

  async function recordNamedGatewayAuthFailure(input: {
    gatewayId?: string | null;
    gatewayPublicId?: string | null;
    bearerToken: string;
    reasonCode: string;
    clientMetadata: ReturnType<typeof safeClientMetadata>;
  }): Promise<never> {
    const token = input.bearerToken.trim();
    const tokenId = namedGatewayTokenId(token);
    const gatewayKey = input.gatewayId
      ? `id:${input.gatewayId}`
      : `public:${input.gatewayPublicId ?? "unknown"}`;
    const tokenKey = tokenId
      ? `id:${tokenId}`
      : `hash:${hashGatewayToken(token).slice(0, 24)}`;
    const gateway = await findGatewayForProtocolLocator(input);
    if (!gateway) {
      throw new ToolGatewayHttpError(
        401,
        "Gateway bearer token is expired or invalid",
        input.reasonCode,
      );
    }
    const gatewayState = await consumeProtocolRateLimit({
      companyId: gateway.companyId,
      counterKey: `mcp_gateway_auth_failure:gateway:${gatewayKey}`,
      config: protocolLimits.authFailures,
    });
    const tokenState = await consumeProtocolRateLimit({
      companyId: gateway.companyId,
      counterKey: `mcp_gateway_auth_failure:token:${gatewayKey}:${tokenKey}`,
      config: protocolLimits.authFailures,
    });
    const limited = gatewayState.limited || tokenState.limited;
    if (limited) {
      const limiterKeyClass = gatewayState.limited
        ? "gateway_auth"
        : "token_auth";
      const count = gatewayState.limited
        ? gatewayState.count
        : tokenState.count;
      const retryAfterMs = gatewayState.limited
        ? gatewayState.retryAfterMs
        : tokenState.retryAfterMs;
      await writeAudit({
        session: {
          id: `gateway:${gateway.id}`,
          token: "",
          companyId: gateway.companyId,
          agentId: gateway.agentId,
          runId: null,
          issueId: gateway.issueId,
          projectId: gateway.projectId,
          gatewayId: gateway.id,
          gatewayPublicId: gateway.gatewayPublicId,
          gatewayName: gateway.name,
          gatewayTokenId: null,
          actorType: "system",
          actorId: gateway.id,
          createdAt: new Date(),
          expiresAt: new Date(),
        },
        companyId: gateway.companyId,
        agentId: gateway.agentId,
        runId: null,
        issueId: gateway.issueId,
        action: "tool_gateway.session_rejected",
        details: {
          decision: "deny",
          reasonCode: "gateway_auth_throttled",
          reasonText:
            "The MCP gateway authentication attempt was throttled after repeated failures.",
          limiterKeyClass,
          failedReasonCode: input.reasonCode,
          requestCount: count,
          limit: protocolLimits.authFailures.max,
          windowMs: protocolLimits.authFailures.windowMs,
          retryAfterMs,
          gatewayId: gateway.id,
          gatewayPublicId: gateway.gatewayPublicId,
          tokenPrefix: tokenPrefixFromNamedBearer(token),
          ...input.clientMetadata,
        },
      });
    }
    if (limited) {
      throw new ToolGatewayHttpError(
        429,
        "MCP gateway authentication was throttled",
        "gateway_auth_throttled",
        {
          reasonText:
            "The MCP gateway authentication attempt was throttled after repeated failures.",
          retryAfterMs: Math.max(
            gatewayState.retryAfterMs,
            tokenState.retryAfterMs,
          ),
        },
      );
    }
    throw new ToolGatewayHttpError(
      401,
      "Gateway bearer token is expired or invalid",
      input.reasonCode,
    );
  }

  const { namedGatewaySessionFromBearer } = createToolGatewayNamedSessionAuth({ assertNamedGatewayProtocolLimit, captureSessionIdentity, db, normalizeGatewayTokenActions, recordNamedGatewayAuthFailure, resolveRunContext, sessionAttribution });

  /**
   * A "test-origin" invocation is one created by the Apps → Test tab's
   * impersonated test call: an out-of-band `actorType: "user"` invocation with
   * no heartbeat run, issue, or gateway behind it. We key off the durable
   * invocation columns rather than audit metadata so the signal survives a
   * reload — and so the live test panel can drive an approved test call to
   * completion without a real agent run re-invoking it.
   */
  function isTestOriginInvocation(
    invocation: typeof toolInvocations.$inferSelect,
  ): boolean {
    if (invocation.policyExplanation?.delegatedConnectionTest) return invocation.connectionId !== null && invocation.gatewayId === null;
    // An MCP Apps view's tool call is a test-path call that carries its task,
    // so its approval runs through the test path with that task's rules.
    if (invocation.policyExplanation?.mcpAppViewCall) {
      return invocation.actorType === "user" && invocation.runId === null && invocation.gatewayId === null && invocation.connectionId !== null;
    }
    return (
      invocation.actorType === "user" &&
      invocation.runId === null &&
      invocation.issueId === null &&
      invocation.gatewayId === null &&
      invocation.connectionId !== null
    );
  }

  function delegatedTestCallerSession(session: ToolGatewaySession): ToolGatewaySession | null {
    const callerId = session.originatingAgentId;
    return callerId && callerId !== session.agentId ? { ...session, agentId: callerId } : null;
  }

  async function assertDelegatedTestCredentialAccess(session: ToolGatewaySession, tool: ToolGatewayDescriptor) {
    const caller = delegatedTestCallerSession(session);
    if (!caller || !tool.connectionId) return;
    const [connection] = await db.select().from(toolConnections).where(and(
      eq(toolConnections.companyId, session.companyId), eq(toolConnections.id, tool.connectionId),
    ));
    if (!connection) throw new ToolGatewayHttpError(404, "Tool connection not found", "connection_not_found");
    // Resolve consent metadata before any vault read. Testing another agent
    // cannot select that agent's dedicated credential or a different identity.
    const callerGrant = await resolveConnectionGrant(caller, connection, false);
    const targetGrant = await resolveConnectionGrant(session, connection, false);
    if (callerGrant.id !== targetGrant.id) {
      throw new ToolGatewayHttpError(403, "Delegated calls cannot use another agent's credential identity", session.gatewayTokenId ? "gateway_credential_identity_mismatch" : "test_credential_identity_mismatch");
    }
  }

  async function assertCurrentDelegatedTestCaller(session: ToolGatewaySession, tool: ToolGatewayDescriptor, parameters: unknown, invocationId: string) {
    const caller = delegatedTestCallerSession(session);
    if (!caller) return;
    const current = await policyService.decide(policyInputForTool({ session: caller, tool, parameters }), { admittedInvocationId: invocationId });
    if (!current.allowed && !(session.approvedInvocationId && current.decision === "require_approval")) {
      throw new ToolGatewayHttpError(403, current.explanation, current.reasonCode);
    }
    await assertDelegatedTestCredentialAccess(session, tool);
  }

  async function assertCurrentGatewayIssuer(session: ToolGatewaySession, tool: ToolGatewayDescriptor, parameters: unknown, invocationId: string, approved: boolean) {
    if (!session.gatewayId || !session.originatingAgentId) return;
    const current = await policyService.decide(policyInputForTool({ session, tool, parameters }), { admittedInvocationId: invocationId, requiredGatewayAction: "tools/call" });
    if (!current.allowed && !(approved && current.decision === "require_approval")) throw new ToolGatewayHttpError(policyErrorStatus(current), current.explanation, current.reasonCode);
    await assertDelegatedTestCredentialAccess(session, tool);
  }

  /**
   * Execute an already-authorized test-tab tool call against the connected MCP
   * server and record the result/error onto the invocation. Shared by
   * {@link executeTestCall} (the allow path) and the approval-driven execution
   * of a parked ask-first request, so both produce identical persistence,
   * events, and audit entries.
   */
  async function runTestToolInvocation(args: {
    session: ToolGatewaySession;
    tool: ToolGatewayDescriptor;
    parameters: unknown;
    invocationId: string;
    companyId: string;
    agentId: string;
    userId: string;
    argumentsSummary: ReturnType<typeof summarizeToolValue>;
    reasonCode: string;
    matchedPolicyIds: string[];
    timeoutMs?: number;
    signal?: AbortSignal;
    approvedClaim?: ToolApprovalClaim;
    managementContext?: ConnectionManagementContext;
  }): Promise<
    | { decision: "allowed"; invocationId: string; result: unknown; resultMeta?: Record<string, unknown> }
    | {
        decision: "allowed";
        invocationId: string;
        error: { message: string; reasonCode: string };
      }
  > {
    if (!(await startToolInvocation(db, args.invocationId, args.approvedClaim))) {
      throw new ToolGatewayHttpError(409, "Tool action execution claim is no longer current", "action_already_consumed");
    }
    await writeAudit({
      session: args.session,
      companyId: args.companyId,
      agentId: args.agentId,
      runId: args.session.runId,
      issueId: args.session.issueId,
      actorType: args.session.actorType,
      actorId: args.session.actorId ?? args.userId,
      action: "tool_gateway.call_allowed",
      details: {
        source: "test",
        invocationId: args.invocationId,
        decision: "allow",
        reasonCode: args.reasonCode,
        matchedPolicyIds: args.matchedPolicyIds,
        tool: args.tool.name,
        ...toolAuditMetadata(args.tool),
        argumentsSummary: args.argumentsSummary,
      },
    });

    const startedAt = Date.now();
    let connectedMcpExecution: Awaited<ReturnType<typeof executeRemoteHttpTool>> | Awaited<ReturnType<typeof executeLocalStdioTool>> | null;
    let resultValidation: Awaited<ReturnType<typeof validateToolContent>>;
    try {
      await args.managementContext?.reauthorize();
      if (args.managementContext?.actor.type === "agent") {
        Object.assign(args.session, args.managementContext.workContext);
        await assertCurrentDelegatedTestCaller(args.session, args.tool, args.parameters, args.invocationId);
        const current = await policyService.decide(policyInputForTool({ session: args.session, tool: args.tool, parameters: args.parameters }), { admittedInvocationId: args.invocationId });
        if (!current.allowed && !(args.session.approvedInvocationId && current.decision === "require_approval")) {
          throw new ToolGatewayHttpError(403, current.explanation, current.reasonCode);
        }
      }
      const executionTimeoutMs = timeoutMs(args.timeoutMs, args.tool);
      connectedMcpExecution =
        (args.tool.providerType === "mcp_remote_http" || args.tool.providerType === "provider_rest")
          ? await executeRemoteHttpTool(
              args.session,
              args.tool,
              args.parameters,
              executionTimeoutMs,
              args.invocationId,
              undefined,
              args.timeoutMs === undefined,
            )
          : args.tool.providerType === "mcp_local_stdio"
            ? await executeLocalStdioTool(
                args.session,
                args.tool,
                args.parameters,
                executionTimeoutMs,
                args.timeoutMs === undefined,
                args.invocationId,
              )
            : args.tool.providerType === "paperclip_plugin_connection"
              // Test calls run plugin connector tools through the same worker path.
              ? { result: await executePluginConnectionTool(args.session, args.tool, args.parameters, args.timeoutMs) } as unknown as Awaited<ReturnType<typeof executeLocalStdioTool>>
              : null;
      if (!connectedMcpExecution) {
        throw new ToolGatewayHttpError(
          404,
          `Tool "${args.tool.name}" not found`,
          "tool_not_found",
          {
            tool: args.tool.name,
          },
        );
      }
      const result = connectedMcpExecution.result;
      resultValidation = await validateToolContent({
        value: result,
        direction: "result",
        sensitiveMode: "redact",
        promptInjectionMode: "block", classifier: resultClassifier(args.session, args.tool, args.invocationId, { signal: args.signal, approvedAction: Boolean(args.session.approvedInvocationId) }),
        preserveNotionUploadGrant: isNotionFileUploadTool(args.tool, connectedMcpExecution.sourceTemplateKey),
      });
      const providerResult = asRecord(resultValidation.value);
      if (providerResult?.error) {
        const githubCode = isGitHubAccessErrorCode(providerResult.errorCode) ? providerResult.errorCode : null;
        throw new ToolGatewayHttpError(githubCode ? 403 : 502,
          toolResultErrorMessage(providerResult, connectedMcpExecution.failureInstructions),
          githubCode ?? "tool_error",
          { execution: connectedMcpExecution.execution, ...connectedToolErrorDetails(connectedMcpExecution, providerResult) });
      }
    } catch (err) {
      const status = err instanceof ToolGatewayHttpError ? err.status : 502;
      const reasonCode =
        err instanceof ToolContentValidationError
          ? err.reasonCode
          : err instanceof ToolGatewayHttpError
            ? err.reasonCode
            : "tool_execution_failed";
      const message = err instanceof Error ? err.message : String(err);
      await persistToolTestOutcome(db, args.invocationId, {
        status: status === 504 ? "timed_out" : status === 429 ? "rate_limited" : "failed",
        errorCode: reasonCode, errorMessage: message,
      }, args.approvedClaim);
      void emitConnectionInvoked(db, args.invocationId);
      await writeToolCallEvent({
        invocationId: args.invocationId,
        session: args.session,
        eventType: "call_failed",
        outcome: status === 504 ? "timeout" : "failure",
        toolName: args.tool.name,
        policyDecision: status === 504 ? "defer_runtime" : "deny",
        reasonCode,
        ...failedCallEventError(err, reasonCode),
        argumentsSummary: args.argumentsSummary,
        metadata: {
          source: "test",
          ...(err instanceof ToolContentValidationError
            ? { findings: err.findings, promptInjection: err.detectorMetadata }
            : {}),
          ...(executionAuditFromError(err)
            ? { execution: executionAuditFromError(err) }
            : {}),
        },
        tool: args.tool,
      });
      await writeAudit({
        session: args.session,
        companyId: args.companyId,
        agentId: args.agentId,
        runId: args.session.runId,
        issueId: args.session.issueId,
        actorType: args.session.actorType,
        actorId: args.session.actorId ?? args.userId,
        action:
          status === 504
            ? "tool_gateway.call_deferred"
            : "tool_gateway.call_failed",
        details: {
          source: "test",
          invocationId: args.invocationId,
          decision: status === 504 ? "defer_runtime" : "deny",
          reasonCode,
          tool: args.tool.name,
          ...toolAuditMetadata(args.tool),
          argumentsSummary: args.argumentsSummary,
          durationMs: Date.now() - startedAt,
          error: message,
          ...(err instanceof ToolContentValidationError ? { promptInjection: err.detectorMetadata } : {}),
          ...(executionAuditFromError(err)
            ? { execution: executionAuditFromError(err) }
            : {}),
        },
      });
      return {
        decision: "allowed" as const,
        invocationId: args.invocationId,
        error: { message, reasonCode },
        ...(err instanceof ToolGatewayHttpError && err.reasonCode === "provider_interaction_required"
          ? { upstreamPending: err.details.upstreamPending as ToolUpstreamPending }
          : {}),
      };
    }
    await persistToolTestOutcome(db, args.invocationId, {
      status: "succeeded", result: resultValidation.summary,
    }, args.approvedClaim);
    // A provider task's result is now recorded; only now is it delivered.
    await markMcpTaskDelivered(args.session.companyId, args.invocationId);
    await writeToolCallEvent({
      invocationId: args.invocationId,
      session: args.session,
      eventType: "call_completed",
      outcome: "success",
      toolName: args.tool.name,
      policyDecision: "allow",
      reasonCode: "tool_completed",
      argumentsSummary: args.argumentsSummary,
      resultSummary: resultValidation.summary,
      detectorMetadata: resultValidation.detectorMetadata,
      metadata: {
        source: "test",
        headerSummary: connectedMcpExecution.headerSummary ?? undefined,
        execution: connectedMcpExecution.execution,
      },
      tool: args.tool,
    });
    await writeAudit({
      session: args.session,
      companyId: args.companyId,
      agentId: args.agentId,
      runId: args.session.runId,
      issueId: args.session.issueId,
      actorType: args.session.actorType,
      actorId: args.session.actorId ?? args.userId,
      action: "tool_gateway.call_completed",
      details: {
        source: "test",
        invocationId: args.invocationId,
        decision: "allow",
        reasonCode: "tool_completed",
        tool: args.tool.name,
        ...toolAuditMetadata(args.tool),
        durationMs: Date.now() - startedAt,
        argumentsSummary: args.argumentsSummary,
        result: summarizeResult(resultValidation.auditValue),
        resultSummary: resultValidation.summary,
        promptInjection: resultValidation.detectorMetadata,
        headerSummary: connectedMcpExecution.headerSummary ?? undefined,
        execution: connectedMcpExecution.execution,
      },
    });
    void emitConnectionInvoked(db, args.invocationId);
    const resultMeta = await redactedMcpResultMeta(connectedMcpExecution?.result);
    return {
      decision: "allowed" as const,
      invocationId: args.invocationId,
      result: resultValidation.value,
      // Provider `_meta`, redacted, for MCP Apps views only.
      ...(resultMeta ? { resultMeta } : {}),
    };

  }

  function isApprovalPreparationRejection(error: unknown) {
    return error instanceof ToolContentValidationError ||
      (error instanceof ToolGatewayHttpError || error instanceof HttpError) && error.status >= 400 && error.status < 500 &&
      ![408, 425, 429].includes(error.status);
  }

  async function bindVerifiedApprovalArguments(invocation: typeof toolInvocations.$inferSelect, claim: ToolApprovalClaim, parameters: unknown) {
    const preview = summarizeToolValue(parameters).sha256;
    const verified = toolRequestIdentityHash(parameters, options.toolActionSigningSecret);
    if (invocation.argumentsHash === preview && invocation.argumentsHash !== verified &&
      !await bindVerifiedToolApprovalArguments(db, claim, { preview, verified })) {
      throw new ToolGatewayHttpError(409, "Tool action execution claim is no longer current", "action_already_consumed");
    }
  }

  async function runApprovedTestInvocation(
    invocation: typeof toolInvocations.$inferSelect,
    signedPayload: NonNullable<ReturnType<typeof readSignedToolArgumentsPayload>>,
    actionRequestId: string,
  ): Promise<void> {
    const claim = await claimToolTestApproval(db, actionRequestId, invocation.id);
    if (!claim) return;
    claim.enforceDeadline = asRecord(signedPayload.approvalSnapshot)?.approvalSnapshotVersion === 2;
    let execution: Parameters<typeof runTestToolInvocation>[0];
    let connectionRevision: string | null = null;
    try {
      const agentId = invocation.agentId;
      if (!invocation.connectionId || !agentId) {
        throw new ToolGatewayHttpError(409, "Test action context is no longer available", "action_origin_invalid");
      }
      const delegated = invocation.policyExplanation?.delegatedConnectionTest as {
        agentId: string; responsibleUserId: string; runId: string | null; keyId: string | null;
        resource: ConnectionManagementContext["resource"];
      } | undefined;
      const userId = delegated?.responsibleUserId ?? invocation.actorId ?? "board";
      const mcpAppViewCall = asRecord(invocation.policyExplanation?.mcpAppViewCall);
      const session: ToolGatewaySession = {
        id: "test-call", token: "test-call", companyId: invocation.companyId, agentId,
        runId: null,
        issueId: mcpAppViewCall && typeof mcpAppViewCall.issueId === "string" ? mcpAppViewCall.issueId : null,
        projectId: mcpAppViewCall && typeof mcpAppViewCall.projectId === "string" ? mcpAppViewCall.projectId : null,
        actorType: delegated ? "agent" : "user", actorId: delegated?.agentId ?? userId,
        responsibleUserId: userId, createdAt: new Date(), expiresAt: new Date(Date.now() + DEFAULT_SESSION_TTL_MS),
      };
      let managementContext: ConnectionManagementContext | undefined;
      if (delegated) {
        managementContext = await connectionManagementService(db).authorize({ type: "agent", companyId: invocation.companyId,
          agentId: delegated.agentId, onBehalfOfUserId: delegated.responsibleUserId,
          runId: delegated.runId, keyId: delegated.keyId,
        }, "connections:test", delegated.resource, { targetAgentIds: [agentId], afterHumanAction: true });
        Object.assign(session, managementContext.workContext, { originatingAgentId: delegated.agentId, approvedInvocationId: invocation.id });
      }
      connectionRevision = await toolApprovalConnectionRevision(db, invocation.companyId,
        invocation.connectionId, signedPayload.approvalSnapshot);
      const tool = (await connectedMcpToolsForConnection(invocation.companyId, invocation.connectionId))
        .find(candidate => candidate.name === invocation.toolName || candidate.upstreamToolName === invocation.toolName);
      if (!tool) throw new ToolGatewayHttpError(404, `Tool "${invocation.toolName}" is no longer connected`, "tool_not_found");
      // A view's held call runs only while its tool is still callable from apps.
      if (mcpAppViewCall && !mcpAppToolCallableFromApp((asRecord(tool.providerMetadata)?.ui ?? null) as McpAppToolUi | null)) {
        throw new ToolGatewayHttpError(409, `Tool "${tool.upstreamToolName ?? tool.name}" is no longer available to this app`, "mcp_app_tool_not_callable");
      }
      await prepareApprovedConnectionAuthorization(session, tool, signedPayload.approvalSnapshot);
      const liveApprovalSnapshot = await connectedRemoteApprovalSnapshot(session, tool);
      if (!approvalSnapshotsMatch(signedPayload.approvalSnapshot, liveApprovalSnapshot)) {
        throw new ToolGatewayHttpError(409, approvalTargetChangeMessage(signedPayload.approvalSnapshot, liveApprovalSnapshot), "approved_tool_target_changed");
      }
      if (!(await approvedManagedArgumentsRemainCurrent(session, tool, signedPayload.arguments))) {
        throw new ToolGatewayHttpError(409, "Approved tool action managed arguments changed after review", "approved_tool_managed_arguments_changed");
      }
      await bindVerifiedApprovalArguments(invocation, claim, signedPayload.arguments);
      const access = await basePolicyService.admitInvocation(
        policyInputForTool({ session, tool, parameters: signedPayload.arguments, consumeRateLimit: false }),
        invocation.id,
        claim,
        async (policy, admissionInput) => {
          const callerSession = delegatedTestCallerSession(session);
          const callerInput = callerSession ? policyInputForTool({ session: callerSession, tool,
            parameters: signedPayload.arguments, consumeRateLimit: true }) : null;
          const options = { admittedInvocationId: invocation.id };
          const caller = callerInput ? await policy.decide(callerInput, options) : null;
          const target = await policy.decide(admissionInput, { ...options, sharedRateDecision: caller ?? undefined });
          const chosen = caller && !caller.allowed && caller.decision !== "require_approval" ? caller
            : !target.allowed ? target : caller?.decision === "require_approval" ? caller : target;
          if (callerInput && caller) await policy.writeAudit(callerInput, caller);
          return { ...chosen, policyExplanation: {
            ...chosen.policyExplanation,
            consumedRateAdmissions: target.policyExplanation?.consumedRateAdmissions,
            delegatedCallerConsumedRateAdmissions: caller?.policyExplanation?.consumedRateAdmissions,
          } };
        },
      );
      if (!access.allowed && access.decision !== "require_approval") {
        throw new ToolGatewayHttpError(403, access.explanation, access.reasonCode);
      }
      const argumentsSummary = (await validateToolContent({ value: signedPayload.arguments,
        direction: "arguments", sensitiveMode: "redact", promptInjectionMode: "ignore" })).summary;
      execution = { session, managementContext, tool, parameters: signedPayload.arguments, invocationId: invocation.id,
        companyId: invocation.companyId, agentId, userId, argumentsSummary, reasonCode: "approval_granted",
        approvedClaim: claim, matchedPolicyIds: invocation.matchedPolicyIds ?? [] };
    } catch (err) {
      if (connectionRevision !== null && isToolApprovalConnectionError(err)) {
        if (await releaseToolApproval(db, claim, connectionRevision)) {
          await reflectToolActionInteractionLifecycle({ actionRequestId, status: "approved",
            errorCode: TOOL_APPROVAL_CONNECTION_REQUIRED, errorMessage: TOOL_APPROVAL_CONNECTION_MESSAGE });
        }
        return;
      }
      if (!isApprovalPreparationRejection(err)) {
        // Preparation has not entered runTestToolInvocation. Preserve approval
        // through dependency failures; the claim owner still verifies no dispatch.
        await releaseToolApproval(db, claim);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const errorCode = err instanceof ToolGatewayHttpError || err instanceof ToolContentValidationError
        ? err.reasonCode : "tool_execution_failed";
      const settled = await persistToolTestOutcome(db, invocation.id, { status: "failed", errorCode, errorMessage: message }, claim);
      if (settled) void emitConnectionInvoked(db, invocation.id);
      return;
    }
    await runTestToolInvocation(execution);
  }

  async function waitForActionRequestExecution(actionRequestId: string) {
    let deadline = Date.now() + ACTION_REQUEST_EXECUTION_WAIT_MS;
    while (true) {
      const [match] = await db
        .select({
          actionRequest: toolActionRequests,
          invocationStatus: toolInvocations.status,
          invocationStartedAt: toolInvocations.startedAt,
        })
        .from(toolActionRequests)
        .innerJoin(
          toolInvocations,
          eq(toolInvocations.id, toolActionRequests.invocationId),
        )
        .where(eq(toolActionRequests.id, actionRequestId))
        .limit(1);
      const row = match?.actionRequest;
      if (!row || row.status !== "executing") return row ?? null;
      deadline = extendApprovedExecutionWaitDeadline({
        currentDeadlineMs: deadline,
        invocationStatus: match.invocationStatus,
        invocationStartedAt: match.invocationStartedAt,
        preparationStartedAt: row.updatedAt,
        preparationWaitMs: ACTION_REQUEST_PREPARATION_WAIT_MS,
        executionWaitMs: ACTION_REQUEST_EXECUTION_WAIT_MS,
      });
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          Math.min(ACTION_REQUEST_EXECUTION_POLL_MS, remainingMs),
        ),
      );
    }
    throw new ToolGatewayHttpError(
      409,
      "Approved tool action is still executing",
      "action_execution_in_progress",
      {
        actionRequestId,
        preparationWaitMs: ACTION_REQUEST_PREPARATION_WAIT_MS,
        executionWaitMs: ACTION_REQUEST_EXECUTION_WAIT_MS,
      },
    );
  }

  function storedInvocationResult(
    invocation: typeof toolInvocations.$inferSelect,
  ): unknown {
    const summary = invocation.resultSummary?.summary;
    if (typeof summary !== "string") return null;
    try {
      return JSON.parse(summary);
    } catch {
      return summary;
    }
  }

  async function actionRequestResolution(
    actionRequest: typeof toolActionRequests.$inferSelect,
  ) {
    if (
      actionRequest.status !== "executed" &&
      actionRequest.status !== "failed"
    )
      return actionRequest;
    const [invocation] = await db
      .select()
      .from(toolInvocations)
      .where(eq(toolInvocations.id, actionRequest.invocationId))
      .limit(1);
    return {
      ...actionRequest,
      resultSummary: invocation?.resultSummary?.summary ?? null,
      error: invocation?.errorMessage ?? null,
    };
  }

  /**
   * Return a claimed approved action to approved, under the same claim, when
   * its call stopped without finishing: the provider's task is still running,
   * or the app asked the person a question. The next execution continues it
   * (attaches to the task, or sends the answer) without asking for approval again.
   */
  async function resumeApprovedActionForPendingTask(input: {
    actionRequestId: string; invocationId: string; claimUpdatedAt: Date; message: string;
    errorCode?: "provider_task_pending" | "elicitation_required";
  }) {
    const now = new Date();
    const errorCode = input.errorCode ?? "provider_task_pending";
    return db.transaction(async (tx) => {
      const [invocation] = await tx.select({ status: toolInvocations.status }).from(toolInvocations)
        .where(eq(toolInvocations.id, input.invocationId)).for("update").limit(1);
      // A question stop already marked the invocation as waiting.
      const resumable = invocation?.status === "executing" || (errorCode === "elicitation_required" && invocation?.status === "awaiting_approval");
      if (!resumable) return false;
      const [actionRequest] = await tx.select({ companyId: toolActionRequests.companyId, status: toolActionRequests.status, updatedAt: toolActionRequests.updatedAt })
        .from(toolActionRequests).where(eq(toolActionRequests.id, input.actionRequestId)).for("update").limit(1);
      if (actionRequest?.status !== "executing" || actionRequest.updatedAt.getTime() !== input.claimUpdatedAt.getTime()) return false;
      await notifyToolReviewChange(tx, actionRequest.companyId);
      await tx.update(toolInvocations).set({
        status: "awaiting_approval", startedAt: null, errorCode, errorMessage: input.message, updatedAt: now,
      }).where(and(eq(toolInvocations.id, input.invocationId), inArray(toolInvocations.status, ["executing", "awaiting_approval"])));
      await tx.update(toolActionRequests).set({ status: "approved", updatedAt: now })
        .where(and(eq(toolActionRequests.id, input.actionRequestId), eq(toolActionRequests.status, "executing"), eq(toolActionRequests.updatedAt, input.claimUpdatedAt)));
      return true;
    });
  }

  async function markApprovedActionFailed(input: {
    actionRequestId: string;
    invocationId: string;
    claimUpdatedAt: Date;
    expectedInvocationStatus: "awaiting_approval" | "executing";
    error: unknown;
  }) {
    const reasonCode =
      (input.error instanceof ToolGatewayHttpError || input.error instanceof ToolContentValidationError)
        ? input.error.reasonCode
        : "tool_execution_failed";
    const message =
      input.error instanceof Error ? input.error.message : String(input.error);
    const now = new Date();
    const settled = await db.transaction(async (tx) => {
      // Lock in the same invocation -> request order used by the normal
      // execution settlement path. The claim timestamp is the ownership token:
      // a consumer that merely read an approved row cannot settle another
      // consumer's claim, and a pre-dispatch failure cannot overwrite a call
      // that has already entered provider execution or completed successfully.
      const [invocation] = await tx
        .select({ status: toolInvocations.status })
        .from(toolInvocations)
        .where(eq(toolInvocations.id, input.invocationId))
        .for("update")
        .limit(1);
      if (invocation?.status !== input.expectedInvocationStatus) return false;

      const [actionRequest] = await tx
        .select({
          companyId: toolActionRequests.companyId,
          status: toolActionRequests.status,
          updatedAt: toolActionRequests.updatedAt,
        })
        .from(toolActionRequests)
        .where(eq(toolActionRequests.id, input.actionRequestId))
        .for("update")
        .limit(1);
      if (
        actionRequest?.status !== "executing" ||
        actionRequest.updatedAt.getTime() !== input.claimUpdatedAt.getTime()
      ) {
        return false;
      }

      await notifyToolReviewChange(tx, actionRequest.companyId);
      await tx
        .update(toolInvocations)
        .set({
          status: "failed",
          idempotencyKey: null,
          errorCode: reasonCode,
          errorMessage: message,
          completedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(toolInvocations.id, input.invocationId),
            eq(toolInvocations.status, input.expectedInvocationStatus),
          ),
        );
      await tx
        .update(toolActionRequests)
        .set({
          status: "failed",
          resolvedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(toolActionRequests.id, input.actionRequestId),
            eq(toolActionRequests.status, "executing"),
            eq(toolActionRequests.updatedAt, input.claimUpdatedAt),
          ),
        );
      return true;
    });
    if (!settled) return { reasonCode, message, settled: false };
    void emitConnectionInvoked(db, input.invocationId);
    await reflectToolActionInteractionLifecycle({
      actionRequestId: input.actionRequestId,
      status: "failed",
      errorCode: reasonCode,
      errorMessage: message,
    });
    return { reasonCode, message, settled: true };
  }

  async function expireApprovedActionForManagedArgumentDrift(input: {
    companyId: string;
    actionRequestId: string;
    invocationId: string;
    toolName: string;
    ownsExecutingClaim?: boolean;
  }) {
    const error = new ToolGatewayHttpError(
      409,
      "Approved tool action managed arguments changed after review; request a new approval",
      "approved_tool_managed_arguments_changed",
      {
        actionRequestId: input.actionRequestId,
        invocationId: input.invocationId,
        tool: input.toolName,
      },
    );
    const now = new Date();
    await options.beforeManagedArgumentDriftExpiry?.();
    const [expired] = await writeToolReviewChange(db, input.companyId, tx => tx
      .update(toolActionRequests)
      .set({ status: "expired", resolvedAt: now, updatedAt: now })
      .where(
        and(
          eq(toolActionRequests.id, input.actionRequestId),
          input.ownsExecutingClaim
            ? inArray(toolActionRequests.status, ["approved", "executing"])
            : eq(toolActionRequests.status, "approved"),
        ),
      )
      .returning({ id: toolActionRequests.id }));
    if (!expired) return error;
    await db
      .update(toolInvocations)
      .set({
        status: "failed",
        approvalState: "expired",
        idempotencyKey: null,
        errorCode: error.reasonCode,
        errorMessage: error.message,
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(toolInvocations.id, input.invocationId));
    void emitConnectionInvoked(db, input.invocationId);
    await reflectToolActionInteractionLifecycle({
      actionRequestId: expired.id,
      status: "expired",
      errorCode: error.reasonCode,
      errorMessage: error.message,
    });
    return error;
  }

  // Guard for approved-action execution: the issue must still be open. Expires
  // the claimed request and reflects the interaction lifecycle when it is not.
  // Called twice — after winning the executing claim, and again immediately
  // before provider dispatch, because tool/snapshot resolution between the two
  // involves network calls and leaves a seconds-wide window for the issue to
  // close.
  async function assertIssueOpenForApprovedAction(input: {
    claimed: typeof toolActionRequests.$inferSelect;
    invocation: typeof toolInvocations.$inferSelect;
  }): Promise<{ projectId: string | null }> {
    const { claimed, invocation } = input;
    const [issue] = await db
      .select({ status: issues.status, projectId: issues.projectId })
      .from(issues)
      .where(
        and(
          eq(issues.id, invocation.issueId!),
          eq(issues.companyId, invocation.companyId),
        ),
      )
      .limit(1);
    if (issue && issue.status !== "done" && issue.status !== "cancelled") {
      return { projectId: issue.projectId };
    }
    const expiredAt = new Date();
    await writeToolReviewChange(db, claimed.companyId, tx => tx
      .update(toolActionRequests)
      .set({ status: "expired", resolvedAt: expiredAt, updatedAt: expiredAt })
      .where(eq(toolActionRequests.id, claimed.id)));
    await reflectToolActionInteractionLifecycle({
      actionRequestId: claimed.id,
      status: "expired",
    });
    throw new ToolGatewayHttpError(
      409,
      "The issue for this tool action is closed; the approval has expired",
      "action_issue_closed",
      { actionRequestId: claimed.id, invocationId: invocation.id },
    );
  }

  async function restoreApprovedActionIdentity(
    session: ToolGatewaySession,
    identityContextId: string | undefined,
  ) {
    if (session.gatewayTokenId && session.gatewayId) {
      const [token] = await db.select({ subjectType: toolMcpGatewayTokens.subjectType, issuer: toolMcpGatewayTokens.createdByAgentId, userId: toolMcpGatewayTokens.responsibleUserId })
        .from(toolMcpGatewayTokens).where(and(eq(toolMcpGatewayTokens.id, session.gatewayTokenId), eq(toolMcpGatewayTokens.companyId, session.companyId), eq(toolMcpGatewayTokens.gatewayId, session.gatewayId)));
      // Durable delegated clients retain issuer authority across approval.
      // Board clients and independently run-bound heartbeat clients keep their identity.
      if (token?.subjectType === "gateway_client" && (token.issuer || token.userId)) {
        session.originatingAgentId = token.issuer ?? session.originatingAgentId ?? session.actorId;
        session.responsibleUserId = token.userId;
      }
    }
    if (!identityContextId) return;
    const [origin] = await db
      .select()
      .from(runIdentityContexts)
      .where(
        and(
          eq(runIdentityContexts.id, identityContextId),
          eq(runIdentityContexts.companyId, session.companyId),
          eq(runIdentityContexts.runId, session.runId!),
          eq(runIdentityContexts.status, "accepted"),
        ),
      );
    if (!origin)
      throw new ToolGatewayHttpError(
        409,
        "Approved action identity is unavailable",
        "identity_context_unavailable",
      );
    session.identityContextId = origin.id;
    session.responsibleUserId =
      origin.cause === "company_default" ? null : origin.responsibleUserId;
  }

  async function findApprovedTool(session: ToolGatewaySession, invocation: typeof toolInvocations.$inferSelect) {
    const digest = invocation.policyExplanation?.runOperationDigest;
    if (digest === undefined) return findToolForSession(session, invocation.toolName);
    const { companyId, agentId, runId, issueId, catalogEntryId } = invocation;
    if (!agentId || !runId || !catalogEntryId) {
      throw new ToolGatewayHttpError(403, "Action unavailable for this run", "run_tool_unavailable");
    }
    const [candidate] = await resolveRunCandidates(session, { companyId, agentId, runId, issueId }, [catalogEntryId], "invocation");
    if (!candidate) throw new ToolGatewayHttpError(403, "Action unavailable for this run", "run_tool_unavailable");
    const tool = await findToolForSession(session, invocation.toolName, candidate);
    if (candidate.requiredInstructions && hashToolValue(candidate.requiredInstructions) !== invocation.policyExplanation?.runGuidanceDigest) {
      throw new ToolGatewayHttpError(409, "Connection instructions changed. Continue with updated instructions.", "connection_instructions_changed");
    }
    if (operationDigest(tool) !== digest) {
      throw new ToolGatewayHttpError(409, "Action changed. Search again before calling it.", "tool_definition_changed");
    }
    return tool;
  }

  const { executeApprovedAgentInvocation } = createToolGatewayApprovedInvocation({ approvedManagedArgumentsRemainCurrent, assertCurrentGatewayIssuer, assertIssueOpenForApprovedAction, bindVerifiedApprovalArguments, connectedRemoteApprovalSnapshot, db, executeBuiltinTool, executeLocalStdioTool, executePluginConnectionTool, executeRemoteHttpTool, expireApprovedActionForManagedArgumentDrift, findApprovedTool, isApprovalPreparationRejection, isTestOriginInvocation, markApprovedActionFailed, markMcpTaskDelivered, options, policyInputForTool, policyService, prepareApprovedConnectionAuthorization, reflectToolActionInteractionLifecycle, restoreApprovedActionIdentity, resultClassifier, resumeApprovedActionForPendingTask, runWithTimeout, storedInvocationResult, waitForActionRequestExecution, writeToolCallEvent });

  async function matchingAgentActionRequest(input: {
    session: ToolGatewaySession;
    toolName: string;
    argumentsHash: string;
    parameters: unknown;
  }) {
    if (!input.session.issueId || !input.session.agentId) return null;
    const [match] = await db
      .select({
        actionRequest: toolActionRequests,
        invocation: toolInvocations,
      })
      .from(toolActionRequests)
      .innerJoin(
        toolInvocations,
        eq(toolInvocations.id, toolActionRequests.invocationId),
      )
      .where(
        and(
          eq(toolActionRequests.companyId, input.session.companyId),
          eq(toolActionRequests.issueId, input.session.issueId),
          inArray(toolActionRequests.canonicalArgumentsHash, [input.argumentsHash, summarizeToolValue(input.parameters).sha256]),
          eq(toolInvocations.agentId, input.session.agentId),
          eq(toolInvocations.toolName, input.toolName),
          input.session.createdByUserId
            ? sql`${toolInvocations.policyExplanation}->>'sessionOpenedByUserId' = ${input.session.createdByUserId}`
            : sql`(${toolInvocations.policyExplanation}->>'sessionOpenedByUserId') is null`,
          inArray(toolActionRequests.status, [
            "pending",
            "approved",
            "executing",
            "rejected",
            "executed",
            "failed",
          ]),
        ),
      )
      .orderBy(
        desc(sql`${toolActionRequests.canonicalArgumentsHash} = ${input.argumentsHash}`),
        desc(toolActionRequests.createdAt),
      )
      .limit(1);
    if (!match) return null;
    if (match.actionRequest.signedArguments) {
      const signed = readSignedToolArgumentsPayload({
        signedArguments: match.actionRequest.signedArguments,
        invocationId: match.invocation.id,
        toolName: match.invocation.toolName,
        signingSecret: options.toolActionSigningSecret,
      });
      // Redacted legacy hashes can collide across different secrets. Only
      // replay the exact authenticated arguments, including legacy approvals.
      if (!signed || canonicalToolArguments(signed.arguments) !== canonicalToolArguments(input.parameters)) return null;
    } else if (match.actionRequest.canonicalArgumentsHash !== input.argumentsHash) {
      return null;
    }
    // Rejection applies to that intent, not every later human request with the
    // same arguments. A new trusted request still passes the normal policy and
    // Ask first path below; it receives no execution or approval authority here.
    if (match.actionRequest.status === "rejected" && input.session.runId && input.session.responsibleUserId) {
      const [intent] = await db.select({
        run: {
          id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status, responsibleUserId: heartbeatRuns.responsibleUserId,
          startedAt: heartbeatRuns.startedAt, issueId: heartbeatRuns.issueId, nativeIssueId: heartbeatRuns.nativeIssueId,
          contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object(
            'source', ${heartbeatRuns.contextSnapshot}->'source',
            'issueId', ${heartbeatRuns.contextSnapshot}->'issueId',
            'taskId', ${heartbeatRuns.contextSnapshot}->'taskId',
            'commentId', ${heartbeatRuns.contextSnapshot}->'commentId')`,
        },
        comment: issueComments,
      }).from(heartbeatRuns).innerJoin(issueComments, and(
        eq(issueComments.companyId, heartbeatRuns.companyId),
        eq(issueComments.issueId, input.session.issueId),
        eq(issueComments.id, sql`case when ${heartbeatRuns.contextSnapshot}->>'commentId'
          ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (${heartbeatRuns.contextSnapshot}->>'commentId')::uuid end`),
      )).where(and(
        eq(heartbeatRuns.id, input.session.runId), eq(heartbeatRuns.companyId, input.session.companyId),
        eq(heartbeatRuns.agentId, input.session.agentId),
      )).limit(1);
      if (intent && isNewHumanIntentAfterToolRejection({ session: input.session, rejection: match.actionRequest,
        invocation: match.invocation, ...intent })) return null;
    }
    if (match.actionRequest.status === "failed" && match.invocation.errorCode !== "provider_interaction_required") return null;
    // The gateway builds an ask-first request in two steps inside one call: it
    // inserts the row with a null signature and a null expiry, then signs the
    // row and sets the expiry. A concurrent matching call can observe the row in
    // this window. A null signature does not prove the create stopped, because a
    // parallel create can still be signing the same row right now. Only treat an
    // unsigned row as abandoned after the grace time from createdAt has passed;
    // before that, return the match so the retry replays approval_required and
    // does not create a duplicate request or expire a live row. After the grace
    // time an unsigned row stays pending forever and the review queue hides it,
    // so it can never be approved. Do not replay it as a live approval. Expire
    // the row and let the retry create a fresh, signable request. A null expiry
    // alone (without this guard) also makes the getTime() check below unsafe.
    const pendingRequest = match.actionRequest;
    const pendingUnsigned =
      pendingRequest.status === "pending" &&
      pendingRequest.signedArguments === null &&
      Date.now() - pendingRequest.createdAt.getTime() >=
        TOOL_ACTION_REQUEST_SIGNING_GRACE_MS;
    const pendingExpired =
      pendingRequest.status === "pending" &&
      pendingRequest.expiresAt !== null &&
      pendingRequest.expiresAt.getTime() <= Date.now();
    if (pendingUnsigned || pendingExpired) {
      const now = new Date();
      await writeToolReviewChange(db, pendingRequest.companyId, tx => tx
        .update(toolActionRequests)
        .set({ status: "expired", resolvedAt: now, updatedAt: now })
        .where(
          and(
            eq(toolActionRequests.id, match.actionRequest.id),
            eq(toolActionRequests.status, "pending"),
          ),
        ));
      await db
        .update(toolInvocations)
        .set({
          approvalState: "expired",
          idempotencyKey: null,
          updatedAt: now,
        })
        .where(eq(toolInvocations.id, match.invocation.id));
      await reflectToolActionInteractionLifecycle({
        actionRequestId: match.actionRequest.id,
        status: "expired",
      });
      return null;
    }
    return match;
  }

  async function assertReviewedToolAccess(
    session: ToolGatewaySession, tool: ToolGatewayDescriptor, parameters: unknown,
    admission: Parameters<typeof policyService.decide>[1],
  ) {
    const access = await policyService.decide(
      policyInputForTool({ session, tool, parameters, consumeRateLimit: false }),
      admission,
    );
    if (!access.allowed && access.decision !== "require_approval") {
      throw new ToolGatewayHttpError(policyErrorStatus(access), access.explanation, access.reasonCode);
    }
  }

  async function replayMatchingAgentAction(input: {
    runDigest?: string;
    idempotencyKey?: string | null;
    session: ToolGatewaySession;
    toolName: string;
    argumentsHash: string;
    parameters: unknown;
  }) {
    const match = await matchingAgentActionRequest(input);
    if (!match) return null;
    const { actionRequest, invocation } = match;
    if (input.runDigest && invocation.policyExplanation?.runOperationDigest !== input.runDigest) {
      const newRequest = input.session.runId !== invocation.runId ||
        (input.idempotencyKey && input.idempotencyKey !== invocation.idempotencyKey);
      if (actionRequest.status === "executed" && newRequest) return null;
      throw new ToolGatewayHttpError(409, "This action changed since the previous request", "tool_definition_changed");
    }
    if (actionRequest.status === "failed") {
      throw new ToolGatewayHttpError(409,
        "The provider is waiting for authorization or approval. Continue the existing execution; do not repeat the original call.",
        "provider_interaction_required", {
          invocationId: invocation.id, actionRequestId: actionRequest.id,
          upstreamPending: recoverUpstreamHandoff(invocation),
        });
    }
    if (actionRequest.status === "pending") {
      await throwApprovalRequired({
        invocationId: invocation.id,
        actionRequestId: actionRequest.id,
        interactionId: actionRequest.interactionId,
        issueId: input.session.issueId!,
        toolName: input.toolName,
        argumentsHash: input.argumentsHash,
      });
    }
    if (actionRequest.status === "rejected") {
      throw new ToolGatewayHttpError(
        409,
        "This tool action was declined; do not retry the same call",
        "action_declined",
        {
          invocationId: invocation.id,
          actionRequestId: actionRequest.id,
          instructions:
            "The action was declined. Do not retry the same call on your own; adjust your approach or report the decline on the task. If the person asks for the same action again in a new message, the call made for that message posts a fresh approval card.",
        },
      );
    }
    if (actionRequest.status === "executed") {
      return {
        matched: true as const,
        result: storedInvocationResult(invocation),
        invocationId: invocation.id,
      };
    }
    if (actionRequest.status === "executing") {
      const settled = await waitForActionRequestExecution(actionRequest.id);
      const [settledInvocation] = await db
        .select()
        .from(toolInvocations)
        .where(eq(toolInvocations.id, invocation.id))
        .limit(1);
      if (settled?.status === "executed" && settledInvocation) {
        return {
          matched: true as const,
          result: storedInvocationResult(settledInvocation),
          invocationId: invocation.id,
        };
      }
      throw new ToolGatewayHttpError(
        502,
        settledInvocation?.errorMessage ?? "Approved tool action failed",
        settledInvocation?.errorCode ?? "tool_execution_failed",
      );
    }
    if (actionRequest.status === "approved" && actionRequest.decidedAt) {
      const result = await executeApprovedAgentInvocation({
        actionRequest,
        invocation,
      });
      return { matched: true as const, result, invocationId: invocation.id };
    }
    return null;
  }

  /**
   * Project an ask-first test request + its invocation onto the lifecycle the
   * Test tab panel renders. Recovers the redacted parameter snapshot (the
   * "Where" row) and, once the call has run, the structured result or error.
   */
  async function buildTestCallStatus(
    actionRequest: typeof toolActionRequests.$inferSelect,
    invocation: typeof toolInvocations.$inferSelect,
  ): Promise<ToolConnectionTestCallStatus> {
    const invocationDone =
      invocation.status === "succeeded" ||
      invocation.status === "failed" ||
      invocation.status === "timed_out" ||
      invocation.status === "rate_limited" ||
      invocation.status === "denied";

    let phase: ToolConnectionTestCallStatusPhase;
    if (actionRequest.status === "rejected") {
      phase = "denied";
    } else if (actionRequest.status === "cancelled") {
      phase = "cancelled";
    } else if (actionRequest.status === "expired") {
      phase = "expired";
    } else if (
      actionRequest.status === "approved" ||
      actionRequest.status === "executed" || actionRequest.status === "failed"
    ) {
      phase = invocationDone ? "done" : "running";
    } else {
      phase = "waiting";
    }

    // Recover a redacted, structured snapshot of the parameters for the
    // "Where" row — the test-call response never echoes them back.
    let parameters: Record<string, unknown> | null = null;
    const signed = readSignedToolArgumentsPayload({
      signedArguments: actionRequest.signedArguments,
      invocationId: invocation.id,
      toolName: invocation.toolName,
      signingSecret: options.toolActionSigningSecret,
    });
    if (
      signed &&
      signed.arguments &&
      typeof signed.arguments === "object" &&
      !Array.isArray(signed.arguments)
    ) {
      const redacted = (await validateToolContent({
        value: signed.arguments,
        direction: "arguments",
        sensitiveMode: "redact",
        promptInjectionMode: "ignore",
      })).value;
      if (
        redacted &&
        typeof redacted === "object" &&
        !Array.isArray(redacted)
      ) {
        parameters = redacted as Record<string, unknown>;
      }
    }

    let result: unknown;
    let error: ToolConnectionTestCallStatus["error"];
    if (phase === "done") {
      if (invocation.status === "succeeded") {
        const summary = invocation.resultSummary?.summary;
        if (typeof summary === "string") {
          try {
            result = JSON.parse(summary);
          } catch {
            result = summary;
          }
        } else {
          result = null;
        }
      } else {
        error = {
          message: invocation.errorMessage ?? "The call didn't complete.",
          reasonCode: invocation.errorCode ?? null,
        };
      }
    }

    const durationMs =
      invocation.startedAt && invocation.completedAt
        ? Math.max(
            0,
            invocation.completedAt.getTime() - invocation.startedAt.getTime(),
          )
        : null;

    return {
      actionRequestId: actionRequest.id,
      invocationId: invocation.id,
      phase,
      parameters,
      ...(result !== undefined ? { result } : {}),
      ...(error ? { error } : {}),
      ...(recoverUpstreamHandoff(invocation) ? { upstreamPending: recoverUpstreamHandoff(invocation) } : {}),
      durationMs,
      requestedAt: actionRequest.createdAt.toISOString(),
      resolvedAt: actionRequest.resolvedAt
        ? actionRequest.resolvedAt.toISOString()
        : null,
    };
  }

  const reviewProjection = toolReviewProjectionService(db, reflectToolActionInteractionLifecycle);
  const reviewInterruption = toolReviewInterruptionService(db, async settled => {
    void emitConnectionInvoked(db, settled.invocationId);
    await reflectToolActionInteractionLifecycle(settled);
  });

  const reviewExpiry = toolReviewExpiryService(db, async expired => {
    void emitConnectionInvoked(db, expired.invocationId);
    await reflectToolActionInteractionLifecycle(expired);
  });

  return {
    ...createToolGatewayNamedMethods({ assertGatewayContext, assertGatewayTokenAction, db, getGatewayWithTokens, insertNamedGatewayToken, listToolsForContext, namedGatewayContextProtocol, namedGatewaySessionFromBearer, toGatewayToken, writeAudit }),

    ...createToolGatewaySessionCreateMethods({ assertAgentInCompany, db, resolveRunContext, sessionAttribution, writeAudit }),

    ...createToolGatewayRunToolMethods({ assertAgentInCompany, captureSessionIdentity, db, exactRunToolFilter, getActiveSession, listToolsForContext, options, readRunCandidateRows, referenceCodec, resolveRunCandidates, sessionAttribution, verifyRunTool, verifyRunToolBinding, writeAudit }),

    ...createToolGatewayConnectionAccessMethods({ MCP_SKILL_LOAD_BUDGET_MS, agentRunSession, approvedMcpSkillConnections, assertAgentInCompany, connectedMcpToolsForCompany, connectedMcpToolsForConnection, db, decideToolsForListing, legacyPluginToolKeys, legacyToolPluginKey, mcpSkills, options, pluginTools, policyInputForAgentTool, policyInputForTool, policyService, readVerifiedMcpSkillFile, resolveConnectionGrant, summarizeAccessLastChange, usableConnectionsForAgent }),

    ...createToolGatewayTestReviewMethods({ assertAgentInCompany, assertDelegatedTestCredentialAccess, buildTestCallStatus, callAssignedConnectionProtocol, connectedMcpToolsForConnection, connectedRemoteApprovalSnapshot, db, delegatedTestCallerSession, governedToolArguments, isTestOriginInvocation, options, policyInputForTool, policyService, recordToolInvocation, reflectToolActionInteractionLifecycle, resolveConnectionGrant, reviewExpiry, reviewInterruption, reviewProjection, runTestToolInvocation, writeAudit, writeToolCallEvent }),

    ...createToolGatewayActionReviewMethods({ actionRequestResolution, assertHumanMayActOnToolReview, assertHumanMayResolveFormalApproval, connectedRemoteApprovalSnapshot, db, executeApprovedAgentInvocation, findApprovedTool, isTestOriginInvocation, options, policyInputForTool, policyService, reflectToolActionInteractionLifecycle, restoreApprovedActionIdentity, runApprovedTestInvocation }),

    ...createToolGatewayExecuteMethods({ approvedManagedArgumentsRemainCurrent, assertCurrentGatewayIssuer, assertGatewayTokenAction, assertReviewedToolAccess, checkManagedGitHubWriteReachability, connectedRemoteApprovalSnapshot, db, decidedContextFor, elicitationRetryMatches, executeBuiltinTool, executeLocalStdioTool, executePluginConnectionTool, executeRemoteHttpTool, executeVirtualSearchTools, expireApprovedActionForManagedArgumentDrift, findToolForSession, getActiveSession, injectionPrevention, isOnDemandRemoteTool, markApprovedActionFailed, markMcpTaskDelivered, mcpTaskArgumentsIdentity, mcpTaskForKeyedRetry, mcpTasksEnabled, options, pluginToolDispatcher, policyErrorStatus, policyInputForTool, policyService, recordToolInvocation, redactedMcpResultMeta, reflectToolActionInteractionLifecycle, replayMatchingAgentAction, requestApprovalForRecordedToolCall, resolveConnectedRemoteTool, resolveConnectionGrant, resolveGovernedToolCall, resultClassifier, runWithTimeout, verifyRunTool, virtualRunToolInput, writeAudit, writeToolCallEvent }),

    ...createToolGatewayPluginMethods({ db, decidedContextFor, findStaticTool, legacyPluginToolKeys, legacyToolPluginKey, pluginToolDispatcher, policyErrorStatus, policyInputForTool, policyService, recordToolInvocation, requestApprovalForRecordedToolCall, resolveRunContext, resultClassifier, writeAudit, writeToolCallEvent }),

    /**
     * Poll provider tasks that no live call is waiting on (MCP Tasks). Each
     * row is claimed with a short lease, so replicas never poll one twice.
     */
    ...createToolGatewayRuntimeMethods({ MCP_TASK_WORKER_LEASE_MS, db, mcpTasksEnabled, pollStoredMcpTask, runtimeSupervisor, updateMcpTask }),
  };
}

export type ToolGatewayService = ReturnType<typeof createToolGatewayService>;
