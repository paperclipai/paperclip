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


export const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_SESSION_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_TOOL_TIMEOUT_MS = 10_000;

export function resolveCredentialGrantKind(
  policy: "shared" | "per_user" | "per_user_with_fallback" | "per_agent",
  actingUserId: string | null,
  hasUserGrant: boolean,
): "organization" | "user" | "user_authorization_required" {
  if (policy === "per_agent") return "user_authorization_required";
  if (policy === "shared") return "organization";
  if (actingUserId && hasUserGrant) return "user";
  return policy === "per_user" ? "user_authorization_required" : "organization";
}

export function isConnectionGrantAudienceAllowed(
  memberUserIds: string[],
  actingUserId: string | null,
  actingUserIsActiveMember: boolean,
): boolean {
  if (actingUserId !== null && !actingUserIsActiveMember) return false;
  return (
    memberUserIds.length === 0 ||
    (actingUserId !== null && memberUserIds.includes(actingUserId))
  );
}
// When a human approves a parked write, the server carries it out on their
// behalf with no interactive caller left to raise `timeoutMs`. Remote write
// providers (e.g. Zapier Google Sheets `add_row`) routinely take longer than
// the 10s interactive default, so an approved action would otherwise abort with
// `tool_timeout` even though the approval succeeded. Give approved executions
// the full permitted headroom instead.
export const APPROVED_EXECUTION_TIMEOUT_MS = 60_000;
const GITHUB_BOT_TOOL_TIMEOUT_MS = 60_000;
export const ACTION_REQUEST_EXECUTION_POLL_MS = 25;
// Approval execution performs live target, signature, managed-argument, and
// issue-state checks before provider dispatch. Give that preparation a
// separate bounded window so it cannot consume the provider's execution
// budget for concurrent consumers.
export const ACTION_REQUEST_PREPARATION_WAIT_MS = 2 * 60 * 1000;
// Concurrent consumers must wait at least as long as the provider execution
// they are joining. The extra grace lets the owner persist the terminal request
// state after the provider timeout/result settles.
export const ACTION_REQUEST_EXECUTION_WAIT_MS = APPROVED_EXECUTION_TIMEOUT_MS + 5_000;
// The gateway creates an ask-first request in two steps: it inserts the row
// with a null signature, then it signs the row and sets the expiry. A concurrent
// matching call can observe the row in this window. A null signature alone does
// not prove the create stopped; the create can still run in another request. Only
// treat an unsigned row as abandoned after this grace time from createdAt. This
// grace must exceed the normal sign path (approval-snapshot fetch + interaction
// create) so a live create keeps its own row.
export const MAX_REMOTE_MCP_RESPONSE_BYTES = 1_000_000;
const MCP_RESULT_FRAMING_BYTES = Buffer.byteLength(
  `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: `paperclip-tool-${randomUUID()}-version`, result: {} })}`, "utf8") - "{}".length;
export const GOOGLE_WORKSPACE_REST_MAX_RESULT_BYTES = MAX_REMOTE_MCP_RESPONSE_BYTES - MCP_RESULT_FRAMING_BYTES;
export const ACTIVE_GATEWAY_RUN_STATUSES = new Set(["running"]);
// A tool listing decides access for every tool in the company. The decisions
// of one listing share a read cache, so this cap only limits how many of them
// (and their uncached reads, such as rate-limit counters) run at the same time.
export const LISTING_DECISION_CONCURRENCY = 16;
export const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type McpGatewayProtocolMethod =
  | "initialize"
  | "tools/list"
  | "tools/call"
  | "resources/list"
  | "resources/read"
  | "prompts/list"
  | "prompts/get";
export type McpGatewayRateLimitConfig = { windowMs: number; max: number };
export type McpGatewayRateLimitState = {
  limited: boolean;
  count: number;
  retryAfterMs: number;
};
type McpGatewayProtocolLimitOptions = {
  authFailures: McpGatewayRateLimitConfig;
  gatewayRequests: McpGatewayRateLimitConfig;
  tokenRequests: McpGatewayRateLimitConfig;
  sessionSetup: McpGatewayRateLimitConfig;
};

const DEFAULT_MCP_GATEWAY_PROTOCOL_LIMITS: McpGatewayProtocolLimitOptions = {
  authFailures: { windowMs: 5 * 60 * 1000, max: 20 },
  gatewayRequests: { windowMs: 60 * 1000, max: 300 },
  tokenRequests: { windowMs: 60 * 1000, max: 120 },
  sessionSetup: { windowMs: 60 * 1000, max: 30 },
};
export const TOOL_APPROVAL_DESCRIPTION_SUFFIX =
  "Requires human approval: calling it posts an approval card on your task and you will be woken with the result once decided.";

export type ToolGatewayProviderType =
  | "mcp_http_fixture"
  | "mcp_stdio_fixture"
  | "provider_rest"
  | "mcp_remote_http"
  | "mcp_local_stdio"
  | "paperclip_self"
  | "paperclip_plugin"
  | "paperclip_plugin_connection"
  | "paperclip_virtual"
  | "paperclip_github_chat"
  | "paperclip_slack_chat"
  | "paperclip_microsoft_teams_chat"
  | "paperclip_speko_voice";

export interface ConnectedMcpGatewayMetadata {
  applicationId: string;
  applicationKey: string | null;
  applicationDisplayName: string;
  connectionId: string;
  catalogEntryId: string;
  transport: "mcp_remote" | "local_stdio" | "rest_api" | "plugin";
  gatewayToolName: string;
  upstreamToolName: string;
  catalogName: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  annotations: Record<string, unknown>;
  /** MCP Apps view declaration, when the tool renders a `ui://` view. */
  ui?: McpAppToolUi | null;
  risk: {
    level: string;
    isReadOnly: boolean;
    isWrite: boolean;
    isDestructive: boolean;
  };
  onDemandTools?: boolean;
}

/** MCP Apps: a tool whose `_meta.ui.visibility` omits "model" is callable only from its view. */
export function isModelVisibleTool(tool: ToolGatewayDescriptor): boolean {
  return mcpAppToolVisibleToModel(asRecord(tool.providerMetadata)?.ui as McpAppToolUi | null | undefined);
}

export interface ToolGatewayDescriptor extends AgentToolDescriptor {
  versionHash?: string;
  schemaHash?: string | null;
  operationDescription?: string;
  requiredInstructions?: string;
  providerType: ToolGatewayProviderType;
  risk: "read" | "write" | "destructive";
  applicationId?: string | null;
  applicationKey?: string | null;
  applicationDisplayName?: string | null;
  connectionId?: string | null;
  catalogEntryId?: string | null;
  upstreamToolName?: string | null;
  providerMetadata?: ConnectedMcpGatewayMetadata | Record<string, unknown>;
}

export interface ToolGatewaySession {
  id: string;
  token: string;
  companyId: string;
  agentId: string | null;
  runId: string | null;
  issueId: string | null;
  projectId: string | null;
  originatingAgentId?: string | null;
  gatewayId?: string | null;
  gatewayPublicId?: string | null;
  gatewayName?: string | null;
  gatewayProfileId?: string | null;
  gatewayTokenId?: string | null;
  gatewayTokenAllowedActions?: ToolMcpGatewayTokenAction[];
  actorType?: "agent" | "user" | "system" | "plugin";
  actorId?: string | null;
  createdByUserId?: string | null;
  /** Human whose personal connection grant applies to this execution. */
  responsibleUserId?: string | null;
  /** Captured by the controller for this request, never accepted from tool arguments. */
  identityContextId?: string | null;
  /** Set only after verifying the signed approved action. */
  approvedSlackInvocationId?: string;
  /** Set only after the signed review is verified. */
  approvedInvocationId?: string;
  createdAt: Date;
  expiresAt: Date;
}

export type ToolGatewayRuntimeSlot = ToolRuntimeSlotView;

export function toolResultErrorMessage(result: Record<string, unknown>, failureInstructions?: string): string {
  const content = Array.isArray(result.content)
    ? result.content.map((item) => (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
      ? (item as { text: string }).text : "")).filter(Boolean).join("\n")
    : result.content;
  const error = typeof result.error === "string" ? result.error : "";
  const message = (typeof content === "string" && content) || error || "The tool returned an error.";
  return failureInstructions ? `${message}\n\n${failureInstructions}` : message;
}


const TOOL_CODE = "[a-z][a-z0-9_.-]{0,90}";
const PLUGIN_TOOL_CODE = new RegExp(`\\(code: (${TOOL_CODE})[,)]`);
const JSON_TOOL_CODE = new RegExp(`"code"\\s*:\\s*"(${TOOL_CODE})"`, "g");
const PREFIX_TOOL_CODE = new RegExp(`^(${TOOL_CODE}):`);
const RETRYABLE_TOOL_TEXT = new RegExp(`\\(code: ${TOOL_CODE}, retryable\\)|"retryable"\\s*:\\s*true|"retryability"\\s*:\\s*"later"`);

function explicitToolCode(code: unknown): string | undefined {
  return typeof code === "string" && code.length <= 91 && /^[a-z][a-z0-9_.-]*$/.test(code) && !/[_.-]$/.test(code) ? code : undefined;
}

/**
 * A connected tool's own stable error code and retryability, normalized once for
 * every caller. Structured fields win; then the plugin marker, a JSON "code", and
 * a first-line prefix that contains a separator, so prose labels are never codes.
 */
export function toolResultErrorDetails(result: Record<string, unknown>): { toolCode?: string; retryable?: true } {
  const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const data = object(result.data);
  const structured = object(result.structuredContent ?? data.structuredContent);
  const sources = [result, structured, data];
  const content = Array.isArray(result.content) ? result.content : Array.isArray(data.content) ? data.content : [];
  const text = [
    ...(typeof result.content === "string" ? [result.content] : []),
    ...content.flatMap((item) => typeof object(item).text === "string" ? [object(item).text as string] : []),
    ...(typeof result.error === "string" ? [result.error] : []),
  ].join("\n");
  const firstLine = text.trim().split("\n")[0] ?? "";
  const prefixCode = PREFIX_TOOL_CODE.exec(firstLine)?.[1];
  const toolCode = [result.code, structured.code, data.code].map(explicitToolCode).find(Boolean)
    ?? explicitToolCode(PLUGIN_TOOL_CODE.exec(text)?.[1])
    ?? [...text.matchAll(JSON_TOOL_CODE)].map((match) => explicitToolCode(match[1])).find(Boolean)
    ?? (prefixCode && /[_.-]/.test(prefixCode) ? explicitToolCode(prefixCode) : undefined);
  const retryable = sources.some((source) => source.retryable === true || source.retryability === "later") || RETRYABLE_TOOL_TEXT.test(text);
  return { ...(toolCode ? { toolCode } : {}), ...(retryable ? { retryable: true as const } : {}) };
}

export function failedCallEventError(error: unknown, reasonCode: string): { errorCode: string; errorMessage: string } {
  const toolCode = error instanceof ToolGatewayHttpError && typeof error.details.toolCode === "string" ? error.details.toolCode : undefined;
  return { errorCode: toolCode ?? reasonCode, errorMessage: error instanceof Error ? error.message : String(error) };
}

export function connectedToolErrorDetails(execution: { errorDetails?: ConnectedToolErrorDetails } | null | undefined, result: Record<string, unknown>) {
  return execution?.errorDetails ?? toolResultErrorDetails(result);
}

export class ToolGatewayHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reasonCode: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

// Keep the authenticated identity and failure stage out of public error details.
export class RunToolUnavailable extends ToolGatewayHttpError {
  readonly #audit: { referencedCatalogEntryId: string; denialCause: string };

  constructor(referencedCatalogEntryId: string, denialCause:
    "candidate_unavailable" | "policy_denied_after_change" | "name_mismatch" | "binding_mismatch") {
    super(403, "Action unavailable for this run. Use paperclip_search_assigned_tools to find permitted actions. Only retry with the exact name and ref from the same fresh result.", "run_tool_unavailable");
    this.#audit = { referencedCatalogEntryId, denialCause };
  }

  auditDetails() {
    return this.#audit;
  }
}

/** Repeated discovery rows are one tool; conflicting bindings stay ambiguous. */
export function deduplicateToolDescriptors(tools: readonly ToolGatewayDescriptor[]): ToolGatewayDescriptor[] {
  const unique = new Map<string, ToolGatewayDescriptor>();
  for (const tool of tools) {
    const previous = unique.get(tool.name);
    if (previous) {
      if (!isDeepStrictEqual(previous, tool)) {
        throw new ToolGatewayHttpError(409,
          `Conflicting tool definitions share the name ${JSON.stringify(tool.name)} (connections ${JSON.stringify([previous.connectionId ?? null, tool.connectionId ?? null])}).`,
          "tool_name_collision");
      }
      continue;
    }
    unique.set(tool.name, tool);
  }
  return [...unique.values()];
}

export interface RunToolBinding {
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string | null;
}

export type RunCatalogCandidate = { id: string; connectionId: string; toolName: string };

export type ExecuteGatewayToolInput = (
  | { runTarget: RunToolBinding & { ref: string; deliveredInstructions?: string; onResolved?: (tool: ToolGatewayDescriptor) => void }; tool?: string }
  | { runTarget?: never; tool: string }
) & {
  signal?: AbortSignal;
  sessionToken: string;
  gatewayId?: string | null;
  gatewayPublicId?: string | null;
  parameters?: unknown;
  timeoutMs?: number;
  approvedActionRequestId?: string | null;
  idempotencyKey?: string | null;
  callerHeaders?: Record<string, string | string[] | undefined>;
};

export interface ExecuteTestCallInput {
  signal?: AbortSignal;
  managementContext?: ConnectionManagementContext;
  companyId: string;
  connectionId: string;
  agentId: string;
  userId: string;
  toolName: string;
  parameters?: unknown;
  timeoutMs?: number;
  /** MCP Apps view calls only: return the redacted provider `_meta`. Never set for agent-reachable callers. */
  includeResultMeta?: boolean;
  /** MCP Apps view calls only: the task (and its project) the view belongs to, so task- and project-scoped rules apply. */
  issueId?: string | null;
  projectId?: string | null;
}

export interface ExecutePluginToolInput {
  signal?: AbortSignal;
  actor: {
    type: "agent" | "board";
    agentId?: string | null;
    companyId?: string | null;
    userId?: string | null;
    runId?: string | null;
  };
  tool: string;
  parameters: unknown;
  runContext: ToolRunContext;
}

export type HeaderPolicyConfig = {
  staticHeaders: Array<{ name: string; value: string }>;
  passthroughAllowlist: string[];
  metadataHeaders: Array<
    | "company_id"
    | "agent_id"
    | "issue_id"
    | "project_id"
    | "run_id"
    | "gateway_session_id"
    | "correlation_id"
  >;
};

export type HeaderPolicySummary = {
  staticHeaderNames: string[];
  credentialHeaderNames: string[];
  passthroughHeaderNames: string[];
  droppedPassthroughHeaderNames: string[];
  metadataHeaderNames: string[];
  collisionRules: Array<{ header: string; source: string; action: string }>;
};

type ConnectedToolErrorDetails = { toolCode?: string; retryable?: true; paperclipRefusal?: string };

export type RemoteHttpExecutionResult = {
  result: unknown;
  sourceTemplateKey?: string | null;
  errorDetails?: ConnectedToolErrorDetails;
  failureInstructions?: string;
  headerSummary?: HeaderPolicySummary;
  execution?: RemoteHttpExecutionAudit;
};

export type RemoteHttpExecutionAudit = {
  transport: "mcp_remote";
  request: {
    protocol: "MCP JSON-RPC 2.0" | "Railway GraphQL" | "Railway GraphQL + SSH" | "Google Workspace REST";
    httpMethod: "POST";
    endpoint: string;
    mcpMethod?: "tools/call";
    requestId: string;
    upstreamToolName: string;
    dispatched: boolean;
  };
  response?: {
    httpStatus: number;
    contentType: string | null;
    bodySizeBytes: number;
    upstreamRequestId: string | null;
  };
  failureKind?: "invocation_timeout" | "transport_failure" | "protocol_failure";
  error?: RemoteHttpErrorEvidence;
  deadline?: { timeoutMs: number; aborted: boolean };
  stream?: McpHttpResponseProgress;
  /** The provider answered with a task (MCP Tasks); no provider task ID is kept here. */
  task?: { recordId: string; attached: boolean; polls: number; status: string };
};

type RemoteHttpErrorEvidence = {
  name: string | null;
  message: string;
  code: string | null;
  stack: string | null;
  cause: RemoteHttpErrorEvidence | null;
};

// Deliberate stops of a remote tool call. They are not failures, and a deadline
// that passes while they are recorded must not turn them into a timeout.
export const REMOTE_TOOL_CALL_WORKFLOW_REASON_CODES = new Set([
  "elicitation_required",
  "elicitation_sensitive_refused",
  "elicitation_unsupported",
  "elicitation_limit_reached",
  "provider_interaction_required",
  "provider_input_required",
  "provider_retry_requested",
  "oauth_insufficient_scope",
  "oauth_refreshed_retry_required",
  "credentials_refreshed_retry_required",
  "provider_task_pending",
  "provider_task_cancelled",
  "provider_task_expired",
  "provider_task_failed",
]);

const REMOTE_TOOL_CALL_PROTOCOL_REASON_CODES = new Set([
  "mcp_remote_invalid_json",
  "remote_mcp_malformed_response",
  "mcp_remote_response_too_large",
]);

export function remoteToolCallFailureKind(reasonCode: string): RemoteHttpExecutionAudit["failureKind"] {
  if (reasonCode === "tool_timeout") return "invocation_timeout";
  if (REMOTE_TOOL_CALL_PROTOCOL_REASON_CODES.has(reasonCode)) return "protocol_failure";
  if (reasonCode === "mcp_remote_fetch_failed" || reasonCode.startsWith("remote_http_")) return "transport_failure";
  return undefined;
}

export function remoteHttpErrorEvidence(error: unknown, seen = new Set<unknown>()): RemoteHttpErrorEvidence {
  if (seen.has(error)) return { name: null, message: "[Circular cause]", code: null, stack: null, cause: null };
  const record = asRecord(error);
  seen.add(error);
  return {
    name: typeof record?.name === "string" ? redactSensitiveText(record.name) : null,
    message: redactSensitiveText(typeof record?.message === "string" ? record.message : String(error)),
    code: typeof record?.code === "string" ? redactSensitiveText(record.code) : null,
    stack: typeof record?.stack === "string" ? redactSensitiveText(record.stack) : null,
    cause: record?.cause == null ? null : remoteHttpErrorEvidence(record.cause, seen),
  };
}

export type LocalStdioRuntimeTemplate = {
  templateId: string;
  command: string | null;
  args: string[];
  envKeys: string[];
};

export const BUILTIN_LOCAL_STDIO_RUNTIME_TEMPLATES: Record<
  string,
  Omit<LocalStdioRuntimeTemplate, "templateId">
> = {
  "paperclip.cognee-cloud": COGNEE_STDIO_TEMPLATE,
  "paperclip.google-sheets": {
    command: "paperclip-google-sheets-mcp-server",
    args: [],
    envKeys: [
      "GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON",
      "GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON_PATH",
      "GOOGLE_SHEETS_ALLOWED_SPREADSHEET_IDS",
    ],
  },
  "paperclip.echo-calculator-time": {
    command: null,
    args: [],
    envKeys: [],
  },
  "paperclip.synthetic-todo-kv": {
    command: null,
    args: [],
    envKeys: [],
  },
};

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function connectionRequiresMcpSession(connection: { config: unknown }): boolean {
  const config = asRecord(connection.config);
  if (config?.mcpSessionRequired === true) return true;
  const sourceTemplateKey = typeof config?.sourceTemplateKey === "string"
    ? config.sourceTemplateKey
    : null;
  const connectionMethodKey = typeof config?.connectionMethodKey === "string"
    ? config.connectionMethodKey
    : null;
  if (!sourceTemplateKey || !connectionMethodKey) return false;
  return getConnectableAppDefinition(sourceTemplateKey)?.methods.some((method) =>
    method.key === connectionMethodKey && method.defaults?.mcpSessionRequired === true
  ) ?? false;
}

export const MCP_CONTINUATION_TTL_MS = 30 * 60_000;
/** The most provider links one pending step shows (matches the legacy link flow). */
export const MCP_MAX_INPUT_LINKS = 8;
/**
 * JSON-RPC errors that show a server refused a call before running it: an
 * unknown method, an invalid request, or a server that was never initialized.
 * Anything else (an internal error, invalid params) may come after the tool
 * ran, so such a call is never replayed.
 */
export function callNeverRan(error: unknown): boolean {
  const record = asRecord(error);
  if (!record || typeof record.code !== "number") return false;
  if (record.code === -32600 || record.code === -32601) return true;
  return typeof record.message === "string" && /not\s+(?:been\s+)?initiali[sz]ed/i.test(record.message);
}

/** How long a stdio server may stay silent on `server/discover` before it is treated as legacy. */
export const STDIO_DISCOVER_PROBE_TIMEOUT_MS = 2_000;
/** Context reads whose results carry the server's freshness hint. */
export const MCP_CACHEABLE_CONTEXT_METHODS = new Set(["resources/list", "resources/read", "resources/templates/list", "prompts/list"]);

/**
 * Turn a multi round-trip `input_required` result into what Paperclip can do
 * with it today. URL requests become the provider link the person opens, as
 * for older servers. Paperclip never answers them on the person's behalf: no
 * person action is recorded, so claiming "accept" would assert consent nobody
 * gave. The next call goes out fresh and the server, which tracks out-of-band
 * steps itself, decides. A bare `requestState` (try again) is kept for the
 * retry because it asserts nothing. Form questions in a task go to a person
 * first (see askElicitationRound); sampling and roots are not collected.
 */
export function mcpInputRequiredPending(inputRequired: McpInputRequired): {
  answerable: boolean;
  /** State to send back on the next identical call; never a user answer. */
  retryState?: string;
  upstreamPending?: ToolUpstreamPending;
} {
  const links: ToolUpstreamPending["links"] = [];
  let message: string | undefined;
  let forms = 0;
  for (const request of Object.values(inputRequired.inputRequests)) {
    // A form beside a link waits: the link goes first, and the server asks
    // for the form again on the next call (spec: re-ask for missing input).
    if (request.method === "elicitation/create" && (request.params.mode === undefined || request.params.mode === "form")) { forms += 1; continue; }
    if (request.method !== "elicitation/create" || request.params.mode !== "url") return { answerable: false };
    const checked = checkOAuthEndpointUrl(request.params.url);
    if (!checked.ok) return { answerable: false };
    if (!links.some((link) => link.url === checked.url)) links.push({ url: checked.url, host: checked.host });
    if (!message && typeof request.params.message === "string") message = redactSensitiveText(request.params.message).slice(0, 4000);
  }
  if (!links.length) {
    return inputRequired.requestState && !forms ? { answerable: true, retryState: inputRequired.requestState } : { answerable: false };
  }
  // The link flow shows up to eight; more is a clear stop, never a partial step.
  if (links.length > MCP_MAX_INPUT_LINKS) return { answerable: false };
  return { answerable: true, upstreamPending: { kind: "authorization", links, ...(message ? { message } : {}) } };
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;

  async function worker() {
    while (!failed && nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        signal?.throwIfAborted();
        results[index] = await mapper(items[index]!);
      } catch (error) {
        // The batch fails with this error, so the other workers stop.
        failed = true;
        throw error;
      }
    }
  }

  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  const failure = workers.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
  signal?.throwIfAborted();
  return results;
}

const sensitivePassthroughHeaderPattern =
  /(^|[-_])(auth|authorization|cookie|secret|session|token)([-_]|$)|(^|[-_])api[-_]?key([-_]|$)/i;
const sensitivePassthroughHeaderNames = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-paperclip-tool-gateway-token",
]);

export function isSensitivePassthroughHeader(name: string) {
  return (
    name.startsWith("x-paperclip-") ||
    sensitivePassthroughHeaderNames.has(name) ||
    sensitivePassthroughHeaderPattern.test(name)
  );
}

export function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function auditSafeEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "configured remote MCP endpoint";
  }
}

export function executionAuditFromError(
  error: unknown,
): RemoteHttpExecutionAudit | undefined {
  if (!(error instanceof ToolGatewayHttpError)) return undefined;
  const execution = error.details.execution;
  if (!execution || typeof execution !== "object" || Array.isArray(execution))
    return undefined;
  return execution as RemoteHttpExecutionAudit;
}

export function generateGatewayToken(sessionId: string) {
  return `pcgt_${sessionId}.${randomBytes(32).toString("base64url")}`;
}

export interface NamedGatewayTokenInput {
  companyId: string;
  gatewayId: string;
  body: CreateToolMcpGatewayToken;
  actor?: { agentId?: string | null; userId?: string | null };
  managementContext?: ConnectionManagementContext;
}

export function generateNamedGatewayToken(tokenId: string) {
  return `pcgw_${tokenId}.${randomBytes(32).toString("base64url")}`;
}

export function hashGatewayToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function sessionIdFromGatewayToken(token: string) {
  const match = token.match(/^pcgt_([0-9a-fA-F-]{36})\.[A-Za-z0-9_-]+$/);
  return match?.[1] ?? null;
}

export function namedGatewayTokenId(token: string) {
  const match = token.match(/^pcgw_([0-9a-fA-F-]{36})\.[A-Za-z0-9_-]+$/);
  return match?.[1] ?? null;
}

function positiveInt(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function mergeLimitConfig(
  defaults: McpGatewayRateLimitConfig,
  overrides: Partial<McpGatewayRateLimitConfig> | undefined,
): McpGatewayRateLimitConfig {
  return {
    windowMs:
      overrides?.windowMs && overrides.windowMs > 0
        ? overrides.windowMs
        : defaults.windowMs,
    max: overrides?.max && overrides.max > 0 ? overrides.max : defaults.max,
  };
}

export function mcpGatewayProtocolLimits(
  overrides:
    | Partial<{
        authFailures: Partial<McpGatewayRateLimitConfig>;
        gatewayRequests: Partial<McpGatewayRateLimitConfig>;
        tokenRequests: Partial<McpGatewayRateLimitConfig>;
        sessionSetup: Partial<McpGatewayRateLimitConfig>;
      }>
    | undefined,
): McpGatewayProtocolLimitOptions {
  const envDefaults: McpGatewayProtocolLimitOptions = {
    authFailures: {
      windowMs: positiveInt(
        process.env.PAPERCLIP_MCP_GATEWAY_AUTH_FAILURE_WINDOW_MS,
        DEFAULT_MCP_GATEWAY_PROTOCOL_LIMITS.authFailures.windowMs,
      ),
      max: positiveInt(
        process.env.PAPERCLIP_MCP_GATEWAY_AUTH_FAILURE_LIMIT,
        DEFAULT_MCP_GATEWAY_PROTOCOL_LIMITS.authFailures.max,
      ),
    },
    gatewayRequests: {
      windowMs: positiveInt(
        process.env.PAPERCLIP_MCP_GATEWAY_REQUEST_WINDOW_MS,
        DEFAULT_MCP_GATEWAY_PROTOCOL_LIMITS.gatewayRequests.windowMs,
      ),
      max: positiveInt(
        process.env.PAPERCLIP_MCP_GATEWAY_REQUEST_LIMIT,
        DEFAULT_MCP_GATEWAY_PROTOCOL_LIMITS.gatewayRequests.max,
      ),
    },
    tokenRequests: {
      windowMs: positiveInt(
        process.env.PAPERCLIP_MCP_GATEWAY_TOKEN_REQUEST_WINDOW_MS,
        DEFAULT_MCP_GATEWAY_PROTOCOL_LIMITS.tokenRequests.windowMs,
      ),
      max: positiveInt(
        process.env.PAPERCLIP_MCP_GATEWAY_TOKEN_REQUEST_LIMIT,
        DEFAULT_MCP_GATEWAY_PROTOCOL_LIMITS.tokenRequests.max,
      ),
    },
    sessionSetup: {
      windowMs: positiveInt(
        process.env.PAPERCLIP_MCP_GATEWAY_SESSION_SETUP_WINDOW_MS,
        DEFAULT_MCP_GATEWAY_PROTOCOL_LIMITS.sessionSetup.windowMs,
      ),
      max: positiveInt(
        process.env.PAPERCLIP_MCP_GATEWAY_SESSION_SETUP_LIMIT,
        DEFAULT_MCP_GATEWAY_PROTOCOL_LIMITS.sessionSetup.max,
      ),
    },
  };
  return {
    authFailures: mergeLimitConfig(
      envDefaults.authFailures,
      overrides?.authFailures,
    ),
    gatewayRequests: mergeLimitConfig(
      envDefaults.gatewayRequests,
      overrides?.gatewayRequests,
    ),
    tokenRequests: mergeLimitConfig(
      envDefaults.tokenRequests,
      overrides?.tokenRequests,
    ),
    sessionSetup: mergeLimitConfig(
      envDefaults.sessionSetup,
      overrides?.sessionSetup,
    ),
  };
}

export function tokenPrefixFromNamedBearer(token: string) {
  const tokenId = namedGatewayTokenId(token);
  if (tokenId) return `pcgw_${tokenId.slice(0, 8)}`;
  return token.startsWith("pcgw_") ? "pcgw_malformed" : "unknown";
}

function safeHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
  maxLength = 160,
) {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return null;
  const sanitized = raw.replace(/[\r\n\t]/g, " ").trim();
  return sanitized ? sanitized.slice(0, maxLength) : null;
}

export function safeClientMetadata(
  headers: Record<string, string | string[] | undefined> | undefined,
) {
  const clientName =
    safeHeaderValue(headers, "x-paperclip-client-name", 120) ??
    safeHeaderValue(headers, "mcp-client-name", 120) ??
    null;
  const correlationId =
    safeHeaderValue(headers, "x-request-id", 120) ??
    safeHeaderValue(headers, "x-correlation-id", 120) ??
    null;
  return {
    clientName,
    correlationId,
    userAgent: safeHeaderValue(headers, "user-agent", 200),
  };
}

export function rateLimitWindowStart(current: number, windowMs: number) {
  return new Date(Math.floor(current / windowMs) * windowMs);
}

export function gatewaySessionFromRow(
  row: typeof toolGatewaySessions.$inferSelect,
): ToolGatewaySession {
  return {
    id: row.id,
    token: "",
    companyId: row.companyId,
    agentId: row.agentId,
    runId: row.runId,
    issueId: row.issueId,
    projectId: row.projectId,
    createdByUserId: row.createdByUserId ?? null,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

export function sessionOpenerFromInvocation(invocation: { policyExplanation?: Record<string, unknown> | null }) {
  const opener = invocation.policyExplanation?.sessionOpenedByUserId;
  return typeof opener === "string" && opener ? opener : null;
}

export function timeoutMs(value: number | undefined, tool?: ToolGatewayDescriptor) {
  if (!Number.isFinite(value)) return tool?.providerType === "paperclip_github_chat"
    ? GITHUB_BOT_TOOL_TIMEOUT_MS
    : DEFAULT_TOOL_TIMEOUT_MS;
  return Math.max(
    1,
    Math.min(60_000, Math.floor(value ?? DEFAULT_TOOL_TIMEOUT_MS)),
  );
}

export function sessionTtlMs(value: number | undefined) {
  if (!Number.isFinite(value)) return DEFAULT_SESSION_TTL_MS;
  return Math.max(
    1_000,
    Math.min(MAX_SESSION_TTL_MS, Math.floor(value ?? DEFAULT_SESSION_TTL_MS)),
  );
}

export function isNotionFileUploadTool(
  tool: {
    name?: string | null;
    upstreamToolName?: string | null;
  },
  sourceTemplateKey?: string | null,
): boolean {
  if (sourceTemplateKey !== "notion") return false;
  const candidate = (tool.upstreamToolName ?? tool.name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[:._]+/g, "-");
  return (
    candidate === "notion-create-file-upload" ||
    candidate.endsWith("-notion-create-file-upload") ||
    candidate === "notion-create-attachment" ||
    candidate.endsWith("-notion-create-attachment")
  );
}

export function summarizeResult(result: unknown): Record<string, unknown> {
  const record = asRecord(result);
  if (!record) return { type: typeof result };
  const content = typeof record.content === "string" ? record.content : null;
  return {
    hasContent: content !== null,
    contentLength: content?.length ?? 0,
    hasData: record.data !== undefined,
    hasError: Boolean(record.error),
  };
}


export function riskFromCatalogEntry(
  entry: Pick<
    typeof toolCatalogEntries.$inferSelect,
    "riskLevel" | "isReadOnly" | "isWrite" | "isDestructive"
  >,
): ToolGatewayDescriptor["risk"] {
  if (
    entry.riskLevel === "destructive" ||
    entry.isDestructive ||
    entry.riskLevel === "critical" ||
    entry.riskLevel === "high"
  ) {
    return "destructive";
  }
  if (
    entry.riskLevel === "write" ||
    entry.isWrite ||
    entry.riskLevel === "medium"
  ) {
    return "write";
  }
  return "read";
}

export const SLUG_SEGMENT_SEPARATOR = /[^a-z0-9]+/g;
export const SLUG_SEGMENT_LIMIT = 64;
export const CONNECTED_TOOL_SLUG_FALLBACK = "tool";

export function slugSegment(
  value: string | null | undefined,
  fallback: string,
): string {
  const slug = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(SLUG_SEGMENT_SEPARATOR, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_SEGMENT_LIMIT);
  return slug || fallback;
}

export function shortStableId(id: string): string {
  return id.replace(/-/g, "").slice(0, 8);
}

/** How often an unchanged healthy connection refreshes its health timestamps. */
export const HEALTHY_CONNECTION_REFRESH_INTERVAL_MS = 60_000;
/** How often a named gateway token in steady use refreshes its last-used time. */
export const GATEWAY_TOKEN_LAST_USED_REFRESH_INTERVAL_MS = 60_000;

/** A successful call that would rewrite the same recent healthy state. */
export function isUnchangedRecentHealthyState(
  connection: Pick<typeof toolConnections.$inferSelect, "healthStatus" | "healthMessage" | "lastError" | "healthCheckedAt">,
  status: string,
  message: string | null,
  now: Date,
): boolean {
  if (status !== "ok" || connection.healthStatus !== "ok" || connection.healthMessage !== message) return false;
  if (connection.lastError != null || !(connection.healthCheckedAt instanceof Date)) return false;
  const age = now.getTime() - connection.healthCheckedAt.getTime();
  return age >= 0 && age < HEALTHY_CONNECTION_REFRESH_INTERVAL_MS;
}

/**
 * The `transport.namespace-id` part of a connected tool's gateway name. Every
 * place that rebuilds a gateway tool name (listing, icons) must use this.
 *
 * Another Paperclip's tools share names with the agent's own, so they carry
 * that instance's label. Setup records it when the connection is created; it
 * never follows the editable name. Connections without it, including peers
 * created before it existed, keep their original names so saved tool-name
 * rules and pending approvals still match.
 */
export function connectionToolNamespace(input: {
  connectionId: string;
  transport: string;
  connectionName: string | null;
  config: Record<string, unknown> | null | undefined;
  applicationKey: string | null | undefined;
  applicationName: string;
}): string {
  const peerNamespace = input.config?.paperclipPeerToolNamespace;
  const namespaceSource = typeof peerNamespace === "string" && peerNamespace
    ? peerNamespace
    : input.applicationKey ?? input.connectionName ?? input.applicationName;
  return `${input.transport === "rest_api" || input.transport === "plugin" ? "app" : "mcp"}.${slugSegment(namespaceSource, "mcp")}-${shortStableId(input.connectionId)}`;
}

export function toolRequiresFormalApproval(tool: ToolGatewayDescriptor): boolean {
  return tool.risk === "destructive";
}

export function toolAuditMetadata(
  tool: ToolGatewayDescriptor,
): Record<string, unknown> {
  return {
    applicationId: tool.applicationId ?? null,
    applicationKey: tool.applicationKey ?? null,
    connectionId: tool.connectionId ?? null,
    catalogEntryId: tool.catalogEntryId ?? null,
    upstreamToolName: tool.upstreamToolName ?? tool.name,
    providerType: tool.providerType,
    risk: tool.risk,
    riskLevel: tool.risk,
  };
}

export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableSerialize((value as Record<string, unknown>)[key])}`,
    )
    .join(",")}}`;
}

export function stableHash(value: unknown): string {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}

export type ConnectedCredentialVersionSnapshot = {
  refHash: string;
  versionSelector: string;
  resolvedVersion: number;
  identityEpoch?: number;
};

export const BUILTIN_TOOLS: ToolGatewayDescriptor[] = [
  {
    name: "mcp-remote-fixture:echo",
    displayName: "Remote fixture echo",
    description:
      "Remote HTTP MCP fixture that echoes a message without spawning a local process.",
    parametersSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
      additionalProperties: false,
    },
    pluginId: "mcp-remote-fixture",
    providerType: "mcp_http_fixture",
    risk: "read",
  },
  {
    name: "mcp-remote-fixture:add",
    displayName: "Remote fixture add",
    description:
      "Remote HTTP MCP fixture that adds two numbers without spawning a local process.",
    parametersSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
      additionalProperties: false,
    },
    pluginId: "mcp-remote-fixture",
    providerType: "mcp_http_fixture",
    risk: "read",
  },
  {
    name: "mcp-remote-fixture:update_note",
    displayName: "Remote fixture update note",
    description:
      "Remote HTTP MCP fixture that simulates a side-effecting write.",
    parametersSchema: {
      type: "object",
      properties: { noteId: { type: "string" }, body: { type: "string" } },
      required: ["noteId", "body"],
      additionalProperties: false,
    },
    pluginId: "mcp-remote-fixture",
    providerType: "mcp_http_fixture",
    risk: "write",
  },
  {
    name: "paperclip-self:list_my_issues",
    displayName: "List my Paperclip issues",
    description:
      "Paperclip self-MCP read fixture that lists the authenticated agent's current issues.",
    parametersSchema: {
      type: "object",
      properties: { limit: { type: "number" } },
      additionalProperties: false,
    },
    pluginId: "paperclip-self",
    providerType: "paperclip_self",
    risk: "read",
  },
  {
    name: "paperclip-self:get_issue_context",
    displayName: "Get issue context",
    description:
      "Paperclip self-MCP read fixture that returns scoped issue context and plan document metadata.",
    parametersSchema: {
      type: "object",
      properties: { issueId: { type: "string" } },
      additionalProperties: false,
    },
    pluginId: "paperclip-self",
    providerType: "paperclip_self",
    risk: "read",
  },
  {
    name: "mcp-stdio-fixture:increment_counter",
    displayName: "Stdio runtime counter",
    description:
      "Local stdio MCP fixture that lazy-starts a supervised runtime slot and increments slot-local state.",
    parametersSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    pluginId: "mcp-stdio-fixture",
    providerType: "mcp_stdio_fixture",
    risk: "read",
  },
  {
    name: "mcp-stdio-fixture:runtime_status",
    displayName: "Stdio runtime status",
    description:
      "Local stdio MCP fixture that reports the reused runtime slot state.",
    parametersSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    pluginId: "mcp-stdio-fixture",
    providerType: "mcp_stdio_fixture",
    risk: "read",
  },
];

const VIRTUAL_SEARCH_TOOLS: ToolGatewayDescriptor = {
  name: "search_tools",
  displayName: "Search available tools",
  description:
    "Search the tools available through this Paperclip gateway without loading every target tool into the tool list.",
  parametersSchema: {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "number" },
    },
    additionalProperties: false,
  },
  pluginId: "paperclip-gateway",
  providerType: "paperclip_virtual",
  risk: "read",
};

const VIRTUAL_RUN_TOOL: ToolGatewayDescriptor = {
  name: "run_tool",
  displayName: "Run a selected tool",
  description:
    "Run a target tool by name after Paperclip applies the target tool's profile, policy, approval, and rate-limit checks.",
  parametersSchema: {
    type: "object",
    properties: {
      tool: { type: "string" },
      arguments: { type: "object" },
    },
    required: ["tool"],
    additionalProperties: false,
  },
  pluginId: "paperclip-gateway",
  providerType: "paperclip_virtual",
  risk: "write",
};

export const VIRTUAL_TOOLS = [VIRTUAL_SEARCH_TOOLS, VIRTUAL_RUN_TOOL];

export const CONNECTED_MCP_TRANSPORTS: ReadonlySet<string> = new Set([
  "mcp_remote",
  "local_stdio",
  "rest_api",
  "plugin",
]);

export interface ToolDiscoveryScope {
  db: Db;
  companyId: string;
  agentId: string;
  runId: string;
  agentChecked: Map<string, Promise<{ companyId: string; permissions: unknown }>>;
  runContext: Map<string, Promise<{
    issueId: string | null;
    projectId: string | null;
    responsibleUserId?: string | null;
    runExecutionPolicy?: unknown;
    issueExecutionPolicy?: unknown;
    projectExecutionWorkspacePolicy?: unknown;
  }>>;
  capturedIdentity: Map<string, Promise<{ identityContextId?: string; responsibleUserId?: string | null } | null>>;
  guestBotConnection: Map<string, Promise<string | null>>;
  connectedMcpTools: Map<string, Promise<{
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
  }>>;
  connectionTools: Map<string, Promise<ToolGatewayDescriptor[]>>;
  toolsForAgent: Map<string, Promise<ToolGatewayDescriptor[]>>;
  decisionCache: ToolAccessDecisionCache;
  activeDecisionHolders: number;
}

export const toolDiscoveryScopes = new AsyncLocalStorage<ToolDiscoveryScope>();

/**
 * Run-scoped in-flight single-flight deduplication for a single run's
 * concurrent preparation/discovery calls. Entries are evicted as soon as
 * each in-flight promise settles (and the shared policy decision cache is
 * cleared when concurrent callers drop to zero), so sequential authorization
 * phases always read fresh live state from Postgres and never serve stale
 * policies, grants, applications, or connection configs.
 */
export function withToolDiscoveryScope<T>(
  db: Db,
  scope: { companyId: string; agentId: string; runId: string },
  action: () => Promise<T>,
): Promise<T> {
  const active = toolDiscoveryScopes.getStore();
  if (
    active &&
    active.db === db &&
    active.companyId === scope.companyId &&
    active.agentId === scope.agentId &&
    active.runId === scope.runId
  ) {
    return action();
  }
  return toolDiscoveryScopes.run(
    {
      db,
      companyId: scope.companyId,
      agentId: scope.agentId,
      runId: scope.runId,
      agentChecked: new Map(),
      runContext: new Map(),
      capturedIdentity: new Map(),
      guestBotConnection: new Map(),
      connectedMcpTools: new Map(),
      connectionTools: new Map(),
      toolsForAgent: new Map(),
      decisionCache: createToolAccessDecisionCache(),
      activeDecisionHolders: 0,
    },
    action,
  );
}

export function invalidateToolDiscoveryScope(
  db: Db,
  scope?: { companyId?: string; agentId?: string; runId?: string },
): void {
  const active = toolDiscoveryScopes.getStore();
  if (!active || active.db !== db) return;
  if (scope?.companyId && active.companyId !== scope.companyId) return;
  if (scope?.agentId && active.agentId !== scope.agentId) return;
  if (scope?.runId && active.runId !== scope.runId) return;
  active.agentChecked.clear();
  active.runContext.clear();
  active.capturedIdentity.clear();
  active.guestBotConnection.clear();
  active.connectedMcpTools.clear();
  active.connectionTools.clear();
  active.toolsForAgent.clear();
  active.decisionCache = createToolAccessDecisionCache();
}

export function matchingToolDiscoveryScope(
  db: Db,
  binding: { companyId: string; agentId?: string | null; runId?: string | null },
  options?: { requireRunId?: boolean },
): ToolDiscoveryScope | null {
  const active = toolDiscoveryScopes.getStore();
  if (!active || active.db !== db || active.companyId !== binding.companyId) return null;
  if (binding.agentId !== undefined && binding.agentId !== active.agentId) return null;
  if (options?.requireRunId !== false) {
    if (!binding.runId || binding.runId !== active.runId) return null;
  } else if (binding.runId !== undefined && binding.runId !== active.runId) {
    return null;
  }
  return active;
}

export function cachedInToolDiscoveryScope<T>(
  scope: ToolDiscoveryScope | null,
  map: Map<string, Promise<T>> | null,
  key: string,
  compute: () => Promise<T>,
): Promise<T> {
  if (!scope || !map) return compute();
  const existing = map.get(key);
  if (existing) return existing;
  const pending = compute().finally(() => {
    if (map.get(key) === pending) {
      map.delete(key);
    }
  });
  map.set(key, pending);
  return pending;
}

export async function withScopedDecisionCache<T>(
  scope: ToolDiscoveryScope | null,
  action: (cache: ToolAccessDecisionCache) => Promise<T>,
): Promise<T> {
  if (!scope) return action(createToolAccessDecisionCache());
  if (scope.activeDecisionHolders === 0) {
    scope.decisionCache = createToolAccessDecisionCache();
  }
  const cache = scope.decisionCache;
  scope.activeDecisionHolders += 1;
  try {
    return await action(cache);
  } finally {
    scope.activeDecisionHolders = Math.max(0, scope.activeDecisionHolders - 1);
    if (scope.activeDecisionHolders === 0 && scope.decisionCache === cache) {
      scope.decisionCache.clear();
      scope.decisionCache = createToolAccessDecisionCache();
    }
  }
}

export function sortedIdsCacheKey(ids: ReadonlySet<string>): string {
  if (ids.size === 0) return "";
  if (ids.size === 1) {
    for (const id of ids) return id;
  }
  return [...ids].sort().join(",");
}

export function sessionDiscoveryKey(session: ToolGatewaySession): string {
  return [
    session.companyId,
    session.agentId ?? "",
    session.runId ?? "",
    session.issueId ?? "",
    session.projectId ?? "",
    session.identityContextId ?? "",
    session.responsibleUserId ?? "",
    session.approvedSlackInvocationId ?? "",
    session.gatewayId ?? "",
    session.gatewayTokenId ?? "",
    session.createdByUserId ?? "",
    session.actorType ?? "",
    session.actorId ?? "",
    session.originatingAgentId ?? "",
  ].join("\0");
}
